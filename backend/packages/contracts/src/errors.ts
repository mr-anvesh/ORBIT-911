export const ERROR_CATALOG = {
  VALIDATION_ERROR: { httpStatus: 400, grpcCode: 3 },
  UNAUTHORIZED: { httpStatus: 401, grpcCode: 16 },
  FORBIDDEN: { httpStatus: 403, grpcCode: 7 },
  NOT_FOUND: { httpStatus: 404, grpcCode: 5 },
  CONFLICT: { httpStatus: 409, grpcCode: 6 },
  VERSION_CONFLICT: { httpStatus: 409, grpcCode: 10 },
  PRECONDITION_FAILED: { httpStatus: 412, grpcCode: 9 },
  RATE_LIMITED: { httpStatus: 429, grpcCode: 8 },
  IDEMPOTENCY_CONFLICT: { httpStatus: 409, grpcCode: 6 },
  TIMEOUT: { httpStatus: 504, grpcCode: 4 },
  PROVIDER_UNAVAILABLE: { httpStatus: 503, grpcCode: 14 },
  INTERNAL_ERROR: { httpStatus: 500, grpcCode: 13 },
} as const satisfies Record<string, { readonly httpStatus: number; readonly grpcCode: number }>;

export type DomainErrorCode = keyof typeof ERROR_CATALOG;

export interface DomainErrorOptions {
  readonly code: DomainErrorCode;
  readonly message: string;
  readonly details?: Record<string, unknown>;
  readonly cause?: unknown;
}

/**
 * Canonical domain error carrying transport-agnostic error code along with HTTP and gRPC status mappings.
 */
export class DomainError extends Error {
  public readonly code: DomainErrorCode;
  public readonly httpStatus: number;
  public readonly grpcCode: number;
  public readonly details?: Record<string, unknown>;

  public constructor(options: DomainErrorOptions) {
    super(options.message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'DomainError';
    this.code = options.code;
    const mapping = ERROR_CATALOG[options.code];
    this.httpStatus = mapping.httpStatus;
    this.grpcCode = mapping.grpcCode;
    if (options.details !== undefined) {
      this.details = options.details;
    }
  }
}

export function isDomainError(value: unknown): value is DomainError {
  return value instanceof DomainError;
}

export function getErrorMapping(code: DomainErrorCode): {
  readonly httpStatus: number;
  readonly grpcCode: number;
} {
  return ERROR_CATALOG[code];
}
