import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { hash } from '../src/main/infrastructure/rag-catalog.ts';
import { loadConfig, serve } from '../src/main/infrastructure/rag-http.ts';

async function certificate(dir) {
  const cert = join(dir, 'server.pem');
  const key = join(dir, 'key.pem');
  await writeFile(
    join(dir, 'test.cnf'),
    '[req]\nprompt=no\ndistinguished_name=name\nx509_extensions=extensions\n' +
      '[name]\nCN=loopback-fixture\n[extensions]\nsubjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n',
  );
  // No keychain, system trust changes or process-wide TLS exceptions.
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-config',
      'test.cnf',
      '-out',
      cert,
      '-keyout',
      key,
    ],
    { cwd: dir, env: { HOME: dir, PATH: '/usr/bin:/bin', RANDFILE: join(dir, '.rnd') }, stdio: 'pipe' },
  );
  return { cert, key };
}

function send(origin, ca, { headers = {}, body, chunked, servername } = {}) {
  const path = body === undefined ? '/v1/health' : '/v1/search';
  const options = {
    method: body === undefined ? 'GET' : 'POST',
    agent: false,
    ca,
    servername,
    rejectUnauthorized: true,
    signal: AbortSignal.timeout(5000),
    headers: {
      'content-type': 'application/json',
      ...(chunked ? { 'transfer-encoding': 'chunked' } : {}),
      ...headers,
    },
  };
  return new Promise((resolve, reject) => {
    const req = request(origin + path, options, (res) => {
      const protocol = res.socket.getProtocol();
      const authorized = res.socket.authorized;
      const bytes = [];
      res.on('error', reject);
      res.on('data', (data) => bytes.push(data));
      res.on('end', () => {
        resolve({
          authorized,
          protocol,
          status: res.statusCode,
          headers: res.headers,
          text: Buffer.concat(bytes).toString(),
        });
      });
    });
    req.on('error', reject);
    if (chunked) req.write(body.slice(0, 8192));
    req.end(chunked ? body.slice(8192) : body);
  });
}

function failure(reply, status, code) {
  assert.equal(reply.status, status);
  assert.equal(reply.headers['cache-control'], 'no-store');
  assert.equal(reply.headers['x-content-type-options'], 'nosniff');
  assert.deepEqual(JSON.parse(reply.text), { version: 1, error: { code } });
}

test('RAG HTTPS enforces transport trust and input limits on loopback', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'reading-rag-tls-'));
  let server;
  t.after(async () => {
    await server?.close();
    await rm(dir, { recursive: true, force: true });
  });
  const tls = await certificate(dir);
  const ca = await readFile(tls.cert);
  const token = randomBytes(32).toString('base64url');
  const headers = { authorization: 'Bearer ' + token };
  const device = { id: 'fixture', tokenHash: hash(token), documents: [hash('book')], projects: [] };
  const file = join(dir, 'config.json');
  const config = {
    home: dir,
    cloudRoot: dir,
    projectRoot: dir,
    bind: '127.0.0.1',
    port: 0,
    tls,
    devices: [device],
  };
  await writeFile(file, JSON.stringify(config), { mode: 0o600 });
  const settings = await loadConfig(file);
  const calls = [];
  const service = {
    async lookup(grant, input) {
      calls.push([grant.id, input.requestId]);
      return { evidence: [], degraded: [] };
    },
    close() {},
  };
  await chmod(tls.key, 0o640);
  await assert.rejects(serve(file, settings, service), { code: 'unavailable' });
  await chmod(tls.key, 0o600);
  server = await serve(file, settings, service);
  const { origin } = server;
  assert.match(origin, /^https:\/\/127\.0\.0\.1:\d+$/u);

  await t.test('only the trusted certificate for the expected host is accepted', async () => {
    await assert.rejects(send(origin, []), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
    await assert.rejects(send(origin, ca, { servername: 'mismatch.invalid' }), {
      code: 'ERR_TLS_CERT_ALTNAME_INVALID',
    });
    const reply = await send(origin, ca, { headers });
    assert.equal(reply.authorized, true);
    assert.match(reply.protocol, /^TLSv1\.[23]$/u);
    assert.equal(reply.status, 200);
    assert.deepEqual(JSON.parse(reply.text), { version: 1, state: 'ok' });
  });

  await t.test('trusted transport still requires exactly one authorized device credential', async () => {
    for (const fields of [
      {},
      { authorization: 'Basic invalid' },
      { authorization: 'Bearer ' + randomBytes(32).toString('base64url') },
      { authorization: [headers.authorization, headers.authorization] },
    ]) {
      failure(await send(origin, ca, { headers: fields }), 401, 'unauthorized');
    }
  });

  await t.test('bounded JSON rejects malformed, encoded and oversized bodies before lookup', async () => {
    const query = { requestId: randomUUID(), query: 'synthetic', scope: 'shelf' };
    const exact = JSON.stringify(query).padEnd(16384);
    const malformed = Buffer.from(JSON.stringify(query));
    // A replacement character would otherwise leave a syntactically valid query.
    malformed[malformed.indexOf(query.query)] = 0xff;
    for (const chunked of [false, true]) {
      failure(await send(origin, ca, { headers, body: exact + ' ', chunked }), 413, 'too_large');
    }
    for (const [body, extra] of [
      ['{', {}],
      [malformed, {}],
      [exact, { 'content-encoding': 'gzip' }],
      [exact, { 'content-type': 'text/plain' }],
      [JSON.stringify({ ...query, extra: 'unsupported' }), {}],
    ]) {
      failure(await send(origin, ca, { body, headers: { ...headers, ...extra } }), 400, 'invalid_request');
    }
    assert.deepEqual(calls, []);
    const reply = await send(origin, ca, { headers, body: exact });
    assert.equal(reply.status, 200);
    assert.equal(JSON.parse(reply.text).requestId, query.requestId);
    assert.deepEqual(calls, [['fixture', query.requestId]]);
  });
});
