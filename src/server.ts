import { ZumpoClient, type FetchLike, type Schemas } from '@zumpo/sdk';
import {
  extractTrackingContext,
  generateEventId,
  type CookiesLike,
  type TrackingHeadersLike,
} from './cookies.js';
import { ZumpoTrackingError, scrubTrackingSecret } from './errors.js';
import {
  DEFAULT_API_BASE_URL,
  DEFAULT_TIMEOUT_MS,
  createRequestBudget,
  readBoundedResponseJson,
  resolveEventsEndpointUrl,
} from './http.js';
import {
  extractRequestUser,
  type CookieStoreLike,
  type ExtractedRequestUser,
  type ExtractRequestUserInput,
  type HeadersLike,
  type ServerEventUser,
} from './request-user.js';

export {
  extractRequestUser,
  type CookieEntryLike,
  type CookieStoreLike,
  type ExtractedRequestUser,
  type ExtractRequestUserInput,
  type HeadersLike,
  type ServerEventUser,
} from './request-user.js';

export const MAX_EVENT_NAME_LENGTH = 128;
const MAX_UNIX_SECONDS = 1e11;

export type ServerTrackActionSource =
  | 'web'
  | 'app'
  | 'offline'
  | 'crm'
  | 'phone_call'
  | 'system_generated'
  | 'business_messaging';

export interface ServerTrackUser {
  email?: string;
  phone?: string;
  externalId?: string;
  firstName?: string;
  lastName?: string;
  city?: string;
  state?: string;
  country?: string;
  zip?: string;
  companyName?: string;
  title?: string;
  ip?: string;
  userAgent?: string;
  fbp?: string;
  fbc?: string;
  ttp?: string;
  gclid?: string;
  fbclid?: string;
  ttclid?: string;
  visitorId?: string;
}

export interface ServerTrackInput {
  eventName: string;
  eventId?: string;
  eventTime?: Date | number;
  value?: number;
  currency?: string;
  user?: ServerTrackUser;
  customData?: Record<string, unknown>;
  eventSourceUrl?: string;
  actionSource?: ServerTrackActionSource;
  requestHeaders?: TrackingHeadersLike;
  requestCookies?: CookiesLike;
  profileId?: string;
  siteId?: string;
  signal?: AbortSignal;
}

export interface ZumpoTrackingClientOptions {
  apiKey?: string;
  apiBaseUrl?: string;
  profileId?: string;
  siteId?: string;
  cookieName?: string;
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
}

export interface ServerTrackResult {
  ok: boolean;
  eventId: string;
  statusCode: number;
  body: unknown;
}

export interface ZumpoTrackingClient {
  track(input: ServerTrackInput): Promise<ServerTrackResult>;
}

function resolveStandaloneApiKey(explicitKey: string | undefined): string {
  const envKey =
    explicitKey === undefined &&
    typeof process !== 'undefined' &&
    process.env
      ? process.env.ZUMPO_API_KEY
      : undefined;
  const resolved = (explicitKey ?? envKey)?.trim();
  if (!resolved) {
    throw new ZumpoTrackingError(
      'missing_api_key',
      'Zumpo API key is required. Pass apiKey in options or set ZUMPO_API_KEY.',
    );
  }
  return resolved;
}

function resolveEventTimeSeconds(eventTime: Date | number | undefined): number {
  if (eventTime === undefined) return Math.floor(Date.now() / 1000);
  if (eventTime instanceof Date) {
    const ms = eventTime.getTime();
    if (Number.isNaN(ms)) {
      throw new ZumpoTrackingError('invalid_input', 'eventTime must be a valid Date.');
    }
    return Math.floor(ms / 1000);
  }
  if (typeof eventTime !== 'number' || !Number.isFinite(eventTime)) {
    throw new ZumpoTrackingError(
      'invalid_input',
      'eventTime must be a finite Unix timestamp in seconds or a Date.',
    );
  }
  if (eventTime > MAX_UNIX_SECONDS) {
    throw new ZumpoTrackingError(
      'invalid_input',
      'eventTime exceeds 1e11 and looks like milliseconds. Pass Unix seconds or a Date.',
    );
  }
  return Math.floor(eventTime);
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Sends a server-side conversion/tracking event to Zumpo (`POST /v1/events`).
 *
 * Automatically extracts first-party cookies (`_zmp_id`, `_fbp`, `_fbc`, `_ttp`),
 * click IDs (`gclid`, `fbclid`, `ttclid`), UTM attribution, client IP, and
 * User-Agent from `requestHeaders`/`requestCookies` and merges them into `user`
 * without overwriting fields explicitly supplied by the caller.
 */
export async function track(
  input: ServerTrackInput,
  options: ZumpoTrackingClientOptions = {},
): Promise<ServerTrackResult> {
  if (!input || typeof input !== 'object') {
    throw new ZumpoTrackingError('invalid_input', 'track input must be an object.');
  }

  const rawEventName = typeof input.eventName === 'string' ? input.eventName.trim() : '';
  if (rawEventName.length === 0 || rawEventName.length > MAX_EVENT_NAME_LENGTH) {
    throw new ZumpoTrackingError(
      'invalid_input',
      `eventName must be a non-empty string up to ${MAX_EVENT_NAME_LENGTH} characters.`,
    );
  }

  const apiKey = resolveStandaloneApiKey(options.apiKey);
  const endpointUrl = resolveEventsEndpointUrl(options.apiBaseUrl ?? DEFAULT_API_BASE_URL);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchImpl = options.fetch ?? globalThis.fetch;

  const eventId = nonEmptyString(input.eventId) ?? generateEventId();
  const eventTime = resolveEventTimeSeconds(input.eventTime);

  const context = extractTrackingContext(input.requestHeaders, input.requestCookies, {
    cookieName: options.cookieName,
    pageUrl: input.eventSourceUrl,
  });

  const u = input.user ?? {};
  const userPayload: Record<string, unknown> = {};

  const assignUserField = (key: string, value: string | undefined): void => {
    const cleaned = nonEmptyString(value);
    if (cleaned !== undefined) userPayload[key] = cleaned;
  };

  assignUserField('email', u.email);
  assignUserField('phone', u.phone);
  assignUserField('externalId', u.externalId);
  assignUserField('firstName', u.firstName);
  assignUserField('lastName', u.lastName);
  assignUserField('city', u.city);
  assignUserField('state', u.state);
  assignUserField('country', u.country);
  assignUserField('zip', u.zip);
  assignUserField('ipAddress', u.ip ?? context.clientIp);
  assignUserField('userAgent', u.userAgent ?? context.userAgent);
  assignUserField('visitorId', u.visitorId ?? context.visitorId);

  const clickIds: Record<string, string> = {};
  const assignClickId = (key: string, value: string | undefined): void => {
    const cleaned = nonEmptyString(value);
    if (cleaned !== undefined) clickIds[key] = cleaned;
  };

  assignClickId('fbp', u.fbp ?? context.fbp);
  assignClickId('fbc', u.fbc ?? context.fbc);
  assignClickId('ttp', u.ttp ?? context.ttp);
  assignClickId('gclid', u.gclid ?? context.gclid);
  assignClickId('fbclid', u.fbclid ?? context.fbclid);
  assignClickId('ttclid', u.ttclid ?? context.ttclid);

  if (Object.keys(clickIds).length > 0) {
    userPayload.clickIds = clickIds;
  }

  const eventPayload: Record<string, unknown> = {
    eventName: rawEventName,
    eventId,
    eventTime,
    actionSource: input.actionSource ?? 'web',
    user: userPayload,
  };

  const sourceUrl = nonEmptyString(input.eventSourceUrl) ?? context.pageUrl ?? context.referer;
  if (sourceUrl) eventPayload.sourceUrl = sourceUrl;

  if (typeof input.value === 'number' && Number.isFinite(input.value)) {
    eventPayload.value = input.value;
  }
  const currency = nonEmptyString(input.currency);
  if (currency) eventPayload.currency = currency;

  const utmEntries = Object.entries(context.utm).filter(([, v]) => v !== undefined);
  if (context.utm.id || context.utm.campaign) {
    const campaign: Record<string, string> = {};
    if (context.utm.id) campaign.id = context.utm.id;
    if (context.utm.campaign) campaign.name = context.utm.campaign;
    eventPayload.campaign = campaign;
  }

  const platformData: Record<string, unknown> = {
    ...(input.customData ?? {}),
  };
  const companyName = nonEmptyString(u.companyName);
  const title = nonEmptyString(u.title);
  if (companyName) platformData.companyName = companyName;
  if (title) platformData.title = title;
  if (utmEntries.length > 0 && platformData.utm === undefined) {
    platformData.utm = context.utm;
  }
  if (Object.keys(platformData).length > 0) {
    eventPayload.platformData = platformData;
  }

  const requestBody: Record<string, unknown> = {
    events: [eventPayload],
  };

  const profileId = nonEmptyString(input.profileId ?? options.profileId);
  if (profileId) requestBody.profileId = profileId;

  const siteId = nonEmptyString(input.siteId ?? options.siteId);
  if (siteId) requestBody.siteId = siteId;

  const budget = createRequestBudget(timeoutMs, input.signal);
  try {
    let response: Response;
    try {
      response = await fetchImpl(endpointUrl, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiKey}`,
          'content-type': 'application/json',
          accept: 'application/json',
          'idempotency-key': eventId,
        },
        body: JSON.stringify(requestBody),
        signal: budget.signal,
      });
    } catch (cause) {
      if (budget.didTimeout()) {
        throw new ZumpoTrackingError(
          'request_timeout',
          `Zumpo tracking request timed out after ${timeoutMs} ms.`,
          { cause },
        );
      }
      const rawMessage =
        cause instanceof Error ? cause.message : 'Network error sending tracking event.';
      throw new ZumpoTrackingError(
        'network_error',
        scrubTrackingSecret(
          `Failed to send tracking event to Zumpo API: ${rawMessage}`,
          apiKey,
        ),
        { cause },
      );
    }

    const body = await readBoundedResponseJson(response, apiKey);
    return {
      ok: response.ok,
      eventId,
      statusCode: response.status,
      body,
    };
  } finally {
    budget.release();
  }
}

/**
 * Creates a reusable server-side tracking client bound to shared options
 * (such as `apiKey`, `apiBaseUrl`, `profileId`, `siteId`, and `timeoutMs`).
 */
export function createTrackingClient(
  options: ZumpoTrackingClientOptions = {},
): ZumpoTrackingClient {
  return {
    track(input: ServerTrackInput): Promise<ServerTrackResult> {
      return track(input, options);
    },
  };
}

// ---------------------------------------------------------------------------
// SDK-backed ZumpoServerTracker (`zumpo.track()` / `createZumpoServerTracker`)
// ---------------------------------------------------------------------------

export interface ZumpoServerTrackerOptions {
  /** Zumpo API key (`sk_...`). Defaults to `process.env.ZUMPO_API_KEY` (resolved lazily). */
  readonly apiKey?: string;
  /** Target Zumpo profile ID (`24-char ObjectId`). Defaults to `process.env.ZUMPO_PROFILE_ID`. */
  readonly profileId?: string;
  /** Optional API base URL override. Defaults to `process.env.ZUMPO_API_URL` or `https://api.zumpo.io/v1`. */
  readonly baseUrl?: string;
  /** Optional custom fetch implementation. */
  readonly fetch?: FetchLike;
  /**
   * Automatically extract cookies and headers from the current Next.js request
   * via dynamic `import('next/headers')`. Defaults to `true`.
   */
  readonly fromRequest?: boolean;
}

export type ServerEventConsent = Schemas['EventConsentDto'];
export type ServerEventInput = Omit<Schemas['EventInputDto'], 'eventId' | 'eventTime' | 'user'> & {
  /** Shared deduplication key matching browser `zumpoTrack(...)`. Auto-generated if omitted. */
  readonly eventId?: string;
  /** Event timestamp in Unix seconds (or Date). Defaults to current Unix seconds. */
  readonly eventTime?: number | Date;
  /** Customer identifiers. Merged with extracted request context when `fromRequest !== false`. */
  readonly user?: ServerEventUser;
};

export interface ServerTrackOptions {
  /** Per-call profile ID override (falls back to tracker `profileId` or `process.env.ZUMPO_PROFILE_ID`). */
  readonly profileId?: string;
  readonly destinations?: Schemas['SendEventsDto']['destinations'];
  readonly consent?: ServerEventConsent;
  readonly idempotencyKey?: string;
  /**
   * Override automatic Next.js `next/headers` extraction for this call.
   * Set to `false` in background jobs or when supplying all user fields manually.
   */
  readonly fromRequest?: boolean;
  /** Optional explicit request context (`cookies` and/or `headers`) to extract from. */
  readonly request?: ExtractRequestUserInput;
}

const CLICK_ID_PARAM_NAMES = [
  'fbc',
  'fbp',
  'gclid',
  'gbraid',
  'wbraid',
  'li_fat_id',
  'ttclid',
  'ttp',
  'epik',
  'rdt_cid',
  'rdt_uuid',
  'aleid',
  'alart',
  'axwrt',
  'twclid',
  'msclkid',
  'sccid',
  'scid',
  'tblci',
  'ob_click_id',
  'qclid',
  'ndclid',
  'adct',
  'adroll_fpc',
  'irclickid',
  'awc',
  'dclid',
  'tdid',
  'uid2',
  'uid2Token',
] as const;

type ClickIdKey = (typeof CLICK_ID_PARAM_NAMES)[number];

/** Extract supported ad-platform click IDs from a URL or URLSearchParams. */
export function extractClickIds(
  source: string | URL | URLSearchParams,
): Partial<Record<ClickIdKey, string>> {
  const params =
    source instanceof URLSearchParams
      ? source
      : source instanceof URL
        ? source.searchParams
        : new URL(source, 'https://placeholder.invalid').searchParams;
  const out: Partial<Record<ClickIdKey, string>> = {};
  for (const key of CLICK_ID_PARAM_NAMES) {
    const val = params.get(key)?.trim();
    if (val) out[key] = val;
  }
  return out;
}

interface NextHeadersModule {
  readonly cookies?: () => Promise<CookieStoreLike> | CookieStoreLike;
  readonly headers?: () => Promise<HeadersLike> | HeadersLike;
}

async function safeInvoke<T>(fn: (() => Promise<T> | T) | undefined): Promise<T | undefined> {
  if (typeof fn !== 'function') return undefined;
  try {
    return await fn();
  } catch {
    return undefined;
  }
}

async function readNextRequestContext(): Promise<ExtractedRequestUser> {
  try {
    // Keep the module specifier as a string literal so Next.js / Webpack /
    // Turbopack statically resolve `next/headers` in App Router bundles.
    // `next` is an optional peerDependency, so TS may not have its types here.
    // @ts-ignore -- optional peer dependency `next/headers`
    const mod = (await import('next/headers')) as NextHeadersModule;
    const [cookieStore, headerStore] = await Promise.all([
      safeInvoke(mod.cookies),
      safeInvoke(mod.headers),
    ]);
    if (!cookieStore && !headerStore) return { user: {} };
    return extractRequestUser({ cookies: cookieStore, headers: headerStore });
  } catch {
    return { user: {} };
  }
}

function mergeDefined<T extends object>(base: T | undefined, override: T | undefined): T {
  const out: Record<string, unknown> = {};
  if (base) {
    for (const [k, v] of Object.entries(base)) {
      if (v !== undefined) out[k] = v;
    }
  }
  if (override) {
    for (const [k, v] of Object.entries(override)) {
      if (v !== undefined) out[k] = v;
    }
  }
  return out as T;
}

function normalizeEvent(
  input: ServerEventInput,
  extracted: ExtractedRequestUser,
): Schemas['EventInputDto'] {
  const eventId = input.eventId ?? generateEventId();
  const eventTime =
    input.eventTime instanceof Date
      ? Math.floor(input.eventTime.getTime() / 1000)
      : input.eventTime ?? Math.floor(Date.now() / 1000);

  const mergedClickIds = mergeDefined(extracted.user.clickIds, input.user?.clickIds);
  const hasClickIds = Object.keys(mergedClickIds).length > 0;

  const { clickIds: _extClickIds, ...extUserRest } = extracted.user;
  const { clickIds: _inClickIds, ...inUserRest } = input.user ?? {};
  const mergedUser: ServerEventUser = {
    ...mergeDefined(extUserRest, inUserRest),
    ...(hasClickIds ? { clickIds: mergedClickIds } : {}),
  };

  const sourceUrl = input.sourceUrl ?? extracted.sourceUrl;

  return {
    ...input,
    eventId,
    eventTime,
    user: mergedUser,
    ...(sourceUrl !== undefined ? { sourceUrl } : {}),
  };
}

export interface ZumpoServerTracker {
  /** Send a single server-side conversion event to Zumpo (`POST /v1/events`). */
  track(
    event: ServerEventInput,
    options?: ServerTrackOptions,
  ): Promise<{ eventId: string; response: Schemas['SendEventsResponseDto'] }>;
  /** Send a batch of up to 100 server-side conversion events (`POST /v1/events`). */
  trackBatch(
    events: readonly ServerEventInput[],
    options?: ServerTrackOptions,
  ): Promise<{ eventIds: string[]; response: Schemas['SendEventsResponseDto'] }>;
}

/**
 * Create a server-side conversion tracker backed by `@zumpo/sdk` (`POST /v1/events`).
 * Pass the same `eventId` returned by browser `zumpoTrack(...)` to guarantee
 * exact browser + server deduplication across Meta CAPI, Google Ads, TikTok, etc.
 *
 * Credentials and `profileId` are validated lazily on `track()` / `trackBatch()`,
 * so module-level tracker instances never throw during build or cold import.
 */
export function createZumpoServerTracker(
  options: ZumpoServerTrackerOptions = {},
): ZumpoServerTracker {
  let cachedClient: ZumpoClient | undefined;
  let cachedApiKey: string | undefined;
  let cachedBaseUrl: string | undefined;

  function readEnv(): Record<string, string | undefined> {
    return typeof process !== 'undefined' && process.env ? process.env : {};
  }

  function resolveClient(env: Record<string, string | undefined>): ZumpoClient {
    const apiKey = (options.apiKey ?? env.ZUMPO_API_KEY ?? '').trim();
    if (apiKey === '') {
      throw new TypeError(
        'A Zumpo API key is required: pass apiKey to createZumpoServerTracker or set ZUMPO_API_KEY.',
      );
    }
    const baseUrl = (options.baseUrl ?? env.ZUMPO_API_URL ?? '').trim() || undefined;
    if (cachedClient && cachedApiKey === apiKey && cachedBaseUrl === baseUrl) {
      return cachedClient;
    }
    cachedClient = new ZumpoClient({
      apiKey,
      ...(baseUrl !== undefined ? { baseUrl } : {}),
      ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
    });
    cachedApiKey = apiKey;
    cachedBaseUrl = baseUrl;
    return cachedClient;
  }

  function resolveProfileId(
    env: Record<string, string | undefined>,
    override: string | undefined,
  ): string {
    const profileId = (override ?? options.profileId ?? env.ZUMPO_PROFILE_ID ?? '').trim();
    if (profileId === '') {
      throw new TypeError(
        'A profileId is required: pass profileId to createZumpoServerTracker/track or set ZUMPO_PROFILE_ID.',
      );
    }
    return profileId;
  }

  const trackBatch: ZumpoServerTracker['trackBatch'] = async (events, opts = {}) => {
    const env = readEnv();
    const profileId = resolveProfileId(env, opts.profileId);
    const client = resolveClient(env);

    const useRequest = opts.fromRequest ?? options.fromRequest ?? true;
    const extracted: ExtractedRequestUser = opts.request
      ? extractRequestUser(opts.request)
      : useRequest
        ? await readNextRequestContext()
        : { user: {} };

    const normalized = events.map((ev) => normalizeEvent(ev, extracted));
    const response = await client.events.sendEvents<Schemas['SendEventsResponseDto']>({
      body: {
        profileId,
        events: normalized,
        ...(opts.destinations !== undefined ? { destinations: opts.destinations } : {}),
        ...(opts.consent !== undefined ? { consent: opts.consent } : {}),
      },
      ...(opts.idempotencyKey !== undefined ? { idempotencyKey: opts.idempotencyKey } : {}),
    });
    return {
      eventIds: normalized.map((ev) => ev.eventId),
      response,
    };
  };

  return {
    async track(event, opts = {}) {
      const result = await trackBatch([event], opts);
      return { eventId: result.eventIds[0]!, response: result.response };
    },
    trackBatch,
  };
}

/**
 * Ready-to-use server-side conversion tracker reading `ZUMPO_API_KEY` and
 * `ZUMPO_PROFILE_ID` lazily from the environment. Safe to import at module
 * top-level in Next.js Route Handlers, Server Actions, and workers.
 */
export const zumpo: ZumpoServerTracker = createZumpoServerTracker();
