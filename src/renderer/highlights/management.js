import { button, check, dot, el, field, line, row, small, stack } from './elements.js';
import { cut, excerpt, markInput, onlyText, sourceLabel } from './model.js';

export class Management {
  constructor(ui) {
    this.ui = ui;
  }
  colors(ids, back, compact = false) {
    const ui = this.ui;
    const tray = el('div', 'hl-ribbon hl-palette');
    for (const color of ui.current().colors) {
      const selected = ids.every((id) => ui.mark(id)?.color === color.id);
      const option = button(
        dot(color.hex, selected),
        () => this.paint(ids, color.id, back),
        'hl-icon',
        color.name,
      );
      option.setAttribute('aria-pressed', String(selected));
      tray.append(option);
    }
    tray.append(button('＋', () => this.palette(ids, back), 'hl-icon', '添加更多颜色'));
    if (!compact)
      tray.append(button('命名', () => this.palette(ids, back, ui.mark(ids[0]).color), 'hl-minor'));
    return tray;
  }
  async paint(ids, color, back) {
    const ui = this.ui;
    const old = new Map();
    for (const id of ids) {
      const value = ui.mark(id).color;
      if (!old.has(value)) old.set(value, []);
      old.get(value).push(id);
    }
    await ui.change({ type: 'paint', ids, color });
    ui.setColor(color);
    back();
    ui.notify('已换色 · ' + ui.colorName(color), async () => {
      for (const [prior, group] of old) await ui.change({ type: 'paint', ids: group, color: prior });
      back();
    });
  }
  palette(ids, back, edit) {
    const ui = this.ui;
    const existing = ui.current().colors.find((c) => c.id === edit);
    const picker = field('input', '选择颜色', '');
    picker.type = 'color';
    picker.value = existing?.hex || '#729cdc';
    const name = field('input', '给颜色命名', existing?.name || '');
    name.maxLength = 24;
    const swatches = row();
    for (const color of [
      '#ED9984',
      '#E9A955',
      '#ECC353',
      '#91C985',
      '#66C6BE',
      '#729CDC',
      '#AB8BDB',
      '#D58DB1',
    ]) {
      swatches.append(
        button(
          dot(color, false),
          () => {
            picker.value = color;
            name.focus();
          },
          'hl-icon',
          color,
        ),
      );
    }
    const save = button(
      edit ? '保存颜色' : '保存并使用',
      async () => {
        const id = existing?.id || crypto.randomUUID();
        await ui.change({ type: 'color', color: { id, name: name.value.trim(), hex: picker.value } });
        if (existing) back();
        else await this.paint(ids, id, back);
      },
      'hl-primary',
    );
    name.oninput = () => {
      save.disabled = !name.value.trim();
    };
    name.oninput();
    ui.present(
      edit ? '编辑颜色' : '添加颜色',
      stack(swatches, row(picker, name), small('颜色和名称在个人工作区共用。最近使用的颜色只在本机记住。')),
      row(save),
      back,
    );
    name.focus();
  }
  show(mark, rect) {
    const ui = this.ui;
    const done = () => {
      ui.hideTools();
      if (ui.standalone && ui.mode === 'sheet') ui.hide();
    };
    const back = () => this.show(ui.mark(mark.id), rect);
    const tray = row(
      this.colors([mark.id], ui.standalone ? () => ui.show([mark.id]) : done, true),
      ui.chat.primary(mark, done),
      button(
        '···',
        () => {
          done();
          this.details(mark, ui.standalone ? () => ui.show([mark.id]) : undefined);
        },
        'hl-icon',
        '更多划线操作',
      ),
    );
    ui.float(tray, rect, back);
  }
  details(mark, back) {
    const ui = this.ui;
    const id = mark.id;
    const close = back || (() => ui.close());
    const again = () => this.details(ui.mark(id), back);
    const linked = ui.chat.links(mark);
    const body = stack(
      small(sourceLabel(mark)),
      el('p', 'hl-quote', mark.thoughtOnly ? mark.thought : excerpt(mark)),
    );
    if (mark.detached) body.append(small('原书已移除，重新加入同一版本后可回到原文。'));
    if (!mark.thoughtOnly) {
      const thought = field('textarea', '写下想法', mark.thought || '');
      thought.rows = 2;
      const save = button('保存想法', async () => {
        await ui.change({ type: 'mark', mark: markInput({ ...mark, thought: thought.value.trim() }) });
        again();
        ui.notify('想法已保存');
      });
      save.hidden = true;
      thought.oninput = () => {
        save.hidden = thought.value === (mark.thought || '');
      };
      body.append(
        this.colors([id], close),
        thought,
        row(
          save,
          button('调整划线', () =>
            this.trim(
              mark.parts,
              mark.parts,
              async (parts) => {
                await ui.change({ type: 'mark', mark: markInput({ ...mark, parts }) });
                again();
              },
              again,
            ),
          ),
          button('再选几条', () => ui.catalog.open(undefined, undefined, { selected: [id], back: again })),
        ),
      );
      const extra = ui.sources.actions(mark);
      if (extra?.length)
        body.append(
          row(
            ...extra.map(([name, action]) =>
              button(name, () => {
                ui.close();
                action();
              }),
            ),
          ),
        );
    }
    if (linked.length)
      body.append(
        el('strong', '', '相关讨论'),
        ...linked.map((t) => line(t.title, t.route, () => ui.chat.resume(t))),
      );
    const footer = row();
    if (!mark.thoughtOnly) {
      footer.append(
        button('取消划线', () => this.remove([id], again, close), 'hl-danger'),
        button('加入已有讨论', () => ui.chat.choose([id], again)),
        button(linked.length ? '另开讨论' : '讨论', () => ui.chat.start([id]), 'hl-primary'),
      );
    }
    ui.present(mark.thoughtOnly ? '保留的想法' : '管理划线', body, footer, back);
  }
  batch(ids, back) {
    const body = stack(small('包括被当前搜索或颜色筛选隐藏的条目。'), this.colors(ids, back));
    for (const id of ids) {
      const m = this.ui.mark(id);
      body.append(small(sourceLabel(m)), el('span', 'hl-clamp', excerpt(m)));
    }
    this.ui.present(
      '管理 ' + ids.length + ' 条划线',
      body,
      row(button('取消这些划线', () => this.remove(ids, back, back), 'hl-danger')),
      back,
    );
  }
  remove(ids, back, done) {
    const ui = this.ui;
    const marks = ids.map((id) => ui.mark(id));
    const thoughts = marks.filter((m) => m.thought);
    const linked = new Set(marks.flatMap((m) => ui.chat.links(m).map((t) => t.id)));
    const keep = new Set(thoughts.map((m) => m.id));
    const body = stack(
      el('p', '', '原文与已发引用不变。个人划线会从本人设备移除。'),
      small('关联 ' + linked.size + ' 场讨论 · ' + thoughts.length + ' 条想法'),
    );
    for (const mark of thoughts) {
      body.append(
        check('保留「' + mark.thought + '」', true, (on) => {
          if (on) keep.add(mark.id);
          else keep.delete(mark.id);
        }),
      );
    }
    const confirm = button(
      '确认取消',
      async () => {
        for (const keepThought of [true, false]) {
          const selected = ids.filter((id) => keep.has(id) === keepThought);
          if (selected.length) await ui.change({ type: 'remove', ids: selected, keepThought });
        }
        done();
        ui.notify('已取消 ' + ids.length + ' 条划线', async () => {
          for (const mark of marks) await ui.change({ type: 'mark', mark: markInput(mark) });
          done();
        });
      },
      'hl-danger',
    );
    ui.present('取消 ' + ids.length + ' 条划线？', body, row(button('先不取消', back), confirm), back);
  }
  trim(initial, original, save, back, quote = false) {
    const ui = this.ui;
    const history = [initial];
    const show = () => {
      const parts = history.at(-1);
      const apply = (next) => {
        history.push(next);
        show();
      };
      const undo = button('撤销', () => {
        history.pop();
        show();
      });
      undo.disabled = history.length === 1;
      const body = stack(
        small(quote ? '只调整这次问题中的引用，原划线不变。' : '选中要删的文字，可从中间移除页码、图注。'),
        row(
          button('只留正文', () => apply(onlyText(parts))),
          undo,
          button('恢复原样', () => apply(original)),
        ),
      );
      parts.forEach((part, index) => {
        const box = field('textarea', '第 ' + (index + 1) + ' 段', part.text);
        box.readOnly = true;
        box.rows = Math.min(9, Math.max(2, Math.ceil(part.text.length / 20)));
        const remove = button('删除选中', () =>
          apply(cut(parts, index, box.selectionStart, box.selectionEnd)),
        );
        const keep = button('只留选中', () =>
          apply(cut(parts, index, box.selectionStart, box.selectionEnd, true)),
        );
        remove.disabled = keep.disabled = true;
        box.onselect = box.onkeyup = () => {
          remove.disabled = keep.disabled = box.selectionStart === box.selectionEnd;
        };
        body.append(
          stack(
            small(part.page ? '第 ' + part.page + ' 页' : '第 ' + (index + 1) + ' 段'),
            box,
            row(
              remove,
              keep,
              button('移除整段', () => apply(parts.filter((_, i) => i !== index)), 'hl-danger'),
            ),
          ),
        );
      });
      if (!parts.length) body.append(small('至少保留一段正文，或恢复原样。'));
      const commit = button(quote ? '更新引用' : '保存划线', () => save(parts), 'hl-primary');
      commit.disabled = !parts.length;
      ui.present(quote ? '调整本次引用' : '调整划线', body, row(commit), back);
    };
    show();
  }
}
