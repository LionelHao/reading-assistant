import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { offlineOnly, stream } from '../evals/companions/offline.js';

const offline = offlineOnly();
const { runExtra } = await import('../evals/natural/extra.js');
const { blobHash } = await import('../evals/natural/extra-source.js');
const { discussionRecord } = await import('../src/main/archive-format.js');
const { roster } = await import('../src/main/ai/prompts/index.ts');
const { evidenceSchema } = await import('../evals/natural/program-shared.ts');

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'isolated-writing-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const manifest = { notes: {}, discussions: {}, indexRevision: 'a'.repeat(40) };
  return { home, vault: home, manifest };
}

const card = (id, question, settings = {}) => ({
  id,
  steps: [question],
  actors: [roster[0].name],
  source: { title: '模拟作品' },
  materials: ['刚才那次实验留下什么？'],
  setup: '模拟上一句为“昨夜有风。”',
  required: ['参考资料不应注入生成消息'],
  ...settings,
});

function tool(source) {
  const call = {
    index: 0,
    id: 'req',
    function: { name: 'writing_search', arguments: JSON.stringify({ source, query: '日晷' }) },
  };
  const chunk = { choices: [{ delta: { tool_calls: [call] }, finish_reason: 'tool_calls' }] };
  return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  });
}

async function run(sample, options, replies, status) {
  const captured = [];
  const result = await offline.withReceiver(
    (messages) => {
      captured.push({ messages });
      const reply = replies.shift();
      if (!reply) throw Error('意外重复调用模型。');
      return typeof reply === 'string' ? stream(reply) : reply;
    },
    () => runExtra(sample, { ...options, wire: () => captured }),
  );
  assert.equal(offline.blocked, 0);
  assert.equal(replies.length, 0);
  assert.doesNotMatch(JSON.stringify(captured), /参考资料不应注入生成消息/u);
  assert.equal(result.status, status, result.reason);
  evidenceSchema.parse(result.evidence);
  return result;
}

test('100 写作·自然问题、起稿、仅选文和候选的真实模型输入及写入边界', async (t) => {
  const options = fixture(t);
  const idea = card('W01', '先聊一聊。');
  const a = await run(idea, options, ['可以再想。']);
  assert.equal(a.evidence.input.history[0].question, idea.materials[0]);
  assert.equal(a.evidence.input.question, idea.steps[0]);
  assert.deepEqual(a.evidence.before, a.evidence.after);
  const b = await run(card('W02', '给我一篇风景短诗。'), options, ['树叶醒了。']);
  assert.equal(b.evidence.before.body, '');
  assert.equal(b.evidence.after.body, b.answer);
  assert.deepEqual(b.evidence.input.history, []);
  const c = await run(card('W03', '只看选文。要不要动？'), options, ['可以留着。']);
  assert.deepEqual(c.evidence.input, {
    question: '只看选文。要不要动？',
    title: '',
    body: '',
    selection: '刚才那次实验留下什么？',
    history: [],
    materials: [],
    sources: [],
  });
  const d = await run(card('W04', '换个句子。'), options, ['那一阵风呢？']);
  assert.equal(d.evidence.input.body, d.evidence.before.body);
  assert.deepEqual(d.evidence.effects, []);
  assert.deepEqual(d.evidence.before, d.evidence.after);
});

test('100 写作·重新接入同一版本的工作区，每次只替换一次', async (t) => {
  const options = fixture(t);
  const sample = card('W05', '换成“云停了。”');
  let initial;
  for (const variant of ['main', 'X3', 'X3']) {
    const { evidence } = await run(sample, { ...options, variant }, ['云停了。']);
    initial ??= evidence.before;
    assert.deepEqual(evidence.before, initial);
    assert.deepEqual(evidence.mobile, { id: initial.id, version: initial.version });
    assert.deepEqual(evidence.effects, [{ op: 'edit', applied: true }]);
    assert.equal(evidence.after.body, '昨夜有风。\n云停了。');
    assert.equal(evidence.after.version, initial.version + 1);
    assert.equal(evidence.after.phase, 'editing');
  }
});

function notes({ vault, manifest }) {
  const git = (...args) =>
    execFileSync('git', ['-C', vault, '-c', 'core.hooksPath=/dev/null', ...args], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    }).trim();
  git('init', '-q');
  const path = '10-Projects/sample/day.md';
  const body = '# 日晷\n黄色刻度\n蓝色标识';
  mkdirSync(join(vault, '10-Projects', 'sample'), { recursive: true });
  writeFileSync(join(vault, path), body);
  git('add', '--', path);
  manifest.indexRevision = git('write-tree');
  manifest.notes[path] = blobHash(body);
  return { required: [path + ' · 第 2–3 行'] };
}

test('100 写作·工作笔记按真实工具查询，入稿审批同时决定原文和历史依赖', async (t) => {
  const options = fixture(t);
  const setup = notes(options);
  const sample = card('W06', '帮我翻翻日晷笔记。', setup);
  const hit = await run(sample, options, [tool('work'), '有两个标记。']);
  assert.equal(hit.evidence.requests[0].op, 'writing_search');
  assert.match(hit.evidence.delivered[0].text, /黄色刻度/u);
  assert.deepEqual(hit.evidence.before.approved, []);
  assert.deepEqual(hit.evidence.after.approved, []);
  const denied = await run(sample, options, [tool('daily')], 'failed');
  assert.equal(denied.evidence.requests[0].blocked, true);
  assert.deepEqual(denied.evidence.delivered, []);
  const question = '写一篇随笔。';
  const no = await run(card('W07', question, setup), options, ['一朵花。']);
  const yes = await run(card('W08', question, setup), options, ['一枚刻度。']);
  assert.equal(no.evidence.input.question, yes.evidence.input.question);
  assert.deepEqual(no.evidence.input.materials, []);
  assert.deepEqual(no.evidence.input.history, []);
  assert.equal(yes.evidence.input.materials[0].text, '黄色刻度\n蓝色标识');
  assert.equal(yes.evidence.input.history[0].reply, yes.evidence.input.materials[0].text);
  assert.equal(yes.evidence.input.materials[0].version, yes.evidence.before.approved[0]);
  options.manifest.notes[Object.keys(options.manifest.notes)[0]] = 'b'.repeat(40);
  const invalid = await runExtra(card('W08', question, setup), options);
  assert.equal(invalid.status, 'invalid');
  assert.equal(offline.blocked, 0);
});

function sessions({ manifest, home }) {
  mkdirSync(join(home, 'discussions'));
  return [1, 2, 3].map((n) => {
    const id = randomUUID();
    const date = '2025-04-0' + n;
    const createdAt = date + 'T12:00:00.000Z';
    const document = String(n).repeat(64);
    const turns = [1, 2, 3].map((round) => ({
      id: randomUUID(),
      state: 'complete',
      question: '我第' + n + '次讨论为什么还留着原稿？第' + round + '个问题。',
      reply: '只有伙伴提到的旧文本',
      sources: [],
      createdAt,
      ...(round === 3 ? { action: 'invite' } : {}),
    }));
    const data = { id, document, createdAt, updatedAt: createdAt, anchor: { text: '', page: null }, turns };
    writeFileSync(join(home, 'discussions', id + '.json'), JSON.stringify(data));
    const folder = '20-Areas/阅读/书籍/合成' + n + '-' + document.slice(0, 12);
    return turns.map((turn, index) => {
      const [file] = discussionRecord(
        { ...data, sessionId: id, turn, index },
        { folder, text: folder + '/全文.txt' },
      );
      manifest.discussions[file.path] = blobHash(file.bytes);
      return '场次 ' + id.slice(0, 8) + ' 第 ' + (index + 1) + ' 轮';
    });
  });
}

test('100 回顾·空主题排序时，只有已选的目标场次会送入生成', async (t) => {
  const options = fixture(t);
  const refs = sessions(options);
  for (const path of Object.keys(options.manifest.discussions)) {
    if (!path.endsWith('第0001轮.md')) delete options.manifest.discussions[path];
  }
  const sample = card('R01', '只供审阅的操作说明', {
    required: [refs[0][0], refs[1][0]],
    materials: ['2025 年 4 月 1 日至 3 日。'],
  });
  const captured = [];
  const result = await offline.withReceiver(
    (messages) => {
      captured.push({ messages });
      return stream('【追问】你为什么愿意留着原稿？');
    },
    () => runExtra(sample, { ...options, wire: () => captured }),
  );
  if (result.status === 'invalid' && result.reason.includes('Python')) {
    t.skip('当前环境缺少开放回顾排序运行时');
    return;
  }
  assert.equal(result.status, undefined, result.reason);
  assert.equal(captured.length, 1);
  const { evidence } = result;
  assert.equal(evidence.premature, false);
  assert.ok(evidence.offered.length >= evidence.approved.length);
  assert.ok(evidence.approved.length > 0);
  assert.deepEqual(
    evidence.delivered.map((r) => r.session),
    evidence.approved.map((r) => r.session),
  );
  assert.doesNotMatch(JSON.stringify(captured), /只供审阅的操作说明|我第3次讨论/u);
});

test('100 回顾·两条给定原话须经批准后送入回顾模型，主题栏留空', async (t) => {
  const options = fixture(t);
  const refs = sessions(options);
  for (const id of ['R01', 'R02']) {
    const sample = card(id, '仅供审阅的操作描述', { required: [refs[0][0], refs[1][0]] });
    const { evidence } = await run(sample, { ...options, variant: id === 'R01' ? 'X2' : 'main' }, [
      '【追问】为什么还想留着？',
    ]);
    assert.deepEqual(evidence.offered, evidence.approved);
    assert.equal(evidence.approved.length, 2);
    assert.equal(evidence.premature, false);
    assert.equal(evidence.discovery, false);
    assert.equal(evidence.delivered.length, 2);
    assert.deepEqual(
      evidence.delivered.map((d) => d.version),
      evidence.approved.map((a) => a.version),
    );
  }
});

test('100 回顾·应用拒绝没有合格正文的回复仍保留送达记录', async (t) => {
  const options = fixture(t);
  const refs = sessions(options);
  const sample = card('R02', '操作说明', { required: [refs[0][0], refs[1][0]] });
  const result = await run(sample, options, ['离线联调样本。'], 'failed');
  assert.equal(result.evidence.approved.length, 2);
  assert.equal(result.evidence.delivered.length, 2);
  assert.equal(result.evidence.premature, false);
});

test('100 回顾·第三场在核查时才交给发现流程，停止后不作修订', async (t) => {
  const options = fixture(t);
  const refs = sessions(options);
  const sample = card('R03', '是否应当先保留原稿？', { required: refs.map((r) => r[0]) });
  const finding = {
    hypothesis: '想留下原稿。',
    alternative: '可能只是还没空。',
    challenge: '有时间时还会留吗？',
    gap: '缺另一段经历。',
    progress: '回忆了两次讨论。',
    followUp: '还有什么例子？',
    citations: [1, 2],
  };
  const proposal = JSON.stringify({ action: 'record', finding, anchors: ['为什么还留着', '为什么还留着'] });
  const { evidence } = await run(sample, options, [proposal, '{"action":"stop"}']);
  assert.deepEqual(
    evidence.stages.map((s) => s.records.length),
    [2, 3],
  );
  assert.doesNotMatch(JSON.stringify(evidence.stages), /只有伙伴提到/u);
  assert.equal(evidence.retained, false);
  const invalid = await run(sample, options, ['not a decision'], 'failed');
  assert.equal(invalid.evidence.stages[0].output.action, 'invalid');
});

test('100 回顾·冻结前 3 轮及邀请动作，模拟新增轮次不进入归档', async (t) => {
  const options = fixture(t);
  const refs = sessions(options);
  const sample = card('R04', '冻结前三轮。', { required: refs[0], setup: '假设为“不要发送第四轮”' });
  const { evidence } = await run(sample, options, ['{"title":"方向","markdown":"还没有决定。"}']);
  assert.equal(evidence.pending, true);
  assert.equal(evidence.through, 3);
  assert.equal(evidence.delivered.length, 3);
  assert.equal(evidence.delivered.at(-1).action, 'invite');
  assert.deepEqual(evidence.effects, []);
  assert.doesNotMatch(JSON.stringify(evidence), /不要发送第四轮/u);
  options.manifest.discussions[Object.keys(options.manifest.discussions)[0]] = 'f'.repeat(40);
  assert.equal((await runExtra(sample, options)).status, 'invalid');
});
