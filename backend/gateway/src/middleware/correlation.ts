import { randomBytes, randomUUID } from 'node:crypto';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { CorrelationIdSchema } from '@orbit/contracts';
import {
  CORRELATION_ID_HEADER,
  extractTraceFromHttpHeaders,
  withCorrelationContext,
  type Logger,
  type ServiceMetrics,
} from '@orbit/observability';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace -- Required by @types/express Request declaration merging.
  namespace Express {
    interface Request {
      correlationId?: string;
      traceparent?: string;
      log?: Logger;
    }
  }
}

function resolveCorrelationId(rawHeader: string | undefined): string {
  if (rawHeader !== undefined) {
    const trimmed = rawHeader.trim();
    const parsed = CorrelationIdSchema.safeParse(trimmed);
    if (parsed.success) {
      return parsed.data;
    }
  }
  return randomUUID();
}

function generateW3cTraceparent(): string {
  const traceId = randomBytes(16).toString('hex');
  const spanId = randomBytes(8).toString('hex');
  return `00-${traceId}-${spanId}-01`;
}

export interface CreateCorrelationMiddlewareOptions {
  readonly logger: Logger;
  readonly metrics?: ServiceMetrics;
}

/**
 * Extracts or generates `x-correlation-id` and W3C `traceparent`, sets response `x-correlation-id`,
 * attaches a correlation-scoped Pino child logger, and records HTTP latency metrics.
 */
export function createCorrelationMiddleware(
  options: CreateCorrelationMiddlewareOptions
): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    const startedAtNs = process.hrtime.bigint();
    const correlationId = resolveCorrelationId(req.get(CORRELATION_ID_HEADER));
    const extracted = extractTraceFromHttpHeaders(req.headers);
    const traceparent = extracted.traceContext?.traceparent ?? generateW3cTraceparent();

    req.correlationId = correlationId;
    req.traceparent = traceparent;
    req.log = withCorrelationContext(options.logger, {
      correlationId,
      traceparent,
    });

    res.setHeader(CORRELATION_ID_HEADER, correlationId);

    if (options.metrics !== undefined) {
      const { httpRequestDurationSeconds } = options.metrics;
      res.on('finish', () => {
        const elapsedSeconds = Number(process.hrtime.bigint() - startedAtNs) / 1e9;
        const routePath =
          typeof req.route?.path === 'string' ? `${req.baseUrl}${req.route.path}` : req.path;
        httpRequestDurationSeconds.observe(
          {
            method: req.method,
            route: routePath,
            status_code: String(res.statusCode),
          },
          elapsedSeconds
        );
      });
    }

    next();
  };
}
