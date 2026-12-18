import { describe, expect, it } from 'vitest';

import {
  DEFAULT_VISITOR_COOKIE_NAME,
  VISITOR_COOKIE_MAX_AGE_SECONDS,
  extractClientIp,
  extractTrackingContext,
  generateEventId,
  generateVisitorId,
  parseCookieHeader,
  serializeVisitorCookie,
} from '../src/cookies.js';

describe('cookies and attribution context', () => {
  describe('generateEventId', () => {
    it('produces evt_<24-hex> cryptographically unique identifiers', () => {
      const seen = new Set<string>();
      for (let i = 0; i < 500; i += 1) {
        const id = generateEventId();
        expect(id).toMatch(/^evt_[0-9a-f]{24}$/);
        seen.add(id);
      }
      expect(seen.size).toBe(500);
    });
  });

  describe('generateVisitorId', () => {
    it('produces unique UUID strings', () => {
      const a = generateVisitorId();
      const b = generateVisitorId();
      expect(a).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      );
      expect(a).not.toBe(b);
    });
  });

  describe('parseCookieHeader', () => {
    it('parses multiple cookies, quoted values, and percent-encoding safely', () => {
      const parsed = parseCookieHeader(
        '_zmp_id="vis-123"; _fbp=fb.1.1700000000.123456; encoded=hello%20world; broken=%E0%A4%A; empty=; =noname',
      );
      expect(parsed).toEqual({
        _zmp_id: 'vis-123',
        _fbp: 'fb.1.1700000000.123456',
        encoded: 'hello world',
        broken: '%E0%A4%A',
        empty: '',
      });
    });

    it('returns empty map for null/undefined/empty header', () => {
      expect(parseCookieHeader(undefined)).toEqual({});
      expect(parseCookieHeader(null)).toEqual({});
      expect(parseCookieHeader('')).toEqual({});
    });
  });

  describe('serializeVisitorCookie', () => {
    it('formats _zmp_id with 365-day Max-Age, Path=/, SameSite=Lax, and Secure by default', () => {
      const header = serializeVisitorCookie('vis-abc-123');
      expect(header).toBe(
        `${DEFAULT_VISITOR_COOKIE_NAME}=vis-abc-123; Max-Age=${VISITOR_COOKIE_MAX_AGE_SECONDS}; Path=/; SameSite=Lax; Secure`,
      );
      expect(VISITOR_COOKIE_MAX_AGE_SECONDS).toBe(31_536_000);
    });

    it('supports custom name, domain, non-HTTPS secure=false, and httpOnly', () => {
      const header = serializeVisitorCookie('vis-abc-123', {
        name: '_custom_id',
        domain: '.example.com',
        secure: false,
        httpOnly: true,
        sameSite: 'Strict',
      });
      expect(header).toBe(
        '_custom_id=vis-abc-123; Max-Age=31536000; Path=/; SameSite=Strict; Domain=.example.com; HttpOnly',
      );
    });

    it('rejects header injection characters in name, value, path, or domain', () => {
      expect(() => serializeVisitorCookie('bad;value')).toThrow(TypeError);
      expect(() => serializeVisitorCookie('bad\r\nvalue')).toThrow(TypeError);
      expect(() =>
        serializeVisitorCookie('ok-123', { name: 'bad;name' }),
      ).toThrow(TypeError);
      expect(() =>
        serializeVisitorCookie('ok-123', { domain: 'example.com; Secure' }),
      ).toThrow(TypeError);
      expect(() =>
        serializeVisitorCookie('ok-123', { path: '/ok; evil=1' }),
      ).toThrow(TypeError);
    });
  });

  describe('extractClientIp', () => {
    it('picks the first valid IP from x-forwarded-for and skips spoofed garbage', () => {
      const headers = new Headers({
        'x-forwarded-for': 'not-an-ip, 203.0.113.42:54321, 10.0.0.1',
      });
      expect(extractClientIp(headers)).toBe('203.0.113.42');
    });

    it('supports bracketed IPv6 with port and falls back to x-real-ip', () => {
      expect(
        extractClientIp({ 'x-forwarded-for': '[2001:db8::1]:443, 198.51.100.1' }),
      ).toBe('2001:db8::1');

      expect(extractClientIp({ 'x-real-ip': '198.51.100.7' })).toBe('198.51.100.7');
      expect(extractClientIp({ 'cf-connecting-ip': '2001:db8::99' })).toBe('2001:db8::99');
    });

    it('returns undefined when no valid IP header is present', () => {
      expect(extractClientIp({ 'x-forwarded-for': 'unknown, bad-host' })).toBeUndefined();
      expect(extractClientIp(undefined)).toBeUndefined();
    });
  });

  describe('extractTrackingContext', () => {
    it('extracts visitor ID, click IDs, UTMs, IP, User-Agent, and URLs', () => {
      const headers = new Headers({
        'user-agent': 'Mozilla/5.0 TestAgent',
        'x-forwarded-for': '198.51.100.25, 10.0.0.2',
        referer:
          'https://shop.example.com/landing?gclid=gcl_123&fbclid=fb_456&ttclid=tt_789&utm_source=google&utm_medium=cpc&utm_campaign=spring_sale&utm_term=shoes&utm_content=hero',
        cookie:
          '_zmp_id=vis-header-1; _fbp=fb.1.1700000000.999; _fbc=fb.1.1700000000.fb_456; _ttp=ttp_abc',
      });

      const ctx = extractTrackingContext(headers);
      expect(ctx).toEqual({
        visitorId: 'vis-header-1',
        fbp: 'fb.1.1700000000.999',
        fbc: 'fb.1.1700000000.fb_456',
        ttp: 'ttp_abc',
        gclid: 'gcl_123',
        fbclid: 'fb_456',
        ttclid: 'tt_789',
        utm: {
          source: 'google',
          medium: 'cpc',
          campaign: 'spring_sale',
          term: 'shoes',
          content: 'hero',
        },
        userAgent: 'Mozilla/5.0 TestAgent',
        clientIp: '198.51.100.25',
        referer:
          'https://shop.example.com/landing?gclid=gcl_123&fbclid=fb_456&ttclid=tt_789&utm_source=google&utm_medium=cpc&utm_campaign=spring_sale&utm_term=shoes&utm_content=hero',
        pageUrl:
          'https://shop.example.com/landing?gclid=gcl_123&fbclid=fb_456&ttclid=tt_789&utm_source=google&utm_medium=cpc&utm_campaign=spring_sale&utm_term=shoes&utm_content=hero',
      });
    });

    it('supports Next.js-like ReadonlyRequestCookies and _gcl_aw cookie fallback', () => {
      const store = new Map<string, { name: string; value: string }>([
        ['_zmp_id', { name: '_zmp_id', value: 'vis-next-42' }],
        ['_fbp', { name: '_fbp', value: 'fb.1.1.2' }],
        ['_gcl_aw', { name: '_gcl_aw', value: 'GCL.1700000000.gclid_from_cookie' }],
      ]);
      const nextCookies = {
        get: (name: string) => store.get(name),
        getAll: () => [...store.values()],
      };

      const ctx = extractTrackingContext(
        { 'user-agent': 'NextServer/15' },
        nextCookies,
        { pageUrl: 'https://app.example.com/pricing?utm_source=newsletter' },
      );

      expect(ctx.visitorId).toBe('vis-next-42');
      expect(ctx.fbp).toBe('fb.1.1.2');
      expect(ctx.gclid).toBe('gclid_from_cookie');
      expect(ctx.utm).toEqual({ source: 'newsletter' });
      expect(ctx.pageUrl).toBe('https://app.example.com/pricing?utm_source=newsletter');
    });
  });
});
