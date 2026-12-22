import { bindSource } from '../highlights/sources.js';
import { highlightUI, highlightEntry } from '../highlights/workspace.js';
import { renderManuscript } from './markdown.js';
import { button, element } from '../reflection-fields.js';
import { createDiscussionLayout } from '../discussion-layout.js';
import { createQualityPanel } from '../discussion-quality.js';
import { mountSpread } from '../spread.js';
import { createWritingHome, phaseBadge } from './home.js';
import { chooseMaterials, createDialogs, row } from './dialogs.js';
import { bindManuscript, createEditor, showManuscript } from './editor.js';
import { renderConversation } from './conversation.js';

const commandIcons = {
  materials: 'folder',
  discuss: 'discussion',
  edit: 'start-writing',
  versions: 'history',
  revise: 'start-writing',
  publish: 'archive',
  undo: 'undo',
  finalize: 'check',
  save: 'save',
};

export async function mountWriting({ api, feedback, enter, leave }) {
  const { writing } = api;
  const initial = await writing.list();
  if (!initial) return {};
  const get = (name) => document.getElementById('writing-' + name);
  const view = get('view');
  const status = get('status');
  const context = get('context');
  const actions = get('actions');
  const paper = get('paper');
  const chat = get('chat');
  const list = element('div', 'writing-messages');
  list.id = 'writing-messages';
  list.tabIndex = 0;
  list.setAttribute('aria-label', '写作讨论记录');
  const quality = createQualityPanel(chat, list, api.quality, 'writing-');
  const layout = createDiscussionLayout(chat, list);
  view.addEventListener('keydown', (event) => {
    if (
      event.key !== 'Escape' ||
      event.isComposing ||
      event.defaultPrevented ||
      document.querySelector('dialog[open]')
    )
      return;
    if (layout.collapse()) event.preventDefault();
  });
  const back = get('back');
  const destination = back.textContent.trim();
  const modal = get('modal');
  const dialogs = createDialogs(modal);
  const home = createWritingHome({
    initial,
    writing,
    dialogs,
    open: (seed) => run(() => open(seed)),
    report: feedback,
  });
  let work, seed, roster, form, conversation, editor, preview;
  let busy = false;
  let side = false;
  let streaming = false;
  const positions = new Map();
  let comparison;

  function notice(text, error = false) {
    if (view.hidden) return feedback(text, error);
    status.textContent = text;
    status.classList.toggle('writing-error', error);
  }
  function fail(error) {
    notice(error.message || '操作未完成，请重试。', true);
  }
  function locked() {
    return work?.phase === 'final' || work?.phase === 'published';
  }
  function identity() {
    return { id: work.id, version: work.version };
  }
  function actionable() {
    return !busy && !modal.open;
  }
  async function run(job) {
    if (!actionable()) return;
    busy = true;
    quality.setBusy(true);
    status.textContent = '';
    actions.inert = back.disabled = true;
    const composer = chat.querySelector('.writing-compose');
    if (composer) composer.inert = true;
    try {
      await job();
    } catch (error) {
      fail(error);
    } finally {
      busy = false;
      quality.setBusy(false);
      actions.inert = back.disabled = false;
      if (composer) composer.inert = false;
    }
  }
  async function changes(op, key) {
    work = await writing.change({ ...identity(), op, ...(key === undefined ? {} : { key }) });
  }
  function change(op, key) {
    void run(async () => {
      await changes(op, key);
      if (['apply', 'restore', 'branch', 'undo', 'finalize', 'revise'].includes(op)) {
        form.selection = undefined;
        form.action = 'discuss';
        side = false;
      }
      if (op === 'branch') {
        seed = {};
        form = { text: '', action: 'discuss' };
      }
      render();
      if (op === 'finalize') notice('已在 Mac 上定稿。');
      if (op === 'protect') notice('已保护这段文字。可在「版本」中解除保护。');
      if (op === 'apply' || op === 'undo') notice(op === 'undo' ? '已撤销上一次修改。' : '已采纳修改。');
    });
  }
  function choose(selection, action) {
    if (!actionable()) return;
    Object.assign(form, { selection, action });
    if (!side) layout.reset(window.innerWidth <= 900);
    side = true;
    render();
    conversation.focus();
  }
  function dismiss() {
    if (!actionable()) return;
    side = false;
    form.selection = undefined;
    form.action = 'discuss';
    render();
  }

  async function ensure(title, idea = '') {
    if (!work) {
      const opening = Array.from(idea.split(/\r?\n/, 1)[0]).slice(0, 32).join('');
      work = await writing.create({
        title: title || seed.title || opening,
        projectId: seed.projectId || null,
        idea: idea.slice(0, 8000).toWellFormed(),
      });
    }
  }
  function materials(request) {
    if (!actionable()) return;
    chooseMaterials({
      work,
      sources: home.catalog().sources,
      includeSources: !request,
      dialogs,
      async save(sources, permissions) {
        if (!request) {
          home.setCatalog(await writing.sources(sources));
          if (work) work = await writing.get(work.id);
        }
        for (const { op, key } of permissions) await changes(op, key);
        if (!request) render();
      },
      onSaved: request ? () => run(() => generate(request)) : undefined,
    });
  }
  function ask(request) {
    if (!actionable()) return;
    if (request.action !== 'discuss' && work?.materials.length) materials(request);
    else void run(() => generate(request));
  }
  async function cancel() {
    if (!streaming) return;
    try {
      await writing.cancel(work.id);
    } catch (error) {
      fail(error);
    }
  }
  async function generate(request) {
    await ensure(seed.title, request.question);
    const update = conversation.stream(request);
    streaming = true;
    try {
      work = await writing.ask({ ...identity(), ...request }, update);
      const last = work.turns.at(-1);
      if (!request.retryOf) form.text = '';
      if (last?.state === 'complete') {
        if (request.action === 'draft' || request.action === 'rewrite') {
          side = false;
          form.selection = undefined;
          form.action = 'discuss';
          if (request.action === 'draft') positions.delete(work.id);
        }
      } else if (last) notice(last.error || '生成未完成，收到的文字已保留。', true);
    } finally {
      streaming = false;
      render();
      if (!chat.hidden) conversation.focus();
    }
  }

  async function save(data) {
    if (!work && data.title === '未命名作品' && !data.body.trim()) return;
    await ensure(data.title);
    work = await writing.edit({ ...identity(), ...data });
  }
  function edit() {
    if (!actionable()) return;
    const caret = form.selection?.start ?? preview?.editorOffset();
    side = false;
    quality.reset();
    clearPanes();
    chat.hidden = true;
    paper.hidden = false;
    form.selection = undefined;
    form.action = 'discuss';
    const finish = () =>
      run(async () => {
        await editor.finish();
        editor = undefined;
        render();
      });
    actions.replaceChildren(command('save', '完成编辑', finish, 'primary'));
    editor = createEditor(paper, {
      title: work?.title || seed.title || '',
      body: work?.body || '',
      caret,
      save,
      finish,
      discard() {
        dialogs.show(
          '放弃未保存的修改？',
          [element('p', '', '本次尚未保存的标题和正文将丢失。已保存的版本会保留在 Mac 上。')],
          '放弃修改并返回' + destination,
          async () => {
            editor.dispose();
            editor = undefined;
            await goHome();
          },
          { cancelLabel: '继续编辑' },
        );
      },
    });
  }

  function versions() {
    if (!actionable()) return;
    const items = [];
    const use = (label, op, key) =>
      button(label, () => {
        if (op === 'branch' && form.text.trim()) {
          dialogs.show(
            '另存为新作？',
            [element('p', '', '新作只保留所选版本的标题和正文。当前未发送的输入将丢失。')],
            '另存为新作',
            undefined,
            { onSaved: () => change(op, key) },
          );
          return;
        }
        modal.close();
        change(op, key);
      });
    for (const text of work.protectedText) {
      items.push(element('blockquote', 'writing-quote', text));
      if (!locked()) items.push(use('解除保护', 'unprotect', text));
    }
    for (const revision of [...work.revisions].reverse()) {
      const details = element('details');
      const summary = element(
        'summary',
        '',
        '第 ' +
          revision.version +
          ' 版 · ' +
          revision.title +
          '　' +
          new Date(revision.createdAt).toLocaleString('zh-CN'),
      );
      const controls = row(phaseBadge(revision.phase), use('另存为新作', 'branch', String(revision.version)));
      if (!locked() && revision.version !== work.version)
        controls.append(use('恢复此版本', 'restore', String(revision.version)));
      const historical = element('div', 'writing-preview');
      renderManuscript(historical, revision.body);
      // Omit the renderer's terminal separator so a historical excerpt ends at the last block.
      if (historical.lastChild?.nodeType === 3 && historical.lastChild.data === '\n')
        historical.lastChild.remove();
      bindSource(historical, {
        kind: 'work',
        sourceId: work.id,
        version: String(revision.version),
        title: revision.title,
      });
      details.append(summary, historical, controls);
      items.push(details);
    }
    if (!items.length) items.push(element('p', '', '完成一次编辑即可保留版本。'));
    dialogs.show('版本与原文保护', items);
  }
  async function publish() {
    const { token, path, historyPath, content, edition } = await writing.preview(work.id, work.version);
    const targets = element('div', 'writing-destinations');
    targets.append(
      element('p', '', edition === 1 ? '将同时写入以下两个文件' : '将更新正文并写入新的历史版本'),
      element('code', '', path),
      element('code', '', historyPath),
    );
    dialogs.show(
      '核对发布内容',
      [
        element(
          'strong',
          '',
          work.title + '　·　第 ' + edition + ' 次发布　·　' + work.body.replace(/\s/g, '').length + ' 字',
        ),
        targets,
        element('small', '', '仅将下方标题和正文发布到私人知识库。讨论、素材和草稿保留在 Mac 上。'),
        element('pre', 'writing-preview', content),
      ],
      edition === 1 ? '确认发布' : '确认更新',
      async () => {
        try {
          work = await writing.publish(token);
          render();
          notice('已发布到私人知识库。');
        } catch (error) {
          notice('尚未确认发布成功。' + error.message + ' 请先重新预览同一定稿并核对，再继续修订。', true);
        }
      },
      { onCancel: () => void writing.cancelPreview(token).catch(fail) },
    );
  }

  function command(name, label, action, style) {
    const node = button(label, action, style);
    node.id = 'writing-' + name;
    node.classList.add('ui-icon-' + commandIcons[name]);
    return node;
  }
  function toolbar() {
    const hasBody = Boolean(work?.body.trim());
    const title = work?.title || seed.title || '新作品';
    const group = home.catalog().projects.find((p) => p.id === (work?.projectId || seed.projectId));
    const label = element('strong', '', group ? group.name + ' / ' + title : title);
    label.title = label.textContent;
    context.replaceChildren(label, phaseBadge(work?.phase || 'idea'));
    actions.replaceChildren(
      command('materials', '取材' + (work?.materials.length ? ' · ' + work.materials.length : ''), () =>
        materials(),
      ),
    );
    if (highlightUI()) actions.prepend(highlightEntry('work', work?.id));
    if (hasBody) {
      const discuss = command('discuss', side ? '关闭讨论' : '全文讨论', () =>
        side ? dismiss() : choose(undefined, 'discuss'),
      );
      discuss.setAttribute('aria-controls', chat.id);
      discuss.setAttribute('aria-expanded', String(side));
      actions.append(discuss);
    }
    if (!locked()) actions.append(command('edit', hasBody ? '编辑' : '直接写', edit));
    if (hasBody || work?.revisions.length) actions.append(command('versions', '版本', versions));
    if (locked()) {
      actions.append(command('revise', '继续修订', () => change('revise')));
      if (work.phase === 'final')
        actions.append(command('publish', '发布到知识库', () => run(publish), 'primary'));
    } else if (hasBody) {
      if (work.undo?.length) actions.append(command('undo', '撤销', () => change('undo')));
      actions.append(command('finalize', '定稿', () => change('finalize'), 'primary'));
    }
  }
  function clearPanes() {
    if (!side) layout.reset();
    preview?.dispose();
    preview = undefined;
    if (!side) comparison = undefined;
    conversation = undefined;
    list.replaceChildren();
    paper.replaceChildren();
    chat.replaceChildren();
  }
  function mountPreview() {
    // 重绘前 work 可能已切到另一稿。位置始终归打开此预览的作品，讨论对照另存。
    const { id } = work;
    const comparing = side;
    const position = comparison ?? positions.get(id);
    const menu = get('selection');
    const { page, prose } = showManuscript(paper, work);
    const pager = mountSpread({
      host: paper,
      flow: page,
      body: prose,
      toolbar: actions,
      anchor: position?.anchor ?? 0,
      onRender() {
        menu.hidden = true;
      },
    });
    const manuscript = bindManuscript(paper, prose, {
      work,
      menu,
      locked: locked(),
      active: form.selection,
      tables: position?.tables,
      reveal: pager && ((range) => pager.reveal(range)),
      choose,
      protect: (text) => change('protect', text),
      notice,
    });
    if (!pager) paper.scrollTop = position?.scroll ?? 0;
    else if (manuscript.range) pager.reveal(manuscript.range);
    function currentAnchor() {
      pager?.settle();
      return pager?.anchor ?? 0;
    }
    return {
      editorOffset: () => manuscript.editorOffset(currentAnchor()),
      dispose() {
        const saved = {
          anchor: currentAnchor(),
          scroll: paper.scrollTop,
          tables: manuscript.tablePositions(),
        };
        if (comparing) comparison = saved;
        else positions.set(id, saved);
        pager?.destroy();
        manuscript.dispose();
      },
    };
  }
  function render() {
    clearPanes();
    toolbar();
    paper.hidden = !work?.body.trim();
    chat.hidden = !paper.hidden && !side;
    if (!paper.hidden) preview = mountPreview();
    if (chat.hidden) quality.reset();
    else {
      conversation = renderConversation(chat, {
        list,
        sizeToggle: layout.toggle,
        quality,
        work,
        locked: locked(),
        form,
        roster,
        choose,
        close: dismiss,
        change,
        ask,
        cancel,
      });
    }
  }
  async function open(next, active = () => true) {
    if (!view.hidden) return;
    const loaded = next.id ? await writing.get(next.id) : undefined;
    let settings;
    try {
      settings = await api.settings.companions();
    } catch (error) {
      feedback('暂时无法加载写作伙伴。' + error.message, true);
    }
    if (!active()) return;
    home.remember();
    await enter();
    seed = next;
    work = loaded;
    roster = settings;
    form = { text: seed.text || '', action: 'discuss' };
    side = false;
    view.hidden = false;
    render();
    if (paper.hidden) conversation.focus();
    else back.focus();
  }
  async function goHome() {
    side = false;
    quality.reset();
    clearPanes();
    work = seed = roster = form = undefined;
    view.hidden = true;
    context.replaceChildren();
    actions.replaceChildren();
    leave();
    await home.restore();
  }
  back.onclick = () =>
    run(async () => {
      if (editor) {
        await editor.finish();
        editor = undefined;
        render();
      }
      if (form.text.trim() && form.text !== seed.text) {
        dialogs.show(
          '还有未发送的内容',
          [element('p', '', '返回' + destination + '将放弃输入框中的文字。已经保存的正文和讨论会保留。')],
          '放弃输入并返回',
          goHome,
          { cancelLabel: '继续写' },
        );
      } else await goHome();
    });
  view.addEventListener('click', (event) => {
    const link = event.target.closest('a');
    if (!link) return;
    event.preventDefault();
    if (/^https?:\/\//i.test(link.href)) void api.library.openLink(link.href).catch(fail);
  });
  const ui = highlightUI();
  if (ui) {
    const leave = async () => {
      if (view.hidden) return true;
      if (!actionable() || editor || (form.text.trim() && form.text !== seed.text)) {
        notice('请先完成编辑或保存当前问题，再打开其他原文。');
        return false;
      }
      await goHome();
      return true;
    };
    ui.writing = {
      leave,
      async open(mark) {
        if (!actionable() || editor) return false;
        if (work?.id !== mark.sourceId) {
          if (!(await leave())) return false;
          await open({ id: mark.sourceId });
        }
        if (String(work?.version) !== mark.version) versions();
        return true;
      },
    };
  }
  return {
    async fromViewpoint(id, active) {
      if (!actionable() || !view.hidden) return;
      const next = await writing.startFromViewpoint(id);
      if (active()) await open(next, active);
    },
  };
}
