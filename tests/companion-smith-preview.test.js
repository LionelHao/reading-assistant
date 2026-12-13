import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { preview } from '../evals/companion-smith/preview.js';

function fixture() {
  return {
    experiments: [0, 1, 2].map((version) => {
      const results = Array.from({ length: 96 }, (_, i) => ({
        inputs: { id: 'C' + String(i + 1).padStart(2, '0'), title: '历史补录 ' + version },
        actual_outputs: { observed: version, reference: i },
        evaluation_scores:
          i === 95
            ? [{ key: 'measured', score: 0 }]
            : [
                { key: 'needs_review', score: 1 },
                { key: 'badcase', score: Number(i === version) },
              ],
      }));
      return {
        body: { dataset_name: '合成对照', experiment_name: '实验-' + version, results },
        children: [
          {
            caseId: results[version].inputs.id,
            nodes: [
              {
                name: '第' + version + '份',
                run_type: 'chain',
                inputs: { phase: 'reply' },
                outputs: { visible: '本地核查' },
              },
            ],
          },
        ],
      };
    }),
  };
}

test('034 AC-3 三份实验按原字段展示，题号、实验、差异可以组合筛选，不补写缺测分数', () => {
  const payload = fixture();
  const { window } = new JSDOM(preview(payload, 'fixture'), { runScripts: 'dangerously' });
  const doc = window.document;
  const shown = () => [...doc.querySelectorAll('.case:not([hidden])')];
  const choose = (id, value) => {
    const element = doc.getElementById(id);
    element.value = value;
    element.dispatchEvent(new window.Event(id === 'query' ? 'input' : 'change'));
  };
  assert.equal(shown().length, 288);
  assert.deepEqual(
    [...doc.querySelectorAll('.stats')].map((el) => el.textContent),
    Array(3).fill('96 题 · 1 条差异 · 1 个子节点'),
  );
  assert.match(doc.body.textContent, /LangSmith 美国区/u);
  assert.match(doc.body.textContent, /parent_run_id、dotted_order/u);
  assert.match(doc.body.textContent, /原始草稿/u);
  choose('badcase', '1');
  assert.equal(shown().length, 3);
  choose('query', ' c02 ');
  assert.equal(shown().length, 1);
  choose('experiment', '0');
  assert.equal(shown().length, 0);
  assert.equal(doc.getElementById('empty').hidden, false);
  choose('experiment', '1');
  assert.equal(shown().length, 1);
  const [item] = shown();
  item.querySelector('summary').click();
  assert.ok(item.open);
  const { body, children } = payload.experiments[1];
  const { results, ...metadata } = body;
  assert.deepEqual(JSON.parse(doc.querySelectorAll('article pre')[1].textContent), metadata);
  assert.deepEqual(
    [...item.querySelectorAll('pre')].map((el) => JSON.parse(el.textContent)),
    [results[1], children[0]],
  );
  doc.querySelector('#reset').click();
  assert.equal(shown().length, 288);
  choose('badcase', 'unknown');
  assert.equal(shown().length, 3);
  assert.deepEqual(JSON.parse(shown()[1].querySelector('pre').textContent), results[95]);
  window.close();
});

test('034 AC-3 嵌入的清单精确还原，脚本散列可核，原文只显示为文本', () => {
  const payload = fixture();
  const marker =
    '</script><script>globalThis.injected=true</script><img src="https://invalid.local/">中文 & < >';
  const experiment = payload.experiments[0];
  payload.experiments = [experiment];
  experiment.body.results.length = 1;
  experiment.body.experiment_name = experiment.body.results[0].inputs.title = marker;
  experiment.children[0].nodes[0].outputs.visible = marker;
  const html = preview(payload, marker);
  const { window } = new JSDOM(html, { runScripts: 'dangerously' });
  const doc = window.document;
  const source = doc.querySelector('script#manifest[type="application/json"]').textContent;
  assert.ok(!source.includes('<'));
  assert.equal(JSON.stringify(JSON.parse(source)), JSON.stringify(payload));
  assert.equal(doc.querySelector('code').textContent, marker);
  assert.equal(doc.querySelector('article h3').textContent, marker);
  assert.equal(doc.querySelectorAll('script').length, 2);
  assert.equal(doc.querySelector('img,link,iframe,[src],[href]'), null);
  assert.equal(window.injected, undefined);
  const hash = createHash('sha256')
    .update(doc.querySelector('script:not(#manifest)').textContent)
    .digest('base64');
  const csp = doc.querySelector('meta[http-equiv]').content;
  assert.ok(csp.includes("script-src 'sha256-" + hash + "'"));
  assert.ok(csp.includes("default-src 'none'"));
  window.close();
});
