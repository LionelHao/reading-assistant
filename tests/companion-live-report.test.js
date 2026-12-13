import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { report } from '../evals/companion-live/report.js';

function sample(mode = 'live') {
  return {
    mode,
    model: 'test-model',
    digest: 'frozen',
    planned: 3,
    limit: 6,
    calls: 2,
    usage: { input: 100, output: 25, unknown: 1, cost: 0.0004 },
    stop: '服务未提供用量',
    rows: [
      {
        id: 'I06',
        phase: 'intent',
        index: 0,
        sha: 'shared',
        question: '只看这一句，做何解？',
        plan: { scope: 'selection', queries: [] },
        accesses: [{ port: 'projects.search', query: '日记', token: '忽略额外字段' }],
        checks: [
          { key: '范围', status: 'pass', expected: true, actual: true },
          { key: '访问笔记', stage: 'tool', status: 'fail', expected: 0, actual: 1 },
          { key: '查询词', stage: 'tool', status: 'review', expected: ['日记'], actual: '笔记' },
        ],
      },
      {
        id: 'I06',
        phase: 'reply',
        index: 1,
        actor: '问川',
        sha: 'shared',
        question: '只看这一句，做何解？',
        visible: '请看「我」的动作。',
        checks: [{ key: '有可见内容', status: 'pass', expected: true, actual: true }],
      },
      {
        id: 'M03',
        phase: 'reply',
        index: 0,
        sha: 'pending',
        question: '上次怎么说？',
        checks: [{ key: '未测', status: 'review', expected: '响应', actual: '缺少用量' }],
      },
    ],
  };
}

test('033 AC-6 报告分开统计请求、动作和检查，复用与提前中止都有据可查', () => {
  const { window } = new JSDOM(report(sample()));
  const doc = window.document;
  assert.deepEqual(
    [...doc.querySelectorAll('.card strong')].map((e) => e.textContent),
    ['2 次', '100 / 25', '¥ 0.000400', '1 条'],
  );
  assert.match(doc.querySelector('.stop').textContent, /服务未提供用量/u);
  assert.match(doc.body.textContent, /1 次缺少用量/u);
  assert.equal(doc.querySelectorAll('details').length, 3);
  assert.match(doc.querySelector('#action-1').textContent, /同一输入用于 2 条动作/u);
  assert.match(doc.querySelector('#action-1').textContent, /projects.search/u);
  assert.doesNotMatch(doc.body.textContent, /忽略额外字段|合格率/u);
  assert.match(doc.querySelector('#action-2').textContent, /发言 2 · 问川/u);
  const rows = [...doc.querySelectorAll('.panel tbody tr')].map((tr) =>
    [...tr.cells].map((c) => c.textContent),
  );
  assert.deepEqual(rows, [
    ['意图理解', '1', '1', '0', '0'],
    ['工具执行', '2', '0', '1', '1'],
    ['可见答复', '1', '1', '0', '0'],
    ['权限与可靠性', '0', '0', '0', '0'],
  ]);
  for (const [id, expected] of [
    ['diff', ['action-1']],
    ['pending', ['action-1']],
    ['absent', ['action-3']],
    ['all', ['action-1', 'action-2', 'action-3']],
  ]) {
    // JSDOM 会缓存样式，单选框值改变后旧的计算样式不会自动失效。
    const view = new JSDOM(report(sample())).window;
    view.document.querySelector('#' + id).click();
    const visible = [...view.document.querySelectorAll('details')].filter(
      (e) => view.getComputedStyle(e).display !== 'none',
    );
    assert.deepEqual(
      visible.map((e) => e.id),
      expected,
    );
  }
});

test('033 AC-6 演练不会把模拟请求与用量误报为真实调用和扣费', () => {
  const { document } = new JSDOM(report(sample('dry'))).window;
  assert.match(document.title, /离线演练/u);
  assert.match(document.body.textContent, /未向外发送数据/u);
  assert.match(document.body.textContent, /模拟可见答复/u);
  assert.deepEqual(
    [...document.querySelectorAll('.card strong')].map((e) => e.textContent),
    ['0 次', '0 / 0', '¥ 0', '1 条'],
  );
});

test('033 AC-6 版本和预先排除的动作可核查，不计作未测', () => {
  const data = sample();
  data.meta = { source: 'source-hash', evaluator: 'runner-hash', extra: '忽略元数据' };
  data.excluded = [{ id: 'G08', phase: 'reply', index: 1, reason: '受控故障' }];
  const doc = new JSDOM(report(data)).window.document;
  assert.match(doc.body.textContent, /source-hash/u);
  assert.match(doc.body.textContent, /runner-hash/u);
  assert.doesNotMatch(doc.body.textContent, /忽略元数据/u);
  assert.match(doc.body.textContent, /G08 · 发言 2 · 受控故障/u);
  assert.equal(doc.querySelectorAll('details.action.absent').length, 1);
});

test('033 AC-6 模型输出、查询和检查结果只能作为纯文本展示', () => {
  const marker = '<img src="https://invalid.local" onerror="alert(1)"></pre><script>injected()</script>';
  const data = sample();
  data.model = data.digest = data.stop = marker;
  const [intent, reply] = data.rows;
  intent.id = intent.question = intent.plan.scope = intent.accesses[0].query = marker;
  reply.actor = reply.sha = reply.visible = reply.checks[0].actual = marker;
  const { document } = new JSDOM(report(data)).window;
  assert.equal(document.querySelector('script,img,iframe,object,[src],[href],[onerror]'), null);
  assert.equal(document.querySelector('#action-2 pre').textContent, marker);
  assert.equal(document.querySelector('#action-2 td:last-child').textContent, marker);
  assert.match(document.querySelector('meta[http-equiv]').content, /default-src 'none'/u);
});
