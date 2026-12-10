import { tokens } from './store.ts';
import type { RagChunk } from './split.ts';

// 先去掉常见问法再切相邻字对，避免把“怎样更新”里的“样更”当作主题。
export function contentTerms(question: string) {
  const content = question.replace(/请问|怎样|怎么|如何|是多少|多少|能否|什么|是否|的|了|后|吗|呢/gu, ' ');
  return [...new Set(tokens(content))];
}

export function gradeEvidence(question: string, hits: RagChunk[]) {
  const terms = contentTerms(question);
  const identifiers = terms.filter((term) => term.includes('_'));
  const coverage = hits.slice(0, 5).map(({ pageContent }) => {
    const words = new Set(tokens(pageContent));
    if (!terms.length || identifiers.some((key) => !words.has(key))) return 0;
    return terms.filter((term) => words.has(term)).length / terms.length;
  });
  const first = coverage[0] ?? 0;
  // 教学规则看首条，分数相同时用前五总覆盖打破平局。没有用来源和答案标签选轮次。
  return {
    coverage,
    first,
    total: coverage.reduce((sum, score) => sum + score, 0),
    sufficient: first >= 2 / 3,
  };
}
