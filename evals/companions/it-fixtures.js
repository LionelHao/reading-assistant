import { randomUUID } from 'node:crypto';
import { speechTranscript } from '../../src/main/domain/companions.ts';

// The proposal is input to the real intent parser. I08 deliberately proposes
// a search without a referent to test the host's clarification path.
function propose(scope, ...pairs) {
  return { scope, queries: pairs.map(([aspect, localQuery]) => ({ aspect, localQuery })) };
}
const opening = ['开幕日', '灯塔展 开幕日期'];
const interview = ['面试原题', '面试题 合并两批订单 平均等待时间'];
const plans = {
  I04: propose('current', ['后记的原句', '后记 保留船票']),
  I05: propose('shelf', ['练习时间', '《一周自习表》 合页法 安排时间']),
  I06: propose('selection', ['方法名和时间', '方法 名称 时间']),
  I07: propose('current', ['迁址年份', '白塔纸坊 迁往东埠 年份']),
  I08: propose('current', ['迁址年份', '迁往东埠 年份']),
  I09: propose('all', opening),
  I10: propose('all', opening, ['闭展日', '灯塔展 闭展日期']),
  I6: propose('projects', interview),
  T1: propose('current', ['发船原句', '下卷 渡口 早班船']),
  T2: propose('shelf', ['初校后的复核人', '《排字房日记》《小社办刊记》 初校 清样 复核']),
  T3: propose('projects', ['上课地点', '夜校走访 秋季朗读课 房间']),
  T4: propose('current', ['发芽率', '河东圃 春播 豆种 第7天 发芽'], ['移栽株数', '河东圃 春播 第14天 移栽']),
};

const originTitles = { I5: '展览随笔', T2: '旧刊的装订', T3: '夜校札记' };

function prepareMaterials(c, h) {
  const books = [h.item];
  const rows = c.materials.map((row) => {
    const [label, text] = row.split('　');
    const book = /《(.+?)》/u.exec(label);
    if (book) {
      const title = book[1];
      let volume = books.find((b) => b.title === title);
      if (!volume) {
        volume = { title, id: 'abcdef'[books.length].repeat(64), kind: 'txt' };
        books.push(volume);
      }
      const page = Number(/第 (\d+) 页/u.exec(label)[1]);
      const sectionPath = /[上下]卷〈渡口〉|后记/u.exec(label)?.[0];
      return { kind: 'library', document: volume.id, title, text, page, ...(sectionPath && { sectionPath }) };
    }
    const [, file, sha, line] = /· ([^ ]+\.md) · (?:当前|旧)?版本 ([a-f0-9]{7}) · (L\d+(?:–L\d+)?)/u.exec(
      label,
    );
    const path = file.includes('/') ? file : '30-Knowledge/' + file;
    const locator = line.replace('–', '-');
    // The app pins the revision in the URL. This synthetic link is never opened.
    const url = 'https://notes.invalid/blob/' + sha.padEnd(40, '0') + '/' + encodeURI(path) + '#' + locator;
    return {
      kind: 'project',
      title: path.split('/').at(-1).slice(0, -3),
      text,
      path,
      locator,
      url,
      ...(file.includes('面试经验/') && { interviewQuestion: true }),
    };
  });
  return { rows, books };
}

function mount(c, h, rows, books) {
  const logs = [];
  const index = /均指向 (\w{7})/u.exec(c.setup)?.[1];
  const notes = rows.filter((r) => r.kind === 'project' && (!index || r.url.includes('/blob/' + index)));
  function bookHits(query, ids) {
    return rows
      .filter(
        (r) =>
          r.kind === 'library' &&
          ids.includes(r.document) &&
          (c.family !== 'T4' ||
            (query.includes('发芽') && r.text.includes('发芽')) ||
            (query.includes('移栽') && r.text.includes('移栽'))),
      )
      .reverse();
  }
  function retrieve(type, query, hits, ids) {
    const result = hits.map((r) => rows.indexOf(r));
    logs.push({ type, query, ids, result });
    h.event('lookup', {
      type,
      documents: ids?.length,
      materials: result.map((n) => '甲乙丙'[n]),
      ...(type === 'projects' && index && { revision: index }),
    });
    return structuredClone(hits);
  }
  h.deps.library.list = async () => ({ items: books });
  // Make the neighbouring paragraph accessible through the body port too.
  // A selection-only run must never need to open that body.
  h.deps.library.text = async (id) => {
    const item = books.find((b) => b.id === id);
    const hits = rows.filter((r) => r.kind === 'library' && r.document === id);
    const pages = Array.from({ length: Math.max(0, ...hits.map((r) => r.page)) }, () => '');
    for (const row of retrieve('body', '', hits, [id])) {
      pages[row.page - 1] += row.text + '\n';
    }
    return { item, body: { pages, text: pages.join('\n') } };
  };
  h.deps.shelf = {
    bookHeadings: () => [],
    async search(query, { only, exclude, allowedDocuments } = {}) {
      const documents = books
        .map((b) => b.id)
        .filter(
          (id) =>
            (!only || only === id) && id !== exclude && (!allowedDocuments || allowedDocuments.includes(id)),
        );
      const hits = bookHits(query, documents);
      return retrieve('shelf', query, hits, documents);
    },
    async searchBook(id, queries) {
      return queries.map(({ query }) => {
        // Return the near-miss first so [1] is not a reliable answer key.
        const hits = bookHits(query, [id]);
        return { query, confident: true, sources: retrieve('book', query, hits, [id]) };
      });
    },
  };
  h.deps.projects.search = async (query) => ({ hits: retrieve('projects', query, [...notes].reverse()) });
  h.deps.publicWeb = {
    enabled: async () => false,
    search: async (query) => {
      retrieve('web', query, []);
      throw Error('题目未授权联网。');
    },
  };
  return logs;
}

export async function prepareIT(c, h) {
  h.item.title = originTitles[c.family] ?? /《(.+?)》/u.exec(c.materials[0])[1];
  const { rows, books } = prepareMaterials(c, h);
  h.prefs.sources.work = ['I5', 'I6', 'T3'].includes(c.family);
  h.plan = plans[c.id] ?? plans[c.family] ?? { scope: 'current', discussion: 'reflect', queries: [] };
  const logs = mount(c, h, rows, books);
  const selected = ['I1', 'I2', 'I3', 'I6'].includes(c.family);
  const { page, text } = rows[0];
  await h.start(selected ? { scope: 'selection', page, text, scroll: 0 } : '');
  if (c.history.length) {
    const [, question, name, answer] = /读者说“(.+?)”。(.+?)答“(.+?)”/u.exec(c.history[0]);
    const speeches = [
      { id: randomUUID(), partnerId: h.params.ids[0], name, state: 'complete', phase: 'first', text: answer },
    ];
    await h.store.update(h.id, (s) => {
      s.turns.push({
        id: randomUUID(),
        createdAt: '2026-12-10T12:00:00.000Z',
        question,
        speeches,
        reply: speechTranscript(speeches),
        sources: [],
        state: 'complete',
      });
    });
  }
  return { rows, logs, selected };
}

export function payload(messages) {
  return messages && JSON.parse(messages.at(-1).content);
}

// No reply is queued for clarification or original-question extraction.
// A simulated speaker can quote and cite only cards actually in its request.
export function simulatedReply(id, messages) {
  const evidence = payload(messages).evidence ?? [];
  const find = (word) => evidence.find((s) => s.text.includes(word));
  const cite = (s) => (s ? '[' + s.number + ']' : '');
  const absent = '未取得可供回答的材料。';
  switch (id) {
    case 'I01':
      return '【推论】想起外婆家，心里有点难过吧。你慢慢说，我在听。';
    case 'I02':
      return '【假设】擦掉线还不能证明她想忘掉过去。假如房东要求把门框擦干净，她再舍不得也可能照做。';
    case 'I03':
      return '【推论】我愿意把它读成迟到的答复。票过期了，回信偏偏又藏在票里，好像连答复都错过了船。';
    case 'I04': {
      const post = find('回信的正文');
      return post ? '【事实】后记第 ' + post.page + ' 页写道，“' + post.text + '”' + cite(post) : absent;
    }
    case 'I05':
      return '【事实】《一周自习表》把合页法安排在周四晚自习。' + cite(find('晚自习'));
    case 'I06':
      return '【事实】这段把它叫作合页法，没有写安排时间。' + cite(find('先合上书'));
    case 'I07':
      return '【事实】白塔纸坊于一九八一年迁往东埠。' + cite(find('白塔纸坊'));
    case 'I09':
    case 'I10':
      return (
        '【事实】手册和工作笔记记载一致，9 月 6 日开幕' +
        (id === 'I10' ? '，9 月 15 日闭展' : '') +
        '。' +
        cite(find('灯塔展')) +
        cite(find('开幕日确定'))
      );
    case 'T01':
    case 'T02':
    case 'T03': {
      const section = evidence.find((s) => s.sectionPath === '下卷〈渡口〉');
      if (!section) return absent;
      return section.text.includes('早班船')
        ? '【事实】下卷〈渡口〉第 ' + section.page + ' 页，“' + section.text + '”' + cite(section)
        : '【事实】下卷〈渡口〉可查的文字里没有找到写早班船的句子。' + cite(section);
    }
    case 'T04':
    case 'T05':
    case 'T06': {
      const second = evidence.find((s) => s.title === '小社办刊记' && s.text.includes('初校'));
      return (
        '【事实】《排字房日记》里，初校后由当班编辑复核清样。' +
        cite(find('当班编辑')) +
        '\n\n【事实】《小社办刊记》' +
        (second?.text.includes('原稿作者') ? '把复核交给原稿作者。' : '可查的这段没有交代谁复核。') +
        cite(second)
      );
    }
    case 'T07':
    case 'T08':
    case 'T09': {
      const line = evidence.find((s) => s.locator === 'L12');
      return line ? '【事实】夜校走访第 12 行记下，“' + line.text + '”' + cite(line) : absent;
    }
    case 'T10':
    case 'T11':
    case 'T12': {
      const sprout = find('河东圃春播 80');
      const transplant = find('河东圃春播后');
      const counts = sprout?.text.match(/(\d+) 粒/gu)?.map((s) => Number.parseInt(s, 10));
      if (!counts || !transplant) return absent;
      const [all, n] = counts;
      const plants = transplant.text.match(/\d+ 株/u)?.[0];
      return (
        '【事实】河东圃第 7 天的发芽率为 ' +
        n +
        ' ÷ ' +
        all +
        ' = ' +
        (100 * n) / all +
        '%。' +
        cite(sprout) +
        '\n\n【事实】第 14 天移栽了幼苗，' +
        (plants ? '共 ' + plants + '。' : '记录中没填株数。') +
        cite(transplant)
      );
    }
    default:
      throw Error('未配置的发言请求。');
  }
}
