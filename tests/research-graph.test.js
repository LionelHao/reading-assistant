import test from 'node:test';
import assert from 'node:assert/strict';
import { research, researchGeneration } from '../src/main/ai/graphs/longitudinal-research.ts';
import { prompt } from '../src/main/ai/prompts/index.ts';

const input = (signal = new AbortController().signal) => ({
  records: [
    { number: 1, group: 1, date: '2021-04-11', question: '补色会盖住那道浅线，我拒绝了。' },
    { number: 2, group: 2, date: '2023-05-07', question: '我同意剪掉响声，母带还在。' },
    { number: 3, group: 3, date: '2025-11-03', question: '试色片可以揭下来，我嫌蓝色太抢眼了。' },
  ],
  topic: '能不能回到原样有多重要？',
  signal,
  async validate() {
    signal.throwIfAborted();
  },
});
const finding = {
  hypothesis: '读者可能希望保留原始细节。',
  alternative: '或许在意的是细节本身的价值。',
  challenge: '能够恢复却拒绝修改的经历可以挑战这个解释。',
  gap: '还缺愿意试过却最终不接受的经历。',
  progress: '能找回和是否保留还无法区分。',
  followUp: '母带如果只有一份，你还愿意剪吗？',
  citations: [1, 2],
};
const record = { action: 'record', finding, anchors: ['盖住那道浅线', '母带还在'] };
const objection = {
  action: 'revise',
  objection: '试过可以恢复的修改，仍放弃了。',
  number: 3,
  anchor: '蓝色太抢眼',
};
const changed = { ...finding, hypothesis: '有退路可能只影响愿不愿意尝试。', citations: [1, 2, 3] };
const result = { action: 'record', finding: changed, anchors: [...record.anchors, '试色片可以揭下来'] };
function generate(values, calls = []) {
  return async (phase, messages) => {
    calls.push(phase);
    assert.equal(messages.length, 2);
    assert.equal(messages[0].content, prompt('research.' + phase));
    const data = JSON.parse(messages[1].content);
    assert.equal(data.records.length, phase === 'propose' ? 2 : 3);
    assert.equal('objection' in data, phase === 'revise');
    assert.ok(values.length, '超出研究预算');
    return JSON.stringify(values.shift());
  };
}
test('045 首轮留出第三场，审阅异议有逐字依据才允许一次修正', async () => {
  const calls = [];
  assert.deepEqual(await research(input(), generate([record, objection, result], calls)), changed);
  assert.deepEqual(calls, ['propose', 'check', 'revise']);
  assert.deepEqual(await research(input(), generate([record, result])), changed);
});
test('045 不能拿原提议充当修订。无发现或没有新依据就停止', async () => {
  for (const plan of [
    [{ action: 'stop' }],
    [record, { action: 'stop' }],
    [record, objection, record],
    [record, objection, { action: 'stop' }],
  ]) {
    assert.equal(await research(input(), generate(plan)), undefined);
  }
});
test('045 无效输出、伪引、越权引用和反复修订均拒绝，错误不回显模型正文', async () => {
  for (const plan of [
    [{ draft: '未验证内容' }],
    [result],
    [{ ...record, anchors: ['这句没有说过', '母带还在'] }],
    [record, { ...objection, number: 4 }],
    [record, objection, objection],
    [record, { ...record, finding: { ...finding, followUp: '不是问题' } }],
    [record, { ...record, finding: { ...finding, citations: [1, 1] } }],
  ]) {
    await assert.rejects(research(input(), generate(plan)), /研究结果无法核对/);
  }
});
test('045 撤权和取消阻断后续模型调用', async () => {
  const calls = [];
  let checks = 0;
  await assert.rejects(
    research(
      {
        ...input(),
        validate: async () => {
          if (++checks === 2) throw Error('撤回');
        },
      },
      generate([record], calls),
    ),
    /撤回/,
  );
  assert.equal(calls.length, 1);
  const controller = new AbortController();
  await assert.rejects(
    research(input(controller.signal), async () => {
      controller.abort();
      return JSON.stringify(record);
    }),
  );
});
test('045 发现调用只送出当前材料，无工具、无重试，输出有上限', async (t) => {
  const env = process.env;
  process.env = {
    ...env,
    DEEPSEEK_API_KEY: 'synthetic',
    DEEPSEEK_BASE_URL: 'https://fixture.invalid/v1',
    READING_LANGSMITH_MODE: 'full',
    LANGSMITH_API_KEY: 'fixture',
  };
  t.after(() => {
    process.env = env;
  });
  const sent = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const data = JSON.parse(init.body);
    sent.push([String(url), data]);
    const stream = JSON.stringify({
      choices: [{ delta: { content: '{"action":"stop"}' }, finish_reason: 'stop' }],
    });
    return new Response('data: ' + stream + '\n\ndata: [DONE]\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    });
  });
  const calls = [];
  await research(
    input(),
    researchGeneration(async (phase, messages) => calls.push([phase, messages])),
  );
  assert.equal(sent.length, 1);
  assert.equal(sent[0][0], 'https://fixture.invalid/v1/chat/completions');
  assert.deepEqual(sent[0][1].tools, []);
  assert.equal(sent[0][1].max_tokens, 1536);
  assert.equal(calls[0][0], 'research_propose');
  assert.deepEqual(calls[0][1], sent[0][1].messages);
  assert.doesNotMatch(JSON.stringify(sent), /试色片可以揭下来/);
});
