import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

const read = (path) => readFileSync(new URL('../specs/' + path, import.meta.url), 'utf8');
const index = read('README.md');

// 只检查维护入口。产品选择的内容和措辞由 PRODUCT.md 维护。
assert(read('../PRODUCT.md').trim(), '产品思考不能为空');
const constitution = read('../AGENTS.md');
assert(constitution.includes('唯一真相源'), '宪法缺少产品思考的唯一真相源声明');
for (const [name, document, target] of [
  ['项目宪法', constitution, 'PRODUCT.md'],
  ['项目首页', read('../README.md'), 'PRODUCT.md'],
  ['规格索引', index, '../PRODUCT.md'],
  ['规格模板', read('templates/spec.md'), '../../PRODUCT.md'],
]) {
  assert(document.includes('](' + target + ')'), name + ' 须链接到 ' + target);
}

assert(
  constitution.includes('本场获准问答') && read('templates/spec.md').includes('撤权'),
  '缺少讨论记忆与撤权边界',
);
const seen = new Set();
for (const dir of readdirSync(new URL('../specs/', import.meta.url), { withFileTypes: true })) {
  if (!dir.isDirectory() || dir.name === 'templates') continue;
  const key = dir.name;
  assert.match(key, /^\d{3}-[a-z0-9]+(?:-[a-z0-9]+)*$/);
  assert(!seen.has(key.slice(0, 3)), '重复规格编号 ' + key);
  seen.add(key.slice(0, 3));
  assert(index.includes('(' + key + '/spec.md)'), '规格未登记 ' + key);
  const [spec, plan, tasks, results] = ['spec', 'plan', 'tasks', 'acceptance'].map((file) =>
    read(key + '/' + file + '.md'),
  );
  assert(plan.includes('## 设计') && plan.includes('## 兼容与回滚'), '计划缺少设计或兼容说明 ' + key);
  if (key.slice(0, 3) >= '008' && /LangSmith|数据出站|远程追踪/i.test(spec)) {
    assert(/## 数据边界\s+[^#\s]/u.test(plan), '缺少数据边界 ' + key);
  }
  if (/(?:联网检索|公开查询|检索前意图规划)/u.test(spec) && !/## 数据边界\s+[^#\s]/u.test(plan))
    throw new Error('联网检索规格须列明出站与授权边界 ' + key);
  const ids = [...spec.matchAll(/^- (AC-\d+) /gm)].map((match) => match[1]);
  assert(ids.length && new Set(ids).size === ids.length, '验收编号缺失或重复 ' + key);
  for (const text of [tasks, results]) {
    assert.deepEqual(new Set(text.match(/\bAC-\d+\b/g)), new Set(ids), '验收编号不一致 ' + key);
  }
  for (const id of ids) {
    const entries = tasks.split('\n').filter((line) => line.includes('] ' + id + ' '));
    assert(entries.length && entries.every((line) => /^- \[[ x]\]/.test(line)), '缺少任务 ' + key + ' ' + id);
    const evidence = results.split('\n').find((line) => line.startsWith('- ' + id + ' '));
    assert(
      evidence && !(entries.every((line) => line.startsWith('- [x]')) && evidence.includes('待验证')),
      '缺少验收记录 ' + key + ' ' + id,
    );
  }
}
assert(seen.size > 0);
console.log('规格与验收编号一致，共 ' + seen.size + ' 份。');
