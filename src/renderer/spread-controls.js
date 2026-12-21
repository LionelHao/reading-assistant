import { element, button } from './reflection-fields.js';

export const preferences = { double: true, size: 20, font: 'song', leading: 1.83, effect: 'slide' };
const effects = { slide: '滑动翻页', turn: '纸页翻转', none: '无动效' };

function label(control, name) {
  control.title = name;
  control.setAttribute('aria-label', name);
  return control;
}

function popover(host, trigger, name, signal) {
  const panel = element('section', 'spread-menu');
  panel.popover = 'auto';
  panel.setAttribute('aria-label', name);
  host.append(panel);
  trigger.popoverTargetElement = panel;
  const place = () => {
    if (!panel.matches(':popover-open')) return;
    const rect = trigger.getBoundingClientRect();
    const top =
      rect.bottom + 8 + panel.offsetHeight < window.innerHeight
        ? rect.bottom + 8
        : rect.top - panel.offsetHeight - 8;
    panel.style.left = Math.max(8, rect.right - panel.offsetWidth) + 'px';
    panel.style.top = Math.max(8, top) + 'px';
  };
  panel.addEventListener('toggle', place);
  window.addEventListener('resize', place, { signal });
  return panel;
}

function textSettings({ host, tools, prefs, signal, layout }) {
  const type = label(element('button', 'spread-type', 'Aa'), '文字排版');
  type.type = 'button';
  tools.append(type);
  const settings = popover(host, type, '文字排版', signal);
  const sizeRow = element('div', 'spread-option');
  function resize(delta) {
    prefs.size = Math.max(15, Math.min(26, prefs.size + delta));
    layout();
  }
  const small = label(
    button('A−', () => resize(-1)),
    '缩小字号',
  );
  const large = label(
    button('A+', () => resize(1)),
    '放大字号',
  );
  const size = element('output');
  sizeRow.append(element('span', '', '字号'), small, size, large);
  settings.append(sizeRow);
  function choice(title, key, entries) {
    const row = element('div', 'spread-option');
    row.append(element('span', '', title));
    for (const [value, text] of entries) {
      const control = button(text, () => {
        prefs[key] = value;
        for (const item of row.querySelectorAll('button'))
          item.setAttribute('aria-pressed', String(item === control));
        layout();
      });
      control.setAttribute('aria-pressed', String(prefs[key] === value));
      row.append(control);
    }
    settings.append(row);
  }
  choice('字体', 'font', [
    ['song', '宋体'],
    ['ui', '黑体'],
  ]);
  choice('行距', 'leading', [
    [1.83, '标准'],
    [2.05, '宽松'],
  ]);

  return {
    settings,
    update() {
      small.disabled = prefs.size <= 15;
      large.disabled = prefs.size >= 26;
      size.textContent = prefs.size + ' px';
    },
  };
}

export function spreadControls({
  host,
  toolbar,
  body,
  chapterControl,
  signal,
  layout,
  jump,
  allowFold,
  fixed = false,
}) {
  const prefs = preferences;
  const tools = element('div', 'spread-tools');
  const toggle = button(
    '',
    () => {
      prefs.double = !prefs.double;
      layout();
    },
    'spread-layout',
  );
  tools.append(toggle);
  toolbar.prepend(tools);
  const typography = fixed ? null : textSettings({ host, tools, prefs, signal, layout });
  const footer = element('div', 'spread-footer');
  const directory = chapterControl || element('label', 'ui-icon-contents');
  const restore = directory.nextSibling;
  const parent = directory.parentNode;
  const headings = fixed
    ? []
    : Array.from(body.querySelectorAll(chapterControl ? '[data-reader-anchor]' : 'h1,h2,h3,h4,h5,h6'));
  const select = directory.querySelector('select') || label(element('select'), '文稿大纲');
  if (!chapterControl) {
    select.append(new Option('大纲', ''));
    for (const [i, h] of headings.entries())
      select.append(new Option(h.textContent.trim().slice(0, 90), String(i)));
    select.onchange = () => {
      if (select.value !== '') jump(headings[Number(select.value)]);
    };
    directory.append(select);
  }
  directory.hidden = !headings.length;
  directory.classList.add('spread-directory');
  // 允许从章节中段再次选取当前章节，回到章首。键盘仍按选中项上下移动。
  let current = 0;
  select.addEventListener(
    'pointerdown',
    () => {
      select.selectedIndex = 0;
    },
    { signal },
  );
  select.addEventListener(
    'blur',
    () => {
      select.selectedIndex = current;
    },
    { signal },
  );
  const progress = element('div', 'spread-progress');
  const seek = label(element('input', 'spread-seek'), '阅读进度');
  seek.type = 'range';
  seek.min = '0';
  seek.step = '1';
  const position = element('output', 'spread-position');
  progress.append(seek, position);
  const effect = label(element('button', 'spread-effect'), '翻页动效');
  effect.type = 'button';
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  const menu = popover(host, effect, '翻页动效', signal);
  menu.append(element('strong', '', '翻页动效'));
  const hint = element('small');
  function updateEffect() {
    const active = reduced.matches ? 'none' : !allowFold && prefs.effect === 'turn' ? 'slide' : prefs.effect;
    host.classList.toggle('spread-slide', active === 'slide');
    effect.dataset.effect = active;
    effect.textContent = effects[active];
    for (const item of menu.querySelectorAll('button')) {
      item.disabled =
        (reduced.matches && item.dataset.effect !== 'none') || (!allowFold && item.dataset.effect === 'turn');
      item.setAttribute('aria-pressed', String(item.dataset.effect === active));
    }
    hint.textContent = reduced.matches
      ? '系统已开启减弱动态效果'
      : !allowFold
        ? '为节省内存，超长文档暂不支持纸页翻转'
        : '方向键、横向轻扫或从页边拖动';
  }
  for (const [key, text] of Object.entries(effects)) {
    const item = button(text, () => {
      prefs.effect = key;
      updateEffect();
      menu.hidePopover();
    });
    item.dataset.effect = key;
    menu.append(item);
  }
  menu.append(hint);
  updateEffect();
  reduced.addEventListener(
    'change',
    () => {
      updateEffect();
      layout();
    },
    { signal },
  );
  footer.append(directory, progress, effect);
  host.append(footer);
  signal.addEventListener('abort', () => {
    host.classList.remove('spread-slide');
    tools.remove();
    menu.remove();
    typography?.settings.remove();
    if (parent) {
      select.options[0]?.removeAttribute('label');
      if (select.options[0]) select.options[0].hidden = false;
      directory.classList.remove('spread-directory');
      parent.insertBefore(directory, restore);
    }
    footer.remove();
  });
  function update({ columns, wide, start, pages, chapter }) {
    toggle.textContent = columns === 2 ? '双页' : '单页';
    toggle.dataset.columns = columns;
    toggle.disabled = !wide;
    label(toggle, !wide ? '加宽窗口或缩小字号可使用双页' : columns === 2 ? '切换为单页' : '切换为双页');
    typography?.update();
    current = chapter + 1;
    if (select.options[0]) {
      select.options[0].hidden = true;
      select.options[0].label = select.options[current].textContent;
      select.selectedIndex = current;
    }
    const max = Math.ceil(pages / columns) - 1;
    seek.max = String(max);
    seek.disabled = max === 0;
    seek.value = String(start / columns);
    seek.style.setProperty('--read', (max ? (100 * start) / columns / max : 100) + '%');
    const range = String(start + 1) + (columns === 2 && start + 1 < pages ? '–' + (start + 2) : '');
    position.textContent = range + ' / ' + pages;
    seek.setAttribute('aria-valuetext', '第 ' + range + ' 页，共 ' + pages + ' 页');
  }
  return {
    footer,
    headings,
    seek,
    update,
    get effect() {
      return effect.dataset.effect;
    },
    get open() {
      return menu.matches(':popover-open') || Boolean(typography?.settings.matches(':popover-open'));
    },
  };
}
