import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setImmediate as settle } from 'node:timers/promises';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { offlineOnly } from '../evals/companions/offline.js';

const offline = offlineOnly();
const { harness } = await import('../evals/companions/host.js');
const { roster } = await import('../src/main/ai/prompts/index.ts');
const question = '新访客看不懂入口，怎么取舍？';
const judgment = (text) => JSON.stringify({ id: 'a', kind: 'judgment', text });
const invitation = { kind: 'invite', partnerId: 'yanqiu', reason: '再听听另一种理解。' };
const trailer = '【建议】' + JSON.stringify(invitation);

async function start(actors, replies) {
  const h = harness({ id: 'retry-records', actors, steps: [question] });
  h.plan = {
    scope: 'current',
    goal: 'opinion',
    task: { operation: 'direct', selection: 'none' },
    queries: [],
  };
  h.replies.push(...replies);
  await h.start('');
  return h;
}

test('059 AC-4 在讨论面板点击重试只请求失败伙伴一次，原轮、其他首答与后续讨论隔离', async (t) => {
  const old = '先让访客试着认路。';
  const later = '后来追加的意见。';
  const replacement = '先试着移除一个容易混淆的入口。';
  const h = await start(
    ['博远', '知行'],
    [
      judgment(old),
      '{"id":"a","kind":"judgment","text":"未闭合的草稿',
      judgment(later),
      judgment(replacement),
    ],
  );
  const snapshots = [];
  h.onTurn = () => snapshots.push(h.store.snapshot(h.id).turns.at(-1));
  const failed = (await offline.withReceiver(h.receive, () => h.ask())).turns.at(-1);
  assert.equal(failed.state, 'failed');
  assert.deepEqual(
    failed.speeches.map((s) => s.state),
    ['complete', 'failed'],
  );
  assert.match(failed.searchNote, /格式/u);
  assert.equal(failed.speeches[0].text, old);
  assert.equal(failed.speeches[1].text, '');
  assert.equal(h.plans.length, 1);
  assert.equal(h.requests.length, 2);
  const next = await offline.withReceiver(h.receive, () =>
    h.ask({ ids: ['boyuan'], mode: 'independent' }, '换个角度呢？'),
  );
  assert.equal(next.turns[1].state, 'complete');

  const html = await readFile(new URL('../src/renderer/index.html', import.meta.url), 'utf8');
  const { window } = new JSDOM(html);
  Object.assign(globalThis, { window, document: window.document, Option: window.Option });
  t.after(() => {
    window.close();
    for (const key of ['window', 'document', 'Option']) delete globalThis[key];
  });
  const actions = [];
  let pending;
  window.readingAssistant = {
    settings: { companions: async () => ({ profiles: roster, preferences: h.prefs }) },
    sync: {},
    discussion: {
      list: h.host.list,
      get: h.host.get,
      ask(id, text, retryOf, update, options) {
        actions.push({ id, text, retryOf });
        h.onTurn = (turn) => {
          snapshots.push(h.store.snapshot(h.id).turns.at(-1));
          update({ type: 'turn', turn: structuredClone(turn) });
        };
        pending = h.ask(options ?? null, text, retryOf);
        return pending;
      },
    },
  };
  const { createDiscussionPanel } = await import('../src/renderer/discussion-panel.js');
  const panel = createDiscussionPanel({ openSource() {}, onVisibility() {}, onChanged() {} });
  panel.setDocument(h.item);
  await panel.open({ ids: [h.id] });
  const button = document.querySelector('.discussion-turn button');
  assert.equal(button?.textContent, '重试知行的发言');
  await offline.withReceiver(h.receive, async () => {
    button.click();
    button.click();
    await pending;
    await settle();
    button.click();
    await assert.rejects(h.ask(null, question, failed.id), /已经重试/u);
  });
  assert.deepEqual(actions, [{ id: h.id, text: question, retryOf: failed.id }]);
  const saved = await h.turns();
  assert.deepEqual(saved.slice(0, 2), next.turns);
  assert.deepEqual(saved[0], failed);
  const retry = saved[2];
  assert.notEqual(retry.id, failed.id);
  assert.equal(retry.retryOf, failed.id);
  assert.equal(retry.retrySpeech, failed.speeches[1].id);
  assert.equal(retry.state, 'complete', retry.error);
  assert.deepEqual(
    retry.speeches.map((s) => s.partnerId),
    ['zhixing'],
  );
  assert.equal(retry.speeches[0].text, replacement);
  assert.equal(h.plans.length, 3);
  assert.equal(h.requests.length, 4);
  assert.deepEqual(
    h.events.filter((e) => e.kind === 'planner' || e.kind === 'speaker').map((e) => e.detail.actor ?? e.kind),
    ['planner', 'boyuan', 'zhixing', 'planner', 'boyuan', 'planner', 'zhixing'],
  );
  assert.equal(h.replies.length, 0);
  assert.doesNotMatch(
    JSON.stringify([h.plans.at(-1).input, h.requests.at(-1)]),
    /试着认路|换个角度呢|后来追加|未闭合的草稿/u,
  );
  assert.deepEqual(snapshots, h.sent);
  assert.deepEqual(
    h.sent.filter((turn) => turn.state !== 'streaming'),
    saved,
  );
  assert.deepEqual(h.queued, saved);
  assert.equal(saved.length, 3);
  assert.doesNotMatch(JSON.stringify(h.sent), /未闭合的草稿|judgment/u);
  const messages = document.querySelector('#discussion-messages').textContent;
  assert.match(messages, /先试着移除/u);
  assert.doesNotMatch(messages, /重试|未闭合的草稿|judgment/u);
  assert.equal(offline.blocked, 0);
});

test('059 AC-4 结构化回答末尾的邀请只在当前窗口有效，接受后不重复发言或继续邀请', async () => {
  const h = await start(
    ['博远'],
    [
      judgment('先留一个明确的入口。') + '\n' + trailer,
      judgment('可以让访客给入口起名字。') + '\n' + trailer,
    ],
  );
  await offline.withReceiver(h.receive, async () => {
    const first = (await h.ask()).turns[0];
    assert.equal(first.state, 'complete');
    assert.deepEqual(first.suggestion, invitation);
    assert.equal(h.requests.length, 1);
    const accept = () => h.ask({ accept: first.id }, '');
    const second = (await accept()).turns[1];
    assert.equal(second.state, 'complete', second.error);
    assert.equal(second.action, 'invite');
    assert.equal(second.speeches[0].partnerId, invitation.partnerId);
    assert.equal(second.speeches[0].replyTo, first.speeches[0].id);
    assert.equal(second.suggestion, undefined);
    await assert.rejects(accept(), /失效/u);
  });
  assert.equal(h.plans.length, 2);
  assert.equal(h.requests.length, 2);
  assert.equal(h.queued.length, 2);
  assert.deepEqual(h.queued, await h.turns());
  assert.doesNotMatch(JSON.stringify([h.sent, h.queued]), /【建议】|再听听另一种理解|"suggestion"/u);
  assert.equal(offline.blocked, 0);
});
