import type { Schemas } from '@zumpo/sdk';

export type ServerEventUser = Schemas['EventUserDto'];
type EventClickIds = Schemas['EventClickIdsDto'];

export interface CookieEntryLike {
  readonly value?: string;
}

export type CookieStoreLike =
  | { get(name: string): CookieEntryLike | undefined }
  | Readonly<Record<string, string | undefined>>;

export type HeadersLike =
  | { get(name: string): string | null | undefined }
  | Readonly<Record<string, string | readonly string[] | undefined>>;

export interface ExtractRequestUserInput {
  readonly cookies?: CookieStoreLike | null;
  readonly headers?: HeadersLike | null;
}

export interface ExtractedRequestUser {
  readonly user: ServerEventUser;
  readonly sourceUrl?: string;
}

function readHeader(headers: HeadersLike | null | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  if (typeof (headers as { get?: unknown }).get === 'function') {
    const value = (headers as { get(key: string): string | null | undefined }).get(name);
    const trimmed = typeof value === 'string' ? value.trim() : '';
    return trimmed.length > 0 ? trimmed : undefined;
  }
  const target = name.toLowerCase();
  for (const [key, raw] of Object.entries(
    headers as Readonly<Record<string, string | readonly string[] | undefined>>,
  )) {
    if (key.toLowerCase() !== target) continue;
    const value = Array.isArray(raw) ? raw.join(', ') : raw;
    const trimmed = typeof value === 'string' ? value.trim() : '';
    return trimmed.length > 0 ? trimmed : undefined;
  }
  return undefined;
}

function parseCookieHeader(header: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (name.length > 0 && value.length > 0 && !map.has(name)) {
      map.set(name, value);
    }
  }
  return map;
}

function createCookieReader(
  cookies: CookieStoreLike | null | undefined,
  headers: HeadersLike | null | undefined,
): (name: string) => string | undefined {
  if (cookies) {
    if (typeof (cookies as { get?: unknown }).get === 'function') {
      const store = cookies as { get(name: string): CookieEntryLike | undefined };
      return (name: string): string | undefined => {
        const value = store.get(name)?.value?.trim();
        return value && value.length > 0 ? value : undefined;
      };
    }
    const record = cookies as Readonly<Record<string, string | undefined>>;
    return (name: string): string | undefined => {
      const value = record[name]?.trim();
      return value && value.length > 0 ? value : undefined;
    };
  }
  const rawCookieHeader = readHeader(headers, 'cookie');
  if (!rawCookieHeader) return () => undefined;
  const parsed = parseCookieHeader(rawCookieHeader);
  return (name: string): string | undefined => parsed.get(name);
}

/** Parse Google gtag linker cookie of the form `GCL.<timestampSec>.<clickId>`. */
function parseGclCookie(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  const match = /^GCL\.\d+\.(.+)$/.exec(trimmed);
  const value = match?.[1]?.trim();
  return value && value.length > 0 ? value : undefined;
}

/**
 * Parse Google gtag `_gcl_ag` linker cookie of the form
 * `2.1.k<gbraid>$i<timestamp>...` (or percent-encoded `%24` delimiter).
 */
function parseGclAgCookie(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  let decoded: string;
  try {
    decoded = decodeURIComponent(trimmed);
  } catch {
    decoded = trimmed.replace(/%24/gi, '$');
  }
  const match = /^\d+\.\d+\.(.+)$/.exec(decoded);
  if (!match?.[1]) return undefined;
  for (const token of match[1].split('$')) {
    if (token.startsWith('k') && token.length > 1) {
      const value = token.slice(1).trim();
      if (value.length > 0) return value;
    }
  }
  return undefined;
}

function firstForwardedIp(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  for (const segment of raw.split(',')) {
    const ip = segment.trim();
    if (ip.length > 0) return ip;
  }
  return undefined;
}

function normalizeCountry(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const lower = raw.trim().toLowerCase();
  // EventUserDto.country requires ISO 3166-1 alpha-2; skip Cloudflare unknown ("xx") and Tor ("t1").
  if (lower === 'xx' || !/^[a-z]{2}$/.test(lower)) return undefined;
  return lower;
}

/**
 * Extract ad-platform attribution cookies, visitor identity, IP, user-agent,
 * country, and referer from a Next.js / Web Fetch request context.
 *
 * Designed to pair with `POST /v1/events`: `user` matches `EventUserDto` and
 * `sourceUrl` maps to `EventInputDto.sourceUrl`.
 */
export function extractRequestUser(
  input: ExtractRequestUserInput = {},
): ExtractedRequestUser {
  const getCookie = createCookieReader(input.cookies, input.headers);

  const clickIds: EventClickIds = {};
  const fbp = getCookie('_fbp');
  if (fbp) clickIds.fbp = fbp;
  const fbc = getCookie('_fbc');
  if (fbc) clickIds.fbc = fbc;
  const ttp = getCookie('_ttp');
  if (ttp) clickIds.ttp = ttp;
  const liFatId = getCookie('li_fat_id');
  if (liFatId) clickIds.li_fat_id = liFatId;
  const epik = getCookie('_epik');
  if (epik) clickIds.epik = epik;
  const rdtUuid = getCookie('_rdt_uuid');
  if (rdtUuid) clickIds.rdt_uuid = rdtUuid;

  const gclid = parseGclCookie(getCookie('_gcl_aw'));
  if (gclid) clickIds.gclid = gclid;
  const wbraid = parseGclCookie(getCookie('_gcl_gb'));
  if (wbraid) clickIds.wbraid = wbraid;
  const gbraid = parseGclAgCookie(getCookie('_gcl_ag'));
  if (gbraid) clickIds.gbraid = gbraid;

  const user: ServerEventUser = {};
  const visitorId = getCookie('_zid');
  if (visitorId) user.visitorId = visitorId;
  if (Object.keys(clickIds).length > 0) user.clickIds = clickIds;

  const ipAddress =
    readHeader(input.headers, 'x-real-ip') ??
    firstForwardedIp(readHeader(input.headers, 'x-forwarded-for'));
  if (ipAddress) user.ipAddress = ipAddress;

  const userAgent = readHeader(input.headers, 'user-agent');
  if (userAgent) user.userAgent = userAgent;

  const country = normalizeCountry(
    readHeader(input.headers, 'x-vercel-ip-country') ??
      readHeader(input.headers, 'cf-ipcountry'),
  );
  if (country) user.country = country;

  const sourceUrl = readHeader(input.headers, 'referer');
  return sourceUrl !== undefined ? { user, sourceUrl } : { user };
}
