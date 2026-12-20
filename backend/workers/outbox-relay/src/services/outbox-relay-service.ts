import {
  DomainEventV1Schema,
  SQS_QUEUE_NAMES,
  getTargetQueuesForEvent,
  type DomainEventV1,
  type SqsQueueName,
} from '@orbit/contracts';
import type { ClaimedOutboxEvent } from '@orbit/db';
import type { PublishBatchResult, PublishMessageInput } from '@orbit/messaging';
import type { Logger } from '@orbit/observability';
import type { OutboxRelayConfig } from '../config/index.js';
import type { OutboxRelayRepository } from '../models/outbox-relay-repository.js';
import type { OutboxRelayMetrics } from '../utils/metrics.js';

export type DeadLetterReason = 'invalid_schema' | 'max_attempts_exceeded';

export interface OutboxBatchPublisher {
  publishBatch(
    messages: readonly PublishMessageInput[],
    options?: { readonly abortSignal?: AbortSignal }
  ): Promise<PublishBatchResult>;
}

export interface DeadLetterMessageInput {
  readonly id: string;
  readonly eventType: string;
  readonly aggregateType: string;
  readonly aggregateId: string;
  readonly attempts: number;
  readonly reason: DeadLetterReason;
  readonly errorDetail: string;
  readonly rawPayload: unknown;
  readonly createdAt: string;
}

export interface DeadLetterPublishResult {
  readonly succeededIds: readonly string[];
  readonly failedIds: readonly string[];
}

export interface DeadLetterPublisher {
  publishDeadLetters(
    messages: readonly DeadLetterMessageInput[],
    options?: { readonly abortSignal?: AbortSignal }
  ): Promise<DeadLetterPublishResult>;
}

export interface OutboxRelayCycleResult {
  readonly claimedCount: number;
  readonly publishedIds: readonly string[];
  readonly releasedIds: readonly string[];
  readonly deadLetteredIds: readonly string[];
}

export interface OutboxRelayServiceOptions {
  readonly config: Pick<
    OutboxRelayConfig,
    'workerId' | 'batchSize' | 'leaseSeconds' | 'maxAttempts'
  >;
  readonly repository: OutboxRelayRepository;
  readonly publisher: OutboxBatchPublisher;
  readonly deadLetterPublisher?: DeadLetterPublisher;
  readonly logger: Logger;
  readonly metrics: OutboxRelayMetrics;
  readonly now?: () => Date;
}

interface ValidatedBatchItem {
  readonly claimed: ClaimedOutboxEvent;
  readonly event: DomainEventV1;
  readonly targetQueues: readonly SqsQueueName[];
}

interface InvalidSchemaItem {
  readonly claimed: ClaimedOutboxEvent;
  readonly errorDetail: string;
}

function formatValidationIssues(
  issues: ReadonlyArray<{ readonly path: readonly PropertyKey[]; readonly message: string }>
): string {
  return issues
    .map((issue) => {
      const path = issue.path.map(String).join('.');
      return path.length > 0 ? `${path}: ${issue.message}` : issue.message;
    })
    .join('; ');
}

function extractTraceparent(payload: unknown): string | undefined {
  if (typeof payload !== 'object' || payload === null || !('traceparent' in payload)) {
    return undefined;
  }
  const value = payload.traceparent;
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function groupByTargetQueue(
  items: readonly ValidatedBatchItem[]
): Map<SqsQueueName, ValidatedBatchItem[]> {
  const grouped = new Map<SqsQueueName, ValidatedBatchItem[]>();

  for (const item of items) {
    for (const targetQueue of item.targetQueues) {
      const existing = grouped.get(targetQueue);
      if (existing !== undefined) {
        existing.push(item);
      } else {
        grouped.set(targetQueue, [item]);
      }
    }
  }

  return grouped;
}

/**
 * Claims outbox events, validates `DomainEventV1` envelopes, groups by target SQS priority queue,
 * marks only confirmed IDs published, releases leases on failure, and routes poison/exhausted
 * events to the `orbit-dead` dead-letter queue.
 */
export class OutboxRelayService {
  private readonly config: Pick<
    OutboxRelayConfig,
    'workerId' | 'batchSize' | 'leaseSeconds' | 'maxAttempts'
  >;
  private readonly repository: OutboxRelayRepository;
  private readonly publisher: OutboxBatchPublisher;
  private readonly deadLetterPublisher: DeadLetterPublisher | undefined;
  private readonly logger: Logger;
  private readonly metrics: OutboxRelayMetrics;
  private readonly now: () => Date;

  public constructor(options: OutboxRelayServiceOptions) {
    this.config = options.config;
    this.repository = options.repository;
    this.publisher = options.publisher;
    this.deadLetterPublisher = options.deadLetterPublisher;
    this.logger = options.logger;
    this.metrics = options.metrics;
    this.now = options.now ?? (() => new Date());
  }

  public async runOnce(abortSignal?: AbortSignal): Promise<OutboxRelayCycleResult> {
    const claimedEvents = await this.repository.claimBatch(
      this.config.workerId,
      this.config.batchSize,
      this.config.leaseSeconds
    );

    if (claimedEvents.length === 0) {
      this.metrics.outboxLagSeconds.set(0);
      return {
        claimedCount: 0,
        publishedIds: [],
        releasedIds: [],
        deadLetteredIds: [],
      };
    }

    this.metrics.eventsClaimedTotal.inc(claimedEvents.length);
    this.updateLagGauge(claimedEvents);

    const validItems: ValidatedBatchItem[] = [];
    const exhaustedValidItems: ValidatedBatchItem[] = [];
    const invalidItems: InvalidSchemaItem[] = [];

    for (const claimed of claimedEvents) {
      const parsed = DomainEventV1Schema.safeParse(claimed.payload);

      if (!parsed.success) {
        invalidItems.push({
          claimed,
          errorDetail: formatValidationIssues(parsed.error.issues),
        });
        continue;
      }

      if (claimed.attempts > this.config.maxAttempts) {
        exhaustedValidItems.push({
          claimed,
          event: parsed.data,
          targetQueues: [SQS_QUEUE_NAMES.DEAD_LETTER],
        });
        continue;
      }

      validItems.push({
        claimed,
        event: parsed.data,
        targetQueues: getTargetQueuesForEvent(parsed.data),
      });
    }

    const validByQueue = groupByTargetQueue(validItems);
    const requiredQueueCounts = new Map<string, number>();
    const succeededQueueCounts = new Map<string, number>();
    for (const item of validItems) {
      requiredQueueCounts.set(item.claimed.id, item.targetQueues.length);
      succeededQueueCounts.set(item.claimed.id, 0);
    }

    const publishedIds: string[] = [];
    const releasedIds: string[] = [];
    const deadLetteredIds: string[] = [];

    for (const [queue, items] of validByQueue) {
      const outcome = await this.publishQueueGroup(queue, items, abortSignal);
      for (const id of outcome.succeededIds) {
        succeededQueueCounts.set(id, (succeededQueueCounts.get(id) ?? 0) + 1);
      }
    }

    for (const item of validItems) {
      const id = item.claimed.id;
      const required = requiredQueueCounts.get(id) ?? 0;
      const succeeded = succeededQueueCounts.get(id) ?? 0;
      if (required > 0 && succeeded === required) {
        publishedIds.push(id);
      } else {
        releasedIds.push(id);
      }
    }

    if (publishedIds.length > 0) {
      await this.repository.markPublished(publishedIds, this.config.workerId, this.now());
    }

    if (exhaustedValidItems.length > 0) {
      const outcome = await this.publishExhaustedToDeadLetter(exhaustedValidItems, abortSignal);
      deadLetteredIds.push(...outcome.deadLetteredIds);
      releasedIds.push(...outcome.releasedIds);
    }

    if (invalidItems.length > 0) {
      const outcome = await this.handleInvalidSchemaItems(invalidItems, abortSignal);
      deadLetteredIds.push(...outcome.deadLetteredIds);
      releasedIds.push(...outcome.releasedIds);
    }

    if (releasedIds.length > 0) {
      await this.repository.releaseLease(releasedIds, this.config.workerId);
    }

    this.logger.info(
      {
        workerId: this.config.workerId,
        claimedCount: claimedEvents.length,
        publishedCount: publishedIds.length,
        releasedCount: releasedIds.length,
        deadLetteredCount: deadLetteredIds.length,
      },
      'Outbox relay cycle completed'
    );

    return {
      claimedCount: claimedEvents.length,
      publishedIds,
      releasedIds,
      deadLetteredIds,
    };
  }

  private updateLagGauge(claimedEvents: readonly ClaimedOutboxEvent[]): void {
    const oldestCreatedAtMs = claimedEvents.reduce(
      (oldest, event) => Math.min(oldest, event.createdAt.getTime()),
      Number.POSITIVE_INFINITY
    );
    const lagSeconds = Math.max(0, (this.now().getTime() - oldestCreatedAtMs) / 1000);
    this.metrics.outboxLagSeconds.set(lagSeconds);
  }

  private toPublishInputs(
    items: readonly ValidatedBatchItem[],
    targetQueue: SqsQueueName
  ): PublishMessageInput[] {
    return items.map((item) => {
      const traceparent = extractTraceparent(item.claimed.payload);
      return {
        id: item.claimed.id,
        event: item.event,
        correlationId: item.event.correlationId,
        targetQueue,
        ...(traceparent !== undefined ? { traceparent } : {}),
      };
    });
  }

  private async publishQueueGroup(
    queue: SqsQueueName,
    items: readonly ValidatedBatchItem[],
    abortSignal?: AbortSignal
  ): Promise<{ readonly succeededIds: string[]; readonly failedIds: string[] }> {
    const submittedIds = items.map((item) => item.claimed.id);

    try {
      const result = await this.publisher.publishBatch(
        this.toPublishInputs(items, queue),
        abortSignal !== undefined ? { abortSignal } : undefined
      );

      const confirmedSet = new Set(result.succeededIds);
      const succeededIds = submittedIds.filter((id) => confirmedSet.has(id));
      const failedIds = submittedIds.filter((id) => !confirmedSet.has(id));

      if (succeededIds.length > 0) {
        this.metrics.eventsPublishedTotal.inc({ queue }, succeededIds.length);
      }
      if (failedIds.length > 0) {
        this.metrics.eventsFailedTotal.inc({ queue }, failedIds.length);
        this.logger.warn(
          {
            workerId: this.config.workerId,
            queue,
            failedCount: failedIds.length,
            failures: result.failed.map((failure) => ({
              id: failure.id,
              code: failure.code,
              message: failure.message,
              senderFault: failure.senderFault,
            })),
          },
          'Partial SQS batch publish failure; releasing leases for retry'
        );
      }

      return { succeededIds, failedIds };
    } catch (error) {
      this.metrics.eventsFailedTotal.inc({ queue }, submittedIds.length);
      this.logger.error(
        {
          workerId: this.config.workerId,
          queue,
          failedCount: submittedIds.length,
          err: error,
        },
        'SQS batch publish threw unexpectedly; releasing leases for retry'
      );
      return { succeededIds: [], failedIds: submittedIds };
    }
  }

  private async publishExhaustedToDeadLetter(
    items: readonly ValidatedBatchItem[],
    abortSignal?: AbortSignal
  ): Promise<{ readonly deadLetteredIds: string[]; readonly releasedIds: string[] }> {
    const outcome = await this.publishQueueGroup(SQS_QUEUE_NAMES.DEAD_LETTER, items, abortSignal);

    if (outcome.succeededIds.length > 0) {
      await this.repository.moveToDeadLetter(
        outcome.succeededIds,
        this.config.workerId,
        'max_attempts_exceeded',
        this.now()
      );
      this.metrics.eventsDeadLetteredTotal.inc(
        { reason: 'max_attempts_exceeded' },
        outcome.succeededIds.length
      );
      this.logger.error(
        {
          workerId: this.config.workerId,
          queue: SQS_QUEUE_NAMES.DEAD_LETTER,
          eventIds: outcome.succeededIds,
          maxAttempts: this.config.maxAttempts,
        },
        'Moved exhausted outbox events to dead-letter queue'
      );
    }

    return {
      deadLetteredIds: outcome.succeededIds,
      releasedIds: outcome.failedIds,
    };
  }

  private async handleInvalidSchemaItems(
    items: readonly InvalidSchemaItem[],
    abortSignal?: AbortSignal
  ): Promise<{ readonly deadLetteredIds: string[]; readonly releasedIds: string[] }> {
    const allIds = items.map((item) => item.claimed.id);
    const deadLetterInputs: DeadLetterMessageInput[] = items.map((item) => ({
      id: item.claimed.id,
      eventType: item.claimed.eventType,
      aggregateType: item.claimed.aggregateType,
      aggregateId: item.claimed.aggregateId,
      attempts: item.claimed.attempts,
      reason: 'invalid_schema',
      errorDetail: item.errorDetail,
      rawPayload: item.claimed.payload,
      createdAt: item.claimed.createdAt.toISOString(),
    }));

    let confirmedIds: string[] = [];
    let failedIds: string[] = [];

    if (this.deadLetterPublisher !== undefined) {
      try {
        const result = await this.deadLetterPublisher.publishDeadLetters(
          deadLetterInputs,
          abortSignal !== undefined ? { abortSignal } : undefined
        );
        const confirmedSet = new Set(result.succeededIds);
        confirmedIds = allIds.filter((id) => confirmedSet.has(id));
        failedIds = allIds.filter((id) => !confirmedSet.has(id));
      } catch (error) {
        this.metrics.eventsFailedTotal.inc({ queue: SQS_QUEUE_NAMES.DEAD_LETTER }, allIds.length);
        this.logger.error(
          {
            workerId: this.config.workerId,
            queue: SQS_QUEUE_NAMES.DEAD_LETTER,
            eventIds: allIds,
            err: error,
          },
          'Failed to publish invalid outbox events to DLQ; releasing leases for retry'
        );
        return { deadLetteredIds: [], releasedIds: allIds };
      }
    } else {
      confirmedIds = allIds;
    }

    if (confirmedIds.length > 0) {
      const details = items
        .filter((item) => confirmedIds.includes(item.claimed.id))
        .map((item) => `${item.claimed.id}: ${item.errorDetail}`)
        .join(' | ');

      await this.repository.moveToDeadLetter(
        confirmedIds,
        this.config.workerId,
        `invalid_schema: ${details}`,
        this.now()
      );
      this.metrics.eventsDeadLetteredTotal.inc({ reason: 'invalid_schema' }, confirmedIds.length);
      this.logger.error(
        {
          workerId: this.config.workerId,
          queue: SQS_QUEUE_NAMES.DEAD_LETTER,
          deliveredToSqs: this.deadLetterPublisher !== undefined,
          events: items
            .filter((item) => confirmedIds.includes(item.claimed.id))
            .map((item) => ({
              id: item.claimed.id,
              eventType: item.claimed.eventType,
              aggregateType: item.claimed.aggregateType,
              aggregateId: item.claimed.aggregateId,
              attempts: item.claimed.attempts,
              errorDetail: item.errorDetail,
            })),
        },
        'Moved schema-invalid poison outbox events to dead-letter state'
      );
    }

    if (failedIds.length > 0) {
      this.metrics.eventsFailedTotal.inc({ queue: SQS_QUEUE_NAMES.DEAD_LETTER }, failedIds.length);
    }

    return {
      deadLetteredIds: confirmedIds,
      releasedIds: failedIds,
    };
  }
}
