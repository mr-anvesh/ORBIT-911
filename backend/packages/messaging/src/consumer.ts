import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  ReceiveMessageCommand,
  type ChangeMessageVisibilityCommandOutput,
  type DeleteMessageCommandOutput,
  type Message,
  type ReceiveMessageCommandOutput,
} from '@aws-sdk/client-sqs';
import { DomainError, DomainEventV1Schema, type DomainEventV1 } from '@orbit/contracts';
import { assertHttpUrl } from './client.js';
import { SQS_CORRELATION_ID_ATTRIBUTE, SQS_TRACEPARENT_ATTRIBUTE } from './publisher.js';

export const SQS_LONG_POLL_WAIT_SECONDS = 20;
export const SQS_MAX_RECEIVE_MESSAGES = 10;
export const SQS_MIN_VISIBILITY_TIMEOUT_SECONDS = 0;
export const SQS_MAX_VISIBILITY_TIMEOUT_SECONDS = 43_200;

export const DEFAULT_BACKOFF_BASE_SECONDS = 5;
export const DEFAULT_BACKOFF_MAX_SECONDS = 900;
export const DEFAULT_JITTER_RATIO = 0.5;
const DEFAULT_POLL_ERROR_BACKOFF_MS = 1_000;

export interface SqsConsumerClient {
  send(
    command: ReceiveMessageCommand,
    options?: { abortSignal?: AbortSignal }
  ): Promise<ReceiveMessageCommandOutput>;
  send(
    command: DeleteMessageCommand,
    options?: { abortSignal?: AbortSignal }
  ): Promise<DeleteMessageCommandOutput>;
  send(
    command: ChangeMessageVisibilityCommand,
    options?: { abortSignal?: AbortSignal }
  ): Promise<ChangeMessageVisibilityCommandOutput>;
}

export interface VisibilityBackoffConfig {
  readonly baseDelaySeconds?: number;
  readonly maxDelaySeconds?: number;
  readonly jitterRatio?: number;
  readonly random?: () => number;
}

export interface VisibilityBackoffInput extends VisibilityBackoffConfig {
  readonly receiveCount: number;
}

export interface ConsumedMessageContext {
  readonly event: DomainEventV1;
  readonly messageId: string;
  readonly receiptHandle: string;
  readonly receiveCount: number;
  readonly correlationId: string;
  readonly traceparent?: string;
  readonly rawMessage: Message;
}

export type ConsumeMessageHandler = (context: ConsumedMessageContext) => Promise<void> | void;

export interface ConsumerErrorContext {
  readonly queueUrl: string;
  readonly messageId: string;
  readonly receiptHandle?: string;
  readonly receiveCount: number;
  readonly reason: 'invalid_payload' | 'handler_error' | 'visibility_error' | 'poll_error';
}

export type ConsumerErrorHandler = (
  error: unknown,
  context: ConsumerErrorContext
) => Promise<void> | void;

export interface SqsLongPollConsumerOptions {
  readonly client: SqsConsumerClient;
  readonly queueUrl: string;
  readonly handler: ConsumeMessageHandler;
  readonly waitTimeSeconds?: number;
  readonly maxNumberOfMessages?: number;
  readonly visibilityTimeoutSeconds?: number;
  readonly backoff?: VisibilityBackoffConfig;
  readonly pollErrorBackoffMs?: number;
  readonly onError?: ConsumerErrorHandler;
}

export interface PollMessageSuccess {
  readonly messageId: string;
  readonly receiptHandle: string;
  readonly eventId: string;
  readonly eventType: DomainEventV1['eventType'];
}

export interface PollMessageFailure {
  readonly messageId: string;
  readonly receiptHandle?: string;
  readonly receiveCount: number;
  readonly reason: 'invalid_payload' | 'handler_error';
  readonly error: unknown;
  readonly visibilityTimeoutSeconds?: number;
}

export interface PollOnceResult {
  readonly receivedCount: number;
  readonly succeeded: readonly PollMessageSuccess[];
  readonly failed: readonly PollMessageFailure[];
}

export class InvalidMessagePayloadError extends DomainError {
  public readonly queueUrl: string;
  public readonly sqsMessageId: string;

  public constructor(options: {
    readonly message: string;
    readonly queueUrl: string;
    readonly sqsMessageId: string;
    readonly details?: Record<string, unknown>;
    readonly cause?: unknown;
  }) {
    super({
      code: 'VALIDATION_ERROR',
      message: options.message,
      ...(options.details !== undefined ? { details: options.details } : {}),
      ...(options.cause !== undefined ? { cause: options.cause } : {}),
    });
    this.name = 'InvalidMessagePayloadError';
    this.queueUrl = options.queueUrl;
    this.sqsMessageId = options.sqsMessageId;
  }
}

/**
 * Computes bounded exponential backoff with jitter (in whole seconds) for SQS ChangeMessageVisibility.
 * Clamped to [1, min(maxDelaySeconds, 43200)].
 */
export function computeVisibilityBackoffSeconds(input: VisibilityBackoffInput): number {
  const baseDelaySeconds = input.baseDelaySeconds ?? DEFAULT_BACKOFF_BASE_SECONDS;
  const maxDelaySeconds = input.maxDelaySeconds ?? DEFAULT_BACKOFF_MAX_SECONDS;
  const jitterRatio = input.jitterRatio ?? DEFAULT_JITTER_RATIO;
  const randomFn = input.random ?? Math.random;

  if (!Number.isFinite(baseDelaySeconds) || baseDelaySeconds < 1) {
    throw new DomainError({
      code: 'VALIDATION_ERROR',
      message: 'baseDelaySeconds must be a finite number >= 1',
    });
  }

  if (!Number.isFinite(maxDelaySeconds) || maxDelaySeconds < 1) {
    throw new DomainError({
      code: 'VALIDATION_ERROR',
      message: 'maxDelaySeconds must be a finite number >= 1',
    });
  }

  if (!Number.isFinite(jitterRatio) || jitterRatio < 0 || jitterRatio > 1) {
    throw new DomainError({
      code: 'VALIDATION_ERROR',
      message: 'jitterRatio must be within [0, 1]',
    });
  }

  const attempt =
    Number.isFinite(input.receiveCount) && input.receiveCount >= 1
      ? Math.floor(input.receiveCount)
      : 1;

  const effectiveMax = Math.min(SQS_MAX_VISIBILITY_TIMEOUT_SECONDS, Math.floor(maxDelaySeconds));
  const effectiveBase = Math.min(effectiveMax, Math.floor(baseDelaySeconds));
  const exponent = Math.min(attempt - 1, 30);
  const exponential = Math.min(effectiveMax, effectiveBase * 2 ** exponent);

  const rawRandom = randomFn();
  const clampedRandom = Number.isFinite(rawRandom) ? Math.min(1, Math.max(0, rawRandom)) : 0.5;
  const factor = 1 - jitterRatio + clampedRandom * jitterRatio;
  const computed = Math.round(exponential * factor);

  return Math.min(effectiveMax, Math.max(1, computed));
}

function parseReceiveCount(message: Message): number {
  const raw = message.Attributes?.ApproximateReceiveCount;
  if (raw === undefined) {
    return 1;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : 1;
}

function parseDomainEventMessage(
  message: Message,
  queueUrl: string
):
  | { readonly ok: true; readonly event: DomainEventV1 }
  | { readonly ok: false; readonly error: InvalidMessagePayloadError } {
  const sqsMessageId = message.MessageId ?? 'unknown';

  if (typeof message.Body !== 'string' || message.Body.trim().length === 0) {
    return {
      ok: false,
      error: new InvalidMessagePayloadError({
        message: `SQS message "${sqsMessageId}" has an empty or missing Body`,
        queueUrl,
        sqsMessageId,
      }),
    };
  }

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(message.Body);
  } catch (cause) {
    return {
      ok: false,
      error: new InvalidMessagePayloadError({
        message: `SQS message "${sqsMessageId}" body is not valid JSON`,
        queueUrl,
        sqsMessageId,
        cause,
      }),
    };
  }

  const parsed = DomainEventV1Schema.safeParse(rawJson);
  if (!parsed.success) {
    return {
      ok: false,
      error: new InvalidMessagePayloadError({
        message: `SQS message "${sqsMessageId}" failed DomainEventV1 validation`,
        queueUrl,
        sqsMessageId,
        details: {
          issues: parsed.error.issues.map((issue) => ({
            path: issue.path.join('.'),
            message: issue.message,
          })),
        },
        cause: parsed.error,
      }),
    };
  }

  return { ok: true, event: parsed.data };
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    const onAbort = (): void => {
      globalThis.clearTimeout(timer);
      resolve();
    };
    const timer = globalThis.setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

/**
 * Long-polls an SQS / ElasticMQ queue, validates DomainEventV1 payloads, deletes messages on success,
 * and applies exponential backoff with jitter via ChangeMessageVisibility on failure.
 */
export class SqsLongPollConsumer {
  private readonly client: SqsConsumerClient;
  private readonly queueUrl: string;
  private readonly handler: ConsumeMessageHandler;
  private readonly waitTimeSeconds: number;
  private readonly maxNumberOfMessages: number;
  private readonly visibilityTimeoutSeconds: number | undefined;
  private readonly backoff: VisibilityBackoffConfig;
  private readonly pollErrorBackoffMs: number;
  private readonly onError: ConsumerErrorHandler | undefined;

  private activeLoop: Promise<void> | undefined;
  private abortController: AbortController | undefined;

  public constructor(options: SqsLongPollConsumerOptions) {
    this.client = options.client;
    this.queueUrl = assertHttpUrl(options.queueUrl, 'queueUrl');
    this.handler = options.handler;

    const waitTime = options.waitTimeSeconds ?? SQS_LONG_POLL_WAIT_SECONDS;
    if (!Number.isInteger(waitTime) || waitTime < 0 || waitTime > SQS_LONG_POLL_WAIT_SECONDS) {
      throw new DomainError({
        code: 'VALIDATION_ERROR',
        message: `waitTimeSeconds must be an integer between 0 and ${SQS_LONG_POLL_WAIT_SECONDS}`,
      });
    }
    this.waitTimeSeconds = waitTime;

    const requestedMax = options.maxNumberOfMessages ?? SQS_MAX_RECEIVE_MESSAGES;
    if (!Number.isFinite(requestedMax) || requestedMax < 1) {
      throw new DomainError({
        code: 'VALIDATION_ERROR',
        message: 'maxNumberOfMessages must be a finite number >= 1',
      });
    }
    this.maxNumberOfMessages = Math.min(SQS_MAX_RECEIVE_MESSAGES, Math.floor(requestedMax));

    if (options.visibilityTimeoutSeconds !== undefined) {
      if (
        !Number.isInteger(options.visibilityTimeoutSeconds) ||
        options.visibilityTimeoutSeconds < SQS_MIN_VISIBILITY_TIMEOUT_SECONDS ||
        options.visibilityTimeoutSeconds > SQS_MAX_VISIBILITY_TIMEOUT_SECONDS
      ) {
        throw new DomainError({
          code: 'VALIDATION_ERROR',
          message: `visibilityTimeoutSeconds must be an integer between ${SQS_MIN_VISIBILITY_TIMEOUT_SECONDS} and ${SQS_MAX_VISIBILITY_TIMEOUT_SECONDS}`,
        });
      }
    }
    this.visibilityTimeoutSeconds = options.visibilityTimeoutSeconds;

    this.backoff = options.backoff ?? {};
    // Validate backoff parameters eagerly at construction.
    computeVisibilityBackoffSeconds({ receiveCount: 1, ...this.backoff });

    const pollErrorBackoffMs = options.pollErrorBackoffMs ?? DEFAULT_POLL_ERROR_BACKOFF_MS;
    if (!Number.isFinite(pollErrorBackoffMs) || pollErrorBackoffMs < 0) {
      throw new DomainError({
        code: 'VALIDATION_ERROR',
        message: 'pollErrorBackoffMs must be a finite non-negative number',
      });
    }
    this.pollErrorBackoffMs = pollErrorBackoffMs;
    this.onError = options.onError;
  }

  public get isRunning(): boolean {
    return this.activeLoop !== undefined;
  }

  public async pollOnce(abortSignal?: AbortSignal): Promise<PollOnceResult> {
    const command = new ReceiveMessageCommand({
      QueueUrl: this.queueUrl,
      WaitTimeSeconds: this.waitTimeSeconds,
      MaxNumberOfMessages: this.maxNumberOfMessages,
      MessageAttributeNames: ['All'],
      MessageSystemAttributeNames: ['ApproximateReceiveCount'],
      ...(this.visibilityTimeoutSeconds !== undefined
        ? { VisibilityTimeout: this.visibilityTimeoutSeconds }
        : {}),
    });

    const response = await this.client.send(
      command,
      abortSignal !== undefined ? { abortSignal } : undefined
    );

    const messages = response.Messages ?? [];
    const succeeded: PollMessageSuccess[] = [];
    const failed: PollMessageFailure[] = [];

    for (const message of messages) {
      const messageId = message.MessageId ?? 'unknown';
      const receiptHandle = message.ReceiptHandle;
      const receiveCount = parseReceiveCount(message);

      if (receiptHandle === undefined || receiptHandle.length === 0) {
        const missingHandleError = new InvalidMessagePayloadError({
          message: `SQS message "${messageId}" is missing a ReceiptHandle`,
          queueUrl: this.queueUrl,
          sqsMessageId: messageId,
        });
        await this.reportError(missingHandleError, {
          queueUrl: this.queueUrl,
          messageId,
          receiveCount,
          reason: 'invalid_payload',
        });
        failed.push({
          messageId,
          receiveCount,
          reason: 'invalid_payload',
          error: missingHandleError,
        });
        continue;
      }

      const parsed = parseDomainEventMessage(message, this.queueUrl);
      if (!parsed.ok) {
        const visibilityTimeoutSeconds = await this.applyVisibilityBackoff({
          messageId,
          receiptHandle,
          receiveCount,
        });
        await this.reportError(parsed.error, {
          queueUrl: this.queueUrl,
          messageId,
          receiptHandle,
          receiveCount,
          reason: 'invalid_payload',
        });
        failed.push({
          messageId,
          receiptHandle,
          receiveCount,
          reason: 'invalid_payload',
          error: parsed.error,
          ...(visibilityTimeoutSeconds !== undefined ? { visibilityTimeoutSeconds } : {}),
        });
        continue;
      }

      const event = parsed.event;
      const correlationId =
        message.MessageAttributes?.[SQS_CORRELATION_ID_ATTRIBUTE]?.StringValue ??
        event.correlationId;
      const traceparent = message.MessageAttributes?.[SQS_TRACEPARENT_ATTRIBUTE]?.StringValue;

      try {
        await this.handler({
          event,
          messageId,
          receiptHandle,
          receiveCount,
          correlationId,
          ...(traceparent !== undefined ? { traceparent } : {}),
          rawMessage: message,
        });

        await this.client.send(
          new DeleteMessageCommand({
            QueueUrl: this.queueUrl,
            ReceiptHandle: receiptHandle,
          })
        );

        succeeded.push({
          messageId,
          receiptHandle,
          eventId: event.eventId,
          eventType: event.eventType,
        });
      } catch (error) {
        const visibilityTimeoutSeconds = await this.applyVisibilityBackoff({
          messageId,
          receiptHandle,
          receiveCount,
        });
        await this.reportError(error, {
          queueUrl: this.queueUrl,
          messageId,
          receiptHandle,
          receiveCount,
          reason: 'handler_error',
        });
        failed.push({
          messageId,
          receiptHandle,
          receiveCount,
          reason: 'handler_error',
          error,
          ...(visibilityTimeoutSeconds !== undefined ? { visibilityTimeoutSeconds } : {}),
        });
      }
    }

    return {
      receivedCount: messages.length,
      succeeded,
      failed,
    };
  }

  public start(): Promise<void> {
    if (this.activeLoop !== undefined) {
      return this.activeLoop;
    }

    const controller = new AbortController();
    this.abortController = controller;

    const loop = (async () => {
      try {
        while (!controller.signal.aborted) {
          try {
            await this.pollOnce(controller.signal);
          } catch (error) {
            if (controller.signal.aborted && isAbortError(error)) {
              break;
            }
            await this.reportError(error, {
              queueUrl: this.queueUrl,
              messageId: 'poll',
              receiveCount: 0,
              reason: 'poll_error',
            });
            await sleepWithAbort(this.pollErrorBackoffMs, controller.signal);
          }
        }
      } finally {
        if (this.abortController === controller) {
          this.abortController = undefined;
          this.activeLoop = undefined;
        }
      }
    })();

    this.activeLoop = loop;
    return loop;
  }

  public async stop(): Promise<void> {
    const loop = this.activeLoop;
    if (this.abortController !== undefined) {
      this.abortController.abort();
    }
    if (loop !== undefined) {
      await loop;
    }
  }

  private async applyVisibilityBackoff(params: {
    readonly messageId: string;
    readonly receiptHandle: string;
    readonly receiveCount: number;
  }): Promise<number | undefined> {
    const visibilityTimeoutSeconds = computeVisibilityBackoffSeconds({
      receiveCount: params.receiveCount,
      ...this.backoff,
    });

    try {
      await this.client.send(
        new ChangeMessageVisibilityCommand({
          QueueUrl: this.queueUrl,
          ReceiptHandle: params.receiptHandle,
          VisibilityTimeout: visibilityTimeoutSeconds,
        })
      );
      return visibilityTimeoutSeconds;
    } catch (error) {
      await this.reportError(error, {
        queueUrl: this.queueUrl,
        messageId: params.messageId,
        receiptHandle: params.receiptHandle,
        receiveCount: params.receiveCount,
        reason: 'visibility_error',
      });
      return undefined;
    }
  }

  private async reportError(error: unknown, context: ConsumerErrorContext): Promise<void> {
    if (this.onError !== undefined) {
      await this.onError(error, context);
      return;
    }
    console.error(
      '[SqsLongPollConsumer]',
      context.reason,
      context.queueUrl,
      context.messageId,
      error
    );
  }
}
