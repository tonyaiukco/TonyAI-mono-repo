import { ForbiddenException } from '@nestjs/common';
import {
  BULK_OUT_OF_SCOPE,
  can,
  foldCompanyName,
  holdsRecords,
  type BulkEntityOptionDTO,
  type BulkEntityTarget,
  type ControlKind,
  type NodeType,
} from '@tonyai/shared-types';
import type { RequestUser } from '../auth/auth.types';
import { CategoryNotGrantedError, assertCategoryGranted, grantedCategories } from '../activity-records/record-scope';
import type { PrismaService } from '../prisma/prisma.service';

/**
 * Who a bulk upload may write to, and how a name in the file becomes one of
 * them (phase3 design D10). Entities are the company register read live: a
 * company that holds records, or one of its locations. The uploader's
 * authority is the selected membership's (D3): a company role's company, a
 * central reporter's grant companies with the category, a masterkey's whole
 * organisation — each with its locations. Nothing here ever creates an entity.
 */

export interface RegisterEntity {
  /** The location's id for a location, else the company's. */
  key: string;
  subsidiaryId: string;
  locationId: string | null;
  /** The names a file's name is compared with: legal and short name, or the location's name. */
  names: string[];
  /** Shown: the location's name, or the company's short name. */
  label: string;
  companyLabel: string;
}

export interface EntityRegister {
  entities: RegisterEntity[];
  byKey: Map<string, RegisterEntity>;
}

type RegisterClient = Pick<PrismaService, 'subsidiary' | 'location'>;

/**
 * The organisation's entities, as the register holds them now. A node that
 * holds no records (a sector group, an associate) is not an entity: a file
 * naming one finds no match and its name is asked (an associate's rows are
 * then answered out of scope).
 */
export async function loadRegister(prisma: RegisterClient, organisationId: string): Promise<EntityRegister> {
  const companies = (
    await prisma.subsidiary.findMany({
      // PR2: a retired company takes no new entry (TA019): not an entity.
      where: { organisationId, retiredAt: null },
      select: { id: true, legalName: true, tradingName: true, nodeType: true, control: true },
      orderBy: { id: 'asc' },
    })
  ).filter((c) => holdsRecords(c as { nodeType: NodeType; control: ControlKind }));
  const ids = companies.map((c) => c.id);
  const locations = ids.length
    ? await prisma.location.findMany({
        where: { subsidiaryId: { in: ids }, retiredAt: null },
        select: { id: true, name: true, subsidiaryId: true },
        orderBy: { id: 'asc' },
      })
    : [];
  const entities: RegisterEntity[] = [];
  const shortName = new Map<string, string>();
  for (const c of companies) {
    const label = c.tradingName?.trim() || c.legalName;
    shortName.set(c.id, label);
    entities.push({
      key: c.id,
      subsidiaryId: c.id,
      locationId: null,
      names: [c.legalName, ...(c.tradingName?.trim() ? [c.tradingName] : [])],
      label,
      companyLabel: label,
    });
  }
  for (const l of locations) {
    const companyLabel = shortName.get(l.subsidiaryId)!;
    entities.push({ key: l.id, subsidiaryId: l.subsidiaryId, locationId: l.id, names: [l.name], label: l.name, companyLabel });
  }
  return { entities, byKey: new Map(entities.map((e) => [e.key, e])) };
}

/**
 * The companies the caller may enter `category` for under its membership:
 * every one in its scope that holds records, narrowed for a standard user
 * (the central reporter membership included) to the companies whose grant
 * ticks the category — `grantedCategories` already leaves out a category a
 * central reporter enters for the company (D7). None for a role that does not
 * author records.
 */
export function authorisedCompanies(user: RequestUser, category: string, register: EntityRegister): Set<string> {
  if (!can(user.role, 'record.author')) return new Set();
  const inRegister = new Set(register.entities.filter((e) => e.locationId === null).map((e) => e.subsidiaryId));
  const out = new Set<string>();
  for (const id of user.accessibleSubsidiaryIds) {
    if (!inRegister.has(id)) continue;
    if (can(user.role, 'scope.categories') && !(grantedCategories(user, id) as readonly string[]).includes(category)) continue;
    out.add(id);
  }
  return out;
}

/** The entities of `companies` and their locations, in the register's order. */
export function authorisedEntities(register: EntityRegister, companies: ReadonlySet<string>): RegisterEntity[] {
  return register.entities.filter((e) => companies.has(e.subsidiaryId));
}

/**
 * Whether the caller may open a bulk upload of `category` at all — the same
 * refusals as a manual entry: a role that authors no record is forbidden; a
 * standard user under its company role meets `assertCategoryGranted` (the
 * category not ticked, or entered by a central reporter); under the central
 * reporter membership, a category no grant company holds is
 * `category_not_granted`.
 */
export function assertMayUpload(user: RequestUser, category: string): void {
  if (!can(user.role, 'record.author')) throw new ForbiddenException();
  if (!can(user.role, 'scope.categories')) return;
  if (user.membership?.kind === 'company') {
    assertCategoryGranted(user, user.membership.subsidiaryId, category);
    return;
  }
  const any = user.accessibleSubsidiaryIds.some((id) => (grantedCategories(user, id) as readonly string[]).includes(category));
  if (!any) throw new CategoryNotGrantedError(category);
}

export function entityOption(e: RegisterEntity): BulkEntityOptionDTO {
  return { key: e.key, subsidiaryId: e.subsidiaryId, locationId: e.locationId, name: e.label, companyName: e.companyLabel };
}

// ── Names ───────────────────────────────────────────────────────────────────

/** The register by folded name: every entity whose legal, short or location name folds to it. */
export function nameIndex(register: EntityRegister): Map<string, RegisterEntity[]> {
  const index = new Map<string, RegisterEntity[]>();
  for (const e of register.entities) {
    for (const folded of new Set(e.names.map(foldCompanyName).filter((n) => n.length > 0))) {
      const list = index.get(folded) ?? [];
      list.push(e);
      index.set(folded, list);
    }
  }
  return index;
}

/**
 * A saved entity answer: a register entity (by its key), or out of scope. The
 * company is named beside the key as well: a retired entity is not in the register.
 */
export type SavedEntityAnswer = { entityKey: string; subsidiaryId?: string } | typeof BULK_OUT_OF_SCOPE;

/**
 * How a name is settled, before any answer the current upload gives:
 *
 * 1. the name equal (under `foldCompanyName`) to exactly one entity the
 *    uploader may write and to no other entity of the register: `recognised`;
 * 2. an answer saved for the name: out of scope; an entity the uploader may
 *    write; or, saved for an entity outside that authority, `outside_access`;
 * 3. equal only to entities outside the authority: `outside_access`;
 * 4. equal to several entities, at least one of which the uploader may write
 *    — two authorised entities, or one beside an entity outside the
 *    authority: asked (`ambiguous`), never guessed;
 * 5. equal to none: asked (`no_match`).
 */
export type EntityDecision =
  | { mark: 'saved' | 'recognised'; target: BulkEntityTarget }
  | { mark: 'outside_access' }
  | { mark: 'unknown'; reason: 'no_match' | 'ambiguous' };

export function decideEntityName(
  folded: string,
  index: ReadonlyMap<string, readonly RegisterEntity[]>,
  authorised: ReadonlySet<string>,
  saved: SavedEntityAnswer | undefined,
  register: EntityRegister,
): EntityDecision {
  const matches = index.get(folded) ?? [];
  const mine = matches.filter((e) => authorised.has(e.subsidiaryId));
  if (mine.length === 1 && matches.length === 1) return { mark: 'recognised', target: targetOf(mine[0]!) };
  if (saved !== undefined) {
    if (saved === BULK_OUT_OF_SCOPE) return { mark: 'saved', target: BULK_OUT_OF_SCOPE };
    const entity = register.byKey.get(saved.entityKey);
    if (entity && authorised.has(entity.subsidiaryId)) return { mark: 'saved', target: targetOf(entity) };
    return { mark: 'outside_access' };
  }
  if (mine.length === 0 && matches.length > 0) return { mark: 'outside_access' };
  if (mine.length > 0) return { mark: 'unknown', reason: 'ambiguous' };
  return { mark: 'unknown', reason: 'no_match' };
}

export function targetOf(e: RegisterEntity): { subsidiaryId: string; locationId: string | null } {
  return { subsidiaryId: e.subsidiaryId, locationId: e.locationId };
}

// ── Similarity (display order only) ─────────────────────────────────────────

function bigrams(text: string): Map<string, number> {
  const grams = new Map<string, number>();
  for (let i = 0; i < text.length - 1; i += 1) {
    const g = text.slice(i, i + 2);
    grams.set(g, (grams.get(g) ?? 0) + 1);
  }
  return grams;
}

/** Dice's coefficient over character bigrams of the folded names, 0–1. */
export function nameSimilarity(a: string, b: string): number {
  if (a.length === 0 || b.length === 0) return 0;
  if (a === b) return 1;
  const ga = bigrams(a);
  const gb = bigrams(b);
  let shared = 0;
  for (const [g, n] of ga) shared += Math.min(n, gb.get(g) ?? 0);
  const total = Math.max(a.length - 1, 0) + Math.max(b.length - 1, 0);
  return total === 0 ? 0 : (2 * shared) / total;
}

/**
 * The three entities most like a name, most like first (ties by label): a
 * display order for the question, computed over the entities the uploader
 * may write only. Never an answer.
 */
export function suggestEntities(folded: string, candidates: readonly RegisterEntity[], count = 3): string[] {
  return candidates
    .map((e) => ({ e, score: Math.max(...e.names.map((n) => nameSimilarity(folded, foldCompanyName(n)))) }))
    .filter((s) => s.score > 0)
    .sort((x, y) => y.score - x.score || x.e.label.localeCompare(y.e.label) || x.e.key.localeCompare(y.e.key))
    .slice(0, count)
    .map((s) => s.e.key);
}
