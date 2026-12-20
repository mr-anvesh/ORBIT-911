import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { JwksVerifier } from '@orbit/auth-middleware';
import type { AdminJwtClaims, UnitId } from '@orbit/contracts';
import {
  Gauge,
  createLogger,
  createServiceMetrics,
  type Logger,
  type ServiceMetrics,
} from '@orbit/observability';
import type { RealtimeGatewayConfig } from './config/index.js';
import { createUpgradeController } from './controllers/upgrade-controller.js';
import { PubSubBridge, type PubSubSubscriber } from './services/pubsub-bridge.js';
import { RealtimeAuthService } from './services/realtime-auth.js';
import { RoomManager } from './services/room-manager.js';

export { loadRealtimeGatewayConfig, type RealtimeGatewayConfig } from './config/index.js';
export {
  InMemoryPubSubBroker,
  PubSubBridge,
  channelForRoom,
  resolveAuthorizedRoomForMessage,
  type PubSubSubscriber,
} from './services/pubsub-bridge.js';
export {
  RealtimeAuthService,
  type AuthenticatedWsSession,
  type RealtimeAuthResult,
} from './services/realtime-auth.js';
export {
  RoomManager,
  jurisdictionRoom,
  trackingRoom,
  unitRoom,
  type RoomKey,
  type WsClientHandle,
} from './services/room-manager.js';
export {
  WsFrameDecoder,
  WS_OPCODES,
  computeWebSocketAcceptKey,
  encodeWsCloseFrame,
  encodeWsFrame,
} from './utils/ws-protocol.js';

export interface CreateRealtimeGatewayAppOptions {
  readonly config: RealtimeGatewayConfig;
  readonly subscriber: PubSubSubscriber;
  readonly jwksVerifier?: Pick<JwksVerifier, 'verifyAdminJwt'> &
    Partial<Pick<JwksVerifier, 'verifyTrackingToken'>>;
  readonly resolveResponderUnitId?: (
    claims: AdminJwtClaims,
    requestedUnitId: string | undefined
  ) => Promise<UnitId | undefined> | UnitId | undefined;
  readonly checkReadiness?: () => Promise<boolean> | boolean;
  readonly logger?: Logger;
  readonly metrics?: ServiceMetrics;
  readonly autoStartHeartbeat?: boolean;
}

export interface RealtimeGatewayApp {
  readonly server: Server;
  readonly roomManager: RoomManager;
  readonly pubsubBridge: PubSubBridge;
  readonly authService: RealtimeAuthService;
  readonly logger: Logger;
  readonly metrics: ServiceMetrics;
  startHeartbeat(): void;
  stopHeartbeat(): void;
  close(): Promise<void>;
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload, 'utf8'),
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(payload);
}

/**
 * Constructs and wires the `@orbit/realtime-gateway` HTTP + RFC 6455 WebSocket server
 * without binding a network port, enabling isolated in-process tests on ephemeral ports.
 */
export function createRealtimeGatewayApp(
  options: CreateRealtimeGatewayAppOptions
): RealtimeGatewayApp {
  const logger = options.logger ?? createLogger({ service: 'realtime-gateway' });
  const metrics =
    options.metrics ?? createServiceMetrics('realtime-gateway', { collectDefaultMetrics: false });

  const activeConnectionsGauge = new Gauge({
    name: 'realtime_active_connections',
    help: 'Number of active WebSocket connections held by the realtime gateway',
    registers: [metrics.registry],
  });
  const activeRoomsGauge = new Gauge({
    name: 'realtime_active_rooms',
    help: 'Number of active scoped rooms held by the realtime gateway',
    registers: [metrics.registry],
  });

  const roomManager = new RoomManager({
    maxConnectionsPerRoom: options.config.maxConnectionsPerRoom,
    logger,
  });

  const syncGauges = (): void => {
    activeConnectionsGauge.set(roomManager.getConnectionCount());
    activeRoomsGauge.set(roomManager.getRoomCount());
  };

  const pubsubBridge = new PubSubBridge({
    subscriber: options.subscriber,
    roomManager,
    logger,
  });
  pubsubBridge.start();

  const jwksVerifier = options.jwksVerifier;
  const authService = new RealtimeAuthService({
    nodeEnv: options.config.nodeEnv,
    allowedOrigins: options.config.allowedOrigins,
    adminJwtCookieName: options.config.adminJwtCookieName,
    ...(jwksVerifier !== undefined
      ? {
          adminJwtVerifier: jwksVerifier,
          ...(jwksVerifier.verifyTrackingToken !== undefined
            ? {
                trackingTokenVerifier: {
                  verifyTrackingToken: jwksVerifier.verifyTrackingToken.bind(jwksVerifier),
                },
              }
            : {}),
        }
      : {}),
    ...(options.config.trackingTokenSecret !== undefined
      ? { trackingTokenSecret: options.config.trackingTokenSecret }
      : {}),
    ...(options.resolveResponderUnitId !== undefined
      ? { resolveResponderUnitId: options.resolveResponderUnitId }
      : {}),
  });

  const handleHttpRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method ?? 'GET').toUpperCase();
    const rawUrl = req.url ?? '/';
    let pathname = '/';
    try {
      pathname = new URL(rawUrl, 'http://localhost').pathname;
    } catch {
      sendJson(res, 400, { error: { code: 'VALIDATION_ERROR', message: 'Malformed URL' } });
      return;
    }

    if (method === 'GET' && pathname === '/healthz') {
      sendJson(res, 200, {
        status: 'ok',
        service: metrics.serviceName,
      });
      return;
    }

    if (method === 'GET' && pathname === '/readyz') {
      let ready = pubsubBridge.isStarted();
      if (ready && options.checkReadiness !== undefined) {
        try {
          ready = await options.checkReadiness();
        } catch (error) {
          logger.error({ err: error }, 'Readiness check failed');
          ready = false;
        }
      }
      sendJson(res, ready ? 200 : 503, {
        status: ready ? 'ready' : 'not_ready',
        connections: roomManager.getConnectionCount(),
        rooms: roomManager.getRoomCount(),
      });
      return;
    }

    if (method === 'GET' && pathname === '/metrics') {
      syncGauges();
      const rendered = await metrics.renderMetrics();
      res.writeHead(200, {
        'Content-Type': metrics.contentType,
        'Content-Length': Buffer.byteLength(rendered, 'utf8'),
      });
      res.end(rendered);
      return;
    }

    sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'Not found' } });
  };

  const server = http.createServer((req, res) => {
    void handleHttpRequest(req, res).catch((error: unknown) => {
      logger.error({ err: error }, 'Unhandled HTTP request error');
      if (!res.headersSent) {
        sendJson(res, 500, {
          error: { code: 'INTERNAL_ERROR', message: 'Internal server error' },
        });
      } else {
        res.end();
      }
    });
  });

  const upgradeHandler = createUpgradeController({
    authService,
    roomManager,
    pubsubBridge,
    maxPayloadBytes: options.config.wsMaxPayloadBytes,
    logger,
    onConnectionChange: syncGauges,
  });

  server.on('upgrade', upgradeHandler);

  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  const startHeartbeat = (): void => {
    if (heartbeatTimer !== null) {
      return;
    }
    heartbeatTimer = setInterval(() => {
      roomManager.sendHeartbeat();
      syncGauges();
    }, options.config.heartbeatIntervalMs);
    heartbeatTimer.unref();
  };

  const stopHeartbeat = (): void => {
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  };

  if (options.autoStartHeartbeat !== false) {
    startHeartbeat();
  }

  let closingPromise: Promise<void> | null = null;

  const close = (): Promise<void> => {
    if (closingPromise !== null) {
      return closingPromise;
    }
    closingPromise = (async (): Promise<void> => {
      stopHeartbeat();
      roomManager.closeAll(1001, 'Server shutting down');
      syncGauges();
      await pubsubBridge.stop();

      if (server.listening) {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => {
            if (error !== undefined) {
              reject(error);
              return;
            }
            resolve();
          });
        });
      }
    })();

    return closingPromise;
  };

  return {
    server,
    roomManager,
    pubsubBridge,
    authService,
    logger,
    metrics,
    startHeartbeat,
    stopHeartbeat,
    close,
  };
}
