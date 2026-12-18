import { createElement, type ReactElement } from 'react';
import { buildTagScriptSrc } from './browser.js';
import {
  DEFAULT_VISITOR_COOKIE_NAME,
  extractTrackingContext,
  generateEventId,
  type CookiesLike,
  type TrackingHeadersLike,
} from './cookies.js';
import {
  createZumpoTrackingHandler,
  type ZumpoTrackingHandler,
  type ZumpoTrackingHandlerOptions,
} from './handler.js';
import {
  track,
  type ServerTrackInput,
  type ServerTrackResult,
  type ZumpoTrackingClientOptions,
} from './server.js';
import {
  DEFAULT_PROXY_PATH,
  getZumpoTrackingScriptProps,
  renderZumpoTrackingScript,
  type ZumpoTrackingScriptOptions,
  type ZumpoTrackingScriptProps,
} from './tag.js';

export {
  buildTagScriptSrc,
  zumpoConsent,
  zumpoIdentify,
  zumpoTrack,
  type ZumpoConsentState,
  type ZumpoConsentValue,
  type ZumpoIdentifyTraits,
  type ZumpoTrackProps,
} from './browser.js';

export interface ZumpoTrackingProps {
  /** Tracking site key from Zumpo (`GET /v1/tracking-sites`). */
  readonly siteKey: string;
  /** Optional first-party proxy prefix (e.g. `"/zt"`). */
  readonly proxyPath?: string;
  /** Upstream API base URL when not using `proxyPath`. Defaults to `https://api.zumpo.io/v1`. */
  readonly baseUrl?: string;
  /** Optional CSP nonce passed through to the `<script>` tag. */
  readonly nonce?: string;
}

/**
 * Next.js App Router / React component that loads the Zumpo tracking tag.
 * Renders a plain async `<script>` element so it works in Server Components
 * without adding client hydration overhead.
 */
export function ZumpoTracking(props: ZumpoTrackingProps): ReactElement | null {
  if (!props.siteKey || props.siteKey.trim() === '') return null;
  const src = buildTagScriptSrc({
    siteKey: props.siteKey.trim(),
    ...(props.proxyPath !== undefined ? { proxyPath: props.proxyPath } : {}),
    ...(props.baseUrl !== undefined ? { baseUrl: props.baseUrl } : {}),
  });
  return createElement('script', {
    async: true,
    src,
    ...(props.nonce ? { nonce: props.nonce } : {}),
  });
}

/**
 * Next.js App Router / React component that embeds the inline first-party
 * tracking script targeting your `/zt` proxy handler (`createZumpoTrackingHandler`).
 */
export function ZumpoTrackingScript(
  props: ZumpoTrackingScriptOptions & { readonly nonce?: string },
): ReactElement {
  const scriptProps = getZumpoTrackingScriptProps(props);
  return createElement('script', {
    ...scriptProps,
    ...(props.nonce ? { nonce: props.nonce } : {}),
  });
}

/**
 * Minimal duck-typed shape matching both standard `Request` and Next.js
 * `NextRequest`, avoiding any runtime dependency on `next`.
 */
export interface NextRequestLike {
  headers: TrackingHeadersLike;
  cookies?: CookiesLike;
  url?: string;
  nextUrl?: {
    href?: string;
  };
}

export type TrackFromNextRequestInput = Omit<
  ServerTrackInput,
  'requestHeaders' | 'requestCookies'
> & {
  requestHeaders?: TrackingHeadersLike;
  requestCookies?: CookiesLike;
};

/**
 * Convenience helper for Next.js Route Handlers and Middleware that forwards
 * headers, cookies, and URL from a `NextRequest` (or Web `Request`) directly
 * into `track()`.
 */
export function trackFromNextRequest(
  request: NextRequestLike,
  input: TrackFromNextRequestInput,
  options?: ZumpoTrackingClientOptions,
): Promise<ServerTrackResult> {
  const derivedUrl = request.nextUrl?.href ?? request.url;
  return track(
    {
      ...input,
      requestHeaders: input.requestHeaders ?? request.headers,
      requestCookies: input.requestCookies ?? request.cookies,
      eventSourceUrl: input.eventSourceUrl ?? derivedUrl,
    },
    options,
  );
}

export {
  DEFAULT_PROXY_PATH,
  DEFAULT_VISITOR_COOKIE_NAME,
  createZumpoTrackingHandler,
  extractTrackingContext,
  generateEventId,
  getZumpoTrackingScriptProps,
  renderZumpoTrackingScript,
  track,
  type ServerTrackInput,
  type ServerTrackResult,
  type ZumpoTrackingClientOptions,
  type ZumpoTrackingHandler,
  type ZumpoTrackingHandlerOptions,
  type ZumpoTrackingScriptOptions,
  type ZumpoTrackingScriptProps,
};
