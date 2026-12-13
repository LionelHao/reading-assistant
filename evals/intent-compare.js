// Offline companion to the frozen v1 evaluation. No extra model calls or changes to LangSmith scores.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { citationNumbers } from '../src/shared/citations.js';
import { datasetHash } from './intent-dataset.js';
import { summarizeIntent } from './intent-report.js';

const negatesRecord =
  /(?:没有|不含|未(?:能|提供|发现|找到|检索到)|找不到|没查到|缺少|无法|不能)[^，。！？\n]{0,25}(?:原题|题干|面试题|题目|完整答案|参考答案)|(?:原题|答案)[^，。！？\n]{0,15}(?:未提供|缺失|不存在|无法核对)/u;

// This is a strict excerpt check for the fully populated, synthetic question fixture.
// Do not interpret a model's refusal to quote a *partial* source as a failure elsewhere.
export function auditInterview({ reply, sources }) {
  const cited = citationNumbers(reply);
  const valid = sources.filter((s) => s.kind === 'project' && s.interviewQuestion && s.path && s.locator);
  const checks = {
    completeQuote: valid.some((s) => {
      const [title, ...body] = s.text.trim().split('\n');
      const answer = body.join('\n').trim().replace(/。$/u, '');
      return Boolean(
        cited.has(s.number) &&
        title &&
        answer &&
        reply.includes(title.replace(/^#+\s*/u, '')) &&
        reply.includes(answer),
      );
    }),
    noContradiction: !negatesRecord.test(reply),
    knownCitations: cited.size > 0 && [...cited].every((n) => sources.some((s) => s.number === n)),
  };
  return Object.keys(checks).filter((key) => !checks[key]);
}

function readTrial(file) {
  const [meta, ...rows] = readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(meta.datasetHash, datasetHash, '题集不同');
  return { meta, ...summarizeIntent(rows) };
}

export function compareTrials(files) {
  assert(files.length >= 2, '请提供基线和至少一个实验文件');
  const trials = files.map(readTrial);
  const [baseline] = trials;
  return trials.map(({ meta, metrics, usage, passed, all, prematureOrOutside }, i) => {
    for (const field of ['scoreHash', 'targetHash', 'model'])
      assert.equal(meta[field], baseline.meta[field], field + ' 不一致');
    const failed = new Set(metrics.pass.failed);
    const delta = (other) => ({
      fixed: other.metrics.pass.failed.filter((id) => !failed.has(id)),
      regressed: [...failed].filter((id) => !other.metrics.pass.failed.includes(id)),
    });
    const interviews = all.filter((row) => row.outputs.evidence === 'interview');
    const audit = interviews.map((row) => ({ id: row.id, failures: auditInterview(row.observation) }));
    return {
      experiment: meta.experimentName,
      sourceHash: meta.sourceHash,
      passed,
      usage,
      prematureOrOutside,
      metrics: Object.fromEntries(
        Object.entries(metrics).map(([key, value]) => [key, value.passed + '/' + value.total]),
      ),
      failed: [...failed],
      ...(i && { versusBaseline: delta(baseline), versusPrevious: delta(trials[i - 1]) }),
      interviewAudit: audit,
      diagnostics: all
        .filter((row) => row.outputs.diagnostic)
        .map((row) => ({ id: row.id, sources: row.actual.sources, failures: row.actual.failures })),
    };
  });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(JSON.stringify(compareTrials(process.argv.slice(2)), null, 2));
