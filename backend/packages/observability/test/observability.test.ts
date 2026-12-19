import { AsyncLocalStorage } from 'node:async_hooks';
import { Writable } from 'node:stream';
import {
  ROOT_CONTEXT,
  TraceFlags,
  context,
  trace,
  type Context,
  type ContextManager,
} from '@opentelemetry/api';
import { describe, expect, it } from 'vitest';
import {
  CIRCUIT_BREAKER_STATES,
  CORRELATION_ID_HEADER,
  REDACTION_CENSOR,
  TRACEPARENT_HEADER,
  createLogger,
  createMetricsRegistry,
  createServiceMetrics,
  extractTraceFromGrpcMetadata,
  extractTraceFromHttpHeaders,
  formatTraceparent,
  getActiveTraceContext,
  getCorrelationId,
  injectTraceToGrpcMetadata,
  injectTraceToHttpHeaders,
  parseTraceparent,
  withCorrelationContext,
  type GrpcMetadataLike,
  type MetadataValue,
} from '../src/index.js';

function createMemoryStream(): {
  readonly stream: Writable;
  readonly lines: () => Record<string, unknown>[];
  readonly rawText: () => string;
} {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
      callback();
    },
  });

  return {
    stream,
    rawText: () => chunks.join(''),
    lines: () =>
      chunks
        .join('')
        .trim()
        .split('\n')
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

function createFakeGrpcMetadata(initial: Record<string, MetadataValue[]> = {}): GrpcMetadataLike {
  const store = new Map<string, MetadataValue[]>();
  for (const [key, values] of Object.entries(initial)) {
    store.set(key.toLowerCase(), values);
  }

  return {
    get(key: string): MetadataValue[] {
      return store.get(key.toLowerCase()) ?? [];
    },
    set(key: string, value: MetadataValue): void {
      store.set(key.toLowerCase(), [value]);
    },
    getMap(): Record<string, MetadataValue> {
      const out: Record<string, MetadataValue> = {};
      for (const [key, values] of store.entries()) {
        const first = values[0];
        if (first !== undefined) {
          out[key] = first;
        }
      }
      return out;
    },
  };
}

describe('@orbit/observability logger', () => {
  it('writes structured JSON and redacts top-level and nested PII fields', () => {
    const { stream, lines, rawText } = createMemoryStream();
    const logger = createLogger({
      service: 'intake-service',
      level: 'info',
      destination: stream,
    });

    const secrets = [
      '+14155550199',
      '+14155550100',
      '+14155550111',
      '+14155550122',
      'My home address is 742 Evergreen Terrace and I am bleeding',
      'super-secret-password',
      'admin-pw-123',
      'admin_pw_456',
      'rt_secret_token',
      'at_secret_token',
      'Bearer top-secret-jwt',
      'orbit_admin_jwt=secret_cookie',
    ] as const;

    logger.info(
      {
        incidentId: 'inc_123',
        callerPhone: secrets[0],
        caller_phone: secrets[1],
        phoneNumber: secrets[2],
        phone_number: secrets[3],
        transcript: secrets[4],
        password: secrets[5],
        adminPassword: secrets[6],
        admin_password: secrets[7],
        refreshToken: secrets[8],
        accessToken: secrets[9],
        authorization: secrets[10],
        cookie: secrets[11],
        headers: {
          authorization: secrets[10],
          cookie: secrets[11],
          'x-request-id': 'req_keep_me',
        },
        payload: {
          callerPhone: secrets[0],
          caller_phone: secrets[1],
          phoneNumber: secrets[2],
          transcript: secrets[4],
          password: secrets[5],
          authorization: secrets[10],
          cookie: secrets[11],
          severity: 'high',
        },
      },
      'received intake call'
    );

    const outputText = rawText();
    for (const secret of secrets) {
      expect(outputText).not.toContain(secret);
    }

    const [entry] = lines();
    expect(entry).toBeDefined();
    expect(entry?.['service']).toBe('intake-service');
    expect(entry?.['incidentId']).toBe('inc_123');
    expect(entry?.['msg']).toBe('received intake call');
    expect(entry?.['callerPhone']).toBe(REDACTION_CENSOR);
    expect(entry?.['caller_phone']).toBe(REDACTION_CENSOR);
    expect(entry?.['phoneNumber']).toBe(REDACTION_CENSOR);
    expect(entry?.['phone_number']).toBe(REDACTION_CENSOR);
    expect(entry?.['transcript']).toBe(REDACTION_CENSOR);
    expect(entry?.['password']).toBe(REDACTION_CENSOR);
    expect(entry?.['adminPassword']).toBe(REDACTION_CENSOR);
    expect(entry?.['admin_password']).toBe(REDACTION_CENSOR);
    expect(entry?.['refreshToken']).toBe(REDACTION_CENSOR);
    expect(entry?.['accessToken']).toBe(REDACTION_CENSOR);
    expect(entry?.['authorization']).toBe(REDACTION_CENSOR);
    expect(entry?.['cookie']).toBe(REDACTION_CENSOR);

    const headers = entry?.['headers'] as Record<string, unknown>;
    expect(headers['authorization']).toBe(REDACTION_CENSOR);
    expect(headers['cookie']).toBe(REDACTION_CENSOR);
    expect(headers['x-request-id']).toBe('req_keep_me');

    const payload = entry?.['payload'] as Record<string, unknown>;
    expect(payload['callerPhone']).toBe(REDACTION_CENSOR);
    expect(payload['caller_phone']).toBe(REDACTION_CENSOR);
    expect(payload['phoneNumber']).toBe(REDACTION_CENSOR);
    expect(payload['transcript']).toBe(REDACTION_CENSOR);
    expect(payload['password']).toBe(REDACTION_CENSOR);
    expect(payload['authorization']).toBe(REDACTION_CENSOR);
    expect(payload['cookie']).toBe(REDACTION_CENSOR);
    expect(payload['severity']).toBe('high');
  });

  it('attaches correlationId, traceparent, and requestId via child logger', () => {
    const { stream, lines, rawText } = createMemoryStream();
    const logger = createLogger({
      service: 'dispatch-service',
      destination: stream,
    });

    const child = withCorrelationContext(logger, {
      correlationId: 'corr-abc-123',
      traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      requestId: 'req-999',
    });

    child.info({ callerPhone: '+15550001111', unitId: 'unit-7' }, 'dispatched unit');

    expect(rawText()).not.toContain('+15550001111');
    const [entry] = lines();
    expect(entry?.['service']).toBe('dispatch-service');
    expect(entry?.['correlationId']).toBe('corr-abc-123');
    expect(entry?.['traceparent']).toBe('00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01');
    expect(entry?.['requestId']).toBe('req-999');
    expect(entry?.['unitId']).toBe('unit-7');
    expect(entry?.['callerPhone']).toBe(REDACTION_CENSOR);
  });
});

describe('@orbit/observability tracing', () => {
  const sampleTraceId = '4bf92f3577b34da6a3ce929d0e0e4736';
  const sampleSpanId = '00f067aa0ba902b7';
  const sampleTraceparent = `00-${sampleTraceId}-${sampleSpanId}-01`;

  it('returns null when no active trace context is bound', () => {
    expect(getActiveTraceContext()).toBeNull();
  });

  it('parses and formats W3C traceparent headers', () => {
    const parsed = parseTraceparent(sampleTraceparent);
    expect(parsed).not.toBeNull();
    expect(parsed?.traceId).toBe(sampleTraceId);
    expect(parsed?.spanId).toBe(sampleSpanId);
    expect(parsed?.traceFlags).toBe(TraceFlags.SAMPLED);

    if (parsed !== null) {
      expect(formatTraceparent(parsed)).toBe(sampleTraceparent);
    }

    expect(parseTraceparent('invalid-header')).toBeNull();
    expect(parseTraceparent('ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01')).toBeNull();
    expect(parseTraceparent('00-00000000000000000000000000000000-00f067aa0ba902b7-01')).toBeNull();
  });

  it('extracts and injects traceparent and x-correlation-id over HTTP headers', () => {
    const extracted = extractTraceFromHttpHeaders({
      Traceparent: sampleTraceparent,
      'X-Correlation-Id': 'corr-http-42',
    });

    expect(extracted.correlationId).toBe('corr-http-42');
    expect(extracted.traceContext).toEqual({
      traceId: sampleTraceId,
      spanId: sampleSpanId,
      traceparent: sampleTraceparent,
    });
    expect(getActiveTraceContext(extracted.context)).toEqual({
      traceId: sampleTraceId,
      spanId: sampleSpanId,
      traceparent: sampleTraceparent,
    });
    expect(getCorrelationId(extracted.context)).toBe('corr-http-42');

    const outgoingHeaders: Record<string, string | undefined> = {};
    injectTraceToHttpHeaders(outgoingHeaders, { context: extracted.context });
    expect(outgoingHeaders[TRACEPARENT_HEADER]).toBe(sampleTraceparent);
    expect(outgoingHeaders[CORRELATION_ID_HEADER]).toBe('corr-http-42');

    const als = new AsyncLocalStorage<Context>();
    const contextManager: ContextManager = {
      active: () => als.getStore() ?? ROOT_CONTEXT,
      with: (ctx, fn, thisArg, ...args) => als.run(ctx, () => fn.apply(thisArg, args)),
      bind: (_ctx, target) => target,
      enable() {
        return this;
      },
      disable() {
        return this;
      },
    };
    context.setGlobalContextManager(contextManager);
    try {
      context.with(extracted.context, () => {
        expect(getActiveTraceContext()).toEqual({
          traceId: sampleTraceId,
          spanId: sampleSpanId,
          traceparent: sampleTraceparent,
        });
        expect(getCorrelationId()).toBe('corr-http-42');
      });
    } finally {
      context.disable();
    }
  });

  it('extracts and injects traceparent and x-correlation-id across gRPC metadata maps', () => {
    const incomingMetadata = createFakeGrpcMetadata({
      traceparent: [Buffer.from(sampleTraceparent, 'utf8')],
      'x-correlation-id': ['corr-grpc-88'],
    });

    const extracted = extractTraceFromGrpcMetadata(incomingMetadata);
    expect(extracted.correlationId).toBe('corr-grpc-88');
    expect(extracted.traceContext).toEqual({
      traceId: sampleTraceId,
      spanId: sampleSpanId,
      traceparent: sampleTraceparent,
    });

    const outgoingMetadata = createFakeGrpcMetadata();
    injectTraceToGrpcMetadata(outgoingMetadata, { context: extracted.context });
    expect(outgoingMetadata.get(TRACEPARENT_HEADER)).toEqual([sampleTraceparent]);
    expect(outgoingMetadata.get(CORRELATION_ID_HEADER)).toEqual(['corr-grpc-88']);

    const explicitCtx = trace.setSpanContext(context.active(), {
      traceId: sampleTraceId,
      spanId: sampleSpanId,
      traceFlags: TraceFlags.NONE,
      isRemote: false,
    });
    const plainMetadataMap: Record<string, string | undefined> = {};
    injectTraceToGrpcMetadata(plainMetadataMap, {
      context: explicitCtx,
      correlationId: 'corr-explicit-1',
    });
    expect(plainMetadataMap[TRACEPARENT_HEADER]).toBe(`00-${sampleTraceId}-${sampleSpanId}-00`);
    expect(plainMetadataMap[CORRELATION_ID_HEADER]).toBe('corr-explicit-1');
  });
});

describe('@orbit/observability metrics', () => {
  it('supports optional default Node metrics on isolated registries', async () => {
    const withoutDefaults = createMetricsRegistry({ collectDefaultMetrics: false });
    const withDefaults = createMetricsRegistry({ collectDefaultMetrics: true });

    expect((await withoutDefaults.metrics()).trim()).toBe('');
    const defaultText = await withDefaults.metrics();
    expect(defaultText).toContain('process_cpu_');
    expect(defaultText).toContain('nodejs_version_info');
  });

  it('exposes service HTTP, gRPC, outbox, and circuit breaker metrics in Prometheus text format', async () => {
    const metrics = createServiceMetrics('incident-service');

    metrics.httpRequestDurationSeconds.observe(
      { method: 'GET', route: '/v1/incidents', status_code: '200' },
      0.042
    );
    metrics.grpcServerHandlingSeconds.observe(
      { service: 'IncidentService', method: 'ListIncidents', code: 'OK' },
      0.015
    );
    metrics.outboxLagSeconds.set(1.25);
    metrics.circuitBreakerState.set({ provider: 'gemini' }, CIRCUIT_BREAKER_STATES.open);

    const rendered = await metrics.renderMetrics();

    expect(metrics.contentType).toContain('text/plain');
    expect(rendered).toContain('# TYPE http_request_duration_seconds histogram');
    expect(rendered).toContain(
      'http_request_duration_seconds_count{service="incident-service",method="GET",route="/v1/incidents",status_code="200"} 1'
    );
    expect(rendered).toContain('# TYPE grpc_server_handling_seconds histogram');
    expect(rendered).toContain(
      'grpc_server_handling_seconds_count{service="IncidentService",method="ListIncidents",code="OK"} 1'
    );
    expect(rendered).toContain('# TYPE outbox_lag_seconds gauge');
    expect(rendered).toContain('outbox_lag_seconds{service="incident-service"} 1.25');
    expect(rendered).toContain('# TYPE circuit_breaker_state gauge');
    expect(rendered).toContain(
      'circuit_breaker_state{provider="gemini",service="incident-service"} 2'
    );
    expect(rendered).toContain('nodejs_version_info{');
  });
});
