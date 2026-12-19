import { Gauge, createServiceMetrics, type ServiceMetrics } from '@orbit/observability';

export const OUTBOX_RELAY_SERVICE_NAME = 'outbox-relay';

export interface OutboxRelayMetrics {
  readonly serviceMetrics: ServiceMetrics;
  readonly eventsClaimedTotal: Gauge;
  readonly eventsPublishedTotal: Gauge<'queue'>;
  readonly eventsFailedTotal: Gauge<'queue'>;
  readonly eventsDeadLetteredTotal: Gauge<'reason'>;
  readonly pollErrorsTotal: Gauge;
  readonly outboxLagSeconds: Gauge;
  renderMetrics(): Promise<string>;
}

/**
 * Registers outbox relay Prometheus instruments on a shared `@orbit/observability` registry.
 *
 * Uses monotonic `Gauge` counters because `@orbit/observability` currently exports
 * `Gauge`, `Histogram`, and `Registry` without re-exporting `prom-client`'s `Counter`.
 */
export function createOutboxRelayMetrics(serviceMetrics?: ServiceMetrics): OutboxRelayMetrics {
  const base =
    serviceMetrics ??
    createServiceMetrics(OUTBOX_RELAY_SERVICE_NAME, { collectDefaultMetrics: false });

  const { registry } = base;

  const eventsClaimedTotal = new Gauge({
    name: 'outbox_relay_events_claimed_total',
    help: 'Total number of outbox events claimed by the relay worker',
    registers: [registry],
  });

  const eventsPublishedTotal = new Gauge<'queue'>({
    name: 'outbox_relay_events_published_total',
    help: 'Total number of outbox events confirmed published to SQS',
    labelNames: ['queue'],
    registers: [registry],
  });

  const eventsFailedTotal = new Gauge<'queue'>({
    name: 'outbox_relay_events_failed_total',
    help: 'Total number of outbox event publish attempts that failed and had leases released',
    labelNames: ['queue'],
    registers: [registry],
  });

  const eventsDeadLetteredTotal = new Gauge<'reason'>({
    name: 'outbox_relay_events_dead_lettered_total',
    help: 'Total number of outbox events moved to dead-letter handling',
    labelNames: ['reason'],
    registers: [registry],
  });

  const pollErrorsTotal = new Gauge({
    name: 'outbox_relay_poll_errors_total',
    help: 'Total number of unexpected errors thrown during outbox poll cycles',
    registers: [registry],
  });

  return {
    serviceMetrics: base,
    eventsClaimedTotal,
    eventsPublishedTotal,
    eventsFailedTotal,
    eventsDeadLetteredTotal,
    pollErrorsTotal,
    outboxLagSeconds: base.outboxLagSeconds,
    renderMetrics: () => base.renderMetrics(),
  };
}
