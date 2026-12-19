import { DomainError } from '@orbit/contracts';
import { PrismaClient, type Prisma } from '@prisma/client';
import { readReplicas } from '@prisma/extension-read-replicas';

export interface CreatePrismaClientOptions {
  readonly databaseUrl: string;
  readonly readReplicaUrls?: readonly string[];
  readonly log?: Prisma.LogLevel[];
}

function attachReadReplicas(client: PrismaClient, replicaUrls: [string, ...string[]]) {
  return client.$extends(
    readReplicas({
      url: replicaUrls,
    })
  );
}

export type ReplicatedPrismaClient = ReturnType<typeof attachReadReplicas>;
export type OrbitPrismaClient = PrismaClient | ReplicatedPrismaClient;

function normalizeNonEmptyUrls(urls: readonly string[] | undefined): string[] {
  if (!urls) {
    return [];
  }
  return urls.map((url) => url.trim()).filter((url) => url.length > 0);
}

function isNonEmptyUrlTuple(urls: string[]): urls is [string, ...string[]] {
  return urls.length > 0;
}

/**
 * Creates a Prisma client configured with an explicit primary URL and optional
 * PostgreSQL read replicas via `@prisma/extension-read-replicas`.
 */
export function createPrismaClient(options: CreatePrismaClientOptions): OrbitPrismaClient {
  const databaseUrl = options.databaseUrl.trim();
  if (databaseUrl.length === 0) {
    throw new DomainError({
      code: 'VALIDATION_ERROR',
      message: 'databaseUrl must be a non-empty string',
    });
  }

  const baseClient = new PrismaClient({
    datasourceUrl: databaseUrl,
    ...(options.log ? { log: options.log } : {}),
  });

  const replicaUrls = normalizeNonEmptyUrls(options.readReplicaUrls);
  if (isNonEmptyUrlTuple(replicaUrls)) {
    return attachReadReplicas(baseClient, replicaUrls);
  }

  return baseClient;
}

/**
 * Type guard checking whether a client instance has read-replica routing attached.
 */
export function isReplicatedPrismaClient(
  client: OrbitPrismaClient
): client is ReplicatedPrismaClient {
  return '$primary' in client && typeof client.$primary === 'function';
}
