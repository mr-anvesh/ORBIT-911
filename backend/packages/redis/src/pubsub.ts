import type { IncidentId, JurisdictionId, UnitId, WsServerEvent } from '@orbit/contracts';
import { WsServerEventSchema } from '@orbit/contracts';
import {
  realtimeIncidentChannel,
  realtimeJurisdictionChannel,
  realtimeUnitChannel,
} from './keys.js';
import type { RedisCommandClient, RedisSubscriberClient } from './types.js';
import { validationError } from './types.js';

export type PubSubPublisherClient = Pick<RedisCommandClient, 'publish'>;

export interface RealtimePubSubMessage {
  readonly channel: string;
  readonly event: WsServerEvent;
}

export interface SubscribeRealtimeEventsInput {
  readonly channels: readonly string[];
  readonly onEvent: (message: RealtimePubSubMessage) => void;
  readonly onError?: (
    error: Error,
    context: { readonly channel: string; readonly rawPayload: string }
  ) => void;
}

export interface RealtimeSubscription {
  readonly channels: readonly string[];
  unsubscribe(): Promise<void>;
}

function assertNonEmptyChannel(channel: string): string {
  const trimmed = channel.trim();
  if (trimmed.length === 0) {
    throw validationError('Invalid Pub/Sub channel: expected non-empty string');
  }
  return trimmed;
}

/**
 * Validates and publishes a typed WebSocket delta event to a Redis Pub/Sub channel.
 */
export async function publishRealtimeEvent(
  client: PubSubPublisherClient,
  channel: string,
  event: WsServerEvent
): Promise<number> {
  const validChannel = assertNonEmptyChannel(channel);
  const validEvent = WsServerEventSchema.parse(event);
  return client.publish(validChannel, JSON.stringify(validEvent));
}

/**
 * Publishes an event to a jurisdiction's realtime fan-out channel (`orbit:rt:jurisdiction:{id}`).
 */
export async function publishJurisdictionEvent(
  client: PubSubPublisherClient,
  jurisdictionId: JurisdictionId,
  event: WsServerEvent
): Promise<number> {
  return publishRealtimeEvent(client, realtimeJurisdictionChannel(jurisdictionId), event);
}

/**
 * Publishes an event to a responder unit's realtime fan-out channel (`orbit:rt:unit:{id}`).
 */
export async function publishUnitEvent(
  client: PubSubPublisherClient,
  unitId: UnitId,
  event: WsServerEvent
): Promise<number> {
  return publishRealtimeEvent(client, realtimeUnitChannel(unitId), event);
}

/**
 * Publishes an event to an incident tracking fan-out channel (`orbit:rt:incident:{id}`).
 */
export async function publishIncidentEvent(
  client: PubSubPublisherClient,
  incidentId: IncidentId,
  event: WsServerEvent
): Promise<number> {
  return publishRealtimeEvent(client, realtimeIncidentChannel(incidentId), event);
}

/**
 * Subscribes a dedicated Redis Pub/Sub connection to one or more realtime channels,
 * parsing and validating incoming JSON payloads with `WsServerEventSchema`.
 */
export async function subscribeRealtimeEvents(
  subscriber: RedisSubscriberClient,
  input: SubscribeRealtimeEventsInput
): Promise<RealtimeSubscription> {
  const uniqueChannels = Array.from(new Set(input.channels.map(assertNonEmptyChannel)));
  if (uniqueChannels.length === 0) {
    throw validationError('Invalid Pub/Sub subscription: channels array must not be empty');
  }

  const subscribedSet = new Set(uniqueChannels);

  const messageListener = (channel: string, rawPayload: string): void => {
    if (!subscribedSet.has(channel)) {
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawPayload);
    } catch (err) {
      const parseErr = err instanceof Error ? err : new Error(String(err));
      input.onError?.(parseErr, { channel, rawPayload });
      return;
    }

    const validated = WsServerEventSchema.safeParse(parsed);
    if (!validated.success) {
      input.onError?.(
        new Error(
          `Invalid realtime event payload on channel ${channel}: ${validated.error.message}`
        ),
        { channel, rawPayload }
      );
      return;
    }

    input.onEvent({ channel, event: validated.data });
  };

  subscriber.on('message', messageListener);
  try {
    await subscriber.subscribe(...uniqueChannels);
  } catch (err) {
    subscriber.off('message', messageListener);
    throw err;
  }

  let unsubscribed = false;
  return {
    channels: uniqueChannels,
    async unsubscribe(): Promise<void> {
      if (unsubscribed) {
        return;
      }
      unsubscribed = true;
      subscriber.off('message', messageListener);
      await subscriber.unsubscribe(...uniqueChannels);
    },
  };
}
