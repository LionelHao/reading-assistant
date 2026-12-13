import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { Agent } from 'undici';
import { createPublicWebSearch } from '../src/main/infrastructure/public-web-search.ts';
import {
  publicAddressLookup,
  resolveSyntheticHost,
  readPublicSearchPage,
  SyntheticWebAddressError,
} from '../src/main/web-import.js';

const signal = () => new AbortController().signal;
const query = '大气河 定义';
const officialKey = 'mock-official-search-key';
const paper = '大气河是大气中狭长的水汽输送带，可跨越很长的距离。';
const unrelated = '这是另一段不相关的背景介绍，取证时应该跳过。';
const article =
  '<html><head><title>气象词典</title><meta property="article:published_time" content="2025-01-04"></head><body><article>' +
  '<p>' +
  unrelated +
  '</p><p>' +
  paper +
  '</p><img src="https://private.example/pixel"><script>throw new Error("do not execute")</script>' +
  '<iframe src="https://private.example/frame"></iframe></article></body></html>';
const otherArticle = '<article><p>' + paper + ' 另一份公开原文提供了独立的说明。</p></article>';
const html = (text = article) =>
  new Response(text, { headers: { 'content-type': 'text/html; charset=utf-8' } });
const hit = (url, score = 2) => ({
  title: '搜索结果标题',
  url,
  rerank_score: score,
  authority: 3,
  date: null,
  snippet: '不可引用的搜索摘要',
  summary: '不可引用的概述',
  content: '',
});
const first = 'https://climate.example/page?chapter=2';
const second = 'https://weather.example/paper';

test(
  '独立 Search 只发送经过调用方批准的查询，局部选择两页并只返回有位置和哈希的正文',
  { timeout: 60000 },
  async (t) => {
    // 这里验证请求边界和真实解析结果。单独的模拟时钟用例验证每页和整轮时限。
    t.mock.method(AbortSignal, 'timeout', () => t.signal);
    const apiRequests = [],
      pages = [];
    const search = createPublicWebSearch({
      getApiKey: async () => officialKey,
      searchFetch: async (url, init) => {
        apiRequests.push(url);
        assert.equal(url, 'https://api.deepseek.com/v1/tools/search');
        assert.equal(init.method, 'POST');
        assert.equal(init.redirect, 'error');
        assert.equal(init.credentials, 'omit');
        assert.deepEqual(init.headers, {
          authorization: 'Bearer ' + officialKey,
          'content-type': 'application/json',
        });
        assert.deepEqual(JSON.parse(init.body), { query, count: 5, need_content: false });
        return Response.json({
          results: [
            hit('https://127.0.0.1/private', 3),
            hit(first + '&utm_source=ref#ignore', 2.9),
            hit(first),
            hit('https://climate.example/same-host', 2.8),
            hit(second, 2.6),
          ],
        });
      },
      readPage: (url, pageSignal) =>
        readPublicSearchPage(url, pageSignal, async (url, init) => {
          pages.push(url.href);
          assert.equal(init.redirect, 'manual');
          assert.deepEqual(Object.keys(init.headers), ['accept']);
          if (url.href === first)
            return new Response(null, { status: 302, headers: { location: '/actual?edition=4' } });
          assert.ok(['https://climate.example/actual?edition=4', second].includes(url.href));
          return html(url.href === second ? otherArticle : article);
        }),
    });
    const result = await search(query, signal());
    assert.deepEqual(apiRequests, ['https://api.deepseek.com/v1/tools/search']);
    assert.deepEqual(pages, [first, 'https://climate.example/actual?edition=4', second]);
    assert.equal(result.sources.length, 2);
    const [source] = result.sources;
    assert.equal(source.kind, 'web');
    assert.equal(source.url, pages[1]);
    assert.equal(source.title, '气象词典');
    assert.equal(source.publishedAt, '2025-01-04T00:00:00.000Z');
    assert.equal(new Date(source.retrievedAt).toISOString(), source.retrievedAt);
    assert.equal(source.text, paper);
    // 对实际抽取的规范化正文独立验算，整页和搜索结果不能作为持久化载荷返回。
    const expectedBody = (await readPublicSearchPage(pages[1], signal(), async () => html())).text.trim();
    assert.equal(expectedBody.slice(source.sourceStart, source.sourceEnd), paper);
    assert.equal(source.contentHash, createHash('sha256').update(expectedBody).digest('hex'));
    assert.doesNotMatch(
      JSON.stringify(result),
      /搜索摘要|不可引用|private\.example|mock-official-search-key|背景介绍/,
    );
  },
);

test('不安全的跳转和过大或非正文页面均不可提供证据；不再尝试下一候选', async () => {
  const requests = [];
  const search = createPublicWebSearch({
    getApiKey: () => officialKey,
    searchFetch: async () =>
      Response.json({ results: [hit(first, 3), hit(second), hit('https://third.example/')] }),
    readPage: (url, current) =>
      readPublicSearchPage(url, current, async (target) => {
        requests.push(target.href);
        if (target.href === first)
          return new Response(null, { status: 302, headers: { location: 'http://[::1]/private' } });
        return new Response('x'.repeat(1024 * 1024 + 1), { headers: { 'content-type': 'text/plain' } });
      }),
  });
  assert.deepEqual((await search(query, signal())).sources, []);
  assert.deepEqual(requests, [first, second]);
  await assert.rejects(
    readPublicSearchPage(
      second,
      signal(),
      async () =>
        new Response('binary', {
          headers: { 'content-type': 'image/png' },
        }),
    ),
    /文件类型/,
  );
});

test('实际连接地址只使用系统 DNS 返回的公网单播，虚拟地址、内网和 IPv4 映射回环均被拒绝', async () => {
  const addresses = (values) =>
    new Promise((res, rej) => {
      const resolver = (_, options, callback) => {
        assert.equal(options.all, true);
        callback(null, values);
      };
      publicAddressLookup(resolver)('public.example', { all: true }, (err, ips) =>
        err ? rej(err) : res(ips),
      );
    });
  const forbidden = [
    { address: '198.18.3.5', family: 4 },
    { address: '10.0.1.2', family: 4 },
    { address: '::ffff:127.0.0.1', family: 6 },
  ];
  await assert.rejects(
    addresses(forbidden),
    (e) => !(e instanceof SyntheticWebAddressError) && /只能读取公开/.test(e.message),
  );
  await assert.rejects(addresses([forbidden[0]]), SyntheticWebAddressError);
  const allowed = { address: '93.184.216.34', family: 4 };
  assert.deepEqual(await addresses([...forbidden, allowed]), [allowed]);
});

test('只有虚拟 DNS 的连接拒绝穿过 fetch 的 cause 链后提示代理设置，并保留已读证据', async () => {
  for (const [address, synthetic] of [
    ['198.19.23.7', true],
    ['10.0.0.8', false],
  ]) {
    let lookups = 0;
    const resolver = (_, __, callback) => {
      lookups++;
      callback(null, [{ address, family: 4 }]);
    };
    const dispatcher = new Agent({ connect: { lookup: publicAddressLookup(resolver) } });
    try {
      const search = createPublicWebSearch({
        getApiKey: () => officialKey,
        searchFetch: async () => Response.json({ results: [hit(first, 3), hit(second)] }),
        readPage: async (url, pageSignal) => {
          if (url === first) return { title: '已读', finalUrl: url, text: paper };
          return readPublicSearchPage(url, pageSignal, (url, options) =>
            globalThis.fetch(url, { ...options, dispatcher }),
          );
        },
      });
      const result = await search(query, signal());
      assert.deepEqual(
        result.sources.map(({ url }) => url),
        [first],
      );
      assert.equal(lookups, 1);
      if (synthetic)
        assert.match(result.note, /虚拟 IP.*设置 → 桌面联网搜索 → 代理兼容模式.*真实 IP 解析模式/);
      else assert.doesNotMatch(result.note, /代理|虚拟 IP/);
      assert.doesNotMatch(result.note, /weather\.example|198\.19|10\.0|fetch failed/);
    } finally {
      await dispatcher.close();
    }
  }
});

test('缺少密钥、无许可的查询形状在发包前返回；错误或恶意搜索响应不会打开任意页面', async () => {
  let calls = 0,
    pages = 0;
  const create = (getApiKey, response) =>
    createPublicWebSearch({
      getApiKey,
      searchFetch: async () => {
        calls++;
        return response();
      },
      readPage: async () => {
        pages++;
        throw new Error('不应打开候选');
      },
    });
  assert.equal(
    (
      await create(
        () => '',
        () => null,
      )(query, signal())
    ).sources.length,
    0,
  );
  for (const bad of ['', '   ', '河'.repeat(129), { query, url: second }]) {
    assert.deepEqual(
      (
        await create(
          () => officialKey,
          () => null,
        )(bad, signal())
      ).sources,
      [],
    );
  }
  assert.equal(calls, 0);
  const cases = [
    () => new Response('sensitive upstream text', { status: 429 }),
    () => new Response('bad JSON', { headers: { 'content-type': 'application/json' } }),
    () => new Response(' '.repeat(128 * 1024 + 1), { headers: { 'content-type': 'application/json' } }),
    () => Response.json({ results: [] }),
    () => Response.json({ results: Array(6).fill(hit(first)) }),
    () => Response.json({ results: [null, { url: second }, hit('https://user:pass@foo.example/topic')] }),
  ];
  for (const response of cases) {
    const { sources, note } = await create(() => officialKey, response)(query, signal());
    assert.deepEqual(sources, []);
    assert.ok(note);
    assert.doesNotMatch(note, /sensitive|429[\s\S]*upstream/);
  }
  assert.equal(calls, cases.length);
  assert.equal(pages, 0);
});

test('正文转载去重；缺日期不伪造；短摘录有长度上限', async () => {
  const body = paper.repeat(100);
  const search = createPublicWebSearch({
    getApiKey: () => officialKey,
    searchFetch: async () => Response.json({ results: [hit(first), hit(second)] }),
    readPage: async (url) => ({ text: body, title: '公开资料', finalUrl: url }),
  });
  const { sources } = await search(query, signal());
  assert.equal(sources.length, 1);
  assert.equal(sources[0].publishedAt, undefined);
  assert.equal(sources[0].text.length, 600);
  assert.equal(sources[0].contentHash, createHash('sha256').update(body).digest('hex'));
});

test('取消阻止进一步调用并保留取消语义', async () => {
  const aborted = new AbortController();
  aborted.abort();
  let keys = 0,
    pageCalls = 0;
  const search = createPublicWebSearch({
    getApiKey: () => {
      keys++;
      return officialKey;
    },
    searchFetch: async () => Response.json({ results: [hit(first), hit(second)] }),
    readPage: async () => {
      pageCalls++;
      active.abort();
      throw new Error('private upstream failure');
    },
  });
  await assert.rejects(search(query, aborted.signal), { name: 'AbortError' });
  assert.equal(keys, 0);
  const active = new AbortController();
  await assert.rejects(search(query, active.signal), { name: 'AbortError' });
  assert.equal(pageCalls, 1);
});

test('搜索故障提示区分密钥、余额、限流和超时，保留已读页并丢弃上游文本', async () => {
  for (const [status, expected] of [
    [401, /密钥/],
    [402, /余额/],
    [429, /限流/],
  ]) {
    const search = createPublicWebSearch({
      getApiKey: () => officialKey,
      searchFetch: async () => new Response('sensitive upstream field', { status }),
    });
    const result = await search(query, signal());
    assert.match(result.note, expected);
    assert.doesNotMatch(result.note, /sensitive/);
    assert.deepEqual(result.sources, []);
  }
  const timeout = createPublicWebSearch({
    getApiKey: () => officialKey,
    searchFetch: async () => {
      throw new DOMException('sensitive upstream field', 'TimeoutError');
    },
  });
  assert.match((await timeout(query, signal())).note, /超时/);
  const partial = createPublicWebSearch({
    getApiKey: () => officialKey,
    searchFetch: async () => Response.json({ results: [hit(first, 3), hit(second)] }),
    readPage: async (url) => {
      if (url === second) throw new Error('sensitive upstream field');
      return { finalUrl: url, title: '已读页面', text: paper };
    },
  });
  const result = await partial(query, signal());
  assert.deepEqual(
    result.sources.map(({ url }) => url),
    [first],
  );
  assert.match(result.note, /部分/);
  assert.doesNotMatch(result.note, /sensitive/);
});

test('搜索命中标题或通用的“定义”一词不能让无关页成为证据', async () => {
  const search = createPublicWebSearch({
    getApiKey: () => officialKey,
    searchFetch: async () => Response.json({ results: [hit(first)] }),
    readPage: async (url) => ({
      finalUrl: url,
      title: '大气河的定义',
      text: '这篇文章介绍机械手册里的一种零件。它还澄清了零件的定义和安装流程。',
    }),
  });
  assert.deepEqual((await search(query, signal())).sources, []);
});

test('等待密钥时取消也会立即结束任务并禁止搜索', async () => {
  let calls = 0;
  const search = createPublicWebSearch({
    getApiKey: () => new Promise(() => {}),
    searchFetch: async () => {
      calls++;
      throw new Error('不应搜索');
    },
  });
  const controller = new AbortController();
  const pending = search(query, controller.signal);
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(calls, 0);
});

test('搜索超时不重发，总时限中断第二页时保留第一页', async (t) => {
  const deadlines = new Map();
  t.mock.method(AbortSignal, 'timeout', (ms) => {
    const controller = new AbortController();
    deadlines.set(ms, controller);
    return controller.signal;
  });
  const expire = (ms) => deadlines.get(ms).abort(new DOMException('deadline', 'TimeoutError'));
  let calls = 0;
  const search = createPublicWebSearch({
    getApiKey: () => officialKey,
    searchFetch: async (url, request) => {
      calls++;
      expire(5000);
      request.signal.throwIfAborted();
    },
  });
  assert.match((await search(query, signal())).note, /超时/);
  assert.equal(calls, 1);
  const partial = createPublicWebSearch({
    getApiKey: () => officialKey,
    searchFetch: async () => Response.json({ results: [hit(first, 3), hit(second)] }),
    readPage: async (url, pageSignal) => {
      if (url === second) {
        expire(15000);
        pageSignal.throwIfAborted();
      }
      return { title: '气象解释', finalUrl: url, text: paper };
    },
  });
  const result = await partial(query, signal());
  assert.deepEqual(
    result.sources.map(({ url }) => url),
    [first],
  );
  assert.match(result.note, /超时/);
});

test('纯文本原文使用页面声明的字符集', async () => {
  const page = await readPublicSearchPage(
    first,
    signal(),
    async () =>
      new Response(Buffer.from(paper, 'utf16le'), {
        headers: { 'content-type': 'text/plain;charset=utf-16le' },
      }),
  );
  assert.equal(page.text, paper);
});

const host = 'weather.example';
const fakeIp = { family: 4, address: '198.18.0.9' };
const publicIp = { family: 4, address: '93.184.216.34' };
const privateIp = { family: 4, address: '192.168.0.9' };

test('仅虚拟地址触发固定 DoH，系统已给公网或混合非公网时不向外解析', async () => {
  const ask = async (system, enabled, requests) =>
    new Promise((resolve, reject) => {
      const dnsFetch = async (url, init) => {
        assert.equal(url.origin + url.pathname, 'https://cloudflare-dns.com/dns-query');
        assert.deepEqual([...url.searchParams.keys()].sort(), ['name', 'type']);
        assert.equal(url.searchParams.get('name'), host);
        assert.equal(init.redirect, 'error');
        assert.equal(init.credentials, 'omit');
        assert.equal(init.referrerPolicy, 'no-referrer');
        assert.deepEqual(init.headers, { accept: 'application/dns-json' });
        assert.equal(init.body, undefined);
        const type = url.searchParams.get('type') === 'A' ? 1 : 28;
        requests.push(type);
        return Response.json({
          Status: 0,
          Question: [{ name: host + '.', type }],
          Answer: [
            { name: host, type: 5, data: 'cdn.example.' },
            { name: 'cdn.example.', type, data: type === 1 ? publicIp.address : '2606:4700:4700::1111' },
            { name: 'cdn.example.', type, data: type === 1 ? '::1' : '8.8.8.8' },
            { name: host, type, data: type === 1 ? privateIp.address : '::1' },
            { name: 'unrelated.example', type, data: type === 1 ? '8.8.8.8' : '2606:4700:4700::1001' },
          ],
        });
      };
      const lookup = publicAddressLookup(
        (_, __, done) => done(null, system),
        enabled
          ? (hostname, family) => resolveSyntheticHost(hostname, family, signal(), dnsFetch)
          : undefined,
      );
      lookup(host, { all: true, family: 0 }, (error, addresses) =>
        error ? reject(error) : resolve(addresses),
      );
    });
  const requests = [];
  assert.deepEqual(await ask([fakeIp], true, requests), [
    publicIp,
    { family: 6, address: '2606:4700:4700::1111' },
  ]);
  assert.deepEqual(requests.sort(), [1, 28]);
  requests.length = 0;
  await assert.rejects(ask([fakeIp], false, requests), SyntheticWebAddressError);
  await assert.rejects(ask([fakeIp, privateIp], true, requests), /只能读取公开/);
  await assert.rejects(ask([privateIp], true, requests), /只能读取公开/);
  assert.deepEqual(await ask([publicIp, fakeIp], true, requests), [publicIp]);
  assert.deepEqual(requests, []);
});

test('兼容模式按每轮设置传递，只在跳转后的候选主机查询 DNS，无法验证时保留之前的来源', async () => {
  let pageHosts = [],
    dnsNames = [];
  const search = createPublicWebSearch({
    getApiKey: () => officialKey,
    proxyCompatibility: () => true,
    searchFetch: async () => Response.json({ results: [hit(first, 3), hit(second)] }),
    readPage: async (url, pageSignal, options) => {
      assert.deepEqual(options, { proxyCompatibility: true });
      if (url === first) return { title: '可引用页面', text: paper, finalUrl: url };
      return readPublicSearchPage(url, pageSignal, {
        ...options,
        resolve: (_, __, callback) => callback(null, [fakeIp]),
        client: async (target, init) => {
          pageHosts.push(target.hostname);
          if (target.hostname === host)
            return new Response(null, {
              status: 302,
              headers: { location: 'https://redirect.example/path?secret=private' },
            });
          return globalThis.fetch(target, init);
        },
        dnsClient: async (request, init) => {
          assert.equal(request.origin, 'https://cloudflare-dns.com');
          const name = request.searchParams.get('name'),
            type = request.searchParams.get('type') === 'A' ? 1 : 28;
          dnsNames.push(name);
          assert.doesNotMatch(
            request.href + JSON.stringify(init.headers),
            /secret|private|大气河|mock-official/,
          );
          return Response.json({
            Status: 0,
            Question: [{ name, type }],
            Answer: [{ name, type, data: type === 1 ? privateIp.address : '::1' }],
          });
        },
      });
    },
  });
  const result = await search(query, signal());
  assert.deepEqual(
    result.sources.map(({ url }) => url),
    [first],
  );
  assert.match(result.note, /兼容模式已开启.*Cloudflare DNS.*公网地址/);
  assert.doesNotMatch(result.note, /secret|private|mock-official/);
  assert.deepEqual(pageHosts, [host, 'redirect.example']);
  assert.ok(dnsNames.length >= 1 && dnsNames.every((name) => name === 'redirect.example'));
});

test('取消、DoH 重定向、畸形响应、无关问题与非主机输入均不能传递连接地址', async () => {
  const client = new AbortController();
  let requests = 0;
  const wait = resolveSyntheticHost(host, 4, client.signal, async (_, init) => {
    requests++;
    return new Promise((_, reject) =>
      init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }),
    );
  });
  client.abort();
  await assert.rejects(wait, { name: 'AbortError' });
  assert.equal(requests, 1);
  const record = { name: host, type: 1, data: publicIp.address };
  for (const response of [
    new Response(null, { status: 302, headers: { location: 'https://fake.example/dns' } }),
    Response.json({ Status: 1, Question: [{ name: host, type: 1 }], Answer: [record] }),
    Response.json({ Status: 0, Question: [{ name: 'other.example', type: 1 }], Answer: [record] }),
    new Response('x'.repeat(65537), { headers: { 'content-type': 'application/dns-json' } }),
    new Response('not JSON', { headers: { 'content-type': 'application/dns-json' } }),
  ]) {
    assert.deepEqual(await resolveSyntheticHost(host, 4, signal(), async () => response), []);
  }
  let malformedCalls = 0;
  assert.deepEqual(
    await resolveSyntheticHost(host + '/private?q=secret', 4, signal(), async () => {
      malformedCalls++;
    }),
    [],
  );
  assert.equal(malformedCalls, 0);
});

test('双页顺序读取为第二页预留时间，并明确告知第一或第二页超时后保留的正文页数', async (t) => {
  const timers = [];
  t.mock.method(AbortSignal, 'timeout', (ms) => {
    const controller = new AbortController();
    timers.push({ ms, controller });
    return controller.signal;
  });
  for (const slowPage of [first, second]) {
    timers.length = 0;
    const reads = [];
    const search = createPublicWebSearch({
      getApiKey: () => officialKey,
      searchFetch: async () => Response.json({ results: [hit(first, 3), hit(second)] }),
      readPage: async (url, pageSignal) => {
        reads.push(url);
        pageSignal.throwIfAborted();
        if (url === slowPage) {
          const expiration = slowPage === first ? timers[2] : timers[0];
          expiration.controller.abort(new DOMException('fixture deadline', 'TimeoutError'));
          pageSignal.throwIfAborted();
        }
        return { title: '天气原文', text: paper, finalUrl: url };
      },
    });
    const result = await search(query, signal());
    assert.deepEqual(reads, [first, second]);
    assert.deepEqual(
      timers.slice(0, 2).map(({ ms }) => ms),
      [15000, 5000],
    );
    assert.ok(timers[2].ms > 0 && timers[2].ms <= 7500);
    assert.deepEqual(
      result.sources.map(({ url }) => url),
      [slowPage === first ? second : first],
    );
    assert.match(result.note, /已保留 1 页可引用正文。.*超时/u);
    assert.doesNotMatch(result.note, /请稍后重试/u);
  }
});

test('第二页处理中用户取消时，即使第一份已有正文也立即抛出取消', async () => {
  const user = new AbortController();
  const reads = [];
  const search = createPublicWebSearch({
    getApiKey: () => officialKey,
    searchFetch: async () => Response.json({ results: [hit(first, 3), hit(second)] }),
    readPage: async (url, pageSignal) => {
      reads.push(url);
      if (url === second) {
        user.abort();
        pageSignal.throwIfAborted();
      }
      return { title: '天气原文', text: paper, finalUrl: url };
    },
  });
  await assert.rejects(search(query, user.signal), { name: 'AbortError' });
  assert.deepEqual(reads, [first, second]);
});

test('定义提问优先保留主题对应的正式定义和精确位置，排除拆散的主体词和其他词条的定义', async () => {
  const paragraphs = [
    '在机械结构中，声子与不同晶体可以共同出现在同一篇实验记录里。',
    '这里提到声子晶体的形成历史，但这个词条与波导不同。波导被定义为约束波传播路径的结构。',
    '为统一术语，专家分析了声子晶体与其他结构之间的关系，最终将其定义为具有周期性弹性参数的人工结构。',
  ];
  const text = paragraphs.join('\n');
  const search = createPublicWebSearch({
    getApiKey: () => officialKey,
    searchFetch: async () => Response.json({ results: [hit(first)] }),
    readPage: async () => ({ title: '材料术语导读', finalUrl: first, text }),
  });
  for (const input of ['声子晶体的定义', '什么是声子晶体', '声子晶体 定义']) {
    const {
      sources: [source],
    } = await search(input, signal());
    assert.equal(source.text, paragraphs[2]);
    assert.equal(text.slice(source.sourceStart, source.sourceEnd), source.text);
    assert.equal(source.contentHash, createHash('sha256').update(text).digest('hex'));
  }
  const irrelevant = createPublicWebSearch({
    getApiKey: () => officialKey,
    searchFetch: async () => Response.json({ results: [hit(first)] }),
    readPage: async () => ({
      title: '声子晶体',
      finalUrl: first,
      text: paragraphs[0] + ' 波导被定义为约束波传播路径的结构。',
    }),
  });
  assert.deepEqual((await irrelevant('声子晶体的定义', signal())).sources, []);
});

test('指代式定义承接紧邻的主体或开篇的标题，跨段引文仍是长度有界的连续原文', async () => {
  const subject = '倏逝波',
    definition = '该术语被定义为沿界面法向快速衰减的一种波。';
  const search = (title, text) =>
    createPublicWebSearch({
      getApiKey: () => officialKey,
      searchFetch: async () => Response.json({ results: [hit(first)] }),
      readPage: async () => ({ title, text, finalUrl: first }),
    });
  const page = '背景。'.repeat(230) + '以下说明倏逝波。\n' + definition;
  const {
    sources: [joined],
  } = await search('物理词汇', page)(subject + '的定义', signal());
  assert.ok(joined.text.includes(subject) && joined.text.includes(definition));
  assert.ok(joined.text.length <= 600);
  assert.equal(page.slice(joined.sourceStart, joined.sourceEnd), joined.text);
  const {
    sources: [intro],
  } = await search(subject, definition)(subject + '的定义', signal());
  assert.equal(intro.text, definition);
});
