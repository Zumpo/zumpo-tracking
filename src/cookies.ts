import { randomBytes, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';

export const DEFAULT_VISITOR_COOKIE_NAME = '_zmp_id';
export const VISITOR_COOKIE_MAX_AGE_SECONDS = 365 * 24 * 60 * 60;
export const FBP_COOKIE_NAME = '_fbp';
export const FBC_COOKIE_NAME = '_fbc';
export const TTP_COOKIE_NAME = '_ttp';
export const GCL_AW_COOKIE_NAME = '_gcl_aw';

export const CLICK_ID_PARAMS = ['gclid', 'fbclid', 'ttclid'] as const;
export const UTM_PARAMS = [
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'utm_id',
] as const;

export type TrackingHeadersLike =
  | Headers
  | Record<string, string | readonly string[] | undefined>
  | Iterable<readonly [string, string]>
  | { get(name: string): string | null | undefined };

export interface TrackingCookieEntryLike {
  readonly name?: string;
  readonly value?: string;
}

export type CookiesLike =
  | string
  | Record<string, string | undefined>
  | Map<string, string>
  | {
      get(name: string): TrackingCookieEntryLike | string | undefined;
      getAll?(): ReadonlyArray<{ name: string; value: string }>;
    };

export interface UtmContext {
  source?: string;
  medium?: string;
  campaign?: string;
  term?: string;
  content?: string;
  id?: string;
}

export interface TrackingContext {
  visitorId?: string;
  fbp?: string;
  fbc?: string;
  ttp?: string;
  gclid?: string;
  fbclid?: string;
  ttclid?: string;
  utm: UtmContext;
  userAgent?: string;
  clientIp?: string;
  referer?: string;
  pageUrl?: string;
}

export interface ExtractTrackingContextOptions {
  cookieName?: string;
  pageUrl?: string;
}

export interface SerializeCookieOptions {
  name?: string;
  maxAgeSeconds?: number;
  domain?: string;
  path?: string;
  sameSite?: 'Lax' | 'Strict' | 'None';
  secure?: boolean;
  httpOnly?: boolean;
}

const COOKIE_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,128}$/;
const COOKIE_VALUE_RE = /^[!#$%&'()*+\-./0-9:<=>?@A-Z[\]^_`a-z{|}~]{1,256}$/;
const COOKIE_DOMAIN_RE = /^\.?[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*$/;
const COOKIE_PATH_RE = /^\/[^\s;\r\n]*$/;
const MAX_PARAM_LENGTH = 512;

/**
 * Generates a cryptographically random event ID (`evt_<24-hex>`) for
 * deterministic browser + server conversion deduplication.
 */
export function generateEventId(): string {
  return `evt_${randomBytes(12).toString('hex')}`;
}

/**
 * Generates an opaque first-party anonymous visitor ID stored in `_zmp_id`.
 */
export function generateVisitorId(): string {
  return randomUUID();
}

/**
 * Validates that a candidate cookie value is safe to echo or store in a
 * `Set-Cookie` header without risking header injection.
 */
export function isValidCookieValue(value: unknown): value is string {
  return typeof value === 'string' && COOKIE_VALUE_RE.test(value);
}

/**
 * Parses an HTTP `Cookie` header into a plain key-value map.
 * Malformed percent-encoding falls back to the raw value instead of throwing.
 */
export function parseCookieHeader(header: string | null | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!header || typeof header !== 'string') return result;

  const parts = header.split(';');
  for (const part of parts) {
    const eqIndex = part.indexOf('=');
    if (eqIndex <= 0) continue;
    const rawName = part.slice(0, eqIndex).trim();
    if (!rawName) continue;
    let rawValue = part.slice(eqIndex + 1).trim();
    if (rawValue.length >= 2 && rawValue.startsWith('"') && rawValue.endsWith('"')) {
      rawValue = rawValue.slice(1, -1);
    }
    let decoded = rawValue;
    if (rawValue.includes('%')) {
      try {
        decoded = decodeURIComponent(rawValue);
      } catch {
        decoded = rawValue;
      }
    }
    if (result[rawName] === undefined) {
      result[rawName] = decoded;
    }
  }
  return result;
}

/**
 * Builds a `Set-Cookie` header value for the first-party `_zmp_id` cookie.
 * Defaults: 365-day `Max-Age`, `Path=/`, `SameSite=Lax`, `Secure` enabled.
 */
export function serializeVisitorCookie(
  visitorId: string,
  options: SerializeCookieOptions = {},
): string {
  const name = options.name ?? DEFAULT_VISITOR_COOKIE_NAME;
  if (!COOKIE_NAME_RE.test(name)) {
    throw new TypeError(`Invalid cookie name '${name}'.`);
  }
  if (!isValidCookieValue(visitorId)) {
    throw new TypeError('Invalid visitorId for Set-Cookie header.');
  }

  const maxAge = options.maxAgeSeconds ?? VISITOR_COOKIE_MAX_AGE_SECONDS;
  if (!Number.isInteger(maxAge) || maxAge < 0) {
    throw new TypeError('maxAgeSeconds must be a non-negative integer.');
  }

  const path = options.path ?? '/';
  if (!COOKIE_PATH_RE.test(path)) {
    throw new TypeError(`Invalid cookie path '${path}'.`);
  }

  const sameSite = options.sameSite ?? 'Lax';
  const secure = options.secure ?? true;

  const segments: string[] = [
    `${name}=${visitorId}`,
    `Max-Age=${maxAge}`,
    `Path=${path}`,
    `SameSite=${sameSite}`,
  ];

  if (options.domain !== undefined && options.domain.trim() !== '') {
    const domain = options.domain.trim();
    if (!COOKIE_DOMAIN_RE.test(domain)) {
      throw new TypeError(`Invalid cookie domain '${domain}'.`);
    }
    segments.push(`Domain=${domain}`);
  }

  if (secure) {
    segments.push('Secure');
  }
  if (options.httpOnly) {
    segments.push('HttpOnly');
  }

  return segments.join('; ');
}

/**
 * Case-insensitive header lookup across Fetch `Headers`, Next.js `ReadonlyHeaders`,
 * Node `IncomingHttpHeaders`, and tuple iterables.
 */
export function readHeader(
  headers: TrackingHeadersLike | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();

  if (typeof (headers as { get?: unknown }).get === 'function') {
    const val = (headers as { get(k: string): string | null | undefined }).get(target);
    if (typeof val === 'string' && val.trim() !== '') return val.trim();
    return undefined;
  }

  if (Symbol.iterator in headers) {
    for (const entry of headers as Iterable<readonly [string, string]>) {
      if (Array.isArray(entry) && typeof entry[0] === 'string' && entry[0].toLowerCase() === target) {
        if (typeof entry[1] === 'string' && entry[1].trim() !== '') return entry[1].trim();
      }
    }
    return undefined;
  }

  const record = headers as Record<string, string | readonly string[] | undefined>;
  for (const [key, val] of Object.entries(record)) {
    if (key.toLowerCase() !== target || val === undefined) continue;
    if (typeof val === 'string') {
      return val.trim() !== '' ? val.trim() : undefined;
    }
    if (Array.isArray(val) && val.length > 0) {
      const joined = val.join(', ').trim();
      return joined !== '' ? joined : undefined;
    }
  }
  return undefined;
}

function normalizeCandidateIp(rawToken: string): string | undefined {
  let token = rawToken.trim();
  if (!token) return undefined;

  if (token.startsWith('"') && token.endsWith('"') && token.length >= 2) {
    token = token.slice(1, -1).trim();
  }

  if (token.startsWith('[')) {
    const endBracket = token.indexOf(']');
    if (endBracket > 1) {
      token = token.slice(1, endBracket);
    }
  } else {
    const firstColon = token.indexOf(':');
    const lastColon = token.lastIndexOf(':');
    if (firstColon > 0 && firstColon === lastColon) {
      const maybePort = token.slice(firstColon + 1);
      if (/^\d{1,5}$/.test(maybePort)) {
        token = token.slice(0, firstColon);
      }
    }
  }

  const zoneIndex = token.indexOf('%');
  if (zoneIndex > 0) {
    token = token.slice(0, zoneIndex);
  }

  return isIP(token) !== 0 ? token : undefined;
}

/**
 * Extracts the first valid IPv4 or IPv6 address from `x-forwarded-for`,
 * falling back to `x-real-ip`, `cf-connecting-ip`, and `x-vercel-forwarded-for`.
 */
export function extractClientIp(headers?: TrackingHeadersLike): string | undefined {
  if (!headers) return undefined;

  const candidateHeaders = [
    'x-forwarded-for',
    'x-real-ip',
    'cf-connecting-ip',
    'x-vercel-forwarded-for',
  ];

  for (const headerName of candidateHeaders) {
    const raw = readHeader(headers, headerName);
    if (!raw) continue;
    for (const part of raw.split(',')) {
      const validIp = normalizeCandidateIp(part);
      if (validIp) return validIp;
    }
  }
  return undefined;
}

function readCookiesMap(
  cookies: CookiesLike | undefined,
  headers: TrackingHeadersLike | undefined,
  extraNames: readonly string[],
): Record<string, string> {
  const merged = parseCookieHeader(readHeader(headers, 'cookie'));

  if (!cookies) return merged;

  if (typeof cookies === 'string') {
    return { ...merged, ...parseCookieHeader(cookies) };
  }

  if (cookies instanceof Map) {
    for (const [k, v] of cookies.entries()) {
      if (typeof k === 'string' && typeof v === 'string') {
        merged[k] = v;
      }
    }
    return merged;
  }

  if (typeof (cookies as { get?: unknown }).get === 'function') {
    const store = cookies as {
      get(name: string): TrackingCookieEntryLike | string | undefined;
      getAll?(): ReadonlyArray<{ name: string; value: string }>;
    };
    if (typeof store.getAll === 'function') {
      for (const item of store.getAll()) {
        if (item && typeof item.name === 'string' && typeof item.value === 'string') {
          merged[item.name] = item.value;
        }
      }
    }
    for (const name of extraNames) {
      const entry = store.get(name);
      if (typeof entry === 'string') {
        merged[name] = entry;
      } else if (entry && typeof entry.value === 'string') {
        merged[name] = entry.value;
      }
    }
    return merged;
  }

  const record = cookies as Record<string, string | undefined>;
  for (const [k, v] of Object.entries(record)) {
    if (typeof v === 'string') {
      merged[k] = v;
    }
  }
  return merged;
}

function parseQueryParams(urlString: string | undefined): URLSearchParams | undefined {
  if (!urlString) return undefined;
  try {
    return new URL(urlString).searchParams;
  } catch {
    try {
      return new URL(urlString, 'https://placeholder.local').searchParams;
    } catch {
      return undefined;
    }
  }
}

function cleanParam(value: string | null | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_PARAM_LENGTH) return undefined;
  return trimmed;
}

function parseGclAwCookie(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const parts = raw.split('.');
  if (parts.length >= 3 && parts[0] === 'GCL') {
    return cleanParam(parts.slice(2).join('.'));
  }
  return undefined;
}

/**
 * Extracts first-party visitor identity, ad click IDs, UTM attribution,
 * client IP, User-Agent, and page URL/referer from request headers and cookies.
 */
export function extractTrackingContext(
  headers?: TrackingHeadersLike,
  cookies?: CookiesLike,
  options: ExtractTrackingContextOptions = {},
): TrackingContext {
  const cookieName = options.cookieName ?? DEFAULT_VISITOR_COOKIE_NAME;
  const knownCookies = [
    cookieName,
    FBP_COOKIE_NAME,
    FBC_COOKIE_NAME,
    TTP_COOKIE_NAME,
    GCL_AW_COOKIE_NAME,
    ...CLICK_ID_PARAMS,
    ...UTM_PARAMS,
  ];
  const cookieMap = readCookiesMap(cookies, headers, knownCookies);

  const userAgent = readHeader(headers, 'user-agent');
  const clientIp = extractClientIp(headers);
  const referer = readHeader(headers, 'referer');
  const pageUrl = cleanParam(options.pageUrl) ?? referer;

  const pageParams = parseQueryParams(options.pageUrl);
  const refererParams = parseQueryParams(referer);

  const readParam = (key: string): string | undefined =>
    cleanParam(pageParams?.get(key)) ??
    cleanParam(refererParams?.get(key)) ??
    cleanParam(cookieMap[key]);

  const visitorId = cleanParam(cookieMap[cookieName]);
  const fbp = cleanParam(cookieMap[FBP_COOKIE_NAME]);
  const fbc = cleanParam(cookieMap[FBC_COOKIE_NAME]);
  const ttp = cleanParam(cookieMap[TTP_COOKIE_NAME]);

  const gclid = readParam('gclid') ?? parseGclAwCookie(cookieMap[GCL_AW_COOKIE_NAME]);
  const fbclid = readParam('fbclid');
  const ttclid = readParam('ttclid');

  const utm: UtmContext = {};
  const utmSource = readParam('utm_source');
  const utmMedium = readParam('utm_medium');
  const utmCampaign = readParam('utm_campaign');
  const utmTerm = readParam('utm_term');
  const utmContent = readParam('utm_content');
  const utmId = readParam('utm_id');
  if (utmSource) utm.source = utmSource;
  if (utmMedium) utm.medium = utmMedium;
  if (utmCampaign) utm.campaign = utmCampaign;
  if (utmTerm) utm.term = utmTerm;
  if (utmContent) utm.content = utmContent;
  if (utmId) utm.id = utmId;

  const context: TrackingContext = { utm };
  if (visitorId) context.visitorId = visitorId;
  if (fbp) context.fbp = fbp;
  if (fbc) context.fbc = fbc;
  if (ttp) context.ttp = ttp;
  if (gclid) context.gclid = gclid;
  if (fbclid) context.fbclid = fbclid;
  if (ttclid) context.ttclid = ttclid;
  if (userAgent) context.userAgent = userAgent;
  if (clientIp) context.clientIp = clientIp;
  if (referer) context.referer = referer;
  if (pageUrl) context.pageUrl = pageUrl;

  return context;
}
