import { USER_ROLES, can, holdsRecords, isCompanyRole, type ControlKind, type NodeType, type UserRole } from '@tonyai/shared-types';
import type { PrismaService } from '../prisma/prisma.service';

/**
 * Which companies a person may select, and the assignment each selection acts
 * under (LP4-10, change 01). The one definition the guard, `GET /me` and the
 * selector preferences share, computed from the current company tree.
 */

/** A company of ONE organisation, as the resolver reads it. */
export interface AuthorityNode {
  id: string;
  parentId: string | null;
  nodeType: NodeType;
  control: ControlKind;
  retiredAt: Date | null;
}

/** A stored access row. */
export interface AccessRole {
  subsidiaryId: string;
  kind: string;
  role: string;
}

/** A person's membership of an organisation, their access rows in it and its tree, as ONE statement read them. */
export interface AuthoritySnapshot {
  /** The membership's role; null when the person, the membership or the organisation no longer stands. */
  role: UserRole | null;
  /** Every company when the role or a super-admin row reaches into the tree, else the companies of the rows alone. */
  nodes: AuthorityNode[];
  /** `reported`: the categories a central reporter enters for the company, on a standard user's own row there. */
  access: (AccessRole & { role: UserRole; categories: string[]; reported: string[] })[];
}

const ORGANISATION_WIDE = USER_ROLES.filter((role) => can(role, 'scope.organisation'));

/**
 * The person's role, their access rows and the company tree together. In one
 * statement, so in one snapshot: read apart, a company that leaves an assigned
 * branch and takes in another between the reads would open companies the person
 * never had (Codex review, F5), and a person who lost the organisation would be
 * given what was created in it since (round 3, F25). A standard user's ticks
 * and the central reporter grants that close them are of that one moment too:
 * a tick withdrawn before a grant was narrowed never opened the category
 * (round 2, F18). Nothing is answered once the person, the membership or the
 * organisation no longer stands.
 *
 * How much of the tree is read is decided in the statement as well, from the
 * same rows (round 3, F27): a person with no super-admin assignment inherits
 * nothing, so no branch is read for them.
 */
export async function readAuthoritySnapshot(db: Pick<PrismaService, '$queryRaw'>, userId: string, organisationId: string): Promise<AuthoritySnapshot> {
  const rows = await db.$queryRaw<({ memberRole: UserRole } & { [K in keyof AuthorityNode]: AuthorityNode[K] | null }
    & { kind: string | null; role: UserRole | null; categories: string[] | null; reported: string[] | null })[]>`
    WITH member AS MATERIALIZED (
      SELECT m.role::text AS role,
             m.role::text = ANY(${ORGANISATION_WIDE}::text[]) OR EXISTS (
               SELECT 1 FROM user_subsidiary_access a
                WHERE a.user_id = m.profile_id AND a.organisation_id = m.organisation_id AND a.role = 'super_admin' AND a.kind <> 'central_reporter'
             ) AS whole
        FROM organisation_memberships m
        JOIN profiles p ON p.id = m.profile_id
        JOIN organisations o ON o.id = m.organisation_id
       WHERE m.profile_id = ${userId}::uuid AND m.organisation_id = ${organisationId}::uuid
         AND m.accepted_at IS NOT NULL AND m.removed_at IS NULL AND p.disabled_at IS NULL AND o.offboarded_at IS NULL
    )
    SELECT member.role AS "memberRole",
           s.id, s.parent_id AS "parentId", s.node_type::text AS "nodeType", s.control::text AS control, s.retired_at AS "retiredAt",
           held.kind, held.role::text AS role, held.categories,
           CASE WHEN held.role = 'standard_user' AND held.kind <> 'central_reporter' THEN ARRAY(
             SELECT DISTINCT unnest(g.categories) FROM user_subsidiary_access g
              WHERE g.subsidiary_id = s.id AND g.organisation_id = s.organisation_id AND g.kind = 'central_reporter' ORDER BY 1
           ) END AS reported
      FROM member
      LEFT JOIN (
        subsidiaries s
        LEFT JOIN user_subsidiary_access held
          ON held.subsidiary_id = s.id AND held.organisation_id = s.organisation_id AND held.user_id = ${userId}::uuid
      ) ON s.organisation_id = ${organisationId}::uuid AND (member.whole OR held.kind IS NOT NULL)
     ORDER BY s.id, held.kind`;
  const nodes = new Map<string, AuthorityNode>();
  const access: AuthoritySnapshot['access'] = [];
  for (const { memberRole: _memberRole, kind, role, categories, reported, ...node } of rows) {
    if (node.id === null) continue; // a member with no company
    // A person may hold a company role and a grant row for one company.
    if (!nodes.has(node.id)) nodes.set(node.id, node as AuthorityNode);
    if (kind !== null && role !== null) access.push({ subsidiaryId: node.id, kind, role, categories: categories ?? [], reported: reported ?? [] });
  }
  return { role: rows[0]?.memberRole ?? null, nodes: [...nodes.values()], access };
}

/** A company and every company below it, in the order of `nodes`: `company_branch` over a tree already read. */
export function branchOf(nodes: readonly AuthorityNode[], rootId: string): string[] {
  const below = new Map<string, string[]>();
  for (const { id, parentId } of nodes) if (parentId !== null) below.set(parentId, [...(below.get(parentId) ?? []), id]);
  const branch = new Set<string>();
  for (const queue = nodes.some((n) => n.id === rootId) ? [rootId] : []; queue.length;) {
    const id = queue.pop()!;
    if (branch.has(id)) continue; // a parent cycle ends here
    branch.add(id);
    queue.push(...(below.get(id) ?? []));
  }
  return nodes.filter((n) => branch.has(n.id)).map((n) => n.id);
}

export interface CompanyAuthority {
  role: UserRole;
  /** The company of the stored assignment that gives the authority. */
  rootId: string;
  /** Whether the role comes from an assigned company above, not a row here. */
  inherited: boolean;
}

/** Whether the selection screen offers a company: active, and one that holds records. */
export function isOffered(node: Pick<AuthorityNode, 'nodeType' | 'control' | 'retiredAt'>): boolean {
  return node.retiredAt === null && holdsRecords(node);
}

/**
 * The single authority of each company the person may act in: the explicit
 * role of the company's own row, else the nearest super-admin assignment above
 * it. Roles are never combined; a standard role passes nothing down, and a
 * central reporter grant is no company role at all.
 *
 * A retired company resolves too, so its history stays readable as it does for
 * a retired assigned company. A sector group or an associate below an
 * assignment never does. Rows and parents outside `nodes` — another
 * organisation's — give nothing, and a parent cycle ends the walk.
 */
export function companyAuthorities(nodes: readonly AuthorityNode[], access: readonly AccessRole[]): Map<string, CompanyAuthority> {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const explicit = new Map(access.filter((a) => a.kind !== 'central_reporter').map((a) => [a.subsidiaryId, a.role]));
  const out = new Map<string, CompanyAuthority>();
  for (const node of nodes) {
    const own = explicit.get(node.id);
    if (own !== undefined) {
      // A role this build does not know gets nothing, not the role above it.
      if (isCompanyRole(own)) out.set(node.id, { role: own, rootId: node.id, inherited: false });
      continue;
    }
    if (!holdsRecords(node)) continue;
    const seen = new Set([node.id]);
    let above = node.parentId === null ? undefined : byId.get(node.parentId);
    while (above && !seen.has(above.id)) {
      if (explicit.get(above.id) === 'super_admin') {
        out.set(node.id, { role: 'super_admin', rootId: above.id, inherited: true });
        break;
      }
      seen.add(above.id);
      above = above.parentId === null ? undefined : byId.get(above.parentId);
    }
  }
  return out;
}

/** A company tile: the node, the role acted with, and the authority root (null for an organisation-wide role). */
export interface OfferedCompany<N extends AuthorityNode> {
  node: N;
  role: UserRole;
  authorityRootId: string | null;
}

/**
 * The companies one membership is offered, in the order of `nodes` (every
 * company of its organisation): for a masterkey or an auditor the root and
 * each offered company, for the others each offered company they have an
 * authority at.
 */
export function offeredCompanies<N extends AuthorityNode>(nodes: readonly N[], accountRole: UserRole, access: readonly AccessRole[]): OfferedCompany<N>[] {
  if (can(accountRole, 'scope.organisation')) {
    return nodes
      // The root is never retired (company-tree's retire refuses the holding).
      .filter((n) => n.retiredAt === null && (n.parentId === null || holdsRecords(n)))
      .map((node) => ({ node, role: accountRole, authorityRootId: null }));
  }
  const authorities = companyAuthorities(nodes, access);
  return nodes.flatMap((node) => {
    const authority = authorities.get(node.id);
    return authority && isOffered(node) ? [{ node, role: authority.role, authorityRootId: authority.rootId }] : [];
  });
}
