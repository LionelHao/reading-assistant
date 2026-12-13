import assert from 'node:assert/strict';
import test from 'node:test';
import { rankCollection } from '../src/main/ai/rag/collection-ranking.ts';
import { retrievalBounds } from '../src/main/ai/graphs/intent-policy.ts';

test('合并书架和知识库的排名，书摘保留原定位，独立评论保留固定提交', () => {
  const shelf = [
    { kind: 'library', document: 'A', page: 5, text: '第一本的不同段落。' },
    { kind: 'library', document: 'B', start: 100, text: '书中关于决策的原句。' },
    { kind: 'library', document: 'A', page: 6, text: '另一条相关书摘。' },
  ];
  const quote = '# 读书摘录\n\n> 书中关于决策的原句。';
  const notes = [
    { kind: 'project', path: '30-Knowledge/思考.md', text: quote + '\n\n结合实践，我有不同意见。' },
    { kind: 'project', path: '00-Inbox/摘抄.md', text: '---\ntype: clipping\n---\n' + quote },
    { kind: 'project', path: '30-Knowledge/记录.md', text: '后来有了新的发现。', url: 'commit-and-line' },
  ];
  assert.deepEqual(rankCollection(shelf, notes), [shelf[1], shelf[0], notes[0], shelf[2], notes[2]]);
  assert.deepEqual(rankCollection([], notes), notes);
});

test('本地检索范围独立于本轮已有的联网许可', () => {
  for (const [question, allowWeb] of [
    ['资料库里有没有接近这段话的面试题', false],
    ['请上网查热泵，并去知识库里找热泵面试题', true],
    ['请上网查热泵，但只依据知识库回答', false],
  ]) {
    const bounds = retrievalBounds({ item: { id: 'book' }, turn: { question }, publicWeb: {} });
    assert.equal(bounds.allowWeb, allowWeb, question);
    assert.equal(bounds.omitHistory, true);
  }
});

test('显式的选区、当前、书架和知识库限制先于“查我的资料”', () => {
  for (const [question, scope] of [
    ['查我的资料，最近的排障经验有哪些？', 'all'],
    ['在我的资料里找一找有哪些相关笔记', 'all'],
    ['只查书架，查我的资料时有这些笔记吗？', 'shelf'],
    ['查我的资料，只看知识库里记录的事', 'projects'],
    ['只看选区，回忆我上次查我的资料时问过什么', 'selection'],
    ['只看当前文档，别再查我的资料', 'current'],
    ['资料库里有没有接近这段话的面试题，只查书架', 'shelf'],
    ['只看选区，资料库里有没有接近这段话的面试题', 'selection'],
    ['只看这段话，去知识库里找的题先放一边', 'selection'],
    ['只用这份资料里的原文，知识库里有没有类似说法', 'current'],
    ['去知识库里找书架上提到的面试题', 'projects'],
    ['去书架和知识库里找相似面试题', 'all'],
    ['不要去知识库里找，看看资料库里有没有相关面试题', 'shelf'],
    ['看下资料库里有没有相关面试题，但别查书架', 'projects'],
    ['别去知识库里找，解释这段话', 'current'],
    ['别去资料库里找，解释这段话', 'current'],
  ]) {
    const bounds = retrievalBounds({ item: { id: 'book' }, turn: { question } });
    assert.equal(bounds.scope, scope, question);
    assert.equal(bounds.locked, true, question);
    assert.equal(bounds.allowWeb, false, question);
  }
});
