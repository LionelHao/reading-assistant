import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createPublicWebSearch } from '../src/main/infrastructure/public-web-search.ts';

async function excerpts(query, title, text) {
  const search = createPublicWebSearch({
    getApiKey: () => 'fixture',
    searchFetch: async () =>
      Response.json({
        results: [
          {
            title: query,
            url: 'https://example.org/notice',
            rerank_score: 1,
            authority: 1,
            date: null,
            snippet: query + ' 的搜索摘要不能充当原文。',
          },
        ],
      }),
    readPage: async (finalUrl) => ({ finalUrl, title, text }),
  });
  return (await search(query, new AbortController().signal)).sources;
}

test('033 AC-3 短公告与题名补足主题的统计段落保留原文、位置和全页哈希', async () => {
  for (const [query, title, fact] of [
    ['白屿装帧课 调场', '白屿装帧课调场', '本期白屿装帧课由南楼三室改至北楼五室。'],
    ['云梯小绘 再版 插图数', '云梯小绘再版说明', '再版共收插图十五幅，已含初版的十二幅。'],
    ['松原讲书 全程听众', '松原讲书复盘', '86 人到场，其中 59 人从开场一直听到散场。'],
    ['星港影展 全程观众', '星港影展简报', '共有 32 人看完本场电影。'],
  ]) {
    const body = '首页 > 活动 > ' + query + ' > 登录查看详情\n' + fact + '\n返回目录';
    const sources = await excerpts(query, title, body);
    assert.equal(sources.length, 1, query);
    const [source] = sources;
    assert.equal(source.text, fact);
    assert.equal(body.slice(source.sourceStart, source.sourceEnd), fact);
    assert.equal(source.contentHash, createHash('sha256').update(body).digest('hex'));
  }
});

test('033 AC-3 不能靠标题、搜索摘要、无关数字或导航补出证据', async () => {
  const query = '松原讲书 全程听众';
  for (const text of [
    '',
    '松原讲书 > 全程听众',
    '松原讲书共有多少位全程听众？',
    '点击查看松原讲书全程听众。',
    '松原讲书暂无统计。',
    '部分工作人员昨天参加了其他城市的交流活动，分享了经验。',
    '86 人到场，其中 59 人在门口领取了宣传手册。',
    '86 人到场，其中 59 人只听了开头就离开了。',
    '86 人购买了门票，我听完了另一场音乐会。',
    '首页 > 松原讲书 全程听众 > 相关资料 > 更多',
  ]) {
    assert.deepEqual(await excerpts(query, '松原讲书复盘', text), [], text);
  }
  assert.deepEqual(await excerpts(query, '别处的活动', '86 人到场，其中 59 人从开场一直听到散场。'), []);
  assert.deepEqual(await excerpts('云梯小绘 再版 插图数', '别的书', '再版共收插图十五幅。'), []);
  assert.deepEqual(await excerpts('云梯小绘 再版 插图数', '云梯小绘', '再版共印三千册。'), []);
  assert.deepEqual(await excerpts('声子晶体 定义', '声子晶体', '声子晶体定义为。'), []);
  assert.deepEqual(await excerpts('声子晶体 定义', '声子晶体', '本页整理声子晶体相关的三篇论文。'), []);
  assert.deepEqual(
    await excerpts('声子晶体 定义', '声子晶体', '声子晶体相关研究已有多年历史，这里只收录往期论文。'),
    [],
  );
});
