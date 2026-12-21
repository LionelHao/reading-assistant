import assert from 'node:assert/strict';
import test from 'node:test';
import { editableVaultPath, vaultCatalog } from '../src/main/domain/vault-catalog.ts';

const file = (path, raw = '') => ({ path, raw, oid: 'a'.repeat(40) });

test('空库及新增目录不依赖预置文件，模板与日期分别处理，编辑内容保留前言与换行', () => {
  assert.deepEqual(vaultCatalog([], []), { rows: [], attachments: [], template: '' });
  const template = '---\ntype: daily\n---\n# {{date}}\n';
  const raw =
    '\uFEFF---\r\ntitle: "测试展示名"\r\nupdated: 2026-02-30\r\ncreated: 2026-03-01T12:13:14Z\r\n---\r\n\r\n# 标题\r\n\r\n正文\r\n';
  const result = vaultCatalog(
    [
      file('00-Inbox/随手记.md', '# 临时标题'),
      file('00-Inbox/Clippings/source/资料.md'),
      file('Daily/2024-02-29.md', '# 自己的日记'),
      file('Daily/not-a-date.md'),
      file('10-Projects/demo/demo.md'),
      file('20-Areas/阅读/书籍/a/资料.md'),
      file('20-Areas/项目/文档.md'),
      file('30-Knowledge/AI/文章.md', raw),
      file('50-Atlas/MOC-主题.md'),
      file('90-Meta/templates/日记模板.md', template),
      file('陌生目录/资料.md'),
      file('README.md'),
    ],
    [],
  );
  const { rows } = result;
  assert.deepEqual(
    rows.map((r) => r.type),
    [2, 2, 1, 1, 4, 3, 5, 0, 6, 7, 7, 7],
  );
  assert.equal(rows[0].title, '随手记');
  assert.equal(rows[1].sub, '网页剪藏');
  assert.equal(rows[2].date, '2024-02-29');
  assert.equal(rows[3].date, '');
  assert.equal(rows[4].sub, 'demo');
  assert.equal(rows[7].title, '测试展示名');
  assert.equal(rows[7].date, '2026-03-01');
  assert.equal(rows[7].body, '正文\n');
  assert.equal(rows[7].raw, raw);
  assert.equal(result.template, template);
  assert.ok(rows[10].readOnly);
});

test('资料及逐轮讨论从真实路径分组，整场归档、孤立讨论和同名资料仍可辨认', () => {
  const a = '20-Areas/阅读/书籍/示例-123456abcdef';
  const b = '20-Areas/阅读/书籍/示例-abcdef654321';
  const { rows, attachments } = vaultCatalog(
    [
      file(a + '/资料.md', '# 示例\n\n[全文](%E5%85%A8%E6%96%87.txt)'),
      file(a + '/讨论/first/第0001轮.md', '[全文](../../全文.txt)'),
      file(a + '/讨论/first/第0002轮.md', '[全文](../../全文.txt)\n[再次引用](../../全文.txt)'),
      file(a + '/讨论/another/第0001轮.md'),
      file(a + '/讨论/阅读讨论-id.md'),
      file(b + '/资料.md', '# 示例'),
      file(b + '/讨论/first/第0001轮.md'),
      file('20-Areas/阅读/书籍/独立/讨论/session/第0001轮.md'),
    ],
    [a + '/全文.txt', b + '/全文.txt'],
  );
  assert.equal(rows[0].sub, '书籍与文章');
  assert.equal(rows[2].title, '示例 · 讨论 1 · 第 2 轮');
  assert.match(rows[3].title, /讨论 2 · 第 1 轮$/u);
  assert.match(rows[6].title, /讨论 1 · 第 1 轮$/u);
  assert.equal(rows[4].sub, '讨论归档');
  assert.equal(rows[7].sub, '逐轮讨论');
  assert.ok(rows.every((n) => n.readOnly));
  assert.equal(new Set(rows.map((n) => n.title)).size, rows.length);
  assert.deepEqual(attachments, [
    { path: a + '/全文.txt', title: '示例 · 全文.txt', type: 8, incoming: [0, 1, 2], links: [] },
  ]);
});

test('链接按目标去重，保留别名、章节、中文路径、反链上下文和双向关系，附件不算笔记', () => {
  const { rows, attachments } = vaultCatalog(
    [
      file(
        'Daily/2026-01-15.md',
        '[[昵称#第一节|入口]] [原文](../30-Knowledge/有%20空格.md#标题) [[另一个]]\n![[示例图.png]] ![重复](../images/示例图.png)',
      ),
      file('30-Knowledge/有 空格.md', '---\naliases:\n  - 昵称\n---\n# 正文\n\n[[2026-01-15]]'),
      file('30-Knowledge/乙.md', '---\naliases: [另一个, "第二条"]\n---\n[[昵称]]'),
      file('30-Knowledge/未链接.md', '提及 昵称 和 乙'),
    ],
    ['images/示例图.png', 'images/未知.jpg'],
  );
  assert.deepEqual(
    rows.map((n) => n.links),
    [[1, 2], [0], [1], []],
  );
  assert.deepEqual(
    rows.map((n) => n.incoming),
    [[1], [0, 2], [0], []],
  );
  assert.ok(
    rows[0].body.includes(
      '[[30-Knowledge/有 空格|入口]] [[30-Knowledge/有 空格|原文]] [[30-Knowledge/乙|另一个]]',
    ),
  );
  assert.deepEqual(
    attachments.map((a) => a.incoming),
    [[0]],
  );
});

test('不猜测重名条目；完整路径和相邻文件优先，隔离自身、外链、注释、代码和畸形路径', () => {
  const links = [
    '[[同名]] [[标题]] [[来源]] [[#章节]] [[不存在]]',
    '[a](https://example.invalid/30-Knowledge/a/同名.md) [[//同名]]',
    '[bad](%ZZ) [bad](../../30-Knowledge/a/同名.md)',
    '<!-- [[30-Knowledge/a/同名]] -->',
    '<!--',
    '[[30-Knowledge/a/同名]]',
    '-->',
    '`[[30-Knowledge/a/同名]]`',
    '~~~md',
    '[[30-Knowledge/a/同名]]',
    '~~~',
    '\\[[30-Knowledge/a/同名]]',
    '    [[30-Knowledge/a/同名]]',
    '[[30-Knowledge/b/同名.md|选择]]',
  ].join('\n');
  const { rows } = vaultCatalog(
    [
      file('00-Inbox/来源.md', links),
      file('30-Knowledge/a/同名.md', '# 标题'),
      file('30-Knowledge/b/同名.md', '# 标题'),
      file('30-Knowledge/a/同目录.md', '[[同名]]'),
      file('30-Knowledge/b/另一篇.md', '[相对](../a/同名.md)'),
    ],
    [],
  );
  assert.deepEqual(rows[0].links, [2]);
  assert.deepEqual(rows[1].incoming, [3, 4]);
  assert.deepEqual(rows[2].incoming, [0]);
  assert.equal(rows[0].body.match(/\[\[/gu)?.length, 1);
});

test('编辑白名单只接受普通笔记和真实日历日期，拒绝受管、伪装及越界路径', () => {
  for (const path of [
    'Daily/2024-02-29.md',
    '00-Inbox/随手记.md',
    '30-Knowledge/普通笔记.md',
    '30-Knowledge/AI/笔记.md',
    '10-Projects/test/test.md',
    '50-Atlas/MOC-主题.md',
  ])
    assert.ok(editableVaultPath(path), path);
  for (const path of [
    null,
    '',
    'Daily/2026-02-29.md',
    'Daily/2024-13-31.md',
    'Daily/2024-12-1.md',
    '00-Inbox/Clippings/自动.md',
    '10-Projects/p/验收记录/验收.md',
    '10-Projects/p/参考/内容.md',
    '20-Areas/阅读/资料.md',
    '20-Areas/个人作品/正文.md',
    '30-Knowledge/面试经验/问题.md',
    '30-Knowledge/讨论/记录.md',
    '30-Knowledge/AGENTS.md',
    '30-Knowledge/ＳＫＩＬＬ.md',
    '30-Knowledge/.git/记录.md',
    '30-Knowledge/A\\B.md',
    '30-Knowledge/../根目录.md',
    '30-Knowledge/．．/记录.md',
    '30-Knowledge/a%2fb.md',
    '30-Knowledge/\0.md',
    '30-Knowledge//记录.md',
    '30-Knowledge/文件.txt',
    '50-Atlas/_tags.md',
    '90-Meta/templates/日记模板.md',
    'README.md',
  ])
    assert.ok(!editableVaultPath(path), String(path));
});

test('表格中的别名分隔符可转义，点击目标仍是同一篇笔记', () => {
  const { rows } = vaultCatalog(
    [file('50-Atlas/_index.md', '| 来源 |\n| --- |\n| [[笔记\\|相关条目]] |'), file('30-Knowledge/笔记.md')],
    [],
  );
  assert.deepEqual(rows[1].incoming, [0]);
  assert.ok(rows[0].body.includes('[[30-Knowledge/笔记|相关条目]]'));
});
