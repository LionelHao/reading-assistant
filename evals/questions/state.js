export function questionFields(q) {
  const labels = {
    all: '整道题',
    setup: '题目条件',
    materials: '阅读材料',
    history: '讨论记录',
    steps: '读者原问',
    intent: '考查意图',
    required: '必要动作',
    forbidden: '禁止行为',
    answer: '答复要点',
    review: '复核问题',
    good: '正例',
    bad: '反例',
    reason: '误判原因',
  };
  const f = [{ path: 'all', label: labels.all, raw: '', tab: 0 }];
  for (const k of Object.keys(labels).slice(1)) {
    const arr = Array.isArray(q[k]);
    const list = arr ? q[k] : [q[k]];
    list.forEach((raw, i) => {
      const path = k + (arr ? '[' + i + ']' : '');
      let label = labels[k] + (list.length > 1 ? ' ' + (i + 1) : '');
      if (k === 'steps' && list.length > 1) label = '第 ' + (i + 1) + ' 步';
      f.push({ path, k, raw, label, tab: ['setup', 'materials', 'history', 'steps'].includes(k) ? 0 : 1 });
    });
  }
  return f;
}

// This function is also embedded verbatim in the offline page. Keep all helpers local.
export function createReviewIO(data, fields) {
  const { suite, hash, volume, cases } = data;
  const progress = 'question-review-progress/v1';
  const cards = new Map(cases.map((q) => [q.id, q]));
  const paths = new Map();
  const anchorKeys = ['id', 'kind', 'path', 'quote', 'start', 'body'];
  const noteKeys = [...anchorKeys, 'key', 'chosen'];
  const draftKeys = [...anchorKeys, 'editing'];

  function shape(value, keys) {
    if (
      !value ||
      typeof value !== 'object' ||
      Array.isArray(value) ||
      Object.keys(value).length !== keys.length ||
      !keys.every((key) => Object.hasOwn(value, key))
    )
      throw Error('审阅数据中有缺失或多余的字段。');
  }

  function checkAnchor(entry, card) {
    if (
      !['change', 'remove'].includes(entry.kind) ||
      typeof entry.body !== 'string' ||
      entry.body.length > 600
    )
      throw Error('批注类型不正确或内容超过 600 字符。');
    if (entry.kind === 'remove' && entry.path !== 'all') throw Error('删除建议只适用于整题。');
    if (!paths.has(card.id)) paths.set(card.id, new Map(fields(card).map((f) => [f.path, f.raw])));
    const { path, quote, start } = entry;
    const raw = paths.get(card.id).get(path);
    // Both DOM Range offsets and String.slice count UTF-16 code units.
    if (
      typeof raw !== 'string' ||
      typeof quote !== 'string' ||
      !Number.isSafeInteger(start) ||
      start < 0 ||
      (quote === '' ? start !== 0 : path === 'all' || raw.slice(start, start + quote.length) !== quote)
    )
      throw Error('批注位置或选文与原文不符。');
  }

  function validate(snapshot) {
    shape(snapshot, ['id', 'tab', 'keep', 'notes', 'drafts']);
    const { id, tab, keep, notes, drafts } = snapshot;
    const touched = new Map();
    function visit(key) {
      const card = cards.get(key);
      if (!card) throw Error('题号不属于本卷。');
      touched.set(key, card.proof);
      return card;
    }
    const current = visit(id);
    if (
      ![0, 1, 2].includes(tab) ||
      (tab === 2 && !cases.some((q) => q.id !== id && q.family === current.family))
    )
      throw Error('无法恢复当前题目的阅读位置。');
    if (
      !Array.isArray(keep) ||
      !Array.isArray(notes) ||
      !Array.isArray(drafts) ||
      keep.length > cases.length ||
      drafts.length > cases.length ||
      notes.length > 2000
    )
      throw Error('审阅进度格式不符或超过每卷 2,000 条批注的上限。');
    const retained = new Set(keep);
    if (retained.size !== keep.length) throw Error('保留题号重复。');
    for (const key of keep) visit(key);
    const saved = new Map();
    const removed = new Set();
    for (const note of notes) {
      shape(note, noteKeys);
      checkAnchor(note, visit(note.id));
      if (!Number.isSafeInteger(note.key) || note.key <= 0 || saved.has(note.key))
        throw Error('批注编号无效或重复。');
      if (typeof note.chosen !== 'boolean' || !note.body.trim() || retained.has(note.id))
        throw Error('请核对批注内容、勾选状态和保留标记。');
      if (note.kind === 'remove') {
        if (removed.has(note.id)) throw Error('同一题不能重复建议删除。');
        removed.add(note.id);
      }
      saved.set(note.key, note.id);
    }
    const started = new Set();
    for (const draft of drafts) {
      shape(draft, draftKeys);
      checkAnchor(draft, visit(draft.id));
      if (started.has(draft.id) || (draft.editing !== 0 && saved.get(draft.editing) !== draft.id))
        throw Error('草稿重复或引用了无效的批注。');
      started.add(draft.id);
    }
    return Object.fromEntries(touched);
  }

  function pack(snapshot) {
    return { format: progress, suite, hash, volume, proofs: validate(snapshot), snapshot };
  }

  function unpack(file) {
    shape(file, ['format', 'suite', 'hash', 'volume', 'proofs', 'snapshot']);
    if (file.format !== progress || file.suite !== suite || file.volume !== volume || file.hash !== hash)
      throw Error('请使用同一题库版本、同一分卷的审阅进度备份。');
    const expected = validate(file.snapshot);
    const ids = Object.keys(expected);
    shape(file.proofs, ids);
    if (ids.some((id) => file.proofs[id] !== expected[id])) throw Error('题目指纹不一致，无法导入。');
    return file.snapshot;
  }

  function handoff(snapshot) {
    validate(snapshot);
    const notes = snapshot.notes
      .filter((n) => n.chosen)
      .map(({ id, kind, path, quote, start, body }) => {
        const { proof, family } = cards.get(id);
        return { id, proof, family, kind, path, quote, start, body };
      });
    if (!notes.length) throw Error('请先勾选要交接的批注。');
    return { format: 'question-review-notes/v1', suite, hash, volume, notes };
  }

  return { pack, unpack, handoff };
}
