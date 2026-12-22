import { draftInput, routeLabel, scopes, sourceLabel, excerpt, speech } from './model.js';
import { button, check, el, line, row, small, stack } from './elements.js';
import { renderComposer } from './messages.js';

const refsOf = (ids) => ids.map((markId) => ({ markId }));
const recent = (items) => [...items].sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));

// Do not let delayed saves mutate another open question. Each queued save keeps its
// own buffer and picks up that buffer's last acknowledged revision immediately before writing.
export class Drafts {
  constructor(ui) {
    this.ui = ui;
    this.offline = new Map();
    this.saves = Promise.resolve();
    this.pending = new Set();
  }
  get threads() {
    return recent(this.ui.current().threads);
  }
  get slots() {
    const slots = new Map(this.ui.current().drafts.map((d) => [d.id, d]));
    for (const [id, draft] of this.offline) slots.set(id, draft);
    return recent(slots.values());
  }
  get target() {
    return this.active && this.ui.targetVisible && !this.pending.has(this.active.id) ? this.active : null;
  }
  get thread() {
    return this.threads.find((t) => t.id === this.active?.threadId);
  }
  get title() {
    return routeLabel(this.active, this.marks(this.active.refs), this.thread);
  }
  // The native reader keeps just the identity and label. Rehydrate the latest
  // saved question on the next visit, never send it or clone another slot.
  readerDock() {
    const draft = this.target;
    if (!draft) return [];
    const saved = this.slots.some((slot) => slot.id === draft.id);
    if (!saved && !this.thread) return [];
    const args = [draft.id, this.title, draft.refs.length];
    if (this.thread) args.push(this.thread.id);
    return args;
  }
  restoreReader({ resumeId, resumeThreadId }) {
    const draft = resumeId && this.slots.find((slot) => slot.id === resumeId);
    const thread = resumeThreadId && this.threads.find((t) => t.id === resumeThreadId);
    if (!draft && !thread) return false;
    this.active = draft
      ? draftInput(draft)
      : this.blank({ threadId: thread.id, scope: thread.isolated ? 'selection' : 'normal' });
    this.ui.targetVisible = true;
    return true;
  }
  marks(refs) {
    return refs.map((r) => this.ui.mark(r.markId)).filter(Boolean);
  }
  links(mark) {
    return this.threads.filter(
      (t) =>
        (speech(mark.kind) && t.id === mark.sourceId) ||
        t.turns.some((turn) => turn.refs?.some((ref) => ref.markId === (mark.originMark || mark.id))),
    );
  }
  blank(overrides) {
    return {
      id: crypto.randomUUID(),
      device: this.ui.device,
      scope: 'selection',
      question: '',
      refs: [],
      route: 'auto',
      ...overrides,
    };
  }
  open(draft, save = false) {
    this.ui.hideTools();
    const previous = this.active;
    if (previous !== draft && this.timer) this.flush(previous);
    this.active = draft;
    this.ui.targetVisible = true;
    this.ui.dock.hidden = true;
    this.render();
    if (save) this.changed();
  }
  render() {
    renderComposer(this);
  }
  start(ids) {
    this.open(this.blank({ refs: refsOf(ids) }), !!ids.length);
  }
  use(ids) {
    if (!this.target) return this.start(ids);
    this.merge(this.target, refsOf(ids));
  }
  primary(mark, done) {
    const linked = this.links(mark);
    const origin = linked.find((t) => t.id === mark.sourceId);
    const target = this.target;
    const included = target?.refs.some((ref) => ref.markId === mark.id);
    let label = '讨论';
    if (origin && (!target || target.threadId === origin.id))
      label = mark.kind === 'mine' ? '接着聊' : '追问';
    else if (linked.length) label = linked.length === 1 ? '继续聊' : linked.length + ' 场讨论';
    if (target && (!origin || included || origin.id !== target.threadId))
      label = included ? '已加入' : '加入';
    return button(
      label,
      () => {
        done();
        if (target || !linked.length) return this.use([mark.id]);
        if (origin) return this.join(origin, refsOf([mark.id]));
        if (linked.length === 1) return this.resume(linked[0]);
        this.ui.present(
          '继续哪场讨论？',
          stack(...linked.map((t) => line(t.title, t.route, () => this.resume(t)))),
          row(),
        );
      },
      'hl-main',
    );
  }
  existing(id, question, partner, close) {
    const next = async (fork) => {
      const ui = this.ui;
      await this.flush();
      await ui.refresh();
      const thread = this.threads.find((t) => t.id === id);
      if (!thread || !question.isConnected) throw Error('当前讨论已变化，请重新打开。');
      const text = question.value;
      const target = this.blank({
        threadId: id,
        question: text,
        scope: 'normal',
        partnerId: partner?.() || undefined,
      });
      close?.();
      this.open(target, !!text);
      if (fork) this.fork();
      else ui.catalog.open(undefined, undefined, { selected: [], back: () => this.render() });
    };
    return row(
      button('引用划线', () => next(false), 'hl-existing'),
      button('不带前文另问', () => next(true), 'hl-existing'),
    );
  }
  resume(thread) {
    this.join(thread, []);
  }
  join(thread, refs, back, source) {
    const changed = refs.filter(
      (ref) =>
        ref.withThought && ref.pinnedThought && ref.pinnedThought !== this.ui.mark(ref.markId)?.thought,
    );
    if (changed.length) {
      const verified = refs.map((ref) =>
        changed.includes(ref) ? { markId: ref.markId, ...(ref.parts && { parts: ref.parts }) } : ref,
      );
      this.ui.present(
        '随附想法已有修改',
        stack(
          small('以下想法与草稿中保存的版本不同。原草稿不变，加入时可以只带这些划线的原文。'),
          ...changed.map((ref) => el('p', 'hl-quote', ref.pinnedThought)),
        ),
        row(button('只带这些划线的原文', () => this.join(thread, verified, back, source), 'hl-primary')),
        back,
      );
      return;
    }
    const slots = this.slots.filter((d) => d.threadId === thread.id);
    const fresh = () =>
      this.open(
        this.blank({
          ...(source && { question: source.question, partnerId: source.partnerId, scope: source.scope }),
          threadId: thread.id,
          refs: structuredClone(refs),
        }),
        !!refs.length || !!source?.question,
      );
    if (!slots.length) return fresh();
    const pick = (slot) => {
      if (!refs.length && !source) return this.open(draftInput(slot));
      const target = draftInput(slot);
      const collision = refs.some((ref) => {
        const old = slot.refs.find((r) => r.markId === ref.markId);
        return (
          old &&
          (JSON.stringify(old.parts) !== JSON.stringify(ref.parts) ||
            !!old.withThought !== !!ref.withThought ||
            (old.withThought && old.pinnedThought !== ref.pinnedThought))
        );
      });
      if (!collision && !source?.question.trim()) return this.merge(target, refs);
      const body = stack(
        small('目标问题'),
        el('p', '', slot.question || '尚未填写问题'),
        small('待加入的问题'),
        el('p', '', source?.question || refs.length + ' 条引用'),
      );
      if (collision) body.append(small('同一条划线的范围或随附想法不同。请另存问题，或返回核对。'));
      else body.append(small('只加引用会保留原问题，两份草稿都在。'));
      this.ui.present(
        '怎样接着写？',
        body,
        row(
          !collision && button('只加引用', () => this.merge(target, refs)),
          button('另存一个问题', fresh, 'hl-primary'),
        ),
        back,
      );
    };
    if (slots.length === 1) return pick(slots[0]);
    this.ui.present(
      '加入哪份草稿？',
      stack(
        small(thread.title + ' · 其他草稿保持原样'),
        ...slots.map((slot) => this.slotButton(slot, () => pick(slot))),
      ),
      row(button('另存一个问题', fresh, 'hl-primary')),
      back,
    );
  }
  merge(target, refs) {
    for (const ref of refs)
      if (!target.refs.some((r) => r.markId === ref.markId)) target.refs.push({ ...ref });
    this.open(target, true);
  }
  choose(ids, back, source) {
    const choices = this.threads.filter((t) => t.id !== source?.threadId);
    const body = stack(
      ...choices.map((t) =>
        line(t.title, t.route + ' · ' + t.turns.length + ' 轮', () =>
          this.join(t, source?.refs || refsOf(ids), back, source),
        ),
      ),
    );
    if (!choices.length) body.append(small('暂无其他讨论，可以直接新建。'));
    this.ui.present(
      '加入已有讨论',
      body,
      row(button('新建讨论', () => (source ? this.render() : this.start(ids)), 'hl-primary')),
      back,
    );
  }
  route() {
    const d = this.active;
    const again = () => this.render();
    const set = (route, workId) => {
      d.route = route;
      d.workId = workId;
      this.changed();
      again();
    };
    const works = this.marks(d.refs).filter((m) => m.kind === 'work');
    const unique = new Set(works.map((m) => m.sourceId)).size === 1 && works[0];
    const options = stack(
      line('跟随材料', routeLabel({ ...d, route: 'auto' }, this.marks(d.refs)), () => set('auto')),
      line('独立讨论', '增减引用不再改变归属', () => set('independent')),
      unique &&
        line('加入全文讨论', unique.title, () => {
          const thread = this.threads.find((t) => t.workId === unique.sourceId && t.route.includes('全文'));
          if (thread) this.join(thread, d.refs, again, d);
          else set('full', unique.sourceId);
        }),
      line('加入已有讨论', '选择场次和问题', () => this.choose([], again, d)),
      small('第一次发送后固定归属。手选摘录不会授权读取整份资料，也不会修改作品。'),
    );
    this.ui.present('这场讨论放在哪里？', options, row(), again);
  }
  fork() {
    const original = this.active;
    const refs = original.refs.length ? original.refs : this.thread?.turns.at(-1)?.refs || [];
    const selected = new Set();
    const body = stack(small('旧问答、摘要、未发问题和随附想法留在原场。只带下面勾选的文字。'));
    for (const ref of refs) {
      const mark = this.ui.mark(ref.markId);
      if (!mark || mark.unavailable || mark.thoughtOnly) continue;
      selected.add(mark.id);
      body.append(
        check(excerpt({ parts: ref.parts || mark.parts }), true, (on) => {
          if (on) selected.add(mark.id);
          else selected.delete(mark.id);
        }),
      );
    }
    const next = button(
      '另问',
      () => {
        const carry = refs
          .filter((r) => selected.has(r.markId))
          .map(({ markId, parts }) => ({ markId, ...(parts && { parts }) }));
        this.returnTo = original;
        this.open(this.blank({ route: 'fork', refs: carry, partnerId: original.partnerId }), !!carry.length);
      },
      'hl-primary',
    );
    this.ui.present('不带前文另问', body, row(next), () => this.render());
  }
  privacy() {
    this.ui.present(
      '私人材料',
      stack(
        small('发送时，问题、勾选内容及允许的前文将交给所选伙伴的模型。'),
        ...this.active.refs.map((r) => {
          const m = this.ui.mark(r.markId);
          return el('p', '', m ? sourceLabel(m) + (r.withThought ? ' · 含想法' : '') : '来源失效');
        }),
        small('受保护的轮次仅保存在个人工作区，不随普通书架或知识库同步。'),
      ),
      row(),
      () => this.render(),
    );
  }
  async history(back) {
    const ui = this.ui;
    await this.flush();
    await ui.refresh();
    const again = () => this.history(back);
    const body = stack();
    if (this.slots.length) body.append(el('strong', '', '未发送的问题'));
    for (const d of this.slots) {
      body.append(
        row(
          this.slotButton(d, () => this.open(draftInput(d))),
          button('×', () => this.discard(d, again), 'hl-icon', '放弃这份草稿'),
        ),
      );
    }
    if (this.threads.length) body.append(el('strong', '', '最近讨论'));
    for (const t of this.threads) {
      const item = row(line(t.title, t.route + ' · ' + t.turns.length + ' 轮', () => this.resume(t)));
      if (!t.legacy) item.append(button('···', () => this.deleteThread(t, again), 'hl-icon', '管理讨论'));
      body.append(item);
    }
    if (!body.childElementCount) body.append(small('还没有讨论草稿。'));
    ui.present(
      '草稿与讨论',
      body,
      row(
        button('刷新', again),
        button('另写一个问题', () => this.start([]), 'hl-primary'),
      ),
      back,
    );
  }
  slotButton(d, action) {
    const mark = this.ui.mark(d.refs[0]?.markId);
    const name = this.ui.profiles.find((p) => p.id === d.partnerId)?.name;
    return line(
      d.question || mark?.title || '尚未填入问题',
      [this.offline.has(d.id) && '待接力', d.device, name, d.refs.length + ' 段引用', scopes[d.scope]]
        .filter(Boolean)
        .join(' · '),
      action,
    );
  }
  discard(d, back) {
    this.ui.present(
      '放弃这份草稿？',
      stack(el('p', '', d.question), small('其他草稿、原划线和已发送的讨论不变。')),
      row(
        button(
          '放弃草稿',
          async () => {
            if (d.revision) await this.ui.change({ type: 'discard', id: d.id, revision: d.revision });
            if (this.active?.id === d.id) {
              this.active = null;
              this.ui.targetVisible = false;
              this.ui.dock.hidden = true;
            }
            this.offline.delete(d.id);
            await this.ui.bridge?.('highlight-synced', [d.id]);
            await back();
          },
          'hl-danger',
        ),
      ),
      back,
    );
  }
  deleteThread(t, back) {
    const affected = this.slots.filter((d) => d.threadId === t.id).length;
    const marked = this.ui.current().marks.filter((m) => speech(m.kind) && m.sourceId === t.id).length;
    this.ui.present(
      '删除这场讨论？',
      stack(
        el('p', '', t.title),
        small(t.turns.length + ' 轮 · ' + affected + ' 份关联草稿 · ' + marked + ' 条发言划线'),
        small('删除后不能再用这些发言继续讨论。书籍和手稿中的独立划线保留。'),
      ),
      row(
        button(
          '删除讨论',
          async () => {
            await this.ui.change({ type: 'deleteThread', id: t.id });
            if (this.active?.threadId === t.id) {
              this.active = null;
              this.ui.targetVisible = false;
              this.ui.dock.hidden = true;
            }
            await back();
          },
          'hl-danger',
        ),
      ),
      back,
    );
  }
  status(d, text) {
    if (this.active === d && this.statusNode) {
      this.statusNode.textContent = text;
      if (this.slotsNode)
        this.slotsNode.textContent = '草稿 ' + this.slots.filter((s) => s.threadId === d.threadId).length;
    }
  }
  changed() {
    const d = this.active;
    d.device = this.ui.device;
    this.status(d, '正在保存…');
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(d), 340);
  }
  flush(d = this.active) {
    if (!d || (!this.timer && !this.offline.has(d.id))) return this.saves;
    clearTimeout(this.timer);
    this.timer = null;
    const input = structuredClone(draftInput(d, true));
    this.saves = this.saves.then(async () => {
      const oldId = d.id;
      input.id = oldId;
      if (d.revision) input.revision = d.revision;
      let response;
      try {
        response = await this.ui.change({ type: 'draft', draft: input });
      } catch (error) {
        this.offline.set(oldId, input);
        let stored = false;
        try {
          if (this.ui.bridge) {
            await this.ui.bridge('highlight-offline', [input]);
            stored = true;
          }
        } catch (failure) {
          this.ui.error(failure);
        }
        this.status(d, stored ? '待接力' : '未保存');
        this.ui.error(error);
        return;
      }
      const saved = response.drafts.find((s) => s.id === response.savedId);
      if (!saved) {
        this.offline.set(oldId, input);
        this.status(d, '未保存');
        return;
      }
      if (oldId !== saved.id) this.ui.notify('另一台设备已修改，已保留两份问题');
      d.id = saved.id;
      d.revision = saved.revision;
      if (saved.threadId && !d.threadId) {
        d.threadId = saved.threadId;
        d.route = saved.route;
      }
      for (const ref of d.refs) {
        const pinned = saved.refs.find((r) => r.markId === ref.markId);
        if (pinned?.pinnedLocator) {
          ref.pinnedLocator = pinned.pinnedLocator;
          ref.pinnedCommit = pinned.pinnedCommit;
        }
        if (pinned?.pinnedThought && ref.withThought) ref.pinnedThought = pinned.pinnedThought;
        if (!pinned?.pinnedThought && !ref.withThought) delete ref.pinnedThought;
      }
      if (this.offline.delete(oldId))
        await this.ui.bridge?.('highlight-synced', [oldId]).catch((error) => this.ui.error(error));
      if (!this.timer) this.status(d, '已存草稿');
    });
    return this.saves;
  }
  async send() {
    const d = this.active;
    if (!d || !d.question.trim() || this.pending.has(d.id)) return;
    if (!d.revision && !this.timer) this.changed();
    await this.flush();
    if (this.active !== d || !d.revision || this.offline.has(d.id) || this.timer || this.pending.has(d.id))
      return;
    this.pending.add(d.id);
    this.render();
    try {
      const response = await this.ui.api.highlights.ask({ id: d.id, revision: d.revision });
      this.ui.adopt(response);
      if (this.active === d) {
        const thread = this.threads.find((t) => t.id === response.sentId);
        if (!thread) throw Error('发送结果尚未确认，请刷新讨论记录。');
        const next = this.blank({
          threadId: thread.id,
          partnerId: d.partnerId,
          scope: thread.isolated ? 'selection' : 'normal',
        });
        if (this.ui.mode === 'compose') this.open(next);
        else this.active = next;
      }
    } catch (error) {
      this.ui.error(error);
      await this.ui.refresh();
    } finally {
      this.pending.delete(d.id);
      if (this.active === d && this.ui.mode === 'compose') this.render();
    }
  }
}
