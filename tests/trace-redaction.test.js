import assert from 'node:assert/strict';
import test from 'node:test';
import { redactPayload } from '../src/main/ai/observability/redaction.ts';

const masked = '[REDACTED]';
const marker = 'synthetic-needle-7213';

test('clean messages, citations, exact JSON bytes, declarations and token accounting survive', () => {
  const schema = {
    type: 'object',
    properties: { query: { type: 'string' }, token: { type: 'string', description: 'index token' } },
    required: ['query', 'token'],
    additionalProperties: false,
  };
  const payload = {
    tools: [{ type: 'function', function: { name: 'find_text', parameters: schema } }],
    messages: [
      { role: 'system', content: 'Basic knowledge, task-explanation. 不改变原文。' },
      { role: 'user', content: '  { "selection" : "原文 [1] 🧪", "page":1.00, "path":"a\\/b" }\n' },
      {
        role: 'assistant',
        tool_calls: [{ id: 'call_0', function: { name: 'find_text', arguments: '{\n  "query" : "词"\n}' } }],
      },
      { role: 'tool', tool_call_id: 'call_0', content: '[ { "text": "原文", "source": 1 } ] ' },
    ],
    usage: {
      prompt_tokens: 1,
      completion_tokens: 2,
      input_tokens: 3,
      output_tokens: 4,
      total_tokens: 7,
      cached_tokens: 5,
      reasoning_tokens: 6,
      max_tokens: 8,
      token_count: 9,
      tokenUsage: { input: 10 },
    },
    source: {
      title: 'Intro',
      url: 'https://example.invalid/path?a=x%20y&q=%23ok#p=1',
      page: 4,
      start: 0,
      end: 2,
    },
    complete: false,
    empty: null,
  };
  const before = structuredClone(payload);
  const clean = redactPayload(payload, ['', marker]);
  assert.deepEqual(clean, before);
  assert.notEqual(clean.messages, payload.messages);
  assert.deepEqual(payload, before);
});

test('credential fields, HTTP headers, host exceptions and error objects never pass through', () => {
  const fields = [
    'Authorization',
    'pRoxy-AUTHORIZATION',
    'API_KEY',
    'X-API-Key',
    'DEEPSEEK_API_KEY',
    'token',
    'access_token',
    'idToken',
    'X-Auth-Token',
    'refreshToken',
    'Cookie',
    'Set-Cookie',
    'cookies',
    'privateKey',
    'aws_access_key_id',
    'secretAccessKey',
    'client_secret',
    'credentials',
    'password',
    'passphrase',
    'Headers',
    'errorMessage',
    'rawError',
    'exception',
    'error',
    'stack',
    'cause',
  ];
  const data = {
    nested: [{ ...Object.fromEntries(fields.map((key) => [key, { value: marker }])), keep: 1 }],
    thrown: new Error(marker),
    properties: { token: marker },
  };
  assert.deepEqual(redactPayload(data, []), { nested: [{ keep: 1 }], thrown: masked, properties: {} });
});

test('JSON in messages and nested tool arguments is scrubbed recursively, including escaped keys', () => {
  const args =
    '{"query":"正文","nested":[{"\\u0061pi_key":"' + marker + '","page":5}],"token":"' + marker + '"}';
  const inner = JSON.stringify({ id: 'call_1', name: 'lookup', arguments: args });
  const input = {
    content: JSON.stringify([
      { role: 'assistant', call: inner },
      { role: 'user', content: '原文' },
    ]),
  };
  const clean = redactPayload(input, []);
  assert.ok(!JSON.stringify(clean).includes(marker));
  const content = JSON.parse(clean.content);
  assert.deepEqual(content[1], { role: 'user', content: '原文' });
  const call = JSON.parse(content[0].call);
  assert.equal(call.id, 'call_1');
  assert.equal(call.name, 'lookup');
  assert.deepEqual(JSON.parse(call.arguments), { query: '正文', nested: [{ page: 5 }] });
  assert.ok(input.content.includes(marker));
});

test('known secrets are literal, including special characters, encoded forms and object keys', () => {
  const credential = 'fake +/?"$&\\=09';
  const data = {
    text: [
      credential,
      encodeURIComponent(credential),
      new URLSearchParams({ k: credential }).toString().slice(2),
      JSON.stringify(credential).slice(1, -1),
    ].join(' | '),
    [credential]: 'omit',
    nested: { note: marker + '-long' },
  };
  assert.deepEqual(redactPayload(data, ['', credential, marker, marker + '-long']), {
    text: [masked, masked, masked, masked].join(' | '),
    nested: { note: masked },
  });
});

test('inline authorizations, multiline headers, key patterns and incomplete model output are filtered', () => {
  const samples = [
    'Authorization: Basic ' + marker,
    'PROXY-Authorization: Digest user=' + marker,
    'Bearer ' + marker,
    'Cookie: foo=one; sid=' + marker,
    'Set-Cookie: user=' + marker + '; Secure',
    'X-API-Key: ' + marker,
    'example: api_key=' + marker,
    'password="' + marker + ' with spaces"',
    'DEEPSEEK_API_KEY=' + marker,
    'part {"token":"' + marker + '"} end',
    '{"token":"' + marker,
    'sk-proj-' + marker,
    'lsv2_pt_' + marker,
    'github_pat_' + marker,
    'ghp_' + marker,
    'xoxb-' + marker,
    'eyJabc.' + marker + '.XYZ',
    '{"x":"Bearer ' + marker + '","x":"ok"}',
  ];
  for (const sample of samples) {
    const result = redactPayload({ text: '前文\n' + sample + '\n后文' }, []);
    assert.ok(!result.text.includes(marker), sample);
    assert.ok(result.text.startsWith('前文'));
  }
  assert.equal(redactPayload({ text: samples.at(-1) }, []).text, '{"x":"ok"}');
});

test('scrubs URL authority, percent-escaped sensitive parameters, signed URLs and fragments only', () => {
  const url =
    'https://user:' +
    marker +
    '@example.invalid/a?ok=one%20two&%61ccess_token=' +
    marker +
    '&X-Amz-Signature=' +
    marker +
    '&q=literal#api_key=' +
    marker;
  assert.equal(
    redactPayload({ url }, []).url,
    'https://' +
      masked +
      '@example.invalid/a?ok=one%20two&%61ccess_token=' +
      masked +
      '&X-Amz-Signature=' +
      masked +
      '&q=literal#api_key=' +
      masked,
  );
});

test('cycles, inherited properties, getters, prototype keys and exceptions cannot escape the copy', () => {
  let invoked = 0;
  const fixture = JSON.parse(
    '{"__proto__":{"poison":1},"constructor":{"prototype":{"poison":1}},"prototype":1,"keep":true}',
  );
  Object.defineProperty(fixture, 'read', {
    enumerable: true,
    get() {
      invoked++;
      throw new Error(marker);
    },
  });
  fixture.toJSON = () => {
    invoked++;
    return marker;
  };
  fixture.self = fixture;
  const shared = { text: 'kept' };
  const result = redactPayload({ fixture, first: shared, second: shared }, []);
  assert.deepEqual(result, { fixture: { keep: true, self: masked }, first: shared, second: shared });
  assert.equal(invoked, 0);
  assert.equal(Object.hasOwn(Object.prototype, 'poison'), false);
  assert.deepEqual(
    redactPayload(
      new Proxy(
        {},
        {
          ownKeys() {
            throw new Error(marker);
          },
        },
      ),
      [],
    ),
    {},
  );
});

test('deep and repetitive synthetic messages stay bounded and serializable', () => {
  let nested = { value: marker };
  for (let i = 0; i < 2500; i++) nested = { next: nested };
  const text = 'a'.repeat(200_000) + ' api_key=' + marker;
  const clean = redactPayload({ nested, text }, []);
  assert.ok(!JSON.stringify(clean).includes(marker));
  assert.equal(clean.text, 'a'.repeat(200_000) + ' ' + masked);
  assert.ok(JSON.stringify(clean.nested).length < 1000);
});

test('omits absent fields and protects protocol labels from coincidental key substrings', () => {
  const message = '  { "role" : "tool" , "content": "正文" }  ';
  assert.equal(redactPayload({ message }, ['tool']).message, message);
  const clean = redactPayload(
    {
      model: 'demo-v1',
      messages: [{ role: 'tool', tool_call_id: 'ref_81', content: 'tool', missing: undefined }],
      optional: undefined,
      tools: [{ type: 'function', function: { name: 'lookup' } }],
      usage_metadata: { input_tokens: 12, output_tokens: 7 },
      list: [undefined, null],
    },
    ['tool', 'model', 'input', 'function'],
  );
  assert.deepEqual(clean, {
    model: 'demo-v1',
    messages: [{ role: 'tool', tool_call_id: 'ref_81', content: masked }],
    tools: [{ type: 'function', function: { name: 'lookup' } }],
    usage_metadata: { input_tokens: 12, output_tokens: 7 },
    list: [null, null],
  });
});

test('markdown and inline JSON keep surrounding prose and redact nested credentials', () => {
  const block = JSON.stringify({ query: '段落 } " {', credentials: { nested: marker } });
  const call = JSON.stringify({ arguments: JSON.stringify({ query: '保留 [1]', token: marker }) });
  const message = '前文\n```json\n' + block + '\n```\n随后 ' + call + ' 后文';
  const clean = redactPayload({ message }, []);
  assert.equal(
    clean.message,
    '前文\n```json\n' +
      JSON.stringify({ query: '段落 } " {' }) +
      '\n```\n随后 ' +
      JSON.stringify({ arguments: JSON.stringify({ query: '保留 [1]' }) }) +
      ' 后文',
  );
  const schema = { type: 'object', properties: { token: { type: 'string', default: marker } } };
  assert.ok(!JSON.stringify(redactPayload({ schema }, [])).includes(marker));
});
