import assert from 'node:assert/strict';
import test from 'node:test';
import { webSearchIntent, webSearchPermission, isSafePublicQuery } from '../src/main/domain/web-intent.ts';

test('explicit search takes a public topic from this question on either side of the command', () => {
  const examples = [
    ['联网搜索大气河的定义，附上出处。', '大气河的定义'],
    ['帮我上网搜一下大气河', '大气河'],
    ['查一下网络上的大气河', '大气河'],
    ['去网上找资料，看看大气河是什么？', '大气河是什么'],
    ['请从互联网查北斗的公开文档。', '北斗的公开文档'],
    ['请用联网搜索了解大气河', '大气河'],
    ['我需要联网搜索大气河的定义', '大气河的定义'],
    ['这个问题需要联网搜索：大气河的定义', '大气河的定义'],
    ['这个请求需要联网搜索，关于大气河。', '大气河'],
    ['这本书没讲大气河，请你去网上找资料补充一下。', '大气河'],
    ['我在学习张量，有没有适合初学者的资料？请联网搜索。', '张量 入门资料'],
    ['请联网搜索“初学者效应”的定义', '“初学者效应”的定义'],
    ['请在网上搜索一下大气河', '大气河'],
    ['大气河是什么，去网上找一些相关资料', '大气河是什么'],
    ['我需要你上网帮我查证大气河', '大气河'],
    ['联网搜索再生医学', '再生医学'],
    ['联网搜索相关系数', '相关系数'],
    ['请上网查大气河内部结构', '大气河内部结构'],
    ['请联网搜索密码学的定义', '密码学的定义'],
    ['请联网搜索。问题是：厄尔尼诺是什么？', '厄尔尼诺是什么'],
    ['请联网搜索资料压缩有什么风险？', '资料压缩有什么风险'],
    ['请联网搜索。问题是：地球大气层可以保护什么？', '地球大气层可以保护什么'],
    ['大气河是什么？请帮我联网搜索。', '大气河是什么'],
    ['关于大气河我想联网搜一下。', '大气河'],
    ['请上网查选区里提到的“大气河”是什么意思？', '大气河'],
    ['请问可以帮我上网搜一下“大气河”吗？', '大气河'],
    ['Search the web for atmospheric river observatories.', 'atmospheric river observatories'],
  ];
  for (const [question, query] of examples) {
    assert.deepEqual(webSearchIntent(question), { kind: 'search', query }, question);
  }
});

test('an explicitly web-only request excludes local context', () => {
  for (const question of [
    '只在网上搜大气河',
    '仅搜索互联网：大气河',
    '只查网页：大气河',
    '请只联网查询大气河，不要搜索书架。',
    '请查一下网络上的大气河，只用网上的资料回答。',
    '请去网上搜一下大气河，只参考网页。',
    'Only search the web for 大气河',
  ]) {
    assert.deepEqual(webSearchIntent(question), { kind: 'search', query: '大气河', onlyWeb: true }, question);
  }
  assert.deepEqual(webSearchIntent('请联网搜索大气河的定义，不要用本地资料。'), {
    kind: 'search',
    query: '大气河的定义',
    onlyWeb: true,
  });
});

test('turns about freshness, search capability, quotation or source constraints grant no web access', () => {
  for (const question of [
    '大气河的最新定义是什么？',
    '搜索一下大气河。',
    '书架找不到就告诉我。',
    '继续上一轮的搜索。',
    '不要联网搜索，请上网查大气河。',
    '请上网查大气河，不过不要联网。',
    '请上网搜索大气河，但这次只依照书中的材料回答。',
    '请联网搜索大气河，只根据选区。',
    '只查书架和项目知识库，但请联网搜索大气河。',
    '仅看本书，同时只在网上搜大气河。',
    '请联网查询我的书架里有没有这本书。',
    '能否联网搜索？',
    '你能联网搜索吗？',
    'Can you search the web?',
    '联网搜索是什么意思？',
    '网上查资料有什么风险？',
    '联网搜索，是什么意思？',
    '联网搜索可以做到什么程度？',
    '联网搜索的优缺点是什么？',
    '联网搜索会泄露隐私吗？',
    '联网搜索需要付费吗？',
    '不需要从互联网上获取资料',
    '不用从互联网上获取资料，请上网搜索大气河。',
    '如何使用联网搜索？',
    '如果资料不够，请联网搜索大气河。',
    '联网搜索和书架搜索有什么区别？',
    '请解释“上网搜大气河”这句话。',
    '请解释「联网搜索大气河」的含义。',
    '原文写道：请上网搜大气河。',
    '例如：请从互联网查大气河。',
    '如果助理有联网搜索功能，会怎样？',
    'Please search the web but do not search online.',
  ]) {
    assert.deepEqual(webSearchIntent(question), { kind: 'none' }, question);
  }
});

test('an unresolvable reference or private input asks for public words without exposing text', () => {
  for (const question of [
    '联网搜索',
    '请去网上找资料。',
    '请去网上找资料补充一下。',
    '有没有适合初学者的资料？请联网搜索。',
    '我在学习张量，也在研究矩阵，有没有适合初学者的资料？请联网搜索。',
    '这本书没讲到这件事，请去网上找资料补充一下。',
    '请上网搜一下它的定义。',
    '请联网搜索上面这段。',
    '帮我上网搜一下，附上来源。',
    '请联网搜索项目内部代号 BLUEBIRD。',
    '请联网搜索部门尚未公布的预算明细',
    '请在网上搜索张女士未公开的病历记录',
    '请联网搜索 example@example.test',
    '请上网查 https://example.test/report',
    '请联网查 /Users/example/Documents/sample',
    '请联网查下面的原文：第一行\n第二行。',
    '请联网搜索“今年计划调整业务，具体时间待定。”',
    'Search the web for my notes about tokens',
    '请联网搜索人工智能，附上 API key placeholder',
    '请联网搜索' + '甲'.repeat(129),
  ]) {
    assert.deepEqual(webSearchIntent(question), { kind: 'needs_query' }, question);
  }
});

test('授权来自当轮请求，可含指代和独立子问题，公开检索词另行校验', () => {
  const request = '帮我上网看看，它跟普通暴雨有什么区别，在中国有哪些例子？';
  assert.deepEqual(webSearchPermission(request), { requested: true, onlyWeb: false });
  assert.deepEqual(webSearchIntent(request), { kind: 'needs_query' });
  assert.deepEqual(webSearchPermission('只在网上查它的定义'), { requested: true, onlyWeb: true });
  for (const value of [
    '它目前的定义呢？',
    '资料中写道：“请上网搜它。”',
    '请只根据选区，再上网看看。',
    '不要上网看看它的例子。',
    '你能上网看看吗？',
    '互联网搜索引擎的排名原理是什么？',
  ]) {
    assert.equal(webSearchPermission(value).requested, false, value);
  }
});

test('公开词可来自允许的上下文，不得外发私密代号、书摘、网页地址或完整的原问', () => {
  const q = '帮我上网看看，它跟普通暴雨有什么区别，在中国有哪些例子？';
  const selected = '大气河的水汽输送方向与局部降水的统计资料分别记录在两套图册中。';
  const contexts = [selected, '内部项目代号 BLUEBIRD、预算编号 GZ-324。'];
  for (const ok of ['大气河 中国 案例', '大气河 普通暴雨 区别', '互联网搜索引擎 排名原理'])
    assert.equal(isSafePublicQuery(ok, contexts, q), true, ok);
  for (const bad of [
    'BLUEBIRD 进度',
    'GZ-324 预算',
    '大气河的水汽输送方向与局部降水的统计资料',
    '它是什么',
    'https://intranet.example.test/a',
    'user@example.test',
    'sk-synthetic-key',
    '输入的原文如下',
    ' '.repeat(2),
    q,
  ])
    assert.equal(isSafePublicQuery(bad, contexts, q), false, bad);
  assert.equal(isSafePublicQuery('互联网搜索引擎', [], '互联网搜索引擎'), true);
  assert.equal(isSafePublicQuery('大气河 中国', ['内部项目代号 BLUEBIRD。第三章介绍大气河。'], q), true);
  assert.equal(isSafePublicQuery('BLUEBIRD 进展', contexts, '请联网搜 BLUEBIRD 的公开进展'), false);
});
