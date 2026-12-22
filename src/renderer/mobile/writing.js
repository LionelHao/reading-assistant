import { button, element } from '../reflection-fields.js';
import { createDialogs } from '../writing/dialogs.js';
import { mountWriting } from '../writing/workspace.js';
import { installPickers } from './choices.js';

function chooseViewpoint(dialogs, items, open) {
  if (!items.length) {
    dialogs.show('围绕观点写作', [element('p', '', '还没有可用的观点。可以先从阅读讨论中提炼。')]);
    return;
  }
  const search = element('input');
  search.type = 'search';
  search.placeholder = '查找书名或观点';
  search.setAttribute('aria-label', search.placeholder);
  const list = element('div', 'writing-viewpoints');
  let selected;
  function filter() {
    const query = search.value.trim().toLowerCase();
    selected = undefined;
    list.replaceChildren();
    for (const item of items) {
      if (![item.documentTitle, item.title].some((text) => text?.toLowerCase().includes(query))) continue;
      const choice = button('', () => {
        selected = item.id;
        for (const node of list.children) node.setAttribute('aria-pressed', String(node === choice));
      });
      choice.setAttribute('aria-pressed', 'false');
      choice.append(element('strong', '', item.title), element('small', '', item.documentTitle));
      list.append(choice);
    }
    if (!list.children.length) list.append(element('p', '', '没有匹配的观点。'));
  }
  search.oninput = filter;
  filter();
  dialogs.show(
    '围绕观点写作',
    [element('small', '', '选一条观点填入输入框，发送前可以修改。'), search, list],
    '带入写作',
    () => {
      if (!selected) throw Error('请先选择观点。');
    },
    { onSaved: () => open(selected) },
  );
}

// The native container can only be dismissed from the catalog. Returning from
// an open manuscript first drains the versioned editor and checks unsent text.
export async function openWriting(api, exit, feedback, start) {
  const root = document.getElementById('mobile-root');
  root.innerHTML = `
    <div id="writing-library">
      <header>
        <button type="button" class="ui-icon-back-to-library" id="writing-exit" aria-label="返回书架">书架</button>
        <h1><button type="button" id="jump-writing" hidden>我的创作</button></h1>
        <button type="button" id="writing-viewpoints" class="ui-icon-thought-review" aria-label="围绕观点写作" aria-haspopup="dialog" hidden>观点</button>
      </header>
      <main id="home-scroll" class="home-content">
        <div class="home-inner">
          <p id="writing-connection" role="status">正在读取 Mac 上的作品…</p>
          <button id="start-writing" type="button" hidden>开始写作</button>
          <section id="writing-home" aria-label="我的创作" hidden></section>
        </div>
      </main>
    </div>
    <main id="writing-view" aria-label="写作" hidden>
      <header class="writing-toolbar">
        <button class="ui-icon-back-to-library" id="writing-back" type="button" aria-label="返回我的创作">我的创作</button>
        <div id="writing-context"></div>
        <div id="writing-actions" class="writing-row"></div>
      </header>
      <div id="writing-status" role="status"></div>
      <div id="writing-panes">
        <div id="writing-paper" hidden></div>
        <aside id="writing-chat" aria-label="共同创作" data-markdown-partials></aside>
      </div>
      <div id="writing-selection" class="writing-row" hidden></div>
    </main>
    <dialog id="writing-modal" aria-labelledby="writing-modal-title"></dialog>`;
  const library = document.getElementById('writing-library');
  const home = document.getElementById('writing-home');
  const connection = document.getElementById('writing-connection');
  const viewpoints = document.getElementById('writing-viewpoints');
  const dialogs = createDialogs(document.getElementById('writing-modal'));
  const back = document.getElementById('writing-exit');
  back.onclick = () => exit();
  const active = () => library.isConnected && !library.hidden;
  const reader = {
    ...api,
    writing: {
      ...api.writing,
      async list() {
        const catalog = await api.writing.list();
        home.classList.toggle('has-project-works', Boolean(catalog?.works.some((work) => work.projectId)));
        return catalog;
      },
    },
    library: {
      async openLink(url) {
        dialogs.show('链接地址', [
          element('p', '', '长按复制后，可在浏览器中打开。'),
          element('code', '', url),
        ]);
      },
    },
  };
  let controller;
  try {
    controller = await mountWriting({
      api: reader,
      feedback,
      enter: () => {
        library.hidden = true;
      },
      leave: () => {
        library.hidden = false;
      },
    });
    if (!controller.fromViewpoint) throw Error('Mac 上的写作功能已停用。');
  } catch (error) {
    connection.textContent = error.message || '暂时无法读取作品。';
    connection.after(button('重新连接', () => openWriting(api, exit, feedback, start), 'ui-icon-retry'));
    return;
  }
  connection.hidden = true;
  const disconnect = installPickers(home, [{ selector: '.shelf-filters', label: '创作分类' }]);
  back.onclick = () => {
    disconnect();
    exit();
  };
  if (api.sync?.viewpoints) {
    viewpoints.hidden = false;
    async function run(job) {
      const catalog = document.getElementById('home-scroll');
      catalog.inert = viewpoints.disabled = true;
      try {
        await job();
      } catch (error) {
        if (active()) feedback(error.message || '无法读取观点。', true);
      } finally {
        catalog.inert = viewpoints.disabled = false;
      }
    }
    viewpoints.onclick = () =>
      run(async () => {
        const items = await api.sync.viewpoints();
        if (active())
          chooseViewpoint(dialogs, items, (id) => run(() => controller.fromViewpoint(id, active)));
      });
  }
  if (start && active()) document.getElementById('start-writing').click();
}
