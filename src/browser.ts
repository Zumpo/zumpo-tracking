export interface ZumpoTrackProps {
  readonly eventId?: string;
  readonly value?: number;
  readonly currency?: string;
  readonly orderId?: string;
}

export interface ZumpoIdentifyTraits {
  readonly email?: string;
  readonly phone?: string;
  readonly externalId?: string;
}

export type ZumpoConsentValue = 'granted' | 'denied';

export interface ZumpoConsentState {
  readonly ad_storage?: ZumpoConsentValue;
  readonly ad_user_data?: ZumpoConsentValue;
  readonly ad_personalization?: ZumpoConsentValue;
}

interface ZumpoTagGlobal {
  (command: 'track', name: string, props?: ZumpoTrackProps): string;
  (command: 'identify', traits: ZumpoIdentifyTraits): void;
  (command: 'consent', state: ZumpoConsentState): void;
  q?: unknown[][];
}

function getTagFunction(): ZumpoTagGlobal | null {
  if (typeof globalThis === 'undefined' || !('window' in globalThis)) return null;
  const win = globalThis as unknown as { zumpo?: ZumpoTagGlobal };
  if (typeof win.zumpo === 'function') return win.zumpo;
  const queued = ((...args: unknown[]) => {
    queued.q = queued.q ?? [];
    queued.q.push(args);
    return undefined;
  }) as unknown as ZumpoTagGlobal;
  queued.q = [];
  win.zumpo = queued;
  return queued;
}

/** Generate a collision-free event ID shared between browser tag and server CAPI calls. */
export function generateEventId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `evt_${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * Send a browser conversion event via the Zumpo site tag (`window.zumpo`).
 * Always returns the resolved `eventId` so you can pass the exact same ID to
 * your server-side `tracker.track({ eventId })` call for deduplication.
 */
export function zumpoTrack(name: string, props: ZumpoTrackProps = {}): string {
  const eventId = props.eventId ?? props.orderId ?? generateEventId();
  const fn = getTagFunction();
  if (fn !== null) {
    fn('track', name, { ...props, eventId });
  }
  return eventId;
}

export function zumpoIdentify(traits: ZumpoIdentifyTraits): void {
  const fn = getTagFunction();
  if (fn !== null) fn('identify', traits);
}

export function zumpoConsent(state: ZumpoConsentState): void {
  const fn = getTagFunction();
  if (fn !== null) fn('consent', state);
}

export function buildTagScriptSrc(options: {
  readonly siteKey: string;
  readonly proxyPath?: string;
  readonly baseUrl?: string;
}): string {
  if (options.proxyPath) {
    const clean = `/${options.proxyPath.replace(/^\/+|\/+$/g, '')}`;
    return `${clean}/z.js`;
  }
  const base = (options.baseUrl ?? 'https://api.zumpo.io/v1').replace(/\/+$/, '');
  return `${base}/z.js?s=${encodeURIComponent(options.siteKey)}`;
}
