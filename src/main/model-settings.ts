import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';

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

const defaults = { baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash' };
const lockedMessage = '无法读取保存的模型配置。请解锁 macOS 钥匙串后重开应用，或重新保存配置。';
let saved: ModelConfiguration | undefined;
let loadError = '';
let loading = false;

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

  const ready = (async () => {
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
    async status() {
      await ready;
      return currentStatus();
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
        saved = configuration;
        loadError = '';
        return currentStatus();
      });
      pending = operation.catch(() => {});
      return operation;
    },
  };
}
