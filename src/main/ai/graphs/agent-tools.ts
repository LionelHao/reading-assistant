import { allowedNote } from '../../domain/companion-context.ts';
import { noteBrowser } from '../../application/note-browser.ts';
import { publicQueryGuards } from '../../domain/companion-turn.ts';
import { addSources } from '../../domain/evidence.ts';
import type { prepareHistory, HistoryDependency } from '../../domain/agent-history.ts';
import type { CompanionSources } from '../../domain/companions.ts';
import type { Source } from '../../domain/reading.ts';
import { isSafePublicQuery } from '../../domain/web-intent.ts';
import type { ToolCall, ToolResultMessage } from '../../types.ts';
import {
  agentTools,
  parseToolArguments,
  readingListTool,
  readingSearchTool,
  type ListSource,
  type ToolSpec,
} from '../tools/registry.ts';
import type { DiscussionRun } from './ports.ts';
import { agentAccess } from './agent-access.ts';

type History = Awaited<ReturnType<typeof prepareHistory>>;
type Local = keyof CompanionSources;
interface Reference {
  source: Local;
  id: string;
}
const denied = { status: 'denied' };
const invalid = { status: 'invalid' };
const scopes: Local[] = ['current', 'shelf', 'work', 'viewpoints', 'daily', 'inbox'];

/** References are opaque, turn-local and issued only for records the host returned. */
export function readingTools(
  run: DiscussionRun,
  history: History,
  permissions: CompanionSources,
  validate: () => Promise<void>,
  dependencies: HistoryDependency[],
) {
  const { item, turn, signal, companions, publicWeb } = run;
  const limits = agentAccess(turn.question, run.history, item.id === run.selectionOnlyDocument);
  const approved = companions?.approvedQuery;
  const refs = new Map<string, Reference>();
  const latestDocuments = new Set<string>();
  const queries = new Set<string>();
  const privateContext: string[] = [];
  let deadline: AbortSignal | undefined;
  const available = (source: Local) =>
    (source !== 'current' || !run.noCurrentDocument) &&
    permissions[source] &&
    limits.local(source) &&
    !approved;
  const notes = noteBrowser(
    limits.project ? undefined : run.projects?.browseNotes,
    {
      current: false,
      shelf: false,
      work: available('work'),
      viewpoints: available('viewpoints'),
      daily: available('daily'),
      inbox: available('inbox'),
    },
    signal,
    (key) => {
      if (!dependencies.includes(key)) dependencies.push(key);
    },
  );
  const canReadDiscussions = Boolean(run.pastDiscussions && limits.local('discussions') && !approved);
  function allowedSources(): (Local | 'discussions')[] {
    const sources = scopes.filter(available);
    return canReadDiscussions ? [...sources, 'discussions'] : sources;
  }
  function describe() {
    return Object.fromEntries(allowedSources().map((key) => [key, true]));
  }
  function tools(): ToolSpec[] {
    const result: ToolSpec[] = [];
    const sources = allowedSources();
    if (sources.length && !limits.namesOnly) result.push(readingSearchTool(sources));
    const lists: ListSource[] = [];
    if (available('current') && !limits.namesOnly) lists.push('current');
    if (available('shelf') && !limits.foldersOnly) lists.push('shelf');
    if (available('work') && !limits.namesOnly) lists.push('work');
    if (notes) lists.push('vault');
    if (lists.length) result.push(readingListTool(lists, limits.foldersOnly));
    if (
      !limits.namesOnly &&
      (notes?.canRead() || [...refs.values()].some((entry) => available(entry.source)))
    )
      result.push(agentTools.read);
    if (history.context !== '[]' && !approved && !limits.project && !limits.namesOnly)
      result.push(agentTools.recall);
    if (
      !limits.namesOnly &&
      limits.web &&
      limits.requested &&
      publicWeb &&
      !approved &&
      turn.action !== 'invite' &&
      queries.size < 3
    )
      result.push(agentTools.webSearch);
    return result;
  }
  function ref(source: Local, id: string) {
    for (const [key, value] of refs) if (value.source === source && value.id === id) return key;
    const key = 'r' + (refs.size + 1);
    refs.set(key, { source, id });
    return key;
  }
  function material(hits: Source[], note?: string, projectCount?: number, documentRef?: string) {
    const evidence = addSources(turn, hits).map(
      ({
        kind,
        document,
        path,
        number,
        title,
        text,
        page,
        locator,
        sectionPath,
        retrievedAt,
        publishedAt,
      }) => {
        const project =
          kind === 'project' &&
          path?.startsWith('10-Projects/') &&
          allowedNote(
            { kind, path, title, text },
            { current: false, shelf: false, work: true, daily: false, inbox: false, viewpoints: false },
          )
            ? path.split('/')[1]
            : undefined;
        const key =
          documentRef ??
          (project
            ? ref('work', project)
            : kind === 'library' && document
              ? ref(document === item.id ? 'current' : 'shelf', document)
              : undefined);
        return {
          number,
          kind,
          title,
          text,
          page,
          locator,
          sectionPath,
          retrievedAt,
          publishedAt,
          project,
          ref: key,
        };
      },
    );
    return { status: evidence.length ? 'ok' : note ? 'unavailable' : 'empty', note, projectCount, evidence };
  }

  async function local(source: Local, query: string, list = false, target?: string) {
    if (!available(source)) return denied;
    signal.throwIfAborted();
    if (source === 'shelf' || source === 'current') {
      const current = source === 'current';
      run.progress(current ? '正在查阅当前文档…' : '正在查阅书架…');
      const visible = (id: string) =>
        current ? id === item.id : id !== item.id && (run.portable?.allowsDocument?.(item.id, id) ?? true);
      if (list && current) {
        const body = (await run.loadBody?.()) ?? run.body;
        dependencies.push({ document: item.id });
        const chapters = body.pages && run.chapterStudy?.overview(item.id, body.pages, run.useChapterNotes);
        if (chapters?.length)
          return {
            ...material(chapters.flatMap((c) => c.sources).slice(0, 24)),
            chapters: chapters
              .slice(0, 80)
              .map(({ title, page, summary }) => ({ title, page, summary: summary.slice(0, 2) })),
          };
        if (body.text)
          return material([
            {
              kind: 'library',
              document: item.id,
              title: item.title,
              text: body.text.slice(0, 3200),
              start: 0,
              end: Math.min(body.text.length, 3200),
            },
          ]);
        return material([]);
      }
      const books = current ? undefined : (await run.library.list?.())?.items.filter((b) => visible(b.id));
      if (list) {
        const page = books?.slice(0, 200) ?? [];
        for (const b of page) dependencies.push({ document: b.id });
        return {
          books: page.map((b) => ({ ref: ref('shelf', b.id), title: b.title, kind: b.kind })),
          total: books?.length,
        };
      }
      if (!current && !books && run.portable?.allowsDocument) return denied;
      if (books && (!books.length || (target && !books.some((b) => b.id === target)))) return material([]);
      const only = current ? item.id : target;
      if (only && !visible(only)) return denied;
      signal.throwIfAborted();
      const hits =
        only &&
        (current ? item.kind === 'pdf' : books?.some((b) => b.id === only && b.kind === 'pdf')) &&
        run.shelf.searchBook
          ? (
              await run.shelf.searchBook(only, [{ query }], signal, {
                notes: () => run.chapterStudy?.ready(only) ?? [],
              })
            ).flatMap((group) => group.sources)
          : await run.shelf.search(query, {
              only,
              exclude: current ? undefined : item.id,
              allowedDocuments: books?.map((b) => b.id),
              limit: 7,
              perDocumentLimit: only ? 7 : 3,
              distinctPages: true,
              signal,
            });
      return material(
        hits
          .filter(
            (h) =>
              h.kind === 'library' &&
              h.document &&
              visible(h.document) &&
              (!only || only === h.document) &&
              (!books || books.some((b) => b.id === h.document)),
          )
          .slice(0, 7),
      );
    }
    run.progress(target ? '正在阅读项目文档…' : '正在查阅个人知识库…');
    const chosen = {
      current: false,
      shelf: false,
      work: false,
      viewpoints: false,
      daily: false,
      inbox: false,
      [source]: true,
    };
    const project = limits.project ?? target;
    if (limits.project && target && target !== limits.project) return denied;
    const found = await run.projects.search(
      query || project || '',
      project,
      undefined,
      signal,
      '',
      chosen,
      list && !project,
      {
        allowStale: true,
      },
    );
    const hits = found.hits.filter(
      (h) => allowedNote(h, chosen) && (!project || h.path?.startsWith('10-Projects/' + project + '/')),
    );
    if (limits.project) {
      const result = material(
        hits,
        found.note ? '只查阅指定项目的本地副本，未能核对最新资料，可能过时。' : undefined,
      );
      return list
        ? { ...result, projects: hits.length ? [{ project, ref: ref('work', limits.project) }] : [] }
        : result;
    }
    const result = material(hits, found.note, found.projectCount);
    return list && found.projectIds
      ? { ...result, projects: found.projectIds.map((project) => ({ project, ref: ref('work', project) })) }
      : result;
  }

  function safeQuery(query: string) {
    const guards = publicQueryGuards(item.title, run.anchor.text, run.history, turn, companions);
    for (let i = 1; i <= run.history.length; i++)
      for (const s of history.sources(i)) guards.push(s.text, s.title);
    guards.push(history.context, ...privateContext);
    return isSafePublicQuery(query, guards, turn.question, notes?.privateFields);
  }

  async function web(query: string) {
    if (
      !limits.web ||
      !publicWeb ||
      turn.action === 'invite' ||
      (approved ? query !== approved || turn.action !== 'web' : !limits.requested) ||
      !safeQuery(query) ||
      !(await publicWeb.enabled())
    )
      return denied;
    const key = query.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ');
    if (queries.has(key) || queries.size >= 3) return denied;
    queries.add(key);
    deadline ??= AbortSignal.any([signal, AbortSignal.timeout(45_000)]);
    deadline.throwIfAborted();
    run.progress('正在查阅公开网页…');
    const found = await publicWeb.search(query, deadline);
    return material(found.sources.filter((s) => s.kind === 'web').slice(0, 2), found.note);
  }

  async function lookup(call: ToolCall) {
    switch (call.name) {
      case 'search': {
        const args = parseToolArguments(call, agentTools.search);
        if (!args) return invalid;
        if (limits.namesOnly) return denied;
        if (args.source !== 'discussions') return local(args.source, args.query);
        if (!canReadDiscussions || !run.pastDiscussions) return denied;
        run.progress('正在回看过往讨论…');
        const sourcePolicy = {
          current: permissions.current && limits.pastBook('current'),
          shelf: permissions.shelf && limits.pastBook('shelf'),
          work: available('work'),
          viewpoints: available('viewpoints'),
          daily: available('daily'),
          inbox: available('inbox'),
        };
        return material(await run.pastDiscussions(args.query, sourcePolicy));
      }
      case 'list': {
        const args = parseToolArguments(call, agentTools.list);
        if (!args) return invalid;
        if (args.source === 'vault') {
          if (!notes || (limits.foldersOnly && args.ref)) return denied;
          run.progress(args.ref ? '正在查看知识库文档清单…' : '正在查看知识库目录…');
          const page = await notes.list(args.ref, args.query, args.offset, limits.namesOnly);
          if ('documents' in page && page.documents)
            for (const doc of page.documents)
              if ('ref' in doc && typeof doc.ref === 'string') latestDocuments.add(doc.ref);
          return page;
        }
        if (limits.namesOnly && args.source !== 'shelf') return denied;
        if (args.ref !== undefined || args.offset !== undefined) return invalid;
        return local(args.source, args.query ?? '', true);
      }
      case 'read': {
        const args = parseToolArguments(call, agentTools.read);
        if (args?.ref.startsWith('d')) {
          if (!notes) return denied;
          run.progress('正在查阅选定的知识库文档…');
          const result = await notes.read(args.ref, args.query);
          return 'hits' in result ? material(result.hits, undefined, undefined, args.ref) : result;
        }
        const entry = args && refs.get(args.ref);
        return args && entry ? local(entry.source, args.query, false, entry.id) : invalid;
      }
      case 'recall': {
        const args = parseToolArguments(call, agentTools.recall);
        if (!args) return invalid;
        const record = history.recall(args.round);
        if (!record) return denied;
        run.progress('正在回读本场讨论…');
        const { question, reply } = JSON.parse(record);
        return { ...material(history.sources(args.round)), round: args.round, question, reply };
      }
      case 'webSearch': {
        const args = parseToolArguments(call, agentTools.webSearch);
        return args ? web(args.query) : invalid;
      }
      default:
        return invalid;
    }
  }

  async function execute(call: ToolCall, allowed: ToolSpec[], readOnly = false): Promise<ToolResultMessage> {
    await validate();
    signal.throwIfAborted();
    const start = turn.sources.length;
    const args = readOnly ? parseToolArguments(call, agentTools.read) : null;
    const result =
      (!readOnly || (args && latestDocuments.has(args.ref))) &&
      allowed.some((spec) => spec.name === call.name)
        ? await run.tracing.stage('reading.retrieval', { phase: 'tool', scope: call.name }, async () => {
            try {
              return await lookup(call);
            } catch {
              signal.throwIfAborted();
              return { status: 'unavailable', note: '本次查阅未完成，无法核对最新资料。' };
            }
          })
        : denied;
    signal.throwIfAborted();
    await validate();
    run.tracing.event('reading.retrieval_result', {
      scope: call.name,
      retainedCount: turn.sources.length - start,
    });
    const content = JSON.stringify(result);
    if (call.name !== agentTools.webSearch.name) privateContext.push(content);
    return {
      role: 'toolResult',
      toolName: call.name,
      toolCallId: call.id,
      content,
      isError: 'status' in result && ['invalid', 'denied', 'unavailable'].includes(result.status),
    };
  }
  return { describe, tools, execute, safeQuery, limits, latestDocuments };
}
