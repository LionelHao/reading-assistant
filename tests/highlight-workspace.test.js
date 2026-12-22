import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setImmediate as settle } from 'node:timers/promises';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { createHighlights } from '../src/main/application/highlights.ts';
import { installHighlights } from '../src/renderer/highlights/workspace.js';
import { bindSource, rangeOf } from '../src/renderer/highlights/sources.js';
import {
  cut,
  groupsOf,
  onlyText,
  routeLabel,
  markInput,
  sourceLabel,
} from '../src/renderer/highlights/model.js';

function part(text, start = 0) {
  return { start, text, end: start + text.length };
}
function book(title, text) {
  return { kind: 'book', sourceId: randomUUID(), title, parts: [part(text)] };
}
function work(title, text) {
  return { kind: 'work', sourceId: randomUUID(), title, version: '1', parts: [part(text)] };
}
const colors = [
  { id: 'red', hex: '#f29787', name: '红色' },
  { id: 'yellow', hex: '#f5c852', name: '黄色' },
  { id: 'green', hex: '#76bf9e', name: '绿色' },
];

async function fixture(t) {
  const dom = new JSDOM('<body></body>', { url: 'https://example.invalid/' });
  const { window } = dom;
  for (const name of ['window', 'document', 'CustomEvent', 'innerWidth', 'innerHeight']) {
    const prior = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value: window[name] });
    t.after(() => {
      if (prior) Object.defineProperty(globalThis, name, prior);
      else delete globalThis[name];
    });
  }
  const sends = [];
  const threads = [];
  let records = { marks: [], colors: [...colors], drafts: [], sent: {} };
  const api = createHighlights({
    async transaction(run, write = true) {
      const next = structuredClone(records);
      const result = await run(next);
      if (write) records = next;
      return structuredClone(result);
    },
    async threads() {
      return structuredClone(threads);
    },
    async validate() {},
    async available() {
      return true;
    },
    async send(draft, envelope, route) {
      const id = draft.threadId || randomUUID();
      sends.push({ draft, envelope, id });
      let target = threads.find((t) => t.id === id);
      if (!target) {
        target = { id, turns: [], title: draft.question, ...route };
        threads.push(target);
      }
      target.turns.push({
        id: randomUUID(),
        state: 'complete',
        question: draft.question,
        reply: '**就这里。**',
        refs: envelope.refs,
      });
      return id;
    },
  });
  const ui = installHighlights({ highlights: api }, { device: 'iPad' });
  t.after(() => {
    clearTimeout(ui.noticeTimer);
    clearTimeout(ui.chat.timer);
    window.close();
  });
  await ui.ready;
  const find = (selector) => window.document.querySelector(selector);
  const click = async (text, root = ui.panel) => {
    const control = [...root.querySelectorAll('button')].find(
      (b) => b.getAttribute('aria-label') === text || b.textContent.trim() === text,
    );
    assert.ok(control, '找不到 ' + text + ' in ' + root.textContent);
    assert.equal(control.disabled, false, text + ' 不可用');
    control.click();
    await settle();
  };
  function type(selector, text) {
    const input = find(selector);
    assert.ok(input, selector);
    input.value = text;
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  }
  return { ui, api, find, type, click, sends, window };
}

test('101 AC-1/3 · 阅读选区静默保存，编辑器保留原生选字，点线换色后最近色生效', async (t) => {
  const { ui, find, type, click, window, sends } = await fixture(t);
  document.body.insertAdjacentHTML(
    'beforeend',
    '<article>正文中<b>一段文字</b></article><div contenteditable="true">输入</div>',
  );
  const node = find('article');
  bindSource(node, { kind: 'note', sourceId: 'Daily/2026-12-22.md', title: '日记', version: 'abc' });
  const select = async (el, part) => {
    const selection = window.getSelection();
    const range = rangeOf(el, part);
    assert.ok(range);
    selection.removeAllRanges();
    selection.addRange(range);
    el.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true }));
    el.dispatchEvent(new window.MouseEvent('pointerup', { bubbles: true }));
    await settle();
  };
  await select(node, part('中一段', 2));
  const [first] = ui.current().marks;
  assert.equal(first.parts[0].text, '中一段');
  assert.equal(first.color, 'yellow');
  assert.equal(ui.tools.hidden, true);
  assert.equal(ui.panel.hidden, true);
  await select(find('[contenteditable]'), part('输入'));
  assert.equal(ui.current().marks.length, 1);
  ui.show([first.id]);
  await click('添加更多颜色', ui.tools);
  type('[aria-label="给颜色命名"]', '要回看');
  await click('保存并使用');
  const second = await ui.add(work('草稿', '只是一句。'));
  assert.equal(ui.colorName(second.color), '要回看');
  assert.equal(ui.mark(first.id).color, second.color);
  assert.equal(sends.length, 0);
});

test('101 AC-2 · 按原页保留位置，分离中间裁剪与原划线，不截断 Emoji', () => {
  const parts = [
    { page: 1, ...part('第一段\n32\n图 2\n亲自写。', 3) },
    { page: 2, ...part('🙂方案') },
  ];
  const body = onlyText(parts);
  assert.deepEqual(
    body.map((p) => [p.page, p.start, p.text]),
    [
      [1, 3, '第一段'],
      [1, 14, '亲自写。'],
      [2, 0, '🙂方案'],
    ],
  );
  assert.equal(cut(parts, 1, 0, 1), parts);
  assert.deepEqual(
    cut(parts, 1, 2, 3)
      .slice(-2)
      .map((p) => p.text),
    ['🙂', '案'],
  );
  assert.equal(parts[1].text, '🙂方案');
});

test('101 AC-3/4 · 跨关键词选择书摘与手稿，独立归属、发送、草稿裁剪互不改写', async (t) => {
  const { ui, find, type, click, sends } = await fixture(t);
  const a = await ui.add(book('海风里的信', '老余在等。'));
  const b = await ui.add(work('雨停以前', '父亲看着我。'));
  assert.equal(groupsOf(ui.current(), { kind: 'book', term: '父亲' }).length, 0);
  assert.equal(routeLabel({ route: 'auto' }, [a, b]), '雨停以前 · 局部讨论');
  assert.equal(routeLabel({ route: 'auto' }, [a, book('慢车', '信')]), '跨书讨论');
  await ui.list();
  type('input[type="search"]', '等');
  await click('多选');
  find('.hl-item').click();
  type('input[type="search"]', '父亲');
  find('.hl-item').click();
  await click('一起讨论');
  assert.deepEqual(
    ui.chat.active.refs.map((r) => r.markId),
    [a.id, b.id],
  );
  await click('调整');
  const selection = find('textarea[readonly]');
  selection.setSelectionRange(0, 2);
  selection.dispatchEvent(new window.Event('select'));
  await click('只留选中');
  await click('更新引用');
  assert.equal(ui.mark(a.id).parts[0].text, '老余在等。');
  assert.equal(ui.chat.active.refs[0].parts[0].text, '老余');
  find('.hl-head .hl-main').click();
  [...ui.panel.querySelectorAll('.hl-line')].find((b) => b.textContent.includes('独立讨论')).click();
  type('textarea[aria-label="写下你的问题"]', '谁在等谁？');
  await ui.chat.flush();
  assert.equal(sends.length, 0);
  await Promise.all([ui.chat.send(), ui.chat.send()]);
  assert.equal(sends.length, 1);
  assert.equal(sends[0].draft.route, 'independent');
  assert.equal(ui.chat.thread.id, sends[0].id);
  assert.equal(ui.chat.links(b).length, 1);
  assert.equal(find('.hl-messages strong:last-child').textContent, '就这里。');
});

test('101 AC-3/5 · 取消保留想法、跨来源归属、不带前文另问保留原草稿与引用顺序', async (t) => {
  const { ui, find, type, click, sends } = await fixture(t);
  const a = await ui.add({ ...book('海风', '父亲看表'), thought: '我的想法' });
  const b = await ui.add(work('手稿', '未公开段落'));
  ui.chat.start([a.id, b.id]);
  ui.chat.active.refs[0].withThought = true;
  type('.hl-panel textarea', '问题原文');
  await ui.chat.flush();
  await click('不带前文另问');
  const checks = ui.panel.querySelectorAll('input[type="checkbox"]');
  checks[1].click();
  await click('另问');
  assert.equal(find('.hl-panel textarea').value, '');
  assert.deepEqual(ui.chat.active.refs, [{ markId: a.id }]);
  type('.hl-panel textarea', '单独问');
  await ui.chat.send();
  assert.equal(sends.length, 1);
  assert.equal(sends[0].draft.route, 'fork');
  assert.equal(sends[0].envelope.refs[0].thought, undefined);
  assert.equal(ui.chat.thread.isolated, true);
  await click('返回原问题');
  assert.equal(ui.chat.active.question, '问题原文');
  assert.equal(ui.chat.active.refs.length, 2);
  await ui.list('book');
  await click('管理划线 父亲看表');
  await click('取消划线');
  await click('确认取消');
  assert.equal(groupsOf(ui.current(), { term: '父亲' }).length, 0);
  assert.equal(groupsOf(ui.current(), { term: '想法', thoughts: true }).length, 1);
  await click('撤销', ui.notice);
  assert.equal(ui.mark(a.id).thought, '我的想法');
  assert.equal(ui.chat.thread, undefined);
});

test('101 AC-4/6 · 加入有两份草稿的讨论，选定目标，保留原问题。断开时不发送', async (t) => {
  const { ui, api, sends, type, click } = await fixture(t);
  const a = await ui.add(book('慢车', '等'));
  const b = await ui.add(work('手稿', '门口'));
  ui.chat.start([a.id]);
  type('.hl-panel textarea', '开始');
  await ui.chat.send();
  const thread = ui.chat.thread;
  for (const question of ['待补充', '另一份']) {
    ui.chat.open(ui.chat.blank({ threadId: thread.id, question }), true);
    await ui.chat.flush();
  }
  ui.chat.start([b.id]);
  type('.hl-panel textarea', '一半问题');
  await ui.chat.flush();
  ui.chat.join(thread, ui.chat.active.refs, null, ui.chat.active);
  const choice = [...ui.panel.querySelectorAll('.hl-line')].find((button) =>
    button.textContent.includes('另一份'),
  );
  choice.click();
  await click('只加引用');
  await ui.chat.flush();
  assert.equal(ui.chat.active.question, '另一份');
  assert.equal(ui.chat.slots.find((d) => d.question === '待补充').refs.length, 0);
  assert.equal(ui.chat.slots.find((d) => d.question === '一半问题').refs.length, 1);
  assert.equal(ui.chat.slots.find((d) => d.question === '另一份').refs[0].markId, b.id);
  const previous = api.change;
  api.change = async () => {
    throw Error('离线');
  };
  type('.hl-panel textarea', '离线问题');
  await ui.chat.send();
  assert.equal(ui.chat.offline.size, 1);
  assert.equal(sends.length, 1);
  api.change = previous;
  await ui.chat.flush();
  assert.equal(ui.chat.offline.size, 0);
  assert.equal(sends.length, 1);
});

test('101 AC-4/6 · 已随附的想法按原版本展示和发送，加入另一场前需核对', async (t) => {
  const { ui, find, type, click, sends } = await fixture(t);
  const mark = await ui.add({ ...book('观潮', '秋风来时'), thought: '第一份想法' });
  ui.chat.start([]);
  type('.hl-panel textarea', '上一场');
  await ui.chat.send();
  const prior = ui.chat.thread;
  ui.chat.start([mark.id]);
  find('.hl-ref-body').click();
  find('.hl-panel input[type="checkbox"]').click();
  await click('完成');
  type('.hl-panel textarea', '新的问题');
  await ui.chat.flush();
  const original = ui.chat.active;
  assert.equal(original.refs[0].pinnedThought, '第一份想法');
  await ui.change({ type: 'mark', mark: markInput({ ...mark, thought: '后改想法' }) });
  ui.chat.render();
  assert.match(find('.hl-ref').textContent, /第一份想法/u);
  assert.doesNotMatch(find('.hl-ref').textContent, /后改想法/u);
  ui.chat.join(prior, original.refs, () => ui.chat.render(), original);
  assert.match(ui.panel.textContent, /随附想法已有修改/u);
  await click('只带这些划线的原文');
  await ui.chat.flush();
  assert.equal(ui.chat.active.refs[0].withThought, undefined);
  assert.equal(original.refs[0].withThought, true);
  ui.chat.open(original);
  type('.hl-panel textarea', '重新编辑的问题');
  await ui.chat.send();
  assert.equal(sends.length, 2);
  assert.equal(sends[1].envelope.refs[0].thought, '第一份想法');
});

test('101 AC-6 · 同一问题的过期编辑另存为两份，切换期间不会重发', async (t) => {
  const { ui, api, type, sends } = await fixture(t);
  const mark = await ui.add(book('稻香', '窗前看稻'));
  ui.chat.start([mark.id]);
  type('.hl-panel textarea', '第一句');
  await ui.chat.flush();
  const same = structuredClone(ui.chat.active);
  await api.change({ type: 'draft', draft: { ...same, device: 'iPhone', question: '手机修改' } });
  type('.hl-panel textarea', '平板修改');
  await ui.chat.flush();
  assert.notEqual(ui.chat.active.id, same.id);
  assert.equal(ui.chat.slots.length, 2);
  assert.equal(ui.chat.slots.find((d) => d.id === same.id).question, '手机修改');
  assert.equal(ui.chat.active.question, '平板修改');
  assert.equal(sends.length, 0);
});

test('101 AC-6/8 · 收起后只向原生阅读器回传标题计数，点另一条线可加入原问题', async (t) => {
  const { ui, type, sends, click, find } = await fixture(t);
  ui.standalone = true;
  const exits = [];
  ui.exit = async (args) => exits.push(args);
  const a = await ui.add(book('海风', '第一段'));
  const b = await ui.add(book('夜雨', '第二段'));
  ui.chat.start([a.id]);
  type('.hl-panel textarea', '不出现在阅读器标题的未发问题');
  const id = ui.chat.active.id;
  await ui.close();
  assert.deepEqual(exits, [[id, '海风', 1]]);
  ui.chat.active = null;
  ui.targetVisible = false;
  assert.equal(ui.chat.restoreReader({ resumeId: id }), true);
  ui.show([b.id]);
  await click('加入');
  assert.equal(find('.hl-panel textarea').value, '不出现在阅读器标题的未发问题');
  assert.equal(ui.chat.active.id, id);
  assert.deepEqual(
    ui.chat.active.refs.map((r) => r.markId),
    [a.id, b.id],
  );
  assert.equal(sends.length, 0);
  await ui.chat.send();
  const next = ui.chat.active.id;
  await ui.close();
  assert.deepEqual(exits[1].slice(2), [0, sends[0].id]);
  assert.equal(ui.chat.restoreReader({ resumeId: next, resumeThreadId: sends[0].id }), true);
  assert.equal(ui.chat.thread.id, sends[0].id);
  assert.equal(ui.chat.active.question, '');
  assert.equal(ui.chat.restoreReader({ resumeId: 'deleted' }), false);
  assert.equal(sends.length, 1);
});

test('101 AC-3/6 · 从问题再选划线时可调整顺序和移除，同时保留本次裁剪', async (t) => {
  const { ui, click, find, type } = await fixture(t);
  const one = await ui.add(book('海风', '第一段'));
  const two = await ui.add(book('夜雨', '第二段'));
  const three = await ui.add(book('春晓', '第三段'));
  ui.chat.start([one.id, two.id]);
  ui.chat.active.refs[0].parts = [part('第一')];
  await click('＋再选划线');
  type('input[type="search"]', '夜雨');
  find('.hl-item').click();
  type('input[type="search"]', '春晓');
  find('.hl-item').click();
  await click('已选 2 条');
  [...ui.panel.querySelectorAll('button')].find((b) => b.textContent === '上移' && !b.disabled).click();
  await click('继续选择');
  await click('更新引用');
  assert.deepEqual(ui.chat.active.refs, [{ markId: three.id }, { markId: one.id, parts: [part('第一')] }]);
  assert.equal(ui.mark(one.id).parts[0].text, '第一段');
});

test('101 AC-3 · 项目引用可按提交、路径和原 Markdown 行号查找，修改时不回传主进程生成的定位信息', () => {
  const commit = 'c1d2334546789'.repeat(3) + 'a';
  const mark = {
    id: randomUUID(),
    kind: 'note',
    sourceId: 'projects/roadmap.md',
    title: '项目计划',
    version: 'a'.repeat(40),
    commit,
    locator: 'L135-L142',
    parts: [part('本期目标')],
    color: 'yellow',
    createdAt: '2026-12-22',
  };
  assert.ok(sourceLabel(mark).includes('projects/roadmap.md · 提交 ' + commit + ' · L135-L142'));
  assert.ok(sourceLabel(mark, true).includes('提交 ' + commit.slice(0, 10) + ' · L135-L142'));
  assert.equal(
    groupsOf({ marks: [mark], colors, threads: [] }, { term: commit + ' roadmap L142' }).length,
    1,
  );
  const edited = markInput({ ...mark, thought: '重读' });
  assert.equal(edited.commit, undefined);
  assert.equal(edited.locator, undefined);
  assert.equal(edited.version, mark.version);
  assert.equal(sourceLabel(edited), '笔记 · 项目计划');
});
