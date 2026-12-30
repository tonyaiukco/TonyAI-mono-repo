import { can, holdsRecords, isCompanyRole, type ControlKind, type NodeType, type UserRole } from '@tonyai/shared-types';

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

/** The columns an `AuthorityNode` needs. */
export const AUTHORITY_NODE_SELECT = { id: true, parentId: true, nodeType: true, control: true, retiredAt: true } as const;

/** A stored access row. */
export interface AccessRole {
  subsidiaryId: string;
  kind: string;
  role: string;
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
