import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM, VirtualConsole } from 'jsdom';
import { renderQuestionPages } from '../evals/questions/generate.js';

const pages = renderQuestionPages();

function openReview(t, { volume = 'development', hash = '', storage = {} } = {}) {
  const errors = [];
  const { window } = new JSDOM(pages[volume + '.html'], {
    url: 'https://review.invalid/' + volume + '.html' + hash,
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    virtualConsole: new VirtualConsole().on('jsdomError', (err) => errors.push(err.message)),
    beforeParse(view) {
      if (storage === null) {
        Object.defineProperty(view, 'localStorage', {
          get() {
            throw new view.DOMException('本机限制', 'SecurityError');
          },
        });
      } else {
        for (const [key, value] of Object.entries(storage)) view.localStorage.setItem(key, value);
      }
    },
  });
  t.after(() => {
    window.close();
    assert.deepEqual(errors, []);
  });
  const get = (s) => window.document.querySelector(s);
  const all = (s) => [...window.document.querySelectorAll(s)];
  const ids = () => all('[data-act="jump"]').map((el) => el.dataset.val);
  function click(action, value) {
    const selector =
      '[data-act="' + action + '"]' + (value === undefined ? '' : '[data-val="' + value + '"]');
    const node = get(selector);
    assert.ok(node && !node.disabled, selector);
    node.click();
  }
  function set(selector, value) {
    const el = get(selector);
    el.value = value;
    assert.equal(el.value, value);
    el.dispatchEvent(new window.Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  }
  function snapshot() {
    window.dispatchEvent(new window.Event('pagehide'));
    return { ...window.localStorage };
  }
  return { window, get, all, ids, click, set, snapshot };
}

// Intercept only the browser download boundary. Exercise the page's real JSON, Blob and FileReader code.
async function download(ui, action) {
  const { window } = ui;
  let file, name;
  window.URL.createObjectURL = (blob) => {
    file = blob;
    return 'blob:https://review.invalid/test';
  };
  window.URL.revokeObjectURL = () => {};
  window.HTMLAnchorElement.prototype.click = function () {
    name = this.download;
  };
  ui.click(action);
  assert.ok(name && file instanceof window.Blob);
  const source = await new Promise((resolve, reject) => {
    const reader = new window.FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsText(file);
  });
  return { name, data: JSON.parse(source) };
}

async function importProgress(ui, backup, agree) {
  const { window } = ui;
  const input = ui.get('#rv-import');
  const file = new window.File([JSON.stringify(backup)], 'test.json', { type: 'application/json' });
  Object.defineProperty(input, 'files', { configurable: true, value: [file] });
  let confirmations = 0;
  window.confirm = () => {
    confirmations++;
    return agree;
  };
  const readerClass = window.FileReader;
  try {
    await new Promise((resolve) => {
      window.FileReader = class extends readerClass {
        constructor() {
          super();
          this.addEventListener('loadend', resolve);
        }
      };
      input.dispatchEvent(new window.Event('change', { bubbles: true }));
    });
  } finally {
    window.FileReader = readerClass;
  }
  return confirmations;
}

test('043 AC-2 题号定位、同组切换与组合筛选保持题面和判据分离', (t) => {
  const { get, ids, click, set } = openReview(t, { hash: '#E01' });
  assert.equal(ids().length, 200);
  assert.match(get('.panel').textContent, /我没改爸爸一个字/u);
  assert.equal(get('[data-field="reason"]'), null);
  click('tab', 1);
  assert.match(get('[data-field="reason"]').textContent, /沉默的原因/u);
  click('tab', 2);
  assert.match(get('.panel').textContent, /母带/u);
  assert.match(get('.panel').textContent, /下雨/u);
  click('version', 'E02');
  assert.match(get('[data-field="materials[0]"]').textContent, /软件在中间多加了七秒空白/u);
  set('#rv-ability', 'E');
  assert.equal(ids().length, 24);
  set('#rv-actor', '砚秋');
  assert.deepEqual(ids(), ['E01', 'E02', 'E03', 'E19', 'E20', 'E21']);
  set('#rv-search', '爸爸的七秒');
  assert.deepEqual(ids(), ['E01', 'E02', 'E03']);
  set('#rv-search', 'E04');
  assert.deepEqual(ids(), []);
  assert.equal(get('[data-field="steps[0]"]'), null);
  set('#rv-search', 'E02');
  assert.deepEqual(ids(), ['E02']);
  set('#rv-search', '爸爸的七秒');
  click('jump', 'E02');
  click('keep');
  assert.match(get('[data-field="materials[0]"]').textContent, /要是下雨/u);
  set('#rv-status', 'keep');
  assert.deepEqual(ids(), ['E02']);
  set('#rv-status', 'open');
  assert.deepEqual(ids(), ['E01', 'E03']);
});

test('043 AC-3 选文定位扣除书名页码，跨题保留草稿，刷新续审且分卷隔离', async (t) => {
  const { get, window, set, click, snapshot } = openReview(t, { hash: '#E01' });
  const source = get('[data-field="materials[0]"]');
  const quote = '隔了七秒';
  const offset = source.textContent.indexOf(quote);
  const range = window.document.createRange();
  range.setStart(source.firstChild, offset);
  range.setEnd(source.firstChild, offset + quote.length);
  window.getSelection().addRange(range);
  source.dispatchEvent(new window.Event('pointerup', { bubbles: true }));
  await new Promise((resolve) => window.requestAnimationFrame(resolve));
  assert.equal(get('#rv-field').value, 'materials[0]');
  set('#rv-text', '不要替人物补充动机。');
  click('save');
  assert.equal(get('mark').textContent, quote);
  click('next');
  click('anchor', 'steps[0]');
  set('#rv-text', '这是尚未交接的草稿。');
  click('prev');
  assert.equal(get('mark').textContent, quote);
  click('next');
  assert.equal(get('#rv-text').value, '这是尚未交接的草稿。');
  const storage = snapshot();
  const restored = openReview(t, { storage });
  assert.equal(restored.get('#rv-text').value, '这是尚未交接的草稿。');
  assert.equal(restored.get('#rv-field').value, 'steps[0]');
  restored.set('#rv-status', 'draft');
  assert.deepEqual(restored.ids(), ['E02']);
  restored.click('queue');
  assert.equal(restored.all('[data-check]').length, 1);
  restored.click('peek');
  assert.match(restored.get('.ticket').textContent, /隔了七秒/u);
  assert.doesNotMatch(restored.get('.preview').textContent, /尚未交接/u);
  const { data } = await download(restored, 'export');
  assert.equal(data.notes.length, 1);
  assert.equal(data.notes[0].quote, quote);
  assert.equal(data.notes[0].path, 'materials[0]');
  const question = JSON.parse(restored.get('#rv-data').textContent).cases.find((c) => c.id === 'E01');
  assert.equal(data.notes[0].start, question.materials[0].indexOf(quote));
  const other = openReview(t, { volume: 'reserved', storage });
  assert.equal(other.ids().length, 50);
  assert.ok(!other.ids().includes('E01'));
  assert.equal(other.get('#rv-text').value, '');
  other.click('queue');
  assert.equal(other.all('[data-check]').length, 0);
});

test('043 AC-2 记忆题保留本题两套历史窗口，切回普通题后不显示', (t) => {
  const { all, click } = openReview(t, { hash: '#I07' });
  const windows = all('.memory details').map((el) => [...el.querySelectorAll('article')]);
  assert.deepEqual(
    windows.map((entries) => entries.length),
    [24, 124],
  );
  assert.deepEqual(
    windows[0].map((el) => el.textContent),
    windows[1].slice(0, 24).map((el) => el.textContent),
  );
  click('jump', 'G06');
  assert.equal(all('.memory').length, 0);
});

test('043 AC-3 AC-4 字段批注与删除建议可并存，交接预览和文件只含勾选的文字', async (t) => {
  const ui = openReview(t, { hash: '#E01' });
  const { get, all, click, set } = ui;
  click('tab', 1);
  click('anchor', 'answer[1]');
  assert.equal(get('#rv-field').value, 'answer[1]');
  set('#rv-text', '旧意见');
  click('save');
  click('revise');
  assert.equal(get('#rv-text').value, '旧意见');
  const literal = '</textarea><img id="not-html"> 保留例外';
  set('#rv-text', literal);
  click('save');
  click('kind', 'remove');
  assert.match(get('.aside .impact').textContent, /38.*37/u);
  set('#rv-text', '检查是否重复。');
  click('save');
  assert.equal(all('.aside .note').length, 2);
  click('queue');
  assert.equal(all('[data-check]').length, 2);
  assert.equal(get('#not-html'), null);
  all('[data-check]')[1].click();
  click('peek');
  assert.equal(all('.ticket').length, 1);
  assert.ok(get('.ticket').textContent.includes(literal));
  assert.doesNotMatch(get('.preview').textContent, /旧意见|检查是否重复/u);
  assert.equal(get('#not-html'), null);
  const packet = await download(ui, 'export');
  assert.equal(packet.name, 'review-notes.json');
  assert.deepEqual(packet.data, JSON.parse(get('.preview pre').textContent));
  assert.deepEqual(
    packet.data.notes.map(({ id, path, body }) => [id, path, body]),
    [['E01', 'answer[1]', literal]],
  );
  assert.doesNotMatch(JSON.stringify(packet.data), /旧意见|检查是否重复/u);
  click('queue');
  all('[data-check]')[1].click();
  click('peek');
  assert.equal(all('.ticket').length, 2);
  assert.match(get('.preview').textContent, /249/u);
  click('queue');
  click('withdraw');
  assert.equal(all('[data-check]').length, 1);
});

test('043 AC-4 导入先校验再确认，不合法的版本和取消操作都不替换本地意见', async (t) => {
  const ui = openReview(t, { hash: '#E01' });
  const { get, click, set } = ui;
  set('#rv-text', '备份中的意见');
  click('save');
  const { data } = await download(ui, 'backup');
  assert.equal(data.format, 'question-review-progress/v1');
  click('revise');
  set('#rv-text', '当前的意见');
  click('save');
  assert.equal(await importProgress(ui, { ...data, hash: '0'.repeat(64) }, true), 0);
  assert.match(get('.aside .note').textContent, /当前的意见/u);
  assert.equal(await importProgress(ui, data, false), 1);
  assert.match(get('.aside .note').textContent, /当前的意见/u);
  assert.equal(await importProgress(ui, data, true), 1);
  assert.match(get('.aside .note').textContent, /备份中的意见/u);
  assert.doesNotMatch(get('.aside .note').textContent, /当前的意见/u);
});

test('043 AC-3 禁用浏览器存储时明确提示，可继续在本页批注并查看交接单', (t) => {
  const { get, click, set } = openReview(t, { storage: null });
  set('#rv-text', '受限存储下的意见。');
  click('save');
  assert.match(get('#rv-storage').textContent, /备份/u);
  assert.match(get('#rv-storage').textContent, /无法|不可用|受限|失败|未能/u);
  click('queue');
  click('peek');
  assert.match(get('.ticket').textContent, /受限存储下的意见/u);
});

test('043 AC-3 其他窗口更新后不静默覆盖，当前窗口仍能备份自己的草稿', async (t) => {
  const ui = openReview(t, { hash: '#G06' });
  ui.set('#rv-text', '尚未完成的意见');
  const other = openReview(t, { storage: ui.snapshot() });
  other.set('#rv-text', '另一窗口的改动');
  const concurrent = other.snapshot();
  for (const [key, value] of Object.entries(concurrent)) ui.window.localStorage.setItem(key, value);
  ui.set('#rv-text', '本窗口的改动');
  assert.deepEqual(ui.snapshot(), concurrent);
  assert.match(ui.get('#rv-storage').textContent, /暂停自动保存/u);
  const { data } = await download(ui, 'backup');
  assert.ok(data.snapshot.drafts.some((d) => d.id === 'G06' && d.body === '本窗口的改动'));
});
