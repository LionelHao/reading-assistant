// 换行会改变每轮高度。回看时以首个可见轮次为锚，跟读时仍贴住末尾。
function resizeMessages(list, resize) {
  const follow = list.scrollHeight - list.scrollTop - list.clientHeight <= 2;
  const top = list.getBoundingClientRect().top;
  const anchor =
    !follow && Array.from(list.children).find((node) => node.getBoundingClientRect().bottom > top);
  const before = anchor && anchor.getBoundingClientRect();
  resize();
  if (follow) list.scrollTop = list.scrollHeight;
  else if (before?.height) {
    const after = anchor.getBoundingClientRect();
    const offset = top - before.top;
    const target = offset > 0 ? (offset / before.height) * after.height : offset;
    list.scrollTop += after.top - list.getBoundingClientRect().top + target;
  }
}

export function createDiscussionLayout(panel, messages) {
  const toggle = document.querySelector('#discussion-size').content.firstElementChild.cloneNode(true);
  toggle.setAttribute('aria-controls', panel.id);

  function display(expanded = false) {
    panel.classList.toggle('discussion-expanded', expanded);
    toggle.setAttribute('aria-expanded', String(expanded));
    toggle.setAttribute('aria-label', expanded ? '折叠讨论' : '展开讨论');
    toggle.title = expanded ? '折叠到右侧栏 (Esc)' : '展开到整个工作区';
    toggle.querySelector('span').textContent = expanded ? '折叠' : '展开';
  }
  const expanded = () => panel.classList.contains('discussion-expanded');
  display();
  toggle.addEventListener('click', () => resizeMessages(messages, () => display(!expanded())));
  function collapse() {
    if (!expanded()) return false;
    resizeMessages(messages, display);
    return true;
  }
  return { toggle, reset: display, collapse };
}
