import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { discussionRecord } from '../src/main/archive-format.js';
import { createDiscussionStore } from '../src/main/discussion-store.js';
import { createCloudShelf } from '../src/main/icloud-shelf.js';
import { webCitationSnapshot } from '../src/main/web-citation.js';

const documentId = '1'.repeat(64);
const createdAt = '2026-12-10T08:00:00.000Z';
const citation = {
  number: 4, kind: 'web', title: '示例气象站', text: '这是公开的示例摘录。', url: 'https://example.org/atmosphere',
  retrievedAt: createdAt, publishedAt: '2026-10-01', contentHash: 'a'.repeat(64), sourceStart: 42,
};
citation.sourceEnd = citation.sourceStart + citation.text.length;
const anchor = { text: '', scope: 'document' };
function turn() {
  return {
    id: crypto.randomUUID(), question: '查询公开术语', reply: '该数据来自观测 [4]。', state: 'complete', createdAt,
    sources: [{ ...citation, rawHtml: 'private-marker' }, { ...citation, number: 3, text: 'private-marker' }],
    webSearchQuery: 'private-marker',
  };
}

test('网页出处仅保存已用字段，兼容手机旧字段，拒绝无效 URL 及无效位置', () => {
  assert.deepEqual(webCitationSnapshot({ ...citation, hidden: 'private-marker' }), citation);
  const legacy = { kind: 'web', number: 4, title: '网页', text: '摘录', url: 'https://example.org/', sourceStart: 13 };
  assert.deepEqual(webCitationSnapshot(legacy), legacy);
  for (const url of ['file:///tmp/report', 'http://127.0.0.1/a', 'https://user:pass@example.com/']) {
    assert.throws(() => webCitationSnapshot({ ...citation, url }));
  }
  assert.throws(() => webCitationSnapshot({ ...citation, sourceEnd: 43 }));
});

test('书架云端 v1 往返和档案保留已用网页的原编号与摘录；旧端重放不覆盖完整版本', async t => {
  const root = await mkdtemp(join(tmpdir(), 'reader-web-citation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const original = join(root, 'sample.txt');
  await writeFile(original, '示例书');
  const library = {
    list: async () => ({ items: [{ id: documentId, title: '示例书', kind: 'txt', importedAt: createdAt }] }),
    originalPath: () => original,
  };
  const store = createDiscussionStore(join(root, 'discussions'));
  const discussion = await store.create(documentId, anchor);
  const saved = turn();
  await store.update(discussion.id, (session) => session.turns.push(saved));
  const cloud = createCloudShelf(join(root, 'cloud'), library, store);
  await cloud.refresh();
  const bookFolder = join(root, 'cloud', 'books-v1', documentId);
  const eventFile = join(bookFolder, saved.id + '.json');
  const exported = JSON.parse(await readFile(eventFile, 'utf8'));
  assert.equal(exported.version, 1);
  assert.deepEqual(exported.turn.sources, [citation]);
  assert.doesNotMatch(JSON.stringify(exported), /private-marker/);
  const { number, kind, title, text, url } = citation;
  const phone = { ...exported, author: 'iphone', turn: { ...exported.turn, sources: [{ number, kind, title, text, url }] } };
  await writeFile(eventFile, JSON.stringify(phone));
  await createCloudShelf(join(root, 'cloud'), library, store).refresh();
  assert.equal((await store.read(discussion.id)).turns[0].sources[0].contentHash, citation.contentHash);
  phone.turn.id = crypto.randomUUID();
  await writeFile(join(bookFolder, phone.turn.id + '.json'), JSON.stringify(phone));
  assert.equal((await cloud.refresh()).changed, true);
  const received = (await store.read(discussion.id)).turns.find(entry => entry.id === phone.turn.id);
  assert.deepEqual(received.sources, phone.turn.sources);
  const files = discussionRecord({ sessionId: discussion.id, document: documentId, anchor, turn: saved,
    index: 0, createdAt }, { folder: 'book', text: 'book/text.txt' });
  const markdown = files[0].bytes.toString();
  for (const field of ['[4]', citation.url, citation.title, citation.text, citation.retrievedAt, citation.contentHash,
    `字符 [${citation.sourceStart}, ${citation.sourceEnd})`]) assert.ok(markdown.includes(field));
  assert.doesNotMatch(markdown, /private-marker/);
});

test('桌面讨论先显示留存摘录，点击原网页才打开本轮实际引用', async t => {
  const html = await readFile(new URL('../src/renderer/index.html', import.meta.url), 'utf8');
  const dom = new JSDOM(html);
  const { window } = dom;
  globalThis.window = window;
  globalThis.document = window.document;
  globalThis.Option = window.Option;
  t.after(() => { dom.window.close(); delete globalThis.window; delete globalThis.document; delete globalThis.Option; });
  const saved = { id: 'example', document: documentId, anchor, turns: [turn()] };
  window.readingAssistant = { discussion: { get: async () => saved, list: async () => [saved] }, sync: {} };
  const opened = [];
  const { createDiscussionPanel } = await import('../src/renderer/discussion-panel.js');
  const panel = createDiscussionPanel({ openSource: (source) => opened.push(source.url), onVisibility: () => {} });
  panel.setDocument({ id: documentId });
  await panel.open({ ids: ['example'] });
  const card = document.querySelector('.discussion-sources details');
  assert.match(card.querySelector('summary').textContent, /\[4\] 公开网页/);
  assert.equal(card.querySelector('blockquote').textContent, citation.text);
  assert.doesNotMatch(card.textContent, /private-marker/);
  assert.deepEqual(opened, []);
  card.querySelector('button').click();
  assert.deepEqual(opened, [citation.url]);
});
