import { BadRequestException, Injectable } from '@nestjs/common';
import {
  can, dashboardSourceCategories, dashboardState, holdsRecords, INVENTORY_CATEGORIES, mayAuthorRecords, validDashboardDisplay,
  type DashboardCategory, type DashboardDetailParams, type DashboardLocation, type DashboardRow, type DashboardSummary,
  type ReportingContext,
} from '@tonyai/shared-types';
import { grantedCategories } from '../activity-records/record-scope';
import type { RequestUser } from '../auth/auth.types';
import { errorBody } from '../common/api-error';
import { viewedSubsidiaryIds } from '../common/page-filters';
import { PrismaService } from '../prisma/prisma.service';
import { indexDashboardRecords } from './dashboard-credit';
import { detailPage, outstanding, type Outstanding } from './dashboard-details';
import { DashboardClock, evaluateCell, sumCounts } from './dashboard-evaluation';
import { generateObligations, readDashboardDeclaration } from './dashboard-obligations';
import { readDashboardRecords } from './dashboard-records.sql';

const displays: DashboardCategory[] = [...INVENTORY_CATEGORIES.filter(c => c !== 'Fugitive Gas'), 'Water'];

function permitted(user: RequestUser, id: string, display: DashboardCategory, context: ReportingContext) {
  const sources = dashboardSourceCategories(display, context);
  if (!can(user.role, 'scope.categories')) return sources;
  const grants = grantedCategories(user, id);
  return sources.filter(c => grants.includes(c) && !user.closedCategories?.[id]?.includes(c));
}

@Injectable()
export class DashboardService {
  constructor(private readonly prisma: PrismaService, private readonly clock: DashboardClock) {}

  async read(user: RequestUser, context: ReportingContext, selection?: DashboardDetailParams) {
    if (selection && !validDashboardDisplay(selection.displayCategory, context)) {
      throw new BadRequestException(errorBody('validation_failed', 'Invalid dashboard selection.'));
    }
    const organisationId = user.organisationId;
    const viewed = viewedSubsidiaryIds(user).filter(id => !context.subsidiaryId || id === context.subsidiaryId);
    const reportingYear = context.year;
    const asOf = this.clock.today();
    const summary: DashboardSummary = { reportingYear, asOf, rows: [], totals: sumCounts([]), unconfirmedLocations: [] };
    const gaps: Outstanding[] = [];
    const finish = () => ({ summary, details: selection && detailPage(user, context, selection, gaps) });
    if (!organisationId || !viewed.length) return finish();

    return this.prisma.$transaction(async tx => {
      const nodes = await tx.subsidiary.findMany({
        where: { organisationId, id: { in: viewed } },
        select: { id: true, legalName: true, parentId: true, nodeType: true, control: true, retiredAt: true },
        orderBy: { id: 'asc' },
      });
      const visible = new Map(nodes.map(n => [n.id, n]));
      const children = new Map<string, typeof nodes>();
      for (const node of nodes) {
        if (!node.parentId || !visible.has(node.parentId)) continue;
        const siblings = children.get(node.parentId) ?? [];
        siblings.push(node);
        children.set(node.parentId, siblings);
      }
      const roots = nodes.filter(n => !n.parentId || !visible.has(n.parentId));
      const ordered = [...roots];
      for (const node of ordered) ordered.push(...children.get(node.id) ?? []);
      if (ordered.length !== nodes.length || visible.size !== nodes.length) throw new Error('Invalid dashboard hierarchy');
      const group = (id: string) => ({ rowKind: 'group' as const, rowId: id });
      const selected = new Set<string>();
      if (selection) {
        const node = visible.get(selection.rowId);
        if (!node || (selection.rowKind === 'group' ? !children.has(node.id) : !holdsRecords(node))) return finish();
        selected.add(node.id);
        if (selection.rowKind === 'group') {
          for (const id of selected) for (const child of children.get(id) ?? []) selected.add(child.id);
        }
      }
      const companies = nodes.filter(n => holdsRecords(n) && (!selection || selected.has(n.id)));
      const ids = companies.map(n => n.id);
      if (!ids.length) return finish();
      const filters = selection ? [selection.displayCategory] : displays;
      const [declaration, locks, closed] = await Promise.all([
        readDashboardDeclaration(tx, organisationId, reportingYear, ids),
        selection ? tx.periodLock.findMany({ where: { reportingYear, subsidiaryId: { in: ids } },
          select: { subsidiaryId: true, periodValue: true } }) : [],
        selection ? tx.reportingYearClosure.findMany({ where: { organisationId, reportingYear, reopenedAt: null,
          OR: [{ subsidiaryId: null }, { subsidiaryId: { in: ids } }] }, select: { subsidiaryId: true } }) : [],
      ]);
      const locked = new Set(locks.map(l => l.subsidiaryId + '/' + l.periodValue));
      const closedYears = new Set(closed.map(c => c.subsidiaryId));
      const warnings = new Map<string, DashboardLocation>();
      const plans = companies.map(node => {
        const editable = mayAuthorRecords(user) && !node.retiredAt && !closedYears.has(null) && !closedYears.has(node.id);
        const items = filters.flatMap(display => {
          const categories = permitted(user, node.id, display, context);
          if (!categories.length) return [];
          const { obligations, unconfirmed } = generateObligations(declaration, { id: node.id, name: node.legalName },
            categories, editable, can(user.role, 'tree.restructure'));
          for (const [id, site] of unconfirmed) warnings.set(id, site);
          return [{ display, obligations }];
        });
        return { node, items };
      });
      const targets = plans.flatMap(plan => plan.items.flatMap(item => item.obligations));
      const candidates = indexDashboardRecords(await readDashboardRecords(tx, user, reportingYear, targets));
      const own = new Map<string, DashboardRow>();
      for (const { node, items } of plans) {
        const name = node.legalName;
        const cells: DashboardRow['cells'] = [];
        for (const { display, obligations } of items) {
          if (selection) {
            for (const row of obligations) {
              const gap = outstanding(row, candidates(row), asOf, period => locked.has(node.id + '/' + period));
              if (gap) gaps.push(gap);
            }
          } else cells.push(evaluateCell(display, reportingYear, asOf, obligations, candidates));
        }
        const parent = children.has(node.id) ? group(node.id) : null;
        own.set(node.id, { rowKind: 'company', rowId: node.id, parent, name, cells, totals: sumCounts(cells) });
      }
      if (selection) return finish();
      const groups = new Map<string, DashboardRow>();
      for (const node of ordered.reverse()) {
        const parent = node.parentId && visible.has(node.parentId) ? group(node.parentId) : null;
        const self = own.get(node.id);
        if (!children.has(node.id)) {
          if (self) self.parent = parent;
          continue;
        }
        const parts = [self, ...(children.get(node.id) ?? []).map(n => groups.get(n.id) ?? own.get(n.id))];
        const all = parts.flatMap(r => r?.cells ?? []);
        const cells = displays.flatMap(displayCategory => {
          const values = all.filter(c => c.displayCategory === displayCategory);
          if (!values.length) return [];
          const counts = sumCounts(values);
          return [{ displayCategory, ...counts, state: dashboardState(counts, asOf, reportingYear) }];
        });
        groups.set(node.id, { ...group(node.id), name: node.legalName, parent, cells, totals: sumCounts(cells) });
      }
      summary.rows = ordered.reverse().flatMap(n => [groups.get(n.id), own.get(n.id)].filter((r): r is DashboardRow => !!r));
      summary.totals = sumCounts([...own.values()].map(r => r.totals));
      summary.unconfirmedLocations = [...warnings.values()];
      return finish();
    }, { isolationLevel: 'RepeatableRead' });
  }
}
