import type { IncomingMessage } from 'node:http';
import { decodeProtectedHeader, errors as joseErrors, jwtVerify } from 'jose';
import { DEFAULT_ADMIN_JWT_COOKIE_NAME, type JwksVerifier } from '@orbit/auth-middleware';
import {
  IncidentIdSchema,
  TrackingTokenClaimsSchema,
  UnitIdSchema,
  isDomainError,
  type AdminJwtClaims,
  type DomainErrorCode,
  type IncidentId,
  type TrackingTokenClaims,
  type UnitId,
  type UserRole,
} from '@orbit/contracts';
import { normalizeHttpOrigin } from '../config/index.js';
import type { WsRouteMatch } from '../routes/ws-routes.js';
import { jurisdictionRoom, trackingRoom, unitRoom, type RoomKey } from './room-manager.js';

const ADMIN_ROUTE_ROLES = new Set<UserRole>(['admin', 'dispatcher', 'supervisor']);
const RESPONDER_ROUTE_ROLES = new Set<UserRole>(['responder']);

export type AuthenticatedWsSession =
  | {
      readonly kind: 'admin';
      readonly room: RoomKey;
      readonly claims: AdminJwtClaims;
      readonly subjectId: string;
    }
  | {
      readonly kind: 'responder';
      readonly room: RoomKey;
      readonly claims: AdminJwtClaims;
      readonly unitId: UnitId;
      readonly subjectId: string;
    }
  | {
      readonly kind: 'tracking';
      readonly room: RoomKey;
      readonly claims: TrackingTokenClaims;
      readonly incidentId: IncidentId;
      readonly subjectId: string;
    };

export type RealtimeAuthFailure = {
  readonly ok: false;
  readonly statusCode: 401 | 403;
  readonly code: DomainErrorCode;
  readonly message: string;
};

export type RealtimeAuthResult =
  { readonly ok: true; readonly session: AuthenticatedWsSession } | RealtimeAuthFailure;

export interface RealtimeAuthServiceOptions {
  readonly allowedOrigins: readonly string[];
  readonly adminJwtVerifier?: Pick<JwksVerifier, 'verifyAdminJwt'>;
  readonly trackingTokenVerifier?: Pick<JwksVerifier, 'verifyTrackingToken'>;
  readonly adminJwtCookieName?: string;
  readonly trackingTokenSecret?: string;
  readonly trackingTokenIssuer?: string;
  readonly trackingTokenAudience?: string;
  readonly resolveResponderUnitId?: (
    claims: AdminJwtClaims,
    requestedUnitId: string | undefined
  ) => Promise<UnitId | undefined> | UnitId | undefined;
}

function decodeCookieValue(rawValue: string): string {
  try {
    return decodeURIComponent(rawValue);
  } catch {
    return rawValue;
  }
}

function extractCookieToken(req: IncomingMessage, cookieName: string): string | undefined {
  const cookieHeader = req.headers.cookie;
  if (typeof cookieHeader !== 'string' || cookieHeader.length === 0) {
    return undefined;
  }

  for (const part of cookieHeader.split(';')) {
    const separatorIndex = part.indexOf('=');
    if (separatorIndex <= 0) {
      continue;
    }
    const name = part.slice(0, separatorIndex).trim();
    if (name !== cookieName) {
      continue;
    }
    const rawValue = part.slice(separatorIndex + 1).trim();
    if (rawValue.length === 0) {
      return undefined;
    }
    const decoded = decodeCookieValue(rawValue).trim();
    return decoded.length > 0 ? decoded : undefined;
  }

  return undefined;
}

/**
 * Authenticates and authorizes WebSocket upgrade requests with CSWSH Origin protection,
 * Cookie-JWT verification for `/ws/admin` and `/ws/responder`, and HS256 capability token
 * verification for `/ws/track/:incidentId`.
 */
export class RealtimeAuthService {
  private readonly allowedOriginSet: ReadonlySet<string>;
  private readonly adminJwtVerifier: Pick<JwksVerifier, 'verifyAdminJwt'> | undefined;
  private readonly trackingTokenVerifier: Pick<JwksVerifier, 'verifyTrackingToken'> | undefined;
  private readonly adminJwtCookieName: string;
  private readonly trackingSecretBytes: Uint8Array | undefined;
  private readonly trackingTokenIssuer: string | undefined;
  private readonly trackingTokenAudience: string | undefined;
  private readonly resolveResponderUnitId:
    | ((
        claims: AdminJwtClaims,
        requestedUnitId: string | undefined
      ) => Promise<UnitId | undefined> | UnitId | undefined)
    | undefined;

  public constructor(options: RealtimeAuthServiceOptions) {
    const normalizedOrigins = new Set<string>();
    for (const rawOrigin of options.allowedOrigins) {
      const normalized = normalizeHttpOrigin(rawOrigin);
      if (normalized === null) {
        throw new Error(`Invalid allowedOrigins entry: ${rawOrigin}`);
      }
      normalizedOrigins.add(normalized);
    }
    if (normalizedOrigins.size === 0) {
      throw new Error('RealtimeAuthService requires at least one valid allowed origin');
    }

    this.allowedOriginSet = normalizedOrigins;
    this.adminJwtVerifier = options.adminJwtVerifier;
    this.trackingTokenVerifier = options.trackingTokenVerifier;
    this.adminJwtCookieName = options.adminJwtCookieName ?? DEFAULT_ADMIN_JWT_COOKIE_NAME;
    this.trackingSecretBytes =
      options.trackingTokenSecret !== undefined && options.trackingTokenSecret.length > 0
        ? new TextEncoder().encode(options.trackingTokenSecret)
        : undefined;
    this.trackingTokenIssuer = options.trackingTokenIssuer;
    this.trackingTokenAudience = options.trackingTokenAudience;
    this.resolveResponderUnitId = options.resolveResponderUnitId;
  }

  public isOriginAllowed(originHeader: string | string[] | undefined): boolean {
    if (typeof originHeader !== 'string') {
      return false;
    }
    const trimmed = originHeader.trim();
    const normalized = normalizeHttpOrigin(trimmed);
    if (normalized === null || trimmed !== normalized) {
      return false;
    }
    return this.allowedOriginSet.has(normalized);
  }

  public async authenticateUpgrade(
    req: IncomingMessage,
    route: WsRouteMatch,
    searchParams: URLSearchParams
  ): Promise<RealtimeAuthResult> {
    if (!this.isOriginAllowed(req.headers.origin)) {
      return {
        ok: false,
        statusCode: 403,
        code: 'FORBIDDEN',
        message: 'Origin is missing or not allowed',
      };
    }

    switch (route.kind) {
      case 'admin':
        return this.authenticateAdminUpgrade(req);
      case 'responder':
        return this.authenticateResponderUpgrade(req, route.unitId);
      case 'tracking':
        return this.authenticateTrackingUpgrade(route.incidentId, searchParams);
    }
  }

  private async verifyCookieAdminJwt(
    req: IncomingMessage
  ): Promise<{ readonly ok: true; readonly claims: AdminJwtClaims } | RealtimeAuthFailure> {
    if (this.adminJwtVerifier === undefined) {
      return {
        ok: false,
        statusCode: 401,
        code: 'UNAUTHORIZED',
        message: 'Admin JWT verifier is not configured',
      };
    }

    const token = extractCookieToken(req, this.adminJwtCookieName);
    if (token === undefined) {
      return {
        ok: false,
        statusCode: 401,
        code: 'UNAUTHORIZED',
        message: 'Missing authentication cookie',
      };
    }

    try {
      const claims = await this.adminJwtVerifier.verifyAdminJwt(token);
      return { ok: true, claims };
    } catch (error) {
      if (isDomainError(error)) {
        return {
          ok: false,
          statusCode: error.httpStatus === 403 ? 403 : 401,
          code: error.httpStatus === 403 ? 'FORBIDDEN' : 'UNAUTHORIZED',
          message: error.message,
        };
      }
      return {
        ok: false,
        statusCode: 401,
        code: 'UNAUTHORIZED',
        message: 'Invalid authentication token',
      };
    }
  }

  private async authenticateAdminUpgrade(req: IncomingMessage): Promise<RealtimeAuthResult> {
    const verified = await this.verifyCookieAdminJwt(req);
    if (!verified.ok) {
      return verified;
    }

    if (!ADMIN_ROUTE_ROLES.has(verified.claims.role)) {
      return {
        ok: false,
        statusCode: 403,
        code: 'FORBIDDEN',
        message: 'Insufficient role for /ws/admin',
      };
    }

    return {
      ok: true,
      session: {
        kind: 'admin',
        room: jurisdictionRoom(verified.claims.jurisdictionId),
        claims: verified.claims,
        subjectId: verified.claims.sub,
      },
    };
  }

  private async authenticateResponderUpgrade(
    req: IncomingMessage,
    requestedUnitId: string | undefined
  ): Promise<RealtimeAuthResult> {
    const verified = await this.verifyCookieAdminJwt(req);
    if (!verified.ok) {
      return verified;
    }

    if (!RESPONDER_ROUTE_ROLES.has(verified.claims.role)) {
      return {
        ok: false,
        statusCode: 403,
        code: 'FORBIDDEN',
        message: 'Insufficient role for /ws/responder',
      };
    }

    let unitId: UnitId | undefined;
    if (this.resolveResponderUnitId !== undefined) {
      unitId = await this.resolveResponderUnitId(verified.claims, requestedUnitId);
    } else if (requestedUnitId !== undefined) {
      const parsed = UnitIdSchema.safeParse(requestedUnitId);
      if (parsed.success) {
        unitId = parsed.data;
      }
    }

    if (unitId === undefined) {
      return {
        ok: false,
        statusCode: 403,
        code: 'FORBIDDEN',
        message: 'Missing or unauthorized unitId for /ws/responder',
      };
    }

    return {
      ok: true,
      session: {
        kind: 'responder',
        room: unitRoom(unitId),
        claims: verified.claims,
        unitId,
        subjectId: verified.claims.sub,
      },
    };
  }

  private async authenticateTrackingUpgrade(
    rawIncidentId: string,
    searchParams: URLSearchParams
  ): Promise<RealtimeAuthResult> {
    const parsedIncidentId = IncidentIdSchema.safeParse(rawIncidentId);
    if (!parsedIncidentId.success) {
      return {
        ok: false,
        statusCode: 403,
        code: 'FORBIDDEN',
        message: 'Invalid incidentId in tracking route',
      };
    }

    const token =
      searchParams.get('token')?.trim() ?? searchParams.get('trackingToken')?.trim() ?? '';
    if (token.length === 0) {
      return {
        ok: false,
        statusCode: 401,
        code: 'UNAUTHORIZED',
        message: 'Missing tracking capability token',
      };
    }

    let tokenAlg: string | undefined;
    try {
      tokenAlg = decodeProtectedHeader(token).alg;
    } catch {
      return {
        ok: false,
        statusCode: 401,
        code: 'UNAUTHORIZED',
        message: 'Invalid tracking token',
      };
    }

    let claims: TrackingTokenClaims;
    if (tokenAlg === 'RS256') {
      if (this.trackingTokenVerifier === undefined) {
        return {
          ok: false,
          statusCode: 401,
          code: 'UNAUTHORIZED',
          message: 'Tracking token JWKS verification is not configured',
        };
      }
      try {
        claims = await this.trackingTokenVerifier.verifyTrackingToken(token);
      } catch (error) {
        if (isDomainError(error)) {
          return {
            ok: false,
            statusCode: error.httpStatus === 403 ? 403 : 401,
            code: error.httpStatus === 403 ? 'FORBIDDEN' : 'UNAUTHORIZED',
            message: error.message,
          };
        }
        return {
          ok: false,
          statusCode: 401,
          code: 'UNAUTHORIZED',
          message: 'Invalid tracking token',
        };
      }
    } else {
      if (this.trackingSecretBytes === undefined) {
        return {
          ok: false,
          statusCode: 401,
          code: 'UNAUTHORIZED',
          message: 'Tracking token verification is not configured',
        };
      }

      let payload: unknown;
      try {
        const result = await jwtVerify(token, this.trackingSecretBytes, {
          algorithms: ['HS256'],
          ...(this.trackingTokenIssuer !== undefined ? { issuer: this.trackingTokenIssuer } : {}),
          ...(this.trackingTokenAudience !== undefined
            ? { audience: this.trackingTokenAudience }
            : {}),
        });
        payload = result.payload;
      } catch (error) {
        const message =
          error instanceof joseErrors.JWTExpired
            ? 'Tracking token has expired'
            : 'Invalid tracking token';
        return {
          ok: false,
          statusCode: 401,
          code: 'UNAUTHORIZED',
          message,
        };
      }

      const parsedClaims = TrackingTokenClaimsSchema.safeParse(payload);
      if (!parsedClaims.success) {
        return {
          ok: false,
          statusCode: 401,
          code: 'UNAUTHORIZED',
          message: 'Invalid tracking token claims',
        };
      }
      claims = parsedClaims.data;
    }

    if (claims.incidentId !== parsedIncidentId.data) {
      return {
        ok: false,
        statusCode: 403,
        code: 'FORBIDDEN',
        message: 'Tracking token incidentId does not match requested route',
      };
    }

    return {
      ok: true,
      session: {
        kind: 'tracking',
        room: trackingRoom(claims.incidentId),
        claims,
        incidentId: claims.incidentId,
        subjectId: claims.sub,
      },
    };
  }
}
