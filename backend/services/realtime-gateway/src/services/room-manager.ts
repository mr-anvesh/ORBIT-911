import {
  WsServerEventSchema,
  parseSeqNumber,
  type IncidentId,
  type JurisdictionId,
  type SeqNumber,
  type UnitId,
  type WsServerEvent,
} from '@orbit/contracts';
import type { Logger } from '@orbit/observability';

export type JurisdictionRoomKey = `jurisdiction:${JurisdictionId}`;
export type UnitRoomKey = `unit:${UnitId}`;
export type TrackingRoomKey = `tracking:${IncidentId}`;
export type RoomKey = JurisdictionRoomKey | UnitRoomKey | TrackingRoomKey;

export interface WsClientHandle {
  readonly id: string;
  readonly isOpen: boolean;
  sendText(data: string): boolean;
  ping(): boolean;
  close(code?: number, reason?: string): void;
}

export interface AddConnectionResult {
  readonly ok: boolean;
  readonly reason?: 'room_full';
}

export interface BroadcastResult {
  readonly delivered: number;
  readonly dropped: number;
  readonly event: WsServerEvent;
}

export interface RoomManagerOptions {
  readonly maxConnectionsPerRoom: number;
  readonly logger?: Logger;
}

export function jurisdictionRoom(jurisdictionId: JurisdictionId): JurisdictionRoomKey {
  return `jurisdiction:${jurisdictionId}`;
}

export function unitRoom(unitId: UnitId): UnitRoomKey {
  return `unit:${unitId}`;
}

export function trackingRoom(incidentId: IncidentId): TrackingRoomKey {
  return `tracking:${incidentId}`;
}

/**
 * In-memory scoped WebSocket room registry enforcing per-room connection caps,
 * validated `WsServerEvent` broadcasts, monotonic `seq` watermarks, and cleanup.
 */
export class RoomManager {
  private readonly maxConnectionsPerRoom: number;
  private readonly logger: Logger | undefined;
  private readonly rooms = new Map<RoomKey, Map<string, WsClientHandle>>();
  private readonly clientRooms = new Map<string, Set<RoomKey>>();
  private readonly clientHandles = new Map<string, WsClientHandle>();
  private readonly channelWatermarks = new Map<string, number>();
  private readonly roomWatermarks = new Map<RoomKey, number>();
  private readonly heartbeatWatermarks = new Map<string, number>();

  public constructor(options: RoomManagerOptions) {
    if (
      !Number.isSafeInteger(options.maxConnectionsPerRoom) ||
      options.maxConnectionsPerRoom <= 0
    ) {
      throw new Error('maxConnectionsPerRoom must be a positive safe integer');
    }
    this.maxConnectionsPerRoom = options.maxConnectionsPerRoom;
    this.logger = options.logger;
  }

  public canAccept(room: RoomKey): boolean {
    const members = this.rooms.get(room);
    return (members?.size ?? 0) < this.maxConnectionsPerRoom;
  }

  public addConnection(room: RoomKey, client: WsClientHandle): AddConnectionResult {
    let members = this.rooms.get(room);
    if (
      members !== undefined &&
      !members.has(client.id) &&
      members.size >= this.maxConnectionsPerRoom
    ) {
      return { ok: false, reason: 'room_full' };
    }

    if (members === undefined) {
      members = new Map<string, WsClientHandle>();
      this.rooms.set(room, members);
    }

    members.set(client.id, client);
    this.clientHandles.set(client.id, client);

    let joinedRooms = this.clientRooms.get(client.id);
    if (joinedRooms === undefined) {
      joinedRooms = new Set<RoomKey>();
      this.clientRooms.set(client.id, joinedRooms);
    }
    joinedRooms.add(room);

    if (!this.heartbeatWatermarks.has(client.id)) {
      this.heartbeatWatermarks.set(client.id, 0);
    }

    return { ok: true };
  }

  /**
   * Removes a client from a specific room and returns whether the room is now empty.
   */
  public removeConnection(room: RoomKey, clientId: string): boolean {
    const members = this.rooms.get(room);
    let roomBecameEmpty = false;

    if (members !== undefined) {
      members.delete(clientId);
      if (members.size === 0) {
        this.rooms.delete(room);
        roomBecameEmpty = true;
      }
    }

    const joinedRooms = this.clientRooms.get(clientId);
    if (joinedRooms !== undefined) {
      joinedRooms.delete(room);
      if (joinedRooms.size === 0) {
        this.clientRooms.delete(clientId);
        this.clientHandles.delete(clientId);
        this.heartbeatWatermarks.delete(clientId);
      }
    }

    return roomBecameEmpty;
  }

  /**
   * Removes a client from every room it belongs to and returns the rooms that became empty.
   */
  public removeClientEverywhere(clientId: string): RoomKey[] {
    const joinedRooms = this.clientRooms.get(clientId);
    if (joinedRooms === undefined) {
      this.clientHandles.delete(clientId);
      this.heartbeatWatermarks.delete(clientId);
      return [];
    }

    const emptiedRooms: RoomKey[] = [];
    for (const room of Array.from(joinedRooms)) {
      if (this.removeConnection(room, clientId)) {
        emptiedRooms.push(room);
      }
    }
    return emptiedRooms;
  }

  /**
   * Validates, watermarks, and broadcasts a `WsServerEvent` strictly to members of `room`.
   */
  public broadcast(room: RoomKey, event: WsServerEvent): BroadcastResult {
    const parsed = WsServerEventSchema.parse(event);
    const seq = this.nextSeq(room, parsed);
    const stampedEvent: WsServerEvent = { ...parsed, seq };

    const members = this.rooms.get(room);
    if (members === undefined || members.size === 0) {
      return { delivered: 0, dropped: 0, event: stampedEvent };
    }

    const payload = JSON.stringify(stampedEvent);
    let delivered = 0;
    let dropped = 0;
    const deadClientIds: string[] = [];

    for (const [clientId, client] of members) {
      if (!client.isOpen) {
        deadClientIds.push(clientId);
        dropped += 1;
        continue;
      }
      if (client.sendText(payload)) {
        delivered += 1;
      } else {
        deadClientIds.push(clientId);
        dropped += 1;
      }
    }

    for (const deadId of deadClientIds) {
      this.removeConnection(room, deadId);
    }

    if (deadClientIds.length > 0) {
      this.logger?.debug(
        { room, dropped: deadClientIds.length },
        'Pruned closed WS sockets during broadcast'
      );
    }

    return { delivered, dropped, event: stampedEvent };
  }

  /**
   * Emits a `heartbeat` event with a monotonic per-connection `seq` and a WS ping frame
   * to every active client connection.
   */
  public sendHeartbeat(nowIso: string = new Date().toISOString()): number {
    let sent = 0;
    const deadClientIds: string[] = [];

    for (const [clientId, client] of this.clientHandles) {
      if (!client.isOpen) {
        deadClientIds.push(clientId);
        continue;
      }

      const nextSeq = (this.heartbeatWatermarks.get(clientId) ?? 0) + 1;
      this.heartbeatWatermarks.set(clientId, nextSeq);

      const heartbeatEvent: WsServerEvent = {
        type: 'heartbeat',
        seq: parseSeqNumber(nextSeq),
        timestamp: nowIso,
      };

      const sentText = client.sendText(JSON.stringify(heartbeatEvent));
      const sentPing = sentText ? client.ping() : false;
      if (sentText && sentPing) {
        sent += 1;
      } else {
        deadClientIds.push(clientId);
      }
    }

    for (const deadId of deadClientIds) {
      this.removeClientEverywhere(deadId);
    }

    return sent;
  }

  public getConnectionCount(room?: RoomKey): number {
    if (room !== undefined) {
      return this.rooms.get(room)?.size ?? 0;
    }
    return this.clientHandles.size;
  }

  public getRoomCount(): number {
    return this.rooms.size;
  }

  public getActiveRooms(): RoomKey[] {
    return Array.from(this.rooms.keys());
  }

  public getRoomWatermark(room: RoomKey): number {
    return this.roomWatermarks.get(room) ?? 0;
  }

  public closeAll(code = 1001, reason = 'Server shutting down'): void {
    const handles = Array.from(this.clientHandles.values());
    this.rooms.clear();
    this.clientRooms.clear();
    this.clientHandles.clear();
    this.heartbeatWatermarks.clear();

    for (const handle of handles) {
      handle.close(code, reason);
    }
  }

  private nextSeq(room: RoomKey, event: WsServerEvent): SeqNumber {
    const channelKey = `${room}:${event.type}`;
    const prevChannelSeq = this.channelWatermarks.get(channelKey) ?? 0;
    const nextChannelSeq = event.seq > prevChannelSeq ? event.seq : prevChannelSeq + 1;
    this.channelWatermarks.set(channelKey, nextChannelSeq);

    const prevRoomSeq = this.roomWatermarks.get(room) ?? 0;
    if (nextChannelSeq > prevRoomSeq) {
      this.roomWatermarks.set(room, nextChannelSeq);
    }
    return parseSeqNumber(nextChannelSeq);
  }
}
