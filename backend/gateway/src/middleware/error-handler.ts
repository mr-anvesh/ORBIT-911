import type { ErrorRequestHandler, NextFunction, Request, RequestHandler, Response } from 'express';
import type { Logger } from '@orbit/observability';
import { mapErrorToHttpResponse } from '../models/grpc-error-mapper.js';

/**
 * Fallback Express handler for unmatched routes returning `404 NOT_FOUND` JSON.
 */
export const notFoundHandler: RequestHandler = (req: Request, res: Response): void => {
  const correlationId = req.correlationId ?? 'unknown';
  res.status(404).json({
    error: {
      code: 'NOT_FOUND',
      message: `Route ${req.method} ${req.originalUrl} not found`,
      correlationId,
    },
  });
};

/**
 * Express 5 error-handling middleware translating `DomainError`, `GatewayHttpError`,
 * and gRPC `ServiceError` instances into standardized HTTP error responses.
 */
export function createErrorHandler(fallbackLogger?: Logger): ErrorRequestHandler {
  return (err: unknown, req: Request, res: Response, next: NextFunction): void => {
    if (res.headersSent) {
      next(err);
      return;
    }

    const correlationId = req.correlationId ?? 'unknown';
    const mapped = mapErrorToHttpResponse(err, correlationId);
    const log = req.log ?? fallbackLogger;

    if (mapped.status >= 500) {
      log?.error(
        { err, status: mapped.status, code: mapped.body.error.code },
        'Gateway request failed'
      );
    } else {
      log?.warn({ status: mapped.status, code: mapped.body.error.code }, mapped.body.error.message);
    }

    res.status(mapped.status).json(mapped.body);
  };
}
