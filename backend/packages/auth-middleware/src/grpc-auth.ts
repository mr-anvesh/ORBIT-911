import { timingSafeEqual } from 'node:crypto';
import {
  CorrelationIdSchema,
  DomainError,
  JurisdictionIdSchema,
  UnitIdSchema,
  UserIdSchema,
  UserRoleSchema,
  parseCorrelationId,
  parseJurisdictionId,
  parseUnitId,
  parseUserId,
  type AdminJwtClaims,
  type CorrelationId,
  type JurisdictionId,
  type UnitId,
  type UserId,
  type UserRole,
} from '@orbit/contracts';
import {
  GrpcStatus,
  ORBIT_METADATA_KEYS,
  createGrpcError,
  createOrbitMetadata,
  type Metadata,
  type OrbitCallerClaims,
} from '@orbit/proto';

export interface ExtractedGrpcClaims {
  readonly userId?: UserId;
  readonly userRole?: UserRole;
  readonly jurisdictionId?: JurisdictionId;
  readonly unitId?: UnitId;
  readonly correlationId?: CorrelationId;
  readonly traceparent?: string;
}

export interface VerifiedGrpcClaims {
  readonly userId: UserId;
  readonly userRole: UserRole;
  readonly jurisdictionId: JurisdictionId;
  readonly unitId?: UnitId;
  readonly correlationId?: CorrelationId;
  readonly traceparent?: string;
}

export type GrpcClaimsInput =
  | (Pick<AdminJwtClaims, 'sub' | 'role' | 'jurisdictionId'> & { readonly unitId?: UnitId })
  | {
      readonly userId: UserId;
      readonly userRole: UserRole;
      readonly jurisdictionId: JurisdictionId;
      readonly unitId?: UnitId;
    };

function readStrictMetadataString(metadata: Metadata, key: string): string | undefined {
  const values = metadata.get(key);
  if (values.length === 0) {
    return undefined;
  }
  if (values.length > 1) {
    throw createGrpcError(GrpcStatus.UNAUTHENTICATED, `Duplicate metadata header '${key}'`);
  }
  const value = values[0];
  if (typeof value !== 'string') {
    throw createGrpcError(
      GrpcStatus.UNAUTHENTICATED,
      `Expected string metadata for header '${key}'`
    );
  }
  if (value.length === 0) {
    return undefined;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw createGrpcError(GrpcStatus.UNAUTHENTICATED, `Invalid empty metadata header '${key}'`);
  }
  return trimmed;
}

interface SafeParser<T> {
  safeParse(
    input: unknown
  ): { readonly success: true; readonly data: T } | { readonly success: false };
}

function parseMetadataField<T>(
  metadata: Metadata,
  key: string,
  schema: SafeParser<T>
): T | undefined {
  const raw = readStrictMetadataString(metadata, key);
  if (raw === undefined) {
    return undefined;
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw createGrpcError(GrpcStatus.UNAUTHENTICATED, `Invalid '${key}' metadata`);
  }
  return parsed.data;
}

function parseUserRole(value: unknown): UserRole {
  const parsed = UserRoleSchema.safeParse(value);
  if (!parsed.success) {
    throw new DomainError({
      code: 'VALIDATION_ERROR',
      message: 'Invalid UserRole',
      cause: parsed.error,
    });
  }
  return parsed.data;
}

/**
 * Extracts and validates Orbit caller claims from gRPC metadata using `@orbit/contracts` schemas.
 */
export function extractVerifiedGrpcClaims(metadata: Metadata): ExtractedGrpcClaims {
  const userId = parseMetadataField(metadata, ORBIT_METADATA_KEYS.userId, UserIdSchema);
  const userRole = parseMetadataField(metadata, ORBIT_METADATA_KEYS.userRole, UserRoleSchema);
  const jurisdictionId = parseMetadataField(
    metadata,
    ORBIT_METADATA_KEYS.jurisdictionId,
    JurisdictionIdSchema
  );
  const unitId = parseMetadataField(metadata, ORBIT_METADATA_KEYS.unitId, UnitIdSchema);
  const correlationId = parseMetadataField(
    metadata,
    ORBIT_METADATA_KEYS.correlationId,
    CorrelationIdSchema
  );
  const traceparent = readStrictMetadataString(metadata, ORBIT_METADATA_KEYS.traceparent);

  return {
    ...(userId !== undefined ? { userId } : {}),
    ...(userRole !== undefined ? { userRole } : {}),
    ...(jurisdictionId !== undefined ? { jurisdictionId } : {}),
    ...(unitId !== undefined ? { unitId } : {}),
    ...(correlationId !== undefined ? { correlationId } : {}),
    ...(traceparent !== undefined ? { traceparent } : {}),
  };
}

export const INTERNAL_SERVICE_TOKEN_HEADER = 'x-orbit-internal-token';

function resolveConfiguredInternalSecret(explicit?: string): string | undefined {
  const raw = explicit ?? process.env['INTERNAL_SERVICE_SECRET'];
  const trimmed = raw?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Attaches the configured internal service authentication token to outbound gRPC metadata.
 */
export function attachInternalServiceToken(metadata: Metadata, secret?: string): Metadata {
  const token = resolveConfiguredInternalSecret(secret);
  if (token !== undefined) {
    metadata.set(INTERNAL_SERVICE_TOKEN_HEADER, token);
  }
  return metadata;
}

/**
 * Verifies the internal service authentication token on inbound gRPC metadata when
 * `INTERNAL_SERVICE_SECRET` is configured or when running in production.
 */
export function verifyInternalServiceToken(metadata: Metadata, expectedSecret?: string): void {
  const configured = resolveConfiguredInternalSecret(expectedSecret);
  if (configured === undefined) {
    if (process.env['NODE_ENV'] === 'production') {
      throw createGrpcError(
        GrpcStatus.UNAUTHENTICATED,
        'INTERNAL_SERVICE_SECRET must be configured in production'
      );
    }
    return;
  }

  const provided = readStrictMetadataString(metadata, INTERNAL_SERVICE_TOKEN_HEADER);
  if (provided === undefined) {
    throw createGrpcError(GrpcStatus.UNAUTHENTICATED, 'Missing internal service authentication');
  }

  const expectedBuf = Buffer.from(configured, 'utf8');
  const providedBuf = Buffer.from(provided, 'utf8');
  if (expectedBuf.length !== providedBuf.length || !timingSafeEqual(expectedBuf, providedBuf)) {
    throw createGrpcError(GrpcStatus.UNAUTHENTICATED, 'Invalid internal service authentication');
  }
}

/**
 * Requires verified user identity metadata and optionally enforces an allowlist of roles.
 */
export function requireGrpcClaims(
  metadata: Metadata,
  allowedRoles?: readonly UserRole[]
): VerifiedGrpcClaims {
  verifyInternalServiceToken(metadata);
  const claims = extractVerifiedGrpcClaims(metadata);
  if (
    claims.userId === undefined ||
    claims.userRole === undefined ||
    claims.jurisdictionId === undefined
  ) {
    throw createGrpcError(GrpcStatus.UNAUTHENTICATED, 'Missing verified caller claims');
  }

  if (allowedRoles !== undefined && !allowedRoles.includes(claims.userRole)) {
    throw createGrpcError(
      GrpcStatus.PERMISSION_DENIED,
      `Role '${claims.userRole}' is not authorized for this RPC`
    );
  }

  return {
    userId: claims.userId,
    userRole: claims.userRole,
    jurisdictionId: claims.jurisdictionId,
    ...(claims.unitId !== undefined ? { unitId: claims.unitId } : {}),
    ...(claims.correlationId !== undefined ? { correlationId: claims.correlationId } : {}),
    ...(claims.traceparent !== undefined ? { traceparent: claims.traceparent } : {}),
  };
}

/**
 * Builds gRPC Metadata carrying verified caller claims, correlation ID, and optional traceparent.
 */
export function createGrpcClaimsMetadata(
  claims: GrpcClaimsInput,
  correlationId: CorrelationId | string,
  traceparent?: string
): Metadata {
  const verifiedCorrelationId = parseCorrelationId(correlationId);

  const userId = 'sub' in claims ? parseUserId(claims.sub) : parseUserId(claims.userId);
  const userRole = 'sub' in claims ? parseUserRole(claims.role) : parseUserRole(claims.userRole);
  const jurisdictionId = parseJurisdictionId(claims.jurisdictionId);
  const unitId = claims.unitId !== undefined ? parseUnitId(claims.unitId) : undefined;

  const orbitClaims: OrbitCallerClaims = {
    userId,
    userRole,
    jurisdictionId,
    correlationId: verifiedCorrelationId,
    ...(unitId !== undefined ? { unitId } : {}),
    ...(traceparent !== undefined && traceparent.trim().length > 0
      ? { traceparent: traceparent.trim() }
      : {}),
  };

  return attachInternalServiceToken(createOrbitMetadata(orbitClaims));
}
