import { ZumpoTrackingError, scrubTrackingSecret } from './errors.js';

export const DEFAULT_API_BASE_URL = 'https://api.zumpo.io';
export const DEFAULT_TIMEOUT_MS = 10_000;
export const MINIMUM_TIMEOUT_MS = 1;
export const MAXIMUM_TIMEOUT_MS = 600_000;

/**
 * Memory ceiling when reading a JSON response from the Zumpo Events API.
 * Fail-closed rather than truncating so partial JSON never masquerades as valid data.
 */
export const RESPONSE_READ_MAX_BYTES = 1024 * 1024;

export interface RequestBudget {
  readonly signal: AbortSignal;
  readonly didTimeout: () => boolean;
  release(): void;
}

/**
 * Combines a hard timeout and an optional caller AbortSignal using an owned
 * AbortController and timer rather than `AbortSignal.any([..., AbortSignal.timeout(...)])`,
 * avoiding weak-reference timer GC in Node.js under memory pressure.
 */
export function createRequestBudget(
  timeoutMs: number,
  callerSignal?: AbortSignal,
): RequestBudget {
  if (
    !Number.isInteger(timeoutMs) ||
    timeoutMs < MINIMUM_TIMEOUT_MS ||
    timeoutMs > MAXIMUM_TIMEOUT_MS
  ) {
    throw new ZumpoTrackingError(
      'invalid_input',
      `timeoutMs must be an integer between ${MINIMUM_TIMEOUT_MS} and ${MAXIMUM_TIMEOUT_MS}.`,
    );
  }

  const controller = new AbortController();
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(
      new DOMException(
        `Tracking request timed out after ${timeoutMs} ms.`,
        'TimeoutError',
      ),
    );
  }, timeoutMs);

  if (!callerSignal) {
    return {
      signal: controller.signal,
      didTimeout: () => timedOut,
      release: () => clearTimeout(timer),
    };
  }

  const bridge = (): void => {
    controller.abort(callerSignal.reason);
  };
  if (callerSignal.aborted) {
    bridge();
  } else {
    callerSignal.addEventListener('abort', bridge, { once: true });
  }

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    release: () => {
      clearTimeout(timer);
      callerSignal.removeEventListener('abort', bridge);
    },
  };
}

/**
 * Normalizes `apiBaseUrl` so both `https://api.zumpo.io` and
 * `https://api.zumpo.io/v1` resolve cleanly to `https://api.zumpo.io/v1/events`.
 */
export function resolveEventsEndpointUrl(apiBaseUrl?: string): string {
  const raw = (apiBaseUrl ?? DEFAULT_API_BASE_URL).trim();
  if (raw.length === 0) {
    throw new ZumpoTrackingError('invalid_input', 'apiBaseUrl must be a non-empty URL.');
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new ZumpoTrackingError('invalid_input', 'apiBaseUrl must be a valid HTTP(S) URL.');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new ZumpoTrackingError('invalid_input', 'apiBaseUrl must use http or https protocol.');
  }
  const normalizedBase = raw.replace(/\/+$/, '');
  const baseWithoutV1 = normalizedBase.endsWith('/v1')
    ? normalizedBase.slice(0, -3)
    : normalizedBase;
  return `${baseWithoutV1}/v1/events`;
}

/**
 * Reads a Fetch `Response` stream up to `RESPONSE_READ_MAX_BYTES`, canceling the
 * underlying stream immediately if the ceiling is exceeded.
 */
export async function readBoundedResponseJson(
  response: Response,
  apiKeyForScrub?: string,
): Promise<unknown> {
  const body = response.body;
  let text: string;

  if (!body) {
    text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > RESPONSE_READ_MAX_BYTES) {
      throw new ZumpoTrackingError(
        'response_too_large',
        `Zumpo Events API response (HTTP ${response.status}) exceeded ${RESPONSE_READ_MAX_BYTES} bytes.`,
        { statusCode: response.status },
      );
    }
  } else {
    const reader = body.getReader();
    const decoder = new TextDecoder('utf-8');
    let received = 0;
    let accumulated = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > RESPONSE_READ_MAX_BYTES) {
        await reader.cancel();
        throw new ZumpoTrackingError(
          'response_too_large',
          `Zumpo Events API response (HTTP ${response.status}) exceeded ${RESPONSE_READ_MAX_BYTES} bytes.`,
          { statusCode: response.status },
        );
      }
      accumulated += decoder.decode(value, { stream: true });
    }
    text = accumulated + decoder.decode();
  }

  if (text.trim() === '') return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return {
      raw: scrubTrackingSecret(text.slice(0, 500), apiKeyForScrub),
    };
  }
}
