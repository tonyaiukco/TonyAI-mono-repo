import { assertLocationYearsOpen, closureFor, invalidMonth } from '../locations/location-closure';
import { ForbiddenException, Injectable } from '@nestjs/common';
import { Prisma } from '@tonyai/db';
import {
  can,
  treeActionsFor, REPORTING_YEAR_MIN, REPORTING_YEAR_MAX,
  type CompanyTreeDTO,
  type CompanyTreeNodeDTO,
  type CompanyTreePersonDTO,
  type MoveTreeNodeRequest,
  type NodeType,
  type RetireTreeNodeRequest,
} from '@tonyai/shared-types';
import { AuditService } from '../audit/audit.service';
import { lockAndReadActor } from '../auth/access-admin.service';
import type { RequestUser } from '../auth/auth.types';
import { recordScopeSql } from '../activity-records/record-scope';
import { ResourceNotFoundError } from '../common/api-error';
import { PrismaService } from '../prisma/prisma.service';
import { SubsidiariesService } from '../subsidiaries/subsidiaries.service';
import { nodeMoveBlocked, nodePlacementInvalid, treeTriggerRefusal } from '../subsidiaries/tree-errors';
import { UsersQueryService } from '../users/users-query.service';

/**
 * phase3-round2-access-tree-and-upload (items 23 and 26; tasks 3.3, 3.4):
 * the selected organisation's company tree, one view for Companies and Users.
 *
 *  - Read by a masterkey and an auditor (the whole organisation) and a
 *    super_admin (its companies, with the chain above them for context); a
 *    standard user and a central reporter are refused — they enter data and
 *    hold no tree. Actions come from `treeActionsFor` (the capability table),
 *    and every action is authorised again by its own route.
 *  - People: the membership rows the caller administers (an auditor none).
 *  - Move: a masterkey's (`tree.restructure`). A company moves through the
 *    company placement rules (`SubsidiariesService.update`: never the
 *    holding, no cycle, an admitting parent, no record anywhere in its
 *    subtree; TA018 again under the organisation's tree lock). A location
 *    moves to another company of the organisation only while nothing refers
 *    to it (records, packages, upload rows, saved answers, boundaries), under
 *    the same tree lock and its own row lock, so a record written meanwhile
 *    either commits first and blocks the move or is refused by the record's
 *    composite site key. Ids never change.
 *  - Retire: a masterkey's. A company or a location leaves future selection
 *    and entry; its records, reports and history keep it. The holding is not
 *    retired; a company with an active child company is retired after it.
 */
@Injectable()
export class CompanyTreeService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly subsidiaries: SubsidiariesService,
    private readonly users: UsersQueryService,
    private readonly audit: AuditService,
  ) {}

  async read(user: RequestUser): Promise<CompanyTreeDTO> {
    const organisationId = assertTreeReader(user);
    // Whether a node holds records is read only from records the caller may
    // read (PR2 review, disclosure): a reader without organisation-wide reach
    // never learns of a record in a company it cannot read.
    const orgWide = can(user.role, 'scope.organisation');
    const readable = orgWide ? Prisma.sql`TRUE` : recordScopeSql(user, 'r');
    const [organisation, companies, locations, held] = await Promise.all([
      this.prisma.organisation.findUniqueOrThrow({ where: { id: organisationId }, select: { legalName: true, tradingName: true } }),
      // A rename can release a slot. Read the source label and its current
      // colour in one snapshot, using the allocator's database case folding.
      this.prisma.$queryRaw<{
        id: string; legalName: string; tradingName: string | null; parentId: string | null;
        nodeType: NodeType; reportingStatus: string; retiredAt: Date | null; label: string | null; paletteSlot: number | null;
      }[]>`
        SELECT s.id, s.legal_name AS "legalName", s.trading_name AS "tradingName", s.parent_id AS "parentId",
               s.node_type::text AS "nodeType", s.reporting_status::text AS "reportingStatus", s.retired_at AS "retiredAt",
               source.label, colour.palette_slot AS "paletteSlot"
        FROM subsidiaries s
        CROSS JOIN LATERAL (SELECT CASE WHEN s.node_type = 'sector_group'
          THEN coalesce(nullif(s.trading_name, ''), s.legal_name) ELSE nullif(btrim(s.sector), '') END AS label) source
        LEFT JOIN chart_sector_colours colour ON colour.organisation_id = s.organisation_id
          AND colour.label = public.chart_sector_key(source.label)
        WHERE s.organisation_id = ${organisationId}::uuid ORDER BY s.legal_name, s.id`,
      this.prisma.location.findMany({
        where: { subsidiary: { organisationId } },
        select: { id: true, name: true, subsidiaryId: true, retiredAt: true, retiredBy: true, lastOperatingMonth: true },
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
      }),
      this.prisma.$queryRaw<{ subsidiaryId: string; locationId: string | null }[]>`
        SELECT DISTINCT r.subsidiary_id::text AS "subsidiaryId", r.location_id::text AS "locationId"
          FROM activity_records r JOIN subsidiaries s ON s.id = r.subsidiary_id
         WHERE s.organisation_id = ${organisationId}::uuid AND ${readable}`,
    ]);
    const parentOf = new Map(companies.map((c) => [c.id, c.parentId]));
    // A company holds records when it or any company below it does.
    const holding = new Set<string>();
    for (const { subsidiaryId } of held) {
      for (let id: string | null | undefined = subsidiaryId; id && !holding.has(id); id = parentOf.get(id)) holding.add(id);
    }
    const locationsHolding = new Set(held.filter((h) => h.locationId).map((h) => h.locationId!));
    // A super_admin sees its companies, their locations and the chain above them.
    let visible: Set<string> | null = null;
    if (!orgWide) {
      visible = new Set<string>();
      for (const id of user.accessibleSubsidiaryIds) {
        for (let c: string | null | undefined = id; c && !visible.has(c); c = parentOf.get(c)) visible.add(c);
      }
    }
    const byId = new Map(companies.map(company => [company.id, company]));
    const actor = { role: user.role, companyIds: user.accessibleSubsidiaryIds };
    const organisationNode: CompanyTreeNodeDTO = {
      kind: 'organisation',
      id: organisationId,
      parentId: null,
      name: organisation.tradingName || organisation.legalName,
      nodeType: null,
      active: true,
      // A scoped reader's organisation node is context only.
      holdsRecords: orgWide && held.length > 0,
      actions: [],
    };
    organisationNode.actions = treeActionsFor(actor, organisationNode);
    const nodes: CompanyTreeNodeDTO[] = [organisationNode];
    for (const c of companies) {
      if (visible && !visible.has(c.id)) continue;
      const active = c.retiredAt === null && c.reportingStatus === 'active';
      // A company outside a scoped reader's companies is context only.
      const inScope = !visible || user.accessibleSubsidiaryIds.includes(c.id);
      const node: CompanyTreeNodeDTO = {
        kind: 'company',
        id: c.id,
        parentId: c.parentId ?? organisationId,
        name: c.tradingName || c.legalName,
        nodeType: c.nodeType as NodeType,
        active,
        holdsRecords: inScope && holding.has(c.id),
        actions: [],
      };
      if (inScope) {
        node.chartSector = null;
        if (c.nodeType === 'company' || c.nodeType === 'child_company') {
          let source = c;
          for (let parent = byId.get(c.parentId ?? ''); parent; parent = byId.get(parent.parentId ?? '')) {
            if (parent.nodeType === 'sector_group') {
              source = parent;
              break;
            }
          }
          if (source.label && source.paletteSlot != null) node.chartSector = { label: source.label, paletteSlot: source.paletteSlot };
        }
      }
      // A retired company takes no further action; one outside a scoped
      // reader's companies is context only.
      node.actions = c.retiredAt === null && inScope ? treeActionsFor(actor, node) : [];
      nodes.push(node);
    }
    const shownCompanies = new Set(nodes.filter((n) => n.kind === 'company').map((n) => n.id));
    for (const l of locations) {
      if (!shownCompanies.has(l.subsidiaryId) || (visible && !user.accessibleSubsidiaryIds.includes(l.subsidiaryId))) continue;
      const node: CompanyTreeNodeDTO = {
        kind: 'location',
        id: l.id,
        parentId: l.subsidiaryId,
        name: l.name,
        nodeType: null,
        active: l.retiredAt === null,
        closure: closureFor(user, l, byId.get(l.subsidiaryId)!),
        holdsRecords: locationsHolding.has(l.id),
        actions: [],
      };
      node.actions = l.retiredAt === null ? treeActionsFor(actor, node).filter(a => a !== 'retire') : [];
      nodes.push(node);
    }
    const people: CompanyTreePersonDTO[] = can(user.role, 'users.list')
      ? (await this.users.treeRows(user))
          .filter((r) => r.role !== null && r.state !== 'access_removed')
          .map((r) => ({
            profileId: r.profileId,
            fullName: r.fullName,
            email: r.email,
            subsidiaryId: r.subsidiaryId,
            role: r.role!,
            // One membership row per held company row and kind (N6).
            kind: r.kind === 'central_reporter' ? 'central_reporter' as const : 'assigned' as const,
            state: r.state,
          }))
      : [];
    const authorised = orgWide ? new Set(parentOf.keys()) : new Set(user.accessibleSubsidiaryIds);
    const chartRootIds = companies.filter((company) => {
      if (!authorised.has(company.id)) return false;
      for (let parent = company.parentId; parent; parent = parentOf.get(parent) ?? null) {
        if (authorised.has(parent)) return false;
      }
      return true;
    }).map((company) => company.id);
    return { organisationId, nodes, people, chartRootIds };
  }

  async move(user: RequestUser, input: MoveTreeNodeRequest): Promise<CompanyTreeDTO> {
    const organisationId = assertRestructurer(user);
    const targetId = input.target.id.toLowerCase();
    const parentId = input.newParentId.toLowerCase();
    if (input.target.kind === 'company') {
      await this.subsidiaries.update(user, targetId, { parentId });
      return this.read(user);
    }
    await this.prisma.$transaction(async (tx) => {
      const admin = await lockAndReadActor(tx, user, organisationId, 'tree.restructure');
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('tonyai.subsidiary_tree'), hashtext(${organisationId}))`;
      // Exclude year closure but allow a record writer holding the site to
      // finish its shared year check before we recheck references below.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext('tonyai.year:' || ${organisationId}::text), y)
        FROM (SELECT generate_series(${REPORTING_YEAR_MIN}::integer, ${REPORTING_YEAR_MAX}::integer) AS y ORDER BY y) years`;
      const [location] = await tx.$queryRaw<{ subsidiaryId: string; retiredAt: Date | null; createdAt: Date }[]>`
        SELECT l.subsidiary_id::text AS "subsidiaryId", l.retired_at AS "retiredAt", l.created_at AS "createdAt"
          FROM locations l JOIN subsidiaries s ON s.id = l.subsidiary_id
         WHERE l.id = ${targetId}::uuid AND s.organisation_id = ${organisationId}::uuid
           FOR UPDATE OF l`;
      if (!location) throw new ResourceNotFoundError('location_not_found');
      if (location.retiredAt) throw nodePlacementInvalid('A retired location does not move.');
      const parent = await tx.subsidiary.findFirst({
        where: { id: parentId, organisationId },
        select: { id: true, retiredAt: true, nodeType: true },
      });
      if (!parent) throw new ResourceNotFoundError('subsidiary_not_found');
      if (parent.retiredAt) throw nodePlacementInvalid('A location moves only under an active company.');
      if (parent.id === location.subsidiaryId) return;
      const [{ refers }] = await tx.$queryRaw<{ refers: boolean }[]>`
        SELECT (EXISTS (SELECT 1 FROM activity_records WHERE location_id = ${targetId}::uuid)
             OR EXISTS (SELECT 1 FROM fuel_batches WHERE location_id = ${targetId}::uuid)
             OR EXISTS (SELECT 1 FROM bulk_rows WHERE location_id = ${targetId}::uuid)
             OR EXISTS (SELECT 1 FROM bulk_mappings WHERE location_id = ${targetId}::uuid)
             OR EXISTS (SELECT 1 FROM inventory_boundary_sites WHERE location_id = ${targetId}::uuid)
             OR EXISTS (SELECT 1 FROM inventory_applicability_cells WHERE location_id = ${targetId}::uuid)
             OR EXISTS (SELECT 1 FROM inventory_sources WHERE location_id = ${targetId}::uuid)
             OR EXISTS (SELECT 1 FROM boundary_declaration_entities WHERE location_id = ${targetId}::uuid)) AS refers`;
      if (refers) throw nodeMoveBlocked();
      await assertLocationYearsOpen(tx, organisationId, location.subsidiaryId, location);
      await assertLocationYearsOpen(tx, organisationId, parent.id, location);
      // TA021 admits this one facility's move for this transaction only.
      await tx.$executeRaw`SELECT set_config('tonyai.location_move', ${targetId}, true)`;
      try {
        await tx.location.update({ where: { id: targetId }, data: { subsidiaryId: parent.id } });
      } catch (err) {
        throw treeTriggerRefusal(err) ?? (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2003' ? nodeMoveBlocked() : err);
      }
      await this.audit.record(
        admin,
        {
          action: 'update',
          entity: 'location',
          entityId: targetId,
          diff: { before: { subsidiaryId: location.subsidiaryId }, after: { subsidiaryId: parent.id } },
        },
        tx,
      );
    });
    return this.read(user);
  }

  async retire(user: RequestUser, input: RetireTreeNodeRequest): Promise<CompanyTreeDTO> {
    const organisationId = assertRestructurer(user);
    if (input.target.kind === 'location') throw invalidMonth();
    const targetId = input.target.id.toLowerCase();
    await this.prisma.$transaction(async (tx) => {
      const admin = await lockAndReadActor(tx, user, organisationId, 'tree.restructure');
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('tonyai.subsidiary_tree'), hashtext(${organisationId}))`;
      const now = new Date();
      const [company] = await tx.$queryRaw<{ nodeType: string; retiredAt: Date | null }[]>`
        SELECT node_type::text AS "nodeType", retired_at AS "retiredAt" FROM subsidiaries
         WHERE id = ${targetId}::uuid AND organisation_id = ${organisationId}::uuid FOR NO KEY UPDATE`;
      if (!company) throw new ResourceNotFoundError('subsidiary_not_found');
      if (company.retiredAt) return;
      if (company.nodeType === 'holding') throw nodePlacementInvalid('The holding is the root of the tree and is not retired.');
      const active = await tx.subsidiary.count({ where: { parentId: targetId, organisationId, retiredAt: null } });
      if (active > 0) throw nodePlacementInvalid('Retire the companies under it first.');
      await tx.subsidiary.update({ where: { id: targetId }, data: { retiredAt: now, retiredBy: admin.id } });
      await this.audit.record(
        admin,
        { action: 'retire', entity: 'subsidiary', entityId: targetId, diff: { before: { retiredAt: null }, after: { retiredAt: now.toISOString() } } },
        tx,
      );
    });
    return this.read(user);
  }
}

/** Who reads the tree: a masterkey, an auditor, a super_admin — never under a central reporter membership. */
function assertTreeReader(user: RequestUser): string {
  const reads = can(user.role, 'scope.organisation') || can(user.role, 'company.create_child');
  if (!user.organisationId || !reads || user.membership?.kind === 'central_reporter') {
    throw new ForbiddenException('The company tree is for administrators and auditors.');
  }
  return user.organisationId;
}

function assertRestructurer(user: RequestUser): string {
  if (!user.organisationId || !can(user.role, 'tree.restructure')) {
    throw new ForbiddenException('Only a masterkey moves or retires companies and locations.');
  }
  return user.organisationId;
}
