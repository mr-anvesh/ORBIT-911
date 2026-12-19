import type { ConnectionOptions } from 'node:tls';
import { Cluster, Redis, type ClusterOptions, type RedisOptions } from 'ioredis';
import type { OrbitRedisClient, RedisCommandClient } from './types.js';
import { parsePositiveInt, validationError } from './types.js';

export interface RedisTlsConfig {
  readonly enabled: boolean;
  readonly rejectUnauthorized?: boolean;
  readonly ca?: string;
  readonly cert?: string;
  readonly key?: string;
  readonly servername?: string;
}

export interface ClusterNodeEndpoint {
  readonly host: string;
  readonly port: number;
}

export interface SingleNodeRedisConfig {
  readonly mode: 'single';
  readonly url: string;
  readonly keyPrefix?: string;
  readonly connectTimeoutMs?: number;
  readonly maxRetriesPerRequest?: number | null;
  readonly lazyConnect?: boolean;
  readonly enableReadyCheck?: boolean;
  readonly tls?: RedisTlsConfig;
}

export interface ClusterRedisConfig {
  readonly mode: 'cluster';
  readonly nodes: readonly [string | ClusterNodeEndpoint, ...(string | ClusterNodeEndpoint)[]];
  readonly keyPrefix?: string;
  readonly connectTimeoutMs?: number;
  readonly maxRetriesPerRequest?: number | null;
  readonly lazyConnect?: boolean;
  readonly enableReadyCheck?: boolean;
  readonly scaleReads?: 'master' | 'slave' | 'all';
  readonly tls?: RedisTlsConfig;
}

export type RedisClientConfig = SingleNodeRedisConfig | ClusterRedisConfig;

export interface RedisHealthCheckResult {
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly error?: string;
}

const DEFAULT_REDIS_PORT = 6379;
const DEFAULT_CONNECT_TIMEOUT_MS = 5000;

function toTlsConnectionOptions(
  tls: RedisTlsConfig | undefined,
  forceTls: boolean
): ConnectionOptions | undefined {
  const shouldEnable = tls?.enabled ?? forceTls;
  if (!shouldEnable) {
    return undefined;
  }

  const options: ConnectionOptions = {};
  if (tls?.rejectUnauthorized !== undefined) {
    options.rejectUnauthorized = tls.rejectUnauthorized;
  }
  if (tls?.ca !== undefined) {
    options.ca = tls.ca;
  }
  if (tls?.cert !== undefined) {
    options.cert = tls.cert;
  }
  if (tls?.key !== undefined) {
    options.key = tls.key;
  }
  if (tls?.servername !== undefined) {
    options.servername = tls.servername;
  }
  return options;
}

function validatePort(port: number, rawInput: unknown): number {
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw validationError('Invalid Redis port: expected integer between 1 and 65535', {
      node: rawInput,
    });
  }
  return port;
}

function parseSingleUrl(url: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch (err) {
    throw validationError('Invalid Redis URL', { url, cause: String(err) });
  }
  if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
    throw validationError('Invalid Redis URL protocol: expected redis:// or rediss://', {
      protocol: parsed.protocol,
    });
  }
  if (parsed.hostname.length === 0) {
    throw validationError('Invalid Redis URL: missing hostname', { url });
  }
  if (parsed.port.length > 0) {
    validatePort(Number(parsed.port), url);
  }
  return parsed;
}

function parseClusterNode(node: string | ClusterNodeEndpoint): {
  readonly endpoint: ClusterNodeEndpoint;
  readonly usesTlsProtocol: boolean;
} {
  if (typeof node === 'object') {
    if (node.host.trim().length === 0) {
      throw validationError('Invalid Redis cluster node: empty host');
    }
    return {
      endpoint: {
        host: node.host.trim(),
        port: validatePort(node.port, node),
      },
      usesTlsProtocol: false,
    };
  }

  const trimmed = node.trim();
  if (trimmed.length === 0) {
    throw validationError('Invalid Redis cluster node: empty string');
  }

  if (trimmed.startsWith('redis://') || trimmed.startsWith('rediss://')) {
    const parsed = parseSingleUrl(trimmed);
    const port = parsed.port.length > 0 ? Number(parsed.port) : DEFAULT_REDIS_PORT;
    return {
      endpoint: {
        host: parsed.hostname,
        port: validatePort(port, trimmed),
      },
      usesTlsProtocol: parsed.protocol === 'rediss:',
    };
  }

  // Support host:port and [ipv6]:port
  const lastColon = trimmed.lastIndexOf(':');
  if (lastColon <= 0 || lastColon === trimmed.length - 1) {
    throw validationError('Invalid Redis cluster node: expected host:port or redis(s):// URL', {
      node: trimmed,
    });
  }

  const rawHost = trimmed.slice(0, lastColon);
  const host = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
  const port = validatePort(Number(trimmed.slice(lastColon + 1)), trimmed);

  if (host.length === 0) {
    throw validationError('Invalid Redis cluster node: empty host', { node: trimmed });
  }

  return {
    endpoint: { host, port },
    usesTlsProtocol: false,
  };
}

/**
 * Creates a single-node `ioredis.Redis` or multi-node `ioredis.Cluster` client from validated config.
 */
export function createRedisClient(config: RedisClientConfig): OrbitRedisClient {
  const connectTimeout =
    config.connectTimeoutMs !== undefined
      ? parsePositiveInt(config.connectTimeoutMs, 'connectTimeoutMs')
      : DEFAULT_CONNECT_TIMEOUT_MS;

  if (config.mode === 'single') {
    const parsedUrl = parseSingleUrl(config.url);
    const tlsOptions = toTlsConnectionOptions(config.tls, parsedUrl.protocol === 'rediss:');
    const options: RedisOptions = {
      connectTimeout,
      enableReadyCheck: config.enableReadyCheck ?? true,
      lazyConnect: config.lazyConnect ?? false,
      ...(config.keyPrefix !== undefined ? { keyPrefix: config.keyPrefix } : {}),
      ...(config.maxRetriesPerRequest !== undefined
        ? { maxRetriesPerRequest: config.maxRetriesPerRequest }
        : { maxRetriesPerRequest: 3 }),
      ...(tlsOptions !== undefined ? { tls: tlsOptions } : {}),
    };
    return new Redis(config.url, options);
  }

  if (config.nodes.length === 0) {
    throw validationError('Invalid Redis cluster config: nodes array must not be empty');
  }

  const parsedNodes = config.nodes.map(parseClusterNode);
  const anyRedissNode = parsedNodes.some((entry) => entry.usesTlsProtocol);
  const tlsOptions = toTlsConnectionOptions(config.tls, anyRedissNode);

  const redisOptions: RedisOptions = {
    connectTimeout,
    ...(config.keyPrefix !== undefined ? { keyPrefix: config.keyPrefix } : {}),
    ...(config.maxRetriesPerRequest !== undefined
      ? { maxRetriesPerRequest: config.maxRetriesPerRequest }
      : { maxRetriesPerRequest: 3 }),
    ...(tlsOptions !== undefined ? { tls: tlsOptions } : {}),
  };

  const clusterOptions: ClusterOptions = {
    enableReadyCheck: config.enableReadyCheck ?? true,
    lazyConnect: config.lazyConnect ?? false,
    ...(config.scaleReads !== undefined ? { scaleReads: config.scaleReads } : {}),
    redisOptions,
  };

  return new Cluster(
    parsedNodes.map((entry) => entry.endpoint),
    clusterOptions
  );
}

/**
 * Type guard narrowing an `OrbitRedisClient` to `ioredis.Cluster`.
 */
export function isClusterClient(client: OrbitRedisClient): client is Cluster {
  return client instanceof Cluster;
}

/**
 * Executes a `PING` health check against the Redis/Valkey client and measures latency.
 */
export async function checkRedisHealth(
  client: Pick<RedisCommandClient, 'ping'>
): Promise<RedisHealthCheckResult> {
  const started = performance.now();
  try {
    const reply = await client.ping();
    const latencyMs = Math.max(0, Math.round(performance.now() - started));
    if (reply !== 'PONG') {
      return { ok: false, latencyMs, error: `Unexpected PING reply: ${reply}` };
    }
    return { ok: true, latencyMs };
  } catch (err) {
    const latencyMs = Math.max(0, Math.round(performance.now() - started));
    return {
      ok: false,
      latencyMs,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Gracefully shuts down an `OrbitRedisClient`, falling back to `disconnect()` if `quit()` fails.
 */
export async function closeRedisClient(client: OrbitRedisClient): Promise<void> {
  try {
    await client.quit();
  } catch {
    client.disconnect();
  }
}
