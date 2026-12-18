import {
  DEFAULT_VISITOR_COOKIE_NAME,
  VISITOR_COOKIE_MAX_AGE_SECONDS,
  extractTrackingContext,
  generateEventId,
  generateVisitorId,
  isValidCookieValue,
  readHeader,
  serializeVisitorCookie,
} from './cookies.js';
import {
  DEFAULT_API_BASE_URL,
  DEFAULT_TIMEOUT_MS,
} from './http.js';
import {
  MAX_EVENT_NAME_LENGTH,
  track,
  type ServerTrackActionSource,
  type ServerTrackUser,
} from './server.js';

export const MAX_TRACKING_PAYLOAD_BYTES = 64 * 1024;
const MAX_EVENT_ID_LENGTH = 128;

export interface ZumpoTrackingHandlerOptions {
  apiKey?: string;
  apiBaseUrl?: string;
  profileId?: string;
  siteId?: string;
  cookieName?: string;
  cookieDomain?: string;
  cookieMaxAgeSeconds?: number;
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
  allowedOrigins?: readonly string[];
}

export interface ZumpoTrackingHandler {
  POST: (request: Request) => Promise<Response>;
  GET: (request?: Request) => Promise<Response>;
}

const VALID_ACTION_SOURCES = new Set<ServerTrackActionSource>([
  'web',
  'app',
  'offline',
  'crm',
  'phone_call',
  'system_generated',
  'business_messaging',
]);

function jsonResponse(
  status: number,
  body: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...(extraHeaders ?? {}),
    },
  });
}

function normalizeOrigin(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    return new URL(trimmed).origin.toLowerCase();
  } catch {
    return undefined;
  }
}

function isRequestHttps(request: Request): boolean {
  const forwardedProto = readHeader(request.headers, 'x-forwarded-proto');
  if (forwardedProto) {
    const firstProto = forwardedProto.split(',')[0]?.trim().toLowerCase();
    if (firstProto === 'https') return true;
    if (firstProto === 'http') return false;
  }
  try {
    return new URL(request.url).protocol === 'https:';
  } catch {
    return false;
  }
}

class PayloadTooLargeError extends Error {
  constructor() {
    super('Payload too large');
  }
}

/**
 * Reads a `Request` body up to `MAX_TRACKING_PAYLOAD_BYTES` using streaming byte
 * counting so missing or spoofed `Content-Length` headers cannot bypass the 64 KiB cap.
 */
async function readBoundedRequestText(request: Request): Promise<string> {
  const contentLengthHeader = request.headers.get('content-length');
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > MAX_TRACKING_PAYLOAD_BYTES) {
      throw new PayloadTooLargeError();
    }
  }

  const body = request.body;
  if (!body) {
    const text = await request.text();
    if (Buffer.byteLength(text, 'utf8') > MAX_TRACKING_PAYLOAD_BYTES) {
      throw new PayloadTooLargeError();
    }
    return text;
  }

  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let received = 0;
  let text = '';

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > MAX_TRACKING_PAYLOAD_BYTES) {
      await reader.cancel();
      throw new PayloadTooLargeError();
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function pickString(obj: Record<string, unknown>, key: string): string | undefined {
  const val = obj[key];
  if (typeof val !== 'string') return undefined;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Creates Web-standard `{ POST, GET }` route handlers for Next.js App Router
 * (`export const { POST, GET } = createZumpoTrackingHandler()` in `app/zt/route.ts`).
 *
 * - `GET`: health check returning `200 { ok: true, proxy: 'zumpo-tracking' }`
 * - `POST`: validates origin & payload size (64 KiB cap), reads or mints the
 *   first-party `_zmp_id` cookie, enriches with server-observed IP, User-Agent,
 *   and click IDs (`_fbp`, `_fbc`, `_ttp`), forwards to `{apiBaseUrl}/v1/events`
 *   with `Authorization: Bearer {apiKey}`, and masks upstream errors so `apiKey`
 *   is never exposed to browsers.
 */
export function createZumpoTrackingHandler(
  options: ZumpoTrackingHandlerOptions = {},
): ZumpoTrackingHandler {
  const cookieName = options.cookieName ?? DEFAULT_VISITOR_COOKIE_NAME;
  const cookieMaxAgeSeconds = options.cookieMaxAgeSeconds ?? VISITOR_COOKIE_MAX_AGE_SECONDS;
  const normalizedAllowedOrigins =
    options.allowedOrigins && options.allowedOrigins.length > 0
      ? new Set(
          options.allowedOrigins
            .map((origin) => normalizeOrigin(origin))
            .filter((origin): origin is string => origin !== undefined),
        )
      : undefined;

  async function GET(): Promise<Response> {
    return jsonResponse(200, {
      ok: true,
      proxy: 'zumpo-tracking',
    });
  }

  async function POST(request: Request): Promise<Response> {
    if (normalizedAllowedOrigins) {
      const requestOrigin =
        normalizeOrigin(readHeader(request.headers, 'origin')) ??
        normalizeOrigin(readHeader(request.headers, 'referer'));
      if (!requestOrigin || !normalizedAllowedOrigins.has(requestOrigin)) {
        return jsonResponse(403, {
          ok: false,
          error: 'origin_not_allowed',
        });
      }
    }

    let rawText: string;
    try {
      rawText = await readBoundedRequestText(request);
    } catch (error) {
      if (error instanceof PayloadTooLargeError) {
        return jsonResponse(413, {
          ok: false,
          error: 'payload_too_large',
        });
      }
      return jsonResponse(400, {
        ok: false,
        error: 'invalid_body',
      });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return jsonResponse(400, {
        ok: false,
        error: 'invalid_json',
      });
    }

    if (!isPlainObject(parsed)) {
      return jsonResponse(400, {
        ok: false,
        error: 'invalid_json',
      });
    }

    const rawEventName = typeof parsed.eventName === 'string' ? parsed.eventName.trim() : '';
    if (rawEventName.length === 0 || rawEventName.length > MAX_EVENT_NAME_LENGTH) {
      return jsonResponse(400, {
        ok: false,
        error: 'invalid_event_name',
      });
    }

    let eventId: string;
    if (parsed.eventId !== undefined) {
      if (typeof parsed.eventId !== 'string') {
        return jsonResponse(400, {
          ok: false,
          error: 'invalid_event_id',
        });
      }
      const trimmedId = parsed.eventId.trim();
      if (trimmedId.length === 0 || trimmedId.length > MAX_EVENT_ID_LENGTH) {
        return jsonResponse(400, {
          ok: false,
          error: 'invalid_event_id',
        });
      }
      eventId = trimmedId;
    } else {
      eventId = generateEventId();
    }

    const apiKey = (
      options.apiKey ??
      (typeof process !== 'undefined' && process.env ? process.env.ZUMPO_API_KEY : undefined)
    )?.trim();
    if (!apiKey) {
      return jsonResponse(500, {
        ok: false,
        error: 'tracking_not_configured',
      });
    }

    const eventSourceUrl = pickString(parsed, 'eventSourceUrl');
    const context = extractTrackingContext(request.headers, undefined, {
      cookieName,
      pageUrl: eventSourceUrl,
    });

    const visitorId =
      context.visitorId && isValidCookieValue(context.visitorId)
        ? context.visitorId
        : generateVisitorId();

    const setCookieHeader = serializeVisitorCookie(visitorId, {
      name: cookieName,
      maxAgeSeconds: cookieMaxAgeSeconds,
      domain: options.cookieDomain,
      path: '/',
      sameSite: 'Lax',
      secure: isRequestHttps(request),
    });

    const clientUser = isPlainObject(parsed.user) ? parsed.user : {};
    const mergedUser: ServerTrackUser = {
      email: pickString(clientUser, 'email'),
      phone: pickString(clientUser, 'phone'),
      externalId: pickString(clientUser, 'externalId'),
      firstName: pickString(clientUser, 'firstName'),
      lastName: pickString(clientUser, 'lastName'),
      city: pickString(clientUser, 'city'),
      state: pickString(clientUser, 'state'),
      country: pickString(clientUser, 'country'),
      zip: pickString(clientUser, 'zip'),
      companyName: pickString(clientUser, 'companyName'),
      title: pickString(clientUser, 'title'),
      // Server-observed IP, User-Agent, and first-party visitorId take precedence
      // over client-supplied values to prevent spoofing and keep attribution accurate.
      ip: context.clientIp ?? pickString(clientUser, 'ip'),
      userAgent: context.userAgent ?? pickString(clientUser, 'userAgent'),
      visitorId,
      fbp: context.fbp ?? pickString(clientUser, 'fbp'),
      fbc: context.fbc ?? pickString(clientUser, 'fbc'),
      ttp: context.ttp ?? pickString(clientUser, 'ttp'),
      gclid: context.gclid ?? pickString(clientUser, 'gclid'),
      fbclid: context.fbclid ?? pickString(clientUser, 'fbclid'),
      ttclid: context.ttclid ?? pickString(clientUser, 'ttclid'),
    };

    const rawActionSource = pickString(parsed, 'actionSource');
    const actionSource =
      rawActionSource && VALID_ACTION_SOURCES.has(rawActionSource as ServerTrackActionSource)
        ? (rawActionSource as ServerTrackActionSource)
        : 'web';

    const customData = isPlainObject(parsed.customData) ? parsed.customData : undefined;
    const value =
      typeof parsed.value === 'number' && Number.isFinite(parsed.value)
        ? parsed.value
        : undefined;
    const currency = pickString(parsed, 'currency');
    const eventTime =
      typeof parsed.eventTime === 'number' && Number.isFinite(parsed.eventTime)
        ? parsed.eventTime
        : undefined;

    try {
      const result = await track(
        {
          eventName: rawEventName,
          eventId,
          eventTime,
          value,
          currency,
          user: mergedUser,
          customData,
          eventSourceUrl: eventSourceUrl ?? context.referer,
          actionSource,
          requestHeaders: request.headers,
          profileId: options.profileId,
          siteId: options.siteId,
        },
        {
          apiKey,
          apiBaseUrl: options.apiBaseUrl ?? DEFAULT_API_BASE_URL,
          cookieName,
          timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
          fetch: options.fetch,
        },
      );

      if (!result.ok) {
        // Mask upstream status body completely so credentials or internal
        // diagnostics echoed by upstream proxies can never leak to the browser.
        return jsonResponse(
          502,
          {
            ok: false,
            error: 'upstream_error',
            eventId,
          },
          { 'set-cookie': setCookieHeader },
        );
      }

      return jsonResponse(
        200,
        {
          ok: true,
          eventId,
          visitorId,
        },
        { 'set-cookie': setCookieHeader },
      );
    } catch {
      return jsonResponse(
        502,
        {
          ok: false,
          error: 'upstream_error',
          eventId,
        },
        { 'set-cookie': setCookieHeader },
      );
    }
  }

  return { POST, GET };
}
