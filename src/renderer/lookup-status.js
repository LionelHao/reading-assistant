function sourceLabel(name, count, version) {
  if (version !== 2) return count > 0 ? `${name}候选 ${count} 条（旧记录）` : `${name}查询状态未记录`;
  if (typeof count === 'number' && count > 0) return `${name}命中 ${count} 条`;
  return count === 0 ? `${name}已查询，未命中` : `${name}未查询`;
}

export function lookupLabels(turn) {
  return (turn.lookups || []).map((lookup, index, lookups) => {
    const labels = [
      sourceLabel(lookup.shelfScope === 'current' ? '当前文档' : '书架', lookup.shelfMatches, turn.lookupVersion),
      lookup.projectUnavailable ? '知识库查询未完成' : sourceLabel('知识库', lookup.projectMatches, turn.lookupVersion),
    ];
    if (typeof lookup.subjectMatches === 'number') labels.push(`同时涉及主体与待核查事实 ${lookup.subjectMatches} 条`);
    const prefix = lookups.length > 1 ? `检索 ${index + 1}（${lookup.query}） ` : '';
    return prefix + labels.join(' · ');
  });
}
