import { randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { SignJWT, exportJWK, generateKeyPair, type JSONWebKeySet } from 'jose';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createJwksVerifier } from '@orbit/auth-middleware';
import {
  DEFAULT_JWT_AUDIENCE,
  DEFAULT_JWT_ISSUER,
  WsServerEventSchema,
  parseAssignmentId,
  parseIncidentId,
  parseJurisdictionId,
  parseResponderId,
  parseSeqNumber,
  parseUnitId,
  type UserRole,
  type WsServerEvent,
} from '@orbit/contracts';
import { createLogger } from '@orbit/observability';
import {
  publishIncidentEvent,
  publishJurisdictionEvent,
  publishUnitEvent,
  realtimeIncidentChannel,
  realtimeJurisdictionChannel,
  realtimeUnitChannel,
} from '@orbit/redis';
import {
  InMemoryPubSubBroker,
  RealtimeAuthService,
  WS_OPCODES,
  WsFrameDecoder,
  computeWebSocketAcceptKey,
  createRealtimeGatewayApp,
  encodeWsCloseFrame,
  encodeWsFrame,
  jurisdictionRoom,
  loadRealtimeGatewayConfig,
  trackingRoom,
  unitRoom,
  type RealtimeGatewayApp,
} from '../src/app.js';

const ALLOWED_ORIGIN = 'http://localhost:3000';
const EVIL_ORIGIN = 'https://evil.example.com';
const TRACKING_SECRET = 'test-tracking-secret-at-least-32-chars-long!!';
const WRONG_TRACKING_SECRET = 'wrong-tracking-secret-at-least-32-chars-long!';

const JURISDICTION_A = parseJurisdictionId('11111111-1111-4111-8111-111111111111');
const JURISDICTION_B = parseJurisdictionId('22222222-2222-4222-8222-222222222222');
const USER_ADMIN_A = '33333333-3333-4333-8333-333333333333';
const USER_ADMIN_B = '44444444-4444-4444-8444-444444444444';
const USER_RESPONDER_1 = '55555555-5555-4555-8555-555555555555';
const USER_RESPONDER_2 = '66666666-6666-4666-8666-666666666666';
const INCIDENT_1 = parseIncidentId('77777777-7777-4777-8777-777777777777');
const INCIDENT_2 = parseIncidentId('88888888-8888-4888-8888-888888888888');
const RESPONDER_1 = parseResponderId('99999999-9999-4999-8999-999999999999');
const ASSIGNMENT_1 = parseAssignmentId('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
const ASSIGNMENT_2 = parseAssignmentId('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
const UNIT_1 = parseUnitId('AMB-101');
const UNIT_2 = parseUnitId('FIRE-202');

interface RawWsClient {
  readonly statusCode: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly events: WsServerEvent[];
  readonly pings: Buffer[];
  waitForEvent(
    predicate?: (event: WsServerEvent) => boolean,
    timeoutMs?: number
  ): Promise<WsServerEvent>;
  waitForPing(timeoutMs?: number): Promise<Buffer>;
  waitForClose(timeoutMs?: number): Promise<{ code: number; reason: string }>;
  sendRaw(buffer: Buffer): void;
  close(code?: number, reason?: string): void;
  destroy(): void;
}

interface UpgradeFailure {
  readonly statusCode: number;
  readonly body: string;
}

function isUpgradeFailure(value: RawWsClient | UpgradeFailure): value is UpgradeFailure {
  return !('events' in value);
}

async function openRawWs(options: {
  port: number;
  path: string;
  origin?: string | null;
  cookie?: string;
  headers?: Record<string, string>;
}): Promise<RawWsClient | UpgradeFailure> {
  const key = randomBytes(16).toString('base64');
  const expectedAccept = computeWebSocketAcceptKey(key);

  const headers: Record<string, string> = {
    Connection: 'Upgrade',
    Upgrade: 'websocket',
    'Sec-WebSocket-Key': key,
    'Sec-WebSocket-Version': '13',
    ...options.headers,
  };
  if (options.origin !== null) {
    headers['Origin'] = options.origin ?? ALLOWED_ORIGIN;
  }
  if (options.cookie !== undefined) {
    headers['Cookie'] = options.cookie;
  }

  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: options.port,
      path: options.path,
      headers,
    });

    req.once('error', reject);

    req.once('response', (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.once('end', () => {
        resolve({
          statusCode: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });

    req.once('upgrade', (res, socket, head) => {
      expect(res.headers['sec-websocket-accept']).toBe(expectedAccept);

      const decoder = new WsFrameDecoder({ requireMasked: false });
      const events: WsServerEvent[] = [];
      const pings: Buffer[] = [];
      const eventWaiters: Array<{
        predicate: (event: WsServerEvent) => boolean;
        resolve: (event: WsServerEvent) => void;
        timer: ReturnType<typeof setTimeout>;
      }> = [];
      const pingWaiters: Array<{
        resolve: (payload: Buffer) => void;
        timer: ReturnType<typeof setTimeout>;
      }> = [];
      let closeInfo: { code: number; reason: string } | null = null;
      const closeWaiters: Array<(info: { code: number; reason: string }) => void> = [];

      const finishClose = (code: number, reason: string): void => {
        if (closeInfo !== null) {
          return;
        }
        closeInfo = { code, reason };
        for (const waiter of closeWaiters.splice(0)) {
          waiter(closeInfo);
        }
      };

      const processChunk = (chunk: Buffer): void => {
        const result = decoder.push(chunk);
        for (const frame of result.frames) {
          if (frame.opcode === WS_OPCODES.TEXT) {
            const parsed = WsServerEventSchema.parse(JSON.parse(frame.payload.toString('utf8')));
            events.push(parsed);
            for (let i = eventWaiters.length - 1; i >= 0; i -= 1) {
              const waiter = eventWaiters[i];
              if (waiter !== undefined && waiter.predicate(parsed)) {
                clearTimeout(waiter.timer);
                eventWaiters.splice(i, 1);
                waiter.resolve(parsed);
              }
            }
          } else if (frame.opcode === WS_OPCODES.PING) {
            pings.push(frame.payload);
            for (const waiter of pingWaiters.splice(0)) {
              clearTimeout(waiter.timer);
              waiter.resolve(frame.payload);
            }
            if (!socket.destroyed && socket.writable) {
              socket.write(encodeWsFrame(WS_OPCODES.PONG, frame.payload, { masked: true }));
            }
          } else if (frame.opcode === WS_OPCODES.CLOSE) {
            const code = frame.payload.length >= 2 ? frame.payload.readUInt16BE(0) : 1000;
            const reason =
              frame.payload.length > 2 ? frame.payload.subarray(2).toString('utf8') : '';
            finishClose(code, reason);
          }
        }
      };

      socket.on('data', processChunk);
      socket.once('close', () => finishClose(1006, 'Socket closed'));
      socket.on('error', () => finishClose(1006, 'Socket error'));

      if (head.length > 0) {
        processChunk(head);
      }

      resolve({
        statusCode: res.statusCode ?? 0,
        headers: res.headers,
        events,
        pings,
        waitForEvent(predicate = () => true, timeoutMs = 2000): Promise<WsServerEvent> {
          const existing = events.find(predicate);
          if (existing !== undefined) {
            return Promise.resolve(existing);
          }
          return new Promise((resEvent, rejEvent) => {
            const timer = setTimeout(() => {
              const idx = eventWaiters.findIndex((w) => w.timer === timer);
              if (idx >= 0) {
                eventWaiters.splice(idx, 1);
              }
              rejEvent(new Error('Timed out waiting for WebSocket event'));
            }, timeoutMs);
            eventWaiters.push({ predicate, resolve: resEvent, timer });
          });
        },
        waitForPing(timeoutMs = 2000): Promise<Buffer> {
          const existing = pings[0];
          if (existing !== undefined) {
            return Promise.resolve(existing);
          }
          return new Promise((resPing, rejPing) => {
            const timer = setTimeout(() => {
              const idx = pingWaiters.findIndex((w) => w.timer === timer);
              if (idx >= 0) {
                pingWaiters.splice(idx, 1);
              }
              rejPing(new Error('Timed out waiting for WebSocket ping'));
            }, timeoutMs);
            pingWaiters.push({ resolve: resPing, timer });
          });
        },
        waitForClose(timeoutMs = 2000): Promise<{ code: number; reason: string }> {
          if (closeInfo !== null) {
            return Promise.resolve(closeInfo);
          }
          return new Promise((resClose, rejClose) => {
            const timer = setTimeout(() => {
              rejClose(new Error('Timed out waiting for WebSocket close'));
            }, timeoutMs);
            closeWaiters.push((info) => {
              clearTimeout(timer);
              resClose(info);
            });
          });
        },
        sendRaw(buffer: Buffer): void {
          socket.write(buffer);
        },
        close(code = 1000, reason = 'client close'): void {
          if (!socket.destroyed && socket.writable) {
            socket.end(encodeWsCloseFrame(code, reason, { masked: true }));
          }
        },
        destroy(): void {
          socket.destroy();
        },
      });
    });

    req.end();
  });
}

async function httpGet(port: number, path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    http
      .get({ hostname: '127.0.0.1', port, path }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.once('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      })
      .once('error', reject);
  });
}

async function waitForCondition(fn: () => boolean, timeoutMs = 1500): Promise<void> {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function makeIncidentDelta(
  jurisdictionId: typeof JURISDICTION_A,
  incidentId: typeof INCIDENT_1,
  seq: number
): WsServerEvent {
  const now = new Date().toISOString();
  return {
    type: 'incident.delta',
    jurisdictionId,
    incidentId,
    version: 1,
    seq: parseSeqNumber(seq),
    timestamp: now,
    incident: {
      id: incidentId,
      jurisdictionId,
      status: 'ai_analyzed',
      version: 1,
      callerPhone: null,
      callerLocation: { lat: 28.6139, lng: 77.209 },
      aiStatus: 'completed',
      aiClassification: 'ambulance',
      aiSeverity: 'high',
      aiSummary: 'Medical emergency reported',
      aiRecommendedDispatch: ['ambulance'],
      createdAt: now,
      updatedAt: now,
    },
  };
}

function makeMapDelta(jurisdictionId: typeof JURISDICTION_A, seq: number): WsServerEvent {
  const now = new Date().toISOString();
  return {
    type: 'map.delta',
    jurisdictionId,
    seq: parseSeqNumber(seq),
    timestamp: now,
    updates: [
      {
        responderId: RESPONDER_1,
        unitId: UNIT_1,
        serviceType: 'ambulance',
        status: 'on-duty',
        location: { lat: 28.62, lng: 77.21 },
        heading: 90,
        observedAt: now,
      },
    ],
  };
}

describe('@orbit/realtime-gateway', () => {
  let privateKey: CryptoKey;
  let jwks: JSONWebKeySet;
  let broker: InMemoryPubSubBroker;
  let app: RealtimeGatewayApp;
  let port: number;
  const openClients: RawWsClient[] = [];

  async function signAdminJwt(params: {
    sub: string;
    role: UserRole;
    jurisdictionId: string;
    unitId?: string;
  }): Promise<string> {
    return new SignJWT({
      email: `${params.role}@orbit.local`,
      role: params.role,
      jurisdictionId: params.jurisdictionId,
      jti: randomBytes(12).toString('hex'),
      ...(params.unitId !== undefined ? { unitId: params.unitId } : {}),
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'test-rsa-1' })
      .setSubject(params.sub)
      .setIssuer(DEFAULT_JWT_ISSUER)
      .setAudience(DEFAULT_JWT_AUDIENCE)
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(privateKey);
  }

  async function signTrackingJwt(params: {
    incidentId: string;
    secret?: string;
    expiresIn?: string;
  }): Promise<string> {
    return new SignJWT({
      incidentId: params.incidentId,
      scope: 'tracking',
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(`tracker:${params.incidentId}`)
      .setIssuedAt()
      .setExpirationTime(params.expiresIn ?? '1h')
      .sign(new TextEncoder().encode(params.secret ?? TRACKING_SECRET));
  }

  beforeAll(async () => {
    const keyPair = await generateKeyPair('RS256');
    privateKey = keyPair.privateKey;
    const publicJwk = await exportJWK(keyPair.publicKey);
    publicJwk.kid = 'test-rsa-1';
    publicJwk.alg = 'RS256';
    publicJwk.use = 'sig';
    jwks = { keys: [publicJwk] };
  });

  beforeEach(async () => {
    broker = new InMemoryPubSubBroker();
    const config = loadRealtimeGatewayConfig({
      NODE_ENV: 'test',
      PORT: '0',
      ALLOWED_ORIGINS: ALLOWED_ORIGIN,
      HEARTBEAT_INTERVAL_MS: '80',
      TRACKING_TOKEN_SECRET: TRACKING_SECRET,
      MAX_CONNECTIONS_PER_ROOM: '10',
    });

    const verifier = createJwksVerifier({
      getJwks: async () => jwks,
      issuer: DEFAULT_JWT_ISSUER,
      audience: DEFAULT_JWT_AUDIENCE,
    });

    app = createRealtimeGatewayApp({
      config,
      subscriber: broker.createSubscriber(),
      jwksVerifier: verifier,
      logger: createLogger({ service: 'realtime-gateway-test', level: 'silent' }),
      autoStartHeartbeat: false,
    });

    await new Promise<void>((resolve) => {
      app.server.listen(0, '127.0.0.1', () => resolve());
    });
    port = (app.server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    for (const client of openClients.splice(0)) {
      client.destroy();
    }
    await app.close();
  });

  it('serves /healthz, /readyz, /metrics, and 404 for unknown paths', async () => {
    const health = await httpGet(port, '/healthz');
    expect(health.status).toBe(200);
    expect(JSON.parse(health.body)).toEqual({ status: 'ok', service: 'realtime-gateway' });

    const ready = await httpGet(port, '/readyz');
    expect(ready.status).toBe(200);
    expect(JSON.parse(ready.body)).toMatchObject({ status: 'ready', connections: 0, rooms: 0 });

    const metrics = await httpGet(port, '/metrics');
    expect(metrics.status).toBe(200);
    expect(metrics.body).toContain('realtime_active_connections');

    const missing = await httpGet(port, '/nope');
    expect(missing.status).toBe(404);
  });

  it('rejects unauthorized upgrades (401) and bad or missing Origin headers (403)', async () => {
    const validAdminToken = await signAdminJwt({
      sub: USER_ADMIN_A,
      role: 'admin',
      jurisdictionId: JURISDICTION_A,
    });

    const missingCookie = await openRawWs({ port, path: '/ws/admin' });
    expect(isUpgradeFailure(missingCookie)).toBe(true);
    if (isUpgradeFailure(missingCookie)) {
      expect(missingCookie.statusCode).toBe(401);
    }

    const badCookie = await openRawWs({
      port,
      path: '/ws/admin',
      cookie: 'orbit_admin_jwt=not-a-valid-jwt',
    });
    expect(isUpgradeFailure(badCookie)).toBe(true);
    if (isUpgradeFailure(badCookie)) {
      expect(badCookie.statusCode).toBe(401);
    }

    const evilOrigin = await openRawWs({
      port,
      path: '/ws/admin',
      origin: EVIL_ORIGIN,
      cookie: `orbit_admin_jwt=${encodeURIComponent(validAdminToken)}`,
    });
    expect(isUpgradeFailure(evilOrigin)).toBe(true);
    if (isUpgradeFailure(evilOrigin)) {
      expect(evilOrigin.statusCode).toBe(403);
    }

    const missingOrigin = await openRawWs({
      port,
      path: '/ws/admin',
      origin: null,
      cookie: `orbit_admin_jwt=${encodeURIComponent(validAdminToken)}`,
    });
    expect(isUpgradeFailure(missingOrigin)).toBe(true);
    if (isUpgradeFailure(missingOrigin)) {
      expect(missingOrigin.statusCode).toBe(403);
    }

    const missingTrackingToken = await openRawWs({
      port,
      path: `/ws/track/${INCIDENT_1}`,
    });
    expect(isUpgradeFailure(missingTrackingToken)).toBe(true);
    if (isUpgradeFailure(missingTrackingToken)) {
      expect(missingTrackingToken.statusCode).toBe(401);
    }

    const badSecretToken = await signTrackingJwt({
      incidentId: INCIDENT_1,
      secret: WRONG_TRACKING_SECRET,
    });
    const wrongSecret = await openRawWs({
      port,
      path: `/ws/track/${INCIDENT_1}?token=${encodeURIComponent(badSecretToken)}`,
    });
    expect(isUpgradeFailure(wrongSecret)).toBe(true);
    if (isUpgradeFailure(wrongSecret)) {
      expect(wrongSecret.statusCode).toBe(401);
    }

    const responderToken = await signAdminJwt({
      sub: USER_RESPONDER_1,
      role: 'responder',
      jurisdictionId: JURISDICTION_A,
    });
    const responderOnAdmin = await openRawWs({
      port,
      path: '/ws/admin',
      cookie: `orbit_admin_jwt=${encodeURIComponent(responderToken)}`,
    });
    expect(isUpgradeFailure(responderOnAdmin)).toBe(true);
    if (isUpgradeFailure(responderOnAdmin)) {
      expect(responderOnAdmin.statusCode).toBe(403);
    }

    const adminOnResponder = await openRawWs({
      port,
      path: `/ws/responder?unitId=${UNIT_1}`,
      cookie: `orbit_admin_jwt=${encodeURIComponent(validAdminToken)}`,
    });
    expect(isUpgradeFailure(adminOnResponder)).toBe(true);
    if (isUpgradeFailure(adminOnResponder)) {
      expect(adminOnResponder.statusCode).toBe(403);
    }

    const trackingMismatch = await signTrackingJwt({ incidentId: INCIDENT_1 });
    const wrongIncident = await openRawWs({
      port,
      path: `/ws/track/${INCIDENT_2}?token=${encodeURIComponent(trackingMismatch)}`,
    });
    expect(isUpgradeFailure(wrongIncident)).toBe(true);
    if (isUpgradeFailure(wrongIncident)) {
      expect(wrongIncident.statusCode).toBe(403);
    }
  });

  it('scopes admin incident.delta and map.delta strictly per jurisdiction with zero leakage', async () => {
    const tokenA = await signAdminJwt({
      sub: USER_ADMIN_A,
      role: 'dispatcher',
      jurisdictionId: JURISDICTION_A,
    });
    const tokenB = await signAdminJwt({
      sub: USER_ADMIN_B,
      role: 'admin',
      jurisdictionId: JURISDICTION_B,
    });

    const clientA = await openRawWs({
      port,
      path: '/ws/admin',
      cookie: `orbit_admin_jwt=${encodeURIComponent(tokenA)}`,
    });
    const clientB = await openRawWs({
      port,
      path: '/ws/admin',
      cookie: `orbit_admin_jwt=${encodeURIComponent(tokenB)}`,
    });

    expect(isUpgradeFailure(clientA)).toBe(false);
    expect(isUpgradeFailure(clientB)).toBe(false);
    if (isUpgradeFailure(clientA) || isUpgradeFailure(clientB)) {
      return;
    }
    openClients.push(clientA, clientB);

    await waitForCondition(
      () =>
        broker.getSubscribedChannels().includes(realtimeJurisdictionChannel(JURISDICTION_A)) &&
        broker.getSubscribedChannels().includes(realtimeJurisdictionChannel(JURISDICTION_B))
    );

    const incidentA = makeIncidentDelta(JURISDICTION_A, INCIDENT_1, 1);
    const mapA = makeMapDelta(JURISDICTION_A, 1);
    const incidentB = makeIncidentDelta(JURISDICTION_B, INCIDENT_2, 1);

    await publishJurisdictionEvent(broker, JURISDICTION_A, incidentA);
    await publishJurisdictionEvent(broker, JURISDICTION_A, mapA);
    await publishJurisdictionEvent(broker, JURISDICTION_B, incidentB);
    // Spoofed cross-jurisdiction payload accidentally published on A's channel must be dropped.
    await publishJurisdictionEvent(broker, JURISDICTION_A, incidentB);

    const aIncident = await clientA.waitForEvent((e) => e.type === 'incident.delta');
    const aMap = await clientA.waitForEvent((e) => e.type === 'map.delta');
    const bIncident = await clientB.waitForEvent((e) => e.type === 'incident.delta');

    expect(aIncident.type).toBe('incident.delta');
    expect(aMap.type).toBe('map.delta');
    expect(bIncident.type).toBe('incident.delta');
    if (aIncident.type === 'incident.delta' && bIncident.type === 'incident.delta') {
      expect(aIncident.jurisdictionId).toBe(JURISDICTION_A);
      expect(bIncident.jurisdictionId).toBe(JURISDICTION_B);
    }

    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(clientA.events).toHaveLength(2);
    expect(clientB.events).toHaveLength(1);
    expect(
      clientA.events.every(
        (e) =>
          (e.type === 'incident.delta' || e.type === 'map.delta') &&
          e.jurisdictionId === JURISDICTION_A
      )
    ).toBe(true);
    expect(app.roomManager.getConnectionCount(jurisdictionRoom(JURISDICTION_A))).toBe(1);
    expect(app.roomManager.getConnectionCount(jurisdictionRoom(JURISDICTION_B))).toBe(1);
  });

  it('routes responder assignment.delta strictly to matching unitId', async () => {
    const token1 = await signAdminJwt({
      sub: USER_RESPONDER_1,
      role: 'responder',
      jurisdictionId: JURISDICTION_A,
    });
    const token2 = await signAdminJwt({
      sub: USER_RESPONDER_2,
      role: 'responder',
      jurisdictionId: JURISDICTION_A,
    });

    const unit1Client = await openRawWs({
      port,
      path: `/ws/responder?unitId=${UNIT_1}`,
      cookie: `orbit_admin_jwt=${encodeURIComponent(token1)}`,
    });
    const unit2Client = await openRawWs({
      port,
      path: `/ws/responder?unitId=${UNIT_2}`,
      cookie: `orbit_admin_jwt=${encodeURIComponent(token2)}`,
    });

    expect(isUpgradeFailure(unit1Client)).toBe(false);
    expect(isUpgradeFailure(unit2Client)).toBe(false);
    if (isUpgradeFailure(unit1Client) || isUpgradeFailure(unit2Client)) {
      return;
    }
    openClients.push(unit1Client, unit2Client);

    await waitForCondition(
      () =>
        broker.getSubscribedChannels().includes(realtimeUnitChannel(UNIT_1)) &&
        broker.getSubscribedChannels().includes(realtimeUnitChannel(UNIT_2))
    );

    const now = new Date().toISOString();
    await publishUnitEvent(broker, UNIT_1, {
      type: 'assignment.delta',
      unitId: UNIT_1,
      assignmentId: ASSIGNMENT_1,
      incidentId: INCIDENT_1,
      status: 'reserved',
      seq: parseSeqNumber(0),
      timestamp: now,
    });
    await publishUnitEvent(broker, UNIT_2, {
      type: 'assignment.delta',
      unitId: UNIT_2,
      assignmentId: ASSIGNMENT_2,
      incidentId: INCIDENT_2,
      status: 'calling',
      seq: parseSeqNumber(0),
      timestamp: now,
    });

    const event1 = await unit1Client.waitForEvent((e) => e.type === 'assignment.delta');
    const event2 = await unit2Client.waitForEvent((e) => e.type === 'assignment.delta');
    expect(event1.type === 'assignment.delta' && event1.unitId).toBe(UNIT_1);
    expect(event2.type === 'assignment.delta' && event2.unitId).toBe(UNIT_2);
    expect(event1.seq).toBe(1);
    expect(event2.seq).toBe(1);

    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(unit1Client.events).toHaveLength(1);
    expect(unit2Client.events).toHaveLength(1);
    expect(app.roomManager.getConnectionCount(unitRoom(UNIT_1))).toBe(1);
  });

  it('routes tracking.delta strictly to matching incidentId and supports trackingToken alias', async () => {
    const token1 = await signTrackingJwt({ incidentId: INCIDENT_1 });
    const token2 = await signTrackingJwt({ incidentId: INCIDENT_2 });

    const client1 = await openRawWs({
      port,
      path: `/ws/track/${INCIDENT_1}?token=${encodeURIComponent(token1)}`,
    });
    const client2 = await openRawWs({
      port,
      path: `/ws/track/${INCIDENT_2}?trackingToken=${encodeURIComponent(token2)}`,
    });

    expect(isUpgradeFailure(client1)).toBe(false);
    expect(isUpgradeFailure(client2)).toBe(false);
    if (isUpgradeFailure(client1) || isUpgradeFailure(client2)) {
      return;
    }
    openClients.push(client1, client2);

    await waitForCondition(
      () =>
        broker.getSubscribedChannels().includes(realtimeIncidentChannel(INCIDENT_1)) &&
        broker.getSubscribedChannels().includes(realtimeIncidentChannel(INCIDENT_2))
    );

    const now = new Date().toISOString();
    await publishIncidentEvent(broker, INCIDENT_1, {
      type: 'tracking.delta',
      incidentId: INCIDENT_1,
      incidentStatus: 'dispatched',
      seq: parseSeqNumber(1),
      timestamp: now,
      etaSeconds: 240,
      unitLocation: { lat: 28.61, lng: 77.22 },
      polyline: 'abc123',
    });
    await publishIncidentEvent(broker, INCIDENT_2, {
      type: 'tracking.delta',
      incidentId: INCIDENT_2,
      incidentStatus: 'approved',
      seq: parseSeqNumber(1),
      timestamp: now,
    });

    const track1 = await client1.waitForEvent((e) => e.type === 'tracking.delta');
    const track2 = await client2.waitForEvent((e) => e.type === 'tracking.delta');

    expect(track1.type === 'tracking.delta' && track1.incidentId).toBe(INCIDENT_1);
    expect(track2.type === 'tracking.delta' && track2.incidentId).toBe(INCIDENT_2);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(client1.events).toHaveLength(1);
    expect(client2.events).toHaveLength(1);
    expect(app.roomManager.getConnectionCount(trackingRoom(INCIDENT_1))).toBe(1);
  });

  it('emits heartbeat events with monotonic seq and WS pings', async () => {
    const token = await signAdminJwt({
      sub: USER_ADMIN_A,
      role: 'supervisor',
      jurisdictionId: JURISDICTION_A,
    });
    const client = await openRawWs({
      port,
      path: '/ws/admin',
      cookie: `orbit_admin_jwt=${encodeURIComponent(token)}`,
    });
    expect(isUpgradeFailure(client)).toBe(false);
    if (isUpgradeFailure(client)) {
      return;
    }
    openClients.push(client);

    app.startHeartbeat();

    const first = await client.waitForEvent((e) => e.type === 'heartbeat' && e.seq === 1);
    const second = await client.waitForEvent((e) => e.type === 'heartbeat' && e.seq === 2);
    await client.waitForPing();

    expect(first.type).toBe('heartbeat');
    expect(second.type).toBe('heartbeat');
    expect(second.seq).toBeGreaterThan(first.seq);
    expect(client.pings.length).toBeGreaterThanOrEqual(1);
  });

  it('cleans up rooms and unsubscribes Pub/Sub channels on disconnect', async () => {
    const token = await signAdminJwt({
      sub: USER_ADMIN_A,
      role: 'admin',
      jurisdictionId: JURISDICTION_A,
    });
    const client = await openRawWs({
      port,
      path: '/ws/admin',
      cookie: `orbit_admin_jwt=${encodeURIComponent(token)}`,
    });
    expect(isUpgradeFailure(client)).toBe(false);
    if (isUpgradeFailure(client)) {
      return;
    }

    const channel = realtimeJurisdictionChannel(JURISDICTION_A);
    await waitForCondition(() => broker.getSubscribedChannels().includes(channel));
    expect(app.roomManager.getConnectionCount()).toBe(1);
    expect(app.roomManager.getRoomCount()).toBe(1);

    client.close(1000, 'Done');
    await waitForCondition(() => app.roomManager.getConnectionCount() === 0);
    await waitForCondition(() => !broker.getSubscribedChannels().includes(channel));
    expect(app.roomManager.getRoomCount()).toBe(0);
  });

  it('enforces RFC 6455 masking, payload limit, and fragmentation handling', async () => {
    const decoder = new WsFrameDecoder({ requireMasked: true, maxPayloadBytes: 64 });

    const unmasked = encodeWsFrame(WS_OPCODES.TEXT, Buffer.from('hi'), { masked: false });
    expect(decoder.push(unmasked).error?.code).toBe(1002);

    const fragDecoder = new WsFrameDecoder({ requireMasked: true, maxPayloadBytes: 64 });
    const part1 = encodeWsFrame(WS_OPCODES.TEXT, Buffer.from('hel'), { masked: true, fin: false });
    const ping = encodeWsFrame(WS_OPCODES.PING, Buffer.from('p'), { masked: true, fin: true });
    const part2 = encodeWsFrame(WS_OPCODES.CONTINUATION, Buffer.from('lo'), {
      masked: true,
      fin: true,
    });
    const combined = Buffer.concat([part1, ping, part2]);
    // Feed byte-by-byte to exercise partial boundary parsing.
    const collected = [];
    for (let i = 0; i < combined.length; i += 1) {
      const out = fragDecoder.push(combined.subarray(i, i + 1));
      expect(out.error).toBeUndefined();
      collected.push(...out.frames);
    }
    expect(collected).toHaveLength(2);
    expect(collected[0]?.opcode).toBe(WS_OPCODES.PING);
    expect(collected[1]?.opcode).toBe(WS_OPCODES.TEXT);
    expect(collected[1]?.payload.toString('utf8')).toBe('hello');

    const token = await signAdminJwt({
      sub: USER_ADMIN_A,
      role: 'admin',
      jurisdictionId: JURISDICTION_A,
    });
    const client = await openRawWs({
      port,
      path: '/ws/admin',
      cookie: `orbit_admin_jwt=${encodeURIComponent(token)}`,
    });
    expect(isUpgradeFailure(client)).toBe(false);
    if (isUpgradeFailure(client)) {
      return;
    }
    openClients.push(client);

    const oversized = encodeWsFrame(WS_OPCODES.TEXT, Buffer.alloc(65_537, 0x61), { masked: true });
    client.sendRaw(oversized);
    const closed = await client.waitForClose();
    expect(closed.code).toBe(1009);
  });

  it('verifies RS256 tracking capability tokens via JWKS and enforces incidentId match', async () => {
    const rsTrackingToken = await new SignJWT({
      incidentId: INCIDENT_1,
      jurisdictionId: JURISDICTION_A,
      scope: 'tracking',
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'test-rsa-1' })
      .setSubject(`tracking:${INCIDENT_1}`)
      .setIssuer(DEFAULT_JWT_ISSUER)
      .setAudience(DEFAULT_JWT_AUDIENCE)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(privateKey);

    const okClient = await openRawWs({
      port,
      path: `/ws/track/${INCIDENT_1}?token=${encodeURIComponent(rsTrackingToken)}`,
    });
    expect(isUpgradeFailure(okClient)).toBe(false);
    if (!isUpgradeFailure(okClient)) {
      openClients.push(okClient);
    }

    const wrongIncident = await openRawWs({
      port,
      path: `/ws/track/${INCIDENT_2}?token=${encodeURIComponent(rsTrackingToken)}`,
    });
    expect(isUpgradeFailure(wrongIncident)).toBe(true);
    if (isUpgradeFailure(wrongIncident)) {
      expect(wrongIncident.statusCode).toBe(403);
    }

    // RS256 tracking token missing jurisdictionId -> 401
    const missingJurisdictionToken = await new SignJWT({
      incidentId: INCIDENT_1,
      scope: 'tracking',
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'test-rsa-1' })
      .setSubject(`tracking:${INCIDENT_1}`)
      .setIssuer(DEFAULT_JWT_ISSUER)
      .setAudience(DEFAULT_JWT_AUDIENCE)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(privateKey);

    const missingJurisdictionRes = await openRawWs({
      port,
      path: `/ws/track/${INCIDENT_1}?token=${encodeURIComponent(missingJurisdictionToken)}`,
    });
    expect(isUpgradeFailure(missingJurisdictionRes)).toBe(true);
    if (isUpgradeFailure(missingJurisdictionRes)) {
      expect(missingJurisdictionRes.statusCode).toBe(401);
    }

    // AuthenticatedWsSession preserves jurisdictionId for valid RS256 tracking tokens
    const authResult = await app.authService.authenticateUpgrade(
      {
        headers: { origin: ALLOWED_ORIGIN },
      } as http.IncomingMessage,
      { kind: 'tracking', incidentId: INCIDENT_1 },
      new URLSearchParams({ token: rsTrackingToken })
    );
    expect(authResult.ok).toBe(true);
    if (authResult.ok && authResult.session.kind === 'tracking') {
      expect(authResult.session.jurisdictionId).toBe(JURISDICTION_A);
    }
  });

  it('enforces responder unit ownership in production and rejects unitId mismatches with 403', async () => {
    const responderToken = await signAdminJwt({
      sub: USER_RESPONDER_1,
      role: 'responder',
      jurisdictionId: JURISDICTION_A,
    });

    // Header x-orbit-unit-id mismatch against query unitId -> 403
    const headerMismatch = await openRawWs({
      port,
      path: `/ws/responder?unitId=${UNIT_1}`,
      cookie: `orbit_admin_jwt=${encodeURIComponent(responderToken)}`,
      headers: { 'x-orbit-unit-id': UNIT_2 },
    });
    expect(isUpgradeFailure(headerMismatch)).toBe(true);
    if (isUpgradeFailure(headerMismatch)) {
      expect(headerMismatch.statusCode).toBe(403);
    }

    const verifier = createJwksVerifier({
      getJwks: async () => jwks,
      issuer: DEFAULT_JWT_ISSUER,
      audience: DEFAULT_JWT_AUDIENCE,
    });

    // Production mode without resolveResponderUnitId fails closed with 403
    const prodApp = createRealtimeGatewayApp({
      config: loadRealtimeGatewayConfig({
        NODE_ENV: 'production',
        PORT: '0',
        ALLOWED_ORIGINS: ALLOWED_ORIGIN,
        TRACKING_TOKEN_SECRET: TRACKING_SECRET,
      }),
      subscriber: new InMemoryPubSubBroker().createSubscriber(),
      jwksVerifier: verifier,
      logger: createLogger({ service: 'realtime-prod-test', level: 'silent' }),
      autoStartHeartbeat: false,
    });
    await new Promise<void>((resolve) => {
      prodApp.server.listen(0, '127.0.0.1', () => resolve());
    });
    const prodPort = (prodApp.server.address() as AddressInfo).port;
    try {
      const denied = await openRawWs({
        port: prodPort,
        path: `/ws/responder?unitId=${UNIT_2}`,
        cookie: `orbit_admin_jwt=${encodeURIComponent(responderToken)}`,
      });
      expect(isUpgradeFailure(denied)).toBe(true);
      if (isUpgradeFailure(denied)) {
        expect(denied.statusCode).toBe(403);
      }

      // A verified JWT unitId claim allows matching unit and rejects mismatch
      const unitClaimVerifier = {
        verifyAdminJwt: async () => {
          const base = await verifier.verifyAdminJwt(responderToken);
          return { ...base, unitId: UNIT_1 } as typeof base;
        },
        verifyTrackingToken: verifier.verifyTrackingToken.bind(verifier),
      };
      const claimAuth = await new RealtimeAuthService({
        nodeEnv: 'production',
        allowedOrigins: [ALLOWED_ORIGIN],
        adminJwtVerifier: unitClaimVerifier,
      }).authenticateUpgrade(
        {
          headers: {
            origin: ALLOWED_ORIGIN,
            cookie: `orbit_admin_jwt=${encodeURIComponent(responderToken)}`,
          },
        } as http.IncomingMessage,
        { kind: 'responder', unitId: UNIT_2 },
        new URLSearchParams({ unitId: UNIT_2 })
      );
      expect(claimAuth.ok).toBe(false);
      if (!claimAuth.ok) {
        expect(claimAuth.statusCode).toBe(403);
      }
    } finally {
      await prodApp.close();
    }

    // With resolveResponderUnitId, mismatched requested unitId is rejected with 403
    const resolvedApp = createRealtimeGatewayApp({
      config: loadRealtimeGatewayConfig({
        NODE_ENV: 'production',
        PORT: '0',
        ALLOWED_ORIGINS: ALLOWED_ORIGIN,
        TRACKING_TOKEN_SECRET: TRACKING_SECRET,
      }),
      subscriber: new InMemoryPubSubBroker().createSubscriber(),
      jwksVerifier: verifier,
      resolveResponderUnitId: async () => UNIT_1,
      logger: createLogger({ service: 'realtime-resolver-test', level: 'silent' }),
      autoStartHeartbeat: false,
    });
    await new Promise<void>((resolve) => {
      resolvedApp.server.listen(0, '127.0.0.1', () => resolve());
    });
    const resolvedPort = (resolvedApp.server.address() as AddressInfo).port;
    try {
      const mismatched = await openRawWs({
        port: resolvedPort,
        path: `/ws/responder?unitId=${UNIT_2}`,
        cookie: `orbit_admin_jwt=${encodeURIComponent(responderToken)}`,
      });
      expect(isUpgradeFailure(mismatched)).toBe(true);
      if (isUpgradeFailure(mismatched)) {
        expect(mismatched.statusCode).toBe(403);
      }

      const matched = await openRawWs({
        port: resolvedPort,
        path: `/ws/responder?unitId=${UNIT_1}`,
        cookie: `orbit_admin_jwt=${encodeURIComponent(responderToken)}`,
      });
      expect(isUpgradeFailure(matched)).toBe(false);
      if (!isUpgradeFailure(matched)) {
        matched.destroy();
      }
    } finally {
      await resolvedApp.close();
    }
  });

  it('allows unauthenticated /ws/responder upgrades in non-production when unitId is provided', async () => {
    const anonConnected = await openRawWs({
      port,
      path: `/ws/responder?unitId=${UNIT_1}`,
    });
    expect(isUpgradeFailure(anonConnected)).toBe(false);
    if (!isUpgradeFailure(anonConnected)) {
      anonConnected.destroy();
    }

    const anonMissingUnit = await openRawWs({
      port,
      path: '/ws/responder',
    });
    expect(isUpgradeFailure(anonMissingUnit)).toBe(true);
    if (isUpgradeFailure(anonMissingUnit)) {
      expect(anonMissingUnit.statusCode).toBe(401);
    }
  });
});
