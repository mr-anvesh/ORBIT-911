import { Metadata, type ServiceError, type status as GrpcStatus } from '@grpc/grpc-js';

export * as healthV1 from './generated/grpc/health/v1/health.js';
export * as authV1 from './generated/orbit/auth/v1/auth.js';
export * as dispatchV1 from './generated/orbit/dispatch/v1/dispatch.js';
export * as incidentV1 from './generated/orbit/incident/v1/incident.js';
export * as intakeV1 from './generated/orbit/intake/v1/intake.js';
export * as locationV1 from './generated/orbit/location/v1/location.js';

export {
  status as GrpcStatus,
  Metadata,
  Server,
  ServerCredentials,
  credentials,
  type CallOptions,
  type ChannelCredentials,
  type ClientOptions,
  type ServerUnaryCall,
  type ServerWritableStream,
  type ServiceError,
  type UntypedServiceImplementation,
  type handleServerStreamingCall,
  type handleUnaryCall,
  type sendUnaryData,
} from '@grpc/grpc-js';

export const ORBIT_METADATA_KEYS = {
  correlationId: 'x-correlation-id',
  traceparent: 'traceparent',
  userId: 'x-user-id',
  userRole: 'x-user-role',
  jurisdictionId: 'x-jurisdiction-id',
  unitId: 'x-unit-id',
} as const;

export interface OrbitCallerClaims {
  correlationId?: string;
  traceparent?: string;
  userId?: string;
  userRole?: string;
  jurisdictionId?: string;
  unitId?: string;
}

const CLAIM_FIELD_TO_METADATA_KEY: ReadonlyArray<readonly [keyof OrbitCallerClaims, string]> = [
  ['correlationId', ORBIT_METADATA_KEYS.correlationId],
  ['traceparent', ORBIT_METADATA_KEYS.traceparent],
  ['userId', ORBIT_METADATA_KEYS.userId],
  ['userRole', ORBIT_METADATA_KEYS.userRole],
  ['jurisdictionId', ORBIT_METADATA_KEYS.jurisdictionId],
  ['unitId', ORBIT_METADATA_KEYS.unitId],
];

export function createOrbitMetadata(claims: OrbitCallerClaims): Metadata {
  const metadata = new Metadata();
  for (const [field, headerKey] of CLAIM_FIELD_TO_METADATA_KEY) {
    const value = claims[field];
    if (value !== undefined && value.length > 0) {
      metadata.set(headerKey, value);
    }
  }
  return metadata;
}

export function readMetadataString(metadata: Metadata, key: string): string | undefined {
  const values = metadata.get(key);
  const first = values[0];
  return typeof first === 'string' && first.length > 0 ? first : undefined;
}

export function extractOrbitCallerClaims(metadata: Metadata): OrbitCallerClaims {
  const claims: OrbitCallerClaims = {};
  for (const [field, headerKey] of CLAIM_FIELD_TO_METADATA_KEY) {
    const value = readMetadataString(metadata, headerKey);
    if (value !== undefined) {
      claims[field] = value;
    }
  }
  return claims;
}

export function createGrpcError(
  code: GrpcStatus,
  details: string,
  metadata: Metadata = new Metadata()
): ServiceError {
  return Object.assign(new Error(details), {
    code,
    details,
    metadata,
  });
}
