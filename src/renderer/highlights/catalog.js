import { button, el, field, row, small, stack, dot } from './elements.js';
import { excerpt, groupsOf, kinds, sourceLabel, noteLocation } from './model.js';

const labels = {
  book: '书名',
  work: '文章',
  note: '笔记',
  discussion: '讨论',
  review: '回顾',
  viewpoint: '观点',
  research: '研究',
  project: '项目',
};

export class Catalog {
  constructor(ui) {
    this.ui = ui;
  }
  open(kind, id, options = {}) {
    this.query = { kind, id, term: '', tone: '', thoughts: false };
    this.multi = !!options.selected;
    this.draft = options.draft;
    this.selected = new Set(options.selected);
    this.collapsed = new Set();
    this.back = options.back;
    this.scroll = 0;
    this.render();
  }
  render() {
    const ui = this.ui;
    const q = this.query;
    const search = field(
      'input',
      q.kind ? '搜索' + labels[q.kind] + '或划线' : '搜索全部划线、想法或颜色',
      q.term,
    );
    search.type = 'search';
    search.oninput = () => {
      q.term = search.value;
      this.scroll = 0;
      this.update();
    };
    this.controls = row(
      search,
      button(this.draft ? '取消' : this.multi ? '完成' : '多选', () => {
        if (this.draft) return this.back();
        this.multi = !this.multi;
        this.selected.clear();
        this.render();
      }),
    );
    this.filters = el('div', 'hl-ribbon');
    this.results = el('div', 'hl-results');
    this.results.onscroll = () => {
      this.scroll = this.results.scrollTop;
    };
    this.footer = row();
    const panel = el('div', 'hl-catalog', this.controls, this.filters, this.results);
    const title = row(
      el('strong', 'hl-grow', q.thoughts ? '保留的想法' : q.kind ? '我的划线' : '搜索全部划线'),
      button('草稿与讨论', () => ui.chat.history(() => this.render()), 'hl-minor'),
    );
    ui.present(title, panel, this.footer, this.back, 'list');
    this.update();
    if (!q.kind && !q.term && !this.multi) search.focus();
  }
  update() {
    const ui = this.ui,
      q = this.query;
    const data = ui.current();
    const valid = new Set(
      data.marks.filter((m) => !m.unavailable && !m.thoughtOnly && !m.retired).map((m) => m.id),
    );
    for (const id of this.selected) if (!valid.has(id)) this.selected.delete(id);
    this.filters.replaceChildren();
    for (const color of [{ id: '', name: '全部' }, ...data.colors]) {
      const option = button(color.name, () => {
        q.tone = color.id;
        this.scroll = 0;
        this.update();
      });
      if (color.id) option.prepend(dot(color.hex, false));
      option.setAttribute('aria-pressed', String(q.tone === color.id));
      this.filters.append(option);
    }
    if (!this.multi && data.marks.some((m) => m.thoughtOnly && !m.unavailable)) {
      const toggle = button(q.thoughts ? '返回划线' : '保留的想法', () => {
        q.thoughts = !q.thoughts;
        this.scroll = 0;
        this.render();
      });
      toggle.setAttribute('aria-pressed', String(q.thoughts));
      this.filters.append(toggle);
    }
    const groups = groupsOf(data, q);
    this.results.replaceChildren();
    if (!groups.length) {
      this.results.append(
        el(
          'p',
          'hl-empty',
          q.term || q.tone ? '没有符合条件的内容' : '这里还没有' + (q.thoughts ? '保留的想法' : '划线'),
        ),
      );
      if (q.term || q.tone)
        this.results.append(
          button('清空筛选', () => {
            q.term = q.tone = '';
            this.render();
          }),
        );
    }
    for (const group of groups) {
      const closed = this.collapsed.has(group.key);
      const name = q.kind ? '' : (kinds[group.scene] || labels[group.scene]) + ' · ';
      const header = button(
        el('strong', 'hl-grow', name + group.title),
        () => {
          if (closed) this.collapsed.delete(group.key);
          else this.collapsed.add(group.key);
          this.update();
        },
        'hl-group',
      );
      header.setAttribute('aria-expanded', String(!closed));
      header.append(small(group.rows.length + ' 条　' + (closed ? '›' : '⌄')));
      this.results.append(header);
      if (closed) continue;
      for (const mark of group.rows) {
        const checked = this.selected.has(mark.id);
        const copy = stack(el('span', 'hl-quote', mark.thoughtOnly ? mark.thought : excerpt(mark)));
        const meta = [
          mark.author,
          noteLocation(mark, true),
          mark.kind === 'work' && mark.version ? '第 ' + mark.version + ' 稿' : '',
          mark.parts[0]?.page ? '第 ' + mark.parts[0].page + ' 页' : '',
          mark.detached ? '原书已移除' : '',
        ].filter(Boolean);
        if (meta.length) copy.append(small(meta.join(' · ')));
        if (mark.thought && !mark.thoughtOnly) copy.append(small('✎ ' + mark.thought));
        const main = button(
          copy,
          () => {
            if (this.multi) {
              if (checked) this.selected.delete(mark.id);
              else this.selected.add(mark.id);
              this.update();
            } else if (mark.detached || mark.thoughtOnly) ui.manage.details(mark, () => this.render());
            else return ui.locate(mark, () => this.render());
          },
          'hl-item',
        );
        main.style.setProperty('--hl-color', ui.color(mark.color));
        if (this.multi) {
          main.setAttribute('aria-pressed', String(checked));
          main.prepend(el('span', 'hl-tick', checked ? [...this.selected].indexOf(mark.id) + 1 : ''));
        }
        const wrapper = row(main);
        wrapper.classList.add('hl-result');
        if (!this.multi)
          wrapper.append(
            button(
              '···',
              () => ui.manage.details(mark, () => this.render()),
              'hl-icon',
              '管理划线 ' + excerpt(mark).slice(0, 20),
            ),
          );
        this.results.append(wrapper);
      }
    }
    if (q.kind)
      this.results.append(
        button(
          '搜索全部划线　›',
          () => {
            const old = { ...q },
              position = this.scroll,
              back = this.back;
            this.back = () => {
              this.query = old;
              this.scroll = position;
              this.back = back;
              this.render();
            };
            q.kind = undefined;
            this.scroll = 0;
            this.render();
          },
          'hl-more',
        ),
      );
    this.results.scrollTop = this.scroll;
    this.footer.replaceChildren();
    this.footer.hidden = !this.multi;
    if (!this.multi) return;
    const ids = [...this.selected];
    if (this.draft) {
      const draft = this.draft;
      const replace = () => {
        if (ui.chat.target !== draft) throw Error('问题已变化，请重新打开。');
        const previous = new Map(draft.refs.map((ref) => [ref.markId, ref]));
        // A retired excerpt can still belong to the saved question. Only remove it in the composer.
        const pinned = draft.refs.filter((ref) => !valid.has(ref.markId));
        draft.refs = ids.map((id) => previous.get(id) || { markId: id });
        for (const ref of pinned) draft.refs.splice([...previous.values()].indexOf(ref), 0, ref);
        ui.chat.open(draft, true);
      };
      const review = button('已选 ' + ids.length + ' 条', () => this.review());
      review.disabled = !ids.length;
      this.footer.append(review, button('更新引用', replace, 'hl-primary'));
      return;
    }
    const primary = ui.chat.target ? '加入当前' : '一起讨论';
    this.footer.append(
      button('已选 ' + ids.length + ' 条', () => this.review()),
      button('管理', () => ui.manage.batch(ids, () => this.render()), 'hl-minor'),
      button(primary, () => ui.chat.use(ids), 'hl-primary'),
      button('⌄', () => ui.chat.choose(ids, () => this.render()), 'hl-icon', '加入已有讨论'),
    );
    for (const b of this.footer.children) b.disabled = !ids.length;
  }
  review() {
    const ids = [...this.selected];
    const content = stack();
    ids.forEach((id, index) => {
      const mark = this.ui.mark(id);
      const action = row(
        button('上移', () => {
          ids.splice(index, 1);
          ids.splice(index - 1, 0, id);
          this.selected = new Set(ids);
          this.review();
        }),
        button('移除', () => {
          this.selected.delete(id);
          if (this.selected.size) this.review();
          else this.render();
        }),
      );
      action.firstChild.disabled = index === 0;
      content.append(
        stack(small(index + 1 + ' · ' + sourceLabel(mark)), el('p', 'hl-quote', excerpt(mark)), action),
      );
    });
    this.ui.present(
      '已选 ' + ids.length + ' 条',
      content,
      row(button('继续选择', () => this.render(), 'hl-primary')),
      () => this.render(),
    );
  }
}
