import { createServer as http, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as https } from 'node:https';
import { isAbsolute } from 'node:path';
import { isIPv4 } from 'node:net';
import { once } from 'node:events';
import { timingSafeEqual } from 'node:crypto';
import ipaddr from 'ipaddr.js';
import { z } from 'zod';
import { RagError, errors, device, search, reading, cancellation } from '../application/personal-rag.ts';
import type { createRetrieval } from '../application/rag-service.ts';
import { checkWorkspaceRequest } from '../application/workspace.ts';
import { callWorkspace, workspaceBody } from './workspace-socket.ts';
import { fileBytes, hash, personalCollections } from './rag-catalog.ts';

const path = z.string().refine(isAbsolute);
const privateIP = (address: string) =>
  isIPv4(address) && ['private', 'carrierGradeNat', 'loopback'].includes(ipaddr.parse(address).range());
export const configuration = z
  .strictObject({
    home: path,
    cloudRoot: path,
    projectRoot: path,
    bind: z.string().refine(privateIP).default('127.0.0.1'),
    remote: z.boolean().default(false),
    port: z.number().int().min(0).max(65535).default(7843),
    tls: z.strictObject({ cert: path, key: path }).optional(),
    devices: z.array(device).max(32),
  })
  .refine(
    (c) =>
      (c.bind === '127.0.0.1' || (c.remote && c.tls)) &&
      c.devices.every((d) => !d.personal || (!d.documents.length && !d.projects.length)) &&
      new Set(c.devices.map((d) => d.id)).size === c.devices.length &&
      new Set(c.devices.map((d) => d.tokenHash)).size === c.devices.length,
  );
export async function loadConfig(file: string) {
  return configuration.parse(JSON.parse((await fileBytes(file, 1 << 20, true)).toString()));
}

function reply(res: ServerResponse, code: number, body: unknown) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...(code >= 400 && { Connection: 'close' }),
  });
  res.end(JSON.stringify(body));
}

function parseRequest<T>(schema: z.ZodType<T>, data: unknown) {
  const result = schema.safeParse(data);
  if (!result.success) throw new RagError('invalid_request');
  return result.data;
}

async function input(req: IncomingMessage, limit = 16384): Promise<unknown> {
  const length = Number(req.headers['content-length'] ?? 0);
  if (length > limit) throw new RagError('too_large');
  if (
    !/^application\/json(?:;\s*charset=utf-8)?$/iu.test(req.headers['content-type'] ?? '') ||
    req.headers['content-encoding']
  )
    throw new RagError('invalid_request');
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) throw new RagError('too_large');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new RagError('invalid_request');
  }
}

export async function serve(
  file: string,
  initial: z.infer<typeof configuration>,
  service: ReturnType<typeof createRetrieval>,
) {
  const settings = { ...initial, devices: [] };
  const limits = new Map<string, { start: number; count: number }>();
  const active = new Map<string, AbortController>();
  const submitted = new Map<string, number>();
  const stopping = new AbortController();
  function budget(key: string, max: number) {
    const now = Date.now();
    const record = limits.get(key);
    if (record && record.start + 60000 > now) {
      if (++record.count > max) throw new RagError('rate_limited');
      return;
    }
    if (limits.size >= 128) {
      for (const [k, v] of limits) if (v.start + 60000 <= now) limits.delete(k);
      if (limits.size >= 128) throw new RagError('rate_limited');
    }
    limits.set(key, { start: now, count: 1 });
  }
  async function authorize(req: IncomingMessage) {
    const bearer = /^Bearer ([A-Za-z0-9_-]{43})$/u.exec(req.headers.authorization ?? '');
    if (!bearer || req.headersDistinct.authorization?.length !== 1) throw new RagError('unauthorized');
    const { devices, ...current } = await loadConfig(file);
    if (JSON.stringify({ ...current, devices: [] }) !== JSON.stringify(settings))
      throw new RagError('unavailable');
    const presented = Buffer.from(hash(bearer[1]), 'hex');
    const grant = devices.find((d) => timingSafeEqual(Buffer.from(d.tokenHash, 'hex'), presented));
    if (!grant) throw new RagError('unauthorized');
    return grant;
  }
  async function handle(req: IncomingMessage, res: ServerResponse) {
    const start = performance.now();
    const address = req.socket.remoteAddress;
    if (!address || !privateIP(address) || req.headers.origin !== undefined) throw new RagError('forbidden');
    const route = req.method + ' ' + req.url;
    const personal = route === 'POST /v1/workspace';
    budget((personal ? 'personal-ip/' : 'ip/') + address, personal ? 360 : 120);
    const grant = await authorize(req);
    budget((personal ? 'personal/' : 'device/') + grant.id, personal ? 180 : 60);
    if (personal && !grant.personal) throw new RagError('forbidden');
    const data = req.method === 'POST' ? await input(req, personal ? workspaceBody : 16384) : null;
    const call = personal ? checkWorkspaceRequest(data) : undefined;
    if (
      req.method === 'GET' &&
      (req.headers['transfer-encoding'] || Number(req.headers['content-length'] ?? 0) > 0)
    )
      throw new RagError('invalid_request');
    if (route === 'GET /v1/health') return reply(res, 200, { version: 1, state: 'ok' });
    const keyFor = (id: string) => grant.tokenHash + '/' + id;
    if (route === 'POST /v1/cancel') {
      const { requestId } = parseRequest(cancellation, data);
      const request = active.get(keyFor(requestId));
      if (!request) throw new RagError('not_found');
      request.abort(new RagError('cancelled'));
      return reply(res, 200, { version: 1, requestId, state: 'cancelled' });
    }
    const query = route === 'POST /v1/search' ? parseRequest(search, data) : undefined;
    const read = route === 'POST /v1/evidence/read' ? parseRequest(reading, data) : undefined;
    if (!call && !query && !read && route !== 'GET /v1/status' && route !== 'GET /v1/collections')
      throw new RagError('not_found');
    const requestId = call?.requestId ?? query?.requestId ?? read?.requestId;
    const key = keyFor(requestId ?? 'status');
    if (active.has(key)) throw new RagError('conflict');
    if (active.size >= (call ? 4 : 2)) throw new RagError('busy');
    if (call) {
      // Do not replay a paid or mutating request after a lost HTTP response.
      const now = Date.now();
      for (const [id, expires] of submitted) if (expires <= now) submitted.delete(id);
      if (submitted.has(key)) throw new RagError('conflict');
      if (submitted.size >= 2048) throw new RagError('busy');
      submitted.set(key, now + 600000);
      req.socket.setTimeout(265000);
    }
    const ctrl = new AbortController();
    const timeoutMs = call ? 255000 : query?.mode === 'deep' ? 48_000 : 15_000;
    const timer = setTimeout(() => ctrl.abort(new RagError('timeout')), timeoutMs);
    const signal = AbortSignal.any([ctrl.signal, stopping.signal]);
    const disconnect = () => ctrl.abort(new RagError('cancelled'));
    res.once('close', disconnect);
    active.set(key, ctrl);
    try {
      if (res.destroyed) disconnect();
      signal.throwIfAborted();
      let body;
      if (call) body = await callWorkspace(file, grant, call, signal);
      else {
        const scope = await personalCollections(
          settings.cloudRoot,
          grant,
          !query || ['projects', 'all'].includes(query.scope),
        );
        if (query) body = await service.lookup(scope, query, signal);
        else if (read) body = { evidence: await service.read(scope, read.id, read.version, signal) };
        else {
          const { books, projects, ...status } = await service.describe(scope, signal);
          body = route === 'GET /v1/status' ? status : { books, projects, indexedAt: status.indexedAt };
        }
      }
      // A device or a single source can disappear while local inference runs.
      if (JSON.stringify(grant) !== JSON.stringify(await authorize(req))) throw new RagError('forbidden');
      signal.throwIfAborted();
      const elapsedMs = Math.round(performance.now() - start);
      if (elapsedMs >= timeoutMs) throw new RagError('timeout');
      reply(res, 200, { version: 1, requestId, ...body, elapsedMs });
    } catch (error) {
      signal.throwIfAborted();
      throw error;
    } finally {
      clearTimeout(timer);
      active.delete(key);
      res.off('close', disconnect);
    }
  }
  const options = {
    maxHeaderSize: 8192,
    requestTimeout: 8000,
    headersTimeout: 5000,
    connectionsCheckingInterval: 1000,
    keepAliveTimeout: 3000,
  };
  const tls = settings.tls;
  const server = tls
    ? https({
        ...options,
        minVersion: 'TLSv1.2',
        cert: await fileBytes(tls.cert, 128 << 10),
        key: await fileBytes(tls.key, 128 << 10, true),
      })
    : http(options);
  server.maxConnections = 16;
  server.maxRequestsPerSocket = 60;
  server.setTimeout(55_000, (socket) => socket.destroy());
  server.on('request', (req: IncomingMessage, res: ServerResponse) => {
    void handle(req, res).catch((error: unknown) => {
      const code =
        error instanceof RagError
          ? error.code
          : error instanceof Error && error.message === 'index_stale'
            ? 'index_stale'
            : 'unavailable';
      reply(res, errors[code], { version: 1, error: { code } });
    });
  });
  server.listen(settings.port, settings.bind);
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new RagError('unavailable');
  return {
    origin: (tls ? 'https' : 'http') + '://' + settings.bind + ':' + address.port,
    async close() {
      stopping.abort(new RagError('cancelled'));
      const done = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      service.close();
      await done;
    },
  };
}
