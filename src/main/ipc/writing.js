import { z } from 'zod';

export function writingActions(writing) {
  function action(size, fn, optional = false) {
    return async (event, ...args) => {
      if (args.length !== size) throw Error('写作请求参数无效。');
      if (!writing && !optional) throw Error('本机写作暂不可用。');
      try {
        return await fn(event, ...args);
      } catch (error) {
        if (
          error instanceof Error &&
          /^[\p{Script=Han}][\p{Script=Han}，。、「」；！？： ]{1,150}$/u.test(error.message)
        )
          throw Error(error.message, { cause: error });
        throw Error('无法完成这次操作，请检查本机文件或连接。', { cause: error });
      }
    };
  }
  const single = (method) => action(1, (_event, value) => writing[method](value));
  return {
    'writing:list': action(0, () => (writing ? writing.list() : null), true),
    'writing:create': single('create'),
    'writing:get': single('get'),
    'writing:project': single('project'),
    'writing:idea': single('idea'),
    'writing:sources': single('sources'),
    'writing:start-from-viewpoint': single('startFromViewpoint'),
    'writing:edit': single('edit'),
    'writing:change': single('change'),
    'writing:cancel': single('cancel'),
    'writing:preview': action(2, (_event, id, version) => writing.preview(id, version)),
    'writing:publish': single('publish'),
    'writing:cancel-preview': single('cancelPreview'),
    'writing:ask': action(2, async ({ sender }, requestId, input) => {
      if (!z.uuid().safeParse(requestId).success) throw Error('无效的写作请求。');
      const controller = new AbortController();
      const abort = () => controller.abort();
      const events = ['destroyed', 'did-start-loading', 'render-process-gone'];
      for (const event of events) sender.once(event, abort);
      try {
        return await writing.ask(
          input,
          (update) => {
            if (controller.signal.aborted || sender.isDestroyed()) return;
            try {
              sender.send('writing:update', requestId, update);
            } catch (error) {
              abort();
              throw Error('无法完成这次操作，请检查本机文件或连接。', { cause: error });
            }
          },
          controller.signal,
        );
      } finally {
        for (const event of events) sender.removeListener(event, abort);
      }
    }),
  };
}
