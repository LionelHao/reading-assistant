import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadPromptCatalog, promptRoot } from '../src/main/ai/prompts/catalog.ts';
import { prompt, promptMetadata, promptAsset } from '../src/main/ai/prompts/index.ts';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'reader-prompts-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(promptRoot, root, { recursive: true });
  const manifestPath = join(root, 'manifest.json');
  const data = JSON.parse(readFileSync(manifestPath, 'utf8'));
  return { root, data, save: () => writeFileSync(manifestPath, JSON.stringify(data)) };
}

test('模板渲染保留角色、父模板和 JSON 字面量，变量值不会再次插值', () => {
  const { manifest } = loadPromptCatalog();
  for (const entry of manifest.prompts) {
    const variables = Object.fromEntries(entry.variables.map((name) => [name, 'sample']));
    assert.ok(prompt(entry.id, variables).length);
    if (entry.id === 'chapter.study') {
      assert.equal(promptMetadata(entry.id).version, manifest.chapterPromptRevision);
      assert.match(promptMetadata(entry.id).sha256, /^[0-9a-f]{64}$/);
      continue;
    }
    assert.deepEqual(promptMetadata(entry.id), {
      id: entry.id,
      version: entry.version,
      sha256: entry.sha256,
    });
    if (entry.extends) assert.ok(prompt(entry.id, variables).startsWith(prompt(entry.extends) + '\n'));
  }
  const answer = promptAsset('portable.answer');
  assert.equal(answer.text, prompt(answer.id));
  const passage = prompt('portable.passage', {
    label: '第 3 页',
    quote: '{{question}} $& 🌲',
    question: '问题 {{quote}}',
  });
  assert.equal(passage, '原文摘录 [1]（第 3 页）\n{{question}} $& 🌲\n\n读者问题\n问题 {{quote}}');
  const excerpt = prompt('chapter.study', {
    mode: prompt('chapter.extract'),
    limit: prompt('chapter.batch'),
  });
  const example = JSON.parse(excerpt.match(/\{.*\}/u)[0]);
  assert.deepEqual(example.summary[0].refs, [1]);
  assert.deepEqual(example.points[0].refs, [1]);
});

test('未登记 ID、缺少或额外变量与非字符串值均被拒绝', () => {
  assert.throws(() => prompt('unknown.prompt'), /未注册/);
  assert.throws(() => prompt('chapter.study', { limit: '1' }), /变量不匹配/);
  assert.throws(() => prompt('portable.answer', { extra: '1' }), /变量不匹配/);
  assert.throws(() => prompt('portable.preceding', { text: 42 }), /字符串变量/);
});

test('缺失文件、重复 ID、越界路径、循环继承和清单变量漂移在加载时失败', (t) => {
  const { root, data, save } = fixture(t);
  const first = data.prompts[0];
  data.prompts.push(first);
  save();
  assert.throws(() => loadPromptCatalog(root), /重复/);
  data.prompts.pop();
  const file = first.file;
  first.file = '../.env';
  save();
  assert.throws(() => loadPromptCatalog(root), /路径无效/);
  first.file = file;
  first.extends = first.id;
  save();
  assert.throws(() => loadPromptCatalog(root), /循环继承/);
  delete first.extends;
  first.variables = ['undeclared'];
  save();
  assert.throws(() => loadPromptCatalog(root), /变量不匹配/);
  first.variables = [];
  save();
  rmSync(join(root, file));
  assert.throws(() => loadPromptCatalog(root), { code: 'ENOENT' });
});

test('正文漂移会被拒绝，显式更新会联动子模板并单独管理章节缓存版本', (t) => {
  const { root, data } = fixture(t);
  const byId = (id) => data.prompts.find((entry) => entry.id === id);
  const write = (id, text) => writeFileSync(join(root, byId(id).file), text);
  write('discussion.locate', '新的定位规则。');
  assert.throws(() => loadPromptCatalog(root), /已变化/);
  const changed = loadPromptCatalog(root, true);
  assert.equal(
    changed.promptMetadata('discussion.weak_locate').version,
    byId('discussion.weak_locate').version + 1,
  );
  assert.equal(changed.manifest.chapterPromptRevision, data.chapterPromptRevision);
  assert.deepEqual(changed.promptMetadata('chapter.study'), promptMetadata('chapter.study'));
  assert.equal(changed.promptMetadata('archive.suggest').version, byId('archive.suggest').version);
  write('chapter.retry', '修正输出。');
  write('chapter.batch', '批内限制。');
  const updated = loadPromptCatalog(root, true);
  assert.equal(updated.manifest.chapterPromptRevision, data.chapterPromptRevision + 1);
  assert.equal(updated.promptMetadata('chapter.study').version, data.chapterPromptRevision + 1);
  assert.notEqual(updated.promptMetadata('chapter.study').sha256, promptMetadata('chapter.study').sha256);
});

test('教学 1 · 试用模板只替换一次，样例内容不影响模板版本', () => {
  const before = promptMetadata('model.demo');
  assert.equal(
    prompt('model.demo', { text: '读书让人保持好奇。' }),
    '请调用 count_text 工具统计「读书让人保持好奇。」的字符数，再用一句话告诉我结果。',
  );
  assert.equal(
    prompt('model.demo', { text: '{{text}} $& 📚' }),
    '请调用 count_text 工具统计「{{text}} $& 📚」的字符数，再用一句话告诉我结果。',
  );
  assert.throws(() => prompt('model.demo'), /变量不匹配/);
  assert.deepEqual(promptMetadata('model.demo'), before);
});

function companionFixture(t) {
  const { root, data, save } = fixture(t);
  const profiles = join(root, 'companions/profiles.json');
  const roster = JSON.parse(readFileSync(profiles, 'utf8'));
  const entry = (id) => data.prompts.find((item) => item.id === 'companions.' + id);
  return { root, data, save, profiles, roster, entry, soul: entry('mingbian'), rule: entry('explore') };
}

test('048 AC-1 名册逐人绑定 SOUL.md，临时增加一位只需登记档案和提示', (t) => {
  const { root, data, save, profiles, roster, entry, soul } = companionFixture(t);
  for (const { id } of roster) assert.equal(entry(id).file, `companions/${id}/SOUL.md`);
  const extra = { id: 'extra', name: '合成', description: '仅供离线验证' };
  writeFileSync(profiles, JSON.stringify([...roster, extra]));
  const file = 'companions/extra/SOUL.md';
  mkdirSync(join(root, 'companions/extra'));
  writeFileSync(join(root, file), '合成人格。\n');
  data.prompts.push({
    ...soul,
    id: 'companions.extra',
    file,
    version: 1,
    sha256: '0'.repeat(64),
    purpose: extra.description,
    evaluations: ['tests/prompts.test.js'],
  });
  save();
  const { manifest } = loadPromptCatalog(root, true);
  writeFileSync(join(root, 'manifest.json'), JSON.stringify(manifest));
  const catalog = loadPromptCatalog(root);
  assert.deepEqual(catalog.roster.at(-1), { ...extra, promptId: 'companions.extra', version: 1 });
  assert.deepEqual(
    catalog.roster.map(({ id }) => id),
    [...roster, extra].map(({ id }) => id),
  );
  assert.equal(catalog.prompt('companions.extra'), '合成人格。');
  assert.equal(catalog.promptMetadata('companions.extra').version, 1);
});

test('048 AC-2 无名册、名册漏人、缺清单条目或共用规则冒充人格均拒绝加载', (t) => {
  const { root, profiles, roster, rule, save } = companionFixture(t);
  const reject = (entries, expected) => {
    writeFileSync(profiles, JSON.stringify(entries));
    assert.throws(() => loadPromptCatalog(root), expected);
  };
  rmSync(profiles);
  assert.throws(() => loadPromptCatalog(root), { code: 'ENOENT' });
  reject(
    roster.filter(({ id }) => id !== 'mingbian'),
    /未登记.*mingbian/,
  );
  reject([...roster, { id: 'extra', name: '合成', description: '缺少清单条目' }], /未注册.*extra/);
  const collision = [...roster, { id: 'explore', name: '合成', description: '冒用讨论规则' }];
  reject(collision, /已用于讨论规则/);
  mkdirSync(join(root, 'companions/explore'));
  rule.file = 'companions/explore/SOUL.md';
  renameSync(join(root, 'companions/explore.md'), join(root, rule.file));
  save();
  reject(collision, /路径无效/);
});

test('048 AC-2 显式更新也不能接受错绑、旧路径、非片段、双向继承或变量', (t) => {
  const { root, data, save, soul, rule, entry } = companionFixture(t);
  const reject = (target, changes) => {
    const index = data.prompts.indexOf(target);
    data.prompts[index] = { ...target, ...changes };
    save();
    data.prompts[index] = target;
    assert.throws(
      () => loadPromptCatalog(root, true),
      /路径无效|伙伴人格/,
      target.id + JSON.stringify(changes),
    );
  };
  reject(soul, { file: entry('boyuan').file });
  reject(soul, { role: 'system' });
  reject(soul, { extends: rule.id });
  reject(rule, { extends: soul.id });
  const path = join(root, soul.file);
  renameSync(path, join(root, 'companions/mingbian.md'));
  reject(soul, { file: 'companions/mingbian.md' });
  renameSync(join(root, 'companions/mingbian.md'), path);
  writeFileSync(path, '合成人格 {{reader}}');
  reject(soul, { variables: ['reader'] });
});

test('048 AC-2 人格不可缺失或留空，显式更新只改变一人的版本和哈希', (t) => {
  const { root, data, soul } = companionFixture(t);
  const path = join(root, soul.file);
  rmSync(path);
  assert.throws(() => loadPromptCatalog(root), { code: 'ENOENT' });
  writeFileSync(path, '  \n');
  assert.throws(() => loadPromptCatalog(root, true), /正文为空/);
  writeFileSync(path, '合成人格修订。');
  assert.throws(() => loadPromptCatalog(root), /已变化/);
  const updated = loadPromptCatalog(root, true);
  const { version, sha256 } = updated.promptMetadata(soul.id);
  assert.equal(version, soul.version + 1);
  assert.equal(updated.roster.find(({ promptId }) => promptId === soul.id).version, version);
  assert.notEqual(sha256, soul.sha256);
  Object.assign(soul, { version, sha256 });
  assert.deepEqual(updated.manifest, data);
});
