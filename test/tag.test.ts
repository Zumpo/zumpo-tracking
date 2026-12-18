import { randomFillSync } from 'node:crypto';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

import {
  getZumpoTrackingScriptProps,
  renderZumpoTrackingScript,
} from '../src/tag.js';

interface SimulatedBrowser {
  window: {
    zumpoTrack?: (eventName: string, payload?: Record<string, unknown>) => string;
    __zumpoTrackingInit?: number;
    location: { href: string };
    navigator: { sendBeacon?: (url: string, data: Blob) => boolean };
    fetch: (url: string, init?: RequestInit) => Promise<Response>;
    crypto: { getRandomValues: (arr: Uint8Array) => Uint8Array };
  };
  beaconCalls: Array<{ url: string; payload: Record<string, unknown> }>;
  fetchCalls: Array<{ url: string; payload: Record<string, unknown>; keepalive?: boolean }>;
}

async function runTagInSandbox(
  script: string,
  opts: {
    cookie?: string;
    beaconResult?: boolean | 'missing';
  } = {},
): Promise<SimulatedBrowser> {
  const beaconCalls: SimulatedBrowser['beaconCalls'] = [];
  const fetchCalls: SimulatedBrowser['fetchCalls'] = [];
  const pendingReads: Array<Promise<void>> = [];

  const navigatorObj: SimulatedBrowser['window']['navigator'] = {};
  if (opts.beaconResult !== 'missing') {
    const beaconReturn: boolean = opts.beaconResult ?? true;
    navigatorObj.sendBeacon = (url: string, data: Blob) => {
      const p = data.text().then((text) => {
        beaconCalls.push({ url, payload: JSON.parse(text) as Record<string, unknown> });
      });
      pendingReads.push(p);
      return beaconReturn;
    };
  }

  const windowObj: SimulatedBrowser['window'] = {
    location: { href: 'https://shop.example.com/product/42' },
    navigator: navigatorObj,
    fetch: (url: string, init?: RequestInit) => {
      fetchCalls.push({
        url,
        payload: JSON.parse(String(init?.body)) as Record<string, unknown>,
        keepalive: init?.keepalive,
      });
      return Promise.resolve(new Response('{}', { status: 200 }));
    },
    crypto: {
      getRandomValues: (arr: Uint8Array) => randomFillSync(arr),
    },
  };

  const sandbox = {
    window: windowObj,
    document: { cookie: opts.cookie ?? '' },
    Blob,
    Uint8Array,
    Array,
    Object,
    JSON,
    Date,
    Math,
    decodeURIComponent,
  };

  vm.runInNewContext(script, sandbox);
  await Promise.all(pendingReads);

  return { window: windowObj, beaconCalls, fetchCalls };
}

describe('browser tag and script builder', () => {
  it('renders inline script that auto-fires PageView and returns deterministic eventId', async () => {
    const script = renderZumpoTrackingScript();
    const sim = await runTagInSandbox(script, {
      cookie: '_zmp_id=vis-browser-1; _fbp=fb.1.1.777; _fbc=fb.1.1.888; _ttp=ttp_999',
    });

    expect(typeof sim.window.zumpoTrack).toBe('function');
    // Auto PageView fired on init
    expect(sim.beaconCalls).toHaveLength(1);
    expect(sim.beaconCalls[0]?.url).toBe('/zt');
    expect(sim.beaconCalls[0]?.payload.eventName).toBe('PageView');
    expect(sim.beaconCalls[0]?.payload.eventId).toMatch(/^evt_[0-9a-f]{24}$/);
    expect(sim.beaconCalls[0]?.payload.user).toEqual({
      visitorId: 'vis-browser-1',
      fbp: 'fb.1.1.777',
      fbc: 'fb.1.1.888',
      ttp: 'ttp_999',
    });

    // Manual track returns the exact eventId sent in payload
    const purchaseEventId = sim.window.zumpoTrack!('Purchase', {
      value: 199,
      currency: 'USD',
      customData: { sku: 'PRO-1' },
    });
    expect(purchaseEventId).toMatch(/^evt_[0-9a-f]{24}$/);

    // Allow Blob.text() promise to settle
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(sim.beaconCalls).toHaveLength(2);
    expect(sim.beaconCalls[1]?.payload).toMatchObject({
      eventName: 'Purchase',
      eventId: purchaseEventId,
      value: 199,
      currency: 'USD',
      eventSourceUrl: 'https://shop.example.com/product/42',
      customData: { sku: 'PRO-1' },
    });
  });

  it('honors autoPageView: false and falls back to fetch keepalive when sendBeacon fails', async () => {
    const script = renderZumpoTrackingScript({
      proxyPath: '/api/track',
      autoPageView: false,
    });
    const sim = await runTagInSandbox(script, { beaconResult: false });

    expect(sim.beaconCalls).toHaveLength(0);
    expect(sim.fetchCalls).toHaveLength(0);

    const eid = sim.window.zumpoTrack!('Lead', { eventId: 'evt_custom_99' });
    expect(eid).toBe('evt_custom_99');

    expect(sim.fetchCalls).toHaveLength(1);
    expect(sim.fetchCalls[0]).toEqual({
      url: '/api/track',
      keepalive: true,
      payload: {
        eventName: 'Lead',
        eventId: 'evt_custom_99',
        eventSourceUrl: 'https://shop.example.com/product/42',
        user: {},
      },
    });
  });

  it('escapes HTML/script-breaking characters in proxyPath and cookieName to prevent XSS', () => {
    const maliciousProxy = '/zt</script><img src=x onerror=alert(1)>&"';
    const maliciousCookie = '_zmp_id"</script><svg onload=alert(2)>';

    const script = renderZumpoTrackingScript({
      proxyPath: maliciousProxy,
      cookieName: maliciousCookie,
    });

    expect(script).not.toContain('</script>');
    expect(script).not.toContain('<img');
    expect(script).not.toContain('<svg');
    expect(script).toContain('\\u003c/script\\u003e');
    expect(script).toContain('\\u0026');
  });

  it('getZumpoTrackingScriptProps returns Next.js-compatible script props with zero React dependency', () => {
    const props = getZumpoTrackingScriptProps({
      proxyPath: '/zt',
      autoPageView: false,
    });
    expect(props.id).toBe('zumpo-tracking');
    expect(typeof props.dangerouslySetInnerHTML.__html).toBe('string');
    expect(props.dangerouslySetInnerHTML.__html).toBe(
      renderZumpoTrackingScript({ proxyPath: '/zt', autoPageView: false }),
    );
  });
});
