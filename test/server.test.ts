import { describe, expect, it } from 'vitest';

import { ZumpoTrackingError } from '../src/errors.js';
import { RESPONSE_READ_MAX_BYTES } from '../src/http.js';
import { trackFromNextRequest } from '../src/next.js';
import { createTrackingClient, track } from '../src/server.js';

const TEST_API_KEY = 'sk_test_server_secret_do_not_expose_42';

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

describe('server-side track() and Next.js helper', () => {
  it('sends deduplicated eventId, merges headers/cookies without overwriting explicit user fields', async () => {
    let capturedUrl = '';
    let capturedHeaders: Headers | undefined;
    let capturedBody: Record<string, unknown> | undefined;

    const result = await track(
      {
        eventName: 'Purchase',
        eventId: 'evt_shared_browser_server_123',
        eventTime: 1_700_000_000,
        value: 250,
        currency: 'USD',
        user: {
          email: 'ada@example.com',
          phone: '+14155550101',
          firstName: 'Ada',
          lastName: 'Lovelace',
          companyName: 'Analytical Engine Co',
          title: 'CTO',
          // Explicit ip should NOT be overwritten by x-forwarded-for
          ip: '198.51.100.99',
        },
        customData: { plan: 'enterprise' },
        eventSourceUrl: 'https://app.example.com/checkout?gclid=gcl_99&utm_source=linkedin&utm_campaign=q4_launch',
        actionSource: 'web',
        requestHeaders: new Headers({
          'x-forwarded-for': '203.0.113.10',
          'user-agent': 'Mozilla/5.0 Safari/605',
        }),
        requestCookies: {
          _zmp_id: 'vis-server-88',
          _fbp: 'fb.1.1.500',
          _fbc: 'fb.1.1.600',
          _ttp: 'ttp_700',
        },
        profileId: 'prof_abc',
        siteId: 'site_xyz',
      },
      {
        apiKey: TEST_API_KEY,
        apiBaseUrl: 'https://api.zumpo.io/v1/',
        fetch: mockFetch((url, init) => {
          capturedUrl = url;
          capturedHeaders = new Headers(init?.headers);
          capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
          return new Response(JSON.stringify({ eventsReceived: 1, stored: true }), {
            status: 202,
            headers: { 'content-type': 'application/json' },
          });
        }),
      },
    );

    expect(result).toEqual({
      ok: true,
      eventId: 'evt_shared_browser_server_123',
      statusCode: 202,
      body: { eventsReceived: 1, stored: true },
    });

    expect(capturedUrl).toBe('https://api.zumpo.io/v1/events');
    expect(capturedHeaders?.get('authorization')).toBe(`Bearer ${TEST_API_KEY}`);
    expect(capturedHeaders?.get('idempotency-key')).toBe('evt_shared_browser_server_123');

    expect(capturedBody?.profileId).toBe('prof_abc');
    expect(capturedBody?.siteId).toBe('site_xyz');

    const events = capturedBody?.events as Array<Record<string, unknown>>;
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      eventName: 'Purchase',
      eventId: 'evt_shared_browser_server_123',
      eventTime: 1_700_000_000,
      actionSource: 'web',
      sourceUrl: 'https://app.example.com/checkout?gclid=gcl_99&utm_source=linkedin&utm_campaign=q4_launch',
      value: 250,
      currency: 'USD',
      user: {
        email: 'ada@example.com',
        phone: '+14155550101',
        firstName: 'Ada',
        lastName: 'Lovelace',
        ipAddress: '198.51.100.99',
        userAgent: 'Mozilla/5.0 Safari/605',
        visitorId: 'vis-server-88',
        clickIds: {
          fbp: 'fb.1.1.500',
          fbc: 'fb.1.1.600',
          ttp: 'ttp_700',
          gclid: 'gcl_99',
        },
      },
      campaign: {
        name: 'q4_launch',
      },
      platformData: {
        plan: 'enterprise',
        companyName: 'Analytical Engine Co',
        title: 'CTO',
        utm: {
          source: 'linkedin',
          campaign: 'q4_launch',
        },
      },
    });
  });

  it('createTrackingClient binds default apiKey, profileId, and fetch', async () => {
    let seenProfileId: unknown;
    const client = createTrackingClient({
      apiKey: TEST_API_KEY,
      profileId: 'prof_bound',
      fetch: mockFetch((_url, init) => {
        seenProfileId = (JSON.parse(String(init?.body)) as Record<string, unknown>).profileId;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }),
    });

    const res = await client.track({ eventName: 'Lead' });
    expect(res.ok).toBe(true);
    expect(res.eventId).toMatch(/^evt_[0-9a-f]{24}$/);
    expect(seenProfileId).toBe('prof_bound');
  });

  it('trackFromNextRequest extracts headers, NextRequest cookies store, and nextUrl', async () => {
    let capturedBody: Record<string, unknown> | undefined;

    const fakeNextRequest = {
      headers: new Headers({
        'x-real-ip': '203.0.113.77',
        'user-agent': 'NextBrowser/1',
      }),
      cookies: {
        get: (name: string) =>
          name === '_zmp_id' ? { value: 'vis-next-req-1' } : undefined,
      },
      nextUrl: {
        href: 'https://example.com/signup?fbclid=fb_click_1',
      },
    };

    const res = await trackFromNextRequest(
      fakeNextRequest,
      {
        eventName: 'CompleteRegistration',
        eventId: 'evt_next_01',
      },
      {
        apiKey: TEST_API_KEY,
        fetch: mockFetch((_url, init) => {
          capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }),
      },
    );

    expect(res.ok).toBe(true);
    const event = (capturedBody?.events as Array<Record<string, unknown>>)[0]!;
    expect(event.sourceUrl).toBe('https://example.com/signup?fbclid=fb_click_1');
    expect(event.user).toEqual({
      ipAddress: '203.0.113.77',
      userAgent: 'NextBrowser/1',
      visitorId: 'vis-next-req-1',
      clickIds: { fbclid: 'fb_click_1' },
    });
  });

  it('throws clear ZumpoTrackingError when apiKey is missing', async () => {
    const previous = process.env.ZUMPO_API_KEY;
    delete process.env.ZUMPO_API_KEY;
    try {
      await expect(track({ eventName: 'PageView' })).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof ZumpoTrackingError && err.code === 'missing_api_key',
      );
    } finally {
      if (previous !== undefined) process.env.ZUMPO_API_KEY = previous;
    }
  });

  it('aborts and throws request_timeout when upstream exceeds timeoutMs', async () => {
    const slowFetch = mockFetch((_url, init) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(init.signal?.reason ?? new Error('aborted'));
        });
      });
    });

    await expect(
      track(
        { eventName: 'Lead' },
        {
          apiKey: TEST_API_KEY,
          timeoutMs: 25,
          fetch: slowFetch,
        },
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ZumpoTrackingError && err.code === 'request_timeout',
    );
  });

  it('scrubs apiKey from network error messages', async () => {
    const leakyFetch = mockFetch(() => {
      throw new Error(`DNS failure for Bearer ${TEST_API_KEY}`);
    });

    await expect(
      track({ eventName: 'Lead' }, { apiKey: TEST_API_KEY, fetch: leakyFetch }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ZumpoTrackingError &&
        err.code === 'network_error' &&
        !err.message.includes(TEST_API_KEY) &&
        err.message.includes('[REDACTED]'),
    );
  });

  it('fails closed with response_too_large when upstream body exceeds 1 MiB', async () => {
    const hugeFetch = mockFetch(() => {
      const chunk = new Uint8Array(RESPONSE_READ_MAX_BYTES + 1024).fill(65);
      return new Response(chunk, { status: 200 });
    });

    await expect(
      track({ eventName: 'Lead' }, { apiKey: TEST_API_KEY, fetch: hugeFetch }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ZumpoTrackingError && err.code === 'response_too_large',
    );
  });
});
