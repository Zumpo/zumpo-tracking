export interface ZumpoProxyOptions {
  /** Tracking site key (`s` query param on `/v1/z.js`). Defaults to `process.env.ZUMPO_SITE_KEY`. */
  readonly siteKey?: string;
  /** First-party mount prefix (default `"/zt"`). Defaults to `process.env.ZUMPO_PROXY_PREFIX`. */
  readonly prefix?: string;
  /** Upstream Zumpo API base URL (default `"https://api.zumpo.io/v1"`). */
  readonly upstreamBaseUrl?: string;
  /**
   * Optional shared HMAC-SHA256 secret used to sign the `Zumpo-Forwarded`
   * header (`v1.<base64urlJson>.<hexMac>`). Defaults to `process.env.ZUMPO_PROXY_SECRET`.
   */
  readonly secret?: string;
  /** Upstream timeout in ms for `/z.js` (default `5000`). */
  readonly tagTimeoutMs?: number;
  /** Upstream timeout in ms for `/e` (default `3000`). */
  readonly collectTimeoutMs?: number;
  /** Custom fetch implementation for tests or edge runtimes. */
  readonly fetch?: typeof fetch;
}

export interface ZumpoProxyRouteContext {
  readonly params?:
    | Promise<{ readonly path?: readonly string[] }>
    | { readonly path?: readonly string[] };
}

export type ZumpoProxyHandler = (
  request: Request,
  context?: ZumpoProxyRouteContext,
) => Promise<Response>;

export interface ZumpoForwardedPayload {
  readonly host: string;
  readonly prefix: string;
  readonly ip?: string;
  readonly country?: string;
  readonly region?: string;
  readonly at: number;
}

const DEFAULT_UPSTREAM = 'https://api.zumpo.io/v1';
const DEFAULT_PREFIX = '/zt';
const MAX_COLLECT_BODY_BYTES = 16 * 1024;
const DEFAULT_TAG_TIMEOUT_MS = 5_000;
const DEFAULT_COLLECT_TIMEOUT_MS = 3_000;

/**
 * Allowlist of ad-platform and first-party collector cookies safe to forward
 * to `/v1/e`. Application session, CSRF, and auth cookies never match this
 * pattern and are always stripped.
 */
const SAFE_COOKIE_NAME_RE =
  /^(_z\w+|_fbp|_fbc|_ttp|li_fat_id|_epik|_rdt_uuid|__oppref|_gcl_\w+|_ga\w*|_gid|FP[A-Z]+)$/;

const TEXT_ENCODER = new TextEncoder();

function normalizePrefix(raw: string): string {
  const trimmed = raw.trim().replace(/^\/+|\/+$/g, '');
  return trimmed === '' ? DEFAULT_PREFIX : `/${trimmed}`;
}

/**
 * Filter a raw `Cookie` header down to only allowlisted ad/collector cookies.
 * Returns `undefined` when no safe cookies are present.
 */
export function filterSafeCookies(cookieHeader: string | null): string | undefined {
  if (!cookieHeader) return undefined;
  const kept: string[] = [];
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (!SAFE_COOKIE_NAME_RE.test(name)) continue;
    if (value.length === 0 || /[\r\n]/.test(value)) continue;
    kept.push(`${name}=${value}`);
  }
  return kept.length > 0 ? kept.join('; ') : undefined;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function toHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return globalThis.crypto.subtle.importKey(
    'raw',
    TEXT_ENCODER.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
}

async function signWithKey(payload: ZumpoForwardedPayload, key: CryptoKey): Promise<string> {
  const encodedPayload = toBase64Url(TEXT_ENCODER.encode(JSON.stringify(payload)));
  const signingInput = `v1.${encodedPayload}`;
  const macBuffer = await globalThis.crypto.subtle.sign(
    'HMAC',
    key,
    TEXT_ENCODER.encode(signingInput),
  );
  return `${signingInput}.${toHex(new Uint8Array(macBuffer))}`;
}

/**
 * Build a Web Crypto (`crypto.subtle`) HMAC-SHA256 signed `Zumpo-Forwarded`
 * header value (`v1.<base64urlJson>.<hexMac>`). Works in both Edge Runtime
 * and Node.js with zero Node-only imports.
 */
export async function signZumpoForwardedHeader(
  payload: ZumpoForwardedPayload,
  secret: string,
): Promise<string> {
  const key = await importHmacKey(secret);
  return signWithKey(payload, key);
}

function firstCommaValue(raw: string | null): string | undefined {
  if (!raw) return undefined;
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return undefined;
}

function readTrimmedHeader(headers: Headers, name: string): string | undefined {
  const raw = headers.get(name)?.trim();
  return raw && raw.length > 0 ? raw : undefined;
}

function normalizeCountry(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const lower = raw.trim().toLowerCase();
  if (lower === 'xx' || !/^[a-z]{2}$/.test(lower)) return undefined;
  return lower;
}

function buildForwardedPayload(
  request: Request,
  url: URL,
  mountPrefix: string,
): ZumpoForwardedPayload {
  const host =
    firstCommaValue(request.headers.get('x-forwarded-host')) ??
    readTrimmedHeader(request.headers, 'host') ??
    url.host;
  const ip =
    readTrimmedHeader(request.headers, 'x-real-ip') ??
    readTrimmedHeader(request.headers, 'cf-connecting-ip') ??
    firstCommaValue(request.headers.get('x-forwarded-for'));
  const country = normalizeCountry(
    readTrimmedHeader(request.headers, 'x-vercel-ip-country') ??
      readTrimmedHeader(request.headers, 'cf-ipcountry'),
  );
  const region =
    readTrimmedHeader(request.headers, 'x-vercel-ip-country-region') ??
    readTrimmedHeader(request.headers, 'cf-region-code') ??
    readTrimmedHeader(request.headers, 'cf-region');

  return {
    host,
    prefix: mountPrefix,
    ...(ip !== undefined ? { ip } : {}),
    ...(country !== undefined ? { country } : {}),
    ...(region !== undefined ? { region } : {}),
    at: Math.floor(Date.now() / 1000),
  };
}

/**
 * Stream the request body up to `maxBytes`. Immediately cancels the stream
 * reader and returns `null` if the body exceeds the cap, preventing unbounded
 * memory buffering from chunked or spoofed-length requests.
 */
async function readBodyWithLimit(
  request: Request,
  maxBytes: number,
): Promise<ArrayBuffer | null> {
  const contentLengthHeader = request.headers.get('content-length');
  if (contentLengthHeader !== null) {
    const contentLength = Number(contentLengthHeader);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      if (request.body) {
        await request.body.cancel().catch(() => {});
      }
      return null;
    }
  }

  if (!request.body) {
    return new ArrayBuffer(0);
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const buffer = new ArrayBuffer(total);
  const out = new Uint8Array(buffer);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return buffer;
}

async function resolveRoute(
  pathname: string,
  configuredPrefix: string,
  context: ZumpoProxyRouteContext | undefined,
): Promise<{ subpath: string; mountPrefix: string } | null> {
  if (context?.params !== undefined) {
    const params = await context.params;
    if (Array.isArray(params?.path)) {
      if (params.path.length === 0) return null;
      const subpath = `/${params.path.join('/')}`;
      let mountPrefix: string;
      if (pathname === subpath) {
        mountPrefix = '';
      } else if (pathname.endsWith(subpath)) {
        const rawMount = pathname.slice(0, pathname.length - subpath.length).replace(/\/+$/, '');
        mountPrefix = rawMount === '' ? '' : normalizePrefix(rawMount);
      } else {
        mountPrefix = configuredPrefix;
      }
      return { subpath, mountPrefix };
    }
  }

  if (!pathname.startsWith(`${configuredPrefix}/`)) {
    return null;
  }
  return {
    subpath: pathname.slice(configuredPrefix.length),
    mountPrefix: configuredPrefix,
  };
}

/**
 * Rewrite the collector endpoint embedded inside Zumpo's `trackingTagScript`
 * (`var U="https://.../v1/e",S=...`) to point at the customer's first-party
 * proxy path (`var U="/zt/e",S=...`).
 */
export function rewriteTagCollectorUrl(script: string, collectorPath: string): string {
  return script.replace(
    /var U="[^"]+\/v1\/e"/u,
    `var U=${JSON.stringify(collectorPath)}`,
  );
}

/**
 * Create a Next.js App Router / Web Fetch `(request, context?) => Promise<Response>`
 * handler that serves Zumpo's tag (`/zt/z.js`) and collector (`/zt/e`) from
 * your own domain.
 *
 * Security invariants:
 * - Fail-closed: returns 404 when `siteKey` is missing or path is outside `/z.js` and `/e`.
 * - Never forwards customer application cookies or `Authorization` headers to Zumpo;
 *   only allowlisted ad/collector cookies are forwarded on `/e`.
 * - Enforces a streaming 16 KiB cap on `/e` payloads (`reader.read()` + `reader.cancel()`).
 * - Enforces per-route upstream timeouts (5s `/z.js`, 3s `/e`) and returns 503 on failure.
 */
export function createZumpoProxy(options: ZumpoProxyOptions = {}): ZumpoProxyHandler {
  const env = typeof process !== 'undefined' && process.env ? process.env : {};
  const siteKey = (options.siteKey ?? env.ZUMPO_SITE_KEY ?? '').trim();
  const prefix = normalizePrefix(options.prefix ?? env.ZUMPO_PROXY_PREFIX ?? DEFAULT_PREFIX);
  const upstream = (options.upstreamBaseUrl ?? env.ZUMPO_API_URL ?? DEFAULT_UPSTREAM).replace(
    /\/+$/,
    '',
  );
  const secret = (options.secret ?? env.ZUMPO_PROXY_SECRET ?? '').trim();
  const tagTimeoutMs = options.tagTimeoutMs ?? DEFAULT_TAG_TIMEOUT_MS;
  const collectTimeoutMs = options.collectTimeoutMs ?? DEFAULT_COLLECT_TIMEOUT_MS;
  const fetchImpl = options.fetch ?? fetch;

  let cachedHmacKey: Promise<CryptoKey> | undefined;
  function getHmacKey(): Promise<CryptoKey> {
    if (!cachedHmacKey) {
      cachedHmacKey = importHmacKey(secret);
    }
    return cachedHmacKey;
  }

  async function maybeSignForwarded(
    request: Request,
    url: URL,
    mountPrefix: string,
  ): Promise<string | undefined> {
    if (secret === '') return undefined;
    const key = await getHmacKey();
    return signWithKey(buildForwardedPayload(request, url, mountPrefix), key);
  }

  return async (request: Request, context?: ZumpoProxyRouteContext): Promise<Response> => {
    if (siteKey === '') {
      return new Response('Not Found', { status: 404 });
    }
    const url = new URL(request.url);
    const route = await resolveRoute(url.pathname, prefix, context);
    if (!route) {
      return new Response('Not Found', { status: 404 });
    }

    if (request.method === 'GET' && route.subpath === '/z.js') {
      const forwardHeaders: Record<string, string> = {
        accept: 'text/javascript, application/javascript, */*',
      };
      const signed = await maybeSignForwarded(request, url, route.mountPrefix);
      if (signed) forwardHeaders['Zumpo-Forwarded'] = signed;

      const controller = new AbortController();
      const timer = setTimeout(() => {
        controller.abort(new Error(`Tag proxy timed out after ${tagTimeoutMs}ms`));
      }, tagTimeoutMs);
      try {
        const upstreamRes = await fetchImpl(
          `${upstream}/z.js?s=${encodeURIComponent(siteKey)}`,
          {
            method: 'GET',
            headers: forwardHeaders,
            signal: controller.signal,
          },
        );
        if (!upstreamRes.ok) {
          return new Response('', {
            status: upstreamRes.status,
            headers: {
              'content-type': 'text/javascript; charset=utf-8',
              'cache-control': 'no-store',
            },
          });
        }
        const rawScript = await upstreamRes.text();
        const rewritten = rewriteTagCollectorUrl(rawScript, `${route.mountPrefix}/e`);
        return new Response(rewritten, {
          status: 200,
          headers: {
            'content-type': 'text/javascript; charset=utf-8',
            'cache-control': upstreamRes.headers.get('cache-control') ?? 'public, max-age=300',
          },
        });
      } catch {
        return new Response('', {
          status: 503,
          headers: {
            'content-type': 'text/javascript; charset=utf-8',
            'cache-control': 'no-store',
          },
        });
      } finally {
        clearTimeout(timer);
      }
    }

    if (request.method === 'POST' && route.subpath === '/e') {
      const bodyBytes = await readBodyWithLimit(request, MAX_COLLECT_BODY_BYTES);
      if (bodyBytes === null) {
        return new Response('Payload Too Large', { status: 413 });
      }
      const forwardHeaders: Record<string, string> = {
        'content-type': request.headers.get('content-type') ?? 'text/plain',
      };
      const origin = request.headers.get('origin');
      if (origin) forwardHeaders.origin = origin;
      const ua = request.headers.get('user-agent');
      if (ua) forwardHeaders['user-agent'] = ua;
      const safeCookies = filterSafeCookies(request.headers.get('cookie'));
      if (safeCookies) forwardHeaders.cookie = safeCookies;
      const signed = await maybeSignForwarded(request, url, route.mountPrefix);
      if (signed) forwardHeaders['Zumpo-Forwarded'] = signed;

      const controller = new AbortController();
      const timer = setTimeout(() => {
        controller.abort(new Error(`Collector proxy timed out after ${collectTimeoutMs}ms`));
      }, collectTimeoutMs);
      try {
        const upstreamRes = await fetchImpl(`${upstream}/e`, {
          method: 'POST',
          headers: forwardHeaders,
          body: bodyBytes,
          signal: controller.signal,
        });
        return new Response(null, {
          status: upstreamRes.status,
          headers: { 'cache-control': 'no-store' },
        });
      } catch {
        return new Response('Service Unavailable', {
          status: 503,
          headers: { 'cache-control': 'no-store' },
        });
      } finally {
        clearTimeout(timer);
      }
    }

    return new Response('Not Found', { status: 404 });
  };
}

/** Drop-in Next.js App Router GET handler (`app/zt/[...path]/route.ts`). */
export function GET(request: Request, context?: ZumpoProxyRouteContext): Promise<Response> {
  return createZumpoProxy()(request, context);
}

/** Drop-in Next.js App Router POST handler (`app/zt/[...path]/route.ts`). */
export function POST(request: Request, context?: ZumpoProxyRouteContext): Promise<Response> {
  return createZumpoProxy()(request, context);
}
