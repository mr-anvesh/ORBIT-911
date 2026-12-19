import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { z } from 'zod';
import { DomainError } from '@orbit/contracts';

const validatedBodies = new WeakMap<Request, Map<z.ZodType, unknown>>();
const validatedQueries = new WeakMap<Request, Map<z.ZodType, unknown>>();
const validatedParams = new WeakMap<Request, Map<z.ZodType, unknown>>();

function formatZodIssues(error: z.ZodError): string {
  const first = error.issues[0];
  if (first === undefined) {
    return 'Validation failed';
  }
  const path = first.path.length > 0 ? `${first.path.join('.')}: ` : '';
  return `${path}${first.message}`;
}

function parseWithSchema<TSchema extends z.ZodType>(
  schema: TSchema,
  input: unknown,
  label: string
): z.infer<TSchema> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    throw new DomainError({
      code: 'VALIDATION_ERROR',
      message: `${label} validation failed: ${formatZodIssues(parsed.error)}`,
      details: {
        issues: parsed.error.issues.map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message,
        })),
      },
      cause: parsed.error,
    });
  }
  return parsed.data;
}

function storeValidatedValue(
  store: WeakMap<Request, Map<z.ZodType, unknown>>,
  req: Request,
  schema: z.ZodType,
  value: unknown
): void {
  let perRequest = store.get(req);
  if (perRequest === undefined) {
    perRequest = new Map();
    store.set(req, perRequest);
  }
  perRequest.set(schema, value);
}

/**
 * Express boundary middleware validating `req.body` against a Zod schema.
 */
export function validateBody<TSchema extends z.ZodType>(schema: TSchema): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const parsed = parseWithSchema(schema, req.body, 'Request body');
    req.body = parsed;
    storeValidatedValue(validatedBodies, req, schema, parsed);
    next();
  };
}

/**
 * Express boundary middleware validating `req.query` against a Zod schema without mutating Express 5's read-only `req.query` getter.
 */
export function validateQuery<TSchema extends z.ZodType>(schema: TSchema): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const parsed = parseWithSchema(schema, req.query, 'Query parameters');
    storeValidatedValue(validatedQueries, req, schema, parsed);
    next();
  };
}

/**
 * Express boundary middleware validating `req.params` against a Zod schema.
 */
export function validateParams<TSchema extends z.ZodType>(schema: TSchema): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const parsed = parseWithSchema(schema, req.params, 'Route parameters');
    storeValidatedValue(validatedParams, req, schema, parsed);
    next();
  };
}

/**
 * Retrieves the schema-validated body parsed by `validateBody`, falling back to direct schema parsing.
 */
export function getValidatedBody<TSchema extends z.ZodType>(
  req: Request,
  schema: TSchema
): z.infer<TSchema> {
  const cached = validatedBodies.get(req)?.get(schema);
  if (cached !== undefined) {
    return cached as z.infer<TSchema>;
  }
  return parseWithSchema(schema, req.body, 'Request body');
}

/**
 * Retrieves the schema-validated query parsed by `validateQuery`, falling back to direct schema parsing.
 */
export function getValidatedQuery<TSchema extends z.ZodType>(
  req: Request,
  schema: TSchema
): z.infer<TSchema> {
  const cached = validatedQueries.get(req)?.get(schema);
  if (cached !== undefined) {
    return cached as z.infer<TSchema>;
  }
  return parseWithSchema(schema, req.query, 'Query parameters');
}

/**
 * Retrieves the schema-validated route params parsed by `validateParams`, falling back to direct schema parsing.
 */
export function getValidatedParams<TSchema extends z.ZodType>(
  req: Request,
  schema: TSchema
): z.infer<TSchema> {
  const cached = validatedParams.get(req)?.get(schema);
  if (cached !== undefined) {
    return cached as z.infer<TSchema>;
  }
  return parseWithSchema(schema, req.params, 'Route parameters');
}
