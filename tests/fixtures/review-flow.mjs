import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { readFileSync } from 'node:fs';
import { createDiscussions } from '../../src/main/discussion.js';
import { createDiscussionStore } from '../../src/main/discussion-store.js';
import { createReflectionStore } from '../../src/main/reflection-store.ts';
import { createProjectSearch } from '../../src/main/project-search.js';
import { createCompanionSettings } from '../../src/main/infrastructure/companion-settings.ts';
import { roster } from '../../src/main/ai/prompts/companions.ts';

const db = process.argv[2];
const home = dirname(db);
assert.equal(dirname(home), process.env.HOME);
assert.equal(process.env.DEVBRAIN_MIRROR_PATH, join(process.env.HOME, 'mirror'));
assert.equal(process.env.PATH.split(':')[0], process.env.HOME);
assert.match(readFileSync(join(process.env.HOME, 'gh'), 'utf8'), /GH_TEST_CALLS/);
process.env.DEEPSEEK_API_KEY = 'synthetic';
process.env.DEEPSEEK_BASE_URL = 'https://mock.invalid/v1';
const submitted = [];
globalThis.fetch = async (url, init) => {
  assert.equal(String(url), 'https://mock.invalid/v1/chat/completions');
  const payload = JSON.parse(init.body);
  const last = JSON.parse(payload.messages.at(-1).content);
  submitted.push(last);
  assert.doesNotMatch(init.body, /页边笔记|换了理由|第几页/);
  assert.deepEqual(
    last.recalledDiscussion.map((row) => row.title),
    ['重读札记', '练习曲'],
  );
  const content =
    '【事实】你和当时的助理聊过重读一章时的疑问[1]。后来你用回放听出了变化[2]。\n\n【追问】如果能回放自己第一次的理解，你最想听出什么不同？';
  const chunk = JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] });
  return new Response('data: ' + chunk + '\n\ndata: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  });
};
const projects = createProjectSearch(db, { queryEmbedding: false });
const prefs = createCompanionSettings(join(home, 'prefs.json'), roster);
const reflections = createReflectionStore(join(home, 'memory.sqlite3'));
const session = createDiscussions({
  projects,
  reflections,
  store: createDiscussionStore(join(home, 'discussions')),
  companionSettings: prefs,
});
const api = session.reflection;
const start = (request) => api.start(request, new AbortController().signal);
const input = { ids: ['wenchuan'], mode: 'independent', topic: '', from: '2022-01-01', to: '2025-12-31' };
const calls = () => readFileSync(process.env.GH_TEST_CALLS, 'utf8');
try {
  const preview = await start(input);
  assert.ok(preview.recallOffer, preview.note);
  const { token, groups } = preview.recallOffer;
  assert.deepEqual(
    groups.map((g) => g.title),
    ['重读札记', '练习曲', '页边笔记'],
  );
  assert.equal(submitted.length, 0);
  assert.equal(calls(), '');
  const selected = groups.slice(0, 2).map((g) => g.id);
  const { review } = await start({ ...input, recall: { token, selected, approved: true } });
  assert.equal(review.state, 'complete');
  assert.match(review.reply, /重读.+\[1\].+回放.+\[2\]/);
  assert.ok(await projects.verifyReview(review.sources));
  const { questions } = await api.change({
    type: 'create',
    title: '怎么知道自己读得更深了？',
    sessions: review.sources.map((s) => s.session),
  });
  const follow = { ...input, topic: questions[0].title, questionId: questions[0].id };
  const second = await start(follow);
  assert.equal(submitted.length, 1);
  const ids = second.recallOffer.groups.filter((g) => g.title !== '页边笔记').map((g) => g.id);
  const next = await start({
    ...follow,
    recall: { token: second.recallOffer.token, selected: ids, approved: true },
  });
  assert.equal(next.review.state, 'complete');
  assert.equal(api.snapshot().reviews.length, 2);
  process.stdout.write(
    JSON.stringify({
      offers: groups.length,
      approved: selected.length,
      messages: submitted.length,
      questions: questions.length,
    }),
  );
} finally {
  projects.close();
  reflections.close();
}
