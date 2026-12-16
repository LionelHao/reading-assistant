// The harness opens the packaged reading window and submits through its ordinary selection UI.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { app, session, shell } from 'electron';

const root = process.env.READING_LOOKUP_ROOT;
assert(root && realpathSync(process.env.READING_LOOKUP_APP) === realpathSync(app.getAppPath()));
for (const key of ['home', 'appData', 'userData', 'sessionData', 'crashDumps', 'logs', 'temp']) {
  const dir = join(root, key === 'temp' ? 'tmp' : key);
  mkdirSync(dir, { recursive: true });
  app.setPath(key, dir);
  assert.equal(realpathSync(app.getPath(key)), realpathSync(dir));
}
const anchor = JSON.parse(readFileSync(join(root, 'selection.json'), 'utf8'));
const title = JSON.parse(
  readFileSync(join(root, 'userData/library/documents', anchor.document, 'info.json'), 'utf8'),
).title;
const norm = (s) => s.normalize('NFKC').replace(/\s/gu, '');
const answerText = (text) => norm(text).replace(/[，。；：、,.!?:;！？」「“”]/gu, '');
const hash = (s) => createHash('sha256').update(s).digest('hex');
const live = process.env.READING_LOOKUP_LIVE === '1';
const onlyEmpty = process.env.READING_LOOKUP_ONLY_EMPTY === '1';
const emptyQuery = '行星轨道天文摄影镜头的焦距';
const emptyQuestion = '去知识库里找关于行星轨道天文摄影镜头焦距的面试题。';
assert(!onlyEmpty || !live);
const db = new DatabaseSync(join(root, 'userData/indexes/dev-brain.sqlite3'), { readOnly: true });
const meta = Object.fromEntries(
  db
    .prepare('select key,value from meta')
    .all()
    .map((x) => [x.key, x.value]),
);
db.close();
const report = {
  date: new Date().toISOString(),
  renderer: 'reader://app/index.html',
  mode: live ? 'live' : 'fixture',
  model: process.env.DEEPSEEK_MODEL,
  calls: 0,
  budget: Number(process.env.READING_LOOKUP_BUDGET),
  requests: [],
  remoteTracing: 'off',
  scope: {
    devBrainFiles: Number(meta.files),
    devBrainChunks: Number(meta.chunks),
    sha: meta.sha,
    shelfDocuments: 1,
  },
  selection: {
    document: anchor.document,
    title,
    page: anchor.page,
    start: anchor.start,
    end: anchor.end,
    sha256: hash(anchor.text),
  },
  turns: [],
};
const provider = new URL(process.env.DEEPSEEK_BASE_URL);
provider.pathname = provider.pathname.replace(/\/+$/u, '') + '/chat/completions';
const actualFetch = globalThis.fetch;
const opened = [];
shell.openExternal = async (url) => {
  opened.push(url);
};
globalThis.fetch = async (input, init) => {
  const url = new URL(input);
  if (url.origin === 'http://127.0.0.1:11434' && ['/api/embed', '/api/tags'].includes(url.pathname))
    return actualFetch(input, init);
  assert.equal(url.href, provider.href);
  const req = JSON.parse(init.body),
    data = JSON.parse(req.messages.at(-1).content);
  if (data.bounds) {
    if (onlyEmpty) {
      assert.equal(data.question, emptyQuestion);
      assert(!data.selection);
    } else assert(data.selection && norm(data.selection) === norm(anchor.text), '规划模型未收到当前选段');
    assert(!data.history?.length && !data.bounds.allowWeb);
  }
  if (data.evidence) {
    for (const e of data.evidence) {
      if (e.path) assert(e.path.startsWith('30-Knowledge/面试经验/'), '非本轮面试笔记，不发送该请求');
      else assert.equal(e.title, title, '仅允许当前书的相关片段');
    }
  }
  assert(report.calls < report.budget, '验收调用预算用尽');
  const step = data.bounds ? 'planning' : data.evidence ? 'answer' : 'auxiliary';
  report.requests.push(step);
  console.log(live ? '真实模型调用' : '模拟调用', ++report.calls, step);
  if (live) return actualFetch(input, init);
  let content = 'false';
  if (data.bounds)
    content = JSON.stringify({
      scope: 'current',
      queries: onlyEmpty
        ? [{ aspect: emptyQuery, localQuery: emptyQuery }]
        : [{ aspect: 'Agent 自主决策和适应性', localQuery: 'Agent 自主性 适应性 观察环境 自主决策 面试题' }],
    });
  if (data.evidence) {
    const e = data.evidence.find((s) => s.path && /[？?]/u.test(s.text));
    const paragraphs = e?.text.trim().split(/\n\s*\n/u);
    const cite = ' [' + (e?.number || 0) + ']';
    content = e
      ? paragraphs
          .slice(0, 2)
          .map((p) => p.replace(/^#+\s*/u, '').replace(/\[([^\]]+)\]\([^)]+\)/gu, '$1') + cite)
          .join('\n\n')
      : '未检索到支持的原题。';
  }
  return new Response(
    'data: ' +
      JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] }) +
      '\n\ndata: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } },
  );
};
async function until(test, desc, ms = 45000) {
  const end = Date.now() + ms;
  do {
    const v = await test();
    if (v) return v;
    await delay(220);
  } while (Date.now() < end);
  throw new Error('等待超时 ' + desc);
}
function originalQA(source, reply) {
  if (source.kind !== 'project') return;
  const url = new URL(source.url);
  assert.equal(url.origin, 'https://github.com');
  assert.equal(decodeURIComponent(url.pathname), '/LionelHao/dev-brain/blob/' + meta.sha + '/' + source.path);
  assert.equal(url.hash, '#' + source.locator);
  const range = /^L(\d+)(?:-L?(\d+))?$/u.exec(source.locator);
  assert(range);
  const blob = execFileSync(
    '/usr/bin/git',
    ['--no-replace-objects', '-C', process.env.DEVBRAIN_MIRROR_PATH, 'show', meta.sha + ':' + source.path],
    { encoding: 'utf8' },
  );
  const lines = blob.split('\n').slice(Number(range[1]) - 1, Number(range[2] || range[1]));
  const at = lines.findIndex((l) => /^#{2,6}\s+.*[？?]/u.test(l));
  if (at < 0) return;
  const question = lines[at].replace(/^#+\s*(?:\d+[.、]\s*)?/u, '').replace(/（原文标红）$/u, '');
  if (!norm(reply).includes(norm(question))) return;
  const answer = lines
    .slice(at + 1)
    .join('\n')
    .split(/\[原题\]\(|^#{1,6}\s/gmu)[0]
    .replace(/\[([^\]]+)\]\([^)]+\)/gu, '$1')
    .trim();
  if (!answer || !answerText(reply).includes(answerText(answer))) return;
  return {
    question,
    number: source.number,
    path: source.path,
    locator: source.locator,
    url: source.url,
    originalAnswer: answer,
  };
}
async function exercise(contents) {
  assert.equal(contents.getURL(), report.renderer);
  const run = (fn, arg) =>
    contents.executeJavaScript('(' + fn.toString() + ')(' + JSON.stringify(arg ?? null) + ')');
  await until(
    () =>
      run(
        (id) => [...document.querySelectorAll('[data-book]')].some((el) => el.dataset.book === id),
        anchor.document,
      ),
    '书架载入',
  );
  await run(
    (id) => [...document.querySelectorAll('[data-book]')].find((el) => el.dataset.book === id).click(),
    anchor.document,
  );
  await until(() => run(() => Number(document.querySelector('#page-number').max) > 18), 'PDF 总页数');
  await run((p) => {
    const i = document.querySelector('#page-number');
    i.value = p;
    i.dispatchEvent(new Event('change'));
  }, anchor.page);
  await until(
    () =>
      run((a) => {
        const layer = document.querySelector('.pdf-page[data-page="' + a.page + '"] .textLayer');
        if (!layer || layer.textContent.length < a.end) return false;
        const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
        let len = 0,
          first,
          last,
          from,
          to;
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const next = len + node.length;
          if (!first && a.start >= len && a.start < next) {
            first = node;
            from = a.start - len;
          }
          if (a.end > len && a.end <= next) {
            last = node;
            to = a.end - len;
            break;
          }
          len = next;
        }
        if (!first || !last) return false;
        const range = document.createRange();
        range.setStart(first, from);
        range.setEnd(last, to);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        if (
          sel.toString().normalize('NFKC').replace(/\s/gu, '') !==
          a.text.normalize('NFKC').replace(/\s/gu, '')
        )
          throw Error('字层选区与原会话不符');
        first.parentElement.scrollIntoView({ block: 'center' });
        document.dispatchEvent(new Event('selectionchange'));
        return true;
      }, anchor),
    '在原 PDF 字层选中原文',
  );
  await until(() => run(() => document.querySelector('#discuss-selection').offsetWidth > 0), '选段快捷菜单');
  await run(() => document.querySelector('#discuss-selection').click());
  await until(() => run(() => !document.querySelector('#discussion-form').hidden), '选段讨论表单');
  const questions = onlyEmpty
    ? [emptyQuestion]
    : [anchor.question, '去知识库里找接近这段话的面试题，有的话把完整的题目和答案给我'];
  for (const [index, question] of questions.entries()) {
    if (!index && process.env.READING_LOOKUP_PROJECTS_ONLY === '1') continue;
    const before = report.calls;
    await run((q) => {
      document.querySelector('#discussion-question').value = q;
      document.querySelector('#discussion-form').requestSubmit();
    }, question);
    const t = await until(
      () =>
        run(
          async ({ doc, q }) => {
            const api = window.readingAssistant.discussion;
            const list = await api.list(doc);
            for (const row of list) {
              const s = await api.get(row.id),
                t = s.turns.at(-1);
              if (t?.question !== q || t.state === 'streaming') continue;
              if (t.state !== 'complete') throw new Error('讨论未完成 ' + (t.error || t.state));
              const node = document.querySelector('.discussion-turn:last-child');
              if (
                node?.querySelector('.discussion-question')?.textContent !== q ||
                !node.querySelector('.discussion-reply') ||
                document.querySelector('#ask-discussion').disabled
              )
                continue;
              return {
                anchor: s.anchor,
                lookups: t.lookups,
                reply: t.reply,
                sources: t.sources,
                detail: node.querySelector('.discussion-detail')?.textContent || '',
                display: node.querySelector('.discussion-reply').innerText,
              };
            }
          },
          { doc: anchor.document, q: question },
        ),
      '回答 ' + (index + 1),
      155000,
    );
    assert.equal(norm(t.anchor.text), norm(anchor.text));
    assert(report.requests.slice(before).includes('planning'), '未观察到本轮规划请求');
    console.log(
      '检索状态',
      t.detail,
      '检索关键词',
      t.lookups.map((x) => x.query),
    );
    if (onlyEmpty) {
      assert.deepEqual(t.lookups, [{ query: emptyQuery, shelfMatches: null, projectMatches: 0 }]);
      assert.match(t.detail, /书架未查询 · 知识库已查询，未命中/u);
      assert.deepEqual(t.sources, []);
      assert(t.display.trim());
      report.turns.push({ question, lookups: t.lookups, status: t.detail, sources: t.sources.length });
      continue;
    }
    assert(t.lookups.length && t.lookups.some((l) => l.projectMatches > 0));
    assert(
      t.lookups.every((l) => (index === 0 ? Number.isInteger(l.shelfMatches) : l.shelfMatches === null)),
    );
    assert.match(t.detail, /知识库命中\s*[1-9]\d*\s*条/u);
    assert.match(t.detail, index === 0 ? /书架(?:命中\s*\d+\s*条|已查询，未命中)/u : /书架未查询/u);
    if (index === 1) assert(t.sources.every((s) => s.kind === 'project'));
    const { citationNumbers } = await import('./src/shared/citations.js');
    const numbers = citationNumbers(t.reply);
    assert(
      [...numbers].every((number) => t.sources.some((s) => s.number === number)),
      '存在无法回查的来源编号',
    );
    assert.doesNotMatch(t.detail, /已省略|回复达到长度上限/u);
    assert.doesNotMatch(
      t.display,
      /(?:没有|未找到|未检索到|没查到|无法提供)[^，。！？\n]{0,20}(?:原题|完整答案|面试题)/u,
      '检索到原题却同时否认有原题或完整答案',
    );
    const matches = t.sources
      .filter((s) => numbers.has(s.number))
      .map((s) => originalQA(s, t.reply))
      .filter(Boolean);
    if (!matches.length) {
      console.log(
        '答复',
        t.reply,
        '引用标题',
        t.sources.filter((s) => numbers.has(s.number)).map((s) => s.title),
      );
      throw new Error('未能从答复和版本行号交叉确认原题及答案');
    }
    const sample = matches[0];
    assert(norm(t.display).includes(norm(sample.question)), '界面没有显示原题');
    assert(answerText(t.display).includes(answerText(sample.originalAnswer)), '界面没有显示完整原答');
    const clickStart = opened.length;
    const sourceCard = await run((n) => {
      const refs = [...document.querySelectorAll('.discussion-turn:last-child .discussion-source')];
      const el = refs.find((r) => r.textContent.startsWith('[' + n + ']'));
      if (!el?.offsetWidth) throw Error('缺少可见的来源按钮');
      const text = el.innerText;
      el.click();
      return text;
    }, sample.number);
    assert(sourceCard.includes(sample.locator), '来源卡片缺少原题行号');
    await until(() => opened.slice(clickStart).includes(sample.url), '点击引用后交给系统浏览器的固定地址');
    report.turns.push({
      question,
      queries: t.lookups.map((l) => l.query),
      status: t.detail,
      lookups: t.lookups,
      calls: report.calls - before,
      replySha256: hash(t.reply),
      displaySha256: hash(t.display),
      exactAnswerOnScreen: norm(t.display).includes(norm(sample.originalAnswer)),
      sourceCard,
      verified: matches.map((m) => ({ question: m.question, locator: m.locator, url: m.url })),
      sample,
      clicked: sample.url,
    });
    console.log('已核验原题与答案', sample.question, sample.locator);
  }
  writeFileSync(join(root, 'result.json'), JSON.stringify(report), { mode: 0o600 });
}
const fail = (e) => {
  console.error(e.message, '模型请求数', report.calls);
  app.exit(1);
};
process.on('uncaughtException', fail);
process.on('unhandledRejection', fail);
app
  .whenReady()
  .then(() =>
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_d, cb) =>
      cb({ cancel: true }),
    ),
  );
app.once('browser-window-created', (_event, win) =>
  win.webContents.once('did-finish-load', () => exercise(win.webContents).then(() => app.quit(), fail)),
);
await import('./src/main/index.js');
