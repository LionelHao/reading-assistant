import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as pause } from 'node:timers/promises';

const modes = ['keyword', 'hybrid'];
const clock = () => performance.timeOrigin + performance.now();
const round = (n) => Math.round(n * 100) / 100;
function stats(values) {
  const rows = values.toSorted((a, b) => a - b);
  assert(rows.length > 0);
  const percentile = (p) => round(rows[Math.ceil(p * rows.length) - 1]);
  return { n: rows.length, p50: percentile(0.5), p95: percentile(0.95), max: percentile(1) };
}

function summarize({ samples, frames, pages, columns, effect, focusEvents }, pairs = []) {
  const result = {
    pages,
    columns,
    effect,
    simulatedFocusEvents: focusEvents,
    clickToSettledMs: stats(samples.map(({ start, end }) => end - start)),
    frameIntervalMs: stats(frames),
    intervalsOver50ms: frames.filter((n) => n > 50).length,
    pageOffsets: samples.map(({ page }) => page),
  };
  if (!pairs.length) return result;
  const overlapping = (turn, request) => turn.start < request.end && turn.end > request.start;
  const covered = samples.filter(
    (turn) => turn.state === 'indexing' && pairs.some((pair) => pair.every((r) => overlapping(turn, r))),
  );
  assert(covered.length > 0);
  assert(covered.at(-1).indexed > covered[0].indexed);
  const http = Object.fromEntries(
    modes.map((mode, i) => {
      const live = pairs.map((pair) => pair[i]).filter((r) => samples.some((turn) => overlapping(turn, r)));
      return [
        mode,
        {
          responseMs: stats(live.map(({ start, end }) => end - start)),
          serverMs: stats(live.map((r) => r.serverMs)),
          authorizedHits: live.reduce((sum, r) => sum + r.count, 0),
        },
      ];
    }),
  );
  return {
    ...result,
    indexedDuringTurns: samples.map((s) => s.indexed),
    turnsWithUpdateAndBothRequests: covered.length,
    http,
  };
}

export async function runRagLoad(root, electron) {
  const read = async (name) => JSON.parse(await readFile(join(root, name), 'utf8'));
  async function wait(name) {
    while (!existsSync(join(root, name))) {
      if (electron.exitCode !== null || electron.signalCode) throw Error('Electron exited before ' + name);
      await pause(15);
    }
  }
  await wait('ready.json');
  const documents = await read('ready.json');
  const home = join(root, 'userData');
  const cloudRoot = join(root, 'home/Library/Mobile Documents/com~apple~CloudDocs/阅读助理同步试点');
  const tokens = modes.map(() => randomBytes(32).toString('base64url'));
  const devices = modes.map((id, i) => ({
    id,
    tokenHash: createHash('sha256').update(tokens[i]).digest('hex'),
    documents,
    projects: [],
  }));
  const file = join(root, 'server.json');
  await writeFile(file, JSON.stringify({ home, cloudRoot, projectRoot: home, devices, port: 0 }), {
    flag: 'wx',
    mode: 0o600,
  });
  const app = join(root, 'app');
  const service = fork(join(app, 'scripts/fixtures/rag-electron-service.js'), [file], {
    cwd: app,
    env: { HOME: join(root, 'home'), TMPDIR: join(root, 'tmp'), DEVBRAIN_RAG_ENABLED: '0' },
  });
  const exit = new Promise((resolve) => service.once('exit', resolve));
  try {
    const origin = await new Promise((resolve, reject) => {
      service.once('message', resolve);
      service.once('error', reject);
      service.once('exit', () => reject(Error('Service failed to launch')));
    });
    assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/u);
    const query = async (index) =>
      Promise.all(
        modes.map(async (mode, i) => {
          const requestId = randomUUID();
          const start = clock();
          const response = await fetch(origin + '/v1/search', {
            method: 'POST',
            redirect: 'error',
            headers: { authorization: 'Bearer ' + tokens[i], 'content-type': 'application/json' },
            body: JSON.stringify({
              requestId,
              query: 'probe' + index,
              mode,
              scope: 'shelf',
              currentDocument: documents[0],
            }),
          });
          const answer = await response.json();
          const end = clock();
          assert.equal(response.status, 200, answer.error?.code);
          assert.equal(answer.requestId, requestId);
          assert.deepEqual(answer.degraded, []);
          assert(answer.evidence.length > 0);
          for (const hit of answer.evidence) {
            assert(documents.includes(hit.document));
            assert.equal(hit.method, mode);
            assert(!hit.text.includes('excluded passage'));
          }
          return { start, end, serverMs: answer.elapsedMs, count: answer.evidence.length };
        }),
      );
    const first = await query(47);
    await writeFile(join(root, 'connected'), '');
    await wait('turning');
    const pairs = [];
    while (!existsSync(join(root, 'turned')) && pairs.length < 48) {
      const next = performance.now() + 350;
      pairs.push(await query(pairs.length));
      await pause(Math.max(0, next - performance.now()));
    }
    await wait('window.json');
    const { baseline, loaded, ...run } = await read('window.json');
    const db = new DatabaseSync(join(home, 'indexes/shelf.sqlite3'), { readOnly: true });
    try {
      assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
      assert.deepEqual(
        db
          .prepare('PRAGMA integrity_check')
          .all()
          .map((r) => r.integrity_check),
        ['ok'],
      );
      assert.equal(db.prepare('SELECT count(vector) AS n FROM snippets').get().n, run.final);
    } finally {
      db.close();
    }
    const underLoad = summarize(loaded, pairs);
    assert.deepEqual(
      underLoad.pageOffsets,
      baseline.samples.map((s) => s.page),
    );
    return {
      ...run,
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      command: 'node scripts/check-electron.js --rag-load',
      setup:
        'Synthetic TXT, sandboxed Electron, separate Node service and HTTP client, loopback only. Mock 1024-D vectors. No generation or real models.',
      timing:
        '20 two-page advances per phase. rAF timestamp intervals and click to first settled frame. Concurrent requests every 350 ms. Only HTTP responses overlapping turns enter the percentiles. Nearest rank.',
      journalMode: 'wal',
      integrityCheck: 'ok',
      firstHttpMs: Object.fromEntries(modes.map((name, i) => [name, round(first[i].end - first[i].start)])),
      baseline: summarize(baseline),
      underLoad,
    };
  } finally {
    if (service.connected) service.disconnect();
    const code = await exit;
    assert.equal(code, 0);
  }
}
