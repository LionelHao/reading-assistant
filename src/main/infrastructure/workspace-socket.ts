import { createServer, request, type IncomingMessage } from 'node:http';
import { lstat, readdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { once } from 'node:events';
import { z } from 'zod';
import {
  checkWorkspaceRequest,
  type WorkspaceHandler,
  type WorkspaceRequest,
} from '../application/workspace.ts';
import { digest, RagError, type Device } from '../application/personal-rag.ts';

export const workspaceBody = 8 << 20;
const responseLimit = 128 << 20;
const envelope = z.strictObject({ identity: digest, call: z.unknown() });

async function privateFolder(file: string) {
  const path = dirname(file);
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
    throw new RagError('unavailable');
  return path;
}

async function readBody(input: IncomingMessage, limit: number) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const bytes of input) {
    size += bytes.length;
    if (size > limit) throw new RagError('too_large');
    chunks.push(bytes);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// Only this account can reach the socket. A process-specific name survives
// abnormal exits without overwriting another running desktop's socket.
export async function hostWorkspace(file: string, grants: () => Promise<Device[]>, run: WorkspaceHandler) {
  const folder = await privateFolder(file);
  const path = join(folder, 'workspace-' + process.pid + '.sock');
  if (Buffer.byteLength(path) > 103) throw new RagError('unavailable');
  const server = createServer({ maxHeaderSize: 2048, requestTimeout: 15000 }, (req, res) => {
    const ctrl = new AbortController();
    res.once('close', () => ctrl.abort());
    const signal = AbortSignal.any([ctrl.signal, AbortSignal.timeout(250000)]);
    async function handle() {
      if (req.method !== 'POST' || req.url !== '/workspace') throw new RagError('forbidden');
      const { identity, call } = envelope.parse(JSON.parse(await readBody(req, workspaceBody + 1024)));
      const checked = checkWorkspaceRequest(call);
      const allowed = async () => (await grants()).some((d) => d.personal && d.tokenHash === identity);
      if (!(await allowed())) throw new RagError('forbidden');
      signal.throwIfAborted();
      const result = await run(identity + '/' + checked.session, checked, signal);
      if (!(await allowed())) throw new RagError('forbidden');
      signal.throwIfAborted();
      const body = JSON.stringify(result);
      if (Buffer.byteLength(body) > responseLimit) throw new RagError('too_large');
      res.end(body);
    }
    void handle().catch((error: unknown) => {
      if (res.destroyed || res.writableEnded) return;
      res.statusCode = error instanceof RagError && error.code === 'too_large' ? 413 : 403;
      res.end();
    });
  });
  server.maxConnections = 4;
  server.listen(path);
  await once(server, 'listening');
  return () => {
    server.close();
    server.closeAllConnections();
  };
}

async function desktopSocket(file: string) {
  const folder = await privateFolder(file);
  const matches = (await readdir(folder)).filter((name) => {
    const match = /^workspace-([1-9]\d*)\.sock$/u.exec(name);
    if (!match) return false;
    try {
      process.kill(Number(match[1]), 0);
      return true;
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return false;
      throw error;
    }
  });
  if (matches.length !== 1) throw new RagError('unavailable');
  const path = join(folder, matches[0]);
  const stat = await lstat(path);
  if (!stat.isSocket() || stat.uid !== process.getuid?.()) throw new RagError('unavailable');
  return path;
}

// No device secret or desktop configuration enters the wire response.
export async function callWorkspace(
  file: string,
  grant: Device,
  call: WorkspaceRequest,
  signal: AbortSignal,
) {
  if (!grant.personal) throw new RagError('forbidden');
  const socketPath = await desktopSocket(file);
  signal.throwIfAborted();
  const req = request({ socketPath, path: '/workspace', method: 'POST', signal, agent: false });
  const response = new Promise<IncomingMessage>((resolve, reject) => {
    req.once('response', resolve);
    // An abort can also emit a request error after the headers arrive.
    req.once('error', reject);
  });
  req.end(JSON.stringify({ identity: grant.tokenHash, call }));
  const reply = await response;
  const raw = await readBody(reply, responseLimit);
  if (reply.statusCode !== 200) throw new RagError(reply.statusCode === 413 ? 'too_large' : 'forbidden');
  const data: unknown = JSON.parse(raw);
  return z
    .union([z.strictObject({ value: z.unknown() }), z.strictObject({ message: z.string().max(200) })])
    .parse(data);
}
