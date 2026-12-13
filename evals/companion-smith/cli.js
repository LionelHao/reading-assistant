import '../../src/main/ai/observability/bootstrap.ts';
import { parseArgs, parseEnv } from 'node:util';
import { setTimeout as pause } from 'node:timers/promises';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { traceSettings } from '../../src/main/ai/observability/transport.ts';
import { project } from './project.js';
import { preview } from './preview.js';
import { batchId, publish } from './publish.js';

async function main() {
  const {
    values: { operation, approved, out },
  } = parseArgs({
    options: {
      operation: { type: 'string', default: 'preview' },
      approved: { type: 'string' },
      out: { type: 'string' },
    },
  });
  if (operation === 'preview') {
    const { payload, digest } = project();
    if (out) writeFileSync(out, preview(payload, digest), { flag: 'wx', mode: 0o600 });
    console.log(
      '仅本地预览',
      digest,
      payload.experiments.map((x) => x.body.results.length),
    );
    return;
  }
  if (approved !== batchId || out) throw Error('未确认');
  const env = { ...(existsSync('.env') ? parseEnv(readFileSync('.env', 'utf8')) : {}), ...process.env };
  const config = traceSettings(env);
  if (config?.mode !== 'full') throw Error('缺少 full 配置');
  const secrets = Object.entries(env)
    .filter(([key]) => /(?:_API_KEY|_TOKEN|_PASSWORD)$/u.test(key))
    .map(([, v]) => v)
    .filter(Boolean);
  const reports = await publish({
    approval: approved,
    mode: config.mode,
    key: config.key,
    secrets,
    operation,
    dir: '.companion-reports/langsmith-' + batchId,
    // Throttle historical run queries. A rejected read stops the check,
    // never another upload or model call.
    send: async (url, init) => {
      if (url.endsWith('/runs/query')) await pause(4500);
      const response = await globalThis.fetch(url, init);
      if (response.status === 429) {
        const seconds = Number(response.headers.get('retry-after'));
        if (Number.isFinite(seconds) && seconds > 0) console.warn('服务建议等待秒数', seconds);
      }
      return response;
    },
  });
  if (operation === 'verify') {
    console.log(JSON.stringify(reports));
    const file = 'docs/validation/companion-regression/langsmith-receipt.json';
    if (!existsSync(file)) writeFileSync(file, JSON.stringify({ batchId, reports }, null, 2), { flag: 'wx' });
  }
}
main().catch((e) => {
  const safe =
    /^(?:服务返回 HTTP \d{3}|LangSmith (?:只读核验未完成(?:（HTTP \d{3}）)?，请凭回执核对。|回读与实验记录不一致，请保留回执核对。)|未通过出站校验|子节点尚未全部核实|未确认|缺少 full 配置|回执不匹配|回执无效|写入未确认|根节点绑定失败)$/u;
  console.error(
    '补录停止。',
    safe.test(e.message) ? e.message : '请核对本地预览、授权、配置和已写入回执。不会自动重发。',
  );
  process.exitCode = 1;
});
