import {
  SqsBatchPublisher,
  buildQueueUrlMap,
  type PublishBatchResult,
  type PublishMessageInput,
  type SqsBatchSender,
} from '@orbit/messaging';
import {
  DispatchEscalationRequestedEventV1Schema,
  type DispatchEscalationRequestedEventV1,
} from '../utils/escalation-event.js';

export interface BatchEventPublisher {
  publishBatch(
    messages: readonly PublishMessageInput[],
    options?: { readonly abortSignal?: AbortSignal }
  ): Promise<PublishBatchResult>;
}

export interface PublishEscalationResult {
  readonly messageId?: string;
}

export interface EscalationPublisher {
  publishEscalation(event: DispatchEscalationRequestedEventV1): Promise<PublishEscalationResult>;
}

export interface SqsEscalationPublisherOptions {
  readonly publisher: BatchEventPublisher;
}

/**
 * Publishes validated DispatchEscalationRequestedEventV1 domain events via @orbit/messaging SqsBatchPublisher.
 */
export class SqsEscalationPublisher implements EscalationPublisher {
  private readonly publisher: BatchEventPublisher;

  public constructor(options: SqsEscalationPublisherOptions) {
    this.publisher = options.publisher;
  }

  public static fromBaseQueueUrl(
    client: SqsBatchSender,
    baseQueueUrl: string
  ): SqsEscalationPublisher {
    const queueUrls = buildQueueUrlMap(baseQueueUrl);
    return new SqsEscalationPublisher({
      publisher: new SqsBatchPublisher({ client, queueUrls }),
    });
  }

  public async publishEscalation(
    event: DispatchEscalationRequestedEventV1
  ): Promise<PublishEscalationResult> {
    const validated = DispatchEscalationRequestedEventV1Schema.parse(event);
    const result = await this.publisher.publishBatch([
      {
        id: validated.eventId,
        event: validated,
        correlationId: validated.correlationId,
      },
    ]);

    if (result.failed.length > 0) {
      const failure = result.failed[0];
      throw new Error(
        `Failed to publish escalation event ${validated.eventId} to queue ${failure?.queue ?? 'unknown'}: ${failure?.code ?? 'UNKNOWN'} ${failure?.message ?? ''}`.trim()
      );
    }

    const success = result.succeeded[0];
    if (success === undefined) {
      throw new Error(`No publish outcome returned for escalation event ${validated.eventId}`);
    }

    return {
      ...(success.messageId.length > 0 ? { messageId: success.messageId } : {}),
    };
  }
}
