import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { readFile, readdir, rename, unlink, writeFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { foldPilotCitation as fold } from '../shared/pilot-citation.js';

export const pilot = JSON.parse(readFileSync(new URL('../shared/cloud-pilot/pilot-v1.json', import.meta.url)));
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const bounded = (s, max) => typeof s === 'string' && s.length > 0 && s.length <= max;
const runFile = promisify(execFile);

async function requestPlaceholders(folder) {
  if (process.platform !== 'darwin') return;
  let files;
  try { files = await readdir(folder); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
  const paths = files.filter(name => name.startsWith('.') && name.endsWith('.icloud'))
    .map(name => name.slice(1, -7))
    .filter(name => name === '云盘试读.pdf' || name === 'pilot-v1.json' ||
      name.endsWith('.json') && uuid.test(name.slice(0, -5)))
    .map(name => join(folder, name));
  if (paths.length) {
    const script = "ObjC.import('Foundation'); function run(paths) { for (const path of paths) { " +
      "$.NSFileManager.defaultManager.startDownloadingUbiquitousItemAtURLError($.NSURL.fileURLWithPath(path), null); } }";
    await runFile('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script, ...paths], { timeout: 8000 });
  }
}

function anchorFor(event, pages) {
  if (event.version !== 1 || event.document !== pilot.document || !uuid.test(event.session) || !uuid.test(event.id) ||
      !['iphone', 'mac'].includes(event.author) || !Number.isInteger(event.page) ||
      !bounded(event.quote, 4000) || !bounded(event.question, 12000) || !bounded(event.answer, 300000) ||
      !Number.isFinite(Date.parse(event.created))) throw new Error('试点讨论格式无效。');
  const pageText = pages[event.page - 1];
  const needle = fold(event.quote);
  const at = pageText ? fold(pageText).indexOf(needle) : -1;
  if (!needle || at < 0 || fold(pageText).indexOf(needle, at + 1) !== -1) {
    throw new Error('试读选区无法唯一定位，请选中测试页中的完整句子。');
  }
  return { scope: 'selection', text: event.quote, page: event.page, sourceStart: at, pilotCitation: true, scroll: 0 };
}

// Immutable per-turn files. Publish a complete file before making its final name visible.
async function publish(folder, filename, event) {
  const temp = join(folder, '.' + randomUUID() + '.tmp');
  try {
    await writeFile(temp, JSON.stringify(event), { flag: 'wx', mode: 0o600 });
    await rename(temp, join(folder, filename));
  } finally { await unlink(temp).catch(e => { if (e.code !== 'ENOENT') throw e; }); }
}

export function createPilotSync(folder, library, store) {
  let pending;
  async function run() {
    const empty = { changed: false, received: 0, sent: 0 };
    await requestPlaceholders(folder);
    let marker;
    try { marker = JSON.parse(await readFile(join(folder, 'pilot-v1.json'), 'utf8')); }
    catch (e) { if (e.code === 'ENOENT') return { ...empty, message: '等待 iCloud 下载试点目录标识。' }; throw e; }
    if (marker.version !== 1 || marker.document !== pilot.document) throw new Error('试点目录标识不匹配。');
    const source = join(folder, '云盘试读.pdf');
    let bytes;
    try {
      if ((await stat(source)).size > 1024 * 1024) throw new Error('试点原件大小无效。');
      bytes = await readFile(source);
    } catch (e) { if (e.code === 'ENOENT') return { ...empty, message: '等待 iPhone 上传测试 PDF。' }; throw e; }
    if (createHash('sha256').update('pdf\0').update(bytes).digest('hex') !== pilot.document) {
      throw new Error('试点 PDF 校验失败。');
    }
    let local, imported = false;
    try { local = await library.text(pilot.document); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const result = await library.addFile(source, undefined, pilot.document);
      imported = !result.duplicate;
      local = await library.text(pilot.document);
    }
    const { item, body } = local;
    const names = new Set(await readdir(folder));
    let received = 0, sent = 0;
    for (const name of names) {
      if (!name.endsWith('.json') || !uuid.test(name.slice(0, -5))) continue;
      const file = join(folder, name);
      if ((await stat(file)).size > 2_000_000) throw new Error('试点讨论文件过大。');
      const e = JSON.parse(await readFile(file, 'utf8'));
      if (e.id + '.json' !== name) throw new Error('试点讨论文件标识不匹配。');
      const anchor = anchorFor(e, body.pages);
      const turn = { id: e.id, question: e.question, reply: e.answer, state: 'complete', createdAt: e.created, pilotAuthor: e.author,
        sources: [{ ...anchor, kind: 'library', number: 1, document: item.id, title: item.title }] };
      if (await store.mergeCloudTurn(item.id, e.session, anchor, turn)) received++;
    }
    for (const { id } of await store.list(item.id)) {
      const session = await store.read(id);
      for (const turn of session.turns) {
        if (turn.state !== 'complete' || turn.pilotAuthor === 'iphone' || names.has(turn.id + '.json') || !session.anchor.text) continue;
        const e = { version: 1, document: item.id, session: id, id: turn.id, author: 'mac', created: turn.createdAt,
          question: turn.question, answer: turn.reply, page: session.anchor.page, quote: session.anchor.text };
        anchorFor(e, body.pages);
        await publish(folder, turn.id + '.json', e);
        sent++;
      }
    }
    return { received, sent, changed: imported || received > 0,
      message: '已检查试点目录：读入 ' + received + ' 条新讨论，写入 ' + sent + ' 条新讨论。' };
  }
  return () => pending ??= run().finally(() => { pending = undefined; });
}
