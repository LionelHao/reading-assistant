// Only these capabilities are exposed to bundled views. Network credentials
// and the endpoint live in the native host.
export function workspaceAPI(call) {
  const invoke =
    (method) =>
    (...args) =>
      call(method, ...args);
  const active = new Map();
  async function ask(input, onUpdate) {
    const { id } = input;
    if (active.has(id)) throw Error('这篇作品正在生成，请稍后再试。');
    let timer,
      stopped = false,
      interval = 2500;
    function stop() {
      stopped = true;
      clearTimeout(timer);
    }
    async function poll() {
      if (stopped) return;
      let update;
      try {
        update = await call('writing:progress', id);
        interval = 2500;
      } catch {
        // Back off only the read. The original ask owns the result and error.
        interval = Math.min(10000, interval * 2);
      }
      if (stopped) return;
      if (
        update?.state === 'streaming' &&
        typeof update.name === 'string' &&
        typeof update.reply === 'string'
      )
        onUpdate(update);
      if (!stopped) timer = setTimeout(poll, interval);
    }
    active.set(id, stop);
    try {
      if (typeof onUpdate === 'function') timer = setTimeout(poll, interval);
      return await call('writing:ask', input);
    } finally {
      stop();
      active.delete(id);
    }
  }
  function cancel(id) {
    active.get(id)?.();
    return call('writing:cancel', id);
  }
  return {
    highlights: {read: invoke('highlights:read'), change: invoke('highlights:change'), ask: invoke('highlights:ask')},
    vaultOpen: invoke('vault:open'),
    vaultDraft: invoke('vault:draft'),
    vaultPreview: invoke('vault:preview'),
    vaultPublish: invoke('vault:publish'),
    settings: { companions: invoke('settings:companions') },
    sync: { viewpoints: invoke('sync:viewpoints') },
    quality: { read: invoke('quality:read'), change: invoke('quality:change') },
    writing: {
      list: invoke('writing:list'),
      get: invoke('writing:get'),
      create: invoke('writing:create'),
      project: invoke('writing:project'),
      idea: invoke('writing:idea'),
      sources: invoke('writing:sources'),
      startFromViewpoint: invoke('writing:start-from-viewpoint'),
      edit: invoke('writing:edit'),
      change: invoke('writing:change'),
      ask,
      cancel,
      preview: invoke('writing:preview'),
      publish: invoke('writing:publish'),
      cancelPreview: invoke('writing:cancel-preview'),
    },
  };
}
