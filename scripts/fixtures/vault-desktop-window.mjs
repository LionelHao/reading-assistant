// Copied into an isolated app by verify-vault-desktop.mjs; it loads the production entry below.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { app, dialog, session } from 'electron';

const root = process.env.VAULT_CHECK_ROOT;
assert(root && realpathSync(join(root, 'app')) === realpathSync(app.getAppPath()));
for (const key of ['home', 'appData', 'userData', 'sessionData', 'crashDumps', 'logs', 'temp']) {
  const folder = join(root, key === 'temp' ? 'tmp' : key);
  mkdirSync(folder, { recursive: true });
  app.setPath(key, folder);
  assert.equal(realpathSync(app.getPath(key)), realpathSync(folder));
}

const mirror = join(root, 'home/vaults/dev-brain');
const relativeNote = '30-Knowledge/星汐收样.md';
const report = {
  date: new Date().toISOString(),
  renderer: 'reader://app/index.html',
  corpus: 'isolated synthetic Git mirror and TXT shelf',
  github: 'fixture private main, origin identity and current SHA',
  remoteTracing: 'off',
  model: {
    model: process.env.DEEPSEEK_MODEL,
    mode: process.env.VAULT_CHECK_LIVE === '1' ? 'live' : 'fixture',
    calls: 0,
    budget: 12,
  },
  revisions: [],
  turns: [],
};
const provider = new URL(process.env.DEEPSEEK_BASE_URL);
provider.pathname = provider.pathname.replace(/\/+$/, '') + '/chat/completions';
const actualFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input);
  if (url.origin === 'http://127.0.0.1:11434' && ['/api/tags', '/api/embed'].includes(url.pathname))
    return actualFetch(input, init);
  assert.equal(url.href, provider.href, '验收禁止访问其他模型、搜索或追踪服务');
  assert(report.model.calls < report.model.budget, '验收模型调用预算用尽');
  report.model.calls++;
  if (report.model.mode === 'live') return actualFetch(input, init);
  // The no-cost rehearsal derives answers from whatever the real retrievers delivered.
  const request = JSON.parse(init.body);
  const data = JSON.parse(request.messages.at(-1).content);
  let content = 'false';
  if (data.bounds)
    content = JSON.stringify({
      scope: 'current',
      queries: [{ aspect: '星汐记录编号', localQuery: '星汐记录收样封签编号' }],
    });
  if (data.evidence) {
    const facts = data.evidence.flatMap(({ number, text }) =>
      [...text.matchAll(/[A-Z]{3}-\d{4}/g)].map(([code]) => code + '[' + number + ']'),
    );
    content = facts.join('、') || '现有资料没有找到收样编号。';
  }
  return new Response(
    'data: ' +
      JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] }) +
      '\n\ndata: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } },
  );
};

const bookPath = join(root, '星汐装盒指南.txt');
const seal = 'ENV-7316';
const first = 'VLT-4862';
const second = 'VLT-9107';
const git = (...args) => execFileSync('/usr/bin/git', ['-C', mirror, ...args], { encoding: 'utf8' }).trim();
async function commit(text) {
  if (text) {
    await mkdir(join(mirror, '30-Knowledge'), { recursive: true });
    await writeFile(
      join(mirror, relativeNote),
      '# 星汐记录\n\n实验室在星汐记录中登记的收样编号为 ' + text + '。\n',
    );
  } else await rm(join(mirror, relativeNote));
  git('add', '-A');
  git('commit', '-qm', text || '移除收样记录');
  const sha = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/main', sha);
  await writeFile(join(root, 'github-main.new'), sha);
  await rename(join(root, 'github-main.new'), join(root, 'github-main'));
  return sha;
}
async function waitFor(test, label, timeout = 60000) {
  const end = Date.now() + timeout;
  do {
    const found = await test();
    if (found) return found;
    await delay(150);
  } while (Date.now() < end);
  throw new Error('等待超时：' + label);
}
async function waitForCommit(sha, phase) {
  const path = join(app.getPath('userData'), 'indexes/dev-brain.sqlite3');
  const started = Date.now();
  const state = await waitFor(
    () => {
      if (!existsSync(path)) return;
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        const meta = Object.fromEntries(
          db
            .prepare('SELECT key,value FROM meta')
            .all()
            .map((r) => [r.key, r.value]),
        );
        if (meta.sha !== sha) return;
        const notes = db.prepare('SELECT count(*) AS n FROM chunks WHERE path=?').get(relativeNote).n;
        return { notes, sha, files: Number(meta.files), chunks: Number(meta.chunks) };
      } finally {
        db.close();
      }
    },
    phase + '自动发布的提交 ' + sha,
  );
  assert.equal(state.notes, ['新增', '修改'].includes(phase) ? 1 : 0);
  report.revisions.push({ phase, milliseconds: Date.now() - started, ...state });
  console.info('索引观察', phase, sha);
}

async function exercise(contents) {
  assert.equal(contents.getURL(), report.renderer);
  const run = (fn, arg) =>
    contents.executeJavaScript(
      '(' + fn.toString() + ')(window.readingAssistant,' + JSON.stringify(arg ?? null) + ')',
    );
  const initial = await run((api) => api.library.list());
  assert.equal(initial.items.length, 0);
  await waitForCommit(await readFile(join(root, 'github-main'), 'utf8'), '基线');
  await writeFile(bookPath, '星汐装盒指南\n\n星汐记录的书架封签编号为 ' + seal + '。\n');
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [bookPath] });
  await run(() => {
    document.querySelector('#import-empty').click();
    document.querySelector('[data-import-kind="file"]').click();
    document.querySelector('#choose-files').click();
  });
  const book = await waitFor(
    () =>
      run(async (api) => {
        const data = await api.library.list();
        return document.querySelector('[data-book]') && data.items[0];
      }),
    '导入书架',
  );
  await run(() => document.querySelector('[data-book]').click());
  await waitFor(() => run(() => !document.querySelector('#open-discussion').disabled), '阅读视图');
  await run(() => document.querySelector('#open-discussion').click());
  await waitFor(() => run(() => !document.querySelector('#discuss-document').hidden), '讨论入口');
  await run(() => document.querySelector('#discuss-document').click());
  await waitFor(() => run(() => !document.querySelector('#discussion-form').hidden), '讨论表单');

  async function question(phase, text, sha) {
    const from = report.model.calls;
    await run((_api, q) => {
      document.querySelector('#discussion-question').value = q;
      document.querySelector('#discussion-form').requestSubmit();
    }, text);
    const turn = await waitFor(
      () =>
        run(
          async (api, { id, text }) => {
            const sessions = await api.discussion.list(id);
            const session = sessions.find((s) => s.anchor.scope === 'document');
            if (!session) return;
            const t = (await api.discussion.get(session.id)).turns.at(-1);
            if (t?.question !== text || t.state === 'streaming') return;
            if (t.state !== 'complete') throw new Error('未完成：' + (t.error || t.state));
            const node = document.querySelector('.discussion-turn:last-child');
            if (
              !node?.querySelector('.discussion-reply') ||
              document.querySelector('#ask-discussion').disabled
            )
              return;
            return {
              reply: t.reply,
              sources: t.sources,
              labels: [...node.querySelectorAll('.discussion-source')].map((b) => b.textContent),
              lookups: t.lookups,
            };
          },
          { id: book.id, text },
        ),
      '桌面回答 ' + phase,
      90000,
    );
    const { citationNumbers } = await import('./src/shared/citations.js');
    const citedNumbers = citationNumbers(turn.reply);
    const cited = turn.sources.filter((s) => citedNumbers.has(s.number));
    const expectedCodes =
      phase === '联合' ? [seal, first] : phase === '新增' ? [first] : phase === '修改' ? [second] : [];
    if (phase !== '联合')
      assert(
        turn.sources.every((s) => s.kind === 'project'),
        '知识库专查携带书架材料',
      );
    for (const code of expectedCodes) {
      assert(turn.reply.includes(code), '漏答 ' + code + '：' + turn.reply);
      const source = cited.find((s) => s.text.includes(code));
      assert(source, '答案的编号缺少相应的原文引用：' + turn.reply);
      if (code === seal) assert.equal(source.document, book.id);
      else {
        assert.equal(source.path, relativeNote);
        assert(source.url.includes('/' + sha + '/'));
        assert.match(source.locator, /^L\d+/);
      }
    }
    if (phase === '修改') assert(!JSON.stringify(turn).includes(first));
    if (phase === '删除') {
      assert(!turn.sources.some((s) => s.path === relativeNote));
      assert(!JSON.stringify(turn).includes(second) && !JSON.stringify(turn).includes(first));
      assert.match(turn.reply, /未|没有|无|不足|缺|无法|不能|不含|不支持/);
    }
    report.turns.push({ phase, question: text, sha, modelCalls: report.model.calls - from, ...turn });
    console.log(phase, turn.reply);
  }

  const added = await commit(first);
  await waitForCommit(added, '新增');
  await question('联合', '查我的资料，星汐记录的书架封签编号和知识库收样编号分别是什么？各引用原文。', added);
  await question('新增', '只查知识库，星汐记录的收样编号是什么？请引用原文。', added);
  const modified = await commit(second);
  await waitForCommit(modified, '修改');
  await question('修改', '只查知识库，星汐记录当前登记的收样编号是什么？请引用原文。', modified);
  const deleted = await commit(null);
  await waitForCommit(deleted, '删除');
  await question('删除', '只查知识库，星汐记录的收样编号现在是什么？缺少原文时请说明。', deleted);
  await writeFile(join(root, 'results.json'), JSON.stringify(report), { mode: 0o600 });
}

const fail = (error) => {
  console.error(error.message);
  app.exit(1);
};
process.on('uncaughtException', fail);
process.on('unhandledRejection', fail);
app
  .whenReady()
  .then(() =>
    session.defaultSession.webRequest.onBeforeRequest(
      { urls: ['http://*/*', 'https://*/*'] },
      (_details, done) => done({ cancel: true }),
    ),
  );
app.once('browser-window-created', (_event, win) => {
  win.webContents.once('did-finish-load', () => exercise(win.webContents).then(() => app.quit(), fail));
});
await import('./src/main/index.js');
