import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { locateNote } from '../src/main/bootstrap/highlight-note.js';
import { sourceAccess } from '../src/main/bootstrap/highlights.js';
import { createHighlights } from '../src/main/application/highlights.ts';
import { highlightData } from '../src/main/application/highlight-input.ts';
import { vaultCatalog } from '../src/main/domain/vault-catalog.ts';
import { sheet } from '../src/renderer/vault/reading.js';

const path = '10-Projects/渡口/方案.md';
const commit = '1'.repeat(40);
const oid = '2'.repeat(40);

// Take selection offsets from the actual reading view instead of another guessed Markdown transform.
function fixture(raw) {
  const files = [
    { path, raw, oid },
    { path: '10-Projects/渡口/另一篇.md', raw: '另一段', oid: '3'.repeat(40) },
  ];
  const data = vaultCatalog(
    files,
    files.map((f) => f.path),
  );
  const row = { ...data.rows[0], sha: commit };
  const text = JSDOM.fragment(sheet(data, { id: 0 })).querySelector('article.copy').textContent;
  function part(quote, last = false) {
    const start = last ? text.lastIndexOf(quote) : text.indexOf(quote);
    assert.ok(start >= 0, quote);
    return { start, end: start + quote.length, text: quote };
  }
  const mark = (...parts) => ({ kind: 'note', sourceId: path, version: oid, parts });
  const check = (locator, ...parts) => assert.deepEqual(locateNote(row, mark(...parts)), { commit, locator });
  return { row, part, mark, check };
}

test('101 A10 项目行号使用固定提交和原文件行，从视图偏移区分重复引文与 UTF-16', () => {
  const { part, check } = fixture(
    '\uFEFF---\r\ntitle: 测试\r\n---\r\n# 标题\r\n\r\n等**下一班船**🌙。\n等下一班船🌙。\n',
  );
  check('L6-L6', part('下一班船🌙'));
  check('L7-L7', part('下一班船🌙', true));
  check('L6-L7', part('船🌙。\n等下'));
  check('L6-L6,L7-L7', part('等'), part('🌙', true));
});

test('101 A10 表格、引用、列表、链接和代码块以原行映射，隐藏注释不计入可见摘录', () => {
  const { row, mark, part, check } = fixture(
    [
      '> 问题一',
      '> 问题二',
      '',
      '- [[另一篇|别名]] 见解',
      '- [点击](https://a.invalid/)',
      '',
      '| 云 | 雨 |',
      '| -- | -- |',
      '| 雪 | 行 |',
      '',
      '~~~js',
      '一',
      '二',
      '~~~',
      '',
      '<!-- 隐藏',
      '注释 -->',
      '保留文本',
      '',
      '    abc',
      '    def',
    ].join('\n'),
  );
  check('L2-L2', part('问题二'));
  check('L4-L4,L5-L5', part('别名 见解'), part('点击'));
  check('L9-L9', part('雪'));
  check('L12-L13', part('一\n二'));
  check('L18-L18', part('保留文本'));
  check('L21-L21', part('def'));
  assert.throws(() => locateNote(row, mark({ ...part('保留文本'), text: '隐藏注释' })), /无法核对/u);
});

test('101 A10 拒绝猜测偏移、跨版本、伪造提交和无法还原行号的选区，非项目保持普通笔记', () => {
  const { row, part, mark } = fixture('原文。\n\n`跨\n行` 内容');
  const quote = part('原文');
  const good = mark(quote);
  for (const bad of [
    { ...good, version: '3'.repeat(40) },
    { ...good, sourceId: path + '2' },
    mark({ ...quote, start: 1 }),
    mark({ ...quote, end: 100 }),
    mark({ ...quote, page: 1 }),
    mark(part('跨 行')),
  ])
    assert.throws(() => locateNote(row, bad), /无法核对/u);
  assert.throws(() => locateNote({ ...row, sha: 'main' }, good), /无法核对/u);
  assert.equal(locateNote({ ...row, path: 'Daily/2026-12-22.md' }, good), undefined);
  assert.deepEqual(locateNote(row, { ...good, commit: 'main', locator: 'L8-L9' }), {
    commit,
    locator: 'L1-L1',
  });
});

test('101 A10 主进程写入原行，个人划线调整后保留已有草稿的固定提交和行号', async () => {
  const { row, part, mark } = fixture('# 渡口\n\n等船。\n船来了。');
  const data = {
    version: 1,
    colors: [{ id: 'red', name: '红', hex: '#f29787' }],
    marks: [],
    drafts: [],
    sent: {},
  };
  const api = createHighlights({
    ...sourceAccess({
      vault: { noteForHighlight: (id) => (id === path ? row : undefined) },
      sync: { withdrawnPaths: () => [] },
    }),
    threads: async () => [],
    transaction: async (operation) => operation(data),
  });
  const origin = { ...mark(part('等船。\n船来了。')), title: '渡口', color: 'red' };
  await assert.rejects(api.change({ type: 'mark', mark: { ...origin, locator: 'L1-L1' } }));
  const { savedId } = await api.change({ type: 'mark', mark: origin });
  const narrowed = await api.change({
    type: 'draft',
    draft: {
      route: 'auto',
      scope: 'only',
      device: 'iPad',
      question: '只看第一行',
      refs: [{ markId: savedId, parts: [part('等船。')] }],
    },
  });
  assert.equal(narrowed.drafts[0].refs[0].pinnedLocator, 'L3-L3');
  assert.equal(data.drafts[0].snapshots[0].locator, 'L3-L3');
  assert.equal(data.marks[0].locator, 'L3-L4');
  await api.change({
    type: 'draft',
    draft: {
      route: 'auto',
      scope: 'only',
      device: 'Mac',
      question: '为什么？',
      refs: [{ markId: savedId }],
    },
  });
  await api.change({ type: 'mark', mark: { ...origin, id: savedId, parts: [part('船来了。')] } });
  const stored = highlightData.parse(data);
  assert.equal(stored.marks[0].locator, 'L4-L4');
  const frozen = stored.drafts[1].snapshots[0];
  assert.equal(frozen.sourceId, path);
  assert.equal(frozen.commit, commit);
  assert.equal(frozen.version, oid);
  assert.equal(frozen.locator, 'L3-L4');
  assert.deepEqual(frozen.parts, origin.parts);
});
