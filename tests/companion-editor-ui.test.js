import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { JSDOM } from 'jsdom';

const html = await readFile(new URL('../src/renderer/index.html', import.meta.url), 'utf8');

async function fixture(t) {
  const { window } = new JSDOM(html);
  const { document, Option } = window;
  Object.assign(globalThis, { window, document, Option });
  t.after(() => {
    window.close();
    for (const key of ['window', 'document', 'Option']) delete globalThis[key];
  });
  const $ = (selector) => document.querySelector(selector);
  const all = (selector) => [...document.querySelectorAll(selector)];
  const input = (selector, value) => {
    const field = $(selector);
    field.value = value;
    field.dispatchEvent(new window.Event('input', { bubbles: true }));
  };
  for (const dialog of all('dialog')) {
    dialog.showModal = () => {
      dialog.open = true;
    };
    dialog.close = () => {
      dialog.open = false;
      dialog.dispatchEvent(new window.Event('close'));
    };
  }
  const profiles = ['博远', '砚秋', '问川', '明辨', '知行', '求真'].map((name, i) => ({
    id: 'p' + i,
    name,
    description: name + '的思考角度',
    soul: name + '的原始人格',
    kind: 'builtin',
    version: 2,
    invite: true,
  }));
  const originals = structuredClone(profiles);
  const writes = [];
  const events = new Set();
  const changed = () => Promise.all([...events].map((fn) => fn()));
  const single = (id) => profiles.find((p) => p.id === id);
  function commit(input, entry) {
    writes.push(input);
    if (single(entry.id)) Object.assign(single(entry.id), entry);
    else profiles.push(entry);
    void changed();
    return structuredClone(entry);
  }
  const settings = {
    companions: async () => ({
      profiles: profiles.map(({ id, name, description, version, invite, kind }) => ({
        id,
        name,
        description,
        version,
        invite,
        kind,
      })),
      preferences: { defaultId: 'p0', sources: { shelf: true } },
      warnings: ['一份损坏的本机档案已跳过。'],
    }),
    onCompanionsChanged(fn) {
      events.add(fn);
      return () => events.delete(fn);
    },
    getCompanion: async (id) => structuredClone(single(id)),
    createCompanion: async (input) => commit(input, { ...input, id: 'p6', version: 1, kind: 'custom' }),
    updateCompanion: async (input) =>
      commit(input, { ...input, version: input.version + 1, kind: 'override' }),
    restoreCompanion: async (input) =>
      commit(input, {
        ...originals.find((p) => p.id === input.id),
        version: input.version + 1,
      }),
    model: async () => ({}),
    webSearch: async () => ({}),
    vault: async () => ({ preferences: {} }),
  };
  window.readingAssistant = {
    settings,
    discussion: { list: async () => [] },
    reflection: { snapshot: async () => ({ questions: [], reviews: [], marks: [], settings: {} }) },
  };
  await import('../src/renderer/settings-panel.js?' + crypto.randomUUID());
  const open = async () => {
    $('#open-settings').click();
    await settle();
    $('#settings-manage-companions').click();
    await settle();
  };
  return { $, all, input, settings, open, writes, profiles, changed };
}

test('049 AC-1 新建时仅模板无法保存，预览不提供可加载资源，保存保留未提交偏好', async (t) => {
  const { $, all, input, open, writes } = await fixture(t);
  await open();
  assert.match($('#settings-companion-warnings').textContent, /损坏/);
  $('#settings-default-companion').value = 'p2';
  assert.equal($('#settings-companions-form input[type=checkbox]'), null);
  $('#companion-new').click();
  assert.equal($('#companion-invite').checked, false);
  input('#companion-name', '问川');
  assert.match($('#companion-editor-status').textContent, /同名/);
  input('#companion-name', '望舒');
  input('#companion-description', '关注反例');
  assert.equal($('#companion-save').disabled, true);
  input('#companion-soul', '甲'.repeat(6001));
  assert.equal($('#companion-save').disabled, true);
  const soul = '## 先看反例\n<img src=x> ![替代文字](https://example.org/x) [外链](https://example.org)';
  input('#companion-soul', soul);
  $('#companion-preview-toggle').click();
  assert.equal($('#companion-preview h2').textContent, '先看反例');
  assert.equal($('#companion-preview').querySelector('img,a,script,iframe'), null);
  assert.match($('#companion-preview').textContent, /<img src=x> 替代文字 外链/);
  assert.deepEqual(writes, []);
  $('#companion-editor').dispatchEvent(new window.KeyboardEvent('keydown', { key: 's', metaKey: true }));
  await settle();
  assert.deepEqual(writes, [{ name: '望舒', description: '关注反例', soul, invite: false }]);
  assert.equal($('#companion-preview').hidden, true);
  assert.equal(all('#companion-list button').length, 7);
  assert.equal($('#settings-default-companion option[value=p6]').textContent, '望舒');
  assert.equal($('#settings-default-companion').value, 'p2');
  assert.equal($('#settings-companions-form input[type=checkbox]'), null);
  assert.equal($('#companion-restore').hidden, true);
});

test('049 AC-1 复制不带邀请许可，切换和关闭均可撤回放弃操作，保存失败保留草稿', async (t) => {
  const { $, input, open, settings, writes } = await fixture(t);
  await open();
  $('#companion-copy').click();
  assert.equal($('#companion-name').value, '');
  assert.equal($('#companion-soul').value, '博远的原始人格');
  assert.equal($('#companion-invite').checked, false);
  input('#companion-name', '新朋友');
  $('#companion-invite').click();
  input('#companion-description', '另一角度');
  assert.equal($('#companion-invite').checked, false);
  settings.createCompanion = async () => {
    throw Error('保存失败');
  };
  $('#companion-save').click();
  await settle();
  assert.match($('#companion-editor-status').textContent, /保存失败/);
  $('[data-companion-id=p1]').click();
  assert.equal($('#companion-confirm').open, true);
  $('#companion-confirm-cancel').click();
  assert.equal($('#companion-name').value, '新朋友');
  $('#companion-editor').dispatchEvent(new window.Event('cancel', { cancelable: true }));
  assert.equal($('#companion-confirm').open, true);
  $('#companion-confirm-accept').click();
  assert.equal($('#companion-editor').open, false);
  assert.equal($('#companion-soul').value, '');
  assert.deepEqual(writes, []);
});

test('049 AC-1 改名重置邀请许可，主动勾选后可保存，恢复需确认并沿用最新修订号', async (t) => {
  const { $, input, open, writes } = await fixture(t);
  await open();
  input('#companion-soul', '新的人格');
  assert.equal($('#companion-invite').checked, true);
  input('#companion-name', '新名字');
  assert.equal($('#companion-invite').checked, false);
  $('#companion-invite').click();
  $('#companion-save').click();
  await settle();
  assert.deepEqual(writes, [
    { id: 'p0', version: 2, name: '新名字', description: '博远的思考角度', soul: '新的人格', invite: true },
  ]);
  assert.equal($('#companion-restore').hidden, false);
  $('#companion-restore').click();
  assert.equal(writes.length, 1);
  $('#companion-confirm-accept').click();
  await settle();
  assert.deepEqual(writes[1], { id: 'p0', version: 3 });
  assert.equal($('#companion-name').value, '博远');
  assert.equal($('#companion-soul').value, '博远的原始人格');
  assert.equal($('#companion-restore').hidden, true);
});

test('049 AC-1 名册通知刷新讨论与思想回顾，保留草稿和手动选择的两人交叉模式', async (t) => {
  const { $, all, profiles, changed, input } = await fixture(t);
  const { createDiscussionPanel } = await import(
    '../src/renderer/discussion-panel.js?' + crypto.randomUUID()
  );
  const panel = createDiscussionPanel({
    onVisibility() {},
    onChanged() {},
    openSource() {},
    sameAnchor() {},
  });
  panel.setDocument({ id: 'book' });
  await panel.open({ anchor: { text: '划线' } });
  $('#companion-add').click();
  $('[data-partner-id=p2]').click();
  $('#companion-exchange').click();
  input('#discussion-question', '讨论草稿');
  $('#discussion-reflection').click();
  await settle();
  input('#reflection-topic', '回顾草稿');
  input('#reflection-from', '2025-01-01');
  $('#reflection-exchange').click();
  profiles.push({ ...profiles[0], id: 'p6', name: '望舒', kind: 'custom' });
  profiles[2].name = '问舟';
  await changed();
  assert.equal($('#discussion-question').value, '讨论草稿');
  assert.match($('#companion-chips').textContent, /博远.*问舟/);
  assert.equal($('#companion-exchange').checked, true);
  assert.equal($('#reflection-topic').value, '回顾草稿');
  assert.equal($('#reflection-from').value, '2025-01-01');
  assert.equal($('#reflection-exchange').checked, true);
  assert.equal(all('#reflection-partners input:checked').length, 2);
  assert.equal(all('#reflection-partners input').length, 7);
  assert.match($('#reflection-partners').textContent, /问舟.*望舒/);
  $('#companion-switch').click();
  $('[data-partner-id=p6]').click();
  assert.match($('#companion-switch').textContent, /望舒/);
});
