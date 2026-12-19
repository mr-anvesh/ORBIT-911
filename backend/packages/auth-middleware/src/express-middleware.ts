import type { NextFunction, Request, RequestHandler, Response } from 'express';
import {
  DomainError,
  isDomainError,
  type AdminJwtClaims,
  type DomainErrorCode,
  type UserRole,
} from '@orbit/contracts';
import type { JwksVerifier } from './jwt.js';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace -- Required by @types/express Request declaration merging.
  namespace Express {
    interface Request {
      orbitAuth?: AdminJwtClaims;
    }
  }
}

export const DEFAULT_ADMIN_JWT_COOKIE_NAME = 'orbit_admin_jwt';

const SAFE_HTTP_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export interface CookieJwtMiddlewareOptions {
  readonly verifier: Pick<JwksVerifier, 'verifyAdminJwt'>;
  readonly cookieName?: string;
}

export interface CsrfOriginMiddlewareOptions {
  readonly allowedOrigins: readonly string[];
  readonly skipPaths?: readonly (string | RegExp)[];
  readonly shouldSkip?: (req: Request) => boolean;
}

function sendErrorResponse(
  res: Response,
  status: number,
  code: DomainErrorCode,
  message: string
): void {
  res.status(status).json({
    error: {
      code,
      message,
    },
  });
}

function decodeCookieValue(rawValue: string): string {
  try {
    return decodeURIComponent(rawValue);
  } catch {
    return rawValue;
  }
}

function extractCookieToken(req: Request, cookieName: string): string | undefined {
  const parsedCookies: unknown = req.cookies;
  if (typeof parsedCookies === 'object' && parsedCookies !== null) {
    const descriptor = Object.getOwnPropertyDescriptor(parsedCookies, cookieName);
    if (typeof descriptor?.value === 'string' && descriptor.value.trim().length > 0) {
      return descriptor.value.trim();
    }
  }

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

function normalizeHttpOrigin(rawValue: string): string | undefined {
  const trimmed = rawValue.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.origin === 'null') {
      return undefined;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return undefined;
    }
    return parsed.origin;
  } catch {
    return undefined;
  }
}

function matchesPathPattern(path: string, pattern: string): boolean {
  if (path === pattern) {
    return true;
  }
  const normalizedPrefix = pattern.endsWith('/') ? pattern : `${pattern}/`;
  return path.startsWith(normalizedPrefix);
}

function shouldSkipCsrfCheck(
  req: Request,
  skipPaths: readonly (string | RegExp)[] | undefined,
  shouldSkip: ((req: Request) => boolean) | undefined
): boolean {
  if (shouldSkip?.(req) === true) {
    return true;
  }
  if (skipPaths === undefined || skipPaths.length === 0) {
    return false;
  }

  const fullPath = req.originalUrl.split('?')[0] ?? req.path;
  return skipPaths.some((pattern) => {
    if (typeof pattern === 'string') {
      return matchesPathPattern(fullPath, pattern) || matchesPathPattern(req.path, pattern);
    }
    pattern.lastIndex = 0;
    if (pattern.test(fullPath)) {
      return true;
    }
    pattern.lastIndex = 0;
    return pattern.test(req.path);
  });
}

/**
 * Reads verified admin JWT claims attached to the Express request, if present.
 */
export function getRequestAuth(req: Request): AdminJwtClaims | undefined {
  return req.orbitAuth;
}

/**
 * Returns verified admin JWT claims from the request or throws `UNAUTHORIZED`.
 */
export function requireRequestAuth(req: Request): AdminJwtClaims {
  const auth = getRequestAuth(req);
  if (auth === undefined) {
    throw new DomainError({
      code: 'UNAUTHORIZED',
      message: 'Authentication required',
    });
  }
  return auth;
}

/**
 * Express middleware verifying the RS256 admin JWT cookie and attaching `req.orbitAuth`.
 */
export function createCookieJwtMiddleware(options: CookieJwtMiddlewareOptions): RequestHandler {
  const cookieName = options.cookieName ?? DEFAULT_ADMIN_JWT_COOKIE_NAME;

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const token = extractCookieToken(req, cookieName);
    if (token === undefined) {
      sendErrorResponse(res, 401, 'UNAUTHORIZED', 'Missing authentication cookie');
      return;
    }

    try {
      req.orbitAuth = await options.verifier.verifyAdminJwt(token);
      next();
    } catch (error) {
      if (isDomainError(error)) {
        sendErrorResponse(res, error.httpStatus, error.code, error.message);
        return;
      }
      sendErrorResponse(res, 401, 'UNAUTHORIZED', 'Invalid authentication token');
    }
  };
}

/**
 * Express middleware enforcing `Origin` or `Referer` allowlist checks on mutating HTTP methods.
 */
export function createCsrfOriginMiddleware(options: CsrfOriginMiddlewareOptions): RequestHandler {
  const allowedOriginSet = new Set<string>();
  for (const rawOrigin of options.allowedOrigins) {
    const normalized = normalizeHttpOrigin(rawOrigin);
    if (normalized === undefined) {
      throw new Error(`Invalid allowedOrigins entry for CSRF middleware: ${rawOrigin}`);
    }
    allowedOriginSet.add(normalized);
  }

  if (allowedOriginSet.size === 0) {
    throw new Error('createCsrfOriginMiddleware requires at least one valid allowed origin');
  }

  return (req: Request, res: Response, next: NextFunction): void => {
    if (SAFE_HTTP_METHODS.has(req.method.toUpperCase())) {
      next();
      return;
    }

    if (shouldSkipCsrfCheck(req, options.skipPaths, options.shouldSkip)) {
      next();
      return;
    }

    const originHeader = req.get('origin');
    if (originHeader !== undefined) {
      const normalizedOrigin = normalizeHttpOrigin(originHeader);
      if (
        normalizedOrigin !== undefined &&
        originHeader.trim() === normalizedOrigin &&
        allowedOriginSet.has(normalizedOrigin)
      ) {
        next();
        return;
      }
      sendErrorResponse(res, 403, 'FORBIDDEN', 'Origin is not allowed');
      return;
    }

    const refererHeader = req.get('referer');
    if (refererHeader === undefined) {
      sendErrorResponse(res, 403, 'FORBIDDEN', 'Missing Origin or Referer header');
      return;
    }

    const refererOrigin = normalizeHttpOrigin(refererHeader);
    if (refererOrigin !== undefined && allowedOriginSet.has(refererOrigin)) {
      next();
      return;
    }

    sendErrorResponse(res, 403, 'FORBIDDEN', 'Referer origin is not allowed');
  };
}

/**
 * Express middleware enforcing that `req.orbitAuth.role` is one of the allowed roles.
 */
export function requireRole(...roles: readonly UserRole[]): RequestHandler {
  if (roles.length === 0) {
    throw new Error('requireRole requires at least one allowed role');
  }

  const allowedRoles = new Set<UserRole>(roles);

  return (req: Request, res: Response, next: NextFunction): void => {
    const auth = getRequestAuth(req);
    if (auth === undefined) {
      sendErrorResponse(res, 401, 'UNAUTHORIZED', 'Authentication required');
      return;
    }

    if (!allowedRoles.has(auth.role)) {
      sendErrorResponse(res, 403, 'FORBIDDEN', 'Insufficient role permissions');
      return;
    }

    next();
  };
}
