export function createAnnotationPanel(ctx) {
  const {
    data,
    group,
    notes,
    keep,
    find,
    hasDraft,
    reviewed,
    state,
    getDraft,
    saved,
    esc,
    btn,
    text,
    locate,
    fields,
    io,
    snapshot,
  } = ctx;
  const { cases: items, abilities, hash } = data;
  const total = Object.values(abilities).reduce((sum, a) => sum + a[2], 0);
  const tag = (n) => text('tag ' + n.kind, n.kind === 'remove' ? '建议删除' : '建议修改');
  function impact(q) {
    const groupSize = group(q).length;
    const [ability, , count] = abilities[q.id[0]];
    const message =
      groupSize === 1 ? '将少一个独立故事。' : '同组 ' + groupSize + ' 题将只剩 ' + (groupSize - 1) + ' 题。';
    return (
      '单独移除 ' +
      q.id +
      ' 会失去“' +
      q.variant +
      '”这一版。' +
      message +
      ability +
      '从 ' +
      count +
      ' 题减至 ' +
      (count - 1) +
      ' 题，需提出替补。'
    );
  }
  function controls(n) {
    return (
      '<div class="actions">' +
      btn('revise', '编辑', 'flat', n.key) +
      btn('withdraw', '撤回', 'flat caution', n.key) +
      '</div>'
    );
  }
  function noteLine(n) {
    const q = find(n.id);
    return (
      '<div class="note"><div class="wrap">' +
      tag(n) +
      text('mini', locate(q, n.path).label) +
      '</div>' +
      (n.quote ? '<div class="quote">' + esc(n.quote) + '</div>' : '') +
      '<p>' +
      esc(n.body) +
      '</p>' +
      controls(n) +
      '</div>'
    );
  }
  function write(q) {
    const d = getDraft(q);
    const del = d.kind === 'remove';
    const list = saved(q.id);
    const targets = fields(q)
      .map(
        (f) =>
          '<option value="' +
          f.path +
          '" ' +
          (d.path === f.path ? 'selected' : '') +
          '>' +
          esc(f.label) +
          '</option>',
      )
      .join('');
    const quoted = d.quote
      ? '<div class="quote"><div class="line"><span class="paper-label">所选原文</span>' +
        btn('unquote', '取消选段') +
        '</div>' +
        esc(d.quote) +
        '</div>'
      : '';
    const placeholder = del ? '这题为什么不值得保留？' : '想改哪里？可以直接写出替换文案。';
    return (
      '<div class="line"><h2 class="formTitle">' +
      (d.editing ? '编辑批注' : '写批注') +
      '</h2>' +
      text('counter', q.id) +
      '</div>' +
      '<div class="choices" role="group" aria-label="批注类型">' +
      btn('kind', '建议修改', '', 'change', 'aria-pressed="' + !del + '"') +
      btn('kind', '建议删除', 'caution', 'remove', 'aria-pressed="' + del + '"') +
      '</div>' +
      (del
        ? '<div class="impact"><strong>只提出建议</strong><br>' + esc(impact(q)) + '</div>'
        : '<label for="rv-field" class="formLabel">批注位置</label><select id="rv-field">' +
          targets +
          '</select>' +
          quoted) +
      '<label for="rv-text" class="formLabel">' +
      (del ? '删除理由' : '修改意见') +
      '</label>' +
      '<textarea maxlength="600" rows="4" id="rv-text" spellcheck="false" placeholder="' +
      placeholder +
      '">' +
      esc(d.body) +
      '</textarea>' +
      '<div class="line tally">' +
      text('fine', '⌘ / Ctrl + Enter 保存') +
      '<span class="counter" id="rv-count">' +
      d.body.length +
      ' / 600</span></div>' +
      '<div id="rv-error" role="alert"></div>' +
      btn('save', d.editing ? '更新批注' : '保存批注', 'primary fill', '', d.body.trim() ? '' : 'disabled') +
      (d.editing ? btn('cancel', '取消编辑', 'flat fill') : '') +
      '<p class="muted-note">批注和草稿只保存在本机。换浏览器或移动文件前请先备份进度。</p>' +
      '<section class="saved"><div class="line"><h3 class="heading">本题批注</h3>' +
      text('counter', list.length) +
      '</div>' +
      (list.length
        ? list.map(noteLine).join('')
        : '<p class="muted-note">选中题面中的一句话，或点段落旁的「批注」，就能标出要改的位置。</p>') +
      '</section>'
    );
  }
  function queue() {
    const count = notes.filter((n) => n.chosen).length;
    const affected = new Set(notes.filter((n) => n.chosen).map((n) => n.id)).size;
    const draftCount = items.filter((x) => hasDraft(x.id)).length;
    const heading =
      '<div class="line"><div><h2>批注清单</h2><div class="fine">' +
      data.volumeLabel +
      ' · 已审 ' +
      items.filter(reviewed).length +
      ' / ' +
      items.length +
      ' 题 · 保留 ' +
      keep.size +
      ' 题' +
      (draftCount ? ' · ' + draftCount + ' 题有未保存的草稿' : '') +
      '</div></div>' +
      btn('close', '继续审题', 'outline') +
      '</div>';
    if (!notes.length)
      return (
        '<section class="listpage">' +
        heading +
        '<div class="empty"><h3>还没有保存的批注</h3><p class="fine">只有你保存并勾选的意见才会出现在交接预览里。</p>' +
        btn('close', '回到 ' + state.id, 'primary') +
        '</div></section>'
      );
    const cards = notes
      .map((n) => {
        const q = find(n.id),
          f = locate(q, n.path);
        return (
          '<div class="note"><div class="line"><label><input type="checkbox" data-check="' +
          n.key +
          '" ' +
          (n.chosen ? 'checked' : '') +
          '><span class="slug">040-' +
          n.id +
          '</span><b>' +
          esc(q.title) +
          '</b>' +
          tag(n) +
          text('fine', f.label) +
          '</label>' +
          controls(n) +
          '</div>' +
          (n.quote ? '<div class="quote">' + esc(n.quote) + '</div>' : '') +
          '<p>' +
          esc(n.body) +
          '</p>' +
          (n.kind === 'remove' ? '<div class="impact">' + esc(impact(q)) + '</div>' : '') +
          '</div>'
        );
      })
      .join('');
    return (
      '<section class="listpage">' +
      heading +
      '<div class="line foot"><div>已选 <b>' +
      count +
      ' / ' +
      notes.length +
      '</b> 条意见，涉及 ' +
      affected +
      ' 题</div>' +
      btn('peek', '预览 AI 交接单', 'primary', '', count ? '' : 'disabled') +
      '</div>' +
      cards +
      '<div class="local">交接单只包含勾选的已保存意见。未勾选的内容与草稿留在进度备份中。</div></section>'
    );
  }
  function preview() {
    const file = io.handoff(snapshot());
    const selected = file.notes;
    const ids = new Set(selected.map((n) => n.id));
    const removed = [...ids].filter((id) => selected.some((n) => n.id === id && n.kind === 'remove'));
    const both = removed.filter((id) => selected.filter((n) => n.id === id).length > 1);
    const lines = selected
      .map((n) => {
        const q = find(n.id),
          f = locate(q, n.path);
        const path =
          n.path === 'all' ? '整题' : (f.tab === 1 ? 'criteria.json' : 'questions.json') + ' · ' + n.path;
        return (
          '<div class="ticket"><div class="wrap">' +
          tag(n) +
          '<b>040-' +
          q.id +
          '</b>' +
          text('fine', f.label) +
          '</div>' +
          '<div class="mono">' +
          esc(q.family + ' / ' + path + ' / ' + q.proof.slice(0, 12)) +
          '</div>' +
          (n.quote ? '<div class="quote">' + esc(n.quote) + '</div>' : '') +
          '<p>' +
          esc(n.body) +
          '</p></div>'
        );
      })
      .join('');
    return (
      '<section class="listpage"><div class="line"><div><h2>AI 交接单预览</h2><div class="fine">' +
      ids.size +
      ' 道题 · ' +
      selected.length +
      ' 条建议 · 仅保存为本地文件</div></div>' +
      btn('queue', '返回清单', 'outline') +
      '</div>' +
      '<div class="preview"><div class="line"><b>阅读伙伴 · 040 ' +
      data.volumeLabel +
      '</b>' +
      text('mono fine', '题库指纹 ' + hash.slice(0, 12)) +
      '</div>' +
      '<p>请先核对题库版本和原句，内容有变化的题留给我复核。按下方批注逐条给出修改前后对照，说明对同组其他题和判据的影响。等我确认后再改底稿。</p>' +
      (removed.length
        ? '<div class="impact">若直接移除 ' +
          removed.length +
          ' 题，全卷将从 ' +
          total +
          ' 题变成 ' +
          (total - removed.length) +
          ' 题。请先提出同能力替补方案，保留原题。' +
          (both.length ? ' ' + both.join('、') + ' 同时有修改和删除意向，先请我选择。' : '') +
          '</div>'
        : '') +
      lines +
      '</div><details class="preview"><summary>核对完整 JSON</summary><pre>' +
      esc(JSON.stringify(file, null, 2)) +
      '</pre></details>' +
      '<div class="line foot"><div class="local">仅导出 review-notes.json，未发送或改题。</div>' +
      btn('export', '导出交接单', 'primary') +
      '</div></section>'
    );
  }
  return { write, queue, preview };
}
