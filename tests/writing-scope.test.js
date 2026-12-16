import assert from 'node:assert/strict';
import test from 'node:test';
import { writingScope } from '../src/main/domain/writing-scope.ts';
import { writingSources } from '../src/main/domain/writing.ts';

const all = [...writingSources];
const except = (...names) => all.filter((source) => !names.includes(source));
const scope = (question, previous = [], allowed = all) => writingScope(question, previous, allowed);
const only = (...sources) => ({ sources, selectionOnly: false });

test('065 AC-1 只查单一或多个写作来源，保持原有勾选顺序，冲突取交集', () => {
  const cases = [
    ['仅查书架', 'shelf'],
    ['只看项目笔记', 'work'],
    ['只查日记', 'daily'],
    ['不要读取日记和旧作以外的内容', 'daily', 'works'],
    ['这次只在我的收件箱里找', 'inbox'],
    ['仅从已归档的观点里找题目', 'viewpoints'],
    ['只查我的已发布作品', 'works'],
    ['只翻我以前写过的文章', 'works'],
    ['只参考我已经发表的个人作品', 'works'],
    ['只从知识库里的日记寻找', 'daily'],
    ['只查日记、工作笔记和收件箱', 'work', 'daily', 'inbox'],
    ['只搜旧文和归档观点', 'viewpoints', 'works'],
    ['只参考工作笔记和日记，但不看日记', 'work'],
    ['只查知识库，不看个人作品和日记', 'work', 'inbox', 'viewpoints'],
    ['只从书架和旧作取材，跳过书架', 'works'],
    ['只看工作笔记，限于日记'],
    ['Only use my published works.', 'works'],
  ];
  for (const [question, ...expected] of cases) assert.deepEqual(scope(question), only(...expected), question);
  assert.deepEqual(scope('只查收件箱', [], ['shelf']), only());
  assert.deepEqual(scope('查我的个人作品和日记', [], []), only());
  assert.deepEqual(scope('只查书架和日记', [], ['daily', 'shelf']), only('daily', 'shelf'));
});

test('065 AC-1 明确不查和按来源排除，工作笔记与个人作品相互独立', () => {
  const cases = [
    ['不要翻我的旧作', 'works'],
    ['不参考之前的作品', 'works'],
    ['别参考我自己的旧作', 'works'],
    ['这次不要查看个人作品', 'works'],
    ['别用工作笔记', 'work'],
    ['不要参考笔记', 'work'],
    ['不要查书架和日记', 'shelf', 'daily'],
    ['不用旧作，别翻我的日记、收件箱和阅读观点', 'daily', 'inbox', 'viewpoints', 'works'],
    ['日记和收件箱不要查', 'daily', 'inbox'],
    ["Don't use my diary.", 'daily'],
  ];
  for (const [question, ...denied] of cases)
    assert.deepEqual(scope(question), only(...except(...denied)), question);
  for (const question of [
    '仅参考当前稿件',
    '只读这篇作品',
    '只看我正在写的这篇作品',
    '不要检索任何资料',
    '别查其他材料',
    '请不要查阅我的知识库和书架',
    '只上网查',
    'No search.',
  ]) {
    assert.deepEqual(scope(question), only(), question);
  }
});

test('063 AC-3 只看选文同时屏蔽全部查阅，区别于只看当前稿件', () => {
  for (const question of [
    '只看这段文字，怎么改？',
    '只看选中这段',
    '仅参考我划线的这一句',
    '请只根据选区修改',
    '只用选择的这句话',
    '不要看上下文',
    '不要看选区以外的内容',
    '只讨论这几句话',
    'Only use the selected text.',
  ]) {
    assert.deepEqual(scope(question), { sources: [], selectionOnly: true }, question);
  }
  assert.deepEqual(scope('只看本文'), only());
  assert.deepEqual(scope('这段时间我一直想写那封信'), only(...all));
});

test('065 AC-1 持续限制由作者决定，恢复只能回到本篇实际勾选范围', () => {
  const prior = ['之后请不要查日记，也别参考我的旧作。', '这轮只查书架', '你会怎么写？'];
  assert.deepEqual(scope('继续聊', prior), only(...except('daily', 'works')));
  assert.deepEqual(scope('只查日记和工作笔记', prior), only('work'));
  assert.deepEqual(scope('恢复默认范围，只查日记和旧作', prior, ['work', 'daily']), only('daily'));
  assert.deepEqual(scope('继续', [...prior, '解除之前的查阅限制']), only(...all));
  assert.deepEqual(scope('继续', ['以后只看选区', '这次可以查资料']), { sources: [], selectionOnly: true });
  assert.deepEqual(scope('继续', ['以后只看选区', '解除限制', '从现在开始，只查日记']), only('daily'));
  assert.deepEqual(scope('恢复默认范围', prior, []), only());
  assert.deepEqual(scope('继续', ['整篇都不看日记，这次也别查收件箱。']), only(...except('daily')));
});

test('065 AC-1 书名、对白、引用和描述作品类型不能变成资料指令或解除作者限制', () => {
  for (const question of [
    '写一本小说，暂名《只查日记》。',
    '她想说“不要翻我的旧作”，这句话如何？',
    '我不想写日记，想试试小说。',
    '我只想写一篇作品。',
    '不要只参考我的旧作。',
    '别只查日记，可加一条线索。',
    '只有写作能让我冷静。',
  ])
    assert.deepEqual(scope(question), only(...all), question);
  for (const question of [
    '不要恢复默认范围',
    '他其实想说，恢复默认范围。',
    '“恢复默认范围”',
    '假如我说恢复默认范围呢？',
    '请推敲书名《恢复默认范围》',
    '> 恢复默认范围',
    '`解除限制`',
  ]) {
    assert.deepEqual(scope(question, ['今后不查日记']), only(...except('daily')), question);
  }
});
