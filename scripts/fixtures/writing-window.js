import assert from 'node:assert/strict';

// Drive the real renderer, preload, database and model adapter. Only the transport is synthetic.
export async function checkWritingWindow(invoke, capture, checkSpread) {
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
    '修水管的师傅留下两行端端正正的小字。星期天不出工。紧急的事，可以找隔壁五金店的老黄。',
    '纸片在手心里攥了半天，边角都软了。楼道的灯灭了三次，我拍了三次手。第四回亮起来的时候，楼上传来了拖鞋声。',
    '邻居老于拎着一个空鸟笼下楼。他说，明天早上要赶第一班车去接外孙，怕忘了，先把笼子搁到门房里。',
    '他外孙养的那只鸟，去年秋天就飞走了。',
    '我陪他走到门口。值班的师傅戴着老花镜，正在给一摞报纸旁边的信件分楼号。老于放下笼子，帮我问了一声，有没有六楼的信？',
    '师傅用手背挡了挡台灯，把六和九翻过来又看了一遍。没有。老于倒很高兴，一伸手，从那摞报纸里抽出了昨天落在这里的晚报。',
    '## 邮票',
    '寄信那天，邮局柜台只剩下两种邮票。一张上面画着青花瓷瓶，另一张是三只排成一列的小鸭子。小鸭子面值太小，得贴四张。',
    '柜台里的姑娘把四张邮票连在一起撕给我。十二只鸭子挤在信封右上角，几乎游到了收信人的名字上。',
    '我退开两步，觉得那一角实在热闹，问她能不能把信借给我拍张照片。她把信推回来，顺手拿抹布擦了擦柜台上的玻璃。',
    '直到今天，那张照片还留在我的手机里。放大了看，最前面的一只鸭子脚边，沾着一小片干掉的浆糊。',
    '我给作家讲的是小时候家里的一次搬家。他写过一条很长的巷子，巷尾有个磨刀铺，天一亮，巷子里的人就听着磨刀声起床。',
    '我家搬走的那天清早，下了很大的雨。磨刀师傅站在门洞里，把一张油布递给我爸。那张油布，一路盖着我们家那架旧钢琴。',
    '后来我再也找不到那条巷子。读到书里那几行字，我忽然想知道，油布还回去了没有。',
    '## 回家以后',
    '我把发出的信又读了一遍。',
    '念出声来，才发觉写到钢琴的地方，句子忽然长了许多。我好像又跟在那辆小卡车后面跑，脚下全是积水，怎么喊，前面的人也听不见。',
    '我拿起电话打给父亲。他刚刚睡下，声音有点含糊。听完我的问题，他倒立刻清醒了，叫我明天回去一趟。',
    '第二天，父亲从高高的柜顶上取下来一个小板凳。凳面上蒙着一块深绿色的油布，四个角用一排排黄铜钉子钉着。',
    '师傅搬去了哪里，父亲也说不清。他说那张油布实在太大，送回去的时候，师傅硬是剪下半张让他带走了。',
    '我拍了张照片。回程的公交车上，十二只小鸭子和一张旧板凳挨在一起，我有点想再写一封。',
    '晚上十一点，我又翻出那封信的底稿。',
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
      if (find('#writing-chat .discussion-size')) throw Error('构思时无需重复展开');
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
      await until(() =>
        [...globalThis.CSS.highlights.keys()].some((key) => key.startsWith('personal-mark-')),
      );
      if (!find('#writing-selection').hidden || !find('.hl-tools').hidden)
        throw Error('选完应自动保存，不弹出工具栏');
      const rect = range.getClientRects()[0];
      p.dispatchEvent(
        new globalThis.MouseEvent('click', { bubbles: true, clientX: rect.left + 2, clientY: rect.top + 3 }),
      );
      if (find('.hl-tools').hidden) throw Error('点击已存划线后未显示工具');
      find('.hl-tools [aria-label="更多划线操作"]').click();
      [...doc.querySelectorAll('.hl-panel button')].find((b) => b.textContent === '在全文讨论').click();
      const button = (name) =>
        [...doc.querySelectorAll('#writing-view button')].find((b) => b.textContent === name);
      const size = find('#writing-chat .discussion-size');
      size.click();
      if (find('#writing-send').textContent !== '发送' || size.getAttribute('aria-expanded') !== 'true')
        throw Error('划线讨论无法展开');
      button('直接改写').click();
      size.click();
      if (size.getAttribute('aria-expanded') !== 'false' || find('#writing-send').textContent !== '直接改写')
        throw Error('直接改写折叠后模式变化');
      button('建议改写').click();
      type('#writing-question', '换成一个动作。');
      const manuscript = find('#writing-paper');
      const previewWidth = manuscript.offsetWidth;
      const question = find('#writing-question');
      const sidebar = find('#writing-chat').offsetWidth;
      if (!size.getClientRects().length || size.parentElement.scrollWidth > sidebar)
        throw Error('划线讨论标题栏无法容纳展开按钮');
      size.click();
      if (
        find('#writing-chat').offsetWidth !== globalThis.innerWidth ||
        globalThis.getComputedStyle(manuscript).visibility !== 'hidden' ||
        manuscript.offsetWidth !== previewWidth ||
        find('#writing-question') !== question ||
        question.value !== '换成一个动作。' ||
        find('.writing-compose .writing-quote').textContent !== '信箱空着' ||
        find('#writing-send').textContent !== '建议改写'
      )
        throw Error('展开后应保留选文、改写方式和草稿');
      size.click();
      if (find('#writing-chat').offsetWidth !== sidebar || manuscript.offsetWidth !== previewWidth)
        throw Error('折叠未恢复原文与侧栏');
      size.click();
      find('#writing-send').click();
      await until(() => button('采纳修改'));
      if (size.getAttribute('aria-expanded') !== 'true' || !size.isConnected)
        throw Error('收到改写建议后应保持展开');
      size.click();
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
      if (find('#writing-paper .spread-paper') || !find('#writing-body').getClientRects().length)
        throw Error('编辑应回到单栏 Markdown 正文');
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
  console.log('WRITING_SPREAD_074_OK', await invoke(checkSpread, 'writing'));
  await capture('writing-preview');
  // 从末幅选择正文。展开侧栏时重排到单页，关闭后应该回到原来的双页。
  await invoke(async () => {
    const doc = globalThis.document;
    const find = (selector) => doc.querySelector(selector);
    const frame = () => new Promise((resolve) => globalThis.requestAnimationFrame(resolve));
    const paper = () => find('#writing-paper .spread-paper');
    const ending = () => find('#writing-prose p:last-of-type');
    const visible = () => {
      const bounds = paper().getBoundingClientRect();
      const range = doc.createRange();
      range.selectNodeContents(ending());
      const line = range.getClientRects()[0];
      return (
        line?.width &&
        line.left >= bounds.left &&
        line.right <= bounds.right &&
        line.top >= bounds.top &&
        line.bottom <= bounds.bottom
      );
    };
    const seek = find('#writing-paper .spread-seek');
    seek.value = seek.max;
    seek.dispatchEvent(new globalThis.Event('input', { bubbles: true }));
    await frame();
    const original = paper().dataset.start;
    const text = ending().textContent;
    if (Number(original) <= 0 || text !== '这一次，读出了一个错别字。' || !visible())
      throw Error('未能定位末幅最后一句');
    const range = doc.createRange();
    range.selectNodeContents(ending());
    globalThis.getSelection().removeAllRanges();
    globalThis.getSelection().addRange(range);
    const deadline = Date.now() + 3000;
    while (
      ![...globalThis.CSS.highlights.values()].some((group) =>
        [...group].some((selection) => selection.toString() === text),
      )
    ) {
      if (Date.now() > deadline) throw Error('末幅无法划线讨论');
      await frame();
    }
    const rect = range.getClientRects()[0];
    ending().dispatchEvent(
      new globalThis.MouseEvent('click', { bubbles: true, clientX: rect.left + 3, clientY: rect.top + 3 }),
    );
    find('.hl-tools [aria-label="更多划线操作"]').click();
    [...doc.querySelectorAll('.hl-panel button')].find((b) => b.textContent === '在全文讨论').click();
    await frame();
    await frame();
    if (
      paper().dataset.columns !== '1' ||
      !visible() ||
      find('.writing-compose .writing-quote')?.textContent !== text
    )
      throw Error('文稿讨论未对照选中句');
    find('#writing-discuss').click();
    await frame();
    if (paper().dataset.columns !== '2' || paper().dataset.start !== original || !visible())
      throw Error('关闭选区讨论后未回到原幅');
    find('#writing-discuss').click();
  });
  await capture('writing-discussion');
  await invoke(async () => {
    const find = (selector) => globalThis.document.querySelector(selector);
    const size = find('#writing-chat .discussion-size');
    const paper = find('#writing-paper');
    const seek = paper.querySelector('.spread-seek');
    seek.value = seek.max;
    seek.dispatchEvent(new globalThis.Event('input', { bubbles: true }));
    await new Promise((resolve) => globalThis.requestAnimationFrame(resolve));
    const start = () => Number(paper.querySelector('.spread-paper').dataset.start);
    const position = start();
    if (position <= 0 || !paper.querySelector('.spread-next').disabled) throw Error('稿件未到末幅');
    if (size.getAttribute('aria-expanded') !== 'false') throw Error('重新打开稿件应使用侧栏');
    size.click();
    if (find('#writing-chat').offsetWidth !== globalThis.innerWidth) throw Error('稿件全文讨论未展开');
    size.click();
    if (start() !== position || globalThis.getComputedStyle(paper).visibility !== 'visible')
      throw Error('稿件阅读位置未恢复');
  });
  console.log('WRITING_WINDOW_OK');
  return { workId, marker };
}
