/** 点名只来自显式选择。正文（包括粘贴的 @、邮箱和引用）不能改变收件人。 */
export function createCompanionPicker(prompt) {
  const get = (id) => document.getElementById(id);
  const picker = get('companion-picker');
  const switcher = get('companion-switch');
  const chips = get('companion-chips');
  const add = get('companion-add');
  const exchange = get('companion-exchange');
  const menu = get('companion-menu');
  const list = get('companion-options');
  const notice = get('companion-notice');
  const budget = get('companion-budget');
  let profiles = [];
  let ids = [];
  let explicit = false;
  let composing = false;
  let adding = false;
  let cursor = 0;
  let mention;
  let busy = false;
  const profile = (id) => profiles.find((item) => item.id === id);

  function inform(text) {
    notice.hidden = !text;
    notice.textContent = text;
  }

  function closeMenu() {
    mention = undefined;
    menu.hidden = true;
    list.removeAttribute('aria-activedescendant');
    prompt.removeAttribute('aria-activedescendant');
    for (const button of [switcher, add]) button.setAttribute('aria-expanded', 'false');
  }

  function describe() {
    const count = ids.length;
    budget.textContent =
      count === 0
        ? ''
        : exchange.checked
          ? '互相回应 · 最多 4 条'
          : count === 1
            ? '回答 1 次'
            : `分别回答 · 最多 ${count} 条`;
  }

  function setTargets(next, selected = true) {
    closeMenu();
    ids = next;
    explicit = selected;
    exchange.checked = false;
    get('companion-exchange-row').hidden = ids.length !== 2;
    chips.replaceChildren();
    if (ids.length > 1) {
      for (const id of ids) {
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.setAttribute('aria-label', '移除' + profile(id).name);
        remove.textContent = profile(id).name + ' ×';
        remove.addEventListener('click', () => {
          setTargets(ids.filter((value) => value !== id));
          prompt.focus();
        });
        chips.append(remove);
      }
    }
    const single = ids.length === 1 && profile(ids[0]);
    switcher.dataset.speaker = single ? ids[0] : '';
    switcher.textContent = single ? single.name : '@ 切换';
    switcher.title = single ? single.description + ' · 点击切换伙伴' : '改为邀请一位伙伴';
    add.hidden = ids.length >= profiles.length;
    inform('');
    describe();
    setBusy(busy);
  }

  function setBusy(value) {
    busy = value;
    if (busy) closeMenu();
    switcher.disabled = add.disabled = exchange.disabled = busy || !profiles.length;
    for (const button of chips.children) button.disabled = busy;
  }

  // 只有已成功的单人回应改变下一次默认对象，多人讨论不延续付费选择。
  function restore(settings, turns) {
    profiles = settings?.profiles || [];
    const previous = turns.findLast((turn) => turn.state === 'complete' && turn.speeches?.length === 1);
    const id = previous?.speeches[0].partnerId ?? settings?.preferences.defaultId;
    const valid = profile(id);
    setTargets(valid ? [id] : [], false);
    picker.hidden = !settings;
    if (settings && !valid) inform('原伙伴已不可用，请重新选择一位。');
  }

  function refresh(settings, turns) {
    if (!explicit) return restore(settings, turns);
    const paired = exchange.checked;
    profiles = settings.profiles;
    if (!ids.every(profile)) {
      setTargets([]);
      inform('有伙伴已不可用，请重新选择。');
      return;
    }
    setTargets(ids);
    exchange.checked = paired && ids.length === 2;
    describe();
  }

  function mark(index) {
    const length = list.children.length;
    if (!length) return;
    cursor = (index + length) % length;
    for (const option of list.children)
      option.setAttribute('aria-selected', String(option === list.children[cursor]));
    const active = list.children[cursor];
    (mention ? prompt : list).setAttribute('aria-activedescendant', active.id);
    active.scrollIntoView?.({ block: 'nearest' });
  }

  function choose(index) {
    const id = list.children[index]?.dataset.partnerId;
    if (busy || menu.hidden || composing || !profile(id)) return;
    if (mention) prompt.setRangeText('', mention.start, mention.end, 'end');
    setTargets(adding ? [...new Set([...ids, id])] : [id]);
    prompt.focus();
  }

  function showMenu(multi, typed) {
    if (busy || !profiles.length) return;
    if (multi && exchange.checked) {
      closeMenu();
      inform('仅两位伙伴可互相回应。想再加人，请先取消勾选。');
      return;
    }
    adding = multi;
    mention = typed;
    const choices = profiles.filter(
      (item) => (!multi || !ids.includes(item.id)) && (!typed || item.name.includes(typed.name)),
    );
    if (!choices.length) {
      closeMenu();
      if (multi && ids.length >= profiles.length) inform('已邀请全部伙伴。');
      return;
    }
    get('companion-menu-title').textContent = multi
      ? '再邀请一位 · 仅两位时可选互相回应'
      : '选择阅读伙伴　↑ ↓ 选择 · 回车确认';
    list.replaceChildren(
      ...choices.map((item, index) => {
        const option = document.createElement('div');
        option.id = 'companion-option-' + index;
        option.role = 'option';
        option.dataset.partnerId = item.id;
        const name = document.createElement('strong');
        name.textContent = item.name;
        name.dataset.speaker = item.id;
        const detail = document.createElement('span');
        detail.textContent = item.description;
        option.append(name, detail);
        option.addEventListener('click', () => choose(index));
        return option;
      }),
    );
    menu.hidden = false;
    (multi ? add : switcher).setAttribute('aria-expanded', 'true');
    if (!typed) list.focus();
    mark(0);
  }

  function updateMention(event) {
    if (composing || event.isComposing || busy) return;
    const end = prompt.selectionStart;
    const match = /(?:^|\s)([@＠])([^\s@＠]*)$/u.exec(prompt.value.slice(0, end));
    if (
      !match ||
      prompt.selectionEnd !== end ||
      event.inputType === 'insertFromPaste' ||
      (!mention && match[2])
    ) {
      closeMenu();
      return;
    }
    showMenu(explicit, { start: end - 1 - match[2].length, end, name: match[2] });
  }

  function onKey(event) {
    if (composing || event.isComposing || event.keyCode === 229) {
      if (event.key === 'Escape') event.stopPropagation();
      return;
    }
    if (menu.hidden) return;
    if (['ArrowDown', 'ArrowUp', 'Escape', 'Enter'].includes(event.key)) {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Enter') choose(cursor);
      else if (event.key === 'Escape') {
        closeMenu();
        prompt.focus();
      } else mark(cursor + (event.key === 'ArrowDown' ? 1 : -1));
    } else if (['Tab', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) closeMenu();
  }

  switcher.addEventListener('click', () => showMenu(false));
  add.addEventListener('click', () => showMenu(true));
  exchange.addEventListener('change', () => {
    inform('');
    describe();
  });
  prompt.addEventListener('compositionstart', () => {
    composing = true;
  });
  prompt.addEventListener('compositionend', (event) => {
    composing = false;
    updateMention(event);
  });
  prompt.addEventListener('input', updateMention);
  prompt.addEventListener('keydown', onKey);
  list.addEventListener('keydown', onKey);
  document.addEventListener('pointerdown', (event) => {
    if (!menu.hidden && !menu.contains(event.target)) closeMenu();
  });
  document.addEventListener('focusin', (event) => {
    if (!menu.hidden && !menu.contains(event.target) && event.target !== prompt) closeMenu();
  });

  return {
    closeMenu,
    restore,
    refresh,
    setBusy,
    profile,
    request() {
      if (busy || composing || !menu.hidden) return;
      if (!ids.length || !ids.every(profile)) {
        inform('请先选择阅读伙伴。');
        return;
      }
      if (exchange.checked && ids.length !== 2) {
        inform('互相回应需要恰好两位伙伴。');
        return;
      }
      return { ids: [...ids], mode: exchange.checked ? 'exchange' : 'independent' };
    },
  };
}
