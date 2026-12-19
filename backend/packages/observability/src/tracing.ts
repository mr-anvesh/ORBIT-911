import {
  context,
  createContextKey,
  createTraceState,
  isSpanContextValid,
  propagation,
  trace,
  type Context,
  type SpanContext,
  type TextMapGetter,
  type TextMapSetter,
} from '@opentelemetry/api';

export const TRACEPARENT_HEADER = 'traceparent';
export const TRACESTATE_HEADER = 'tracestate';
export const CORRELATION_ID_HEADER = 'x-correlation-id';

const CORRELATION_ID_CONTEXT_KEY = createContextKey('orbit.correlationId');

const TRACEPARENT_PATTERN = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

export interface ActiveTraceContext {
  readonly traceId: string;
  readonly spanId: string;
  readonly traceparent: string;
}

export type HttpHeaderValue = string | number | string[] | undefined;
export type HttpHeadersCarrier = Record<string, HttpHeaderValue>;

export type MetadataValue = string | Buffer;

export interface GrpcMetadataLike {
  get(key: string): MetadataValue[];
  set(key: string, value: MetadataValue): void;
  getMap?(): Record<string, MetadataValue>;
}

export type GrpcMetadataCarrier =
  | GrpcMetadataLike
  | Map<string, MetadataValue | MetadataValue[]>
  | Record<string, MetadataValue | MetadataValue[] | undefined>;

export interface ExtractedTraceContext {
  readonly context: Context;
  readonly correlationId: string | undefined;
  readonly traceContext: ActiveTraceContext | null;
}

export interface InjectTraceOptions {
  readonly context?: Context;
  readonly correlationId?: string;
}

function isGrpcMetadataLike(carrier: GrpcMetadataCarrier): carrier is GrpcMetadataLike {
  return (
    typeof carrier === 'object' &&
    carrier !== null &&
    !(carrier instanceof Map) &&
    'get' in carrier &&
    typeof carrier.get === 'function' &&
    'set' in carrier &&
    typeof carrier.set === 'function'
  );
}

function normalizeStringValue(raw: unknown): string | undefined {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (Buffer.isBuffer(raw)) {
    const trimmed = raw.toString('utf8').trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof raw === 'number') {
    return String(raw);
  }
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const normalized = normalizeStringValue(item);
      if (normalized !== undefined) {
        return normalized;
      }
    }
  }
  return undefined;
}

function findHeaderKeyCaseInsensitive(
  headers: HttpHeadersCarrier,
  targetKey: string
): string | undefined {
  const lowerTarget = targetKey.toLowerCase();
  if (lowerTarget in headers) {
    return lowerTarget;
  }
  return Object.keys(headers).find((key) => key.toLowerCase() === lowerTarget);
}

function readHttpHeader(headers: HttpHeadersCarrier, key: string): string | undefined {
  const matchingKey = findHeaderKeyCaseInsensitive(headers, key);
  return matchingKey !== undefined ? normalizeStringValue(headers[matchingKey]) : undefined;
}

function writeHttpHeader(headers: HttpHeadersCarrier, key: string, value: string): void {
  headers[key] = value;
}

function readGrpcMetadataValue(carrier: GrpcMetadataCarrier, key: string): string | undefined {
  const normalizedKey = key.toLowerCase();

  if (isGrpcMetadataLike(carrier)) {
    const direct = normalizeStringValue(carrier.get(normalizedKey));
    if (direct !== undefined) {
      return direct;
    }
    return key !== normalizedKey ? normalizeStringValue(carrier.get(key)) : undefined;
  }

  if (carrier instanceof Map) {
    const direct = normalizeStringValue(carrier.get(normalizedKey));
    if (direct !== undefined) {
      return direct;
    }
    for (const [entryKey, entryValue] of carrier.entries()) {
      if (entryKey.toLowerCase() === normalizedKey) {
        return normalizeStringValue(entryValue);
      }
    }
    return undefined;
  }

  const matchingKey = Object.keys(carrier).find(
    (entryKey) => entryKey.toLowerCase() === normalizedKey
  );
  return matchingKey !== undefined ? normalizeStringValue(carrier[matchingKey]) : undefined;
}

function writeGrpcMetadataValue(carrier: GrpcMetadataCarrier, key: string, value: string): void {
  const normalizedKey = key.toLowerCase();
  if (isGrpcMetadataLike(carrier) || carrier instanceof Map) {
    carrier.set(normalizedKey, value);
    return;
  }
  carrier[normalizedKey] = value;
}

const httpHeadersGetter: TextMapGetter<HttpHeadersCarrier> = {
  keys(carrier) {
    return Object.keys(carrier);
  },
  get(carrier, key) {
    return readHttpHeader(carrier, key);
  },
};

const httpHeadersSetter: TextMapSetter<HttpHeadersCarrier> = {
  set(carrier, key, value) {
    carrier[key] = value;
  },
};

const grpcMetadataGetter: TextMapGetter<GrpcMetadataCarrier> = {
  keys(carrier) {
    if (isGrpcMetadataLike(carrier)) {
      return carrier.getMap
        ? Object.keys(carrier.getMap())
        : [TRACEPARENT_HEADER, TRACESTATE_HEADER, CORRELATION_ID_HEADER];
    }
    if (carrier instanceof Map) {
      return Array.from(carrier.keys());
    }
    return Object.keys(carrier);
  },
  get(carrier, key) {
    return readGrpcMetadataValue(carrier, key);
  },
};

const grpcMetadataSetter: TextMapSetter<GrpcMetadataCarrier> = {
  set(carrier, key, value) {
    writeGrpcMetadataValue(carrier, key, value);
  },
};

/**
 * Format an OpenTelemetry SpanContext as a W3C traceparent header value.
 */
export function formatTraceparent(
  spanContext: Pick<SpanContext, 'traceId' | 'spanId' | 'traceFlags'>
): string {
  const flagsHex = (spanContext.traceFlags & 0xff).toString(16).padStart(2, '0');
  return `00-${spanContext.traceId}-${spanContext.spanId}-${flagsHex}`;
}

/**
 * Parse a W3C traceparent header into an OpenTelemetry SpanContext, returning null if malformed.
 */
export function parseTraceparent(traceparent: string, tracestate?: string): SpanContext | null {
  const match = TRACEPARENT_PATTERN.exec(traceparent.trim());
  if (!match) {
    return null;
  }

  const [, version, traceId, spanId, traceFlagsHex] = match;
  if (
    version === undefined ||
    version === 'ff' ||
    traceId === undefined ||
    spanId === undefined ||
    traceFlagsHex === undefined
  ) {
    return null;
  }

  const spanContext: SpanContext = {
    traceId,
    spanId,
    traceFlags: Number.parseInt(traceFlagsHex, 16),
    isRemote: true,
    ...(tracestate !== undefined && tracestate.trim().length > 0
      ? { traceState: createTraceState(tracestate) }
      : {}),
  };

  return isSpanContextValid(spanContext) ? spanContext : null;
}

/**
 * Return the active OpenTelemetry trace identifiers and W3C traceparent, or null if none is active.
 */
export function getActiveTraceContext(ctx: Context = context.active()): ActiveTraceContext | null {
  const spanContext = trace.getSpanContext(ctx);
  if (spanContext === undefined || !isSpanContextValid(spanContext)) {
    return null;
  }

  return {
    traceId: spanContext.traceId,
    spanId: spanContext.spanId,
    traceparent: formatTraceparent(spanContext),
  };
}

/**
 * Store a correlation ID on an OpenTelemetry Context.
 */
export function withCorrelationId(ctx: Context, correlationId: string): Context {
  return ctx.setValue(CORRELATION_ID_CONTEXT_KEY, correlationId);
}

/**
 * Retrieve the correlation ID stored on an OpenTelemetry Context, if present.
 */
export function getCorrelationId(ctx: Context = context.active()): string | undefined {
  const value = ctx.getValue(CORRELATION_ID_CONTEXT_KEY);
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function finalizeExtractedContext(
  extractedCtx: Context,
  rawTraceparent: string | undefined,
  rawTracestate: string | undefined,
  correlationId: string | undefined
): ExtractedTraceContext {
  let nextContext = extractedCtx;

  if (getActiveTraceContext(nextContext) === null && rawTraceparent !== undefined) {
    const parsedSpanContext = parseTraceparent(rawTraceparent, rawTracestate);
    if (parsedSpanContext !== null) {
      nextContext = trace.setSpanContext(nextContext, parsedSpanContext);
    }
  }

  if (correlationId !== undefined) {
    nextContext = withCorrelationId(nextContext, correlationId);
  }

  return {
    context: nextContext,
    correlationId,
    traceContext: getActiveTraceContext(nextContext),
  };
}

/**
 * Extract W3C traceparent and x-correlation-id from HTTP headers into an OpenTelemetry Context.
 */
export function extractTraceFromHttpHeaders(
  headers: HttpHeadersCarrier,
  baseContext: Context = context.active()
): ExtractedTraceContext {
  const extractedCtx = propagation.extract(baseContext, headers, httpHeadersGetter);
  const rawTraceparent = readHttpHeader(headers, TRACEPARENT_HEADER);
  const rawTracestate = readHttpHeader(headers, TRACESTATE_HEADER);
  const correlationId = readHttpHeader(headers, CORRELATION_ID_HEADER);

  return finalizeExtractedContext(extractedCtx, rawTraceparent, rawTracestate, correlationId);
}

/**
 * Inject active W3C traceparent and x-correlation-id into an HTTP headers carrier.
 */
export function injectTraceToHttpHeaders<T extends HttpHeadersCarrier>(
  headers: T,
  options: InjectTraceOptions = {}
): T {
  const ctx = options.context ?? context.active();
  propagation.inject(ctx, headers, httpHeadersSetter);

  const activeTrace = getActiveTraceContext(ctx);
  if (activeTrace !== null && readHttpHeader(headers, TRACEPARENT_HEADER) === undefined) {
    writeHttpHeader(headers, TRACEPARENT_HEADER, activeTrace.traceparent);
  }

  const correlationId = options.correlationId ?? getCorrelationId(ctx);
  if (correlationId !== undefined && correlationId.length > 0) {
    writeHttpHeader(headers, CORRELATION_ID_HEADER, correlationId);
  }

  return headers;
}

/**
 * Extract W3C traceparent and x-correlation-id from @grpc/grpc-js-style metadata into an OpenTelemetry Context.
 */
export function extractTraceFromGrpcMetadata(
  metadata: GrpcMetadataCarrier,
  baseContext: Context = context.active()
): ExtractedTraceContext {
  const extractedCtx = propagation.extract(baseContext, metadata, grpcMetadataGetter);
  const rawTraceparent = readGrpcMetadataValue(metadata, TRACEPARENT_HEADER);
  const rawTracestate = readGrpcMetadataValue(metadata, TRACESTATE_HEADER);
  const correlationId = readGrpcMetadataValue(metadata, CORRELATION_ID_HEADER);

  return finalizeExtractedContext(extractedCtx, rawTraceparent, rawTracestate, correlationId);
}

/**
 * Inject active W3C traceparent and x-correlation-id into @grpc/grpc-js-style metadata.
 */
export function injectTraceToGrpcMetadata<T extends GrpcMetadataCarrier>(
  metadata: T,
  options: InjectTraceOptions = {}
): T {
  const ctx = options.context ?? context.active();
  propagation.inject(ctx, metadata, grpcMetadataSetter);

  const activeTrace = getActiveTraceContext(ctx);
  if (activeTrace !== null && readGrpcMetadataValue(metadata, TRACEPARENT_HEADER) === undefined) {
    writeGrpcMetadataValue(metadata, TRACEPARENT_HEADER, activeTrace.traceparent);
  }

  const correlationId = options.correlationId ?? getCorrelationId(ctx);
  if (correlationId !== undefined && correlationId.length > 0) {
    writeGrpcMetadataValue(metadata, CORRELATION_ID_HEADER, correlationId);
  }

  return metadata;
}
