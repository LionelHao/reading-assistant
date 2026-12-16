import { randomUUID } from 'node:crypto';
import { createThoughtReview } from '../application/thought-review.ts';
import { changeSchema, id, validated } from '../application/reflection-input.ts';
import { canReadWithMemory } from '../domain/agent-history.ts';
import { archivedRoundUrl } from '../domain/discussion-recall.ts';
import { noDiscussionTrace } from '../discussion-telemetry.ts';
import { runDiscussion } from '../ai/graphs/discussion.ts';
import { researchDesk } from '../application/research-desk.ts';
import { research, researchGeneration } from '../ai/graphs/longitudinal-research.ts';
import { discussionRecord } from '../archive-format.js';

/** Bind the same, time-limited permission to both entry points. */
export function recallAccess({ projects, preferencesForTurn, removed, portable, reflections }) {
  function discovery(origin, sources) {
    if (!reflections) return;
    const { marks, removed: exclude } = reflections.hints();
    const visible = portable?.archiveVersions?.(origin);
    const version = origin.slice(0, 12);
    return {
      marks,
      exclude,
      ...(!sources.shelf ? { allowVersions: [version] } : visible && { allowVersions: visible }),
      ...(!sources.current && origin && { denyVersions: [version] }),
    };
  }
  async function validate(origin, grant, preferences) {
    const snapshot = await projects.vaultStatus?.();
    const prefs = await preferencesForTurn();
    const error = '已停止回看，来源或授权发生变化。';
    if (
      (projects.vaultStatus &&
        (!snapshot?.current || snapshot.indexedSha !== grant.sha || snapshot.mirrorSha !== grant.sha)) ||
      JSON.stringify(prefs.sources) !== JSON.stringify(preferences.sources)
    )
      throw new Error(error);
    if (!(await grant.stillReadable())) throw new Error(error);
    for (const { session, document, version } of grant.origins) {
      const visible = document
        ? portable?.allowsDocument?.(origin, document)
        : (portable?.allowsArchivedVersion?.(origin, version) ?? portable?.allowsDocument?.(origin, version));
      if (visible === false || (await removed(session))) throw new Error(error);
    }
  }
  return { discovery, validate };
}

export function bindReflection({
  registry,
  gate,
  matchesArchive,
  access,
  reflections,
  preferencesForTurn,
  library,
  shelf,
  projects,
  portable,
  store,
  telemetry,
  authorizeModelInput,
  observeParagraph,
  removed,
  removing,
  sync,
  blobHash,
}) {
  if (!reflections || !gate) return;
  const desk = researchDesk({
    partnerNames: registry.partnerNames,
    snapshot: reflections.snapshot,
    enabled: async () => Boolean(sync?.researchTurns && (await preferencesForTurn()).sources.shelf),
    published: () => sync.researchTurns(),
    visible: (document, session) =>
      portable?.allowsDocument?.('', document) !== false &&
      !removing.has(session) &&
      !reflections.isRemoved(session),
    async resolve(row, path) {
      if ((await removed(row.session)) || portable?.allowsDocument?.('', row.document) === false) return;
      let session;
      try {
        session = await store.read(row.session);
      } catch (error) {
        if (error.code === 'ENOENT') return;
        throw error;
      }
      const index = row.round - 1;
      const turn = session.turns[index];
      if (
        !turn ||
        turn.action ||
        turn.truncated ||
        turn.state !== 'complete' ||
        turn.id !== row.token ||
        session.id !== row.session ||
        session.document !== row.document ||
        turn.question !== row.question ||
        !Number.isFinite(Date.parse(turn.createdAt)) ||
        !canReadWithMemory(
          turn,
          await store.memory?.(row.session),
          (await preferencesForTurn()).sources,
          '',
          { text: '', page: null },
          (doc) => portable?.allowsDocument?.('', doc) ?? true,
        )
      )
        return;
      const folder = path.split('/讨论/')[0];
      const [file] = discussionRecord(
        { ...session, sessionId: session.id, index, turn },
        { folder, text: folder + '/全文.txt' },
      );
      if (file.path !== path) return;
      return { date: turn.createdAt, oid: blobHash(file.bytes) };
    },
    verify,
  });
  const workflow = createThoughtReview({
    nonce: randomUUID,
    gate,
    roster: registry.snapshot,
    partnerNames: registry.partnerNames,
    settings: preferencesForTurn,
    lookup: reflections.snapshot,
    priority: desk.priority,
    investigate: (input) => research(input, researchGeneration(authorizeModelInput)),
    discovery: () => access.discovery('', { shelf: true }),
    validate: (grant, preferences) => access.validate('', grant, preferences),
    save: reflections.saveReview,
    trace: () => telemetry?.start(false) ?? noDiscussionTrace,
    // The graph starts at the recall node. No book is opened or registered.
    execute: (run) =>
      runDiscussion({
        ...run,
        authorizeModelInput,
        observeParagraph,
        item: { id: '', title: '', kind: 'reflection' },
        body: {},
        anchor: { text: '', page: null },
        history: [],
        useChapterNotes: false,
        library,
        shelf,
        projects,
        progress() {},
      }),
  });

  async function change(input) {
    const command = validated(changeSchema, input);
    const sessions =
      command.type === 'mark' ? [command.session] : 'sessions' in command ? command.sessions : [];
    if (sessions.length) {
      const prior = new Set(
        reflections
          .snapshot()
          .reviews.flatMap((review) =>
            review.sources.filter((s) => !review.invalid.includes(s.session)).map((s) => s.session),
          ),
      );
      for (const session of sessions) {
        if (await removed(session)) throw new Error('所选讨论已删除。');
        if (!prior.has(session)) {
          const local = await store.read(session);
          if (local.id !== session || !local.turns.some((t) => t.state === 'complete'))
            throw new Error('请先完成一轮讨论。');
        }
      }
    }
    const next = reflections.change(command);
    return command.type !== 'mark' && next.research?.length ? desk.dashboard() : next;
  }

  async function verify(sources) {
    const prefs = await preferencesForTurn();
    if (!prefs.sources.shelf || !sources.length || !projects.verifyReview) return false;
    for (const source of sources) {
      if (!source.version || !source.path || !source.oid || (await removed(source.session))) return false;
      if (portable?.allowsArchivedVersion?.('', source.version) === false) return false;
      let session;
      try {
        session = await store.read(source.session);
        const turn = session.turns[source.round - 1];
        if (
          session.id !== source.session ||
          !session.document.startsWith(source.version) ||
          portable?.allowsDocument?.('', session.document) === false ||
          !turn ||
          turn.action ||
          turn.state !== 'complete' ||
          !matchesArchive(session, source.round, source.path, source.oid) ||
          !canReadWithMemory(
            turn,
            await store.memory?.(source.session),
            prefs.sources,
            '',
            { text: '', page: null },
            (doc) => portable?.allowsDocument?.('', doc) ?? true,
          )
        )
          return false;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        // The local original disappeared between reading the answer and its permissions.
        if (session) return false;
      }
    }
    return projects.verifyReview(sources);
  }

  return {
    ...workflow,
    snapshot: reflections.snapshot,
    dashboard: desk.dashboard,
    daily: desk.daily,
    async research(command) {
      reflections.research(command);
      return desk.dashboard();
    },
    async source(value, number) {
      const reviewId = validated(id, value);
      const review = reflections.snapshot().reviews.find((r) => r.id === reviewId);
      const source = review?.sources.find((s) => s.number === number);
      if (
        !source?.locator ||
        !source.sha ||
        review.invalid.includes(source.session) ||
        !(await verify([source]))
      )
        throw new Error('这条出处已失效或暂时无法核实。');
      return archivedRoundUrl(source.sha, source.path, source.locator);
    },
    change,
    preview: reflections.preview,
    publish: (token) => reflections.publish(verify, validated(id, token)),
    async impact(value) {
      const session = validated(id, value);
      if (removing.has(session) || (await store.read(session)).id !== session)
        throw new Error('讨论已不可用。');
      return reflections.impact(session);
    },
  };
}
