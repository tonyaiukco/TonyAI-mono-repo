import { ForbiddenException, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Prisma } from '@tonyai/db';
import {
  displayRole,
  type AuditAction,
  type AuditEntity,
  type AuditLogDTO,
  type Paginated,
} from '@tonyai/shared-types';
import { PrismaService } from '../prisma/prisma.service';
import { resolveProfiles } from '../common/resolve-profiles';
import type { RequestUser } from '../auth/auth.types';
import { DEFAULT_AUDIT_LIMIT, MAX_AUDIT_LIMIT } from './audit.constants';
import { ListAuditQueryDto } from './dto/list-audit-query.dto';
import { can } from '@tonyai/shared-types';

/**
 * The single place an audit row is written.
 *
 * Before WP7 each of the eight feature services carried its own private
 * `audit()` helper. They drifted: none recorded the actor's role, none recorded
 * a tenant, half wrote the row inside the mutation's transaction and half after
 * it (so a crash in between lost the audit row), and the workflow transitions
 * all logged `action: 'update'` with the real transition buried in the diff.
 *
 * `audit_log` is APPEND-ONLY (CLAUDE.md, and there is no UPDATE/DELETE RLS
 * policy) — this service therefore only ever creates.
 */

// The taxonomy lives in @tonyai/shared-types — one source of truth. Writers
// import it from there directly rather than through this module.

/** Reading the trail is masterkey-only, matching the RLS policy exactly.
 * The API is the primary control (Prisma connects as the runtime role, which
 * bypasses RLS — LP1-03), so this check is what actually enforces it. */
// Readers: `can(role, 'audit.read')` — a masterkey and an auditor (INC-2.6 §6, ruling R4).

/** Accepts a transaction client so the audit row commits with the mutation. */
type Writer = Pick<Prisma.TransactionClient, 'auditLog'>;

@Injectable()
export class AuditService {
  constructor(private readonly prisma: PrismaService) {}

  async record(
    user: RequestUser,
    entry: {
      action: AuditAction;
      entity: AuditEntity;
      entityId: string | null;
      diff?: unknown;
    },
    /** Pass the `tx` client from inside a `$transaction` — always prefer this. */
    tx?: Writer,
    id?: string,
  ): Promise<void> {
    const writer: Writer = tx ?? this.prisma;
    await writer.auditLog.create({
      data: {
        ...(id ? { id } : {}),
        userId: user.id,
        // Stamped at write time: roles change, and rendering today's role next
        // to a year-old action would misstate who was allowed to do what.
        role: user.role,
        // Tenant scope comes from the ACTOR, not the entity — `report` rows have
        // no entityId and `delete` rows point at a row that is already gone.
        organisationId: user.organisationId,
        action: entry.action,
        entity: entry.entity,
        entityId: entry.entityId,
        diff: (entry.diff ?? null) as Prisma.InputJsonValue,
      },
    });
  }

  /** Personnel act on an organisation independently of every customer role. */
  async recordPersonnel(actorId: string, organisationId: string, entry: {
    action: AuditAction; entity: AuditEntity; entityId: string; diff: Prisma.InputJsonObject;
  }, tx: Writer): Promise<void> {
    await tx.auditLog.create({ data: { userId: actorId, role: null, organisationId, ...entry } });
  }

  /**
   * A row no person performed (LP4-01): the operator CLI's provisioning and
   * offboarding — the operator named in `diff.operator` — and a password reset
   * requested through the public endpoint (written when its cooldown is
   * claimed, before the link goes out). `userId` and `role` are null, as on
   * `rescore` rows; the tenant is the one acted on.
   */
  async recordSystem(
    entry: {
      organisationId: string | null;
      action: AuditAction;
      entity: AuditEntity;
      entityId: string | null;
      diff?: unknown;
    },
    tx?: Writer,
    /** Chosen by a caller that must find this very row again when its commit goes unanswered. */
    id?: string,
  ): Promise<void> {
    const writer: Writer = tx ?? this.prisma;
    await writer.auditLog.create({
      data: {
        ...(id ? { id } : {}),
        userId: null,
        role: null,
        organisationId: entry.organisationId,
        action: entry.action,
        entity: entry.entity,
        entityId: entry.entityId,
        diff: (entry.diff ?? null) as Prisma.InputJsonValue,
      },
    });
  }

  /** One stable identity across ambiguous commit acknowledgments. Batch closure
   * and its audit summary commit together. No UPDATE/DELETE of audit rows. */
  async finalize(
    user: RequestUser,
    entry: Parameters<AuditService['record']>[1],
    close?: (tx: Prisma.TransactionClient) => Promise<unknown>,
  ): Promise<void> {
    const id = randomUUID();
    let failure: unknown;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await this.prisma.$transaction(async (tx) => {
          const existing = await tx.auditLog.findUnique({ where: { id }, select: { id: true } });
          if (existing) return;
          await close?.(tx);
          await this.record(user, entry, tx, id);
        }, { timeout: 5_000, maxWait: 5_000 });
        return;
      } catch (error) { failure = error; }
    }
    throw failure;
  }

  /**
   * Read the trail, newest first, scoped to the caller's organisation.
   *
   * Tenant scoping uses `audit_log.organisation_id`, denormalised from the
   * ACTOR at write time — a `report` row has no `entityId` and a `delete` row
   * points at a row that no longer exists, so joining to the entity is not
   * possible for every action. A caller with no organisation reads nothing:
   * a null tenant would otherwise widen the query to every row ever written.
   */
  async list(
    user: RequestUser,
    query: ListAuditQueryDto,
  ): Promise<Paginated<AuditLogDTO>> {
    if (!can(user.role, 'audit.read')) {
      throw new ForbiddenException('Only a masterkey or an auditor may read the audit trail');
    }
    if (!user.organisationId) {
      // Default-deny, mirroring the guard's treatment of an org-less profile.
      return {
        items: [],
        total: 0,
        limit: Math.min(Math.max(query.limit ?? DEFAULT_AUDIT_LIMIT, 1), MAX_AUDIT_LIMIT),
        offset: Math.max(query.offset ?? 0, 0),
      };
    }

    const limit = Math.min(Math.max(query.limit ?? DEFAULT_AUDIT_LIMIT, 1), MAX_AUDIT_LIMIT);
    const offset = Math.max(query.offset ?? 0, 0);

    const where: Prisma.AuditLogWhereInput = {
      organisationId: user.organisationId,
      ...(query.entity ? { entity: query.entity } : {}),
      ...(query.action ? { action: query.action } : {}),
      ...(query.entityId ? { entityId: query.entityId } : {}),
      ...(query.userId ? { userId: query.userId } : {}),
      ...(query.from || query.to
        ? {
            createdAt: {
              ...(query.from ? { gte: new Date(query.from) } : {}),
              ...(query.to ? { lt: new Date(query.to) } : {}),
            },
          }
        : {}),
    };

    const [rows, total] = await Promise.all([
      this.prisma.auditLog.findMany({
        where,
        // `created_at` is TIMESTAMP(3) defaulting to the TRANSACTION start
        // time, so every row written in one transaction ties exactly — and
        // Postgres gives no stable order among ties. Without the id tiebreaker
        // an offset page can repeat a row or skip one, which on an append-only
        // compliance trail is the worst possible failure.
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit,
        skip: offset,
      }),
      this.prisma.auditLog.count({ where }),
    ]);

    // `audit_log.user_id` has no FK (the row must survive the actor's deletion),
    // so the actor is resolved separately — one query for the page, not per row.
    const [byId, organisation] = await Promise.all([
      resolveProfiles(this.prisma, rows.map((r) => r.userId)),
      // The role-model cut-over, read once per request (design Decision 10).
      this.prisma.organisation.findUnique({ where: { id: user.organisationId }, select: { roleModelChangedAt: true } }),
    ]);
    const cutOver = organisation?.roleModelChangedAt ?? null;

    return {
      items: rows.map((r) => {
        const profile = r.userId ? byId.get(r.userId) : undefined;
        return {
          id: r.id,
          action: r.action as AuditAction,
          entity: r.entity as AuditEntity,
          entityId: r.entityId,
          userId: r.userId,
          userEmail: profile?.email ?? null,
          userFullName: profile?.fullName ?? null,
          // The role STORED on the row, never the profile's current role: an
          // audit trail that re-derived it would misstate who was allowed to
          // do what at the time. Shown under its own role model: a
          // `super_admin` from before the cut-over was organisation-wide.
          role: displayRole(r.role, r.createdAt, cutOver),
          diff: (r.diff as Record<string, unknown> | null) ?? null,
          createdAt: r.createdAt.toISOString(),
        };
      }),
      total,
      limit,
      offset,
    };
  }

}
