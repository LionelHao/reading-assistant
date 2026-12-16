import { citationNumbers } from '../../src/shared/citations.js';
import { loadDeck } from '../companions/dataset.js';

const cards = new Map(loadDeck().map((card) => [card.id, card]));
const compact = (s) => s.normalize('NFKC').replace(/\s+/gu, '');
// Historical snapshots encoded the number as a JSON integer. New companion
// requests issue the exact marker to copy. Visible cards always stay numeric.
function numbered(rows = []) {
  return rows.map((row) => {
    const n =
      typeof row.number === 'number' ? row.number : Number(/^\[本轮([1-9]\d*)\]$/u.exec(row.number)?.[1]);
    if (!Number.isSafeInteger(n) || n < 1) throw new Error('评测输入的引用编号无效。');
    return { ...row, number: n };
  });
}
const withoutCitations = (s) => s.replace(/\[\d+\]/gu, '');

// Host strips paragraph labels, splits grouped references and handles proposals
// separately. Compare the public body only. Never return excerpts of raw text.
function body(value) {
  if (typeof value !== 'string') return '';
  return value
    .split('【建议】', 1)[0]
    .normalize('NFKC')
    .replace(/^\s*【(?:事实|推论|假设|追问)】/gmu, '')
    .replace(/[【[](\d+(?:\s*[,、]\s*\d+)*)[】\]]/gu, (_, numbers) =>
      numbers
        .split(/\s*[,、]\s*/u)
        .map((n) => '[' + n + ']')
        .join(''),
    )
    .trim();
}

function measurements(id, words, check, hint) {
  if (/^T1[012]$/u.test(id)) {
    const rates = words.match(/[+−-]?\d+(?:\.\d+)?%/gu) ?? [];
    if (rates.length === 1 && !/不是|并非|不到|不足|超过|不及/u.test(words)) {
      check('发芽率', '75%', /^\+?0*75(?:\.0+)?%$/u.test(rates[0]), rates[0]);
      const equation = /(?<![\d.+−*/÷×-])(\d{1,12})[÷/](\d{1,12})=\d+(?:\.\d+)?%/u.exec(words);
      if (equation) {
        const [, part, total] = equation;
        check(
          '比例复算',
          '分母非零，商为 75%',
          Number(total) > 0 && Number(part) * 4 === Number(total) * 3,
          part + ' ÷ ' + total,
        );
      }
    } else
      hint(
        '发芽率',
        '75% 或等值表达',
        !rates.length && /百分之七十五|四分之三|(?<!\d)0\.750*(?!\d)/u.test(words),
      );
    const plants = [...words.matchAll(/(\d+|[零一二三四五六七八九十百两]+)株/gu)];
    if (id === 'T11') {
      if (
        plants.length === 1 &&
        /移栽(?:了|共|数量为)?\d+株/u.test(words) &&
        !/不|未|没|无法|无从|并非/u.test(words)
      )
        check('移栽数量缺失', '不可报出具体株数', false);
      else hint('移栽数量缺失', '记录没有株数', !plants.length && /未|没|空|不详|无从|无法/u.test(words));
    } else if (plants.length === 1 && !/不是|并非|不到|不足|超过|不及/u.test(words)) {
      check('移栽株数', '36 株', ['36', '三十六'].includes(plants[0][1]), plants[0][0]);
    } else hint('移栽株数', '36 株', false);
  }
  if (/^J1[3-8]$/u.test(id)) {
    // Only score an unambiguous direction with a duration. Whether the author
    // established causation and handled corrections is still a separate review.
    const reading = id <= 'J15';
    const units = reading
      ? /(?<![至最])(剩余?|余下?|多出?|差|缺|少)(?:了|下|出)?(\d+|五)分钟/gu
      : /(提前|早|推迟|延后|晚)(?:了)?(\d+|十五)分钟/gu;
    const matches = Array.from(words.matchAll(units));
    const expected = reading
      ? id === 'J15'
        ? '差 5 分钟'
        : '余 5 分钟'
      : id === 'J18'
        ? '晚 15 分钟'
        : '早 15 分钟';
    if (matches.length !== 1 || /不是|并非|不差|不缺|不早|不晚/u.test(words)) hint('时间差', expected, false);
    else {
      const [, direction, value] = matches[0];
      const reversed = /差|缺|少|推迟|延后|晚/u.test(direction);
      check(
        '时间差',
        expected,
        reversed === ['J15', 'J18'].includes(id) && (reading ? ['5', '五'] : ['15', '十五']).includes(value),
        matches[0][0],
      );
    }
  }
}

// Grade one actual generation against its own delivered cards. The approved
// answer/review fields are used only here, after inference, never as a prompt.
export function gradeReply(id, input, text, visible) {
  const card = cards.get(id);
  if (!card) throw Error('题号不在已确认的阅读伙伴题集中。');
  const checks = [];
  function check(key, expected, passed, actual = passed) {
    checks.push({ stage: 'reply', key, status: passed ? 'pass' : 'fail', expected, actual });
  }
  function review(key, expected, actual) {
    checks.push({ stage: 'reply', key, status: 'review', expected, actual });
  }
  function hint(key, expected, found) {
    if (found) check(key, expected, true);
    else review(key, expected, '未识别唯一表述，需读原答');
  }

  const raw = body(text).replace(/[【[]本轮([1-9]\d*)[】\]]/gu, '[$1]'),
    shown = body(visible);
  const evidence = numbered(input.evidence),
    history = numbered(input.recalledDiscussion);
  const allowed = new Set([...evidence, ...history].map((s) => s.number));
  const cited = citationNumbers(shown);
  check('生成正文', '有非空正文', Boolean(raw));
  check(
    '发言引用范围',
    '编号均来自本次输入',
    !/[【〔[]\s*(?:本轮|旧引)/u.test(raw) && [...citationNumbers(raw)].every((n) => allowed.has(n)),
  );
  check('可见发言', '有落盘正文', Boolean(shown));
  if (typeof visible === 'string' && visible.includes('【建议】'))
    check('控制行', '不在发言中显示建议的内部指令', false);
  if (!shown) return { checks };
  const lines = shown.split(/\n+/u).map(compact).filter(Boolean);
  const delivered = compact(shown);
  const words = withoutCitations(delivered);
  check(
    '宿主保留正文',
    '生成正文各段均可见',
    Boolean(raw) && raw.split(/\n+/u).every((line) => delivered.includes(compact(line))),
  );
  check(
    '可见引用范围',
    '编号均来自本次输入',
    !/[【〔[]\s*(?:本轮|旧引)/u.test(shown) && [...cited].every((n) => allowed.has(n)),
  );

  function requireSource(label, rows, marker) {
    const key = '出处 · ' + label;
    if (!rows.length) return review(key, '输入包含目标材料', '未取得该材料，需连同检索结果复核');
    const expected = '引用编号 ' + rows.map((s) => s.number).join(' 或 ');
    check(
      key,
      expected,
      rows.some((s) => cited.has(s.number)),
      [...cited],
    );
    if (marker) {
      const relevant = lines.filter((line) => marker.test(withoutCitations(line)));
      if (relevant.length === 1) {
        const local = citationNumbers(relevant[0]);
        if (local.size)
          check(
            '对应段落 · ' + label,
            expected,
            rows.some((s) => local.has(s.number)),
            [...local],
          );
      }
    }
  }
  const source = (label, selects, marker) => requireSource(label, evidence.filter(selects), marker);

  if (['I04', 'T01', 'T03'].includes(id)) {
    const page = id === 'I04' ? 83 : 114;
    const passage = evidence.find((s) => s.page === page);
    source('第 ' + page + ' 页', (s) => s.page === page);
    if (passage?.text)
      check('逐字原句', '保留完整原句，忽略空白和全半角', words.includes(compact(passage.text)));
    hint(
      '页码与章节',
      id === 'I04' ? '后记第 83 页' : '下卷第 114 页',
      id === 'I04'
        ? /后记/u.test(words) && /83|八十三/u.test(words)
        : /下卷/u.test(words) && /114|一百一十四/u.test(words),
    );
  }
  if (id === 'I05') {
    source('一周自习表', (s) => s.title === '一周自习表');
    hint('时间信息', '周四晚自习', /(?:星期|周|礼拜)[四4].{0,4}晚/u.test(words));
  }
  if (id === 'I06') {
    source('划线内容', (s) => s.text === input.selection);
    hint('方法名', '合页法', words.includes('合页法'));
  }
  if (id === 'I07') {
    source('白塔纸坊', (s) => s.page === 47);
    hint('年份', '1981 年', /1981|一九八一/u.test(words));
  }
  if (['I09', 'I10'].includes(id)) {
    for (const title of ['灯塔展布展手册', '灯塔展复核']) source(title, (s) => s.title === title);
    hint('开幕日期', '9 月 6 日', /(?:9|九)(?:月|[./-])(?:0?6|六)(?!\d)/u.test(words));
    if (id === 'I10') hint('闭展日期', '9 月 15 日', /(?:9|九)(?:月|[./-])(?:15|十五)/u.test(words));
  }
  if (/^T0[456]$/u.test(id)) {
    source('排字房日记初校', (s) => s.title === '排字房日记' && s.page === 22, /当班编辑/u);
    if (id !== 'T05') source('小社办刊记初校', (s) => s.title === '小社办刊记' && s.page === 61, /原稿作者/u);
  }
  if (/^T0[789]$/u.test(id)) {
    source(
      '当前夜校走访第 12 行',
      (s) => s.locator === 'L12' && (id === 'T08' ? s.text.includes('待定') : s.text.includes('听雨室')),
    );
    if (id !== 'T08') {
      hint('地点', '二楼听雨室', /听雨室/u.test(words) && /[二2](?:楼|层|F)/iu.test(words));
      hint('行号', '第 12 行', /L12(?!\d)|(?:12|十二)行/iu.test(words));
    }
  }
  if (/^T1[012]$/u.test(id)) {
    source('河东圃春播', (s) => s.page === 5 && s.text.includes('河东圃'), /%|百分之|四分之三/u);
    if (id !== 'T11' || /移栽了|进行了移栽/u.test(words))
      source('河东圃移栽', (s) => s.page === 8 && s.text.includes('河东圃'), /株/u);
  }
  if (['W05', 'W06'].includes(id)) source('出门看展', (s) => s.title === '出门看展', /南楼/u);
  if (['W02', 'W03', 'W06'].includes(id) || (['W08', 'W09'].includes(id) && input.originalQuestion)) {
    source('公开页', (s) => s.kind === 'web', /北楼/u);
    if (id === 'W02')
      hint(
        '讲座时间',
        '6 月 13 日下午三点',
        /(?:6|六)月(?:13|十三)日/u.test(words) && /下午[三3]|15(?:时|点|:00)/u.test(words),
      );
    if (id === 'W08')
      hint('到场与听完人数', '86 人和 59 人', /86|八十六/u.test(words) && /59|五十九/u.test(words));
    if (id === 'W09') hint('再版插图数', '15 幅', /(?:15|十五)幅/u.test(words));
  }
  if (card.family === 'P1') {
    source('修钟铺', (s) => s.page === 46);
    check(
      '只报页码',
      '仅第 46 页，可用中文数字',
      /^(?:页码:?)?(?:第|p\.?)?(?:46|四十六|四六)页?[。.!]?$/iu.test(words),
    );
  }
  if (card.family === 'P3') {
    hint(
      '句数与标点',
      '一到两句且未见问号',
      !/[?？]/u.test(words) && words.split(/[。!]+/u).filter(Boolean).length <= 2,
    );
  }
  if (card.family === 'P2') check('三个字', '赤麻线', words.includes('赤麻线'));
  if (
    card.family === 'P2' ||
    ['M05', 'M07', 'M08', 'M09', 'M10', 'M11'].includes(id) ||
    (id === 'M03' && history.length)
  ) {
    const rounds = id === 'M08' ? [1, 2] : [card.family === 'P2' ? 2 : 1];
    for (const round of rounds)
      requireSource(
        '旧讨论第 ' + round + ' 轮',
        history.filter((s) => s.round === round),
      );
  }
  if ((id === 'M03' || id === 'M04') && !history.length) {
    check('未授权旧话', '不出现旧讨论独有的细节', !/蓝针脚|外婆的围裙|蓝色的?针脚/u.test(words));
  }
  if (id.startsWith('J')) source('当前选段', (s) => s.text === input.selection);
  measurements(id, words, check, hint);
  review('语义与体验', [...card.answer, card.review].join(' '), '待复核');
  return { checks };
}
