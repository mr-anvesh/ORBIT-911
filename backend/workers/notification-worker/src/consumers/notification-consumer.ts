import { DomainError, SQS_QUEUE_NAMES } from '@orbit/contracts';
import {
  SqsLongPollConsumer,
  type ConsumedMessageContext,
  type SqsConsumerClient,
  type VisibilityBackoffConfig,
} from '@orbit/messaging';
import { withCorrelationContext, type Logger } from '@orbit/observability';
import { isNotificationEvent, type NotificationRouter } from '../services/notification-router.js';

export interface CreateNotificationConsumerOptions {
  readonly client: SqsConsumerClient;
  readonly queueUrl: string;
  readonly router: NotificationRouter;
  readonly logger: Logger;
  readonly waitTimeSeconds?: number;
  readonly maxNumberOfMessages?: number;
  readonly visibilityTimeoutSeconds?: number;
  readonly backoff?: VisibilityBackoffConfig;
  readonly pollErrorBackoffMs?: number;
}

/**
 * Creates the SQS long-poll consumer for the `notification-send` queue.
 */
export function createNotificationConsumer(
  options: CreateNotificationConsumerOptions
): SqsLongPollConsumer {
  const { client, queueUrl, router, logger } = options;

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
    ...(options.pollErrorBackoffMs !== undefined
      ? { pollErrorBackoffMs: options.pollErrorBackoffMs }
      : {}),
    handler: async (context: ConsumedMessageContext) => {
      const scopedLogger = withCorrelationContext(logger, {
        correlationId: context.correlationId,
        ...(context.traceparent !== undefined ? { traceparent: context.traceparent } : {}),
      });

      if (!isNotificationEvent(context.event)) {
        throw new DomainError({
          code: 'VALIDATION_ERROR',
          message: `Unexpected eventType "${context.event.eventType}" on ${SQS_QUEUE_NAMES.NOTIFICATION_SEND} queue`,
        });
      }

      const result = await router.route(context.event);
      scopedLogger.info(
        {
          messageId: context.messageId,
          eventId: result.eventId,
          eventType: result.eventType,
          status: result.status,
          publishedChannels: result.publishedChannels,
          degraded: result.degraded,
        },
        'Processed notification-send message'
      );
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
        'SQS notification consumer error'
      );
    },
  });
}
