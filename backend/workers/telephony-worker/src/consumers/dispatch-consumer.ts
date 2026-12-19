import { DomainError } from '@orbit/contracts';
import {
  SqsLongPollConsumer,
  type ConsumedMessageContext,
  type SqsConsumerClient,
  type VisibilityBackoffConfig,
} from '@orbit/messaging';
import { withCorrelationContext, type Logger } from '@orbit/observability';
import type { CallDispatcher } from '../services/call-dispatcher.js';

export interface CreateDispatchConsumerOptions {
  readonly client: SqsConsumerClient;
  readonly queueUrl: string;
  readonly dispatcher: CallDispatcher;
  readonly logger: Logger;
  readonly waitTimeSeconds?: number;
  readonly maxNumberOfMessages?: number;
  readonly visibilityTimeoutSeconds?: number;
  readonly backoff?: VisibilityBackoffConfig;
}

/**
 * Creates the SQS long-poll consumer for the `emergency-dispatch` queue.
 */
export function createDispatchConsumer(
  options: CreateDispatchConsumerOptions
): SqsLongPollConsumer {
  const { client, queueUrl, dispatcher, logger } = options;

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

      if (context.event.eventType !== 'dispatch.attempt_requested') {
        throw new DomainError({
          code: 'VALIDATION_ERROR',
          message: `Unexpected eventType "${context.event.eventType}" on emergency-dispatch queue`,
        });
      }

      const result = await dispatcher.dispatch(context.event);
      scopedLogger.info(
        {
          messageId: context.messageId,
          attemptId: result.attemptId,
          outcome: result.outcome,
          status: result.status,
        },
        'Processed dispatch.attempt_requested message'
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
        'SQS dispatch consumer error'
      );
    },
  });
}
