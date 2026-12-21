/** A preview belongs to this top-level frame. The renderer cannot change the file on confirmation. */
export function vaultActions(vault) {
  function action(method, size) {
    return (event, ...args) => {
      const frame = event.senderFrame;
      if (args.length !== size || frame !== event.sender.mainFrame) throw new Error('无效的知识库请求。');
      return vault[method](event.sender.id + '/' + frame.processId + '/' + frame.routingId, ...args);
    };
  }
  return {
    'vault:open': action('open', 0),
    'vault:draft': action('draft', 1),
    'vault:preview': action('preview', 1),
    'vault:publish': action('publish', 1),
  };
}
