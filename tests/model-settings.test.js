import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createModelSettings, modelConfiguration } from '../src/main/model-settings.ts';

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

function developmentEnv(t) {
  const data = { DEEPSEEK_BASE_URL: 'https://example.org/v1', DEEPSEEK_MODEL: 'development', DEEPSEEK_API_KEY: 'fixture-development-key' };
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
