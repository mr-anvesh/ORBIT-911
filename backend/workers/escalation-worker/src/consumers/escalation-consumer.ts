import { DomainError } from '@orbit/contracts';
import {
  SqsLongPollConsumer,
  type ConsumedMessageContext,
  type SqsConsumerClient,
  type VisibilityBackoffConfig,
} from '@orbit/messaging';
import { withCorrelationContext, type Logger } from '@orbit/observability';
import {
  DispatchEscalationRequestedEventV1Schema,
  type DispatchEscalationRequestedEventV1,
} from '../utils/escalation-event.js';
import type { EscalationNotificationPublisher } from './escalation-publisher.js';

export type EscalationConsumerHook = (
  event: DispatchEscalationRequestedEventV1,
  context: ConsumedMessageContext
) => Promise<void> | void;

export interface CreateEscalationConsumerOptions {
  readonly client: SqsConsumerClient;
  readonly queueUrl: string;
  readonly logger: Logger;
  readonly notificationPublisher?: EscalationNotificationPublisher;
  readonly onEscalation?: EscalationConsumerHook;
  readonly waitTimeSeconds?: number;
  readonly maxNumberOfMessages?: number;
  readonly visibilityTimeoutSeconds?: number;
  readonly backoff?: VisibilityBackoffConfig;
}

/**
 * Creates the SQS long-poll consumer for the `emergency-escalation` queue,
 * validating `DispatchEscalationRequestedEventV1` payloads, forwarding alerts
 * to an optional notification publisher/hook, and emitting structured logs.
 */
export function createEscalationConsumer(
  options: CreateEscalationConsumerOptions
): SqsLongPollConsumer {
  const { client, queueUrl, logger, notificationPublisher, onEscalation } = options;

  return new SqsLongPollConsumer({
    client,
    queueUrl,
    ...(options.waitTimeSeconds !== undefined ? { waitTimeSeconds: options.waitTimeSeconds } : {}),
    ...(options.maxNumberOfMessages !== undefined
      ? { maxNumberOfMessages: options.maxNumberOfMessages }
      : {}),
    ...(options.visibilityTimeoutSeconds !== undefined
      ? { visibilityTimeoutSeconds: options.visibilityTimeoutSeconds }
      : {}),
    ...(options.backoff !== undefined ? { backoff: options.backoff } : {}),
    handler: async (context: ConsumedMessageContext) => {
      const scopedLogger = withCorrelationContext(logger, {
        correlationId: context.correlationId,
        ...(context.traceparent !== undefined ? { traceparent: context.traceparent } : {}),
      });

      const parsed = DispatchEscalationRequestedEventV1Schema.safeParse(context.event);
      if (!parsed.success) {
        throw new DomainError({
          code: 'VALIDATION_ERROR',
          message: `Unexpected or invalid eventType "${context.event.eventType}" on emergency-escalation queue`,
          cause: parsed.error,
        });
      }

      const event = parsed.data;
      if (notificationPublisher !== undefined) {
        await notificationPublisher.publishNotification(event, {
          correlationId: context.correlationId,
          ...(context.traceparent !== undefined ? { traceparent: context.traceparent } : {}),
        });
      }

      if (onEscalation !== undefined) {
        await onEscalation(event, context);
      }

      const logFields = {
        messageId: context.messageId,
        eventId: event.eventId,
        incidentId: event.payload.incidentId,
        assignmentId: event.payload.assignmentId,
        attemptId: event.payload.attemptId,
        responderId: event.payload.responderId,
        unitId: event.payload.unitId,
        serviceType: event.payload.serviceType,
        reason: event.payload.reason,
        attemptCount: event.payload.attemptCount,
        previousAttemptStatus: event.payload.previousAttemptStatus,
        nextAttemptStatus: event.payload.nextAttemptStatus,
        assignmentReleased: event.payload.assignmentReleased,
        supervisorAttentionRequired: event.payload.supervisorAttentionRequired,
        notificationPublished: notificationPublisher !== undefined,
        deadlineAt: event.payload.deadlineAt,
        escalatedAt: event.payload.escalatedAt,
      };

      if (event.payload.supervisorAttentionRequired) {
        scopedLogger.warn(logFields, 'Supervisor attention required for dispatch escalation');
      } else {
        scopedLogger.info(logFields, 'Processed dispatch.escalation_requested notification');
      }
    },
    onError: (error, errorContext) => {
      logger.error(
        {
          err: error,
          queueUrl: errorContext.queueUrl,
          messageId: errorContext.messageId,
          receiveCount: errorContext.receiveCount,
          reason: errorContext.reason,
        },
        'SQS escalation consumer error'
      );
    },
  });
}
