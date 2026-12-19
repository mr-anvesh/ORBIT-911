import { SendMessageCommand, type SendMessageCommandOutput } from '@aws-sdk/client-sqs';
import { SQS_QUEUE_NAMES } from '@orbit/contracts';
import { SQS_CORRELATION_ID_ATTRIBUTE, assertHttpUrl, buildQueueUrlMap } from '@orbit/messaging';
import {
  EscalationEventPayloadSchema,
  type EscalationEventPayload,
} from '../utils/escalation-event.js';

export interface SqsMessageSender {
  send(
    command: SendMessageCommand,
    options?: { abortSignal?: AbortSignal }
  ): Promise<SendMessageCommandOutput>;
}

export interface PublishEscalationResult {
  readonly messageId?: string;
}

export interface EscalationPublisher {
  publishEscalation(event: EscalationEventPayload): Promise<PublishEscalationResult>;
}

export interface SqsEscalationPublisherOptions {
  readonly client: SqsMessageSender;
  readonly queueUrl: string;
}

/**
 * Publishes validated dispatch escalation events onto the emergency-escalation SQS queue.
 */
export class SqsEscalationPublisher implements EscalationPublisher {
  private readonly client: SqsMessageSender;
  private readonly queueUrl: string;

  public constructor(options: SqsEscalationPublisherOptions) {
    this.client = options.client;
    this.queueUrl = assertHttpUrl(options.queueUrl, 'queueUrl');
  }

  public static fromBaseQueueUrl(
    client: SqsMessageSender,
    baseQueueUrl: string
  ): SqsEscalationPublisher {
    const queueUrls = buildQueueUrlMap(baseQueueUrl);
    return new SqsEscalationPublisher({
      client,
      queueUrl: queueUrls[SQS_QUEUE_NAMES.EMERGENCY_ESCALATION],
    });
  }

  public async publishEscalation(event: EscalationEventPayload): Promise<PublishEscalationResult> {
    const validated = EscalationEventPayloadSchema.parse(event);
    const command = new SendMessageCommand({
      QueueUrl: this.queueUrl,
      MessageBody: JSON.stringify(validated),
      MessageAttributes: {
        [SQS_CORRELATION_ID_ATTRIBUTE]: {
          DataType: 'String',
          StringValue: validated.correlationId,
        },
        'x-event-type': {
          DataType: 'String',
          StringValue: validated.eventType,
        },
      },
    });

    const response = await this.client.send(command);
    return {
      ...(response.MessageId !== undefined ? { messageId: response.MessageId } : {}),
    };
  }
}
