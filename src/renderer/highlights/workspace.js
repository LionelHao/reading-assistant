import { button, el, line, row, stack } from './elements.js';
import { attachSources } from './sources.js';
import { Catalog } from './catalog.js';
import { Drafts } from './drafts.js';
import { Management } from './management.js';
import { excerpt, sourceLabel, contextOf, markInput } from './model.js';

const controllers = new WeakMap();
export function highlightUI() {
  return typeof document === 'undefined' ? undefined : controllers.get(document);
}
const visible = (selector) => !!document.querySelector(selector + ':not([hidden])');
const currentHost = () => [...document.querySelectorAll('dialog[open]')].at(-1) || document.body;
const storageKey = 'reader-highlight-color';
export function installHighlights(api, options = {}) {
  if (!api?.highlights) return;
  if (controllers.has(document)) return controllers.get(document);
  const ui = new Workspace(api, options);
  controllers.set(document, ui);
  return ui;
}

class Workspace {
  constructor(api, options) {
    this.api = api;
    this.device = options.device || 'Mac';
    this.bridge = options.bridge;
    this.exit = options.exit;
    this.reveal = options.reveal;
    this.standalone = options.standalone;
    this.lastColor = options.lastColor || 'yellow';
    if (!this.bridge) {
      try {
        this.lastColor = window.localStorage.getItem(storageKey) || 'yellow';
      } catch {
        this.lastColor = 'yellow';
      }
    }
    this.book = options.id;
    this.data = { colors: [], marks: [], threads: [], drafts: [] };
    this.profiles = [];
    this.panel = el('aside', 'hl-ui hl-panel');
    this.panel.setAttribute('aria-label', '个人划线与讨论');
    this.panel.tabIndex = -1;
    this.tools = el('div', 'hl-ui hl-tools');
    this.tools.setAttribute('role', 'toolbar');
    this.tools.setAttribute('aria-label', '划线工具');
    this.dock = el('div', 'hl-ui hl-dock');
    this.notice = el('div', 'hl-ui hl-notice');
    this.notice.setAttribute('role', 'status');
    this.panel.hidden = this.tools.hidden = this.dock.hidden = this.notice.hidden = true;
    document.body.append(this.panel, this.tools, this.dock, this.notice);
    this.chat = new Drafts(this);
    this.manage = new Management(this);
    this.catalog = new Catalog(this);
    this.sources = attachSources(this);
    this.listen();
    this.queue = Promise.resolve();
    this.ready = this.initialize();
  }
  async initialize() {
    if (this.bridge) {
      try {
        const rows = await this.bridge('highlight-offline', []);
        if (Array.isArray(rows)) for (const draft of rows) this.chat.offline.set(draft.id, draft);
      } catch (error) {
        this.error(error);
      }
    }
    await this.refresh();
    try {
      const roster = await this.api.settings?.companions?.();
      if (Array.isArray(roster?.profiles)) this.profiles = roster.profiles;
    } catch (error) {
      this.error(error);
    }
  }
  current() {
    return this.data;
  }
  mark(id) {
    return this.data.marks.find((m) => m.id === id);
  }
  color(id) {
    const hex = this.data.colors.find((c) => c.id === id)?.hex;
    return /^#[a-f0-9]{6}$/iu.test(hex) ? hex : '#f5c852';
  }
  colorName(id) {
    return this.data.colors.find((c) => c.id === id)?.name || '黄色';
  }
  setColor(id) {
    this.lastColor = id;
    if (this.bridge) this.bridge('highlight-color', [id]).catch((e) => this.error(e));
    else
      try {
        window.localStorage.setItem(storageKey, id);
      } catch {
        this.notify('最近颜色只在本次打开期间保留');
      }
  }
  adopt(data) {
    if (!data || !['colors', 'marks', 'drafts', 'threads'].every((key) => Array.isArray(data[key])))
      throw Error('无法核对个人工作区的划线记录。');
    this.data = data;
    const current = this.chat.active;
    const stored = current && data.drafts.find((d) => d.id === current.id && d.revision === current.revision);
    if (stored && !this.chat.timer) {
      for (const ref of current.refs) {
        const saved = stored.refs.find((r) => r.markId === ref.markId);
        if (saved?.parts && !ref.parts) ref.parts = saved.parts;
        if (saved?.pinnedThought && ref.withThought) ref.pinnedThought = saved.pinnedThought;
      }
    }
    this.sources.schedule();
    document.dispatchEvent(new CustomEvent('highlights-changed', { detail: data }));
    if (this.mode === 'list') this.catalog.update();
    return data;
  }
  enqueue(task) {
    const result = this.queue.then(async () => this.adopt(await task()));
    // An individual failed edit must not prevent later edits or the next refresh.
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
  change(cmd) {
    return this.enqueue(() => this.api.highlights.change(cmd));
  }
  async refresh() {
    try {
      return await this.enqueue(() => this.api.highlights.read());
    } catch (error) {
      this.error(error);
    }
  }
  async add(input) {
    await this.ready;
    const color = this.data.colors.some((c) => c.id === this.lastColor) ? this.lastColor : 'yellow';
    const before = new Set(this.data.marks.filter((m) => !m.retired).map((m) => m.id));
    const result = await this.change({
      type: 'mark',
      mark: markInput({ ...input, color: input.color || color }),
    });
    const mark = result.marks.find((m) => m.id === result.savedId);
    if (!mark) throw Error('未能保存划线，请重试。');
    if (!before.has(mark.id))
      this.notify('已划线 · ' + this.colorName(mark.color), () => {
        const live = this.mark(mark.id);
        if (!live || live.updatedAt !== mark.updatedAt) throw Error('划线已变化，请从我的划线核对。');
        return this.change({ type: 'remove', ids: [mark.id], keepThought: true });
      });
    return mark;
  }
  async list(kind, id) {
    await this.chat.flush();
    await this.refresh();
    this.catalog.open(contextOf(kind), id);
  }
  show(ids, from) {
    const marks = ids.map((id) => this.mark(id)).filter((m) => m && !m.unavailable && !m.retired);
    if (!marks.length) return this.notify('划线已变化，请刷新。');
    const rect = from?.getBoundingClientRect?.() || from;
    if (marks.length === 1) return this.manage.show(marks[0], rect);
    this.present(
      '选择一条划线',
      stack(...marks.map((m) => line(excerpt(m), sourceLabel(m), () => this.manage.details(m)))),
      row(),
    );
  }
  error(error) {
    this.notify(error?.message || '暂时无法连接个人工作区，输入已保留。');
  }
  notify(text, undo) {
    clearTimeout(this.noticeTimer);
    const host = currentHost();
    host.append(this.notice);
    this.notice.replaceChildren(el('span', '', text));
    if (undo)
      this.notice.append(
        button('撤销', async () => {
          await undo();
          this.notify('已撤销');
        }),
      );
    this.notice.hidden = false;
    this.noticeTimer = setTimeout(
      () => {
        this.notice.hidden = true;
      },
      undo ? 5600 : 3900,
    );
  }
  hideTools() {
    this.tools.hidden = true;
  }
  float(content, anchor) {
    if (this.standalone && !anchor) {
      this.present('划线工具', stack(content), row());
      return;
    }
    currentHost().append(this.tools);
    this.tools.hidden = false;
    this.tools.replaceChildren(content);
    const width = this.tools.offsetWidth,
      height = this.tools.offsetHeight;
    const x = anchor ? (anchor.left + anchor.right - width) / 2 : (innerWidth - width) / 2;
    const y = !anchor
      ? innerHeight - height - 20
      : anchor.top > height + 12
        ? anchor.top - height - 7
        : anchor.bottom + 7;
    this.tools.style.left = Math.max(6, Math.min(innerWidth - width - 6, x)) + 'px';
    this.tools.style.top = Math.max(6, Math.min(innerHeight - height - 6, y)) + 'px';
  }
  present(title, body, footer, back, mode = 'sheet') {
    if (this.mode === 'compose' && mode !== 'compose') this.chat.flush();
    if (mode === 'compose' && visible('#discussion-panel'))
      document.getElementById('close-discussion').click();
    if (this.panel.hidden) this.trigger = document.activeElement;
    if (this.notice.querySelector('button')) this.notice.hidden = true;
    this.hideTools();
    this.mode = mode;
    this.back = back;
    this.panel.className = 'hl-ui hl-panel hl-' + mode;
    if (this.standalone) this.panel.classList.add('hl-standalone');
    const host = currentHost();
    host.append(this.panel);
    this.panel.hidden = false;
    this.dock.hidden = true;
    document.body.classList.toggle(
      'hl-split',
      !this.standalone && host === document.body && ['compose', 'list'].includes(mode),
    );
    const label = typeof title === 'string' ? el('strong', '', title) : title;
    label.classList.add('hl-grow');
    const top = row(
      back && button('‹', back, 'hl-icon', '返回'),
      label,
      mode === 'compose' &&
        !this.standalone &&
        button('⤢', () => this.panel.classList.toggle('hl-expanded'), 'hl-icon', '展开或收起讨论'),
      button(
        mode === 'compose' && !this.standalone ? '⌄' : '×',
        () => this.close(),
        'hl-icon',
        mode === 'compose' && !this.standalone ? '收起讨论' : '关闭',
      ),
    );
    top.classList.add('hl-head');
    footer.classList.add('hl-foot');
    const scroll = el('div', 'hl-scroll', body);
    this.panel.replaceChildren(top, scroll, footer);
    this.panel.focus({ preventScroll: true });
    top.onpointerdown = (event) => {
      if (mode !== 'compose' || event.target.closest('button') || event.pointerType !== 'touch') return;
      const y = event.clientY;
      top.setPointerCapture?.(event.pointerId);
      top.onpointerup = (end) => {
        if (y - end.clientY > 42) this.panel.classList.add('hl-expanded');
        if (end.clientY - y > 42) {
          if (this.panel.classList.contains('hl-expanded')) this.panel.classList.remove('hl-expanded');
          else this.close();
        }
      };
    };
  }
  hide() {
    this.panel.hidden = true;
    this.panel.replaceChildren();
    this.mode = null;
    this.hideTools();
    this.quality?.reset();
    document.body.classList.remove('hl-split');
    this.trigger?.focus?.({ preventScroll: true });
  }
  async close() {
    this.hide();
    this.dock.hidden = true;
    await this.chat.flush();
    if (this.standalone) {
      await this.exit(this.chat.readerDock());
      return;
    }
    if (this.targetVisible && this.chat.active) {
      this.dock.hidden = false;
      currentHost().append(this.dock);
      this.dock.replaceChildren(
        button(this.chat.title + ' · ' + this.chat.active.refs.length + ' 段', () => this.chat.render()),
        button(
          '×',
          () => {
            this.targetVisible = false;
            this.dock.hidden = true;
          },
          'hl-icon',
          '收起草稿标题',
        ),
      );
    }
  }
  async leaveScene() {
    if (visible('#writing-view')) return !!(await this.writing?.leave());
    if (visible('#vaultWorkspace')) return !!(await this.vault?.leave());
    return true;
  }
  async locate(mark, back) {
    this.hide();
    if (this.sources.locate(mark)) return this.returnLink(back);
    if (
      (mark.kind === 'book' || (mark.kind === 'reply' && mark.sourceId.startsWith('chapter:'))) &&
      !this.bridge
    ) {
      const request = new CustomEvent('highlight-locate', { detail: mark });
      document.dispatchEvent(request);
      if (await request.finished) return this.returnLink(back);
    } else if (['work', 'note'].includes(mark.kind)) {
      const writing = mark.kind === 'work';
      const here = visible(writing ? '#writing-view' : '#vaultWorkspace');
      if (!this.bridge && !here) {
        if (!(await this.leaveScene())) return back();
        if (visible('#reader-view')) {
          const request = new CustomEvent('highlight-return', { detail: {} });
          document.dispatchEvent(request);
          await request.detail.promise;
        }
      }
      if (!writing && !this.bridge && !visible('#vaultWorkspace') && visible('#shelf-home')) {
        const ready = new Promise((resolve) => {
          const timer = setTimeout(() => resolve(false), 3500);
          this.onVault = () => {
            clearTimeout(timer);
            resolve(true);
          };
        });
        document.querySelector('#open-vault')?.click();
        await ready;
      }
      const handler = writing ? this.writing : this.vault;
      if (handler && (await handler.open(mark))) {
        if (this.sources.locate(mark)) return this.returnLink(back);
      }
    }
    if (['review', 'research', 'viewpoint'].includes(mark.kind) && !this.bridge) {
      const request = new CustomEvent('highlight-reflection', { detail: mark });
      document.dispatchEvent(request);
      if ((await request.finished) && this.sources.locate(mark)) return this.returnLink(back);
    }
    if (this.bridge && this.reveal?.id !== mark.id && (await this.bridge('highlight-locate', [mark])))
      return back?.();
    if (['mine', 'reply'].includes(mark.kind)) {
      const t = this.chat.threads.find((th) => th.id === mark.sourceId);
      if (t) {
        this.chat.resume(t);
        this.sources.locate(mark);
        return;
      }
    }
    this.manage.details(mark, back);
    this.notify('暂时无法定位这个版本，保留原摘录。');
  }
  returnLink(back) {
    if (!back) return;
    this.dock.replaceChildren(
      button('‹ 返回划线', back),
      button('×', () => this.close(), 'hl-icon', '关闭返回入口'),
    );
    currentHost().append(this.dock);
    this.dock.hidden = false;
  }
  listen() {
    document.addEventListener('highlight-context', ({ detail }) => {
      this.book = detail.id;
    });
    document.addEventListener('reader-close', async () => {
      await this.chat.flush();
      await this.exit?.(this.standalone ? this.chat.readerDock() : []);
    });
    document.addEventListener('highlight-error', ({ detail }) => this.error(detail));
    document.addEventListener(
      'pointerdown',
      (event) => {
        if (!this.tools.contains(event.target)) this.hideTools();
      },
      true,
    );
    document.addEventListener(
      'keydown',
      (event) => {
        if (event.key !== 'Escape' || event.isComposing) return;
        if (!this.tools.hidden) this.hideTools();
        else if (!this.panel.hidden && this.panel.parentElement === currentHost()) {
          if (this.back) this.back();
          else this.close();
        } else return;
        event.preventDefault();
        event.stopImmediatePropagation();
      },
      true,
    );
    window.addEventListener('resize', () => this.hideTools());
    window.addEventListener('focus', () => this.refresh());
    window.addEventListener('pagehide', () => this.chat.flush());
    document.addEventListener(
      'close',
      (event) => {
        if (event.target.contains(this.panel)) this.close();
      },
      true,
    );
  }
}

export function highlightEntry(kind, id) {
  const box = el('span', 'hl-entries');
  box.append(
    button(
      '我的划线',
      () => highlightUI().list(kind, id || (kind === 'book' && highlightUI().book)),
      'hl-entry',
      '我的划线',
    ),
  );
  box.append(button('', () => highlightUI().list(), 'hl-search', '搜索全部划线'));
  box.append(button('', () => highlightUI().chat.history(), 'hl-drafts', '草稿与讨论'));
  return box;
}
