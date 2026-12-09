import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
