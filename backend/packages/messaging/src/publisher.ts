import {
  SendMessageBatchCommand,
  type MessageAttributeValue,
  type SendMessageBatchCommandOutput,
  type SendMessageBatchRequestEntry,
} from '@aws-sdk/client-sqs';
import {
  DomainError,
  DomainEventV1Schema,
  SQS_QUEUE_NAMES,
  getTargetQueueForEvent,
  type DomainEventV1,
  type SqsQueueName,
} from '@orbit/contracts';
import type { QueueUrlMap } from './client.js';

export const SQS_MAX_BATCH_SIZE = 10;
export const SQS_CORRELATION_ID_ATTRIBUTE = 'x-correlation-id';
export const SQS_TRACEPARENT_ATTRIBUTE = 'traceparent';

const SQS_BATCH_ID_REGEX = /^[A-Za-z0-9_-]{1,80}$/;
const SQS_MAX_DELAY_SECONDS = 900;

export interface SqsBatchSender {
  send(
    command: SendMessageBatchCommand,
    options?: { abortSignal?: AbortSignal }
  ): Promise<SendMessageBatchCommandOutput>;
}

export interface PublishMessageInput {
  readonly id: string;
  readonly event: DomainEventV1;
  readonly correlationId?: string;
  readonly traceparent?: string;
  readonly targetQueue?: SqsQueueName;
  readonly delaySeconds?: number;
}

export interface PublishBatchSuccess {
  readonly id: string;
  readonly queue: SqsQueueName;
  readonly messageId: string;
}

export interface PublishBatchFailure {
  readonly id: string;
  readonly queue: SqsQueueName;
  readonly code: string;
  readonly message: string;
  readonly senderFault: boolean;
}

export interface PublishBatchResult {
  readonly succeeded: readonly PublishBatchSuccess[];
  readonly failed: readonly PublishBatchFailure[];
  readonly succeededIds: readonly string[];
  readonly failedIds: readonly string[];
}

export interface SqsBatchPublisherOptions {
  readonly client: SqsBatchSender;
  readonly queueUrls: QueueUrlMap;
}

interface PreparedEntry {
  readonly queue: SqsQueueName;
  readonly entry: SendMessageBatchRequestEntry;
}

function buildMessageAttributes(
  correlationId: string,
  traceparent: string | undefined
): Record<string, MessageAttributeValue> {
  const attributes: Record<string, MessageAttributeValue> = {
    [SQS_CORRELATION_ID_ATTRIBUTE]: {
      DataType: 'String',
      StringValue: correlationId,
    },
  };

  if (traceparent !== undefined) {
    const trimmedTraceparent = traceparent.trim();
    if (trimmedTraceparent.length > 0) {
      attributes[SQS_TRACEPARENT_ATTRIBUTE] = {
        DataType: 'String',
        StringValue: trimmedTraceparent,
      };
    }
  }

  return attributes;
}

function chunkEntries<T>(items: readonly T[], chunkSize: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += chunkSize) {
    chunks.push(items.slice(i, i + chunkSize));
  }
  return chunks;
}

function extractErrorDetails(error: unknown): { readonly code: string; readonly message: string } {
  if (error instanceof Error) {
    return {
      code: error.name || 'SQS_SEND_ERROR',
      message: error.message || 'SQS SendMessageBatch failed',
    };
  }
  return {
    code: 'SQS_SEND_ERROR',
    message: String(error),
  };
}

/**
 * Publishes domain events to Amazon SQS / ElasticMQ in batches of up to 10 entries per queue,
 * propagating correlation and W3C traceparent attributes and reporting per-entry outcomes.
 */
export class SqsBatchPublisher {
  private readonly client: SqsBatchSender;
  private readonly queueUrls: QueueUrlMap;

  public constructor(options: SqsBatchPublisherOptions) {
    this.client = options.client;
    this.queueUrls = options.queueUrls;
  }

  public async publishBatch(
    messages: readonly PublishMessageInput[],
    options?: { readonly abortSignal?: AbortSignal }
  ): Promise<PublishBatchResult> {
    if (messages.length === 0) {
      return {
        succeeded: [],
        failed: [],
        succeededIds: [],
        failedIds: [],
      };
    }

    const seenIds = new Set<string>();
    const preparedByQueue = new Map<SqsQueueName, SendMessageBatchRequestEntry[]>();
    const succeeded: PublishBatchSuccess[] = [];
    const failed: PublishBatchFailure[] = [];

    for (const message of messages) {
      if (!SQS_BATCH_ID_REGEX.test(message.id)) {
        throw new DomainError({
          code: 'VALIDATION_ERROR',
          message: `Invalid SQS batch entry id "${message.id}": expected 1-80 [A-Za-z0-9_-] characters`,
        });
      }

      if (seenIds.has(message.id)) {
        throw new DomainError({
          code: 'VALIDATION_ERROR',
          message: `Duplicate SQS batch entry id "${message.id}"`,
        });
      }
      seenIds.add(message.id);

      if (message.delaySeconds !== undefined) {
        if (
          !Number.isInteger(message.delaySeconds) ||
          message.delaySeconds < 0 ||
          message.delaySeconds > SQS_MAX_DELAY_SECONDS
        ) {
          throw new DomainError({
            code: 'VALIDATION_ERROR',
            message: `Invalid delaySeconds for entry "${message.id}": expected integer 0..${SQS_MAX_DELAY_SECONDS}`,
          });
        }
      }

      const parsedEvent = DomainEventV1Schema.safeParse(message.event);
      if (!parsedEvent.success) {
        failed.push({
          id: message.id,
          queue: message.targetQueue ?? SQS_QUEUE_NAMES.DEAD_LETTER,
          code: 'INVALID_DOMAIN_EVENT',
          message: parsedEvent.error.issues.map((issue) => issue.message).join('; '),
          senderFault: true,
        });
        continue;
      }

      const event = parsedEvent.data;
      const queue = message.targetQueue ?? getTargetQueueForEvent(event);
      const correlationId = (message.correlationId ?? event.correlationId).trim();
      if (correlationId.length === 0) {
        throw new DomainError({
          code: 'VALIDATION_ERROR',
          message: `Correlation ID for entry "${message.id}" must be non-empty`,
        });
      }

      const prepared: PreparedEntry = {
        queue,
        entry: {
          Id: message.id,
          MessageBody: JSON.stringify(event),
          MessageAttributes: buildMessageAttributes(correlationId, message.traceparent),
          ...(message.delaySeconds !== undefined ? { DelaySeconds: message.delaySeconds } : {}),
        },
      };

      const existing = preparedByQueue.get(prepared.queue);
      if (existing !== undefined) {
        existing.push(prepared.entry);
      } else {
        preparedByQueue.set(prepared.queue, [prepared.entry]);
      }
    }

    for (const [queue, entries] of preparedByQueue) {
      const queueUrl = this.queueUrls[queue];
      const chunks = chunkEntries(entries, SQS_MAX_BATCH_SIZE);

      for (const chunk of chunks) {
        const command = new SendMessageBatchCommand({
          QueueUrl: queueUrl,
          Entries: chunk,
        });

        try {
          const response = await this.client.send(
            command,
            options?.abortSignal !== undefined ? { abortSignal: options.abortSignal } : undefined
          );

          const resolvedIds = new Set<string>();

          for (const entry of response.Successful ?? []) {
            if (entry.Id !== undefined) {
              resolvedIds.add(entry.Id);
              succeeded.push({
                id: entry.Id,
                queue,
                messageId: entry.MessageId ?? '',
              });
            }
          }

          for (const entry of response.Failed ?? []) {
            if (entry.Id !== undefined) {
              resolvedIds.add(entry.Id);
              failed.push({
                id: entry.Id,
                queue,
                code: entry.Code ?? 'SQS_BATCH_ENTRY_FAILED',
                message: entry.Message ?? 'SQS rejected batch entry',
                senderFault: entry.SenderFault ?? false,
              });
            }
          }

          for (const entry of chunk) {
            if (entry.Id !== undefined && !resolvedIds.has(entry.Id)) {
              failed.push({
                id: entry.Id,
                queue,
                code: 'MISSING_BATCH_RESULT',
                message: 'SQS SendMessageBatch response omitted entry outcome',
                senderFault: false,
              });
            }
          }
        } catch (error) {
          const details = extractErrorDetails(error);
          for (const entry of chunk) {
            if (entry.Id !== undefined) {
              failed.push({
                id: entry.Id,
                queue,
                code: details.code,
                message: details.message,
                senderFault: false,
              });
            }
          }
        }
      }
    }

    return {
      succeeded,
      failed,
      succeededIds: succeeded.map((entry) => entry.id),
      failedIds: failed.map((entry) => entry.id),
    };
  }
}
