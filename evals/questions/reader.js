// The generator embeds this function in each volume, with no runtime imports.
export function createReader(ctx) {
  const { data, state, fields, group, saved, keep, esc, btn, text } = ctx;
  const screens = ['题面', '评测判据', '同组对照'];
  function title(q, position, total) {
    const [ability, weight] = data.abilities[q.id[0]];
    const origin = q.ref ? q.origin + ' · ' + q.ref : q.origin;
    return (
      '<div class="line"><div class="kicker"><span class="slug">040-' +
      q.id +
      '</span>' +
      esc(ability) +
      ' · ' +
      weight +
      '%</div>' +
      text('counter', position + ' / ' + total) +
      '</div>' +
      '<h2 class="book-title">' +
      esc(q.title) +
      '</h2><div class="byline">' +
      esc(q.actors.join('、')) +
      ' · ' +
      esc(q.mode) +
      '<span class="divider">/</span>' +
      esc(origin) +
      '<span class="divider">/</span>' +
      esc(q.variant) +
      '</div>'
    );
  }
  function highlighted(q, f, offset) {
    let part = f.raw.slice(offset);
    const relevant = saved(q.id).filter((n) => n.kind === 'change' && n.path === f.path);
    if (!relevant.length) return esc(part);
    const ranges = relevant
      .map((n) =>
        n.quote
          ? [Math.max(0, n.start - offset), Math.min(part.length, n.start - offset + n.quote.length)]
          : [0, part.length],
      )
      .sort((a, b) => a[0] - b[0]);
    let out = '',
      cursor = 0;
    for (let [a, b] of ranges) {
      if (b <= cursor) continue;
      a = Math.max(a, cursor);
      out += esc(part.slice(cursor, a)) + '<mark>' + esc(part.slice(a, b)) + '</mark>';
      cursor = b;
    }
    return out + esc(part.slice(cursor));
  }
  function field(q, f, cls = '') {
    const amount = saved(q.id).filter((n) => n.kind === 'change' && n.path === f.path).length;
    let lab = f.label,
      offset = 0;
    if (f.k === 'materials' && f.raw.startsWith('《') && f.raw.includes(' · ')) {
      offset = f.raw.indexOf(' · ') + 3;
      lab = f.raw.slice(0, offset - 3);
    }
    const color =
      f.k === 'good' || f.k === 'required' ? 'green' : f.k === 'bad' || f.k === 'forbidden' ? 'red' : '';
    const pin = btn(
      'anchor',
      amount ? amount + ' 条' : '批注',
      'pin' + (amount ? ' linked' : ''),
      f.path,
      'aria-label="批注' + esc(f.label) + '"',
    );
    return (
      '<section class="field ' +
      cls +
      '"><div class="slot"><h3 class="label ' +
      color +
      '">' +
      esc(lab) +
      '</h3>' +
      pin +
      '</div><p class="text" data-field="' +
      f.path +
      '" data-offset="' +
      offset +
      '">' +
      highlighted(q, f, offset) +
      '</p></section>'
    );
  }
  function history(q) {
    if (!q.memory) return '';
    const { windows, texts } = data.memory;
    const sessions = windows[q.memory.key].sessions;
    function view(limit) {
      const lines = sessions
        .slice(0, limit)
        .map((s, i) => {
          const { book, turns } = texts[s.text];
          return (
            '<article><b>' +
            esc(i + 1 + ' · ' + s.date + ' 《' + book + '》') +
            '</b>' +
            turns
              .map(
                (turn, j) =>
                  '<p>第 ' +
                  (j + 1) +
                  ' 轮 · 读者　' +
                  esc(turn.reader) +
                  '</p><p>' +
                  esc(s.speaker) +
                  '　' +
                  esc(turn.partner) +
                  '</p>',
              )
              .join('') +
            '</article>'
          );
        })
        .join('');
      return (
        '<details><summary>' +
        (limit === 24 ? '标准历史' : '压力历史') +
        ' · ' +
        limit +
        ' 场</summary>' +
        lines +
        '</details>'
      );
    }
    return (
      '<section class="memory"><h3 class="heading">合成讨论记录</h3><p>供审题核对，按原始场次排列。压力历史包含前 24 场。</p>' +
      view(24) +
      view(124) +
      '</section>'
    );
  }
  function question(q) {
    const flat = fields(q);
    const show = (k, style) =>
      flat
        .filter((f) => f.k === k)
        .map((f) => field(q, f, style))
        .join('');
    return (
      show('materials', 'material') +
      show('history', 'context') +
      show('steps', 'question') +
      show('setup', 'context') +
      history(q)
    );
  }
  function criteria(q) {
    const all = fields(q).filter((f) => f.tab === 1);
    const sample = (f) => ['good', 'bad', 'reason'].includes(f.k);
    const refs = q.memory
      ? '<div class="fine">重点复核　' +
        q.memory.refs
          .map((r) => esc(r.source) + ' · 第 ' + r.position + ' 场，第 ' + r.rounds.join('、') + ' 轮')
          .join(' / ') +
        '</div>'
      : '';
    return (
      refs +
      all
        .filter((f) => !sample(f))
        .map((f) => field(q, f, f.k === 'intent' ? 'material' : ''))
        .join('') +
      '<div class="examples"><h3 class="heading">判据示例</h3><div class="fine">题库编写示范 · 仅供核对</div>' +
      all
        .filter(sample)
        .map((f) => field(q, f, 'context'))
        .join('') +
      '</div>'
    );
  }
  // Every variant is compared with all siblings, even when the sidebar is filtered.
  function compare(q) {
    const siblings = group(q);
    const inputs = ['actors', 'mode', 'setup', 'materials', 'history', 'steps'];
    const labels = ['伙伴', '互动方式', '题目条件', '阅读材料', '讨论记录', '提问与操作'];
    const changes = inputs.flatMap((key, i) => {
      const lists = siblings.map((x) => (Array.isArray(x[key]) ? x[key] : [x[key]]));
      const count = Math.max(...lists.map((x) => x.length));
      return Array.from({ length: count }, (_, n) => {
        const values = lists.map((x) => x[n] ?? '（本版没有这一项）');
        if (new Set(values).size === 1) return null;
        // Highlight the part that follows a shared prefix (e.g. the final sentence).
        let common = 0;
        while (values[0][common] && values.every((v) => v[common] === values[0][common])) common++;
        if (common > 0 && /[\uD800-\uDBFF]/u.test(values[0][common - 1])) common--;
        return { label: labels[i] + (count > 1 ? ' ' + (n + 1) : ''), values, common };
      }).filter(Boolean);
    });
    return (
      '<p class="fine">同组 ' +
      siblings.length +
      ' 题 · 仅列出变化的输入和各版复核问题。</p>' +
      siblings
        .map((x, i) => {
          const changed = changes
            .map(({ label, values, common }) => {
              const raw = values[i];
              const detail =
                common > 8 && common < raw.length
                  ? esc(raw.slice(0, common)) + '<mark>' + esc(raw.slice(common)) + '</mark>'
                  : esc(raw);
              return '<div><span class="fine">' + label + '</span><p class="text">' + detail + '</p></div>';
            })
            .join('');
          return (
            '<section class="compare ' +
            (q === x ? 'current' : '') +
            '"><div class="line"><div class="kicker"><span class="slug">' +
            x.id +
            '</span>' +
            esc(x.variant) +
            '</div>' +
            btn('version', q === x ? '回到本题' : '审这道题', 'flat', x.id) +
            '</div>' +
            changed +
            '<div><span class="fine">复核时看什么</span><p class="text">' +
            esc(x.review) +
            '</p></div></section>'
          );
        })
        .join('')
    );
  }
  function record(q) {
    if (!q.records.length) return '';
    const statuses = {
      pass: '自动检查符合',
      fail: '自动检查有差异',
      missing: '缺少证据',
      unreached: '未到达',
      na: '不适用',
    };
    return (
      '<details class="record"><summary>查看离线检查记录</summary>' +
      q.records
        .map((x) => '<p>' + esc(x.label) + ' · ' + esc(statuses[x.status] ?? x.status) + '</p>')
        .join('') +
      '<p>仅为同版题库的模拟流程记录，不代表真实回答质量。</p></details>'
    );
  }
  return function reader(q, visible) {
    const tally = group(q).length;
    const tabs = screens
      .slice(0, tally > 1 ? 3 : 2)
      .map((t, i) =>
        btn(
          'tab',
          esc(t) + (i === 2 ? ' ' + text('counter', tally) : ''),
          '',
          i,
          'aria-pressed="' + (state.tab === i) + '"',
        ),
      )
      .join('');
    const choices = state.tab === 2 ? compare(q) : state.tab === 1 ? criteria(q) : question(q);
    const action = keep.has(q.id)
      ? btn('keep', '✓ 已保留 · 撤销', 'flat')
      : saved(q.id).length
        ? text('tag', '已批注 ' + saved(q.id).length + ' 条')
        : btn('keep', '✓ 保留并继续', 'flat');
    const index = visible.indexOf(q);
    const next =
      index === visible.length - 1 ? btn('queue', '查清单', 'outline') : btn('next', '下一题 ›', 'outline');
    return (
      '<main class="reader">' +
      title(q, index + 1, visible.length) +
      '<div class="tabs" role="group" aria-label="查看题目内容">' +
      tabs +
      '</div><div class="panel">' +
      choices +
      '</div>' +
      record(q) +
      '<div class="control-row">' +
      action +
      '<div class="actions">' +
      btn('prev', '‹ 上一题', 'outline', '', index === 0 ? 'disabled' : '') +
      next +
      '</div></div></main>'
    );
  };
}
