import { randomUUID } from 'node:crypto';
import {
  DomainError,
  UserRoleSchema,
  parseJurisdictionId,
  parseUnitId,
  parseUserId,
  type JurisdictionId,
  type UnitId,
  type UserId,
  type UserRole,
} from '@orbit/contracts';
import {
  type AdminUser as PrismaAdminUser,
  type Prisma,
  type RefreshSession as PrismaRefreshSession,
  type Responder as PrismaResponder,
} from '@orbit/db';

export interface AuthPrismaTx {
  readonly refreshSession: {
    findUnique(
      args: Prisma.RefreshSessionFindUniqueArgs & { include: { user: true } }
    ): Promise<(PrismaRefreshSession & { user: PrismaAdminUser }) | null>;
    updateMany(args: Prisma.RefreshSessionUpdateManyArgs): Promise<Prisma.BatchPayload>;
    create(args: Prisma.RefreshSessionCreateArgs): Promise<PrismaRefreshSession>;
  };
}

export interface AuthPrismaClient {
  readonly adminUser: {
    findFirst(args: Prisma.AdminUserFindFirstArgs): Promise<PrismaAdminUser | null>;
    findUnique(args: Prisma.AdminUserFindUniqueArgs): Promise<PrismaAdminUser | null>;
  };
  readonly responder?: {
    findUnique(
      args: Prisma.ResponderFindUniqueArgs
    ): Promise<Pick<PrismaResponder, 'unitId'> | null>;
  };
  readonly refreshSession: {
    create(args: Prisma.RefreshSessionCreateArgs): Promise<PrismaRefreshSession>;
    updateMany(args: Prisma.RefreshSessionUpdateManyArgs): Promise<Prisma.BatchPayload>;
  };
  $transaction<TResult>(fn: (tx: AuthPrismaTx) => Promise<TResult>): Promise<TResult>;
}

export interface AdminUserRecord {
  readonly id: UserId;
  readonly jurisdictionId: JurisdictionId;
  readonly email: string;
  readonly passwordHash: string;
  readonly role: UserRole;
  readonly isActive: boolean;
}

export interface RefreshSessionRecord {
  readonly id: string;
  readonly userId: UserId;
  readonly tokenHash: string;
  readonly expiresAt: Date;
  readonly revokedAt: Date | null;
  readonly createdAt: Date;
}

export interface CreateRefreshSessionInput {
  readonly userId: UserId;
  readonly tokenHash: string;
  readonly expiresAt: Date;
  readonly now?: Date;
}

export interface RotateRefreshSessionInput {
  readonly tokenHash: string;
  readonly newTokenHash: string;
  readonly newExpiresAt: Date;
  readonly now: Date;
}

export type RotateRefreshSessionResult =
  | { readonly status: 'not_found' }
  | { readonly status: 'revoked_reuse'; readonly userId: UserId }
  | { readonly status: 'expired'; readonly userId: UserId }
  | {
      readonly status: 'rotated';
      readonly user: AdminUserRecord;
      readonly session: RefreshSessionRecord;
    };

export interface RevokeRefreshSessionInput {
  readonly tokenHash?: string;
  readonly userId?: UserId;
  readonly now: Date;
}

export interface AuthRepository {
  findAdminByEmail(email: string): Promise<AdminUserRecord | null>;
  findAdminById(id: UserId): Promise<AdminUserRecord | null>;
  findResponderUnitId?(userId: UserId): Promise<UnitId | undefined>;
  createRefreshSession(input: CreateRefreshSessionInput): Promise<RefreshSessionRecord>;
  rotateRefreshSession(input: RotateRefreshSessionInput): Promise<RotateRefreshSessionResult>;
  revokeRefreshSession(input: RevokeRefreshSessionInput): Promise<number>;
  revokeAllUserSessions(userId: UserId, now: Date): Promise<number>;
}

function mapAdminUserRow(row: PrismaAdminUser): AdminUserRecord {
  const parsedRole = UserRoleSchema.safeParse(row.role);
  if (!parsedRole.success) {
    throw new DomainError({
      code: 'INTERNAL_ERROR',
      message: `Invalid persisted role '${row.role}' for user ${row.id}`,
    });
  }

  return {
    id: parseUserId(row.id),
    jurisdictionId: parseJurisdictionId(row.jurisdictionId),
    email: row.email.toLowerCase(),
    passwordHash: row.passwordHash,
    role: parsedRole.data,
    isActive: row.isActive,
  };
}

function mapRefreshSessionRow(row: PrismaRefreshSession): RefreshSessionRecord {
  return {
    id: row.id,
    userId: parseUserId(row.userId),
    tokenHash: row.tokenHash,
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
    createdAt: row.createdAt,
  };
}

/**
 * PostgreSQL-backed `AuthRepository` using `@orbit/db` Prisma primary connections
 * for strongly consistent credential lookup, token rotation, and revocation.
 */
export class PrismaAuthRepository implements AuthRepository {
  private readonly primary: AuthPrismaClient;

  public constructor(client: AuthPrismaClient) {
    this.primary = client;
  }

  public async findAdminByEmail(email: string): Promise<AdminUserRecord | null> {
    const normalized = email.trim().toLowerCase();
    const row = await this.primary.adminUser.findFirst({
      where: {
        email: {
          equals: normalized,
          mode: 'insensitive',
        },
      },
    });
    return row !== null ? mapAdminUserRow(row) : null;
  }

  public async findAdminById(id: UserId): Promise<AdminUserRecord | null> {
    const row = await this.primary.adminUser.findUnique({
      where: { id },
    });
    return row !== null ? mapAdminUserRow(row) : null;
  }

  public async findResponderUnitId(userId: UserId): Promise<UnitId | undefined> {
    const row = await this.primary.responder?.findUnique({
      where: { id: userId },
      select: { unitId: true },
    });
    return row !== null && row !== undefined ? parseUnitId(row.unitId) : undefined;
  }

  public async createRefreshSession(
    input: CreateRefreshSessionInput
  ): Promise<RefreshSessionRecord> {
    const row = await this.primary.refreshSession.create({
      data: {
        userId: input.userId,
        tokenHash: input.tokenHash,
        expiresAt: input.expiresAt,
        ...(input.now !== undefined ? { createdAt: input.now } : {}),
      },
    });
    return mapRefreshSessionRow(row);
  }

  public async rotateRefreshSession(
    input: RotateRefreshSessionInput
  ): Promise<RotateRefreshSessionResult> {
    return this.primary.$transaction(async (tx) => {
      const existing = await tx.refreshSession.findUnique({
        where: { tokenHash: input.tokenHash },
        include: { user: true },
      });

      if (existing === null) {
        return { status: 'not_found' };
      }

      const userId = parseUserId(existing.userId);

      // Revoked-token reuse invalidates all active sessions for the compromised user.
      if (existing.revokedAt !== null) {
        await tx.refreshSession.updateMany({
          where: { userId, revokedAt: null },
          data: { revokedAt: input.now },
        });
        return { status: 'revoked_reuse', userId };
      }

      if (existing.expiresAt.getTime() <= input.now.getTime()) {
        return { status: 'expired', userId };
      }

      const claimed = await tx.refreshSession.updateMany({
        where: { id: existing.id, revokedAt: null },
        data: { revokedAt: input.now },
      });

      if (claimed.count === 0) {
        await tx.refreshSession.updateMany({
          where: { userId, revokedAt: null },
          data: { revokedAt: input.now },
        });
        return { status: 'revoked_reuse', userId };
      }

      const created = await tx.refreshSession.create({
        data: {
          userId,
          tokenHash: input.newTokenHash,
          expiresAt: input.newExpiresAt,
          createdAt: input.now,
        },
      });

      return {
        status: 'rotated',
        user: mapAdminUserRow(existing.user),
        session: mapRefreshSessionRow(created),
      };
    });
  }

  public async revokeRefreshSession(input: RevokeRefreshSessionInput): Promise<number> {
    if (input.tokenHash !== undefined) {
      const result = await this.primary.refreshSession.updateMany({
        where: {
          tokenHash: input.tokenHash,
          revokedAt: null,
          ...(input.userId !== undefined ? { userId: input.userId } : {}),
        },
        data: { revokedAt: input.now },
      });
      return result.count;
    }

    if (input.userId !== undefined) {
      return this.revokeAllUserSessions(input.userId, input.now);
    }

    return 0;
  }

  public async revokeAllUserSessions(userId: UserId, now: Date): Promise<number> {
    const result = await this.primary.refreshSession.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: now },
    });
    return result.count;
  }
}

interface MutableRefreshSession {
  readonly id: string;
  readonly userId: UserId;
  readonly tokenHash: string;
  readonly expiresAt: Date;
  revokedAt: Date | null;
  readonly createdAt: Date;
}

/**
 * In-memory `AuthRepository` matching `PrismaAuthRepository` state-machine semantics
 * for unit and in-process gRPC testing without a live PostgreSQL instance.
 */
export class InMemoryAuthRepository implements AuthRepository {
  private readonly usersById = new Map<UserId, AdminUserRecord>();
  private readonly usersByEmail = new Map<string, AdminUserRecord>();
  private readonly responderUnitIds = new Map<UserId, UnitId>();
  private readonly sessionsByHash = new Map<string, MutableRefreshSession>();

  public constructor(initialUsers: readonly AdminUserRecord[] = []) {
    for (const user of initialUsers) {
      this.seedAdmin(user);
    }
  }

  public seedAdmin(user: AdminUserRecord): void {
    const normalized: AdminUserRecord = {
      ...user,
      email: user.email.trim().toLowerCase(),
    };
    this.usersById.set(normalized.id, normalized);
    this.usersByEmail.set(normalized.email, normalized);
  }

  public seedResponderUnitId(userId: UserId, unitId: UnitId): void {
    this.responderUnitIds.set(userId, unitId);
  }

  public async findAdminByEmail(email: string): Promise<AdminUserRecord | null> {
    return this.usersByEmail.get(email.trim().toLowerCase()) ?? null;
  }

  public async findAdminById(id: UserId): Promise<AdminUserRecord | null> {
    return this.usersById.get(id) ?? null;
  }

  public async findResponderUnitId(userId: UserId): Promise<UnitId | undefined> {
    return this.responderUnitIds.get(userId);
  }

  public async createRefreshSession(
    input: CreateRefreshSessionInput
  ): Promise<RefreshSessionRecord> {
    const session: MutableRefreshSession = {
      id: randomUUID(),
      userId: input.userId,
      tokenHash: input.tokenHash,
      expiresAt: input.expiresAt,
      revokedAt: null,
      createdAt: input.now ?? new Date(),
    };
    this.sessionsByHash.set(input.tokenHash, session);
    return { ...session };
  }

  public async rotateRefreshSession(
    input: RotateRefreshSessionInput
  ): Promise<RotateRefreshSessionResult> {
    const existing = this.sessionsByHash.get(input.tokenHash);
    if (existing === undefined) {
      return { status: 'not_found' };
    }

    if (existing.revokedAt !== null) {
      await this.revokeAllUserSessions(existing.userId, input.now);
      return { status: 'revoked_reuse', userId: existing.userId };
    }

    if (existing.expiresAt.getTime() <= input.now.getTime()) {
      return { status: 'expired', userId: existing.userId };
    }

    const user = this.usersById.get(existing.userId);
    if (user === undefined) {
      return { status: 'not_found' };
    }

    existing.revokedAt = input.now;

    const created: MutableRefreshSession = {
      id: randomUUID(),
      userId: existing.userId,
      tokenHash: input.newTokenHash,
      expiresAt: input.newExpiresAt,
      revokedAt: null,
      createdAt: input.now,
    };
    this.sessionsByHash.set(input.newTokenHash, created);

    return {
      status: 'rotated',
      user,
      session: { ...created },
    };
  }

  public async revokeRefreshSession(input: RevokeRefreshSessionInput): Promise<number> {
    if (input.tokenHash !== undefined) {
      const session = this.sessionsByHash.get(input.tokenHash);
      if (
        session === undefined ||
        session.revokedAt !== null ||
        (input.userId !== undefined && session.userId !== input.userId)
      ) {
        return 0;
      }
      session.revokedAt = input.now;
      return 1;
    }

    if (input.userId !== undefined) {
      return this.revokeAllUserSessions(input.userId, input.now);
    }

    return 0;
  }

  public async revokeAllUserSessions(userId: UserId, now: Date): Promise<number> {
    let revokedCount = 0;
    for (const session of this.sessionsByHash.values()) {
      if (session.userId === userId && session.revokedAt === null) {
        session.revokedAt = now;
        revokedCount += 1;
      }
    }
    return revokedCount;
  }
}
