import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { roster } from '../src/main/ai/prompts/companions.ts';
import { prompt } from '../src/main/ai/prompts/index.ts';
import { createCompanionRegistry } from '../src/main/infrastructure/companion-registry.ts';

const draft = {
  name: '书简',
  description: '关注书信背后的选择',
  soul: '## 关切\n收信人是谁？',
  invite: false,
};
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'reading-soul-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, 'companions');
  const load = () => createCompanionRegistry(dir, roster, prompt);
  const soul = (id) => join(dir, id.startsWith('u_') ? 'custom' : 'overrides', id, 'SOUL.md');
  return { home, dir, load, soul, registry: load() };
}
function revision({ id, version }) {
  return { id, version };
}

test('049 AC-1、AC-2 第七人、覆盖和恢复跨重启保留顺序、署名历史和独立版本', async (t) => {
  const { registry, load, dir, soul } = fixture(t);
  const base = registry.get('mingbian');
  assert.equal('你是明辨。' + base.soul, prompt('companions.mingbian'));
  const before = registry.snapshot();
  const notifications = [];
  const off = registry.onChanged(() => notifications.push(registry.list().profiles.length));
  const first = await registry.create(draft);
  assert.match(first.id, /^u_[a-f0-9]{32}$/);
  assert.deepEqual(first, { ...draft, id: first.id, version: 1, kind: 'custom' });
  assert.deepEqual(registry.get(first.id), first);
  const revised = await registry.update({
    ...draft,
    ...revision(base),
    name: '慎思',
    soul: base.soul + '\n保留反例。',
  });
  assert.equal(revised.kind, 'override');
  assert.equal(revised.version, base.version + 1);
  assert.equal(revised.id, base.id);
  assert.equal(registry.snapshot().find((p) => p.id === base.id).soul, revised.soul);
  assert.ok(readFileSync(soul(first.id), 'utf8').endsWith(draft.soul));
  assert.ok(readFileSync(soul(base.id), 'utf8').endsWith(revised.soul));
  assert.ok(!readFileSync(join(dir, 'profiles.json'), 'utf8').includes('收信人是谁'));
  assert.ok(registry.list().profiles.every((profile) => !('soul' in profile) && !('promptId' in profile)));
  assert.deepEqual(notifications, [7, 7]);
  off();
  const after = load();
  assert.deepEqual(after.list(), registry.list());
  assert.deepEqual(after.get(revised.id), revised);
  assert.deepEqual(after.get(first.id), first);
  assert.ok(after.partnerNames().includes(base.name));
  assert.equal(before.length, 6);
  assert.equal(before.find((p) => p.id === base.id).name, base.name);
  assert.ok(Object.isFrozen(before) && before.every(Object.isFrozen));
  const restored = await after.restoreDefault(revision(revised));
  assert.deepEqual(restored, { ...base, version: revised.version + 1 });
  const reopened = load();
  assert.ok(reopened.partnerNames().includes('慎思'));
  assert.deepEqual(reopened.get(base.id), restored);
  assert.ok(!readFileSync(soul(base.id), 'utf8').includes(revised.soul));
  assert.equal(reopened.snapshot().find((p) => p.id === base.id).soul, undefined);
  assert.deepEqual(
    reopened.list().profiles.map((p) => p.id),
    [...roster.map((p) => p.id), first.id],
  );
});

test('049 AC-2 不允许窗口指定路径、ID、权限或伪造身份，重名与空白无效', async (t) => {
  const { registry, load } = fixture(t);
  for (const changes of [
    { id: 'boyuan' },
    { name: '博远' },
    { name: '标题 @' },
    { description: ' ' },
    { description: '一行\n第二行' },
    { description: '长'.repeat(121) },
    { invite: 'true' },
    { soul: '   \t\n' },
    { soul: 'a\u0000b' },
    { soul: '字'.repeat(6001) },
    { path: '../../file' },
    { sources: { daily: true } },
    { kind: 'override' },
    { promptId: 'companions.speak' },
  ])
    await assert.rejects(registry.create({ ...draft, ...changes }));
  assert.throws(() => registry.get('../profiles.json'));
  const first = await registry.create(draft);
  await assert.rejects(registry.create(draft), /姓名/);
  await assert.rejects(registry.update({ ...draft, id: 'explore', version: 1 }), /不可用/);
  await assert.rejects(registry.restoreDefault(revision(first)), /内置/);
  await assert.rejects(registry.update({ ...draft, ...revision(first), name: '明辨' }), /姓名/);
  const name = '新名';
  const edit = await registry.update({ ...draft, ...revision(first), name, invite: true });
  assert.equal(edit.invite, true);
  assert.ok(load().partnerNames().includes(draft.name));
  assert.equal(load().get(first.id).name, name);
});

test('049 AC-2 同一版本并发保存只提交一次，其他实例的旧修改也不能覆盖磁盘新版', async (t) => {
  const { registry, load } = fixture(t);
  const first = await registry.create(draft);
  const other = load();
  let calls = 0;
  const unsubscribe = registry.onChanged(() => ++calls);
  const change = { ...revision(first), ...draft, soul: '第一份修改' };
  const outcomes = await Promise.allSettled([
    registry.update(change),
    registry.update({ ...change, soul: '第二份修改' }),
  ]);
  assert.deepEqual(
    outcomes.map((item) => item.status),
    ['fulfilled', 'rejected'],
  );
  assert.equal(calls, 1);
  await assert.rejects(other.update({ ...change, soul: '陈旧窗口' }), /无法保存/);
  assert.equal(load().get(first.id).soul, change.soul);
  assert.deepEqual(other.get(first.id), first);
  unsubscribe();
  await registry.create({ ...draft, name: '第三位' });
  assert.equal(calls, 1);
});

test('049 AC-2 单份正文损坏和档案错绑均隔离，索引可从完整档案重建', async (t) => {
  const { registry, load, dir, soul } = fixture(t);
  const one = await registry.create(draft);
  const two = await registry.create({ ...draft, name: '晴窗' });
  const three = await registry.create({ ...draft, name: '远行' });
  writeFileSync(soul(one.id), readFileSync(soul(one.id), 'utf8').replace('收信人', '写信人'));
  writeFileSync(soul(two.id), readFileSync(soul(three.id), 'utf8'));
  writeFileSync(join(dir, 'profiles.json'), '{broken');
  const restored = load();
  assert.equal(restored.list().warnings.length, 2);
  assert.throws(() => restored.get(one.id));
  assert.throws(() => restored.get(two.id));
  assert.deepEqual(restored.get(three.id), three);
  assert.equal(restored.list().profiles.length, roster.length + 1);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'profiles.json'), 'utf8')), restored.list().profiles);
});

test('049 AC-2 本机目录被重定向时拒绝读写，旧文件及运行中快照不变', async (t) => {
  const { registry, load, home, dir, soul } = fixture(t);
  const profile = await registry.create(draft);
  const original = readFileSync(soul(profile.id));
  const target = join(home, 'outside');
  renameSync(join(dir, 'custom'), target);
  symlinkSync(target, join(dir, 'custom'), 'dir');
  await assert.rejects(registry.update({ ...draft, ...revision(profile), soul: '覆盖旧文件' }), /无法保存/);
  assert.deepEqual(readFileSync(join(target, profile.id, 'SOUL.md')), original);
  assert.deepEqual(registry.get(profile.id), profile);
  assert.ok(load().list().warnings.length);
  assert.throws(() => load().get(profile.id));
});
