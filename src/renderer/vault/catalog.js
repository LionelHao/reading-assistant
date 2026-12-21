import {
  types,
  paths,
  symbols,
  colors,
  order,
  quickPath,
  indexPath,
  journal,
  icon,
  btn,
  tool,
  bar,
  dot,
  esc,
  ref,
  plain,
  line,
  color,
} from './ui.js';

export function catalog(data, view, expanded) {
  const notes = data.rows;
  const quick = notes.findIndex((n) => n.path === quickPath);
  const index = notes.findIndex((n) => n.path === indexPath);
  const diaries = journal(notes);
  const snippets =
    notes[quick]?.body
      .split(line)
      .filter((t) => /^- \d{4}-\d\d-\d\d/u.test(t))
      .reverse() || [];
  const total = (k) => notes.filter((n) => n.type === k).length;
  const name = (i) => esc(notes[i].title);
  const path = (i) => notes[i].path;
  const subgroups = (k) => {
    const groups = new Map();
    for (const n of notes) if (n.type === k) groups.set(n.sub, (groups.get(n.sub) || 0) + 1);
    return [...groups].sort((a, b) => b[1] - a[1]);
  };

  const side = () =>
    '<aside class="side">' +
    btn('search', '快速查找 <kbd class="push">⌘ O</kbd>', 'search', 'wide search') +
    btn('home', '知识库概览', 'library', 'wide ' + (view.page === 'overview' ? 'on' : '')) +
    btn(
      quick < 0 ? 'quick' : 'open:' + quick,
      '随手记 <small class="push">' + snippets.length + ' 条</small>',
      'quick',
      'wide ' + (view.page === 'note' && view.id === quick ? 'on' : ''),
    ) +
    btn('calendar', '日记本', 'calendar', 'wide') +
    btn('new', '新建笔记', 'plus', 'wide') +
    '<div class="group">按原目录浏览</div>' +
    order
      .map((k) =>
        btn(
          'list:' + k,
          types[k] + '<small class="push">' + total(k) + '</small>',
          symbols[k],
          'wide ' + (view.page === 'list' && view.filter === k ? 'on' : ''),
        ),
      )
      .join('') +
    '<div class="recent"><div class="group">便捷入口</div>' +
    (index < 0 ? '' : btn('open:' + index, '总索引', 'graph', 'wide')) +
    btn('list:-1', '全部笔记 <small class="push">' + notes.length + '</small>', 'library', 'wide') +
    '</div></aside>';

  function caption(k) {
    const groups = subgroups(k);
    if (!groups.length) return '暂无笔记';
    const count = (sub) => groups.find(([s]) => sub === s)?.[1] || 0;
    switch (k) {
      case 1:
        if (diaries.length)
          return diaries
            .slice(0, 3)
            .map((n) => esc(n.date))
            .join(dot);
        break;
      case 2:
        return groups
          .map(([s, c]) =>
            s === '随手记' && quick >= 0 ? '随手记 ' + snippets.length + ' 条' : esc(s) + ' ' + c + ' 篇',
          )
          .join(dot);
      case 3: {
        const chats = new Set(
          notes
            .filter((n) => n.type === 3 && n.sub === '逐轮讨论')
            .map((n) => n.path.slice(0, n.path.lastIndexOf('/'))),
        );
        return (
          count('书籍与文章') + ' 份资料' + dot + chats.size + ' 场讨论' + dot + count('逐轮讨论') + ' 轮'
        );
      }
      case 4:
        return (
          groups.length +
          ' 个项目' +
          dot +
          groups
            .slice(0, 3)
            .map(([s]) => esc(s))
            .join('、') +
          (groups.length > 3 ? ' 等' : '')
        );
    }
    return groups.map(([s, c]) => esc(s) + ' ' + c).join(dot);
  }

  function overview() {
    return (
      '<div class="work">' +
      bar('个人知识库　/　概览', index < 0 ? '' : btn('open:' + index, '打开总索引', 'book', 'outline')) +
      '<main class="tbl"><h1>我的知识库</h1><p class="muted">按原始路径归类 · ' +
      notes.length +
      ' 篇 Markdown · ' +
      notes.reduce((a, n) => a + n.links.length, 0) +
      ' 条明确链接</p>' +
      (notes.length ? '' : '<p class="empty">没有找到笔记。可以写今天的日记，也可以从一条随手记开始。</p>') +
      '<div class="entries">' +
      order
        .map((k) =>
          btn(
            'list:' + k,
            '<b class="row"><span style="color:var(--' +
              colors[k] +
              ')">' +
              icon(symbols[k]) +
              '</span>' +
              types[k] +
              '<small class="loc">' +
              paths[k] +
              '</small><strong class="push">' +
              total(k) +
              '</strong></b><span>' +
              caption(k) +
              '</span>',
            '',
            'ref',
          ),
        )
        .join('') +
      '</div>' +
      '<p class="muted">同一篇笔记只计一次。' +
      (data.otherCount ? esc(data.otherCount) + ' 个非 Markdown 文件不计入笔记数。' : '') +
      '</p></main></div>' +
      '<aside class="rail"><h3>随手记</h3><p class="muted quick-count">' +
      (quick < 0 ? '写下第一条随手记' : '同一篇笔记 · ' + snippets.length + ' 条记录') +
      '</p>' +
      snippets
        .slice(0, 3)
        .map((s) =>
          btn(
            'open:' + quick,
            '<b>' + esc(s.slice(2, 18)) + '</b><span>' + esc(plain(s.slice(18)).slice(0, 59)) + '</span>',
            '',
            'ref',
          ),
        )
        .join('') +
      '<div class="row quick-add">' +
      btn('quick', '追加一条', 'plus', 'outline') +
      '</div><h3>最近的日记</h3>' +
      diaries
        .slice(0, 2)
        .map((n) => ref(notes, n.i))
        .join('') +
      '<div class="row daily-add">' +
      btn(
        'today',
        diaries.some((d) => d.date === data.today) ? '续写今日日记' : '写今天的日记',
        'calendar',
        'outline',
      ) +
      '</div></aside>'
    );
  }
  function row(i) {
    const n = notes[i];
    return btn(
      'open:' + i,
      '<b><i class="dot" style="--node:' +
        color(n) +
        '"></i>' +
        name(i) +
        '</b><span>' +
        esc(n.sub) +
        (n.date ? dot + esc(n.date) : '') +
        dot +
        n.incoming.length +
        ' 条反链</span>',
      '',
      'ref',
      'title="' + esc(n.path) + '"',
    );
  }
  function bookRows(ids) {
    const docs = ids.filter((i) => notes[i].sub === '书籍与文章');
    const groups = new Map(docs.map((i) => [path(i).slice(0, path(i).lastIndexOf('/')), new Map()]));
    const rest = [];
    for (const j of ids) {
      if (notes[j].sub === '书籍与文章') continue;
      if (notes[j].sub !== '逐轮讨论') {
        rest.push(j);
        continue;
      }
      const parts = path(j).split('/'),
        book = groups.get(parts.slice(0, -3).join('/')),
        session = parts.at(-2);
      if (!book) {
        rest.push(j);
        continue;
      }
      if (!book.has(session)) book.set(session, []);
      book.get(session).push(j);
    }
    const fold = (key, t, contents) =>
      '<details data-fold="' +
      key +
      '" ' +
      (expanded.has(key) ? 'open' : '') +
      '><summary>' +
      t +
      '</summary>' +
      contents +
      '</details>';
    const items = docs
      .map((i) => {
        const chats = [...groups.get(path(i).slice(0, path(i).lastIndexOf('/'))).values()];
        const last =
          chats
            .flat()
            .map((j) => notes[j].date)
            .sort()
            .at(-1) || '';
        return { i, chats, last };
      })
      .sort((a, b) => b.last.localeCompare(a.last));
    return (
      items
        .map(({ i, chats }) => {
          const title = btn(
            'open:' + i,
            '<b><i class="dot" style="--node:' +
              color(notes[i]) +
              '"></i>' +
              name(i) +
              '</b><span>打开资料页' +
              (chats.length ? '' : dot + '暂无讨论') +
              '</span>',
            '',
            'ref',
          );
          const body = chats
            .map((rounds) => {
              const number = (j) =>
                Number(
                  notes[j].title.match(/第 (\d+) 轮$/)?.[1] ||
                    path(j).split('/').at(-1).match(/\d+/u)?.[0] ||
                    1,
                );
              rounds.sort((a, b) => number(a) - number(b));
              const first = notes[rounds[0]];
              const header =
                esc(first.title.split(' · ').at(-2) || '讨论') +
                dot +
                (first.date ? esc(first.date) + dot : '') +
                rounds.length +
                ' 轮';
              return fold(
                's' + rounds[0],
                header,
                rounds
                  .map((j) => {
                    const q = plain(notes[j].body.split('### 提问').at(-1).trim().split(line)[0]);
                    return btn(
                      'open:' + j,
                      '<b>第 ' +
                        number(j) +
                        ' 轮</b><span>' +
                        esc(q.slice(0, 80)) +
                        (q.length > 80 ? '…' : '') +
                        '</span>',
                      '',
                      'ref',
                    );
                  })
                  .join(''),
              );
            })
            .join('');
          return (
            '<section class="book-row">' +
            title +
            (body ? fold('b' + i, chats.length + ' 场讨论' + dot + chats.flat().length + ' 轮', body) : '') +
            '</section>'
          );
        })
        .join('') + rest.map(row).join('')
    );
  }
  function subnav(k) {
    return subgroups(k)
      .map(([s, c], i) =>
        btn(
          'sub:' + k + ':' + i,
          esc(s) + ' <small>' + c + '</small>',
          '',
          view.sub === s ? 'on' : 'outline',
        ),
      )
      .join('');
  }
  function list() {
    const { filter: k, sub: s } = view;
    const ids = notes
      .map((n, i) => i)
      .filter((i) => (k < 0 || notes[i].type === k) && (!s || notes[i].sub === s))
      .sort((a, b) => notes[b].date.localeCompare(notes[a].date));
    return (
      '<div class="work">' +
      bar('个人知识库　/　' + (types[k] || '全部笔记'), tool('search', 'search', '快速查找')) +
      '<div class="tbl"><h1>' +
      (types[k] || '全部笔记') +
      '</h1>' +
      '<div class="row chips">' +
      (k < 0
        ? order.map((j) => btn('list:' + j, types[j], '', 'outline')).join('')
        : btn('list:' + k, '全部', '', '' + (!s ? 'on' : 'outline')) + subnav(k)) +
      '</div><p class="muted">' +
      ids.length +
      ' 篇 · ' +
      (k < 0 ? '全部目录' : esc(s || paths[k])) +
      '</p>' +
      (k === 3 && !s ? bookRows(ids) : ids.map(row).join('')) +
      '</div></div>'
    );
  }
  function calendar() {
    const mon = view.month,
      today = data.today;
    const [y, m] = mon.split('-').map(Number);
    const start = (new Date(y, m - 1, 1).getDay() + 6) % 7,
      days = new Date(y, m, 0).getDate();
    let cells =
      [...'一二三四五六日'].map((x) => '<small>' + x + '</small>').join('') + '<span></span>'.repeat(start);
    for (let i = 1; i <= days; i++) {
      const day = mon + '-' + String(i).padStart(2, '0');
      cells += btn(
        'day:' + day,
        String(i),
        '',
        (notes[view.id]?.date === day ? 'on ' : '') + (diaries.some((n) => n.date === day) ? 'has' : ''),
        day > today || (data.locked && !diaries.some((n) => n.date === day)) ? 'disabled' : '',
      );
    }
    return (
      '<aside class="side">' +
      btn('search', '快速查找 <kbd class="push">⌘ O</kbd>', 'search', 'wide search') +
      '<div class="row"><b>' +
      y +
      ' 年 ' +
      m +
      ' 月</b><span class="push"></span>' +
      tool('prev', 'back', '上个月') +
      tool('next', 'forward', '下个月', mon >= today.slice(0, 7)) +
      '</div><div class="dates">' +
      cells +
      '</div>' +
      btn('today', '今日日记', 'calendar', 'outline') +
      '<div class="group">已有日记 · ' +
      diaries.length +
      ' 篇</div>' +
      diaries.map((n) => ref(notes, n.i)).join('') +
      '</aside>'
    );
  }
  return { side, overview, list, calendar, subgroups };
}
