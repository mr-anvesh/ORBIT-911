import { randomUUID } from 'node:crypto';
import { isDomainError, type DomainErrorCode } from '@orbit/contracts';
import {
  CORRELATION_ID_HEADER,
  extractTraceFromGrpcMetadata,
  withCorrelationContext,
  type Logger,
  type ServiceMetrics,
} from '@orbit/observability';
import {
  GrpcStatus,
  Metadata,
  createGrpcError,
  type ServerUnaryCall,
  type ServiceError,
  type handleUnaryCall,
} from '@orbit/proto';

const DOMAIN_ERROR_TO_GRPC_STATUS: Record<DomainErrorCode, GrpcStatus> = {
  VALIDATION_ERROR: GrpcStatus.INVALID_ARGUMENT,
  UNAUTHORIZED: GrpcStatus.UNAUTHENTICATED,
  FORBIDDEN: GrpcStatus.PERMISSION_DENIED,
  NOT_FOUND: GrpcStatus.NOT_FOUND,
  CONFLICT: GrpcStatus.ALREADY_EXISTS,
  VERSION_CONFLICT: GrpcStatus.ABORTED,
  PRECONDITION_FAILED: GrpcStatus.FAILED_PRECONDITION,
  RATE_LIMITED: GrpcStatus.RESOURCE_EXHAUSTED,
  IDEMPOTENCY_CONFLICT: GrpcStatus.ALREADY_EXISTS,
  TIMEOUT: GrpcStatus.DEADLINE_EXCEEDED,
  PROVIDER_UNAVAILABLE: GrpcStatus.UNAVAILABLE,
  INTERNAL_ERROR: GrpcStatus.INTERNAL,
};

function isGrpcServiceError(error: unknown): error is ServiceError {
  return (
    error instanceof Error &&
    'code' in error &&
    typeof error.code === 'number' &&
    'details' in error &&
    typeof error.details === 'string'
  );
}

function buildCorrelationMetadata(correlationId: string, traceparent?: string): Metadata {
  const metadata = new Metadata();
  metadata.set(CORRELATION_ID_HEADER, correlationId);
  if (traceparent !== undefined) {
    metadata.set('traceparent', traceparent);
  }
  return metadata;
}

/**
 * Maps `DomainError` and unexpected failures to `@grpc/grpc-js` `ServiceError` values
 * without leaking internal stack traces or database details.
 */
export function mapDomainErrorToGrpcError(
  error: unknown,
  correlationId?: string,
  traceparent?: string
): ServiceError {
  const errMetadata =
    correlationId !== undefined
      ? buildCorrelationMetadata(correlationId, traceparent)
      : new Metadata();

  if (isDomainError(error)) {
    return createGrpcError(DOMAIN_ERROR_TO_GRPC_STATUS[error.code], error.message, errMetadata);
  }

  if (isGrpcServiceError(error)) {
    if (correlationId !== undefined && error.metadata.get(CORRELATION_ID_HEADER).length === 0) {
      error.metadata.set(CORRELATION_ID_HEADER, correlationId);
    }
    return error;
  }

  return createGrpcError(GrpcStatus.INTERNAL, 'Internal dispatch error', errMetadata);
}

export interface UnaryHandlerOptions {
  readonly serviceName: string;
  readonly methodName: string;
  readonly logger: Logger;
  readonly metrics?: ServiceMetrics;
}

export interface RpcContext {
  readonly correlationId: string;
  readonly traceparent?: string;
  readonly logger: Logger;
}

/**
 * Wraps a promise-returning unary RPC handler with correlation extraction,
 * structured Pino logging, Prometheus latency recording, and `DomainError` mapping.
 */
export function wrapUnaryHandler<TReq, TRes>(
  options: UnaryHandlerOptions,
  handler: (call: ServerUnaryCall<TReq, TRes>, context: RpcContext) => Promise<TRes>
): handleUnaryCall<TReq, TRes> {
  return (call, callback) => {
    const startNs = process.hrtime.bigint();
    const extracted = extractTraceFromGrpcMetadata(call.metadata);
    const correlationId = extracted.correlationId ?? randomUUID();
    const traceparent = extracted.traceContext?.traceparent;
    const requestLogger = withCorrelationContext(options.logger, {
      correlationId,
      ...(traceparent !== undefined ? { traceparent } : {}),
    });

    const responseMetadata = buildCorrelationMetadata(correlationId, traceparent);
    const context: RpcContext = {
      correlationId,
      ...(traceparent !== undefined ? { traceparent } : {}),
      logger: requestLogger,
    };

    void handler(call, context)
      .then((response) => {
        const durationSeconds = Number(process.hrtime.bigint() - startNs) / 1_000_000_000;
        options.metrics?.grpcServerHandlingSeconds.observe(
          {
            service: options.serviceName,
            method: options.methodName,
            code: String(GrpcStatus.OK),
          },
          durationSeconds
        );
        requestLogger.info(
          {
            rpcService: options.serviceName,
            rpcMethod: options.methodName,
            grpcCode: GrpcStatus.OK,
            durationMs: Math.round(durationSeconds * 1000),
          },
          'gRPC request completed'
        );
        call.sendMetadata(responseMetadata);
        callback(null, response);
      })
      .catch((error: unknown) => {
        const durationSeconds = Number(process.hrtime.bigint() - startNs) / 1_000_000_000;
        const serviceError = mapDomainErrorToGrpcError(error, correlationId, traceparent);
        options.metrics?.grpcServerHandlingSeconds.observe(
          {
            service: options.serviceName,
            method: options.methodName,
            code: String(serviceError.code),
          },
          durationSeconds
        );

        const logPayload = {
          rpcService: options.serviceName,
          rpcMethod: options.methodName,
          grpcCode: serviceError.code,
          errorCode: isDomainError(error) ? error.code : 'INTERNAL',
          durationMs: Math.round(durationSeconds * 1000),
        };

        if (serviceError.code === GrpcStatus.INTERNAL) {
          requestLogger.error({ ...logPayload, err: error }, 'gRPC request failed internally');
        } else {
          requestLogger.warn(
            { ...logPayload, errorMessage: serviceError.details },
            'gRPC request rejected'
          );
        }

        callback(serviceError);
      });
  };
}
