// Executed through the sandboxed renderer with the production preload and a disposable home.
export async function checkCompanionWindow(api, stage) {
  const find = (selector) => document.querySelector(selector);
  const field = (name) => find('#companion-' + name);
  async function until(check) {
    const deadline = Date.now() + 4000;
    while (!check()) {
      if (Date.now() >= deadline)
        throw Error('伙伴管理检查超时 ' + stage + ' ' + check + ' ' + field('editor-status').textContent);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  function input(id, text) {
    field(id).value = text;
    field(id).dispatchEvent(new Event('input', { bubbles: true }));
  }
  if (stage === 'create') {
    find('[data-open-settings]').click();
    await until(() => !find('#settings-manage-companions').disabled);
    find('#settings-manage-companions').click();
    await until(() => field('editor').open && field('name').value && !field('editor-fields').disabled);
    field('new').click();
    input('name', '望舒');
    input('description', '留意人物没说出口的话，把猜想和原文分开。');
    input(
      'soul',
      '## 读到沉默时\n先看谁在场，谁刚刚离开。用一句话说出你读到的迟疑。\n\n## 什么会让我改口\n- 分清**原文写明的事**和自己的猜测。\n- 找到另一种解释同一处停顿的可能。\n- 后文出现直接证据时，说明哪一步需要重想。',
    );
    field('save').click();
    await until(() => field('editor-status').textContent.includes('已保存在本机'));
    const { profiles } = await api.settings.companions();
    const last = profiles.at(-1);
    return [profiles.length, last.name, last.invite, 'soul' in last];
  }
  if (stage === 'preview') {
    field('preview-toggle').click();
    return field('preview').querySelector('strong')?.textContent;
  }
  if (stage === 'compact') {
    await until(() => innerWidth <= 640);
    const dialog = field('editor').getBoundingClientRect();
    const save = field('save').getBoundingClientRect();
    return (
      dialog.left >= 0 &&
      dialog.right <= innerWidth &&
      save.bottom <= innerHeight &&
      save.right <= innerWidth &&
      save.top - field('preview').getBoundingClientRect().top >= 145
    );
  }
  find('[data-companion-id="mingbian"]').click();
  await until(() => field('name').value === '明辨' && !field('editor-fields').disabled);
  const original = field('soul').value;
  input('name', '明镜');
  if (field('invite').checked) throw Error('修改介绍后未重新确认邀请');
  field('save').click();
  await until(() => !field('restore').hidden && !field('editor-fields').disabled);
  field('restore').click();
  field('confirm-accept').click();
  await until(() => field('name').value === '明辨' && !field('editor-fields').disabled);
  if (field('soul').value !== original) throw Error('恢复后人格有差异');
  field('editor-close').click();
  const selector = find('#settings-default-companion');
  selector.value = Array.from(selector.options).find((o) => o.textContent.includes('望舒')).value;
  selector.dispatchEvent(new Event('change'));
  find('#settings-save-companions').click();
  await until(() => find('#settings-companions-status').textContent.includes('已保存'));
  find('#close-settings').click();
  field('switch').click();
  await until(() => field('options').textContent.includes('望舒'));
  Array.from(field('options').children)
    .find((o) => o.textContent.includes('望舒'))
    .click();
  await until(() => field('switch').textContent.includes('望舒'));
  find('#discussion-reflection').click();
  await until(() => find('#reflection-partners')?.textContent.includes('望舒'));
  find('#reflection-close').click();
  const { preferences } = await api.settings.companions();
  return [(await api.settings.getCompanion(preferences.defaultId)).name, find('#discussion-question').value];
}
