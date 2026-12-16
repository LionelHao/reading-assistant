import assert from 'node:assert/strict';

// Drive the real renderer, preload, database and model adapter. Only the transport is synthetic.
export async function checkWritingWindow(invoke, capture) {
  await invoke(async () => {
    globalThis.document.querySelector('#back-to-shelf').click();
    const deadline = Date.now() + 5000;
    while (!globalThis.document.querySelector('#start-writing')?.getClientRects().length) {
      if (Date.now() > deadline) throw Error('找不到写作入口');
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
  });
  await capture('writing-home');
  const manuscript = [
    '## 夜里',
    '下楼扔垃圾，我把钥匙插进信箱，转了半圈。白天刚收过一次信，里面只有一张修水管的名片。',
    '三天前，我把一封信寄给了喜欢了十年的作家。信里说，不必回信。写到这四个字的时候，我特意换了一支刚灌满墨水的笔。',
    '我关上信箱，走到楼梯口，又折了回来。那张名片背面也许有字。',
    '## 回家以后',
    '我把发出的信又读了一遍。',
    '这一次，读出了一个错别字。',
  ].join('\n\n');
  const marker = '仅本机写作标注067';
  const { workId, ...data } = await invoke(
    async (api, { body, marker }) => {
      const doc = globalThis.document;
      const find = (selector) => doc.querySelector(selector);
      async function until(check) {
        const deadline = Date.now() + 5000;
        while (!check()) {
          if (Date.now() >= deadline)
            throw Error(
              '写作界面未就绪 ' +
                check +
                ' ' +
                find('#writing-status').textContent +
                find('#quality-error').textContent,
            );
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
      }
      const type = (selector, value) => {
        const field = find(selector);
        field.value = value;
        field.dispatchEvent(new globalThis.Event('input', { bubbles: true }));
      };
      const rates = () => doc.querySelectorAll('#writing-chat .quality-rate');
      async function openRatings(count) {
        const mode = find('#writing-quality-mode');
        if (!mode.getClientRects().length || mode.disabled || mode.getAttribute('aria-checked') !== 'false')
          throw Error('写作标注应可用且默认关闭');
        mode.click();
        await until(() => !find('#writing-quality-overview').hidden && rates().length === count);
      }
      async function saveRating() {
        find('#quality-save').click();
        await until(() => !find('#quality-dialog').open);
      }
      find('#start-writing').click();
      await until(() => find('#writing-question'));
      const empty = find('#writing-quality-mode');
      if (!empty?.getClientRects().length || !empty.disabled || rates().length)
        throw Error('空写作讨论应显示等待中的标注开关');
      type('#writing-question', '我想写一封等不到的回信。');
      find('#writing-send').click();
      await until(() => find('.writing-turn .discussion-reply')?.textContent.includes('谁的回信'));
      type('#writing-question', '从邮箱写起。');
      await openRatings(1);
      rates()[0].click();
      find('.quality-scale button').click();
      type('#quality-note', marker);
      await saveRating();
      find('#writing-quality-all').click();
      find('.quality-scale button:last-child').click();
      await saveRating();
      find('#writing-quality-mode').click();
      if (find('#writing-question').value !== '从邮箱写起。' || rates().length)
        throw Error('退出标注应保留追问并收起标注');
      find('#writing-draft').click();
      await until(() => find('#writing-prose p')?.textContent.includes('信箱空着'));
      const p = find('#writing-prose p');
      const walker = doc.createTreeWalker(p, globalThis.NodeFilter.SHOW_TEXT);
      const text = walker.nextNode();
      const range = doc.createRange();
      range.setStart(text, 0);
      range.setEnd(text, 4);
      globalThis.getSelection().removeAllRanges();
      globalThis.getSelection().addRange(range);
      await until(() => !find('#writing-selection').hidden);
      const button = (name) =>
        [...doc.querySelectorAll('#writing-view button')].find((b) => b.textContent === name);
      button('建议改写').click();
      type('#writing-question', '换成一个动作。');
      find('#writing-send').click();
      await until(() => button('采纳修改'));
      await openRatings(3);
      if (
        !rates()[0].textContent.includes('有帮助') ||
        !find('#writing-quality-all').textContent.includes('没帮上')
      )
        throw Error('写作侧栏未恢复构思时保存的标注');
      rates()[0].click();
      if (find('#quality-note').value !== marker) throw Error('写作标注补充说明未恢复');
      find('.quality-scale button:last-child').click();
      await saveRating();
      find('#writing-quality-preview').click();
      const preview = find('#quality-dialog').textContent;
      if (!preview.includes(marker) || /等不到的回信|谁的回信|信箱空着|换成一个动作|又开了一遍/.test(preview))
        throw Error('标注预览缺少说明或混入了写作内容');
      find('#quality-return').click();
      find('#writing-quality-mode').click();
      const before = find('#writing-prose p').textContent;
      button('采纳修改').click();
      await until(() => find('#writing-prose p')?.textContent.includes('又开了一遍'));
      const after = find('#writing-prose p').textContent;
      find('#writing-undo').click();
      await until(() => find('#writing-prose p')?.textContent === before);
      find('#writing-edit').click();
      type('#writing-title', '等回信');
      type('#writing-body', body);
      await until(() => find('.writing-editor [role="status"]')?.textContent.includes('已保存'));
      find('#writing-save').click();
      await until(() => find('#writing-prose h2'));
      find('#writing-finalize').click();
      await until(() => find('#writing-publish'));
      find('#writing-publish').click();
      await until(() => find('#writing-modal').open);
      const content = find('#writing-modal pre').textContent;
      find('#writing-modal button').click();
      await until(() => !find('#writing-modal').open);
      find('#writing-back').click();
      await until(() => find('[data-writing-id]'));
      find('[data-writing-id]').click();
      await until(() => find('#writing-prose h2'));
      const { works, sources } = await api.writing.list();
      const work = await api.writing.get(works[0].id);
      const { entries } = await api.quality.read({ work: work.id });
      const single = entries.find((entry) => entry.target === work.turns[0].id);
      const whole = entries.find((entry) => entry.target === 'all');
      if (
        entries.length !== 2 ||
        single?.rating !== '没帮上' ||
        single.note !== marker ||
        whole?.scope.round !== 1 ||
        whole.scope.replies !== 1 ||
        JSON.stringify(work).includes(marker)
      )
        throw Error('写作标注回读错误、整场范围被扩大或说明写入了作品');
      return {
        workId: work.id,
        before,
        after,
        content,
        sources,
        title: works[0].title,
        phase: works[0].phase,
        heading: find('#writing-prose h2').textContent,
        books: (await api.library.list()).items.length,
      };
    },
    { body: manuscript, marker },
  );
  assert.deepEqual(data, {
    before: '信箱空着。',
    after: '我又开了一遍信箱。',
    content: '# 等回信\n\n' + manuscript + '\n',
    sources: [],
    title: '等回信',
    phase: 'final',
    heading: '夜里',
    books: 2,
  });
  await capture('writing-preview');
  await invoke(() => globalThis.document.querySelector('#writing-discuss').click());
  await capture('writing-discussion');
  console.log('WRITING_WINDOW_OK');
  return { workId, marker };
}
