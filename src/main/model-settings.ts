import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { z } from 'zod';

interface ModelConfiguration {
  baseUrl: string;
  model: string;
  apiKey: string;
}

interface SecureStorage {
  isAsyncEncryptionAvailable(): Promise<boolean>;
  encryptStringAsync(value: string): Promise<Buffer>;
  decryptStringAsync(value: Buffer): Promise<{ result: string }>;
}

const storedSearchSettings = z.strictObject({
  enabled: z.boolean(),
  proxyCompatibility: z.boolean().default(false),
  apiKey: z.string().trim().max(4096).regex(/^[^\r\n]*$/u),
});
const searchInput = storedSearchSettings.partial({ apiKey: true }).extend({
  proxyCompatibility: z.boolean().optional(),
  action: z.enum(['remove_key', 'reset_unreadable']).optional(),
});
type SearchPreferences = z.infer<typeof storedSearchSettings>;

const defaults = { baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash' };
const lockedMessage = '无法读取保存的模型配置。请解锁 macOS 钥匙串后重开应用，或重新保存配置。';
let saved: ModelConfiguration | undefined;
let loadError = '';
let loading = false;
let searchPreferences: SearchPreferences | undefined;
let searchError = '';
let searchReady = false;

/** 已保存的设置优先，开发环境仍可通过 .env 配置。 */
export function modelConfiguration(): ModelConfiguration {
  if (loading || loadError) return { ...defaults, apiKey: '' };
  return saved || {
    baseUrl: process.env.DEEPSEEK_BASE_URL?.trim() || defaults.baseUrl,
    model: process.env.DEEPSEEK_MODEL?.trim() || defaults.model,
    apiKey: process.env.DEEPSEEK_API_KEY?.trim() || '',
  };
}

function endpoint(value: string) {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || url.search) {
      throw new Error();
    }
    return url.href.replace(/\/+$/, '');
  } catch {
    throw new Error('请输入有效的 HTTP 或 HTTPS 模型服务地址，地址中请勿包含凭据、查询参数或片段。');
  }
}

function searchCredential() {
  if (searchPreferences?.apiKey) return { source: 'dedicated', key: searchPreferences.apiKey };
  const fromEnv = process.env.DEEPSEEK_SEARCH_API_KEY?.trim();
  if (fromEnv) return { source: 'development', key: fromEnv };
  const { baseUrl, apiKey } = modelConfiguration();
  const url = URL.parse(baseUrl);
  if (apiKey && url?.origin === 'https://api.deepseek.com' && !url.username && !url.password &&
      !url.search && !url.hash && /^\/(?:v1\/?)?$/.test(url.pathname)) {
    return { source: 'model', key: apiKey };
  }
  return { source: 'none', key: '' };
}

/** A closed or unreadable preference never grants access to a provider credential. Main process only. */
export function webSearchConfiguration(): SearchPreferences {
  if (!searchReady || searchError || !searchPreferences?.enabled) {
    return { enabled: false, proxyCompatibility: false, apiKey: '' };
  }
  return { enabled: true, proxyCompatibility: searchPreferences.proxyCompatibility, apiKey: searchCredential().key };
}

async function saveEncrypted(file: string, storage: SecureStorage, configuration: ModelConfiguration | SearchPreferences) {
  let encrypted: Buffer;
  try {
    if (!await storage.isAsyncEncryptionAvailable()) throw new Error();
    encrypted = await storage.encryptStringAsync(JSON.stringify(configuration));
  } catch {
    throw new Error('macOS 钥匙串不可用，当前配置未保存。请解锁钥匙串后重试。');
  }
  const draft = file + '.' + randomUUID();
  try {
    await writeFile(draft, encrypted, { mode: 0o600, flag: 'wx' });
    await rename(draft, file);
  } finally {
    await rm(draft, { force: true });
  }
}

function decode(value: string): ModelConfiguration {
  const parsed = JSON.parse(value);
  if (typeof parsed?.baseUrl !== 'string' || typeof parsed.model !== 'string' ||
      typeof parsed.apiKey !== 'string' || !parsed.model || !parsed.apiKey) {
    throw new Error(lockedMessage);
  }
  return { baseUrl: endpoint(parsed.baseUrl), model: parsed.model, apiKey: parsed.apiKey };
}

/** 在主进程管理加密配置，传给窗口的状态从不包含密钥。 */
export function createModelSettings(file: string, storage: SecureStorage) {
  saved = undefined;
  loadError = '';
  loading = true;
  searchReady = false;
  searchPreferences = undefined;
  searchError = '';
  const searchFile = file + '.web-search';

  const modelReady = (async () => {
    try {
      const bytes = await readFile(file);
      if (!await storage.isAsyncEncryptionAvailable()) throw new Error();
      saved = decode((await storage.decryptStringAsync(bytes)).result);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') loadError = lockedMessage;
    } finally {
      loading = false;
    }
  })();

  const preferencesReady = (async () => {
    try {
      const encrypted = await readFile(searchFile);
      if (!await storage.isAsyncEncryptionAvailable()) throw new Error();
      searchPreferences = storedSearchSettings.parse(JSON.parse((await storage.decryptStringAsync(encrypted)).result));
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        searchPreferences = { enabled: true, proxyCompatibility: false, apiKey: '' };
      } else {
        searchError = '无法读取联网搜索设置，联网已关闭。可解锁钥匙串后重新打开应用，或勾选重置并保存。';
      }
    }
  })();
  const ready = Promise.all([modelReady, preferencesReady]).then(() => { searchReady = true; });

  function searchStatus() {
    return {
      enabled: searchReady && !searchError && Boolean(searchPreferences?.enabled),
      proxyCompatibility: Boolean(searchPreferences?.proxyCompatibility),
      keySource: searchError ? 'none' : searchCredential().source,
      error: searchError || null,
    };
  }

  function currentStatus() {
    const { model, baseUrl, apiKey } = modelConfiguration();
    // 开发环境的地址可能含私有参数，窗口只展示可编辑的服务地址。
    let visibleEndpoint = '';
    try {
      const url = new URL(baseUrl);
      url.username = url.password = url.search = url.hash = '';
      visibleEndpoint = url.href.replace(/\/+$/, '');
    } catch { /* allow replacement of a malformed development value */ }
    return {
      model,
      baseUrl: visibleEndpoint,
      configured: Boolean(apiKey),
      source: saved ? 'app' : apiKey ? 'development' : 'none',
      error: loadError || null,
    };
  }

  let pending: Promise<unknown> = ready;
  return {
    ready,
    async status() {
      await ready;
      return currentStatus();
    },

    async webSearchStatus() {
      await ready;
      return searchStatus();
    },

    saveWebSearch(input: unknown) {
      const operation = pending.then(async () => {
        const parsed = searchInput.safeParse(input);
        if (!parsed.success) throw new Error('联网搜索设置无效。');
        const { enabled, apiKey, action } = parsed.data;
        if (searchError && action !== 'reset_unreadable') throw new Error(searchError);
        if (action === 'reset_unreadable' && !searchError) throw new Error('当前联网设置可以读取，请重新打开设置。');
        if (action === 'remove_key' && apiKey) throw new Error('移除密钥时请保留密钥输入框为空。');
        const previousKey = action ? '' : searchPreferences?.apiKey;
        const proxyCompatibility = parsed.data.proxyCompatibility ?? searchPreferences?.proxyCompatibility ?? false;
        const next = { enabled, proxyCompatibility, apiKey: apiKey || previousKey || '' };
        await saveEncrypted(searchFile, storage, next);
        searchPreferences = next;
        searchError = '';
        return searchStatus();
      });
      pending = operation.catch(() => {});
      return operation;
    },

    save(input: unknown) {
      const operation = pending.then(async () => {
        if (!input || typeof input !== 'object' || !('baseUrl' in input) || !('model' in input) ||
            typeof input.baseUrl !== 'string' || typeof input.model !== 'string') {
          throw new Error('请输入模型服务地址和模型名称。');
        }
        const baseUrl = endpoint(input.baseUrl.trim());
        const model = input.model.trim();
        if (!model) throw new Error('请输入模型名称。');
        const supplied = 'apiKey' in input && typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
        const previous = modelConfiguration();
        const apiKey = supplied || (previous.baseUrl.replace(/\/+$/, '') === baseUrl ? previous.apiKey : '');
        if (!apiKey) throw new Error('请为此服务地址输入模型密钥。');

        const configuration = { baseUrl, model, apiKey };
        await saveEncrypted(file, storage, configuration);
        saved = configuration;
        loadError = '';
        return currentStatus();
      });
      pending = operation.catch(() => {});
      return operation;
    },
  };
}
