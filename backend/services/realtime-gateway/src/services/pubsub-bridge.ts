import { EventEmitter } from 'node:events';
import {
  IncidentIdSchema,
  JurisdictionIdSchema,
  UnitIdSchema,
  WsServerEventSchema,
  type WsServerEvent,
} from '@orbit/contracts';
import type { Logger } from '@orbit/observability';
import {
  realtimeIncidentChannel,
  realtimeJurisdictionChannel,
  realtimeUnitChannel,
  type PubSubPublisherClient,
  type RedisSubscriberClient,
} from '@orbit/redis';
import {
  jurisdictionRoom,
  trackingRoom,
  unitRoom,
  type RoomKey,
  type RoomManager,
} from './room-manager.js';

const JURISDICTION_CHANNEL_PREFIX = 'orbit:rt:jurisdiction:';
const UNIT_CHANNEL_PREFIX = 'orbit:rt:unit:';
const INCIDENT_CHANNEL_PREFIX = 'orbit:rt:incident:';

/**
 * Structural Pub/Sub subscriber interface compatible with `@orbit/redis` `RedisSubscriberClient`
 * and {@link InMemoryPubSubBroker}.
 */
export type PubSubSubscriber = RedisSubscriberClient;

interface BrokerEvents {
  message: [channel: string, message: string];
}

/**
 * Deterministic in-process Pub/Sub broker implementing both `PubSubPublisherClient`
 * and `PubSubSubscriber` factories for zero-Redis unit/integration tests.
 */
export class InMemoryPubSubBroker implements PubSubPublisherClient {
  private readonly emitter = new EventEmitter<BrokerEvents>();
  private readonly subscriberChannels = new Set<string>();
  private readonly subscriberSets = new Map<PubSubSubscriber, Set<string>>();

  public publish(channel: string | Buffer, message: string | Buffer): Promise<number> {
    const channelStr = typeof channel === 'string' ? channel : channel.toString('utf8');
    const messageStr = typeof message === 'string' ? message : message.toString('utf8');

    let delivered = 0;
    for (const channels of this.subscriberSets.values()) {
      if (channels.has(channelStr)) {
        delivered += 1;
      }
    }

    this.emitter.emit('message', channelStr, messageStr);
    return Promise.resolve(delivered);
  }

  public createSubscriber(): PubSubSubscriber {
    const channels = new Set<string>();
    const listenerMap = new Map<
      (channel: string, message: string) => void,
      (channel: string, message: string) => void
    >();

    const subscriber: PubSubSubscriber = {
      subscribe: (...requested: (string | Buffer)[]) => {
        for (const item of requested) {
          const channel = typeof item === 'string' ? item : item.toString('utf8');
          channels.add(channel);
          this.subscriberChannels.add(channel);
        }
        return Promise.resolve(channels.size);
      },
      unsubscribe: (...requested: (string | Buffer)[]) => {
        for (const item of requested) {
          const channel = typeof item === 'string' ? item : item.toString('utf8');
          channels.delete(channel);
        }
        this.rebuildActiveChannels();
        return Promise.resolve(channels.size);
      },
      on: (_event, listener) => {
        const wrapped = (channel: string, message: string): void => {
          if (channels.has(channel)) {
            listener(channel, message);
          }
        };
        listenerMap.set(listener, wrapped);
        this.emitter.on('message', wrapped);
        return subscriber;
      },
      off: (_event, listener) => {
        const wrapped = listenerMap.get(listener);
        if (wrapped !== undefined) {
          this.emitter.off('message', wrapped);
          listenerMap.delete(listener);
        }
        return subscriber;
      },
    };

    this.subscriberSets.set(subscriber, channels);
    return subscriber;
  }

  public getSubscribedChannels(): string[] {
    return Array.from(this.subscriberChannels);
  }

  private rebuildActiveChannels(): void {
    this.subscriberChannels.clear();
    for (const channels of this.subscriberSets.values()) {
      for (const ch of channels) {
        this.subscriberChannels.add(ch);
      }
    }
  }
}

/**
 * Maps a scoped room key to its canonical `@orbit/redis` Pub/Sub channel name.
 */
export function channelForRoom(room: RoomKey): string {
  if (room.startsWith('jurisdiction:')) {
    const id = JurisdictionIdSchema.parse(room.slice('jurisdiction:'.length));
    return realtimeJurisdictionChannel(id);
  }
  if (room.startsWith('unit:')) {
    const id = UnitIdSchema.parse(room.slice('unit:'.length));
    return realtimeUnitChannel(id);
  }
  const id = IncidentIdSchema.parse(room.slice('tracking:'.length));
  return realtimeIncidentChannel(id);
}

/**
 * Verifies that an incoming `WsServerEvent` matches the exact room scope of its Pub/Sub channel
 * so malformed or misrouted messages can never leak across jurisdictions, units, or incidents.
 */
export function resolveAuthorizedRoomForMessage(
  channel: string,
  event: WsServerEvent
): RoomKey | null {
  if (channel.startsWith(JURISDICTION_CHANNEL_PREFIX)) {
    const parsedId = JurisdictionIdSchema.safeParse(
      channel.slice(JURISDICTION_CHANNEL_PREFIX.length)
    );
    if (!parsedId.success) {
      return null;
    }
    if (
      (event.type === 'incident.delta' || event.type === 'map.delta') &&
      event.jurisdictionId === parsedId.data
    ) {
      return jurisdictionRoom(parsedId.data);
    }
    return null;
  }

  if (channel.startsWith(UNIT_CHANNEL_PREFIX)) {
    const parsedId = UnitIdSchema.safeParse(channel.slice(UNIT_CHANNEL_PREFIX.length));
    if (!parsedId.success) {
      return null;
    }
    if (event.type === 'assignment.delta' && event.unitId === parsedId.data) {
      return unitRoom(parsedId.data);
    }
    return null;
  }

  if (channel.startsWith(INCIDENT_CHANNEL_PREFIX)) {
    const parsedId = IncidentIdSchema.safeParse(channel.slice(INCIDENT_CHANNEL_PREFIX.length));
    if (!parsedId.success) {
      return null;
    }
    if (event.type === 'tracking.delta' && event.incidentId === parsedId.data) {
      return trackingRoom(parsedId.data);
    }
    return null;
  }

  return null;
}

export interface PubSubBridgeOptions {
  readonly subscriber: PubSubSubscriber;
  readonly roomManager: RoomManager;
  readonly logger?: Logger;
}

/**
 * Bridges Redis Pub/Sub channels into scoped `RoomManager` rooms,
 * dynamically managing channel subscriptions and strictly enforcing anti-leakage routing.
 */
export class PubSubBridge {
  private readonly subscriber: PubSubSubscriber;
  private readonly roomManager: RoomManager;
  private readonly logger: Logger | undefined;
  private readonly subscribedChannels = new Set<string>();
  private readonly inflightSubscribes = new Map<string, Promise<void>>();
  private readonly messageListener: (channel: string, rawPayload: string) => void;
  private started = false;

  public constructor(options: PubSubBridgeOptions) {
    this.subscriber = options.subscriber;
    this.roomManager = options.roomManager;
    this.logger = options.logger;

    this.messageListener = (channel: string, rawPayload: string): void => {
      this.handleMessage(channel, rawPayload);
    };
  }

  public start(): void {
    if (this.started) {
      return;
    }
    this.started = true;
    this.subscriber.on('message', this.messageListener);
  }

  public isStarted(): boolean {
    return this.started;
  }

  public async ensureSubscribed(room: RoomKey): Promise<void> {
    if (!this.started) {
      this.start();
    }
    const channel = channelForRoom(room);
    if (this.subscribedChannels.has(channel)) {
      return;
    }
    const inflight = this.inflightSubscribes.get(channel);
    if (inflight !== undefined) {
      return inflight;
    }

    const pending = (async (): Promise<void> => {
      try {
        await this.subscriber.subscribe(channel);
        if (this.roomManager.getConnectionCount(room) > 0) {
          this.subscribedChannels.add(channel);
        } else {
          await this.subscriber.unsubscribe(channel);
        }
      } finally {
        this.inflightSubscribes.delete(channel);
      }
    })();

    this.inflightSubscribes.set(channel, pending);
    return pending;
  }

  public async releaseSubscription(room: RoomKey): Promise<void> {
    if (this.roomManager.getConnectionCount(room) > 0) {
      return;
    }
    const channel = channelForRoom(room);
    if (!this.subscribedChannels.delete(channel)) {
      return;
    }
    await this.subscriber.unsubscribe(channel);
  }

  public async stop(): Promise<void> {
    if (!this.started) {
      return;
    }
    this.started = false;
    this.subscriber.off('message', this.messageListener);

    const channels = Array.from(this.subscribedChannels);
    this.subscribedChannels.clear();
    if (channels.length > 0) {
      await this.subscriber.unsubscribe(...channels);
    }
  }

  public getSubscribedChannels(): string[] {
    return Array.from(this.subscribedChannels);
  }

  private handleMessage(channel: string, rawPayload: string): void {
    if (!this.subscribedChannels.has(channel)) {
      return;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawPayload);
    } catch (error) {
      this.logger?.warn({ err: error, channel }, 'Dropped malformed JSON realtime Pub/Sub message');
      return;
    }

    const validated = WsServerEventSchema.safeParse(parsedJson);
    if (!validated.success) {
      this.logger?.warn(
        { channel, issues: validated.error.issues },
        'Dropped invalid WsServerEvent payload from Pub/Sub'
      );
      return;
    }

    const event = validated.data;
    if (event.type === 'heartbeat') {
      return;
    }

    const targetRoom = resolveAuthorizedRoomForMessage(channel, event);
    if (targetRoom === null) {
      this.logger?.warn(
        { channel, eventType: event.type },
        'Dropped cross-scope or mismatched realtime event from Pub/Sub'
      );
      return;
    }

    this.roomManager.broadcast(targetRoom, event);
  }
}
