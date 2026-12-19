import pino, {
  type DestinationStream,
  type LevelWithSilent,
  type Logger,
  type LoggerOptions,
} from 'pino';

export const REDACTION_CENSOR = '[Redacted]';

export const DEFAULT_REDACT_PATHS = [
  'callerPhone',
  'caller_phone',
  'phoneNumber',
  'phone_number',
  'transcript',
  'password',
  'adminPassword',
  'admin_password',
  'refreshToken',
  'accessToken',
  'authorization',
  'cookie',
  'headers.authorization',
  'headers.cookie',
  '*.callerPhone',
  '*.caller_phone',
  '*.phoneNumber',
  '*.phone_number',
  '*.transcript',
  '*.password',
  '*.adminPassword',
  '*.admin_password',
  '*.refreshToken',
  '*.accessToken',
  '*.authorization',
  '*.cookie',
] as const;

const LOG_LEVELS: readonly LevelWithSilent[] = [
  'fatal',
  'error',
  'warn',
  'info',
  'debug',
  'trace',
  'silent',
];

function isLogLevel(value: unknown): value is LevelWithSilent {
  return typeof value === 'string' && LOG_LEVELS.some((level) => level === value);
}

function resolveDefaultLogLevel(): LevelWithSilent {
  const envLevel = process.env['LOG_LEVEL'];
  return isLogLevel(envLevel) ? envLevel : 'info';
}

export interface CreateLoggerOptions {
  readonly service: string;
  readonly level?: LevelWithSilent;
  readonly destination?: DestinationStream;
  readonly redactPaths?: readonly string[];
  readonly base?: Record<string, unknown>;
}

/**
 * Create a structured JSON Pino logger configured with strict PII redaction.
 */
export function createLogger(options: CreateLoggerOptions): Logger {
  const redactPaths = options.redactPaths
    ? [...DEFAULT_REDACT_PATHS, ...options.redactPaths]
    : [...DEFAULT_REDACT_PATHS];

  const pinoOptions: LoggerOptions = {
    level: options.level ?? resolveDefaultLogLevel(),
    base: {
      service: options.service,
      ...options.base,
    },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: redactPaths,
      censor: REDACTION_CENSOR,
    },
  };

  return options.destination !== undefined
    ? pino(pinoOptions, options.destination)
    : pino(pinoOptions);
}

export interface CorrelationContext {
  readonly correlationId: string;
  readonly traceparent?: string;
  readonly requestId?: string;
}

/**
 * Attach correlation, trace, and request identifiers to a child Pino logger.
 */
export function withCorrelationContext(logger: Logger, context: CorrelationContext): Logger {
  const bindings: Record<string, string> = {
    correlationId: context.correlationId,
  };

  if (context.traceparent !== undefined) {
    bindings['traceparent'] = context.traceparent;
  }

  if (context.requestId !== undefined) {
    bindings['requestId'] = context.requestId;
  }

  return logger.child(bindings);
}

export type { DestinationStream, LevelWithSilent, Logger };
