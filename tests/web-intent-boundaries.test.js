import assert from 'node:assert/strict';
import test from 'node:test';
import {
  normalizeLocalConstraints,
  webSearchIntent,
  webSearchPermission,
} from '../src/main/domain/web-intent.ts';

test('带具体主题的礼貌请求、并列指令与分别查找允许联网', () => {
  for (const [question, query, onlyWeb = false] of [
    ['能不能联网查一下大气河的定义？', '大气河的定义'],
    ['请问你能不能帮我去网上搜索一下储能技术？', '储能技术'],
    ['热泵，能不能上网查一下？', '热泵'],
    ['请你先查知识库，同时也去网上找大气河的定义。', '大气河的定义'],
    ['先查我的资料，另外也请上网核实热泵的效率。', '热泵的效率'],
    ['不要只查书架，再联网查陶瓷的历史。', '陶瓷的历史'],
    ['只上网分别查询大气河的定义和热泵的工作原理。', '大气河的定义和热泵的工作原理', true],
    ['仅在网上逐一核实水星和金星的公转周期。', '水星和金星的公转周期', true],
    ['请上网查时间序列的定义。', '时间序列的定义'],
    ['请联网搜索如何保护隐私。', '如何保护隐私'],
  ]) {
    assert.deepEqual(webSearchPermission(question), { requested: true, onlyWeb }, question);
    assert.deepEqual(
      webSearchIntent(question),
      { kind: 'search', query, ...(onlyWeb && { onlyWeb }) },
      question,
    );
  }
});

test('能力、条件和隐私提问不授权，额外禁令优先于礼貌请求和并列请求', () => {
  for (const question of [
    '能联网搜索时如何保护隐私？',
    '联网搜索的时候，哪些数据会被上传？',
    '你能不能联网搜索时不泄露我的资料？',
    '上网查资料过程中是否记录浏览历史？',
    '能不能联网搜索？',
    '你好，能不能上网查一下？',
    '请问你能不能帮我去网上查资料呢？',
    '能不能联网搜索啊？',
    '联网搜索需要哪些条件？',
    '可以上网查吗？',
    '如果书架上没找到，同时也去网上找核聚变资料。',
    '请解释“能不能联网查一下大气河的定义？”这句请求。',
    '只能查知识库，同时也去网上搜公开答案。',
    '能不能只查书架，再上网查一下热泵的原理？',
    '不能联网搜索热泵。',
    '不要只联网查热泵。',
    '能不能联网查风能？不过不能联网。',
    '不要上网，能不能联网查一下热泵？',
    '请勿上网分别查大气河和热泵。',
  ]) {
    assert.deepEqual(webSearchPermission(question), { requested: false, onlyWeb: false }, question);
    assert.deepEqual(webSearchIntent(question), { kind: 'none' }, question);
  }
});

test('否定仅限某本地来源时保留查找动作，不改写单独的否定和真实限定', () => {
  for (const [input, expected] of [
    ['不要只查书架，也查知识库', '查书架，也查知识库'],
    ['别仅看本书，去资料库里找', '看本书，去资料库里找'],
    ['不只在知识库找，也在书架找', '在知识库找，也在书架找'],
    ['不要只查资料库，也不要联网', '查资料库，也不要联网'],
  ]) {
    assert.equal(normalizeLocalConstraints(input), expected);
  }
  for (const text of ['不要查书架', '只查知识库', '能不能只查书架', '不要只联网查', '不需要查询网络']) {
    assert.equal(normalizeLocalConstraints(text), text);
  }
});
