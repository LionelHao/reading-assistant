import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { JSDOM } from 'jsdom';
import { render } from '../evals/companion-trace/view.js';

function span(name, run_type, outputs = {}, children = []) {
  return {
    name,
    id: randomUUID(),
    run_type,
    outputs,
    children,
    inputs: { label: '合成输入' },
    start_time: '2026-12-12T01:02:03.000Z',
    end_time: '2026-12-12T01:02:03.123Z',
  };
}

function sample() {
  return {
    mode: 'live',
    version: '035',
    meta: {
      dataset: 'dataset-hash',
      source: 'source-hash',
      runner: 'runner-hash',
      prompts: 'prompts-hash',
      model: 'test-model',
    },
    rows: [
      {
        id: 'I01',
        question: '读者的难过',
        root: span('ask', 'chain', {}, [span('reply', 'llm', { text: '第一题的候选' })]),
        visible: ['第一题的答复'],
        checks: [{ stage: 'reply', key: '语义', status: 'review' }],
      },
      {
        id: 'T10',
        question: '第七天发芽率多少？',
        visible: ['缺少可以核查的引用'],
        root: span('ask', 'chain', {}, [
          span('plan', 'llm', { text: '{"scope":"current"}' }),
          span('shelf', 'tool', { fact: '春播八十粒' }),
          span('speak', 'chain', {}, [
            span('answer', 'llm', { text: '发芽率为 88% [1]。' }),
            span('citation.check', 'chain', { index: 1, reason: 'unsupported_percentage', numbers: [1] }),
          ]),
        ]),
        checks: [
          { stage: 'tool', key: '工具调用', expected: 'shelf', actual: 'shelf', status: 'pass' },
          { stage: 'reply', key: '正确数值', expected: '75%', actual: false, status: 'fail' },
          { stage: 'reply', key: '体验', status: 'review' },
        ],
      },
      { id: 'W04', question: '外部搜索', root: span('ask', 'chain'), visible: [], checks: [] },
    ],
  };
}

function page(data = sample(), hash = '') {
  return new JSDOM(render(data), { runScripts: 'dangerously', url: 'file:///local/report.html' + hash })
    .window;
}

test('035 AC-1 首屏优先差异，原始输出、校验、可见回复与时间可对照及定位', async () => {
  const { document: doc } = page();
  const active = doc.querySelector('#case');
  assert.match(active.textContent, /T10 · 123 ms/u);
  assert.match(active.textContent, /发芽率为 88%/u);
  assert.match(active.textContent, /段落 1.*引文未支持百分比.*unsupported_percentage.*\[1\]/u);
  assert.match(active.textContent, /缺少可以核查的引用/u);
  assert.match(active.textContent, /正确数值.*75%.*false/u);
  assert.doesNotMatch(active.textContent, /第一题的候选|合成输入/u);
  assert.equal(active.querySelectorAll('.tree details:not(.io)').length, 6);
  const call = [...active.querySelectorAll('.compare button')].find((b) => b.textContent.endsWith('answer'));
  call.click();
  const io = active.querySelector('.io[open]');
  assert.ok(io);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.match(io.textContent, /合成输入/u);
  assert.match(io.textContent, /2026-12-12T01:02:03.000Z → 2026-12-12T01:02:03.123Z/u);
  assert.equal(io.parentElement.parentElement.open, true);
  assert.match(io.textContent, /发芽率为 88%/u);
});

test('035 AC-2 支持题号直达、差异与复核筛选，不误判缺测或无输出', async () => {
  const { document: d } = page(sample(), '#I01');
  const body = d.querySelector('#case');
  assert.match(body.textContent, /第一题的候选/u);
  assert.doesNotMatch(body.textContent, /发芽率为/u);
  assert.match(d.querySelector('#stats').textContent, /1 题出现差异，3 题待复核/u);
  const query = d.querySelector('#query'),
    filter = d.querySelector('#filter');
  filter.value = 'fail';
  filter.onchange();
  assert.equal(d.querySelector('#count').textContent, '显示 1 / 3 题');
  assert.match(body.textContent, /T10/u);
  d.querySelector('#list button:not([hidden])').click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(filter.value, 'fail');
  filter.value = 'review';
  filter.onchange();
  query.value = 'w04';
  query.oninput();
  assert.match(body.textContent, /未记录可见答复/u);
  assert.match(body.textContent, /没有判定记录/u);
  assert.doesNotMatch(body.textContent, /符合|合格|通过/u);
  query.value = '未知';
  query.oninput();
  assert.match(body.textContent, /没有符合条件/u);
  assert.doesNotMatch(body.textContent, /第一题的候选/u);
});

test('035 AC-3 模拟报告隔离内部字段，防止正文注入，脚本和样式使用内容哈希', () => {
  const data = sample();
  data.mode = 'dry';
  const payload = '</script><img src=x onerror="window.marker=1"><script>window.marker=1</script>';
  data.rows[1].question = payload;
  data.rows[1].root.outputs = {
    error: '不嵌入原始异常',
    reasoning_content: '不嵌入推理',
    headers: { authorization: '隐藏头部' },
  };
  data.rows[1].root.children[0].outputs.text = payload;
  data.meta.extra = '不嵌入环境';
  const html = render(data);
  assert.doesNotMatch(html, /不嵌入|隐藏头部/u);
  const window = page(data),
    d = window.document;
  assert.match(d.title, /离线演练/u);
  assert.equal(window.marker, undefined);
  assert.equal(d.querySelector('img,iframe,[src],a,[onerror]'), null);
  assert.equal(d.querySelector('h2').textContent, payload);
  assert.equal(d.querySelector('.compare pre').textContent, payload);
  const csp = d.querySelector('meta[http-equiv]').content;
  assert.ok(csp.includes("default-src 'none'"));
  for (const tag of ['script:not([type])', 'style']) {
    const digest = createHash('sha256').update(d.querySelector(tag).textContent).digest('base64');
    assert.ok(csp.includes("'sha256-" + digest + "'"));
  }
});

test('035 AC-4 无题与提前停止均有明确标记', () => {
  const data = sample();
  data.rows = [];
  data.stop = '不应显示未经审核的异常';
  const { document: d } = page(data);
  assert.equal(d.querySelector('#stop').hidden, false);
  assert.match(d.querySelector('#case').textContent, /尚未记录题目/u);
  assert.doesNotMatch(d.body.textContent, /未经审核/u);
  assert.throws(() => render({ ...data, mode: 'unknown' }));
});
