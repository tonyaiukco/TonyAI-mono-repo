import { ApiError } from '@/lib/api';
import { formatNumber } from '@/lib/i18n/number';
import type { ErrorDescription } from '@/lib/i18n/errors';
import type { ViewCopy } from '@/lib/i18n/view-translator';
import { NACE_CODE_MAX_LENGTH, NACE_CODE_PATTERN } from '@/lib/types';
import type { Locale, NodeType, SubsidiaryBlockerKind, SubsidiarySummaryDTO } from '@/lib/types';

/**
 * The Subsidiaries screens' sentences (LP4-04 slice 2 PR C): what stands in
 * the way of a delete, whether a delete would take locations with it, and a
 * failed read or write in the user's words.
 */

/** The `subsidiaries` keys a blocker is worded with — one per kind. */
export type BlockerKey = `blockers.${SubsidiaryBlockerKind}`;

/**
 * Why the subsidiary cannot be deleted, one line per dependent, in the user's
 * language — the same facts and order as the API's own sentences
 * (`SubsidiarySummaryDTO.blockerCounts`; English word for word the server's,
 * its counts grouped). An API that sent no facts (an older build) is shown by
 * its English sentences, never by nothing.
 */
export function blockerLines(
  summary: Pick<SubsidiarySummaryDTO, 'blockers' | 'blockerCounts'>,
  { t, locale }: ViewCopy<BlockerKey>,
): string[] {
  const counts = summary.blockerCounts ?? [];
  if (counts.length === 0) return summary.blockers;
  return counts.map(({ kind, count }) => t(`blockers.${kind}`, { count: formatNumber(count, locale) }));
}

/** The `subsidiaries` key the deletable note is worded with. */
export type DeletableKey = 'dependents.deletableNothing';

/**
 * Said when nothing blocks a delete. Since the group tree (inc26-group-tree,
 * RD9) a facility blocks the delete like a child node does, so nothing ever
 * goes with a deleted company.
 */
export function deletableNote({ t }: ViewCopy<DeletableKey>): string {
  return t('dependents.deletableNothing');
}

/** The `subsidiaries` keys an error is worded with. */
export type SubsidiaryErrorKey = 'errors.forbidden' | 'errors.unavailable';

/**
 * A failed read or write on the subsidiary's page in the user's words. A seat
 * without access and an outage get the page's own sentences; anything else —
 * a lapsed session included — is described by its code (`describe`: the
 * catalogue's sentence, the server's English beneath a generic Turkish one
 * where the code is generic, K5).
 */
export function subsidiaryError(
  error: unknown,
  { t }: ViewCopy<SubsidiaryErrorKey>,
  describe: (error: unknown) => ErrorDescription,
): ErrorDescription {
  if (error instanceof ApiError) {
    if (error.status === 403) return { title: t('errors.forbidden') };
    if (error.status >= 500) return { title: t('errors.unavailable') };
  }
  return describe(error);
}

/** The optional NACE code: blank is none, else it must read as one. */
export function parseNaceCode(text: string): string | null | 'invalid' {
  const code = text.trim().toUpperCase();
  if (code === '') return null;
  return code.length <= NACE_CODE_MAX_LENGTH && NACE_CODE_PATTERN.test(code) ? code : 'invalid';
}

// --- The company register (Phase 3, Bug Report v5 item 10; design D9) ---------

/** A node as the register reads it. */
export interface RegisterNode {
  id: string;
  parentId: string | null;
  nodeType: NodeType;
  legalName: string;
  tradingName: string | null;
  sector: string | null;
  reportingStatus: string;
}

export interface CompanyRow<N extends RegisterNode = RegisterNode> {
  node: N;
  /** The enclosing sector group's name when the company sits directly under
   *  one, else its stored sector; null when it has neither. */
  sector: string | null;
  /** The nearest company above it, passing over a sector group; null at the
   *  root, or when the reader may not read that company. */
  parent: N | null;
}

/**
 * The register's rows: companies only — never a sector group — one per row,
 * by legal name in the reader's language. A parent the reader may not read is
 * not in `nodes`, so it is never named.
 */
export function companyRegisterRows<N extends RegisterNode>(nodes: readonly N[], locale: Locale): CompanyRow<N>[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const rows = nodes
    .filter((n) => n.nodeType !== 'sector_group')
    .map((node) => {
      const above = node.parentId ? byId.get(node.parentId) ?? null : null;
      const sector = above?.nodeType === 'sector_group' ? above.legalName : node.sector?.trim() || null;
      let parent: N | null = above;
      // Walk over sector groups to the nearest company; a group whose own
      // parent the reader may not read ends the walk with none.
      while (parent && parent.nodeType === 'sector_group') {
        parent = parent.parentId ? byId.get(parent.parentId) ?? null : null;
      }
      return { node, sector, parent };
    });
  return rows.sort((a, b) => a.node.legalName.localeCompare(b.node.legalName, locale, { sensitivity: 'base' }));
}

/** The register's sector filter: the distinct sectors of its rows, sorted. */
export function registerSectors(rows: readonly CompanyRow[], locale: Locale): string[] {
  const seen = new Set<string>();
  for (const r of rows) if (r.sector) seen.add(r.sector);
  return [...seen].sort((a, b) => a.localeCompare(b, locale, { sensitivity: 'base' }));
}

/** The rows of one sector, or every row for the empty filter. */
export function filterBySector<R extends CompanyRow>(rows: readonly R[], sector: string): R[] {
  return sector ? rows.filter((r) => r.sector === sector) : [...rows];
}
