import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Logger } from '@orbit/observability';
import { matchWsRoute } from '../routes/ws-routes.js';
import type { PubSubBridge } from '../services/pubsub-bridge.js';
import type { RealtimeAuthService } from '../services/realtime-auth.js';
import type { RoomManager } from '../services/room-manager.js';
import { acceptWebSocketUpgrade, writeHttpUpgradeRejection } from '../utils/ws-protocol.js';

export interface UpgradeControllerOptions {
  readonly authService: RealtimeAuthService;
  readonly roomManager: RoomManager;
  readonly pubsubBridge: PubSubBridge;
  readonly maxPayloadBytes: number;
  readonly logger: Logger;
  readonly onConnectionChange?: () => void;
}

export type UpgradeHandler = (req: IncomingMessage, socket: Duplex, head: Buffer) => void;

function parseUpgradeUrl(req: IncomingMessage): URL | null {
  const rawUrl = req.url;
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) {
    return null;
  }
  const host =
    typeof req.headers.host === 'string' && req.headers.host.length > 0
      ? req.headers.host
      : 'localhost';
  try {
    return new URL(rawUrl, `http://${host}`);
  } catch {
    return null;
  }
}

/**
 * Creates the HTTP `upgrade` handler wiring route matching, CSWSH/auth checks,
 * RFC 6455 handshake, room registration, and dynamic Pub/Sub subscriptions.
 */
export function createUpgradeController(options: UpgradeControllerOptions): UpgradeHandler {
  const { authService, roomManager, pubsubBridge, maxPayloadBytes, logger, onConnectionChange } =
    options;

  const handleUpgrade = async (
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer
  ): Promise<void> => {
    const parsedUrl = parseUpgradeUrl(req);
    if (parsedUrl === null) {
      writeHttpUpgradeRejection(socket, 400, 'Malformed upgrade request URL', 'VALIDATION_ERROR');
      return;
    }

    const route = matchWsRoute(parsedUrl.pathname, parsedUrl.searchParams);
    if (route === null) {
      writeHttpUpgradeRejection(socket, 404, 'WebSocket route not found', 'NOT_FOUND');
      return;
    }

    const authResult = await authService.authenticateUpgrade(req, route, parsedUrl.searchParams);
    if (!authResult.ok) {
      logger.warn(
        {
          path: parsedUrl.pathname,
          statusCode: authResult.statusCode,
          code: authResult.code,
          reason: authResult.message,
        },
        'Rejected WebSocket upgrade request'
      );
      writeHttpUpgradeRejection(socket, authResult.statusCode, authResult.message, authResult.code);
      return;
    }

    const { session } = authResult;
    if (!roomManager.canAccept(session.room)) {
      logger.warn({ room: session.room }, 'Rejected WebSocket upgrade: room capacity reached');
      writeHttpUpgradeRejection(
        socket,
        503,
        'Room connection capacity reached',
        'PROVIDER_UNAVAILABLE'
      );
      return;
    }

    const connectionId = randomUUID();
    const connection = acceptWebSocketUpgrade(req, socket, head, {
      id: connectionId,
      maxPayloadBytes,
    });
    if (connection === null) {
      return;
    }

    const added = roomManager.addConnection(session.room, connection);
    if (!added.ok) {
      connection.close(1013, 'Room capacity reached');
      return;
    }

    let cleanedUp = false;
    const cleanup = (): void => {
      if (cleanedUp) {
        return;
      }
      cleanedUp = true;
      const becameEmpty = roomManager.removeConnection(session.room, connection.id);
      onConnectionChange?.();
      if (becameEmpty) {
        void pubsubBridge.releaseSubscription(session.room).catch((error: unknown) => {
          logger.warn({ err: error, room: session.room }, 'Failed to release Pub/Sub subscription');
        });
      }
      logger.debug(
        { connectionId: connection.id, room: session.room, kind: session.kind },
        'WebSocket disconnected'
      );
    };

    connection.once('close', cleanup);
    connection.once('error', (error: Error) => {
      logger.debug(
        { err: error, connectionId: connection.id, room: session.room },
        'WebSocket socket error'
      );
    });

    onConnectionChange?.();

    try {
      await pubsubBridge.ensureSubscribed(session.room);
    } catch (error) {
      logger.error(
        { err: error, connectionId: connection.id, room: session.room },
        'Failed to subscribe to realtime Pub/Sub channel'
      );
      connection.close(1011, 'Realtime subscription unavailable');
      cleanup();
      return;
    }

    logger.info(
      {
        connectionId: connection.id,
        room: session.room,
        kind: session.kind,
        subjectId: session.subjectId,
      },
      'WebSocket connected'
    );
  };

  return (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    socket.on('error', (error: Error) => {
      logger.debug({ err: error }, 'Raw upgrade socket error');
    });

    void handleUpgrade(req, socket, head).catch((error: unknown) => {
      logger.error({ err: error }, 'Unhandled error during WebSocket upgrade');
      writeHttpUpgradeRejection(socket, 500, 'Internal server error', 'INTERNAL_ERROR');
    });
  };
}
