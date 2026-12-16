// Executed in the production sandbox by check-electron-main.js with synthetic data only.
export async function checkQualityWindow(api, { owner, marker, compact }) {
  const doc = globalThis.document;
  const find = (selector) => doc.querySelector(selector);
  async function until(condition) {
    const deadline = Date.now() + 5000;
    while (!condition()) {
      if (Date.now() > deadline)
        throw new Error(
          '质量标注未就绪。' + find('#quality-status').textContent + find('#quality-error').textContent,
        );
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  const history = find('#discussion-history');
  if (!compact) {
    if (!find('#quality-mode').hidden) throw new Error('全文讨论不应显示质量标注');
    history.value = owner.session;
    history.dispatchEvent(new Event('change'));
    await until(() => !find('#quality-mode').hidden);
    find('#discussion-question').value = '还想问的下一句';
  }
  if (find('#quality-mode').getAttribute('aria-checked') !== 'false') throw new Error('标注默认应关闭');
  find('#quality-mode').click();
  await until(() => find('.quality-rate'));
  find('.quality-rate').click();
  const dialog = find('#quality-dialog');
  const box = dialog.getBoundingClientRect();
  const button = find('#quality-save').getBoundingClientRect();
  const panel = find('#discussion-panel').getBoundingClientRect();
  if (
    !dialog.open ||
    !box.width ||
    box.left < 0 ||
    box.top < 0 ||
    button.bottom > innerHeight ||
    box.right > innerWidth ||
    (!compact && box.right > panel.left)
  )
    throw new Error('质量标注窗口位置异常');
  if (compact) {
    if (find('#discussion-messages').clientHeight < 160) throw new Error('小窗口的标注挤占了回复区');
    if (find('#quality-note').value !== marker) throw new Error('重开标注未恢复说明');
    dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
    if (dialog.open) throw new Error('无法关闭标注');
    return find('#quality-result').textContent;
  }
  find('.quality-scale button').click();
  find('.quality-chips button').click();
  find('#quality-note').value = marker;
  find('#quality-note').dispatchEvent(new Event('input'));
  find('#quality-save').click();
  await until(() => !dialog.open);
  find('#quality-all').click();
  find('.quality-scale button:last-child').click();
  find('#quality-save').click();
  await until(() => !dialog.open);
  find('#quality-preview').click();
  const preview = dialog.textContent;
  find('#quality-return').click();
  find('#quality-mode').click();
  return {
    preview,
    labels: (await api.quality.read(owner)).entries.map((entry) => entry.rating),
    draft: find('#discussion-question').value,
    hidden: !find('.quality-rate') && find('#quality-overview').hidden,
  };
}
