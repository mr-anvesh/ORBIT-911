import type { Request, RequestHandler, Response } from 'express';
import { z } from 'zod';
import { getRequestAuth, requireRequestAuth } from '@orbit/auth-middleware';
import {
  AdminLoginRequestSchema,
  DomainError,
  IncidentIdSchema,
  parseIncidentId,
} from '@orbit/contracts';
import type { GatewayConfig } from '../config/index.js';
import { getValidatedBody, getValidatedParams } from '../middleware/validate.js';
import type { GatewayService } from '../services/gateway-service.js';
import {
  ADMIN_REFRESH_COOKIE_NAME,
  buildAdminAuthCookies,
  buildClearAdminAuthCookies,
} from '../utils/cookies.js';
import { buildGrpcContextFromRequest } from './context.js';

export const TrackingIncidentParamSchema = z.object({
  incidentId: IncidentIdSchema,
});

export const IssueTrackingTokenBodySchema = z
  .object({
    ttlSeconds: z.number().int().min(60).max(86_400).default(3600),
  })
  .default({ ttlSeconds: 3600 });

export interface AuthController {
  readonly loginAdmin: RequestHandler;
  readonly refreshSession: RequestHandler;
  readonly logout: RequestHandler;
  readonly getSession: RequestHandler;
  readonly getJwks: RequestHandler;
  readonly issueTrackingToken: RequestHandler;
}

function readCookieString(req: Request, name: string): string | undefined {
  const cookies: unknown = req.cookies;
  if (typeof cookies !== 'object' || cookies === null) {
    return undefined;
  }
  const descriptor = Object.getOwnPropertyDescriptor(cookies, name);
  if (typeof descriptor?.value !== 'string') {
    return undefined;
  }
  const trimmed = descriptor.value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function applyAuthCookies(
  res: Response,
  bundle: {
    readonly accessToken: string;
    readonly refreshToken: string;
    readonly accessMaxAgeMs: number;
    readonly refreshMaxAgeMs: number;
  },
  secure: boolean
): void {
  const cookies = buildAdminAuthCookies({
    accessToken: bundle.accessToken,
    refreshToken: bundle.refreshToken,
    secure,
    accessMaxAgeMs: bundle.accessMaxAgeMs,
    refreshMaxAgeMs: bundle.refreshMaxAgeMs,
  });
  for (const cookie of cookies) {
    res.cookie(cookie.name, cookie.value, cookie.options);
  }
}

/**
 * Creates thin HTTP handlers for `/v1/auth/*` cookie-JWT authentication and tracking tokens.
 */
export function createAuthController(
  gatewayService: GatewayService,
  config: GatewayConfig
): AuthController {
  return {
    async loginAdmin(req: Request, res: Response): Promise<void> {
      const body = getValidatedBody(req, AdminLoginRequestSchema);
      const bundle = await gatewayService.loginAdmin(
        {
          ...body,
          userAgent: req.get('user-agent') ?? '',
          ipAddress: req.ip ?? req.socket.remoteAddress ?? '',
        },
        buildGrpcContextFromRequest(req)
      );

      applyAuthCookies(res, bundle, config.cookieSecure);
      res.status(200).json({
        user: bundle.user,
        expiresAt: bundle.expiresAt,
      });
    },

    async refreshSession(req: Request, res: Response): Promise<void> {
      const refreshToken = readCookieString(req, ADMIN_REFRESH_COOKIE_NAME);
      if (refreshToken === undefined) {
        throw new DomainError({
          code: 'UNAUTHORIZED',
          message: 'Missing refresh token cookie',
        });
      }

      const bundle = await gatewayService.refreshSession(
        {
          refreshToken,
          userAgent: req.get('user-agent') ?? '',
          ipAddress: req.ip ?? req.socket.remoteAddress ?? '',
        },
        buildGrpcContextFromRequest(req)
      );

      applyAuthCookies(res, bundle, config.cookieSecure);
      res.status(200).json({
        user: bundle.user,
        expiresAt: bundle.expiresAt,
      });
    },

    async logout(req: Request, res: Response): Promise<void> {
      const refreshToken = readCookieString(req, ADMIN_REFRESH_COOKIE_NAME);
      const caller = getRequestAuth(req);

      if (refreshToken !== undefined) {
        await gatewayService.logout(
          {
            refreshToken,
            userId: caller?.sub ?? '',
          },
          buildGrpcContextFromRequest(req)
        );
      }

      for (const cookie of buildClearAdminAuthCookies(config.cookieSecure)) {
        res.clearCookie(cookie.name, cookie.options);
      }

      res.status(200).json({ success: true });
    },

    getSession(req: Request, res: Response): void {
      const claims = requireRequestAuth(req);
      res.status(200).json({
        user: {
          userId: claims.sub,
          email: claims.email,
          role: claims.role,
          jurisdictionId: claims.jurisdictionId,
        },
      });
    },

    async getJwks(req: Request, res: Response): Promise<void> {
      const jwks = await gatewayService.getJwks(buildGrpcContextFromRequest(req));
      res.set('Cache-Control', 'public, max-age=300');
      res.status(200).json(jwks);
    },

    async issueTrackingToken(req: Request, res: Response): Promise<void> {
      const caller = requireRequestAuth(req);
      const params = getValidatedParams(req, TrackingIncidentParamSchema);
      const body = getValidatedBody(req, IssueTrackingTokenBodySchema);
      const incidentId = parseIncidentId(params.incidentId);

      const result = await gatewayService.issueTrackingToken(
        {
          incidentId,
          caller,
          ttlSeconds: body.ttlSeconds,
        },
        buildGrpcContextFromRequest(req)
      );

      res.status(200).json(result);
    },
  };
}
