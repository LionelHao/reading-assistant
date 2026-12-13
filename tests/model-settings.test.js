import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { createModelSettings, modelConfiguration, webSearchConfiguration } from '../src/main/model-settings.ts';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'reading-model-settings-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const key = randomBytes(32);
  const storage = {
    isAsyncEncryptionAvailable: async () => true,
    async encryptStringAsync(value) {
      const nonce = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, nonce);
      const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
      return Buffer.concat([nonce, cipher.getAuthTag(), encrypted]);
    },
    async decryptStringAsync(value) {
      const decipher = createDecipheriv('aes-256-gcm', key, value.subarray(0, 12));
      decipher.setAuthTag(value.subarray(12, 28));
      return { result: Buffer.concat([decipher.update(value.subarray(28)), decipher.final()]).toString('utf8') };
    },
  };
  return { file: join(dir, 'model-settings.enc'), storage };
}

function developmentEnv(t, overrides = {}) {
  const data = { DEEPSEEK_BASE_URL: 'https://example.org/v1', DEEPSEEK_MODEL: 'development', DEEPSEEK_API_KEY: 'fixture-development-key',
    DEEPSEEK_SEARCH_API_KEY: '', ...overrides };
  for (const [name, value] of Object.entries(data)) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
}

test('应用配置加密持久化，状态不返回密钥且重开优先使用已保存配置', async t => {
  developmentEnv(t);
  const { file, storage } = await fixture(t);
  const settings = createModelSettings(file, storage);
  assert.equal((await settings.status()).source, 'development');
  const apiKey = 'fixture-app-key';
  const configuration = { baseUrl: 'https://other.example.org/v1/', model: 'installed', apiKey };
  const saved = await settings.save(configuration);
  assert.deepEqual(saved, { baseUrl: 'https://other.example.org/v1', model: 'installed', configured: true, source: 'app', error: null });
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.ok(!(await readFile(file)).includes(apiKey));
  const restarted = createModelSettings(file, storage);
  assert.deepEqual(await restarted.status(), saved);
  assert.equal(modelConfiguration().apiKey, apiKey);
});

test('旧配置默认允许显式查网，网关密钥绝不用于官方搜索，独立搜索密钥仅保存在主进程', async t => {
  developmentEnv(t);
  const { file, storage } = await fixture(t);
  await writeFile(file, await storage.encryptStringAsync(JSON.stringify({
    model: 'legacy', baseUrl: 'https://custom.example/v1', apiKey: 'gateway-key',
  })));
  const settings = createModelSettings(file, storage);
  assert.deepEqual(webSearchConfiguration(), { enabled: false, proxyCompatibility: false, apiKey: '' });
  assert.deepEqual(await settings.webSearchStatus(), { enabled: true, proxyCompatibility: false, keySource: 'none', error: null });
  assert.deepEqual(webSearchConfiguration(), { enabled: true, proxyCompatibility: false, apiKey: '' });
  const apiKey = 'sample-private-official-search-key';
  const state = await settings.saveWebSearch({ enabled: true, apiKey });
  assert.deepEqual(state, { enabled: true, proxyCompatibility: false, keySource: 'dedicated', error: null });
  assert.equal(webSearchConfiguration().apiKey, apiKey);
  await settings.save({ baseUrl: 'https://api.deepseek.com', model: 'official', apiKey: 'official-model-key' });
  assert.equal(webSearchConfiguration().apiKey, apiKey);
  assert.ok(!(await readFile(file + '.web-search')).includes(apiKey));
  const restart = createModelSettings(file, storage);
  await restart.ready;
  assert.equal(webSearchConfiguration().apiKey, apiKey);
  assert.equal((await restart.status()).configured, true);
});

test('无生成密钥即可关闭联网；重启读取期间、损坏配置均拒绝出站', async t => {
  developmentEnv(t, { DEEPSEEK_API_KEY: '', DEEPSEEK_SEARCH_API_KEY: 'separate-search' });
  const { file, storage } = await fixture(t);
  const settings = createModelSettings(file, storage);
  assert.equal((await settings.status()).configured, false);
  await settings.saveWebSearch({ enabled: false });
  const restart = createModelSettings(file, storage);
  assert.deepEqual(webSearchConfiguration(), { enabled: false, proxyCompatibility: false, apiKey: '' });
  await restart.ready;
  assert.equal((await restart.webSearchStatus()).enabled, false);
  assert.deepEqual(webSearchConfiguration(), { enabled: false, proxyCompatibility: false, apiKey: '' });
  await restart.saveWebSearch({ enabled: true });
  assert.deepEqual(webSearchConfiguration(), { enabled: true, proxyCompatibility: false, apiKey: 'separate-search' });
  await writeFile(file + '.web-search', 'not encrypted settings');
  const damaged = createModelSettings(file, storage);
  assert.match((await damaged.webSearchStatus()).error, /无法读取/);
  assert.deepEqual(webSearchConfiguration(), { enabled: false, proxyCompatibility: false, apiKey: '' });
});

test('沿用模型凭据仅用于指定的 HTTPS 官方接口', async t => {
  developmentEnv(t);
  const { file, storage } = await fixture(t);
  const settings = createModelSettings(file, storage);
  await settings.ready;
  for (const baseUrl of ['https://api.deepseek.com/', 'https://api.deepseek.com/v1']) {
    await settings.save({ baseUrl, model: 'sample', apiKey: 'official-key' });
    assert.equal(webSearchConfiguration().apiKey, 'official-key');
  }
  for (const baseUrl of ['https://api.deepseek.com.example.org', 'http://api.deepseek.com',
    'https://api.deepseek.com:8443', 'https://gateway.example.org/api.deepseek.com']) {
    await settings.save({ baseUrl, model: 'sample', apiKey: 'private-gateway-key' });
    assert.equal(webSearchConfiguration().apiKey, '');
  }
});

test('旧联网配置默认关闭代理兼容，授权只在总开关打开时有效，旧输入保留已存选择', async t => {
  developmentEnv(t);
  const { file, storage } = await fixture(t);
  await writeFile(file + '.web-search', await storage.encryptStringAsync(JSON.stringify({
    enabled: true, apiKey: 'legacy-search',
  })));
  const settings = createModelSettings(file, storage);
  assert.equal((await settings.webSearchStatus()).proxyCompatibility, false);
  assert.deepEqual(webSearchConfiguration(), { enabled: true, proxyCompatibility: false, apiKey: 'legacy-search' });
  await assert.rejects(settings.saveWebSearch({ enabled: true, proxyCompatibility: 'true' }), /无效/);
  await settings.saveWebSearch({ enabled: true, proxyCompatibility: true });
  assert.equal(webSearchConfiguration().proxyCompatibility, true);
  const disabled = await settings.saveWebSearch({ enabled: false });
  assert.equal(disabled.proxyCompatibility, true);
  assert.deepEqual(webSearchConfiguration(), { enabled: false, proxyCompatibility: false, apiKey: '' });
  const reloaded = createModelSettings(file, storage);
  assert.equal((await reloaded.webSearchStatus()).proxyCompatibility, true);
  await reloaded.saveWebSearch({ enabled: true, action: 'remove_key' });
  assert.deepEqual(webSearchConfiguration(), { enabled: true, proxyCompatibility: true, apiKey: '' });
  await reloaded.saveWebSearch({ enabled: true, proxyCompatibility: false });
  assert.equal((await createModelSettings(file, storage).webSearchStatus()).proxyCompatibility, false);
});

test('损坏的联网配置只有显式重置并原子保存成功后才会替换', async t => {
  developmentEnv(t, { DEEPSEEK_SEARCH_API_KEY: 'unused-fallback' });
  const { file, storage } = await fixture(t);
  const path = file + '.web-search';
  const original = await storage.encryptStringAsync(JSON.stringify({ enabled: false, apiKey: 'prior-key' }));
  await writeFile(path, original);
  const replacementKeychain = (await fixture(t)).storage;
  const settings = createModelSettings(file, replacementKeychain);
  const proposed = { enabled: true, apiKey: 'replacement-search' };
  await settings.ready;
  for (const input of [proposed, { ...proposed, action: 'remove_key' }, { ...proposed, action: 'typo' },
    { ...proposed, action: 'reset_unreadable', unexpected: true }]) {
    await assert.rejects(settings.saveWebSearch(input));
  }
  assert.deepEqual(await readFile(path), original);
  assert.deepEqual(webSearchConfiguration(), { enabled: false, proxyCompatibility: false, apiKey: '' });
  replacementKeychain.isAsyncEncryptionAvailable = async () => false;
  await assert.rejects(settings.saveWebSearch({ ...proposed, action: 'reset_unreadable' }), /钥匙串不可用/);
  assert.deepEqual(await readFile(path), original);
  assert.deepEqual(webSearchConfiguration(), { enabled: false, proxyCompatibility: false, apiKey: '' });
  replacementKeychain.isAsyncEncryptionAvailable = async () => true;
  const result = await settings.saveWebSearch({ ...proposed, action: 'reset_unreadable' });
  assert.deepEqual(result, { enabled: true, proxyCompatibility: false, keySource: 'dedicated', error: null });
  assert.deepEqual(webSearchConfiguration(), { ...proposed, proxyCompatibility: false });
  await assert.rejects(settings.saveWebSearch({ enabled: false, action: 'reset_unreadable' }), /可以读取/);
  await createModelSettings(file, replacementKeychain).ready;
  assert.deepEqual(webSearchConfiguration(), { ...proposed, proxyCompatibility: false });
});

test('设置表单留空保留密钥，用户移除后沿用官方密钥，确认重置不会自行开启联网', async t => {
  developmentEnv(t, { DEEPSEEK_BASE_URL: 'https://api.deepseek.com/v1', DEEPSEEK_API_KEY: 'official-model' });
  const { file, storage } = await fixture(t);
  let service = createModelSettings(file, storage);
  await service.saveWebSearch({ enabled: true, apiKey: 'dedicated-search' });
  const dom = new JSDOM(await readFile(new URL('../src/renderer/index.html', import.meta.url), 'utf8'));
  const { window } = dom;
  globalThis.document = window.document;
  globalThis.window = window;
  t.after(() => { dom.window.close(); delete globalThis.window; delete globalThis.document; });
  const element = (id) => document.getElementById(id);
  const panel = element('settings-dialog');
  panel.showModal = () => { panel.open = true; };
  panel.close = () => { panel.open = false; panel.dispatchEvent(new window.Event('close')); };
  let pendingSave;
  window.readingAssistant = { settings: { model: () => service.status(), webSearch: () => service.webSearchStatus(),
    saveWebSearch: (input) => (pendingSave = service.saveWebSearch(input)) } };
  await import('../src/renderer/settings-panel.js');
  const nextTick = () => new Promise(resolve => setImmediate(resolve));
  const open = async () => { element('open-settings').click(); await nextTick(); };
  const save = async () => {
    pendingSave = undefined;
    element('settings-save-web-search').click();
    assert.ok(pendingSave);
    await pendingSave;
    await nextTick();
  };
  await open();
  assert.equal(element('settings-web-remove-row').hidden, false);
  const proxy = element('settings-web-proxy-compatibility');
  assert.match(element(proxy.getAttribute('aria-describedby')).textContent, /全部地址.*虚拟 IP.*Cloudflare 公共 DNS.*网页域名/);
  assert.equal(proxy.checked, false);
  proxy.click();
  assert.equal(webSearchConfiguration().proxyCompatibility, false);
  await save();
  assert.equal(webSearchConfiguration().proxyCompatibility, true);
  assert.equal(webSearchConfiguration().apiKey, 'dedicated-search');
  element('settings-web-remove-key').click();
  assert.equal(element('settings-web-search-key').disabled, true);
  assert.equal(webSearchConfiguration().apiKey, 'dedicated-search');
  await save();
  assert.equal(element('settings-web-remove-row').hidden, true);
  assert.match(element('settings-web-key-status').textContent, /沿用.*模型密钥/);
  await createModelSettings(file, storage).ready;
  assert.equal(webSearchConfiguration().apiKey, 'official-model');
  assert.equal(webSearchConfiguration().proxyCompatibility, true);
  panel.close();
  await writeFile(file + '.web-search', 'damaged');
  service = createModelSettings(file, storage);
  await service.ready;
  await open();
  assert.equal(element('settings-web-reset-row').hidden, false);
  assert.equal(element('settings-save-web-search').disabled, true);
  assert.equal(element('settings-web-search-enabled').checked, false);
  assert.equal(proxy.checked, false);
  assert.equal(proxy.disabled, true);
  element('settings-web-reset').click();
  assert.equal(element('settings-save-web-search').disabled, false);
  assert.equal(await readFile(file + '.web-search', 'utf8'), 'damaged');
  await save();
  assert.equal(element('settings-web-reset-row').hidden, true);
  await createModelSettings(file, storage).ready;
  assert.deepEqual(webSearchConfiguration(), { enabled: false, proxyCompatibility: false, apiKey: '' });
});

test('切换地址不沿用旧服务密钥，钥匙串不可用不覆盖已保存配置', async t => {
  developmentEnv(t);
  const { file, storage } = await fixture(t);
  const settings = createModelSettings(file, storage);
  await settings.save({ baseUrl: 'https://example.org/v1/', model: 'default-key-model' });
  const initial = await readFile(file);
  await assert.rejects(settings.save({ baseUrl: 'https://other.example.org/v1', model: 'wrong' }), /输入模型密钥/);
  storage.isAsyncEncryptionAvailable = async () => false;
  await assert.rejects(settings.save({ baseUrl: 'http://localhost:8001/v1', model: 'local', apiKey: 'local-key' }), /钥匙串不可用/);
  assert.deepEqual(await readFile(file), initial);
  assert.equal(modelConfiguration().model, 'default-key-model');
  const restarted = createModelSettings(file, storage);
  const state = await restarted.status();
  assert.equal(state.configured, false);
  assert.match(state.error, /无法读取保存的模型配置/);
  assert.equal(modelConfiguration().apiKey, '');
});
