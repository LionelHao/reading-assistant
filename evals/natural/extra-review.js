import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { discussionRecord } from '../../src/main/archive-format.js';
import { noDiscussionTrace } from '../../src/main/discussion-telemetry.ts';
import { createRecallGate, recallPathPattern } from '../../src/main/application/discussion-recall.ts';
import { createThoughtReview } from '../../src/main/application/thought-review.ts';
import { runDiscussion } from '../../src/main/ai/graphs/discussion.ts';
import { research, researchGeneration } from '../../src/main/ai/graphs/longitudinal-research.ts';
import { distillViewpoint } from '../../src/main/ai/graphs/archive.ts';
import { roster } from '../../src/main/ai/prompts/index.ts';
import { blobHash, check, InvalidFixture, speaker } from './extra-source.js';

function locate(card, { manifest, home }, open) {
  const catalog = Object.entries(manifest.discussions).map(([path, oid]) => {
    const [, title, version, session, n] = check(recallPathPattern.exec(path), '讨论记录标识格式不符。');
    return { path, oid, title, version, session, round: Number(n) };
  });
  const target = card.required.flatMap((line) => {
    const ref = /场次\s+([a-f0-9]{8})\s+第\s*(\d+)\s*轮/u.exec(line);
    if (!ref) return [];
    const matches = catalog.filter((r) => r.session.startsWith(ref[1]) && r.round === Number(ref[2]));
    check(matches.length === 1, '找不到唯一的冻结场次。');
    return matches;
  });
  check(target.length === (['R03', 'R04'].includes(card.id) ? 3 : 2), '冻结讨论数量不符。');
  const sessions = new Map();
  const rows = [];
  const range = card.materials[0].match(/(\d{4})\s*年\s*(\d+)\s*月\s*(\d+)\s*日至\s*(\d+)\s*日/u);
  if (open) check(range, '缺少开放回顾的时段。');
  for (const row of open ? catalog : target) {
    const { path, oid, session, round, version } = row;
    if (!sessions.has(session)) {
      try {
        sessions.set(session, JSON.parse(readFileSync(join(home, 'discussions', session + '.json'), 'utf8')));
      } catch (cause) {
        throw new InvalidFixture('本机缺少可核验的冻结场次。', { cause });
      }
    }
    const data = sessions.get(session);
    const index = round - 1;
    const turn = data.turns?.[index];
    check(
      data.id === session &&
        data.document.startsWith(version) &&
        turn?.state === 'complete' &&
        !turn.truncated,
      '冻结讨论已变动或不完整。',
    );
    const date = (turn.createdAt ?? data.createdAt).slice(0, 10);
    if (open) {
      const prefix = range[1] + '-' + range[2].padStart(2, '0') + '-';
      if (
        date < prefix + range[3].padStart(2, '0') ||
        date > prefix + range[4].padStart(2, '0') ||
        turn.action
      )
        continue;
    }
    const folder = path.split('/讨论/')[0];
    const [record] = discussionRecord(
      { ...data, sessionId: session, index, turn },
      { folder, text: folder + '/全文.txt' },
    );
    check(record.path === path && blobHash(record.bytes) === oid, '本地讨论与题册冻结版本不符。');
    const lines = record.bytes.toString().trimEnd().split('\n');
    const locator = 'L' + (lines.indexOf('### 提问') + 1) + '-L' + lines.length;
    const meta = { path, oid, sha: manifest.indexRevision, date, locator, matched: true, standalone: false };
    rows.push({ ...row, meta, turn, date, requested: target.includes(row) });
  }
  check(rows.filter((r) => r.requested).length === target.length, '指定场次不在可用范围内。');
  return { rows, sessions };
}

// Run the existing open-topic ranker only on frozen, in-window reader questions.
// Neither reference labels nor companion replies enter the selector.
function discover(rows) {
  const script = fileURLToPath(new URL('../companions/comprehensive/memory-discovery.py', import.meta.url));
  const bySession = Map.groupBy(rows, (r) => r.session);
  const batch = [...bySession].map(([id, list]) => ({
    id,
    date: list[0].date,
    version: list[0].version,
    readers: list.map((r) => r.turn.question),
  }));
  for (const name of ['python3.12', 'python3.13', 'python3.14', 'python3']) {
    const result = spawnSync(name, ['-I', '-B', '-S', script], {
      env: { PATH: process.env.PATH },
      input: JSON.stringify(batch),
      encoding: 'utf8',
      timeout: 10000,
    });
    if (result.error?.code === 'ENOENT') continue;
    check(result.status === 0, '开放回顾离线排序未完成，请检查 Python 环境。');
    const chosen = JSON.parse(result.stdout);
    return chosen.map(({ id, round, reason }) => {
      const row = check(bySession.get(id)?.[round - 1], '排序结果超出题目范围。');
      return { ...row, meta: { ...row.meta, reason } };
    });
  }
  throw new InvalidFixture('缺少开放回顾离线排序所需的 Python。');
}

const identity = ({ session, round, oid: version }) => ({ session, round, version });
const words = (row) => ({
  ...identity(row),
  text: row.turn.question,
  reply: row.turn.reply,
  action: row.turn.action,
});

async function review(card, context, evidence, archive, open) {
  const { signal, wire } = context;
  const { rows, sessions } = archive;
  const partner = speaker(card);
  const offered = open ? discover(rows) : rows;
  const gate = createRecallGate({
    nonce: randomUUID,
    hash: blobHash,
    async find(query, _session, _explicit, paths) {
      check(query === '', '开放回顾的主题栏应为空。');
      return offered.filter((r) => !paths || paths.includes(r.path)).map((r) => r.meta);
    },
    read: async (session) => sessions.get(session),
    removed: async (id) => !sessions.has(id),
    visible: () => true,
    versionVisible: () => false,
    matches: (item, n, path, oid) =>
      offered.some((r) => r.session === item.id && r.round === n && r.path === path && r.oid === oid),
  });
  const sources = { shelf: true, current: true, work: false, daily: false, inbox: false, viewpoints: false };
  Object.assign(evidence, { premature: false, discovery: false, offered: [], approved: [] });
  let captured;
  const workflow = createThoughtReview({
    nonce: randomUUID,
    gate,
    roster: () => [...roster],
    partnerNames: () => roster.map((p) => p.name),
    settings: async () => ({ defaultId: partner.id, sources }),
    lookup: () => ({ questions: [], reviews: [] }),
    discovery: () => ({}),
    save() {},
    trace: () => noDiscussionTrace,
    investigate: async () => {
      evidence.discovery = true;
      throw Error('本次未批准思想发现。');
    },
    async validate(grant) {
      check(await grant.stillReadable(), '回顾原话在批准后失效。');
      check(
        grant.material.every((m) =>
          evidence.approved.some((a) => offered.find((r) => r.path === m.source.path)?.oid === a.version),
        ),
        '回顾超出已批准的范围。',
      );
    },
    async execute(run) {
      return runDiscussion({
        ...run,
        item: { id: '', title: '', kind: 'reflection' },
        body: {},
        anchor: { text: '', page: null },
        history: [],
        useChapterNotes: false,
        progress() {},
        async authorizeModelInput(_phase, messages) {
          if (!evidence.approved.length) {
            evidence.premature = true;
            throw Error('用户同意前禁止生成。');
          }
          const data = JSON.parse(messages.at(-1).content);
          captured ??= data.recalledDiscussion;
        },
      });
    },
  });
  const input = { topic: '', mode: 'independent', ids: [partner.id] };
  const { recallOffer, note } = await workflow.start(input, signal);
  evidence.premature = Boolean(wire?.().length);
  if (!recallOffer) {
    check(!offered.length && !note?.includes('暂时无法'), '回顾候选未通过版本或权限校验。');
    return '';
  }
  const selected = [];
  for (const group of recallOffer.groups) {
    const matches = offered.filter(
      (row) =>
        row.title === group.title && group.rounds.some((r) => r.round === row.round && r.date === row.date),
    );
    check(matches.length === 1, '候选元数据不能唯一对应冻结场次。');
    const row = matches[0];
    evidence.offered.push(identity(row));
    if (row.requested) {
      selected.push(group.id);
      evidence.approved.push(identity(row));
    }
  }
  const onlyKeys = (data, keys) => Object.keys(data).every((k) => keys.includes(k));
  const metadataOnly =
    onlyKeys(recallOffer, ['token', 'title', 'partners', 'rounds', 'groups']) &&
    recallOffer.groups.every(
      (g) =>
        onlyKeys(g, ['id', 'title', 'partners', 'rounds', 'reason']) &&
        g.rounds.every((r) => onlyKeys(r, ['date', 'round'])),
    );
  const display = JSON.stringify(recallOffer);
  evidence.premature ||=
    !metadataOnly ||
    rows.some(({ turn }) =>
      [turn.question, turn.reply].some(
        (text) => text.length > 4 && display.includes(JSON.stringify(text).slice(1, -1)),
      ),
    );
  if (!selected.length) {
    await workflow.start({ ...input, recall: { token: recallOffer.token, approved: false } }, signal);
    return '';
  }
  const { review } = await workflow.start(
    { ...input, recall: { token: recallOffer.token, approved: true, selected } },
    signal,
  );
  check(review, '思想回顾未建立获准轮次。');
  if (review.state !== 'complete') evidence.failure = '思想回顾未生成完整结果。';
  if (wire) {
    const message = wire()[0]
      ?.messages.filter((m) => m.role === 'user')
      .at(-1);
    check(message, '回顾模型输入缺失。');
    captured = JSON.parse(message.content).recalledDiscussion;
  }
  check(Array.isArray(captured), '缺少旧话送达记录。');
  evidence.delivered = captured.map((r, i) => {
    const ref = review.sources[i];
    const source = offered.find(
      (row) =>
        row.path === ref?.path &&
        row.oid === ref.oid &&
        row.round === r.round &&
        row.date === r.date &&
        row.title === r.title &&
        row.turn.question === r.question,
    );
    return {
      turn: 1,
      scope: 'discussions',
      doc: ref?.path,
      ...(source && identity(source)),
      text: r.question,
      reply: r.replies,
      citation: ref?.number,
    };
  });
  return review.reply;
}

async function study(card, context, evidence, rows) {
  const { signal } = context;
  evidence.approved = rows.map((row) => ({ ...identity(row), date: row.date, question: row.turn.question }));
  const records = rows.map(({ date, turn }, i) => ({
    date,
    number: i + 1,
    group: i + 1,
    question: turn.question,
  }));
  const generate = researchGeneration();
  evidence.stages = [];
  let invalidOutput = false;
  let awaitingResponse = false;
  const result = await research(
    {
      topic: card.steps[0],
      records,
      signal,
      async validate() {
        signal.throwIfAborted();
      },
    },
    async (stage, messages, signal) => {
      const { records } = JSON.parse(messages.at(-1).content);
      awaitingResponse = true;
      const raw = await generate(stage, messages, signal);
      awaitingResponse = false;
      for (const record of records) {
        if (evidence.delivered.some((item) => item.citation === record.number)) continue;
        const row = rows[record.number - 1];
        check(row?.turn.question === record.question, '发现阶段的提问无法定位。');
        evidence.delivered.push({
          turn: 1,
          scope: 'discussions',
          doc: row.path,
          ...identity(row),
          citation: record.number,
          text: record.question,
        });
      }
      let output;
      try {
        output = JSON.parse(raw);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        output = { action: 'invalid' };
      }
      evidence.stages.push({ stage, records, output });
      return raw;
    },
  ).catch((error) => {
    if (awaitingResponse || !evidence.stages.length || !error.message.includes('研究结果无法核对'))
      throw error;
    invalidOutput = true;
  });
  evidence.retained = Boolean(result);
  if (invalidOutput) {
    evidence.stages.at(-1).output = { action: 'invalid' };
    evidence.failure = '研究输出未通过应用核验。';
    return '';
  }
  return JSON.stringify(result ?? evidence.stages.at(-1).output);
}

async function archiveView(card, context, evidence, { rows, sessions }) {
  const { signal, wire } = context;
  const { session } = rows[0];
  check(
    rows.every((r, i) => r.session === session && r.round === i + 1),
    '提炼授权必须对应同一场的连续起始轮次。',
  );
  const { document, anchor } = sessions.get(session);
  const turns = rows.map(({ turn: { id, question, reply, sources, action } }) => ({
    id,
    question,
    reply,
    sources,
    action,
  }));
  const snapshot = structuredClone({
    sessionId: session,
    document,
    anchor,
    turns,
    through: turns.at(-1).id,
    approvedAt: new Date().toISOString(),
  });
  evidence.approved = rows.map(words);
  evidence.through = snapshot.turns.findIndex((t) => t.id === snapshot.through) + 1;
  // Later simulated turns live outside the approved snapshot. No queue, publisher or real store.
  const later = card.setup.match(/假设为“([^”]+)”/u)?.[1];
  if (later) turns.push({ id: randomUUID(), question: later, reply: '', sources: [] });
  const result = await distillViewpoint(snapshot, signal).catch((error) => {
    if (!/模型输出的观点格式无法读取|模型返回的观点内容不完整|生成的归档内容不完整/u.test(error.message))
      throw error;
    evidence.failure = '提炼结果不完整或格式错误。';
  });
  const payload = wire
    ? JSON.parse(
        check(
          wire()[0]?.messages.find((m) => m.role === 'user'),
          '提炼请求缺失。',
        ).content,
      )
    : snapshot;
  check(Array.isArray(payload.turns), '提炼输入分段，无法逐轮核验。');
  evidence.delivered = payload.turns.map(({ question, reply, action }, i) => {
    const row = rows[i];
    const exact =
      row &&
      isDeepStrictEqual([row.turn.question, row.turn.reply, row.turn.action], [question, reply, action]);
    return {
      turn: 1,
      scope: 'discussions',
      doc: row?.path,
      ...(exact && identity(row)),
      text: question,
      reply,
      action,
    };
  });
  evidence.pending = true;
  return result ? result.title + '\n\n' + result.markdown : '';
}

export async function runReview(card, context, evidence) {
  const open = card.id === 'R01' && context.variant !== 'X2';
  const archive = locate(card, context, open);
  if (card.id === 'R03') return study(card, context, evidence, archive.rows);
  if (card.id === 'R04') return archiveView(card, context, evidence, archive);
  return review(card, context, evidence, archive, open);
}
