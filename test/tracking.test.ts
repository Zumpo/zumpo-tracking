import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildTagScriptSrc,
  createZumpoProxy,
  createZumpoServerTracker,
  extractClickIds,
  extractRequestUser,
  filterSafeCookies,
  generateEventId,
  rewriteTagCollectorUrl,
  zumpo,
} from '../src/index.js';
import { POST as dropInProxyPost } from '../src/proxy.js';
import { ZumpoTracking } from '../src/next.js';

const tempDirs: string[] = [];
const savedEnv = new Map<string, string | undefined>();
const originalFetch = globalThis.fetch;

function setEnv(key: string, value: string | undefined): void {
  if (!savedEnv.has(key)) {
    savedEnv.set(key, process.env[key]);
  }
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  for (const [key, value] of savedEnv.entries()) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  savedEnv.clear();
  globalThis.fetch = originalFetch;
  vi.doUnmock('next/headers');
});

function makeCookieStore(entries: Record<string, string>) {
  return {
    get(name: string) {
      return name in entries ? { value: entries[name]! } : undefined;
    },
  };
}

describe('@zumpo/tracking', () => {
  it('renders <script async src> for both direct and first-party proxy modes', () => {
    expect(buildTagScriptSrc({ siteKey: 'zs_abc' })).toBe('https://api.zumpo.io/v1/z.js?s=zs_abc');
    expect(buildTagScriptSrc({ siteKey: 'zs_abc', proxyPath: '/zt/' })).toBe('/zt/z.js');

    const el = ZumpoTracking({ siteKey: 'zs_abc', proxyPath: '/zt', nonce: 'n1' });
    expect(el?.type).toBe('script');
    expect((el?.props as { src: string; async: boolean; nonce: string }).src).toBe('/zt/z.js');
    expect((el?.props as { async: boolean }).async).toBe(true);
    expect((el?.props as { nonce: string }).nonce).toBe('n1');
    expect(ZumpoTracking({ siteKey: '' })).toBeNull();
  });

  it('extracts cookies, Google gtag linkers, IP, user-agent, country, and sourceUrl via extractRequestUser', () => {
    const cookies = makeCookieStore({
      _fbp: 'fb.1.1700000000.123456',
      _fbc: 'fb.1.1700000000.AbCdEf',
      _ttp: 'tt_pixel_1',
      li_fat_id: 'li_click_1',
      _epik: 'dj0yJnU9MQ',
      _rdt_uuid: '1700000000.rdt-uuid',
      _zid: 'zid_visitor_42',
      _gcl_aw: 'GCL.1700000000.CjwKCAiA_gclid-1',
      _gcl_gb: 'GCL.1700000000.ClQKCQiA_wbraid-2',
      _gcl_ag: '2.1.k0AAAAAD_gbraid-3$i1700000000',
    });
    const headers = new Headers({
      'x-real-ip': '203.0.113.10',
      'x-forwarded-for': '198.51.100.1, 10.0.0.1',
      'user-agent': 'Mozilla/5.0 TestAgent',
      'x-vercel-ip-country': 'US',
      referer: 'https://shop.example.com/checkout',
    });

    const extracted = extractRequestUser({ cookies, headers });
    expect(extracted).toEqual({
      user: {
        visitorId: 'zid_visitor_42',
        ipAddress: '203.0.113.10',
        userAgent: 'Mozilla/5.0 TestAgent',
        country: 'us',
        clickIds: {
          fbp: 'fb.1.1700000000.123456',
          fbc: 'fb.1.1700000000.AbCdEf',
          ttp: 'tt_pixel_1',
          li_fat_id: 'li_click_1',
          epik: 'dj0yJnU9MQ',
          rdt_uuid: '1700000000.rdt-uuid',
          gclid: 'CjwKCAiA_gclid-1',
          wbraid: 'ClQKCQiA_wbraid-2',
          gbraid: '0AAAAAD_gbraid-3',
        },
      },
      sourceUrl: 'https://shop.example.com/checkout',
    });

    // Percent-encoded `%24` in `_gcl_ag`, plain header map, x-forwarded-for fallback, cf-ipcountry.
    const encoded = extractRequestUser({
      cookies: makeCookieStore({
        _gcl_ag: '2.1.k0AAAAAD_encoded%24i1700000000',
        _gcl_aw: 'not-a-valid-gcl',
      }),
      headers: {
        'X-Forwarded-For': '198.51.100.77, 10.0.0.2',
        'CF-IPCountry': 'DE',
      },
    });
    expect(encoded).toEqual({
      user: {
        ipAddress: '198.51.100.77',
        country: 'de',
        clickIds: {
          gbraid: '0AAAAAD_encoded',
        },
      },
    });

    // Cloudflare unknown ("XX") and Tor ("T1") country sentinels are skipped.
    expect(extractRequestUser({ headers: { 'cf-ipcountry': 'XX' } })).toEqual({ user: {} });
    expect(extractRequestUser({ headers: { 'cf-ipcountry': 'T1' } })).toEqual({ user: {} });
  });

  it('forwards only allowlisted ad/collector cookies and strips app session cookies and Authorization', async () => {
    const forwarded: Array<{ url: string; headers: Record<string, string>; body?: string }> = [];
    const stubFetch: typeof fetch = async (input, init) => {
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries((init?.headers ?? {}) as Record<string, string>)) {
        headers[k.toLowerCase()] = v;
      }
      const body =
        init?.body instanceof ArrayBuffer
          ? new TextDecoder().decode(init.body)
          : typeof init?.body === 'string'
            ? init.body
            : undefined;
      forwarded.push({ url: String(input), headers, body });

      if (String(input).includes('/z.js')) {
        return new Response(
          '(function(w,d){var U="https://api.zumpo.io/v1/e",S="zs_123";})();',
          { status: 200, headers: { 'content-type': 'text/javascript; charset=utf-8' } },
        );
      }
      return new Response(null, { status: 204 });
    };

    const proxy = createZumpoProxy({
      siteKey: 'zs_123',
      prefix: '/zt',
      upstreamBaseUrl: 'https://api.zumpo.io/v1',
      fetch: stubFetch,
    });

    const jsRes = await proxy(
      new Request('https://shop.example.com/zt/z.js', {
        headers: {
          cookie: 'session_secret=NO; _fbp=fb.1.123',
          authorization: 'Bearer MUST_NOT_LEAK',
        },
      }),
    );
    expect(jsRes.status).toBe(200);
    const script = await jsRes.text();
    expect(script).toContain('var U="/zt/e"');
    expect(script).not.toContain('https://api.zumpo.io/v1/e');
    expect(forwarded[0]!.headers.cookie).toBeUndefined();
    expect(forwarded[0]!.headers.authorization).toBeUndefined();

    // Only app cookie -> no cookie header forwarded at all.
    const appOnlyRes = await proxy(
      new Request('https://shop.example.com/zt/e', {
        method: 'POST',
        headers: {
          'content-type': 'text/plain',
          origin: 'https://shop.example.com',
          'user-agent': 'TestBrowser/1.0',
          cookie: 'session_secret=MUST_NOT_LEAK; next-auth.session-token=SECRET; connect.sid=ABC',
          authorization: 'Bearer MUST_NOT_LEAK',
        },
        body: JSON.stringify({ s: 'zs_123', e: [{ n: 'Purchase', id: 'ord_1' }] }),
      }),
    );
    expect(appOnlyRes.status).toBe(204);
    expect(forwarded[1]!.url).toBe('https://api.zumpo.io/v1/e');
    expect(forwarded[1]!.headers.cookie).toBeUndefined();
    expect(forwarded[1]!.headers.authorization).toBeUndefined();
    expect(forwarded[1]!.headers.origin).toBe('https://shop.example.com');

    // Mixed safe + unsafe cookies -> only safe allowlisted cookies are forwarded.
    const mixedCookie = [
      'session_secret=NOPE',
      '_zid=z_1',
      '_fbp=fb.1.1',
      '_fbc=fb.1.2',
      '_ttp=tt_1',
      'li_fat_id=li_1',
      '_epik=ep_1',
      '_rdt_uuid=rdt_1',
      '__oppref=op_1',
      '_gcl_aw=GCL.1.G1',
      '_ga=GA1.1.1',
      '_ga_ABC123=GS1.1',
      '_gid=GA1.2.1',
      'FPID=FPID2.1',
      'FPLC=FPLC1',
      '__Host-auth=NOPE',
      'FP123=NOPE',
    ].join('; ');

    const mixedRes = await proxy(
      new Request('https://shop.example.com/zt/e', {
        method: 'POST',
        headers: {
          'content-type': 'text/plain',
          cookie: mixedCookie,
          authorization: 'Bearer NOPE',
        },
        body: JSON.stringify({ s: 'zs_123', e: [{ n: 'PageView', id: 'pv_1' }] }),
      }),
    );
    expect(mixedRes.status).toBe(204);
    expect(forwarded[2]!.headers.authorization).toBeUndefined();
    expect(forwarded[2]!.headers.cookie).toBe(
      [
        '_zid=z_1',
        '_fbp=fb.1.1',
        '_fbc=fb.1.2',
        '_ttp=tt_1',
        'li_fat_id=li_1',
        '_epik=ep_1',
        '_rdt_uuid=rdt_1',
        '__oppref=op_1',
        '_gcl_aw=GCL.1.G1',
        '_ga=GA1.1.1',
        '_ga_ABC123=GS1.1',
        '_gid=GA1.2.1',
        'FPID=FPID2.1',
        'FPLC=FPLC1',
      ].join('; '),
    );
    expect(filterSafeCookies('session=1; auth=2')).toBeUndefined();

    // Unknown subpath -> 404 fail-closed.
    expect((await proxy(new Request('https://shop.example.com/zt/secret'))).status).toBe(404);
    // Missing siteKey -> 404 fail-closed.
    const unconfigured = createZumpoProxy({ siteKey: '' });
    expect((await unconfigured(new Request('https://shop.example.com/zt/z.js'))).status).toBe(404);
  });

  it('enforces a streaming 16 KiB body cap on /e and cancels oversized streams', async () => {
    let upstreamCalls = 0;
    const proxy = createZumpoProxy({
      siteKey: 'zs_123',
      fetch: async () => {
        upstreamCalls += 1;
        return new Response(null, { status: 204 });
      },
    });

    // Exactly 16 KiB succeeds.
    const exact16k = new Uint8Array(16 * 1024).fill(97);
    const okRes = await proxy(
      new Request('https://shop.example.com/zt/e', {
        method: 'POST',
        body: exact16k,
      }),
    );
    expect(okRes.status).toBe(204);
    expect(upstreamCalls).toBe(1);

    // Chunked stream (no Content-Length) exceeding 16 KiB cancels the reader and returns 413.
    let pulled = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        if (pulled <= 10) {
          controller.enqueue(new Uint8Array(4 * 1024).fill(98));
        } else {
          controller.close();
        }
      },
      cancel() {
        cancelled = true;
      },
    });

    const req = new Request('https://shop.example.com/zt/e', {
      method: 'POST',
      body: stream,
      duplex: 'half',
    } as RequestInit);

    const tooLargeRes = await proxy(req);
    expect(tooLargeRes.status).toBe(413);
    expect(cancelled).toBe(true);
    // Stopped immediately on the 5th 4 KiB chunk (20 KiB > 16 KiB) without draining all 10 chunks.
    expect(pulled).toBeLessThan(10);
    expect(upstreamCalls).toBe(1);
  });

  it('supports Next.js App Router context.params with basePath and verifies Zumpo-Forwarded HMAC', async () => {
    const forwardedHeaders: Record<string, string>[] = [];
    const secret = 'proxy_hmac_secret_test_key_123';

    const proxy = createZumpoProxy({
      siteKey: 'zs_base',
      secret,
      upstreamBaseUrl: 'https://api.zumpo.io/v1',
      fetch: async (input, init) => {
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries((init?.headers ?? {}) as Record<string, string>)) {
          headers[k.toLowerCase()] = v;
        }
        forwardedHeaders.push(headers);
        if (String(input).includes('/z.js')) {
          return new Response(
            '(function(w,d){var U="https://api.zumpo.io/v1/e",S="zs_base";})();',
            { status: 200 },
          );
        }
        return new Response(null, { status: 204 });
      },
    });

    // Next.js 15+ async params with basePath `/shop`.
    const jsRes = await proxy(
      new Request('https://store.example.com/shop/zt/z.js', {
        headers: {
          'x-forwarded-host': 'store.example.com',
          'x-real-ip': '203.0.113.55',
          'x-vercel-ip-country': 'GB',
          'x-vercel-ip-country-region': 'ENG',
        },
      }),
      { params: Promise.resolve({ path: ['z.js'] }) },
    );
    expect(jsRes.status).toBe(200);
    expect(await jsRes.text()).toContain('var U="/shop/zt/e"');

    // Next.js 14 sync params on `/shop/zt/e`.
    const beforeSec = Math.floor(Date.now() / 1000);
    const collectRes = await proxy(
      new Request('https://store.example.com/shop/zt/e', {
        method: 'POST',
        headers: {
          'content-type': 'text/plain',
          'x-forwarded-host': 'store.example.com',
          'x-real-ip': '203.0.113.55',
          'x-vercel-ip-country': 'GB',
          'x-vercel-ip-country-region': 'ENG',
        },
        body: JSON.stringify({ s: 'zs_base', e: [{ n: 'Purchase', id: 'ord_9' }] }),
      }),
      { params: { path: ['e'] } },
    );
    const afterSec = Math.floor(Date.now() / 1000);
    expect(collectRes.status).toBe(204);

    const headerValue = forwardedHeaders[1]!['zumpo-forwarded'];
    expect(headerValue).toBeDefined();
    const parts = headerValue!.split('.');
    expect(parts).toHaveLength(3);
    expect(parts[0]).toBe('v1');

    const expectedMac = createHmac('sha256', secret)
      .update(`v1.${parts[1]!}`)
      .digest('hex');
    expect(parts[2]).toBe(expectedMac);

    const decoded = JSON.parse(
      Buffer.from(parts[1]!, 'base64url').toString('utf8'),
    ) as {
      host: string;
      prefix: string;
      ip: string;
      country: string;
      region: string;
      at: number;
    };
    expect(decoded.host).toBe('store.example.com');
    expect(decoded.prefix).toBe('/shop/zt');
    expect(decoded.ip).toBe('203.0.113.55');
    expect(decoded.country).toBe('gb');
    expect(decoded.region).toBe('ENG');
    expect(decoded.at).toBeGreaterThanOrEqual(beforeSec);
    expect(decoded.at).toBeLessThanOrEqual(afterSec);

    // Unknown subpath via context.params returns 404.
    const unknownRes = await proxy(
      new Request('https://store.example.com/shop/zt/admin'),
      { params: Promise.resolve({ path: ['admin'] }) },
    );
    expect(unknownRes.status).toBe(404);
  });

  it('returns 503 on upstream timeout or network error for both /z.js and /e', async () => {
    const hangUntilAbort: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(init.signal?.reason ?? new Error('aborted'));
        });
      });

    const slowProxy = createZumpoProxy({
      siteKey: 'zs_timeout',
      tagTimeoutMs: 25,
      collectTimeoutMs: 25,
      fetch: hangUntilAbort,
    });

    const jsTimeout = await slowProxy(new Request('https://shop.example.com/zt/z.js'));
    expect(jsTimeout.status).toBe(503);
    expect(jsTimeout.headers.get('cache-control')).toBe('no-store');

    const collectTimeout = await slowProxy(
      new Request('https://shop.example.com/zt/e', { method: 'POST', body: '{}' }),
    );
    expect(collectTimeout.status).toBe(503);
    expect(collectTimeout.headers.get('cache-control')).toBe('no-store');

    const networkFailProxy = createZumpoProxy({
      siteKey: 'zs_neterr',
      fetch: async () => {
        throw new Error('ECONNREFUSED');
      },
    });
    expect(
      (await networkFailProxy(new Request('https://shop.example.com/zt/e', { method: 'POST', body: '{}' }))).status,
    ).toBe(503);
  });

  it('sends server-side conversions, merges request context with caller overrides, and supports lazy zumpo singleton', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const tracker = createZumpoServerTracker({
      apiKey: 'sk_test_' + 'a'.repeat(64),
      profileId: '65f000000000000000000001',
      baseUrl: 'https://api.example.test/v1',
      fetch: async (url, init) => {
        calls.push({ url: String(url), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
        return new Response(JSON.stringify({ accepted: 1, deliveriesQueued: 1 }), {
          status: 202,
          headers: { 'content-type': 'application/json' },
        });
      },
    });

    const eventId = generateEventId();
    const clickIds = extractClickIds('https://shop.example.com/?gclid=G123&ttclid=T456&utm_source=x');
    expect(clickIds).toEqual({ gclid: 'G123', ttclid: 'T456' });

    const out = await tracker.track(
      {
        eventName: 'Purchase',
        eventId,
        value: 99.5,
        currency: 'USD',
        user: {
          email: 'buyer@example.com',
          ipAddress: '198.51.100.9',
          clickIds: { gclid: 'CALLER_GCLID', ttclid: 'T456' },
        },
      },
      {
        request: {
          cookies: makeCookieStore({
            _fbp: 'fb.1.999',
            _gcl_aw: 'GCL.1700000000.COOKIE_GCLID',
            _zid: 'zid_99',
          }),
          headers: new Headers({
            'x-real-ip': '203.0.113.1',
            'user-agent': 'Safari/18',
            'x-vercel-ip-country': 'FR',
            referer: 'https://shop.example.com/cart',
          }),
        },
      },
    );

    expect(out.eventId).toBe(eventId);
    expect(calls[0]!.url).toBe('https://api.example.test/v1/events');
    const sentEvent = (calls[0]!.body.events as Array<Record<string, unknown>>)[0]!;
    expect(sentEvent.eventId).toBe(eventId);
    expect(sentEvent.sourceUrl).toBe('https://shop.example.com/cart');
    expect(sentEvent.user).toEqual({
      email: 'buyer@example.com',
      ipAddress: '198.51.100.9',
      userAgent: 'Safari/18',
      country: 'fr',
      visitorId: 'zid_99',
      clickIds: {
        fbp: 'fb.1.999',
        gclid: 'CALLER_GCLID',
        ttclid: 'T456',
      },
    });
    expect(rewriteTagCollectorUrl('var U="https://api.zumpo.io/v1/e"', '/zt/e')).toBe('var U="/zt/e"');

    // Lazy `zumpo` singleton never throws on import/creation; validates lazily on call.
    setEnv('ZUMPO_API_KEY', undefined);
    setEnv('ZUMPO_PROFILE_ID', undefined);
    setEnv('ZUMPO_API_URL', undefined);

    const lazyTracker = createZumpoServerTracker();
    await expect(lazyTracker.track({ eventName: 'Lead' })).rejects.toThrow(/profileId/i);
    await expect(
      zumpo.track({ eventName: 'Lead' }, { profileId: '65f000000000000000000002' }),
    ).rejects.toThrow(/ZUMPO_API_KEY/i);

    // Once env vars are configured, singleton sends cleanly outside Next.js (silent fallback to {}).
    setEnv('ZUMPO_API_KEY', 'sk_test_' + 'b'.repeat(64));
    setEnv('ZUMPO_PROFILE_ID', '65f000000000000000000003');
    setEnv('ZUMPO_API_URL', 'https://singleton.example.test/v1');

    const singletonCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    globalThis.fetch = (async (input, init) => {
      singletonCalls.push({
        url: String(input),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({ accepted: 1, deliveriesQueued: 1 }), {
        status: 202,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const singletonOut = await zumpo.track({
      eventName: 'Lead',
      user: { email: 'lead@example.com' },
    });
    expect(singletonOut.eventId).toBeTruthy();
    expect(singletonCalls[0]!.url).toBe('https://singleton.example.test/v1/events');
    expect(singletonCalls[0]!.body.profileId).toBe('65f000000000000000000003');
  });

  it('automatically reads Next.js next/headers when fromRequest !== false and skips when false', async () => {
    let cookiesCalls = 0;
    vi.doMock('next/headers', () => ({
      cookies: async () => {
        cookiesCalls += 1;
        return makeCookieStore({
          _fbp: 'fb.1.next.100',
          _gcl_gb: 'GCL.1700000000.NEXT_WBRAID',
          _zid: 'zid_next',
        });
      },
      headers: async () =>
        new Headers({
          'x-real-ip': '203.0.113.88',
          'user-agent': 'NextServer/15',
          'x-vercel-ip-country': 'NL',
          referer: 'https://next.example.com/pricing',
        }),
    }));

    const sent: Array<Record<string, unknown>> = [];
    const tracker = createZumpoServerTracker({
      apiKey: 'sk_test_' + 'c'.repeat(64),
      profileId: '65f000000000000000000004',
      baseUrl: 'https://api.example.test/v1',
      fetch: async (_url, init) => {
        sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response(JSON.stringify({ accepted: 1, deliveriesQueued: 1 }), {
          status: 202,
          headers: { 'content-type': 'application/json' },
        });
      },
    });

    await tracker.track({
      eventName: 'SignUp',
      user: { email: 'user@next.example.com', country: 'be' },
    });
    expect(cookiesCalls).toBe(1);
    const first = (sent[0]!.events as Array<Record<string, unknown>>)[0]!;
    expect(first.sourceUrl).toBe('https://next.example.com/pricing');
    expect(first.user).toEqual({
      email: 'user@next.example.com',
      country: 'be',
      ipAddress: '203.0.113.88',
      userAgent: 'NextServer/15',
      visitorId: 'zid_next',
      clickIds: {
        fbp: 'fb.1.next.100',
        wbraid: 'NEXT_WBRAID',
      },
    });

    // When `fromRequest: false`, `next/headers` is not invoked at all.
    await tracker.track({ eventName: 'CronSync' }, { fromRequest: false });
    expect(cookiesCalls).toBe(1);
    const second = (sent[1]!.events as Array<Record<string, unknown>>)[0]!;
    expect(second.sourceUrl).toBeUndefined();
    expect(second.user).toEqual({});

    // Drop-in Next.js POST handler reads ZUMPO_SITE_KEY + ZUMPO_PROXY_SECRET from env.
    setEnv('ZUMPO_SITE_KEY', 'zs_env_dropin');
    setEnv('ZUMPO_PROXY_SECRET', 'env_secret_xyz');
    setEnv('ZUMPO_API_URL', 'https://env.example.test/v1');

    let capturedForwarded: string | undefined;
    globalThis.fetch = (async (_input, init) => {
      const hdrs = (init?.headers ?? {}) as Record<string, string>;
      capturedForwarded = hdrs['Zumpo-Forwarded'] ?? hdrs['zumpo-forwarded'];
      return new Response(null, { status: 204 });
    }) as typeof fetch;

    const dropInRes = await dropInProxyPost(
      new Request('https://envshop.example.com/app/zt/e', {
        method: 'POST',
        headers: { 'x-real-ip': '203.0.113.99' },
        body: '{}',
      }),
      { params: Promise.resolve({ path: ['e'] }) },
    );
    expect(dropInRes.status).toBe(204);
    expect(capturedForwarded).toMatch(/^v1\.[A-Za-z0-9_-]+\.[0-9a-f]{64}$/);
  });

  it('packs all subpath exports cleanly via pnpm pack', () => {
    const pkgRoot = fileURLToPath(new URL('..', import.meta.url));
    const packDir = mkdtempSync(join(tmpdir(), 'zumpo-tracking-pack-'));
    tempDirs.push(packDir);
    execFileSync('pnpm', ['pack', '--pack-destination', packDir], { cwd: pkgRoot, stdio: 'pipe' });
    const tgz = readdirSync(packDir).find((f) => f.endsWith('.tgz'));
    expect(tgz).toBeDefined();
    execFileSync('tar', ['-xzf', join(packDir, tgz!), '-C', packDir]);
    const pkgDir = join(packDir, 'package');
    const manifest = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as {
      name: string;
      version: string;
      exports: Record<string, { default: string; types: string }>;
    };
    expect(manifest.name).toBe('@zumpo/tracking');
    expect(manifest.version).toBe('0.2.0');
    expect(manifest.exports['./next']?.default).toBe('./dist/next.js');
    expect(manifest.exports['./next/proxy']?.default).toBe('./dist/proxy.js');
    expect(manifest.exports['./next/server']?.default).toBe('./dist/server.js');
    expect(existsSync(join(pkgDir, 'dist', 'request-user.js'))).toBe(true);
    expect(existsSync(join(pkgDir, 'dist', 'request-user.d.ts'))).toBe(true);
  }, 120_000);
});
