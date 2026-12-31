import type { ConnectorError, ConnectorErrorCode } from './types';

const SECRET_ASSIGNMENT =
  /((?:^|[?&#\s,;])(?:x-(?:amz|goog)-[a-z0-9-]+|x-api-key|(?:api|app|access|secret|(?:ocp-apim-)?subscription)?[-_]?key|(?:access|auth|refresh|id|session|private)?[-_]?token|(?:client)?[-_]?secret|password|pwd|auth|authorization|sig|signature|registrationkey|userid)\s*[:=]\s*)(?:(?:Bearer|Basic|Token)\s+)?([^\s&#,;]+)/gi;

const BEARER_HEADER = /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]+/gi;
const URL_USERINFO = /(https?:\/\/)([^\s/@]+@)/gi;

/** Remove common credential patterns from error strings before returning or logging them. */
export function redactSecrets(input: string): string {
  return input
    .replace(URL_USERINFO, '$1[redacted]@')
    .replace(SECRET_ASSIGNMENT, '$1[redacted]')
    .replace(BEARER_HEADER, '$1 [redacted]');
}

export class ConnectorFailure extends Error {
  readonly code: ConnectorErrorCode;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  readonly statusCode?: number;

  constructor(options: {
    code: ConnectorErrorCode;
    message: string;
    retryable?: boolean;
    retryAfterMs?: number;
    statusCode?: number;
    cause?: unknown;
  }) {
    super(redactSecrets(options.message), options.cause ? { cause: options.cause } : undefined);
    this.name = 'ConnectorFailure';
    this.code = options.code;
    this.retryable = options.retryable ?? isDefaultRetryable(options.code);
    this.retryAfterMs =
      typeof options.retryAfterMs === 'number' && Number.isFinite(options.retryAfterMs) && options.retryAfterMs >= 0
        ? options.retryAfterMs
        : undefined;
    this.statusCode = options.statusCode;
  }

  toConnectorError(): ConnectorError {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      ...(this.retryAfterMs !== undefined ? { retryAfterMs: this.retryAfterMs } : {}),
      ...(this.statusCode !== undefined ? { statusCode: this.statusCode } : {}),
    };
  }
}

function isDefaultRetryable(code: ConnectorErrorCode): boolean {
  return (
    code === 'rate_limited' ||
    code === 'timeout' ||
    code === 'network_error' ||
    code === 'upstream_error'
  );
}

/** Normalize any thrown value into a safe, typed ConnectorError. */
export function normalizeConnectorError(error: unknown): ConnectorError {
  if (error instanceof ConnectorFailure) {
    return error.toConnectorError();
  }

  if (error instanceof Error) {
    if (error.name === 'AbortError' || error.name === 'TimeoutError') {
      return {
        code: 'timeout',
        message: redactSecrets(error.message || 'Source request timed out'),
        retryable: true,
      };
    }
    return {
      code: 'upstream_error',
      message: redactSecrets(error.message || 'Unexpected connector error'),
      retryable: true,
    };
  }

  return {
    code: 'upstream_error',
    message: redactSecrets(typeof error === 'string' && error.trim() ? error : 'Unexpected connector error'),
    retryable: true,
  };
}
