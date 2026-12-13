// User text and source metadata are plain text. Capability and session IDs stay in closures.
export function element(tag, style, text) {
  const node = document.createElement(tag);
  if (style) node.className = style;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function button(text, action, style = '') {
  const node = element('button', style, text);
  node.type = 'button';
  node.addEventListener('click', () => {
    if (node.isConnected && !node.disabled) action();
  });
  return node;
}

export function check(label, checked = false, detail = '') {
  const input = element('input');
  input.type = 'checkbox';
  input.checked = checked;
  const row = element('label', 'reflection-check');
  const copy = element('span');
  copy.append(element('strong', '', label));
  if (detail) copy.append(element('small', '', detail));
  row.append(input, copy);
  return { row, input };
}

export function choices(items, selected = []) {
  const list = element('div', 'reflection-list');
  const checks = items.map(({ id, label, detail }) => {
    const { row, input } = check(label, selected.includes(id), detail);
    list.append(row);
    return { input, id };
  });
  return {
    list,
    values: () => checks.filter(({ input }) => input.checked).map(({ id }) => id),
  };
}

export function groupChoices(groups) {
  return choices(
    groups.map(({ id, title, rounds, partners, reason }) => ({
      id,
      label: title,
      detail: [
        reason === '读者已标记' || reason === '已标记，主题相关'
          ? '你标记过'
          : reason === '已选关联'
            ? '你关联过'
            : '本机建议',
        partners?.length ? '当时与' + partners.join('、') + '讨论' : '',
        ...rounds.map(({ round, date }) => date + ' · 第 ' + round + ' 轮'),
      ]
        .filter(Boolean)
        .join('　'),
    })),
  );
}

export function deletionChoices(container, impact) {
  const questions = choices(
    impact.questions.map(({ id, title, parents = [], related = [], research }) => ({
      id,
      label: title,
      detail: [
        parents.length && '源自 ' + parents.length + ' 个问题',
        related.length && '将断开 ' + related.length + ' 条问题关联',
        research && '一并删除此问题的研究档案',
      ]
        .filter(Boolean)
        .join(' · '),
    })),
  );
  const reviews = choices(
    impact.reviews.map(({ id, prompt, researchTitle }) => ({
      id,
      label: prompt || '无主题回顾',
      detail: researchTitle ? '一并删除「' + researchTitle + '」的这一版研究与决定' : '',
    })),
  );
  const nodes = [];
  if (impact.marked) nodes.push(element('p', '', '这场讨论的「以后再想」标记也会移除。'));
  if (impact.questions.length || impact.reviews.length) {
    nodes.push(
      element('h3', '', '哪些内容要一并删除？'),
      element('p', '', '以下记录关联了这场讨论。默认保留，原讨论的出处将失效。仅勾选要额外删除的记录。'),
    );
    if (impact.questions.length) nodes.push(element('strong', '', '长期问题及其历次问法'), questions.list);
    if (impact.reviews.some((review) => review.researchTitle)) {
      nodes.push(note('删除后，若曾经否定或关闭的猜想失去可核对的依据，关联研究会暂停匹配。'));
    }
    if (impact.reviews.length) nodes.push(element('strong', '', '思想回顾正文'), reviews.list);
  }
  container.hidden = !nodes.length;
  container.replaceChildren(...nodes);
  return () => ({ token: impact.token, questions: questions.values(), reviews: reviews.values() });
}

export function note(text) {
  return element('p', 'reflection-note', text);
}

export function field(title, input) {
  const label = element('label', 'reflection-field');
  label.append(element('span', '', title), input);
  return label;
}

export function actions(...items) {
  const bar = element('div', 'reflection-actions');
  bar.append(...items);
  return bar;
}

export function dated(value) {
  const d = new Date(value);
  return Number.isFinite(d.valueOf()) ? d.toLocaleDateString('zh-CN', { dateStyle: 'long' }) : '';
}

export function section(title, ...children) {
  const item = element('section', 'reflection-group');
  item.append(element('h4', '', title), ...children);
  return item;
}

export function optionList(label, items) {
  const input = element('select');
  input.setAttribute('aria-label', label);
  const empty = element('option', '', label);
  empty.value = '';
  input.append(empty);
  items.forEach((item, index) => {
    const option = element('option', '', item.title);
    option.value = String(index + 1);
    input.append(option);
  });
  return { input, selected: () => items[input.selectedIndex - 1] };
}
