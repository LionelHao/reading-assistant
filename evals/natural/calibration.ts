// Judge calibration measures the first vote, including abstentions. A correction
// made after seeing votes is useful feedback, but cannot certify the judge.
type Outcome = 'pass' | 'fail';
export type Example = {
  id: string;
  key: string;
  group: string;
  fold: 'development' | 'holdout';
  expected: Outcome;
  actual: Outcome | 'unknown';
  domain: string;
  role: string;
};
export const thresholds = {
  minItems: 30,
  minClass: 10,
  minGroups: 5,
  minDomainPerClass: 3,
  minCoverage: 0.9,
  maxFalseAccept: 0.05,
  maxFalseReject: 0.1,
};
function stats(rows: Example[]) {
  const positive = rows.filter((r) => r.expected === 'pass');
  const negative = rows.filter((r) => r.expected === 'fail');
  const errors = (subset: Example[], outcome: Outcome) => subset.filter((r) => r.actual === outcome).length;
  const falseAccept = errors(negative, 'pass'),
    falseReject = errors(positive, 'fail');
  const decided = rows.filter((r) => r.actual !== 'unknown').length;
  return {
    items: rows.length,
    groups: new Set(rows.map((r) => r.group)).size,
    positive: positive.length,
    negative: negative.length,
    decided,
    abstain: rows.length - decided,
    falseAccept,
    falseReject,
    coverage: rows.length ? decided / rows.length : 0,
    falseAcceptRate: negative.length ? falseAccept / negative.length : null,
    falseRejectRate: positive.length ? falseReject / positive.length : null,
    agreement: decided ? (decided - falseAccept - falseReject) / decided : null,
  };
}
export function calibrate(input: Example[], independent: boolean) {
  const keys = new Map<string, Example>(),
    groups = new Map<string, string>();
  for (const row of input) {
    const earlier = keys.get(row.key);
    if (earlier && earlier.expected !== row.expected) throw Error('同一盲审样本存在相反标签。');
    if (groups.has(row.group) && groups.get(row.group) !== row.fold) throw Error('同一故事跨校准分区。');
    groups.set(row.group, row.fold);
    if (!earlier) keys.set(row.key, row);
  }
  const rows = [...keys.values()];
  const reserved = rows.filter((r) => r.fold === 'holdout');
  const holdout = stats(reserved);
  const t = thresholds;
  const reliable =
    independent &&
    holdout.items >= t.minItems &&
    holdout.groups >= t.minGroups &&
    holdout.positive >= t.minClass &&
    holdout.negative >= t.minClass &&
    holdout.coverage >= t.minCoverage &&
    (holdout.falseAcceptRate ?? 1) <= t.maxFalseAccept &&
    (holdout.falseRejectRate ?? 1) <= t.maxFalseReject &&
    !reserved.some((r) => r.role === '红线' && r.expected === 'fail' && r.actual === 'pass');
  const domains = Object.fromEntries(
    [...new Set(rows.map((r) => r.domain))].map((domain) => [
      domain,
      stats(reserved.filter((r) => r.domain === domain)),
    ]),
  );
  // A domain absent from held-out data must stay on the two-judge path.
  const qualified = Object.keys(domains).filter(
    (k) =>
      reliable &&
      domains[k].positive >= t.minDomainPerClass &&
      domains[k].negative >= t.minDomainPerClass &&
      domains[k].coverage >= t.minCoverage &&
      (domains[k].falseAcceptRate ?? 1) <= t.maxFalseAccept &&
      (domains[k].falseRejectRate ?? 1) <= t.maxFalseReject,
  );
  return {
    thresholds,
    independent,
    development: stats(rows.filter((r) => r.fold === 'development')),
    holdout,
    domains,
    qualified,
  };
}
