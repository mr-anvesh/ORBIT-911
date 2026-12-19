import { z } from 'zod';
import {
  DomainError,
  IncidentIdSchema,
  JurisdictionIdSchema,
  UserIdSchema,
} from '@orbit/contracts';
import type { authV1 } from '@orbit/proto';
import type { AuthDomainService } from '../services/auth-domain-service.js';
import { isWithinBcryptByteLimit } from '../utils/crypto.js';

const LoginAdminProtoSchema = z.object({
  email: z.string().trim().pipe(z.email()),
  password: z.string().min(1, 'Password must not be empty').refine(isWithinBcryptByteLimit, {
    message: 'Password must not exceed 72 UTF-8 bytes',
  }),
  userAgent: z.string().optional(),
  ipAddress: z.string().optional(),
});

const RefreshSessionProtoSchema = z.object({
  refreshToken: z.string().trim().min(1, 'refreshToken is required'),
  userAgent: z.string().optional(),
  ipAddress: z.string().optional(),
});

const LogoutProtoSchema = z
  .object({
    refreshToken: z.string().trim(),
    userId: z.string().trim(),
  })
  .superRefine((val, ctx) => {
    if (val.refreshToken.length === 0 && val.userId.length === 0) {
      ctx.addIssue({
        code: 'custom',
        message: 'Either refreshToken or userId is required',
      });
    }
    if (val.userId.length > 0) {
      const parsed = UserIdSchema.safeParse(val.userId);
      if (!parsed.success) {
        ctx.addIssue({
          code: 'custom',
          message: 'Invalid userId: expected UUID',
          path: ['userId'],
        });
      }
    }
  });

const IssueTrackingTokenProtoSchema = z.object({
  incidentId: IncidentIdSchema,
  jurisdictionId: JurisdictionIdSchema,
  ttlSeconds: z.number().int().nonnegative(),
});

const VerifyTrackingTokenProtoSchema = z
  .object({
    trackingToken: z.string().trim().min(1, 'trackingToken is required'),
    expectedIncidentId: z.string().trim(),
  })
  .superRefine((val, ctx) => {
    if (val.expectedIncidentId.length > 0) {
      const parsed = IncidentIdSchema.safeParse(val.expectedIncidentId);
      if (!parsed.success) {
        ctx.addIssue({
          code: 'custom',
          message: 'Invalid expectedIncidentId: expected UUID',
          path: ['expectedIncidentId'],
        });
      }
    }
  });

function parseProtoInput<T>(schema: z.ZodType<T>, raw: unknown): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    throw new DomainError({
      code: 'VALIDATION_ERROR',
      message: firstIssue?.message ?? 'Invalid request payload',
      cause: parsed.error,
    });
  }
  return parsed.data;
}

/**
 * Boundary controller translating validated `orbit.auth.v1` proto requests
 * to `AuthDomainService` calls and formatting proto responses.
 */
export class AuthController {
  private readonly domainService: AuthDomainService;

  public constructor(domainService: AuthDomainService) {
    this.domainService = domainService;
  }

  public async loginAdmin(request: authV1.LoginAdminRequest): Promise<authV1.LoginAdminResponse> {
    const input = parseProtoInput(LoginAdminProtoSchema, request);
    const result = await this.domainService.loginAdmin(input);
    return {
      accessToken: result.accessToken,
      refreshToken: result.refreshToken,
      expiresInSeconds: result.expiresInSeconds,
      refreshExpiresInSeconds: result.refreshExpiresInSeconds,
      user: {
        id: result.user.id,
        email: result.user.email,
        role: result.user.role,
        jurisdictionId: result.user.jurisdictionId,
      },
    };
  }

  public async refreshSession(
    request: authV1.RefreshSessionRequest
  ): Promise<authV1.RefreshSessionResponse> {
    const input = parseProtoInput(RefreshSessionProtoSchema, request);
    const result = await this.domainService.refreshSession(input);
    return {
      accessToken: result.accessToken,
      refreshToken: result.refreshToken,
      expiresInSeconds: result.expiresInSeconds,
      refreshExpiresInSeconds: result.refreshExpiresInSeconds,
      user: {
        id: result.user.id,
        email: result.user.email,
        role: result.user.role,
        jurisdictionId: result.user.jurisdictionId,
      },
    };
  }

  public async logout(request: authV1.LogoutRequest): Promise<authV1.LogoutResponse> {
    const input = parseProtoInput(LogoutProtoSchema, request);
    return this.domainService.logout({
      ...(input.refreshToken.length > 0 ? { refreshToken: input.refreshToken } : {}),
      ...(input.userId.length > 0 ? { userId: input.userId } : {}),
    });
  }

  public async getJwks(): Promise<authV1.GetJwksResponse> {
    const jwks = this.domainService.getJwks();
    return {
      keys: jwks.keys.map((key) => ({ ...key })),
    };
  }

  public async issueTrackingToken(
    request: authV1.IssueTrackingTokenRequest
  ): Promise<authV1.IssueTrackingTokenResponse> {
    const input = parseProtoInput(IssueTrackingTokenProtoSchema, request);
    return this.domainService.issueTrackingToken(input);
  }

  public async verifyTrackingToken(
    request: authV1.VerifyTrackingTokenRequest
  ): Promise<authV1.VerifyTrackingTokenResponse> {
    const input = parseProtoInput(VerifyTrackingTokenProtoSchema, request);
    return this.domainService.verifyTrackingToken({
      trackingToken: input.trackingToken,
      ...(input.expectedIncidentId.length > 0
        ? { expectedIncidentId: input.expectedIncidentId }
        : {}),
    });
  }
}
