import type { Request } from 'express';
import { getRequestAuth } from '@orbit/auth-middleware';
import type { GrpcCallContext } from '../services/grpc-clients.js';

/**
 * Extracts correlation, traceparent, and verified caller claims from an Express request for gRPC propagation.
 */
export function buildGrpcContextFromRequest(req: Request): GrpcCallContext {
  const caller = getRequestAuth(req);
  return {
    correlationId: req.correlationId ?? 'unknown',
    ...(req.traceparent !== undefined ? { traceparent: req.traceparent } : {}),
    ...(caller !== undefined ? { caller } : {}),
  };
}
