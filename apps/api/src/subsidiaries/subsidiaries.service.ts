import { inspectNode, nodeCreator, nodeDeletionPreview } from '../organisation/node-deletion-preview';
import { assertCompanyNamesUnregistered } from './company-names';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import {
  Prisma,
  SubsidiaryStatus,
  TrackingGranularity,
  type ActivityRecordStatus,
  type Subsidiary,
} from '@tonyai/db';
import { PENDING_REVIEW_STATUSES, admitsChild, can } from '@tonyai/shared-types';
import type {
  BoundaryExclusionDTO,
  ControlKind,
  NodeType,
  SubsidiaryBlockerCount,
  SubsidiaryDTO,
  SubsidiarySummaryDTO,
} from '@tonyai/shared-types';
import { errorBody, ResourceNotFoundError } from '../common/api-error';
import { AccessAdminService, lockAndReadActor } from '../auth/access-admin.service';
import { CalculationsService } from '../calculations/calculations.service';
import { assertPricedGeography } from '../common/priced-geography';
import {
  nodeMoveBlocked,
  nodePlacementInvalid,
  nodeTypeFixed,
  treeCycle,
  treeTriggerRefusal,
} from './tree-errors';
import { PrismaService } from '../prisma/prisma.service';
import type { RequestUser } from '../auth/auth.types';
import { recordScopeWhere } from '../activity-records/record-scope';
import { AuditService } from '../audit/audit.service';
import { COMPANY_LOGOS_BUCKET } from '../storage/buckets';
import { StorageIntentsService, type ObjectRef } from '../storage/storage-intents.service';
import { LocationsService, TrustedParent } from '../locations/locations.service';
import { EDITABLE_STATUSES } from '../activity-records/activity-records.service';
import { CreateSubsidiaryDto } from './dto/create-subsidiary.dto';
import { UpdateSubsidiaryDto } from './dto/update-subsidiary.dto';

function requireCompanyField(field: string, value: unknown): void {
  if (typeof value !== 'string' || !value.trim()) throw new BadRequestException(`${field} must be a nonblank string`);
}

@Injectable()
export class SubsidiariesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly locations: LocationsService,
    private readonly accessAdmin: AccessAdminService,
    private readonly calculations: CalculationsService,
    private readonly intents: StorageIntentsService,
  ) {}

  /**
   * The company as the API answers it. `readable` is the caller's accessible
   * set: `parentId` is answered only for a parent in it, and `null` otherwise
   * (design D4) — a reader granted a child but not its parent learns nothing
   * of the parent, not even its id. Omitted for an audit row's diff, which
   * holds the stored value (its readers read the whole organisation).
   */
  private toDTO(s: Subsidiary, readable?: ReadonlySet<string>): SubsidiaryDTO {
    return {
      id: s.id,
      organisationId: s.organisationId,
      legalName: s.legalName,
      tradingName: s.tradingName,
      location: s.location,
      geographyCode: s.geographyCode,
      businessArea: s.businessArea,
      sector: s.sector,
      designatedPerson: s.designatedPerson,
      contactEmail: s.contactEmail,
      contactPhone: s.contactPhone,
      reportingStatus: s.reportingStatus,
      includedScopes: s.includedScopes,
      trackingGranularity: s.trackingGranularity,
      parentId: s.parentId !== null && (readable === undefined || readable.has(s.parentId)) ? s.parentId : null,
      nodeType: s.nodeType,
      control: s.control,
      sharePercent: s.sharePercent === null ? null : s.sharePercent.toNumber(),
      naceCode: s.naceCode,
      createdByRole: s.createdByRole,
      // History keeps a retired company; the pickers drop it by this (PR2).
      retiredAt: s.retiredAt?.toISOString() ?? null,
      createdAt: s.createdAt.toISOString(),
      updatedAt: s.updatedAt.toISOString(),
    };
  }

  private static readable(user: RequestUser, ...more: string[]): ReadonlySet<string> {
    return new Set([...user.accessibleSubsidiaryIds, ...more]);
  }

  /** Changing, moving or deleting a company, and setting its control, are
   *  organisation structure — a masterkey only (INC-2.6 §6, RD8). */
  private assertCanWrite(user: RequestUser): void {
    if (!can(user.role, 'company.write')) {
      throw new ForbiddenException('Only a masterkey may modify subsidiaries');
    }
    if (!user.organisationId) {
      throw new ForbiddenException('No organisation context for this user');
    }
  }

  async list(user: RequestUser): Promise<SubsidiaryDTO[]> {
    // In the reader's own organisation too: ids taken when the request arrived
    // could name a company an operator moved to another one since (owner's
    // sixth review of WP7, P2).
    const subs = await this.prisma.subsidiary.findMany({
      where: { id: { in: user.accessibleSubsidiaryIds }, organisationId: user.organisationId ?? undefined },
      orderBy: { createdAt: 'asc' },
    });
    const readable = SubsidiariesService.readable(user);
    return subs.map((s) => this.toDTO(s, readable));
  }

  async get(user: RequestUser, id: string): Promise<SubsidiaryDTO> {
    // Tenant isolation: ids outside the accessible set are treated as not found.
    if (!user.accessibleSubsidiaryIds.includes(id)) {
      throw new ResourceNotFoundError('subsidiary_not_found');
    }
    const s = await this.prisma.subsidiary.findUnique({ where: { id } });
    // Moved to another organisation since the request arrived: unknown here.
    if (!s || s.organisationId !== user.organisationId) throw new ResourceNotFoundError('subsidiary_not_found');
    return this.toDTO(s, SubsidiariesService.readable(user));
  }

  /**
   * The associates the caller can read, for the boundary-exclusions note
   * (design D8, RD11): in practice a masterkey's and an auditor's, since no
   * grant can name an associate. Name and share percent only.
   */
  async boundaryExclusions(user: RequestUser): Promise<BoundaryExclusionDTO[]> {
    // A scoped reader (a super_admin, a standard user) names no associate: no
    // grant can name one, and a list read through ids taken when the request
    // arrived could name a company withdrawn from it and ticked since (owner's
    // third review of WP7, P2; the spec's super_admin report names none).
    if (!can(user.role, 'scope.organisation') || user.accessibleSubsidiaryIds.length === 0) return [];
    const rows = await this.prisma.subsidiary.findMany({
      // In the reader's own organisation: an associate moved to another one
      // since the request arrived is not named (owner's fifth review of WP7, P2).
      where: { id: { in: user.accessibleSubsidiaryIds }, organisationId: user.organisationId ?? undefined, control: 'associate' },
      select: { id: true, legalName: true, sharePercent: true },
      orderBy: [{ legalName: 'asc' }, { id: 'asc' }],
    });
    return rows.map((r) => ({
      subsidiaryId: r.id,
      legalName: r.legalName,
      sharePercent: r.sharePercent === null ? null : r.sharePercent.toNumber(),
    }));
  }

  /**
   * Create a subsidiary and, optionally, its operational locations — all in one
   * transaction (round-1 UAT SUB-3).
   *
   * Atomic on purpose: a half-created subsidiary is worse than a failed create,
   * because its locations are its reporting borders and a partial set produces
   * a completeness denominator that is quietly wrong rather than obviously
   * missing.
   *
   * The locations go through `LocationsService.writeLocationForTrustedParent`
   * rather than `LocationsService.create`, because the latter checks
   * `accessibleSubsidiaryIds` — computed at authentication time, so it cannot
   * contain the subsidiary this very transaction just inserted. Using the
   * shared writer also means each location's audit row is byte-identical to one
   * created later through `POST /locations`.
   */
  async create(user: RequestUser, dto: CreateSubsidiaryDto): Promise<SubsidiaryDTO> {
    this.assertCanCreate(user, dto);
    // The timeout is stated, not inherited. Prisma's default is 5s; the DTO
    // caps `locations` so the work fits well inside it, and naming the number
    // here means a future raise of that cap has to confront this line.
    return this.prisma.$transaction(async (tx) => this.createInTx(tx, user, dto), {
      timeout: 10_000,
    });
  }

  private async createInTx(
    tx: Prisma.TransactionClient,
    user: RequestUser,
    dto: CreateSubsidiaryDto,
  ): Promise<SubsidiaryDTO> {
    // Pure input validation, before anything is written: the locations for this
    // subsidiary are in the request, so the invariant needs no DB read and no
    // ordering inside the transaction. An earlier cut refused the field on
    // create for exactly that supposed reason — which was wrong, and cost the
    // derived `UpdateSubsidiaryInput` and a hole in the key-parity guard.
    if (dto.trackingGranularity === 'location') {
      this.assertHasLocations(dto.locations?.length ?? 0);
    }
    requireCompanyField('legalName', dto.legalName);
    const placement = await this.resolvePlacement(tx, user, dto);
    if (placement.nodeType !== 'sector_group') {
      requireCompanyField('tradingName', dto.tradingName);
      requireCompanyField('sector', dto.sector);
    }
    // Every company created from now on is controlled (Phase 3, item 08): the
    // DTO accepts `controlled` alone.
    const control: ControlKind = 'controlled';
    // A sector group is a label: it holds no facility and takes its parent's
    // geography unchecked, since nothing is ever priced for it (D10). Every
    // other node takes only a geography the factor library prices.
    let geographyCode = dto.geographyCode;
    if (placement.nodeType === 'sector_group') {
      if ((dto.locations?.length ?? 0) > 0) {
        throw nodePlacementInvalid('A sector group holds no location: add the location to a company beneath it.');
      }
      // Sent or not, its parent's (owner review of WP7, P2: a form whose
      // coverage read failed sends none).
      geographyCode = placement.parentGeography ?? geographyCode;
    } else if (geographyCode !== undefined) {
      await assertPricedGeography(this.calculations, geographyCode);
    }
    // The DTO requires one for every other node; a sector group's parent has one.
    if (geographyCode === undefined) throw new BadRequestException('geographyCode is required');
    // A super_admin's child company (D5): its scope re-read under the
    // administration lock before anything is written, and its grant written
    // below in this same transaction.
    const byCreator = !can(user.role, 'company.write');
    if (byCreator) await this.accessAdmin.lockChildCompanyCreator(tx, user, placement.parentId as string);
    // A masterkey as it stands too, under the same lock: one disabled or
    // demoted while this request waited creates nothing (owner's third review
    // of WP7, P2).
    else await lockAndReadActor(tx, user, user.organisationId as string, 'company.write');
    // One name, one company (Phase 3, item 06): under the lock just taken.
    if (placement.nodeType !== 'sector_group') {
      await assertCompanyNamesUnregistered(
        tx, user.organisationId as string, [dto.legalName, dto.tradingName], (sid) => SubsidiariesService.readable(user).has(sid),
      );
    }
    let created: Subsidiary;
    try {
      created = await tx.subsidiary.create({
        data: {
          organisationId: user.organisationId as string,
          legalName: dto.legalName,
          tradingName: dto.tradingName ?? null,
          location: dto.location ?? null,
          geographyCode,
          businessArea: dto.businessArea ?? null,
          sector: dto.sector ?? null,
          designatedPerson: dto.designatedPerson ?? null,
          contactEmail: dto.contactEmail ?? null,
          contactPhone: dto.contactPhone ?? null,
          reportingStatus: (dto.reportingStatus ?? 'active') as SubsidiaryStatus,
          includedScopes: dto.includedScopes ?? [1, 2],
          trackingGranularity: (dto.trackingGranularity ??
            'subsidiary') as TrackingGranularity,
          parentId: placement.parentId,
          nodeType: placement.nodeType,
          control,
          naceCode: dto.naceCode ?? null,
          createdByRole: user.role,
          creatorId: user.id,
        },
      });
    } catch (e) {
      throw treeTriggerRefusal(e) ?? e;
    }
    await this.audit.record(
      user,
      {
        action: 'create',
        entity: 'subsidiary',
        entityId: created.id,
        diff: { after: this.toDTO(created) },
      },
      tx,
    );
    if (byCreator) await this.accessAdmin.grantChildCompanyCreator(tx, user, created.id);
    // One audit row per location, exactly as `POST /locations` writes them —
    // never a single batched row, or a location's history would depend on how
    // it was created.
    for (const loc of dto.locations ?? []) {
      await this.locations.writeLocationForTrustedParent(
        tx,
        user,
        TrustedParent.becauseJustCreated(created),
        loc,
      );
    }
    return this.toDTO(created, SubsidiariesService.readable(user, created.id));
  }

  /**
   * Who may create what (INC-2.6 §6, design D5) — role-only refusals, before
   * any company is looked at: a masterkey any admitted node; a super_admin a
   * controlled `child_company` only, its parent then checked against its
   * scope; anyone else nothing.
   */
  private assertCanCreate(user: RequestUser, dto: CreateSubsidiaryDto): void {
    if (!user.organisationId) throw new ForbiddenException('No organisation context for this user');
    if (can(user.role, 'company.write')) return;
    if (!can(user.role, 'company.create_child')) {
      throw new ForbiddenException('Only a masterkey may modify subsidiaries');
    }
    if (dto.nodeType !== 'child_company') {
      throw new ForbiddenException('A super_admin creates child companies only, under a company it is granted');
    }
    if (dto.control !== undefined && dto.control !== 'controlled') {
      throw new ForbiddenException("Only a masterkey sets a company's control");
    }
  }

  /**
   * Where a new node sits (RD7, RD14). A named parent must be readable by the
   * caller — anything else, another organisation's node included, answers as
   * an unknown company — and must admit the type. No parent named: under the
   * organisation's root as a `company`, or as the root itself (a `holding`)
   * when the organisation has none. The database's TA018 holds the same rules
   * for every writer; the API words them.
   */
  private async resolvePlacement(
    tx: Prisma.TransactionClient,
    user: RequestUser,
    dto: CreateSubsidiaryDto,
  ): Promise<{ parentId: string | null; nodeType: NodeType; parentGeography: string | null }> {
    const organisationId = user.organisationId as string;
    const select = { id: true, nodeType: true, control: true, geographyCode: true, retiredAt: true } as const;
    if (dto.parentId != null) {
      if (!user.accessibleSubsidiaryIds.includes(dto.parentId)) throw new ResourceNotFoundError('subsidiary_not_found');
      const parent = await tx.subsidiary.findFirst({ where: { id: dto.parentId, organisationId }, select });
      if (!parent) throw new ResourceNotFoundError('subsidiary_not_found');
      // PR2 (architect review P2-1): a retired company takes no child (also held by `subsidiaries_parent_active`).
      if (parent.retiredAt) throw nodePlacementInvalid('This company is retired and takes no child company.');
      const nodeType = dto.nodeType ?? 'company';
      if (nodeType === 'holding') throw nodePlacementInvalid('This organisation already has its holding, the root.');
      if (!admitsChild(parent, nodeType)) throw nodePlacementInvalid();
      return { parentId: parent.id, nodeType, parentGeography: parent.geographyCode };
    }
    const root = await tx.subsidiary.findFirst({ where: { organisationId, nodeType: 'holding' }, select });
    if (!root) {
      // The organisation's first node is its root.
      if (dto.nodeType !== undefined && dto.nodeType !== 'holding' && dto.nodeType !== 'company') {
        throw nodePlacementInvalid("An organisation's first company is its root, the holding.");
      }
      return { parentId: null, nodeType: 'holding', parentGeography: null };
    }
    const nodeType = dto.nodeType ?? 'company';
    if (nodeType === 'holding') throw nodePlacementInvalid('This organisation already has its holding, the root.');
    if (!admitsChild(root, nodeType)) throw nodePlacementInvalid();
    return { parentId: root.id, nodeType, parentGeography: root.geographyCode };
  }

  async update(
    user: RequestUser,
    id: string,
    dto: UpdateSubsidiaryDto,
  ): Promise<SubsidiaryDTO> {
    this.assertCanWrite(user);
    // Tenant check, not just the role check: without it a masterkey of one
    // organisation could update another organisation's subsidiary. 404 (never
    // 403) so the response cannot confirm the row exists — the same rule every
    // other scoped read/write in the API follows.
    const existing = await this.loadScoped(user, id);
    // A node's type is fixed at creation; the same type sent back is no change.
    if (dto.nodeType !== undefined && dto.nodeType !== existing.nodeType) throw nodeTypeFixed();

    if (dto.legalName !== undefined) requireCompanyField('legalName', dto.legalName);
    if (existing.nodeType !== 'sector_group') {
      if (dto.tradingName !== undefined) requireCompanyField('tradingName', dto.tradingName);
      if (dto.sector !== undefined) requireCompanyField('sector', dto.sector);
    }
    const data: Prisma.SubsidiaryUncheckedUpdateInput = {};
    if (dto.legalName !== undefined) data.legalName = dto.legalName;
    if (dto.tradingName !== undefined) data.tradingName = dto.tradingName;
    if (dto.location !== undefined) data.location = dto.location;
    if (dto.geographyCode !== undefined) data.geographyCode = dto.geographyCode;
    if (dto.businessArea !== undefined) data.businessArea = dto.businessArea;
    if (dto.sector !== undefined) data.sector = dto.sector;
    if (dto.designatedPerson !== undefined) data.designatedPerson = dto.designatedPerson;
    if (dto.contactEmail !== undefined) data.contactEmail = dto.contactEmail;
    if (dto.contactPhone !== undefined) data.contactPhone = dto.contactPhone;
    if (dto.reportingStatus !== undefined) {
      data.reportingStatus = dto.reportingStatus as SubsidiaryStatus;
    }
    if (dto.includedScopes !== undefined) data.includedScopes = dto.includedScopes;
    if (dto.trackingGranularity !== undefined) {
      await this.assertGranularityIsUsable(id, dto.trackingGranularity);
      data.trackingGranularity = dto.trackingGranularity as TrackingGranularity;
    }
    if (dto.naceCode !== undefined) data.naceCode = dto.naceCode;
    // In a transaction like create and delete. It was not, which left this
    // class half-atomic — a crash between the row write and the audit insert
    // lost the trail for an update while create and delete were safe.
    const updated = await this.prisma.$transaction(async (tx) => {
      // The actor as it stands, under the organisation's administrative lock:
      // a masterkey disabled or demoted while this request waited changes
      // nothing (owner review of WP7, P2). Taken first — the lock order every
      // writer of the tree and the grants follows (admin, tree, row).
      // The actor's own organisation, not the one read before the transaction:
      // an operator moving the company to another organisation meanwhile must
      // not let this request write there (owner's fourth review of WP7, P2).
      const organisationId = user.organisationId as string;
      await lockAndReadActor(tx, user, organisationId, 'company.write');
      if (dto.parentId !== undefined || dto.control !== undefined) {
        // TA018's own lock order, taken before the row: the organisation's
        // tree lock, then the node. Updating the row first and meeting the
        // tree lock in the trigger could deadlock against a move of an
        // ancestor, which holds the tree lock and then locks its subtree
        // (architect and security review, WP7).
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('tonyai.subsidiary_tree'), hashtext(${organisationId}))`;
      }
      // The node FOR NO KEY UPDATE, then read again: what changes, and the
      // audit row's `before`, come from the row as locked, not from the read
      // before the transaction — two moves of one company would otherwise
      // both record its first parent (owner review of WP7, P2). The lock also
      // serialises an associate tick against a record, a grant or a boundary
      // declaration, each of which reads the row FOR SHARE.
      // Locked in the actor's organisation: moved to another one meanwhile,
      // or deleted, it answers as unknown, and the lock keeps it here until
      // this transaction ends.
      const [held] = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM subsidiaries WHERE id = ${id}::uuid AND organisation_id = ${organisationId}::uuid FOR NO KEY UPDATE`;
      const current = held ? await tx.subsidiary.findUnique({ where: { id } }) : null;
      if (!current || current.organisationId !== organisationId) throw new ResourceNotFoundError('subsidiary_not_found');
      // A stored geography stays valid until it is changed (an existing
      // company is renamed whatever the library prices); a new one must be
      // priced; a sector group's is never priced, so never checked (D10).
      // Judged against the row as locked, so an edit that read an older value
      // cannot write back one the library no longer prices (owner review of
      // WP7, P2).
      if (dto.geographyCode !== undefined && dto.geographyCode !== current.geographyCode) {
        // A sector group's is its parent's (D10), set when it was created: not
        // a value of its own (owner's sixth review of WP7, P3).
        if (current.nodeType === 'sector_group') {
          throw nodePlacementInvalid("A sector group takes its parent's geography; it has none of its own to change.");
        }
        await assertPricedGeography(this.calculations, dto.geographyCode);
      }
      const moves = dto.parentId !== undefined && dto.parentId !== current.parentId;
      if (moves) data.parentId = dto.parentId;
      const controlChanges = dto.control !== undefined && dto.control !== current.control;
      if (controlChanges) data.control = dto.control;
      if (moves) await this.assertMovable(tx, user, current, dto.parentId ?? null);
      // A sector group takes its parent's geography (D10) — when it moves too,
      // so it never keeps one its new parent does not have (owner's seventh
      // review of WP7, P3). No figure reads it.
      if (moves && current.nodeType === 'sector_group' && dto.parentId) {
        const newParent = await tx.subsidiary.findUnique({ where: { id: dto.parentId }, select: { geographyCode: true } });
        if (newParent) data.geographyCode = newParent.geographyCode;
      }
      // A changed name must not be another company's (Phase 3, item 06); an
      // unchanged one is never re-checked, so a stored duplicate stays editable.
      if (current.nodeType !== 'sector_group') {
        const renamed = [
          dto.legalName !== undefined && dto.legalName !== current.legalName ? dto.legalName : null,
          dto.tradingName !== undefined && dto.tradingName !== current.tradingName ? dto.tradingName : null,
        ];
        await assertCompanyNamesUnregistered(tx, organisationId, renamed, (sid) => SubsidiariesService.readable(user).has(sid), id);
      }
      // Nothing to change (a move to the parent it already has — a repeated or
      // concurrent identical move): nothing written, no audit row (PR2).
      if (Object.keys(data).length === 0) return current;
      let row: Subsidiary;
      try {
        row = await tx.subsidiary.update({ where: { id }, data });
      } catch (e) {
        throw treeTriggerRefusal(e) ?? e;
      }
      await this.audit.record(
        user,
        {
          action: 'update',
          entity: 'subsidiary',
          entityId: id,
          diff: { before: this.toDTO(current), after: this.toDTO(row) },
        },
        tx,
      );
      return row;
    });
    return this.toDTO(updated, SubsidiariesService.readable(user));
  }

  /**
   * A move (INC-2.6 §2.2): the holding does not move and every other node
   * keeps a parent; the new parent is a readable node that admits the type;
   * never under the node itself or its subtree (`tree_cycle`); never while the
   * subtree — facilities included — holds a record in any status (RD6,
   * `node_move_blocked`). TA018 holds each rule again under the
   * organisation's lock, so a concurrent move or record the reads below miss
   * is refused there with the same code.
   */
  private async assertMovable(
    tx: Prisma.TransactionClient,
    user: RequestUser,
    node: Subsidiary,
    parentId: string | null,
  ): Promise<void> {
    if (node.nodeType === 'holding') throw nodePlacementInvalid('The holding is the root of the tree and does not move.');
    if (parentId === null) throw nodePlacementInvalid('Only the holding has no parent.');
    if (!user.accessibleSubsidiaryIds.includes(parentId)) throw new ResourceNotFoundError('subsidiary_not_found');
    const parent = await tx.subsidiary.findFirst({
      where: { id: parentId, organisationId: node.organisationId },
      select: { id: true, nodeType: true, control: true, retiredAt: true },
    });
    if (!parent) throw new ResourceNotFoundError('subsidiary_not_found');
    if (parent.retiredAt) throw nodePlacementInvalid('This company is retired and takes no child company.');
    if (parent.id === node.id) throw treeCycle();
    const [{ cycle }] = await tx.$queryRaw<{ cycle: boolean }[]>`
      WITH RECURSIVE up (id, parent_id) AS (
        SELECT s.id, s.parent_id FROM subsidiaries s WHERE s.id = ${parent.id}::uuid
        UNION
        SELECT s.id, s.parent_id FROM subsidiaries s JOIN up ON s.id = up.parent_id
      )
      SELECT EXISTS (SELECT 1 FROM up WHERE up.id = ${node.id}::uuid) AS cycle`;
    if (cycle) throw treeCycle();
    if (!admitsChild(parent, node.nodeType)) throw nodePlacementInvalid();
    const [{ records }] = await tx.$queryRaw<{ records: boolean }[]>`
      WITH RECURSIVE down (id) AS (
        SELECT ${node.id}::uuid
        UNION
        SELECT s.id FROM subsidiaries s JOIN down d ON s.parent_id = d.id
      )
      SELECT EXISTS (SELECT 1 FROM activity_records r WHERE r.subsidiary_id IN (SELECT id FROM down)) AS records`;
    if (records) throw nodeMoveBlocked();
  }

  /**
   * Refuse `location` granularity for a subsidiary that owns no locations.
   *
   * The denominator is `locations × 12`, so with none every slot is vacuously
   * covered and any cell holding a record reads as complete — on the one screen
   * whose whole job is to show where data is missing. (A cell with no records
   * at all still reads `missing`, so the failure needs one stray record to
   * surface; that is a narrower hole, not an absent one.) Refusing here rather
   * than special-casing it downstream keeps the invariant where it can be
   * stated once — a subsidiary measured by location has locations to measure.
   */
  private async assertGranularityIsUsable(
    subsidiaryId: string,
    granularity: string,
  ): Promise<void> {
    if (granularity !== 'location') return;
    this.assertHasLocations(
      await this.prisma.location.count({ where: { subsidiaryId } }),
    );
  }

  /** The same invariant stated for the create path, where the locations are in
   *  the request rather than the database. Both callers land here so the rule
   *  cannot be enforced on one write path and not the other. */
  private assertHasLocations(count: number): void {
    if (count === 0) {
      throw new BadRequestException(
        errorBody(
          'subsidiary_location_required',
          'Add at least one location before tracking this subsidiary by location — ' +
            'the completeness rule counts one invoice per location per month, and ' +
            'with no locations every slot is vacuously covered — a subsidiary ' +
            'holding no data at all would read as complete.',
        ),
      );
    }
  }

  /**
   * Count everything that hangs off a subsidiary, in one round of queries.
   *
   * Extracted so the delete guard and `GET /subsidiaries/:id/summary` cannot
   * disagree. If the read path counted separately it would eventually drift,
   * and the visible failure would be a control panel promising a delete that
   * the API then refuses — or, worse, hiding one it would have allowed.
   */
  private async countDependents(
    db: Prisma.TransactionClient | PrismaService,
    id: string,
    /** The reader's record scope for the panel's read-only view; none for a
     *  delete, which must count every record it would cascade. */
    recordScope: Prisma.ActivityRecordWhereInput = {},
    /** The reader's companies, for the panel: a child it cannot read is not
     *  counted (nor named). None for a delete, which counts every child. */
    childScope?: readonly string[],
    /** Whether to count the two central reporting blockers: a delete always
     *  does, the panel only for an organisation-wide reader. */
    countReporting = true,
  ) {
    // Annotated, not inferred: assignability is what catches a status that no
    // longer exists in the Prisma enum, and it names the bad one. The same trap
    // period-locks.service.ts documents — an index-lookup form would only be
    // guarded by TS7053, which this package has switched off.
    const reviewable: ActivityRecordStatus[] = [...PENDING_REVIEW_STATUSES];
    const editable: ActivityRecordStatus[] = [...EDITABLE_STATUSES];
    // `terminal` is everything else — the count below really is a `notIn`, and
    // `voided` lands in it by construction. Saying so plainly because the
    // outcome IS the intended one and should not read as an accident: a voided
    // record contributes to no total, but it IS the record that a figure was
    // withdrawn and why; deleting the subsidiary would cascade it away and take
    // the only trace of the restatement with it. Same reasoning as approved and
    // locked: a subsidiary that has reported data is retired, not deleted.

    const [
      terminalRecords,
      reviewRecords,
      openRecords,
      locations,
      periodLocks,
      targets,
      denominators,
      children,
      reportedRecords,
      fuelRows,
      fuelBatches,
      reportedBatches,
      bulkRows,
    ] =
      await Promise.all([
        db.activityRecord.count({
          where: { subsidiaryId: id, status: { notIn: [...editable, ...reviewable] }, AND: [recordScope] },
        }),
        db.activityRecord.count({
          where: { subsidiaryId: id, status: { in: reviewable }, AND: [recordScope] },
        }),
        db.activityRecord.count({
          where: { subsidiaryId: id, status: { in: editable }, AND: [recordScope] },
        }),
        db.location.count({ where: { subsidiaryId: id } }),
        db.periodLock.count({ where: { subsidiaryId: id } }),
        db.target.count({ where: { subsidiaryId: id } }),
        db.subsidiaryDenominator.count({ where: { subsidiaryId: id } }),
        db.subsidiary.count({ where: { parentId: id, ...(childScope ? { id: { in: [...childScope] } } : {}) } }),
        countReporting
          ? db.activityRecord.count({ where: { reportedBySubsidiaryId: id, subsidiaryId: { not: id } } })
          : Promise.resolve(0),
        countReporting ? db.fuelRow.count({ where: { subsidiaryId: id } }) : Promise.resolve(0),
        countReporting ? db.fuelBatch.count({ where: { subsidiaryId: id } }) : Promise.resolve(0),
        // Fuel batches this company reported for another (a withdrawn one too, whose records are gone):
        // their header keeps the company (`fuel_batches.reported_by_subsidiary_id`; fifth review of WP9 PR B).
        countReporting
          ? db.fuelBatch.count({ where: { reportedBySubsidiaryId: id, subsidiaryId: { not: id } } })
          : Promise.resolve(0),
        // A bulk upload's rows naming the company (phase3 D9; any state —
        // skipped and staged ones too) hold it by a RESTRICT key, as fuel rows do.
        countReporting ? db.bulkRow.count({ where: { subsidiaryId: id } }) : Promise.resolve(0),
      ]);
    return {
      terminalRecords,
      // Records, and fuel batches, it reported for another company: either keeps it.
      reportedRecords: reportedRecords + reportedBatches,
      // A batch always holds rows; its own count only keeps the delete from
      // reaching a foreign key should one ever stand alone.
      fuelRows: fuelRows + bulkRows > 0 ? fuelRows + bulkRows : fuelBatches,
      reviewRecords,
      openRecords,
      locations,
      children,
      periodLocks,
      targets,
      denominators,
    };
  }

  /**
   * Read-only view of the same counts, for the control panel.
   *
   * Tenant-scoped but NOT role-gated, matching `get()` and SUB-2's note that
   * "reads remain tenant-scoped for other roles" — it exposes nothing a caller
   * could not already obtain by listing the child collections they can see,
   * only far more cheaply. The record counts take the reader's record scope,
   * so a standard user's counts its ticked categories and own records only.
   */
  async summary(user: RequestUser, id: string): Promise<SubsidiarySummaryDTO> {
    if (!user.accessibleSubsidiaryIds.includes(id)) throw new ResourceNotFoundError('subsidiary_not_found');
    // The company's organisation and every count in ONE snapshot (REPEATABLE
    // READ, read only): a transfer between the check and the counts would
    // otherwise answer another organisation's numbers (owner's seventh review
    // of WP7, P2).
    return this.prisma.$transaction(async tx => {
      const row = await tx.subsidiary.findUnique({ where: { id } });
      if (!row || row.organisationId !== user.organisationId) throw new ResourceNotFoundError('subsidiary_not_found');
      const whole = can(user.role, 'scope.organisation');
      const counts = await this.countDependents(tx, id, recordScopeWhere(user), user.accessibleSubsidiaryIds, whole);
      const { terminalRecords, reviewRecords, openRecords, children, locations, targets, denominators, periodLocks } = counts;
      // Preserve the existing role-scoped reporting fields. Older consumers can
      // display the subset of protected dependencies their contract recognises.
      const blockerCounts: SubsidiaryBlockerCount[] = [];
      for (const kind of ['children', 'locations', 'terminalRecords', 'reviewRecords', 'openRecords', 'reportedRecords', 'fuelRows'] as const) {
        if (counts[kind] > 0) blockerCounts.push({ kind, count: counts[kind] });
      }
      const target = { kind: 'company' as const, organisationId: row.organisationId, subsidiaryId: row.id };
      const own = can(user.role, 'organisation_node.delete') && !whole && await nodeCreator(tx, target, row.creatorId) === user.id;
      const hasBlockingDependents = whole || own
        ? !(await nodeDeletionPreview(tx, target, row.creatorId, true)).decision.allowed
        : blockerCounts.length > 0;
      return {
        subsidiaryId: id, terminalRecords, reviewRecords, openRecords, children, locations, targets, denominators, periodLocks,
        hasBlockingDependents, blockerCounts,
        blockers: hasBlockingDependents ? ['This company has child nodes or protected inventory.'] : [],
      };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 15_000 });
  }

  async deletionPreview(user: RequestUser, id: string) {
    const company = await this.loadScoped(user, id);
    return this.prisma.$transaction(async tx => (await inspectNode(tx, user, {
      kind: 'company', organisationId: company.organisationId, subsidiaryId: company.id,
    }, false)).preview, { isolationLevel: 'RepeatableRead' });
  }

  async remove(user: RequestUser, id: string): Promise<{ id: string; deleted: true }> {
    const company = await this.loadScoped(user, id);
    if (!can(user.role, 'organisation_node.delete')) {
      throw new ForbiddenException(errorBody('deletion_forbidden', 'You cannot delete this item.'));
    }
    // Delete + audit in one transaction: the row is gone afterwards, so a
    // failed audit insert would leave a deletion with no trail at all.
    // Stated, not inherited — the same argument the create path makes.
    const retired = await this.prisma.$transaction(async (tx) => {
      const { actor } = await inspectNode(tx, user, {
        kind: 'company', organisationId: company.organisationId, subsidiaryId: company.id,
      }, true);
      // A provider account is reusable setup. Its imported rows and packages
      // have already been checked separately as protected inventory.
      const mappings = await tx.$queryRaw<{ id: string }[]>`
        UPDATE fuel_accounts SET subsidiary_id = NULL, state = 'unmatched', confirmed_by = NULL,
          confirmed_at = NULL, updated_at = now()
        WHERE organisation_id = ${company.organisationId}::uuid AND subsidiary_id = ${id}::uuid RETURNING id`;
      for (const mapping of mappings) {
        await this.audit.record(actor, { action: 'update', entity: 'fuel_account', entityId: mapping.id,
          diff: { before: { subsidiaryId: id }, after: { subsidiaryId: null, state: 'unmatched' } } }, tx);
      }
      // Its grants go first, removed here rather than by the key's cascade,
      // and each removal is audited as a grant's removal is anywhere else
      // (security review, WP7) — only the rows this statement removed (owner
      // review, P2). A child company a super_admin created carries one from
      // the start.
      const grants = await tx.$queryRaw<{ userId: string; kind: string; categories: string[] }[]>`
        DELETE FROM user_subsidiary_access WHERE subsidiary_id = ${id}::uuid RETURNING user_id::text AS "userId", kind, categories`;
      // Its logo goes too, as a removal of the logo does (Phase 3, item 08):
      // the row and its audit row here, and the object's delete intent in the
      // same transaction — the key's cascade would leave the object orphaned
      // in Storage (review P2).
      const logo = await tx.subsidiaryLogo.findUnique({ where: { subsidiaryId: id } });
      const refs: ObjectRef[] = logo ? [{ bucket: COMPANY_LOGOS_BUCKET, path: logo.storagePath }] : [];
      if (logo) {
        await tx.subsidiaryLogo.delete({ where: { subsidiaryId: id } });
        await this.audit.record(actor, {
          action: 'delete', entity: 'subsidiary_logo', entityId: id,
          diff: { before: { fileName: logo.fileName, mimeType: logo.mimeType, sizeBytes: logo.sizeBytes, sha256: logo.sha256 }, after: null, reason: 'company deleted' },
        }, tx);
        await this.intents.enqueueDeletes(tx, refs, { reason: 'logo.company_deleted', organisationId: user.organisationId, subsidiaryId: id });
      }
      // The audit's `before` is the row the delete removed — not the read
      // before the transaction, which a move or rename may have overtaken.
      const deleted = await tx.subsidiary.delete({ where: { id } });
      await this.audit.record(
        actor,
        { action: 'delete', entity: 'subsidiary', entityId: id, diff: { before: this.toDTO(deleted) } },
        tx,
      );
      for (const { userId, kind, categories } of [...grants].sort((a, b) => a.userId.localeCompare(b.userId))) {
        // A central reporter grant's row names its kind and the categories it
        // held, as every withdrawal of one does (inc26-central-reporter-onboarding D6).
        const diff = kind === 'central_reporter'
          ? { subsidiaryId: id, reason: 'company deleted', kind, categories: [...categories].sort() }
          : { subsidiaryId: id, reason: 'company deleted' };
        await this.audit.record(actor, { action: 'delete', entity: 'subsidiary_access', entityId: userId, diff }, tx);
      }
      return refs;
    }, { timeout: 15_000 });
    // After the commit: a failure here is retried by the sweeper.
    if (retired.length) await this.intents.runNow(retired);
    return { id, deleted: true };
  }

  /**
   * Load a subsidiary the caller is entitled to see. Out-of-set ids 404 rather
   * than 403 so the response never confirms that a row exists in another
   * tenant (the project-wide rule, documented in permissions_and_roles.md §6.2).
   */
  private async loadScoped(user: RequestUser, id: string): Promise<Subsidiary> {
    if (!user.accessibleSubsidiaryIds.includes(id.toLowerCase())) {
      throw new ResourceNotFoundError('subsidiary_not_found');
    }
    const row = await this.prisma.subsidiary.findUnique({ where: { id } });
    // Moved to another organisation since the request arrived: unknown here
    // (owner's sixth review of WP7, P2) — the summary, the update's and the
    // delete's first read alike.
    if (!row || row.organisationId !== user.organisationId) throw new ResourceNotFoundError('subsidiary_not_found');
    return row;
  }
}
