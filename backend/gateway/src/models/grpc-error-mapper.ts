import { isDomainError } from '@orbit/contracts';
import { GrpcStatus, type ServiceError } from '@orbit/proto';

export interface HttpErrorPayload {
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly correlationId: string;
    readonly details?: Record<string, unknown>;
  };
}

export interface MappedHttpError {
  readonly status: number;
  readonly body: HttpErrorPayload;
}

/**
 * Gateway-specific HTTP error (e.g. `501 NOT_IMPLEMENTED` for unconnected Phase 2/3 services).
 */
export class GatewayHttpError extends Error {
  public readonly httpStatus: number;
  public readonly code: string;
  public readonly details?: Record<string, unknown>;

  public constructor(options: {
    readonly httpStatus: number;
    readonly code: string;
    readonly message: string;
    readonly details?: Record<string, unknown>;
    readonly cause?: unknown;
  }) {
    super(options.message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'GatewayHttpError';
    this.httpStatus = options.httpStatus;
    this.code = options.code;
    if (options.details !== undefined) {
      this.details = options.details;
    }
  }
}

interface GrpcStatusMapping {
  readonly httpStatus: number;
  readonly code: string;
}

const GRPC_STATUS_TO_HTTP: ReadonlyMap<number, GrpcStatusMapping> = new Map([
  [GrpcStatus.INVALID_ARGUMENT, { httpStatus: 400, code: 'VALIDATION_ERROR' }],
  [GrpcStatus.UNAUTHENTICATED, { httpStatus: 401, code: 'UNAUTHORIZED' }],
  [GrpcStatus.PERMISSION_DENIED, { httpStatus: 403, code: 'FORBIDDEN' }],
  [GrpcStatus.NOT_FOUND, { httpStatus: 404, code: 'NOT_FOUND' }],
  [GrpcStatus.ALREADY_EXISTS, { httpStatus: 409, code: 'CONFLICT' }],
  [GrpcStatus.FAILED_PRECONDITION, { httpStatus: 409, code: 'PRECONDITION_FAILED' }],
  [GrpcStatus.ABORTED, { httpStatus: 409, code: 'VERSION_CONFLICT' }],
  [GrpcStatus.RESOURCE_EXHAUSTED, { httpStatus: 429, code: 'RATE_LIMITED' }],
  [GrpcStatus.UNIMPLEMENTED, { httpStatus: 501, code: 'NOT_IMPLEMENTED' }],
  [GrpcStatus.UNAVAILABLE, { httpStatus: 503, code: 'PROVIDER_UNAVAILABLE' }],
  [GrpcStatus.DEADLINE_EXCEEDED, { httpStatus: 504, code: 'TIMEOUT' }],
]);

export function isGrpcServiceError(value: unknown): value is ServiceError {
  return (
    value instanceof Error &&
    'code' in value &&
    typeof value.code === 'number' &&
    Number.isInteger(value.code)
  );
}

function isBodyParserSyntaxError(value: unknown): value is SyntaxError & { status: number } {
  return (
    value instanceof SyntaxError &&
    'status' in value &&
    typeof value.status === 'number' &&
    value.status === 400
  );
}

function extractGrpcMessage(error: ServiceError): string {
  if (typeof error.details === 'string' && error.details.trim().length > 0) {
    return error.details.trim();
  }
  return error.message.trim().length > 0 ? error.message : 'Upstream service error';
}

/**
 * Maps `DomainError`, `GatewayHttpError`, `@grpc/grpc-js` `ServiceError`, and unexpected errors
 * into a uniform HTTP status and `{ error: { code, message, correlationId } }` payload.
 */
export function mapErrorToHttpResponse(error: unknown, correlationId: string): MappedHttpError {
  if (error instanceof GatewayHttpError) {
    return {
      status: error.httpStatus,
      body: {
        error: {
          code: error.code,
          message: error.message,
          correlationId,
          ...(error.details !== undefined ? { details: error.details } : {}),
        },
      },
    };
  }

  if (isDomainError(error)) {
    return {
      status: error.httpStatus,
      body: {
        error: {
          code: error.code,
          message: error.message,
          correlationId,
          ...(error.details !== undefined ? { details: error.details } : {}),
        },
      },
    };
  }

  if (isGrpcServiceError(error)) {
    const mapping = GRPC_STATUS_TO_HTTP.get(error.code) ?? {
      httpStatus: 500,
      code: 'INTERNAL_ERROR',
    };
    return {
      status: mapping.httpStatus,
      body: {
        error: {
          code: mapping.code,
          message: extractGrpcMessage(error),
          correlationId,
        },
      },
    };
  }

  if (isBodyParserSyntaxError(error)) {
    return {
      status: 400,
      body: {
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Malformed JSON request body',
          correlationId,
        },
      },
    };
  }

  return {
    status: 500,
    body: {
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Internal server error',
        correlationId,
      },
    },
  };
}
