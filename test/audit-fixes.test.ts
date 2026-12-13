import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { freePackage, saveDraft } from '../src/create.js';
import { formatDate } from '../src/format.js';
import { Http, SessionProvider, toDbaUrl } from '../src/http.js';
import { clientIp, createReadOnlyHttpApp, parsePort, parseRateLimit, RateLimiter } from '../src/http-server.js';
import { parseItem } from '../src/item.js';
import { clearUserIdCache, listConversations } from '../src/messages.js';
import { filterComparable } from '../src/price.js';
import { sellPromptText } from '../src/prompts.js';
import { buildSearchParams, flattenFilter } from '../src/search.js';
import { createReadOnlyServer, createServer } from '../src/server.js';
import { CookieJar, saveSession } from '../src/store/session.js';
import { randomBytes } from 'node:crypto';

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');

const session: SessionProvider = { cookieHeader: async () => 'sid=1', onSetCookie: async () => undefined };

async function connectClient(server: ReturnType<typeof createServer>) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

test('toDbaUrl rejects credentials and non-443 ports while allowing 443', () => {
  assert.throws(() => toDbaUrl('https://user@www.dba.dk/x'), /non-DBA/);
  assert.throws(() => toDbaUrl('https://user:pass@www.dba.dk/x'), /non-DBA/);
  assert.throws(() => toDbaUrl('https://www.dba.dk:8443/x'), /non-DBA/);
  assert.equal(toDbaUrl('https://www.dba.dk:443/x'), 'https://www.dba.dk/x');
});

test('Http.getText validates manual redirects and stops SSRF or redirect loops', async () => {
  // Rejects redirect to external host
  const ssrfHttp = new Http({
    minGapMs: 0,
    fetchImpl: (async (_url: string, init?: RequestInit) => {
      assert.equal(init?.redirect, 'manual');
      return new Response(null, { status: 302, headers: { location: 'https://169.254.169.254/latest' } });
    }) as unknown as typeof fetch,
  });
  await assert.rejects(ssrfHttp.getText('/x'), /non-DBA/);

  // Follows valid DBA redirects up to 5 hops
  let hops = 0;
  const okRedirectHttp = new Http({
    minGapMs: 0,
    fetchImpl: (async () => {
      hops++;
      if (hops <= 5) return new Response(null, { status: 302, headers: { location: `/hop-${hops}` } });
      return new Response('final-ok', { status: 200 });
    }) as unknown as typeof fetch,
  });
  assert.equal(await okRedirectHttp.getText('/start'), 'final-ok');
  assert.equal(hops, 6);

  // Rejects > 5 hops
  let loopHops = 0;
  const loopHttp = new Http({
    minGapMs: 0,
    fetchImpl: (async () => {
      loopHops++;
      return new Response(null, { status: 302, headers: { location: `/loop-${loopHops}` } });
    }) as unknown as typeof fetch,
  });
  await assert.rejects(loopHttp.getText('/loop'), /Too many redirects/);
});

test('Http timeout stays active while reading response body in getText() and authed()', async () => {
  const slowBodyFetch = (async (_url: string, init?: RequestInit) => {
    const signal = init?.signal;
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers(),
      text: () =>
        new Promise<string>((_resolve, reject) => {
          if (signal?.aborted) reject(new Error('aborted'));
          signal?.addEventListener('abort', () => reject(new Error('body read timed out')), { once: true });
        }),
    } as unknown as Response;
  }) as unknown as typeof fetch;

  const authedHttp = new Http({ minGapMs: 0, timeoutMs: 25, fetchImpl: slowBodyFetch, session });
  await assert.rejects(authedHttp.authed('GET', '/my-items'), /body read timed out/);

  // For getText, make fetch fail on body timeout without long backoff by testing abort signal directly
  let abortedDuringText = false;
  const singleAttemptFetch = (async (_url: string, init?: RequestInit) => {
    const signal = init?.signal;
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers(),
      text: () =>
        new Promise<string>((resolve, reject) => {
          signal?.addEventListener(
            'abort',
            () => {
              abortedDuringText = true;
              reject(new Error('stream aborted'));
            },
            { once: true },
          );
          setTimeout(() => resolve('too late'), 500);
        }),
    } as unknown as Response;
  }) as unknown as typeof fetch;

  // First call aborts during text(), verify abort fired while body was being read
  const http = new Http({ minGapMs: 0, timeoutMs: 20, fetchImpl: singleAttemptFetch });
  let attempts = 0;
  const fastFailAfterFirst = new Http({
    minGapMs: 0,
    timeoutMs: 20,
    fetchImpl: (async (url: string, init?: RequestInit) => {
      attempts++;
      if (attempts === 1) return singleAttemptFetch(url, init);
      return new Response('recovered', { status: 200 });
    }) as unknown as typeof fetch,
  });
  void http;
  const body = await fastFailAfterFirst.getText('/slow');
  assert.equal(abortedDuringText, true);
  assert.equal(body, 'recovered');
});

test('freePackage strictly checks rawActual === 0 and saveDraft throws on 409 with violations', async () => {
  // Missing price / rawActual must NEVER be treated as free
  assert.equal(
    freePackage({
      props: {
        choices: [{ heading: 'Basis', externalId: 'recommerce-basic', specificationUrn: 'urn:1' }],
      },
    }),
    undefined,
  );
  assert.equal(
    freePackage({
      props: {
        choices: [{ heading: 'Basis', externalId: 'recommerce-basic', specificationUrn: 'urn:1', price: { actual: '45 kr.' } }],
      },
    }),
    undefined,
  );
  assert.equal(
    freePackage({
      props: {
        choices: [{ heading: 'Basis', externalId: 'recommerce-basic', specificationUrn: 'urn:1', price: { rawActual: 0 } }],
      },
    })?.specificationUrn,
    'urn:1',
  );

  // saveDraft throws including violations on 409
  const http = new Http({
    minGapMs: 0,
    session,
    fetchImpl: (async (_url: string, init?: RequestInit) => {
      if (init?.method === 'GET') return Response.json({ etag: 'W/"1"', data: { title: 'Test' } });
      if (init?.method === 'PUT') {
        return Response.json(
          { violations: [{ field: 'title', detail: 'Title is too short' }] },
          { status: 409 },
        );
      }
      return new Response('nope', { status: 500 });
    }) as unknown as typeof fetch,
  });
  await assert.rejects(saveDraft(http, '10000003', { title: 'x' }), /409[\s\S]*title: Title is too short/);
});

test('dba_draft_ad validates images before newDraft and allows images: [] to clear images', async () => {
  const calls: { method: string; url: string; body?: string }[] = [];
  let savedData: Record<string, unknown> = { title: 'Lampe', image: [{ uri: 'item/10000003/old' }] };
  const http = new Http({
    minGapMs: 0,
    session,
    fetchImpl: (async (url: string, init?: RequestInit) => {
      calls.push({ method: String(init?.method ?? 'GET'), url, body: typeof init?.body === 'string' ? init.body : undefined });
      if (url.endsWith('/api/create')) return new Response(null, { status: 303, headers: { location: '/recommerce/create/10000003' } });
      if (url.includes('/my-items/api/single')) {
        return Response.json({ id: 10000003, state: { type: 'DRAFT', label: 'Kladde' }, actions: [], data: { title: 'Lampe' } });
      }
      if (url.endsWith('/api/item/10000003') && init?.method === 'GET') return Response.json({ etag: 'W/"1"', data: savedData });
      if (url.endsWith('/api/item/10000003/validate')) return Response.json({ violations: [] });
      if (url.endsWith('/api/item/10000003') && init?.method === 'PUT') {
        const parsed = JSON.parse(String(init.body)) as { data: Record<string, unknown> };
        savedData = parsed.data;
        return Response.json({ etag: 'W/"2"' });
      }
      if (url.endsWith('/recommerce/create/10000003')) return new Response('<html></html>', { status: 200 });
      return new Response('nope', { status: 500 });
    }) as unknown as typeof fetch,
  });

  const server = createServer({ writeEnabled: true, http });
  const { client, close } = await connectClient(server);
  try {
    // Invalid image path must fail BEFORE newDraft() is called (zero HTTP calls)
    const dir = await mkdtemp(join(tmpdir(), 'dba-bad-img-'));
    const badFile = join(dir, 'readme.txt');
    await writeFile(badFile, 'not an image');
    const badRes = await client.callTool({ name: 'dba_draft_ad', arguments: { title: 'Lampe', images: [badFile] } });
    assert.equal(badRes.isError, true);
    assert.equal(calls.length, 0);

    // Passing images: [] clears existing images
    const clearRes = await client.callTool({ name: 'dba_draft_ad', arguments: { draft: '10000003', images: [] } });
    assert.equal(clearRes.isError, undefined);
    assert.deepEqual(savedData.image, []);
  } finally {
    await close();
  }
});

test('dba_publish_ad blocks shipping on GIVEAWAY and propagates deliveryPage errors', async () => {
  let tradeType = 'GIVEAWAY';
  let deliveryStatus = 500;
  const http = new Http({
    minGapMs: 0,
    session,
    fetchImpl: (async (url: string, init?: RequestInit) => {
      if (url.includes('/my-items/api/single')) {
        return Response.json({ id: 10000003, state: { type: 'DRAFT', label: 'Kladde' }, actions: [], data: { title: 'Gratis lampe' } });
      }
      if (url.endsWith('/api/item/10000003') && init?.method === 'GET') {
        return Response.json({ etag: 'W/"1"', data: { trade_type: tradeType, title: 'Gratis lampe' } });
      }
      if (url.endsWith('/api/item/10000003/validate')) return Response.json({ violations: [] });
      if (url.includes('/recommerce/delivery/10000003')) return new Response('server error', { status: deliveryStatus });
      return new Response('nope', { status: 500 });
    }) as unknown as typeof fetch,
  });

  const server = createServer({ writeEnabled: true, http });
  const { client, close } = await connectClient(server);
  try {
    const giveawayRes = await client.callTool({
      name: 'dba_publish_ad',
      arguments: { draft: '10000003', shipping: { size: 'SMALL' } },
    });
    const giveawayText = (giveawayRes.content as { type: string; text: string }[])[0]!.text;
    assert.match(giveawayText, /giveaway cannot use DBA shipping/i);

    // Non-giveaway with failing deliveryPage() must surface the error, not claim missing address
    tradeType = 'SELL';
    deliveryStatus = 500;
    const errRes = await client.callTool({
      name: 'dba_publish_ad',
      arguments: { draft: '10000003', shipping: { size: 'SMALL' } },
    });
    assert.equal(errRes.isError, true);
    const errText = (errRes.content as { type: string; text: string }[])[0]!.text;
    assert.match(errText, /Could not read DBA's delivery page/);
    assert.doesNotMatch(errText, /has none saved/);
  } finally {
    await close();
  }
});

test('dba_send_message has destructiveHint: true and dba_status clears cached userId', async () => {
  process.env.DBA_MCP_DIR = await mkdtemp(join(tmpdir(), 'dba-status-test-'));
  process.env.DBA_MCP_KEY = randomBytes(32).toString('hex');
  await saveSession(new CookieJar([{ name: 'sid', value: 'abc', domain: '.dba.dk', path: '/', expires: -1, secure: true }]));

  let currentUserId = '111111111';
  const requestedUrls: string[] = [];
  const http = new Http({
    minGapMs: 0,
    session,
    fetchImpl: (async (url: string) => {
      requestedUrls.push(url);
      if (url.endsWith('/my-items')) return new Response(`<script>{"userId":"${currentUserId}"}</script>`, { status: 200 });
      if (url.includes('/conversationgroups')) return Response.json([]);
      if (url.includes('/my-items/api/summary')) return Response.json({ total: 0, facets: [], summaries: [] });
      return new Response('nope', { status: 500 });
    }) as unknown as typeof fetch,
  });

  clearUserIdCache();
  await listConversations(http);
  assert.ok(requestedUrls.some((u) => u.includes('/users/111111111/conversationgroups')));

  const server = createServer({ writeEnabled: true, http });
  const { client, close } = await connectClient(server);
  try {
    const tools = await client.listTools();
    const sendTool = tools.tools.find((t) => t.name === 'dba_send_message');
    assert.equal(sendTool?.annotations?.destructiveHint, true);

    currentUserId = '222222222';
    await client.callTool({ name: 'dba_status', arguments: {} });
    await listConversations(http);
    assert.ok(requestedUrls.some((u) => u.includes('/users/222222222/conversationgroups')));
  } finally {
    clearUserIdCache();
    await close();
  }
});

test('read-only prompts omit local photo upload instructions and DBA_ENABLE_WRITE', async () => {
  const roText = sellPromptText('Cykel', undefined, false);
  assert.match(roText, /Writing is off on this read-only connection/);
  assert.doesNotMatch(roText, /on my computer/);
  assert.doesNotMatch(roText, /DBA_ENABLE_WRITE/);

  const server = createReadOnlyServer(new Http({ minGapMs: 0 }));
  const { client, close } = await connectClient(server);
  try {
    const prompts = await client.listPrompts();
    assert.deepEqual(
      prompts.prompts.map((p) => p.name),
      ['sell_item'],
    );
    const sell = prompts.prompts[0]!;
    assert.doesNotMatch(sell.description ?? '', /private draft with photos/);
    assert.deepEqual(
      (sell.arguments ?? []).map((a) => a.name),
      ['item'],
    );
  } finally {
    await close();
  }
});

test('http-server rate limit 0, trust proxy, bounded RateLimiter, CORS methods, and port validation', async () => {
  assert.equal(parseRateLimit('0'), 0);
  assert.equal(parseRateLimit(undefined), 30);
  assert.equal(parseRateLimit('not-a-number'), 30);

  assert.equal(parsePort('8080'), 8080);
  assert.throws(() => parsePort('abc'));
  assert.throws(() => parsePort('0'));
  assert.throws(() => parsePort('65536'));
  assert.throws(() => parsePort('-5'));
  assert.throws(() => parsePort('3000.5'));

  const fakeReq = {
    headers: { 'x-forwarded-for': '203.0.113.9, 10.0.0.1' },
    socket: { remoteAddress: '127.0.0.1' },
  } as unknown as IncomingMessage;
  assert.equal(clientIp(fakeReq, false), '127.0.0.1');
  assert.equal(clientIp(fakeReq, true), '203.0.113.9');

  const rl = new RateLimiter(5, 60_000, 3);
  assert.equal(rl.allow('10.0.0.1', 1000), true);
  assert.equal(rl.allow('10.0.0.2', 1001), true);
  assert.equal(rl.allow('10.0.0.3', 1002), true);
  assert.equal(rl.allow('10.0.0.4', 1003), true);
  assert.equal(rl.size, 3);

  // Verify DBA_HTTP_RATE_LIMIT=0 disables rate limiting and /mcp CORS methods are POST, OPTIONS
  const prevLimit = process.env.DBA_HTTP_RATE_LIMIT;
  process.env.DBA_HTTP_RATE_LIMIT = '0';
  const server = createReadOnlyHttpApp();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;
  try {
    const preflight = await fetch(`${base}/mcp`, { method: 'OPTIONS' });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-methods'), 'POST, OPTIONS');

    for (let i = 0; i < 35; i++) {
      const res = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: i + 1, method: 'tools/list', params: {} }),
      });
      assert.equal(res.status, 200);
    }
  } finally {
    if (prevLimit === undefined) delete process.env.DBA_HTTP_RATE_LIMIT;
    else process.env.DBA_HTTP_RATE_LIMIT = prevLimit;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('CookieJar lowercases Domain, ignores non-numeric Max-Age, and enforces RFC 6265 path boundary', () => {
  const jar = new CookieJar();
  jar.update('https://www.dba.dk/app/home', [
    'a=1; Domain=DBA.DK; Path=/app; Max-Age=abc; Secure',
    'b=2; Domain=DBA.DK; Path=/app; Max-Age=; Secure',
  ]);
  assert.equal(jar.cookies.length, 2);
  assert.equal(jar.cookies[0]!.domain, '.dba.dk');
  assert.equal(jar.cookies[0]!.expires, -1);
  assert.equal(jar.cookies[1]!.expires, -1);

  assert.equal(jar.header('https://www.dba.dk/app'), 'a=1; b=2');
  assert.equal(jar.header('https://www.dba.dk/app/sub'), 'a=1; b=2');
  assert.equal(jar.header('https://www.dba.dk/apple'), undefined);
});

test('parseItem handles malformed mapHref and missing lon; formatDate guards NaN', () => {
  const malformedHtml = `
    <main>
      <h1 data-testid="object-title">Test</h1>
      <a data-testid="map-link" href="http://[::1">Map</a>
    </main>
  `;
  const item1 = parseItem(malformedHtml, '10000001');
  assert.equal(item1.coordinates, undefined);

  const missingLonHtml = `
    <main>
      <h1 data-testid="object-title">Test</h1>
      <a data-testid="map-link" href="https://www.dba.dk/map?lat=55.5">Map</a>
    </main>
  `;
  const item2 = parseItem(missingLonHtml, '10000001');
  assert.equal(item2.coordinates, undefined);

  assert.equal(formatDate(Number.NaN), 'unknown date');
  assert.equal(formatDate(new Date('not-a-date')), 'unknown date');
});

test('price filtering keeps explicit accessory words, dba_price_check aligns count, search supports condition 5 and aa folding', async () => {
  const listings = [
    { title: 'Apple Watch rem 44mm' },
    { title: 'Apple Watch rem defekt' },
    { title: 'Apple Watch oplader' },
  ];
  const byQuery = filterComparable(listings, { query: 'Apple Watch rem', dropAccessories: true });
  assert.deepEqual(byQuery.kept.map((l) => l.title), ['Apple Watch rem 44mm']);

  const byMust = filterComparable(listings, { mustContain: ['oplader'], dropAccessories: true });
  assert.deepEqual(byMust.kept.map((l) => l.title), ['Apple Watch oplader']);

  // Condition 5 (needs_repair) and aa -> a folding
  assert.equal(buildSearchParams({ condition: ['needs_repair'] }).toString(), 'condition=5');
  const filter = {
    name: 'location',
    display_name: 'Lokation',
    type: 'STANDARD_FILTER',
    filter_items: [
      { name: 'location', display_name: 'Aarhus', value: '1.200006.218000', hits: 4 },
      { name: 'location', display_name: 'Ålborg', value: '1.200007.219000', hits: 3 },
    ],
  };
  assert.deepEqual(flattenFilter(filter, 'århus'), ['Aarhus: 1.200006.218000 (4 hits)']);
  assert.deepEqual(flattenFilter(filter, 'aalborg'), ['Ålborg: 1.200007.219000 (3 hits)']);

  // dba_price_check summary count matches stats.count when placeholder/outliers exist
  const http = new Http({
    minGapMs: 0,
    fetchImpl: (async () =>
      Response.json({
        docs: [
          { id: '1', heading: 'Item A', price: { amount: 100 } },
          { id: '2', heading: 'Item B', price: { amount: 200 } },
          { id: '3', heading: 'Item C', price: { amount: 300 } },
          { id: '4', heading: 'Item D', price: { amount: 0 } },
          { id: '5', heading: 'Item E', price: { amount: 999999 } },
        ],
        filters: [],
        metadata: { result_size: { match_count: 5 }, paging: { current: 1, last: 1 } },
      })) as unknown as typeof fetch,
  });
  const server = createReadOnlyServer(http);
  const { client, close } = await connectClient(server);
  try {
    const res = await client.callTool({ name: 'dba_price_check', arguments: { query: 'Item' } });
    const text = (res.content as { type: string; text: string }[])[0]!.text;
    assert.match(text, /sampled 5, compared 3 \(2 without valid price or extreme outliers\)/);
    assert.match(text, /Asking prices of 3 comparable listings:/);
  } finally {
    await close();
  }
});

test('CLI validates --port and documents --host; manifest.json defaults enable_write to false', async () => {
  const indexJs = fileURLToPath(new URL('../src/index.js', import.meta.url));
  const help = await execFileAsync(process.execPath, [indexJs, 'help']);
  assert.match(help.stdout, /--host/);

  await assert.rejects(execFileAsync(process.execPath, [indexJs, 'serve-http', '--port', 'notaport']), /Invalid port/);

  const manifest = JSON.parse(await readFile(join(repoRoot, 'manifest.json'), 'utf8')) as {
    user_config: { enable_write: { default: boolean } };
  };
  assert.equal(manifest.user_config.enable_write.default, false);
});
