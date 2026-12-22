import { writingActions } from '../ipc/writing.js';
import { RagError } from '../application/personal-rag.ts';
import { loadConfig } from '../infrastructure/rag-http.ts';
import { createCatalog } from '../infrastructure/rag-catalog.ts';
import { hostWorkspace } from '../infrastructure/workspace-socket.ts';
import { pilot } from '../icloud-pilot.js';

function pick(item, keys) {
  return Object.fromEntries(keys.filter((key) => Object.hasOwn(item, key)).map((key) => [key, item[key]]));
}

function citation(source) {
  return (
    source &&
    pick(source, [
      'number',
      'kind',
      'document',
      'title',
      'text',
      'page',
      'pdfRanges',
      'start',
      'end',
      'sourceStart',
      'sourceEnd',
      'path',
      'url',
      'locator',
      'sectionPath',
      'version',
    ])
  );
}

// Never project working memory, unpublished proposals, lookup traces, private
// profile text or raw exceptions. Agent citations are resolved on tap.
function visible(session) {
  return {
    ...pick(session, ['id', 'document', 'anchor', 'updatedAt']),
    turns: session.turns.map((t) => ({
      ...pick(t, [
        'id',
        'question',
        'reply',
        'state',
        'createdAt',
        'agentVersion',
        'retryOf',
        'retrySpeech',
        'webRequested',
        'action',
        'truncated',
      ]),
      speeches: t.speeches?.map((s) =>
        pick(s, ['id', 'name', 'partnerId', 'phase', 'state', 'text', 'sourceNumbers']),
      ),
      sources: (t.sources ?? []).map((s) =>
        t.agentVersion === 1 ? pick(s, ['number', 'title']) : citation(s),
      ),
    })),
  };
}

export function workspaceActions(services, checkBook) {
  const { discussions, writing, vault, quality, companionSettings, sync } = services;
  const actions = writingActions(writing);
  let preview;
  // Invitations are returned only with the originating request, never on reopen.
  const invitations = new Map();
  const active = new Map();
  async function generation(key, owner, fn) {
    if (active.has(key)) throw new RagError('busy');
    const job = { owner };
    active.set(key, job);
    try {
      return await fn(job);
    } finally {
      active.delete(key);
    }
  }
  async function run(owner, { method, args }, signal) {
    const [first, second, third, fourth] = args;
    switch (method) {
      case 'highlights:read':
        return services.highlights.read(checkBook);
      case 'highlights:change':
        return services.highlights.change(first, owner, checkBook);
      case 'highlights:ask':
        return services.highlights.ask(first, owner, signal, checkBook);
      case 'workspace:status':
        return { ready: true };
      case 'settings:companions': {
        const { profiles, preferences } = await companionSettings.status();
        return {
          profiles: profiles.map((p) => pick(p, ['id', 'name', 'description'])),
          preferences: { defaultId: preferences.defaultId },
        };
      }
      case 'sync:viewpoints':
        return sync.viewpoints().map((v) => pick(v, ['id', 'title', 'documentTitle']));
      case 'vault:open':
        return vault.open(owner);
      case 'vault:draft':
        return vault.draft(owner, first);
      case 'vault:preview':
        return vault.preview(owner, first);
      case 'vault:publish':
        return vault.publish(owner, first);
      case 'quality:read':
        return quality.read(first);
      case 'quality:change':
        return quality.change(first, second);
      case 'writing:progress': {
        const job = active.get('work/' + first);
        return job?.owner === owner ? (job.update ?? null) : null;
      }
      case 'writing:ask':
        if (!writing || typeof first?.id !== 'string') throw new RagError('invalid_request');
        return generation('work/' + first.id, owner, (job) =>
          writing.ask(
            first,
            (update) => {
              job.update = pick(update, ['turnId', 'state', 'reply', 'name']);
            },
            signal,
          ),
        );
      case 'writing:cancel':
        if (active.get('work/' + first)?.owner !== owner) throw new RagError('forbidden');
        break;
      case 'writing:preview': {
        const result = await actions[method](null, ...args);
        preview = { owner, token: result.token };
        return result;
      }
      case 'writing:publish':
      case 'writing:cancel-preview':
        if (preview?.owner !== owner || preview.token !== first) throw new RagError('forbidden');
        preview = undefined;
        break;
      case 'discussion:cancel':
        if (active.get('discussion/' + first)?.owner !== owner) throw new RagError('forbidden');
        return discussions.cancel(first);
    }
    if (method.startsWith('writing:') && Object.hasOwn(actions, method))
      return actions[method](null, ...args);
    const bookOp = method === 'discussion:list' || method === 'discussion:create';
    const current = bookOp ? null : await discussions.get(first, { preserveOffers: true });
    const document = bookOp ? first : current.document;
    const book = await checkBook(document);
    signal.throwIfAborted();
    function present(session) {
      const data = visible(session);
      data.documentTitle = book?.title;
      if (session.proposal) {
        const status = sync.status();
        data.proposal = {
          ...pick(session.proposal, ['id', 'state', 'through']),
          enabled: status.enabled,
          folder: status.viewpointsFolder,
        };
      }
      return data;
    }
    if (method === 'discussion:list') return discussions.list(document);
    if (method === 'discussion:get') return present(current);
    if (method === 'discussion:quality') return quality.read({ document, session: first });
    if (method === 'discussion:rate') return quality.change({ document, session: first }, second);
    if (method === 'discussion:create') return present(await discussions.create(document, second));
    if (method === 'discussion:resolve-citation') return citation(await discussions.resolveCitation(...args));
    if (method === 'discussion:propose') return present(await discussions.propose(first));
    if (method === 'discussion:respond')
      return present(await discussions.respondToProposal(first, second, third));
    const offer = invitations.get(first);
    if (method === 'discussion:dismiss') {
      if (offer?.owner !== owner || offer.id !== second) return false;
      invitations.delete(first);
      return discussions.dismiss(first, second);
    }
    if (method === 'discussion:ask') {
      if (fourth?.accept && (offer?.owner !== owner || offer.id !== fourth.accept))
        throw new RagError('forbidden');
      invitations.delete(first);
      const result = await generation('discussion/' + first, owner, () =>
        discussions.ask(first, second, third ?? undefined, () => {}, signal, fourth ?? undefined),
      );
      await checkBook(document);
      signal.throwIfAborted();
      const shown = present(result);
      const last = result.turns.at(-1);
      if (last?.suggestion) {
        if (invitations.size >= 128) invitations.delete(invitations.keys().next().value);
        invitations.set(first, { id: last.id, owner });
        shown.turns.at(-1).suggestion = pick(last.suggestion, ['kind', 'partnerId', 'query', 'reason']);
      }
      return shown;
    }
    throw new RagError('invalid_request');
  }
  return async (owner, call, signal) => {
    try {
      const value = await run(owner, call, signal);
      return { value: value ?? null };
    } catch (error) {
      const message =
        error instanceof Error &&
        /^[\p{Script=Han}][\p{Script=Han}，。、「」；！？： ]{1,150}$/u.test(error.message)
          ? error.message
          : error instanceof RagError && error.code === 'busy'
            ? '正在生成，请稍后重试。'
            : error instanceof RagError && error.code === 'forbidden'
              ? '资料或会话已变化，请重新打开。'
              : '操作未能完成，请检查 Mac 上的资料和连接。';
      return { message };
    }
  };
}

export async function connectWorkspace(file, home, services) {
  async function settings() {
    const data = await loadConfig(file);
    if (data.home !== home) throw new RagError('forbidden');
    return data;
  }
  const initial = await settings();
  if (!initial.devices.some((d) => d.personal)) return;
  const catalog = createCatalog(home, initial.cloudRoot, pilot.document);
  const checkBook = async (document) => {
    const { books } = await catalog.load({ documents: [document] });
    const book = books.find((b) => b.id === document);
    if (!book) throw new RagError('forbidden');
    return book;
  };
  // The highlights panel can contain many books. Use one current catalogue
  // per read, without retaining a permission decision between requests.
  checkBook.allowed = async (documents) => {
    const { books } = await catalog.load({ documents });
    return new Set(books.map((book) => book.id));
  };
  return hostWorkspace(
    file,
    async () => {
      const data = await settings();
      if (data.cloudRoot !== initial.cloudRoot) throw new RagError('forbidden');
      return data.devices;
    },
    workspaceActions(services, checkBook),
  );
}
