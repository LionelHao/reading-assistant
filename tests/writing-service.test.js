import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWritingService } from '../src/main/application/writing-service.ts';
import { createWritingPublication } from '../src/main/application/writing-publication.ts';
import { openWritingDatabase } from '../src/main/infrastructure/writing-database.ts';

const source = {
  source: 'shelf',
  origin: 'source-id',
  stamp: 'version-one',
  title: '私密摘录',
  text: '一张回执',
  locator: '第七页',
};
const result = (text = '又读了一遍') => ({ text, truncated: false });
const notice = () => {};
const identity = ({ id, version }) => ({ id, version });
const edit = (service, work, body, checkpoint = true) =>
  service.edit({ ...identity(work), title: work.title, body, checkpoint });
const change = (service, work, op, key) => service.change({ ...identity(work), op, key });
const request = (work, args = {}) => ({
  ...identity(work),
  partnerId: 'mingbian',
  action: 'discuss',
  question: '这封信呢？',
  ...args,
});
const anchor = { start: 0, end: 2, text: '回信', exact: true };

function fixture(t, custom = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'writing-store-'));
  const calls = [];
  const commits = [];
  let service;
  let publishedWorks;
  function open() {
    const store = openWritingDatabase(join(folder, 'writing.sqlite3'));
    publishedWorks = store.publishedWorks;
    const publication = createWritingPublication({
      read: store.read,
      load: store.load,
      save: store.persist,
      published: store.published,
      publisher: {
        async publishWriting({ beforeCommit, content, mode }) {
          beforeCommit();
          commits.push({ content, mode });
          return { oid: 'd'.repeat(40), commit: 'e'.repeat(40) };
        },
      },
    });
    service = createWritingService({
      store,
      publication,
      partner: (id) =>
        id === 'mingbian' ? { name: '明辨', soul: '明确自己相信什么', version: 1 } : undefined,
      current: async (items) => items.map(() => true),
      retrieve: async () => [source],
      viewpoint: (id) =>
        id === 'a'.repeat(64) ? { title: '想写的事', text: '已提炼的想法', anchor: '阅读原话' } : undefined,
      ...custom,
      async generate(input) {
        calls.push(input);
        return custom.generate ? custom.generate(input) : result();
      },
    });
    return service;
  }
  t.after(() => {
    service.close();
    rmSync(folder, { force: true, recursive: true });
  });
  return {
    service: open(),
    copies: () => publishedWorks(),
    calls,
    commits,
    reopen() {
      service.close();
      return open();
    },
  };
}

test('062 个人作品、系列与灵感各自保存在本机，拒绝伪造的项目、状态及过期写入', (t) => {
  const { service: s, reopen } = fixture(t);
  assert.deepEqual(s.list(), { works: [], projects: [], ideas: [], sources: [] });
  const project = s.project('书信集').projects[0];
  s.idea('盼望');
  assert.throws(() => s.create({ title: '伪造', phase: 'published' }));
  assert.throws(() => s.create({ projectId: randomUUID() }), /项目/);
  assert.throws(() => s.sources(['shelf', 'shelf']));
  assert.throws(() => s.sources(['web']));
  const work = s.create({ title: '等回信', projectId: project.id });
  const first = edit(s, work, '第一封');
  const next = edit(s, first, '第二', false);
  const saved = edit(s, next, '第二封', false);
  assert.throws(() => edit(s, next, '晚到的响应'), /新版/);
  const other = s.create({});
  const fresh = reopen();
  assert.equal(fresh.get(other.id).projectId, null);
  const catalog = fresh.list();
  assert.equal(catalog.works.length, 2);
  assert.equal(catalog.ideas[0].text, '盼望');
  assert.deepEqual(catalog.projects, [project]);
  assert.equal(fresh.get(work.id).body, '第二封');
  const complete = edit(fresh, saved, saved.body);
  assert.deepEqual(
    complete.revisions.filter((r) => r.body).map((r) => r.body),
    ['第一封', '第二封'],
  );
});

test('064 建议经选择才应用，直接改写可撤销，保护原文、跨结构和旧建议不可误改', async (t) => {
  const { service: s, calls } = fixture(t);
  const first = edit(s, s.create({ title: '书信' }), '回信到了');
  const ask = (w, action, selection = anchor) => s.ask(request(w, { action, selection }), notice);
  let w = await ask(first, 'suggest');
  assert.equal(w.body, first.body);
  const key = w.turns.at(-1).id;
  w = await change(s, w, 'protect', '信到');
  await assert.rejects(change(s, w, 'apply', key), /保护/);
  await assert.rejects(ask(w, 'rewrite'), /保护/);
  await assert.rejects(ask(w, 'rewrite', { ...anchor, text: '信箱' }), /选文/);
  assert.equal(calls.length, 1);
  w = await change(s, w, 'unprotect', '信到');
  w = await change(s, w, 'apply', key);
  assert.equal(w.body, '又读了一遍到了');
  w = await change(s, w, 'undo');
  assert.equal(w.body, first.body);
  const restored = w.version;
  w = await ask(w, 'suggest', { ...anchor, exact: false });
  await assert.rejects(change(s, w, 'apply', w.turns.at(-1).id), /连续/);
  w = await ask(w, 'suggest');
  const stale = w.turns.at(-1);
  w = await ask(w, 'rewrite');
  assert.equal(w.turns.at(-1).applied, true);
  await assert.rejects(change(s, w, 'apply', stale.id), /新版/);
  w = await change(s, w, 'restore', String(restored));
  assert.equal(w.body, first.body);
  const branch = await change(s, w, 'branch', String(w.version));
  assert.notEqual(branch.id, w.id);
  assert.equal(branch.body, first.body);
  assert.deepEqual(branch.turns, []);
  assert.deepEqual(branch.materials, []);
  await assert.rejects(change(s, branch, 'apply', stale.id), /建议/);
  w = await ask(w, 'suggest');
  w = await change(s, w, 'reject', w.turns.at(-1).id);
  assert.equal(w.body, first.body);
  assert.equal(w.turns.at(-1).rejected, true);
});

test('063 先持久化进度，停止、失败、截断不覆盖稿件，手动重试另建轮次', async (t) => {
  let round = 0;
  const { service: s, calls } = fixture(t, {
    async generate(input) {
      await input.onText('半封信');
      if (++round === 1) s.cancel(w.id);
      if (round === 2) throw Error('MODEL_SECRET');
      if (round === 3) return { text: '半封信', truncated: true };
      return result('完整回信');
    },
  });
  let w = s.create({ idea: '给作者写信' });
  const input = request(w, { action: 'draft' });
  const states = [];
  const watch = (update) => {
    const persisted = s.get(w.id).turns.at(-1);
    assert.equal(persisted.reply, update.reply);
    states.push(persisted.state);
  };
  for (const state of ['cancelled', 'failed', 'truncated', 'complete']) {
    const old = w.turns.at(-1);
    const next = old ? { ...input, retryOf: old.id } : input;
    if (old) await assert.rejects(s.ask({ ...next, question: '不同问题' }, watch), /失效/);
    w = await s.ask(next, watch);
    const last = w.turns.at(-1);
    assert.equal(last.state, state);
    assert.notEqual(old?.id, last.id);
    assert.equal(last.retryOf, old?.id);
    assert.equal(w.body, state === 'complete' ? '完整回信' : '');
    assert.equal(last.reply, state === 'complete' ? '完整回信' : '半封信');
    assert.doesNotMatch(JSON.stringify(w), /MODEL_SECRET/);
  }
  assert.equal(calls.length, 4);
  assert.equal(states.length, 12);
  await assert.rejects(s.ask(request(w, { action: 'draft' }), notice), /尚无正文/);
});

test('063 重启只恢复中断状态和部分回复，进行中禁止并发付费及编辑', async (t) => {
  const started = Promise.withResolvers(),
    finish = Promise.withResolvers();
  const {
    service: s,
    calls,
    reopen,
  } = fixture(t, {
    async generate(input) {
      await input.onText('已收文字');
      started.resolve();
      await finish.promise;
      return result();
    },
  });
  const work = s.create({ title: '同一篇' });
  const run = s.ask(request(work), notice);
  await started.promise;
  await assert.rejects(s.ask(request(work), notice), /正在处理/);
  assert.throws(() => edit(s, work, '写入'), /正在处理/);
  const next = reopen();
  finish.resolve();
  await assert.rejects(run, /关闭/);
  const saved = next.get(work.id).turns.at(-1);
  assert.equal(saved.state, 'interrupted');
  assert.equal(saved.reply, '已收文字');
  assert.equal(calls.length, 1);
});

test('065 作品内批准只用于当前材料，撤销或来源变更使旧建议失效，另存不带授权', async (t) => {
  let current = true;
  const { service: s, calls } = fixture(t, {
    current: async (items) => items.map(() => current),
    async generate(input) {
      if (input.action === 'discuss') {
        await input.search('shelf', '回执');
        return result('转述一张回执');
      }
      return result();
    },
  });
  s.sources(['shelf']);
  let work = edit(s, s.create({}), '回信没有寄出。');
  const suggest = (w) => s.ask(request(w, { action: 'suggest', selection: anchor }), notice);
  work = await s.ask(request(work), notice);
  const original = work.materials[0];
  work = await change(s, work, 'approve', original.id);
  work = await suggest(work);
  const suggestion = work.turns.at(-1);
  assert.deepEqual(suggestion.dependencies, [original.id]);
  const fork = await change(s, work, 'branch', String(work.version));
  assert.deepEqual(fork.materials, []);
  assert.deepEqual(fork.turns, []);
  await assert.rejects(change(s, fork, 'approve', original.id), /材料/);
  work = await change(s, work, 'revoke', original.id);
  await assert.rejects(change(s, work, 'apply', suggestion.id), /撤权/);
  work = await suggest(work);
  assert.deepEqual(calls.at(-1).materials, []);
  assert.deepEqual(calls.at(-1).history, []);
  work = await change(s, work, 'approve', work.materials[0].id);
  work = await suggest(work);
  const count = calls.length;
  current = false;
  await assert.rejects(change(s, work, 'apply', work.turns.at(-1).id), /已经变化/);
  work = await suggest(work);
  assert.equal(work.turns.at(-1).state, 'failed');
  assert.equal(work.materials.length, 0);
  assert.equal(calls.length, count);
  assert.equal(work.body, '回信没有寄出。');
});

test('065 查阅期间撤权中止生成，不回填摘录与派生答复', async (t) => {
  let count = 0;
  const { service: s, calls } = fixture(t, {
    async generate(input) {
      if (count++ === 0) {
        await input.search('shelf', '回执');
        return result('已读回执');
      }
      if (count === 2) {
        await input.onText('部分转述');
        s.sources([]);
        input.signal.throwIfAborted();
      }
      return result('本篇');
    },
  });
  s.sources(['shelf']);
  let work = s.create({});
  work = await s.ask(request(work), notice);
  work = await s.ask(request(work), notice);
  assert.equal(work.turns.at(-1).state, 'cancelled');
  assert.equal(work.turns.at(-1).reply, '部分转述');
  assert.deepEqual(work.materials, []);
  s.sources(['shelf']);
  await s.ask(request(work), notice);
  assert.deepEqual(calls.at(-1).history, []);
});

test('065 作者主动带入观点只预填，长文选区和仅看选文遵循不同边界', async (t) => {
  const { service: s, calls } = fixture(t);
  const seed = s.startFromViewpoint('a'.repeat(64));
  assert.deepEqual(seed, { title: '想写的事', text: '已提炼的想法' });
  assert.throws(() => s.startFromViewpoint('b'.repeat(64)));
  assert.equal(s.list().works.length, 0);
  assert.equal(calls.length, 0);
  s.sources(['work', 'shelf', 'works']);
  const work = edit(s, s.create({ title: seed.title }), '回信' + '字'.repeat(70000) + '另一段秘密');
  await assert.rejects(s.ask(request(work), notice), /正文过长/);
  await s.ask(request(work, { selection: anchor }), notice);
  assert.equal(calls[0].body.length, 2002);
  await s.ask(request(work, { selection: anchor, question: '只看这段，换个动词？' }), notice);
  assert.equal(calls[1].body, '');
  assert.equal(calls[1].title, '');
  assert.equal(calls[1].selection, '回信');
  assert.deepEqual(calls[1].history, []);
  assert.deepEqual(calls[1].sources, []);
  await assert.rejects(s.ask(request(work, { question: '只看选段' }), notice), /划选/);
});

test('066 定稿可重开，发出前必须核对，旧预览失效，已发布的本机取材副本不随修订变化', async (t) => {
  const { service: s, commits, reopen, copies } = fixture(t);
  let w = edit(s, s.create({ title: '信箱', idea: '未发表的灵感' }), '发信');
  w = await change(s, w, 'finalize');
  assert.equal(commits.length, 0);
  assert.throws(() => edit(s, w, '未确认覆盖'), /修订/);
  const cancel = s.preview(w.id, w.version);
  s.cancelPreview(cancel.token);
  await assert.rejects(s.publish(cancel.token), /核对/);
  const old = s.preview(w.id, w.version);
  w = await change(s, w, 'revise');
  await assert.rejects(s.publish(old.token), /变化/);
  assert.equal(commits.length, 0);
  w = await change(s, w, 'finalize');
  const preview = s.preview(w.id, w.version);
  w = await s.publish(preview.token);
  assert.equal(w.phase, 'published');
  assert.deepEqual(commits, [{ content: '# 信箱\n\n发信\n', mode: 'create' }]);
  const next = reopen();
  w = await change(next, w, 'revise');
  w = next.edit({ ...identity(w), title: '另一个标题', body: '回信', checkpoint: true });
  assert.ok(w.revisions.some((r) => r.phase === 'final' && r.body === '发信'));
  w = await change(next, w, 'finalize');
  const second = next.preview(w.id, w.version);
  assert.equal(copies()[0].body, '发信');
  assert.equal(second.path, preview.path);
  assert.equal(second.edition, 2);
  assert.notEqual(second.historyPath, preview.historyPath);
  assert.equal(commits.length, 1);
  const published = await next.publish(second.token);
  assert.equal(copies()[0].body, '回信');
  assert.equal(published.revisions.at(-1).phase, 'published');
  assert.equal(published.phase, 'published');
  assert.equal(commits.length, 2);
});

test('065 查阅和入稿分别限制材料总量，超限不发起正文请求', async (t) => {
  const { service: s, calls } = fixture(t, {
    async retrieve(_, query) {
      return Array.from({ length: 4 }, (_, i) => ({
        ...source,
        origin: query + String(i),
        text: '信'.repeat(5000),
      }));
    },
    async generate(input) {
      for (const query of ['甲', '乙']) await input.search('shelf', query + input.question);
      return result('查阅结果');
    },
  });
  s.sources(['shelf']);
  let w = s.create({ title: '信纸' });
  w = await s.ask(request(w), notice);
  assert.equal(w.materials.length, 4);
  w = await s.ask(request(w, { question: '另一页呢' }), notice);
  assert.equal(w.materials.length, 8);
  for (const item of w.materials) w = await change(s, w, 'approve', item.id);
  w = await s.ask(request(w, { action: 'draft', question: '写吧' }), notice);
  assert.equal(w.turns.at(-1).state, 'failed');
  assert.match(w.turns.at(-1).error, /材料过多/);
  assert.equal(calls.length, 2);
  assert.equal(w.body, '');
});

test('063 超时保留已送达的内容，迟到的最终回复不能进入正文', async (t) => {
  const clock = new AbortController();
  t.mock.method(AbortSignal, 'timeout', (limit) => {
    assert.equal(limit, 240000);
    return clock.signal;
  });
  const { service: s, calls } = fixture(t, {
    async generate(input) {
      await input.onText('旧信');
      clock.abort(new DOMException('时间已到', 'TimeoutError'));
      return result('迟到的回复');
    },
  });
  const w = await s.ask(request(s.create({}), { action: 'draft' }), notice);
  assert.equal(calls.length, 1);
  assert.equal(w.turns.at(-1).state, 'failed');
  assert.match(w.turns.at(-1).error, /超时/);
  assert.equal(w.turns.at(-1).reply, '旧信');
  assert.equal(w.body, '');
});
