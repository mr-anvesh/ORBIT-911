import type { CookieOptions } from 'express';

export const ADMIN_JWT_COOKIE_NAME = 'orbit_admin_jwt' as const;
export const ADMIN_REFRESH_COOKIE_NAME = 'orbit_admin_refresh' as const;
export const ADMIN_REFRESH_COOKIE_PATH = '/v1/auth/admin/refresh' as const;

export const DEFAULT_ADMIN_JWT_MAX_AGE_MS = 900 * 1000;
export const DEFAULT_ADMIN_REFRESH_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export interface AuthCookieDescriptor {
  readonly name: string;
  readonly value: string;
  readonly options: CookieOptions;
}

export interface ClearAuthCookieDescriptor {
  readonly name: string;
  readonly options: CookieOptions;
}

export interface BuildAdminAuthCookiesInput {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly secure: boolean;
  readonly accessMaxAgeMs?: number;
  readonly refreshMaxAgeMs?: number;
}

/**
 * Pure helper returning `HttpOnly` cookie descriptors for admin access and refresh JWTs.
 */
export function buildAdminAuthCookies(
  input: BuildAdminAuthCookiesInput
): readonly [AuthCookieDescriptor, AuthCookieDescriptor] {
  const accessMaxAgeMs =
    input.accessMaxAgeMs !== undefined && input.accessMaxAgeMs > 0
      ? input.accessMaxAgeMs
      : DEFAULT_ADMIN_JWT_MAX_AGE_MS;
  const refreshMaxAgeMs =
    input.refreshMaxAgeMs !== undefined && input.refreshMaxAgeMs > 0
      ? input.refreshMaxAgeMs
      : DEFAULT_ADMIN_REFRESH_MAX_AGE_MS;

  return [
    {
      name: ADMIN_JWT_COOKIE_NAME,
      value: input.accessToken,
      options: {
        httpOnly: true,
        secure: input.secure,
        sameSite: 'lax',
        path: '/',
        maxAge: accessMaxAgeMs,
      },
    },
    {
      name: ADMIN_REFRESH_COOKIE_NAME,
      value: input.refreshToken,
      options: {
        httpOnly: true,
        secure: input.secure,
        sameSite: 'strict',
        path: ADMIN_REFRESH_COOKIE_PATH,
        maxAge: refreshMaxAgeMs,
      },
    },
  ];
}

/**
 * Pure helper returning cookie-clearing descriptors matching the admin auth cookie attributes.
 */
export function buildClearAdminAuthCookies(
  secure: boolean
): readonly [ClearAuthCookieDescriptor, ClearAuthCookieDescriptor] {
  return [
    {
      name: ADMIN_JWT_COOKIE_NAME,
      options: {
        httpOnly: true,
        secure,
        sameSite: 'lax',
        path: '/',
      },
    },
    {
      name: ADMIN_REFRESH_COOKIE_NAME,
      options: {
        httpOnly: true,
        secure,
        sameSite: 'strict',
        path: ADMIN_REFRESH_COOKIE_PATH,
      },
    },
  ];
}
