import cors from 'cors';
import type { RequestHandler } from 'express';
import helmet from 'helmet';
import { createCsrfOriginMiddleware } from '@orbit/auth-middleware';
import type { GatewayConfig } from '../config/index.js';

export const CSRF_SKIP_PATHS = ['/v1/intake/webhooks/vapi'] as const;

/**
 * Helmet middleware configured with ORBIT's strict Content Security Policy for Google Maps & Vapi.
 */
export function createHelmetMiddleware(): RequestHandler {
  return helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", 'https://maps.googleapis.com', 'https://maps.gstatic.com'],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://maps.googleapis.com'],
        imgSrc: [
          "'self'",
          'https://maps.googleapis.com',
          'https://maps.gstatic.com',
          'data:',
          'blob:',
        ],
        connectSrc: [
          "'self'",
          'https://maps.googleapis.com',
          'https://maps.gstatic.com',
          'https://api.vapi.ai',
          'wss://api.vapi.ai',
        ],
        workerSrc: ["'self'", 'blob:'],
        fontSrc: ["'self'", 'https://maps.gstatic.com', 'data:'],
        frameSrc: ["'self'"],
        objectSrc: ["'none'"],
      },
    },
  });
}

/**
 * CORS middleware configured for credentialed cookie-JWT requests from allowed frontend origins.
 */
export function createCorsMiddleware(allowedOrigins: readonly string[]): RequestHandler {
  return cors({
    origin: [...allowedOrigins],
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'X-Correlation-Id',
      'Idempotency-Key',
      'X-Unit-Id',
      'Traceparent',
      'Tracestate',
      'X-Vapi-Secret',
      'X-Vapi-Signature',
    ],
    exposedHeaders: [
      'X-Correlation-Id',
      'X-RateLimit-Limit',
      'X-RateLimit-Remaining',
      'X-RateLimit-Reset',
    ],
  });
}

/**
 * CSRF Origin/Referer enforcement middleware for mutating routes, skipping external webhook endpoints.
 */
export function createGatewayCsrfMiddleware(config: GatewayConfig): RequestHandler {
  return createCsrfOriginMiddleware({
    allowedOrigins: config.corsAllowedOrigins,
    skipPaths: CSRF_SKIP_PATHS,
  });
}
