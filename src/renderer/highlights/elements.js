export function el(tag, cls, ...children) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  node.append(...children.filter((item) => item !== undefined && item !== null && item !== false));
  return node;
}
export const row = (...children) => el('div', 'hl-row', ...children);
export const small = (...children) => el('small', 'hl-sub', ...children);
export const stack = (...children) => el('div', 'hl-stack', ...children);
export function button(label, action, style = '', aria = '') {
  const item = el('button', style, label);
  item.type = 'button';
  if (aria) {
    item.title = aria;
    item.setAttribute('aria-label', aria);
  }
  item.onclick = async (event) => {
    if (item.disabled) return;
    try {
      const result = action(event);
      if (result?.then) {
        item.disabled = true;
        try {
          await result;
        } finally {
          item.disabled = false;
        }
      }
    } catch (error) {
      document.dispatchEvent(new CustomEvent('highlight-error', { detail: error }));
    }
  };
  return item;
}
export function field(tag, label, value) {
  const item = el(tag);
  item.setAttribute('aria-label', label);
  item.placeholder = label;
  item.value = value;
  return item;
}
export function select(label, entries, value, action) {
  const item = el('select');
  item.setAttribute('aria-label', label);
  for (const [key, title] of entries) {
    const option = el('option', '', title);
    option.value = key;
    item.append(option);
  }
  item.value = value;
  item.onchange = () => action(item.value);
  return item;
}
export function check(label, checked, action) {
  const input = el('input');
  input.type = 'checkbox';
  input.checked = checked;
  input.onchange = () => action(input.checked);
  return el('label', 'hl-row', input, label);
}
export function dot(hex, checked) {
  const symbol = el('span', 'hl-color', checked ? '✓' : '');
  symbol.style.setProperty('--hl-color', hex);
  return symbol;
}
export function line(label, sub, action) {
  const item = button(stack(el('span', 'hl-clamp', label), sub && small(sub)), action, 'hl-line');
  item.append(el('span', '', '›'));
  return item;
}
