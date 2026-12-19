import { Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';

export const DEFAULT_LATENCY_BUCKETS_SECONDS = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
] as const;

export const CIRCUIT_BREAKER_STATES = {
  closed: 0,
  half_open: 1,
  open: 2,
} as const;

export type CircuitBreakerStateName = keyof typeof CIRCUIT_BREAKER_STATES;

export interface CreateMetricsRegistryOptions {
  readonly collectDefaultMetrics?: boolean;
  readonly defaultLabels?: Record<string, string>;
  readonly prefix?: string;
}

/**
 * Create an isolated Prometheus Registry with optional Node.js default metrics.
 */
export function createMetricsRegistry(options: CreateMetricsRegistryOptions = {}): Registry {
  const registry = new Registry();

  if (options.defaultLabels !== undefined) {
    registry.setDefaultLabels(options.defaultLabels);
  }

  if (options.collectDefaultMetrics === true) {
    collectDefaultMetrics({
      register: registry,
      ...(options.prefix !== undefined ? { prefix: options.prefix } : {}),
    });
  }

  return registry;
}

export interface CreateServiceMetricsOptions {
  readonly collectDefaultMetrics?: boolean;
  readonly registry?: Registry;
  readonly prefix?: string;
}

export interface ServiceMetrics {
  readonly serviceName: string;
  readonly registry: Registry;
  readonly contentType: string;
  readonly httpRequestDurationSeconds: Histogram<'method' | 'route' | 'status_code'>;
  readonly grpcServerHandlingSeconds: Histogram<'service' | 'method' | 'code'>;
  readonly outboxLagSeconds: Gauge;
  readonly circuitBreakerState: Gauge<'provider'>;
  renderMetrics(): Promise<string>;
}

/**
 * Create the standard Prometheus metric instruments and text exporter for an ORBIT service.
 */
export function createServiceMetrics(
  serviceName: string,
  options: CreateServiceMetricsOptions = {}
): ServiceMetrics {
  const registry =
    options.registry ??
    createMetricsRegistry({
      collectDefaultMetrics: options.collectDefaultMetrics ?? true,
      defaultLabels: { service: serviceName },
      ...(options.prefix !== undefined ? { prefix: options.prefix } : {}),
    });

  const httpRequestDurationSeconds = new Histogram<'method' | 'route' | 'status_code'>({
    name: 'http_request_duration_seconds',
    help: 'Duration of HTTP requests in seconds',
    labelNames: ['method', 'route', 'status_code'],
    buckets: [...DEFAULT_LATENCY_BUCKETS_SECONDS],
    registers: [registry],
  });

  const grpcServerHandlingSeconds = new Histogram<'service' | 'method' | 'code'>({
    name: 'grpc_server_handling_seconds',
    help: 'Duration of gRPC server calls in seconds',
    labelNames: ['service', 'method', 'code'],
    buckets: [...DEFAULT_LATENCY_BUCKETS_SECONDS],
    registers: [registry],
  });

  const outboxLagSeconds = new Gauge({
    name: 'outbox_lag_seconds',
    help: 'Age in seconds of the oldest pending outbox event',
    registers: [registry],
  });

  const circuitBreakerState = new Gauge<'provider'>({
    name: 'circuit_breaker_state',
    help: 'Circuit breaker state (0=closed, 1=half_open, 2=open)',
    labelNames: ['provider'],
    registers: [registry],
  });

  return {
    serviceName,
    registry,
    contentType: registry.contentType,
    httpRequestDurationSeconds,
    grpcServerHandlingSeconds,
    outboxLagSeconds,
    circuitBreakerState,
    renderMetrics: () => registry.metrics(),
  };
}

export { Gauge, Histogram, Registry };
