import { describe, expect, it } from 'vitest';

import {
  MAX_TRACKING_PAYLOAD_BYTES,
  createZumpoTrackingHandler,
} from '../src/handler.js';

const TEST_API_KEY = 'sk_test_super_secret_key_do_not_leak_999';

function mockFetch(
  responder: (
    url: string,
    init: RequestInit | undefined,
  ) => Promise<Response> | Response,
): typeof globalThis.fetch {
  return (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    return Promise.resolve(responder(url, init));
  };
}

describe('createZumpoTrackingHandler (/zt proxy)', () => {
  it('GET returns 200 health check with Cache-Control: no-store', async () => {
    const { GET } = createZumpoTrackingHandler({ apiKey: TEST_API_KEY });
    const res = await GET();

    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({
      ok: true,
      proxy: 'zumpo-tracking',
    });
  });

  it('POST forwards event with Bearer key, mints _zmp_id cookie, and enriches IP/UA/click IDs', async () => {
    let capturedUrl = '';
    let capturedAuth = '';
    let capturedIdempotency = '';
    let capturedPayload: Record<string, unknown> | undefined;

    const { POST } = createZumpoTrackingHandler({
      apiKey: TEST_API_KEY,
      apiBaseUrl: 'https://api.zumpo.io',
      profileId: 'prof_123',
      fetch: mockFetch(async (url, init) => {
        capturedUrl = url;
        const headers = new Headers(init?.headers);
        capturedAuth = headers.get('authorization') ?? '';
        capturedIdempotency = headers.get('idempotency-key') ?? '';
        capturedPayload = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(JSON.stringify({ eventsReceived: 1, stored: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }),
    });

    const req = new Request('https://shop.example.com/zt', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': '203.0.113.55, 10.0.0.1',
        'user-agent': 'Mozilla/5.0 Chrome/131',
        referer: 'https://shop.example.com/checkout?gclid=gcl_abc',
        cookie: '_fbp=fb.1.1.111; _fbc=fb.1.1.222; _ttp=ttp_333',
      },
      body: JSON.stringify({
        eventName: 'Purchase',
        eventId: 'evt_dedup_001',
        value: 99.5,
        currency: 'USD',
        user: {
          email: 'buyer@example.com',
          ip: '1.2.3.4', // Server-observed IP must take precedence
        },
        customData: { orderId: 'ord_9' },
      }),
    });

    const res = await POST(req);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');

    const json = (await res.json()) as { ok: boolean; eventId: string; visitorId: string };
    expect(json.ok).toBe(true);
    expect(json.eventId).toBe('evt_dedup_001');
    expect(json.visitorId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );

    const setCookie = res.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain(`_zmp_id=${json.visitorId}`);
    expect(setCookie).toContain('Max-Age=31536000');
    expect(setCookie).toContain('Path=/');
    expect(setCookie).toContain('SameSite=Lax');
    expect(setCookie).toContain('Secure');

    expect(capturedUrl).toBe('https://api.zumpo.io/v1/events');
    expect(capturedAuth).toBe(`Bearer ${TEST_API_KEY}`);
    expect(capturedIdempotency).toBe('evt_dedup_001');

    const events = capturedPayload?.events as Array<Record<string, unknown>>;
    expect(capturedPayload?.profileId).toBe('prof_123');
    expect(events).toHaveLength(1);
    const event = events[0]!;
    expect(event.eventName).toBe('Purchase');
    expect(event.eventId).toBe('evt_dedup_001');
    expect(event.value).toBe(99.5);
    expect(event.currency).toBe('USD');
    expect(event.user).toEqual({
      email: 'buyer@example.com',
      ipAddress: '203.0.113.55',
      userAgent: 'Mozilla/5.0 Chrome/131',
      visitorId: json.visitorId,
      clickIds: {
        fbp: 'fb.1.1.111',
        fbc: 'fb.1.1.222',
        ttp: 'ttp_333',
        gclid: 'gcl_abc',
      },
    });
  });

  it('POST preserves existing _zmp_id cookie and generates evt_<24-hex> when eventId is omitted', async () => {
    const { POST } = createZumpoTrackingHandler({
      apiKey: TEST_API_KEY,
      fetch: mockFetch(() => new Response(JSON.stringify({ ok: true }), { status: 200 })),
    });

    const req = new Request('http://localhost:3000/zt', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: '_zmp_id=existing-visitor-77',
      },
      body: JSON.stringify({ eventName: 'PageView' }),
    });

    const res = await POST(req);
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean; eventId: string; visitorId: string };
    expect(json.visitorId).toBe('existing-visitor-77');
    expect(json.eventId).toMatch(/^evt_[0-9a-f]{24}$/);

    // Plain HTTP request should not attach Secure flag so localhost dev works.
    const setCookie = res.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('_zmp_id=existing-visitor-77');
    expect(setCookie).not.toContain('Secure');
  });

  it('POST rejects payloads exceeding 64 KiB with 413 (both Content-Length and streaming)', async () => {
    let fetchCalled = false;
    const { POST } = createZumpoTrackingHandler({
      apiKey: TEST_API_KEY,
      fetch: mockFetch(() => {
        fetchCalled = true;
        return new Response('{}', { status: 200 });
      }),
    });

    const hugeBody = JSON.stringify({
      eventName: 'PageView',
      customData: { padding: 'x'.repeat(MAX_TRACKING_PAYLOAD_BYTES + 128) },
    });

    // Case 1: Content-Length header present
    const res1 = await POST(
      new Request('https://shop.example.com/zt', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(hugeBody, 'utf8')),
        },
        body: hugeBody,
      }),
    );
    expect(res1.status).toBe(413);
    expect(await res1.json()).toEqual({ ok: false, error: 'payload_too_large' });

    // Case 2: Streaming body with no Content-Length header
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(hugeBody));
        controller.close();
      },
    });
    const res2 = await POST(
      new Request('https://shop.example.com/zt', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: stream,
        // Node fetch requires duplex for ReadableStream bodies
        ...({ duplex: 'half' } as Record<string, unknown>),
      }),
    );
    expect(res2.status).toBe(413);
    expect(await res2.json()).toEqual({ ok: false, error: 'payload_too_large' });
    expect(fetchCalled).toBe(false);
  });

  it('POST rejects invalid JSON, empty eventName, overlong eventName, and invalid eventId with 400', async () => {
    const { POST } = createZumpoTrackingHandler({
      apiKey: TEST_API_KEY,
      fetch: mockFetch(() => new Response('{}', { status: 200 })),
    });

    const badJson = await POST(
      new Request('https://shop.example.com/zt', {
        method: 'POST',
        body: '{not-valid-json',
      }),
    );
    expect(badJson.status).toBe(400);
    expect(await badJson.json()).toEqual({ ok: false, error: 'invalid_json' });

    const arrayJson = await POST(
      new Request('https://shop.example.com/zt', {
        method: 'POST',
        body: '[]',
      }),
    );
    expect(arrayJson.status).toBe(400);

    const emptyName = await POST(
      new Request('https://shop.example.com/zt', {
        method: 'POST',
        body: JSON.stringify({ eventName: '   ' }),
      }),
    );
    expect(emptyName.status).toBe(400);
    expect(await emptyName.json()).toEqual({ ok: false, error: 'invalid_event_name' });

    const longName = await POST(
      new Request('https://shop.example.com/zt', {
        method: 'POST',
        body: JSON.stringify({ eventName: 'A'.repeat(129) }),
      }),
    );
    expect(longName.status).toBe(400);
    expect(await longName.json()).toEqual({ ok: false, error: 'invalid_event_name' });

    const badEventId = await POST(
      new Request('https://shop.example.com/zt', {
        method: 'POST',
        body: JSON.stringify({ eventName: 'Lead', eventId: 12345 }),
      }),
    );
    expect(badEventId.status).toBe(400);
    expect(await badEventId.json()).toEqual({ ok: false, error: 'invalid_event_id' });
  });

  it('POST enforces allowedOrigins when configured', async () => {
    const { POST } = createZumpoTrackingHandler({
      apiKey: TEST_API_KEY,
      allowedOrigins: ['https://shop.example.com', 'https://staging.example.com/'],
      fetch: mockFetch(() => new Response('{}', { status: 200 })),
    });

    const blocked = await POST(
      new Request('https://shop.example.com/zt', {
        method: 'POST',
        headers: { origin: 'https://evil.example.net' },
        body: JSON.stringify({ eventName: 'PageView' }),
      }),
    );
    expect(blocked.status).toBe(403);
    expect(await blocked.json()).toEqual({ ok: false, error: 'origin_not_allowed' });

    const missingOrigin = await POST(
      new Request('https://shop.example.com/zt', {
        method: 'POST',
        body: JSON.stringify({ eventName: 'PageView' }),
      }),
    );
    expect(missingOrigin.status).toBe(403);

    const allowed = await POST(
      new Request('https://shop.example.com/zt', {
        method: 'POST',
        headers: { origin: 'https://SHOP.EXAMPLE.COM' },
        body: JSON.stringify({ eventName: 'PageView' }),
      }),
    );
    expect(allowed.status).toBe(200);
  });

  it('POST masks upstream HTTP and network errors and NEVER leaks the API key', async () => {
    const { POST: postUpstreamFail } = createZumpoTrackingHandler({
      apiKey: TEST_API_KEY,
      fetch: mockFetch(
        () =>
          new Response(
            JSON.stringify({
              error: `Invalid key ${TEST_API_KEY}`,
              stack: `Bearer ${TEST_API_KEY}`,
            }),
            { status: 401, headers: { 'content-type': 'application/json' } },
          ),
      ),
    });

    const res1 = await postUpstreamFail(
      new Request('https://shop.example.com/zt', {
        method: 'POST',
        body: JSON.stringify({ eventName: 'Lead', eventId: 'evt_fail_1' }),
      }),
    );
    expect(res1.status).toBe(502);
    const body1Text = await res1.text();
    expect(body1Text).not.toContain(TEST_API_KEY);
    expect(JSON.parse(body1Text)).toEqual({
      ok: false,
      error: 'upstream_error',
      eventId: 'evt_fail_1',
    });

    const { POST: postNetworkThrow } = createZumpoTrackingHandler({
      apiKey: TEST_API_KEY,
      fetch: mockFetch(() => {
        throw new Error(`Connection refused with auth=${TEST_API_KEY}`);
      }),
    });

    const res2 = await postNetworkThrow(
      new Request('https://shop.example.com/zt', {
        method: 'POST',
        body: JSON.stringify({ eventName: 'Lead', eventId: 'evt_fail_2' }),
      }),
    );
    expect(res2.status).toBe(502);
    const body2Text = await res2.text();
    expect(body2Text).not.toContain(TEST_API_KEY);
    expect(JSON.parse(body2Text)).toEqual({
      ok: false,
      error: 'upstream_error',
      eventId: 'evt_fail_2',
    });
  });

  it('POST returns 500 when no API key is configured', async () => {
    const previous = process.env.ZUMPO_API_KEY;
    delete process.env.ZUMPO_API_KEY;
    try {
      const { POST } = createZumpoTrackingHandler();
      const res = await POST(
        new Request('https://shop.example.com/zt', {
          method: 'POST',
          body: JSON.stringify({ eventName: 'PageView' }),
        }),
      );
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({
        ok: false,
        error: 'tracking_not_configured',
      });
    } finally {
      if (previous !== undefined) process.env.ZUMPO_API_KEY = previous;
    }
  });
});
