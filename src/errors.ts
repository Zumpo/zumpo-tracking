export type ZumpoTrackingErrorCode =
  | 'missing_api_key'
  | 'invalid_input'
  | 'request_timeout'
  | 'network_error'
  | 'response_too_large'
  | 'upstream_error';

export interface ZumpoTrackingErrorOptions {
  statusCode?: number;
  details?: unknown;
  cause?: unknown;
}

/**
 * Typed error raised by `@zumpo/tracking` server helpers.
 *
 * Messages are scrubbed by callers before inclusion so configured API keys
 * never surface in logs, stack traces, or downstream HTTP responses.
 */
export class ZumpoTrackingError extends Error {
  readonly code: ZumpoTrackingErrorCode;
  readonly statusCode: number | undefined;
  readonly details: unknown;

  constructor(
    code: ZumpoTrackingErrorCode,
    message: string,
    options?: ZumpoTrackingErrorOptions,
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'ZumpoTrackingError';
    this.code = code;
    this.statusCode = options?.statusCode;
    this.details = options?.details;
  }
}

/**
 * Replaces any accidental occurrence of the API key inside a diagnostic string
 * so upstream echoes or error messages cannot leak credentials.
 */
export function scrubTrackingSecret(message: string, secret?: string): string {
  if (!secret || secret.length === 0) return message;
  return message.split(secret).join('[REDACTED]');
}
