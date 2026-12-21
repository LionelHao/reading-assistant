// No desktop configuration, publisher, model key, trace session or automatic refresh.
import './offline-env.js';
import { startPersonalRag } from '../src/main/bootstrap/personal-rag.js';
import { homedir } from 'node:os';
import { join } from 'node:path';

try {
  const service = await startPersonalRag(
    process.argv[2] ?? join(homedir(), 'Library/Application Support/ReadingRAG/config.json'),
  );
  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    await service.close();
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  console.log('RAG v1 ready', new URL(service.origin).port);
} catch {
  console.error('个人检索服务无法启动，请检查配置、权限、证书与端口。');
  process.exitCode = 1;
}
