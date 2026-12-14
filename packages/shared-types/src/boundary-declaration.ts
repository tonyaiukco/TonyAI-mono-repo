/**
 * phase3-round2-foundation — the current boundary declaration and the year
 * closure (Round 2 item 20; K2). PR1 stores the current declaration (kept
 * identical to each organisation-year's highest version while the versioned
 * writer is live) and the closure tables; PR3 implements every operation
 * below. Contract and availability: docs/api/endpoints.md "Boundary
 * declaration and year closure".
 */
import { INVENTORY_CATEGORIES, INVENTORY_REASON_MAX_LENGTH, type InventoryCategory } from './inventory-boundary';

export type DeclarationApplicability = 'included' | 'excluded' | 'undetermined';

/** One entity × category cell of the current declaration. */
export interface DeclarationCellDTO {
  subsidiaryId: string;
  /** The site, or null for the company itself. */
  locationId: string | null;
  category: InventoryCategory;
  applicability: DeclarationApplicability;
  reason: string | null;
}

/** `GET /boundary-declarations/:year` (PR3): the organisation's one table for the year. */
export interface BoundaryDeclarationDTO {
  /** Null until this year has a declaration. */
  id?: string | null;
  organisationId: string;
  reportingYear: number;
  /** The legacy source, or null for a year without a legacy version. */
  source: { boundaryId: string; version: number; decision: 'unconfirmed' | 'confirmed' } | null;
  /** On company rows only. Absent on legacy responses, null for no decision. */
  entities: Array<{ subsidiaryId: string; locationId: string | null; firstMonth: number; lastMonth: number;
    waterSelected?: boolean | null }>;
  /** Each company × category's attribution level and cadence. */
  policies: Array<{ subsidiaryId: string; category: InventoryCategory; level: 'company' | 'sites'; reportingPeriod: string }>;
  cells: DeclarationCellDTO[];
  /** Each named source with its mapping, inclusion and reason (`sourceKey`: the version's source it came from). */
  sources: Array<{
    sourceKey: string; subsidiaryId: string; locationId: string | null; name: string; scope: number;
    mapping: 'mapped' | 'unsupported'; category: InventoryCategory | null; activityType: string | null;
    unsupportedReason: string | null; applicability: DeclarationApplicability; reason: string | null;
    reportingPeriod?: string | null; evidenceReportingPeriod?: string | null;
  }>;
  /** Every closure of the year in the caller's scope — the organisation's and each company's — reopened ones included. */
  closures: YearClosureDTO[];
}

/** Company edits apply to its sites. A legacy site or mapped source can
 * carry the only positive evidence for a company/category without a company cell. */
export function declarationSelection(
  declaration: {
    cells: readonly { subsidiaryId: string; locationId: string | null; category: string; applicability: string }[];
    sources: readonly { subsidiaryId: string; mapping: string; category: string | null; applicability: string }[];
  },
  subsidiaryId: string,
  category: InventoryCategory,
): DeclarationApplicability {
  const cells = declaration.cells.filter(cell => cell.subsidiaryId === subsidiaryId && cell.category === category);
  const company = cells.find(cell => cell.locationId === null);
  if (company?.applicability === 'included' || company?.applicability === 'excluded') return company.applicability;
  if (company) return 'undetermined';
  const sources = declaration.sources.filter(source => source.subsidiaryId === subsidiaryId && source.mapping === 'mapped' && source.category === category);
  const states = [...cells, ...sources].map(row => row.applicability);
  if (states.includes('undetermined')) return 'undetermined';
  return states.includes('included') ? 'included' : 'excluded';
}

/**
 * `PUT /boundary-declarations/:year/cells` (PR3): one company × category
 * change, applied at once and audited. Taking out a category that holds
 * records needs `confirmAffectedRecords` equal to their count, which a first
 * call without it answers (records are never deleted; they leave the totals).
 */
export interface PutDeclarationCellRequest {
  subsidiaryId: string;
  locationId: string | null;
  category: InventoryCategory;
  applicability: DeclarationApplicability;
  reason?: string | null;
  confirmAffectedRecords?: number;
  /** The company cell observed in the editor, null when no explicit cell existed. */
  expectedApplicability?: DeclarationApplicability | null;
}

export type PutDeclarationCellResult =
  | { applied: true; cell: DeclarationCellDTO }
  | { applied: false; affectedRecords: number; requiresConfirmation: true };

// ---------------------------------------------------------------------------
// Year closure (K2)
// ---------------------------------------------------------------------------

/** The whole organisation, or one company (K2 decides which the API offers). */
export const YEAR_CLOSURE_SCOPES = ['organisation', 'company'] as const;
export type YearClosureScope = (typeof YEAR_CLOSURE_SCOPES)[number];

/** A one-line reason shared by one or more excluded company × category pairs. */
export interface YearClosureExclusionGroup {
  pairs: Array<{ subsidiaryId: string; category: InventoryCategory }>;
  reason: string;
}

/** `POST /year-closures` (PR3). */
export interface CloseYearRequest {
  reportingYear: number;
  scope: YearClosureScope;
  /** For `company` only. */
  subsidiaryId?: string | null;
  exclusions: YearClosureExclusionGroup[];
}

/** `POST /year-closures/:id/reopen` (PR3): reopening always states why. */
export interface ReopenYearRequest {
  reason: string;
}

export interface YearClosureDTO {
  id: string;
  organisationId: string;
  reportingYear: number;
  scope: YearClosureScope;
  subsidiaryId: string | null;
  closedBy: string;
  closedAt: string;
  /** One row per excluded pair, each with its own copy of its reason. */
  exclusions: Array<{ subsidiaryId: string; category: InventoryCategory; reason: string }>;
  reopened: { by: string; at: string; reason: string } | null;
}

export type YearClosureProblem =
  | { code: 'scope_company_missing' | 'scope_company_unexpected' }
  | { code: 'reason_blank' | 'reason_too_long'; group: number }
  | { code: 'category_unknown'; group: number; category: string }
  | { code: 'pair_repeated'; subsidiaryId: string; category: string }
  | { code: 'pair_outside_scope'; subsidiaryId: string; category: string };

/**
 * A closure request as the rows it stores: every named pair with its group's
 * reason, in request order — one reason shared by several pairs is copied to
 * each. Refuses a company scope without its company (or the reverse), a pair of
 * another company in a company's closure, a blank
 * or over-long reason, a category outside the inventory's, and a pair named
 * twice. Whether each company belongs to the caller's organisation is the
 * database's (composite keys) and the API's to answer.
 */
export function expandYearClosure(request: CloseYearRequest):
  | { ok: true; rows: Array<{ subsidiaryId: string; category: InventoryCategory; reason: string }> }
  | { ok: false; problems: YearClosureProblem[] } {
  const problems: YearClosureProblem[] = [];
  if (request.scope === 'company' && !request.subsidiaryId) problems.push({ code: 'scope_company_missing' });
  if (request.scope === 'organisation' && request.subsidiaryId) problems.push({ code: 'scope_company_unexpected' });
  const rows: Array<{ subsidiaryId: string; category: InventoryCategory; reason: string }> = [];
  const seen = new Set<string>();
  request.exclusions.forEach((group, i) => {
    const reason = group.reason.trim();
    if (!reason) problems.push({ code: 'reason_blank', group: i });
    else if (reason.length > INVENTORY_REASON_MAX_LENGTH) problems.push({ code: 'reason_too_long', group: i });
    for (const pair of group.pairs) {
      if (!(INVENTORY_CATEGORIES as readonly string[]).includes(pair.category)) {
        problems.push({ code: 'category_unknown', group: i, category: pair.category });
        continue;
      }
      if (request.scope === 'company' && request.subsidiaryId && pair.subsidiaryId !== request.subsidiaryId) {
        problems.push({ code: 'pair_outside_scope', subsidiaryId: pair.subsidiaryId, category: pair.category });
        continue;
      }
      const key = `${pair.subsidiaryId}|${pair.category}`;
      if (seen.has(key)) {
        problems.push({ code: 'pair_repeated', subsidiaryId: pair.subsidiaryId, category: pair.category });
        continue;
      }
      seen.add(key);
      rows.push({ subsidiaryId: pair.subsidiaryId, category: pair.category, reason });
    }
  });
  return problems.length ? { ok: false, problems } : { ok: true, rows };
}

