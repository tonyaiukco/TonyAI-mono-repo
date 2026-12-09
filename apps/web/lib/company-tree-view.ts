import {
  allowedChildTypes,
  can,
  TREE_ACTIONS,
  type AuthUser,
  type CompanyTreeDTO,
  type CompanyTreeNodeDTO,
  type CompanyTreePersonDTO,
  type MembershipDTO,
  type MoveTreeNodeRequest,
  type RetireTreeNodeRequest,
  type TreeAction,
} from '@/lib/types';

/**
 * The company tree shared by Companies and Users (phase3-round2 tasks 3.3,
 * 3.4; spec `organisation-hierarchy`), out of the components so it is tested
 * (`company-tree-view.spec.ts`). The API decides each node's `actions`
 * (`treeActionsFor`) and authorises every action again on its own route; this
 * only arranges what the screens offer. Keys are in `subsidiaries.companyTree`.
 */

/** One node with the nodes beneath it: locations first, then companies, each in the API's order. */
export interface TreeItem {
  node: CompanyTreeNodeDTO;
  children: TreeItem[];
  depth: number;
}

/**
 * The tree from its flat list, rooted at the organisation. A node whose
 * parent the reader cannot see (a super_admin's context chain is sent, so
 * this is a defensive case) is placed under the organisation rather than lost.
 * Null when the answer holds no organisation node.
 */
export function treeOf(tree: Pick<CompanyTreeDTO, 'nodes'>): TreeItem | null {
  const root = tree.nodes.find((n) => n.kind === 'organisation');
  if (!root) return null;
  const known = new Set(tree.nodes.map((n) => n.id));
  const byParent = new Map<string, CompanyTreeNodeDTO[]>();
  for (const n of tree.nodes) {
    if (n === root) continue;
    const parent = n.parentId && known.has(n.parentId) ? n.parentId : root.id;
    const list = byParent.get(parent) ?? [];
    list.push(n);
    byParent.set(parent, list);
  }
  const rank = (n: CompanyTreeNodeDTO) => (n.kind === 'location' ? 0 : 1);
  const seen = new Set<string>();
  const build = (node: CompanyTreeNodeDTO, depth: number): TreeItem => {
    seen.add(node.id);
    const kids = [...(byParent.get(node.id) ?? [])]
      .filter((c) => !seen.has(c.id))
      .sort((a, b) => rank(a) - rank(b));
    return { node, depth, children: kids.map((c) => build(c, depth + 1)) };
  };
  return build(root, 0);
}

export function nodeById(tree: Pick<CompanyTreeDTO, 'nodes'>, id: string | null | undefined): CompanyTreeNodeDTO | null {
  return id ? tree.nodes.find((n) => n.id === id) ?? null : null;
}

/** A node and everything beneath it (companies and their locations). */
export function subtreeIds(tree: Pick<CompanyTreeDTO, 'nodes'>, id: string): Set<string> {
  const out = new Set<string>([id]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const n of tree.nodes) {
      if (n.parentId && out.has(n.parentId) && !out.has(n.id)) {
        out.add(n.id);
        grew = true;
      }
    }
  }
  return out;
}

/**
 * The locations a move carries (spec "Move with attached locations"): every
 * location of the company and of the companies beneath it; a location carries
 * itself.
 */
export function affectedLocationCount(tree: Pick<CompanyTreeDTO, 'nodes'>, node: Pick<CompanyTreeNodeDTO, 'id' | 'kind'>): number {
  if (node.kind === 'location') return 1;
  if (node.kind !== 'company') return 0;
  const below = subtreeIds(tree, node.id);
  return tree.nodes.filter((n) => n.kind === 'location' && below.has(n.id)).length;
}

/**
 * Where a node may be moved, as far as the screen can tell: an active company
 * that is not its current parent, not the node itself nor beneath it (a
 * cycle), and admits it by type (a company under the holding, a sub-holding
 * or a sector group; a child company under a company). A location moves to
 * another active company that is not a sector group. The API decides the rest
 * (an associate parent, records held meanwhile) and its refusal is shown.
 */
export function moveTargets(tree: Pick<CompanyTreeDTO, 'nodes'>, node: CompanyTreeNodeDTO): CompanyTreeNodeDTO[] {
  if (node.kind === 'organisation') return [];
  const companies = tree.nodes.filter((n) => n.kind === 'company' && !isRetired(n) && n.id !== node.parentId);
  if (node.kind === 'location') return companies.filter((c) => c.nodeType !== 'sector_group');
  const below = subtreeIds(tree, node.id);
  const type = node.nodeType;
  return companies.filter((c) => !below.has(c.id) && c.nodeType !== null && type !== null && allowedChildTypes(c.nodeType).includes(type));
}

/** The move request for a node and its new parent. */
export function moveRequest(node: Pick<CompanyTreeNodeDTO, 'kind' | 'id'>, newParentId: string): MoveTreeNodeRequest | null {
  if (node.kind === 'organisation') return null;
  return { target: { kind: node.kind, id: node.id }, newParentId };
}

export function retireRequest(node: Pick<CompanyTreeNodeDTO, 'kind' | 'id'>): RetireTreeNodeRequest | null {
  if (node.kind === 'organisation') return null;
  return { target: { kind: node.kind, id: node.id } };
}

/**
 * Whether a node is retired, as far as the answer tells: not active and
 * offering nothing. The API lists no action at a retired company or location
 * and every action a masterkey holds at any other, so for the one role that
 * moves nodes this is exact; a company that is merely not reporting yet
 * (`pending`) is also not `active`, and keeps its actions.
 */
export function isRetired(node: Pick<CompanyTreeNodeDTO, 'active' | 'actions'>): boolean {
  return !node.active && node.actions.length === 0;
}

/**
 * The status a node shows: a location is active or retired; a company is
 * active or inactive (retired, or not reporting yet: the answer does not
 * tell them apart for a reader without actions).
 */
export function nodeStatus(node: Pick<CompanyTreeNodeDTO, 'kind' | 'active'>): 'active' | 'retired' | 'inactive' {
  if (node.active) return 'active';
  return node.kind === 'location' ? 'retired' : 'inactive';
}

/**
 * The actions the side panel offers at a node: exactly the node's `actions`
 * (none at a retired node: the API lists none there), in one fixed order.
 * `supported`: the actions the host screen handles; an action the host leaves
 * out is not shown there.
 */
export function panelActions(node: Pick<CompanyTreeNodeDTO, 'actions'>, supported: readonly TreeAction[] = TREE_ACTIONS): TreeAction[] {
  return TREE_ACTIONS.filter((a) => node.actions.includes(a) && supported.includes(a));
}

/**
 * The people shown at a node of the Users tree: the organisation's
 * organisation-wide roles (masterkeys and auditors) at the organisation, each
 * company's people at that company, none at a location.
 */
export function peopleAt(tree: Pick<CompanyTreeDTO, 'people'>, node: Pick<CompanyTreeNodeDTO, 'kind' | 'id'>): CompanyTreePersonDTO[] {
  if (node.kind === 'location') return [];
  const at = node.kind === 'organisation' ? null : node.id;
  return tree.people.filter((p) => p.subsidiaryId === at);
}

/** The number of people the Users tree shows at a node (its badge). */
export function peopleCount(tree: Pick<CompanyTreeDTO, 'people'>, node: Pick<CompanyTreeNodeDTO, 'kind' | 'id'>): number {
  return peopleAt(tree, node).length;
}

/**
 * Whether the person browses the tree at all (spec "Other roles"): a
 * masterkey, an auditor or a super_admin — never a standard user, nor anyone
 * under the central reporter membership (the API answers 403 to both).
 */
export function mayBrowseTree(
  user: (Pick<AuthUser, 'role'> & { memberships?: readonly MembershipDTO[]; selectedMembership?: string | null }) | null | undefined,
): boolean {
  if (!user) return false;
  const selected = user.selectedMembership ? user.memberships?.find((m) => m.key === user.selectedMembership) : undefined;
  if (selected?.kind === 'central_reporter') return false;
  return can(user.role, 'scope.organisation') || can(user.role, 'company.create_child');
}

/** Whether the tree is read-only for the person (an auditor): no node offers an action. */
export function treeIsReadOnly(tree: Pick<CompanyTreeDTO, 'nodes'>): boolean {
  return tree.nodes.every((n) => n.actions.length === 0);
}

/** The ids the tree opens with: the organisation and every company (locations are leaves). */
export function initiallyExpanded(tree: Pick<CompanyTreeDTO, 'nodes'>): Set<string> {
  return new Set(tree.nodes.filter((n) => n.kind !== 'location').map((n) => n.id));
}

/** Where "Manage people" leads from a node: the Users screen, with the node selected. */
export function managePeopleHref(node: Pick<CompanyTreeNodeDTO, 'kind' | 'id'>): string {
  return node.kind === 'organisation' ? '/users?view=tree' : `/users?view=tree&node=${encodeURIComponent(node.id)}`;
}

export const chartPalette = [
  '#d6eee4', '#dde9fb', '#fce2c8', '#ecdff8', '#fae3ec', '#d9eff4',
  '#e5ebcb', '#fbefbf', '#dddff7', '#f6d9ce', '#d7e8cf', '#e8ded2',
];

export interface ChartCompany {
  node: CompanyTreeNodeDTO;
  parent: ChartCompany | null;
  children: ChartCompany[];
  locations: CompanyTreeNodeDTO[];
  descendants: number;
  ancestors: string[];
}

export function companyChart(tree: CompanyTreeDTO) {
  const nodes = new Map(tree.nodes.map(node => [node.id, node]));
  const direct = new Map<string, CompanyTreeNodeDTO[]>();
  for (const node of tree.nodes) {
    if (!node.parentId) continue;
    const children = direct.get(node.parentId) ?? [];
    children.push(node);
    direct.set(node.parentId, children);
  }
  const roots: ChartCompany[] = [];
  const companies = new Map<string, ChartCompany>();
  const authorised = new Set<string>();
  function visit(node: CompanyTreeNodeDTO, parent: ChartCompany | null, ancestors: string[]) {
    if (node.kind !== 'company' || authorised.has(node.id)) return;
    authorised.add(node.id);
    const children = direct.get(node.id) ?? [];
    if (node.nodeType === 'sector_group') {
      children.forEach(child => visit(child, parent, ancestors));
      return;
    }
    const locations = children.filter(child => child.kind === 'location');
    locations.forEach(location => authorised.add(location.id));
    const company: ChartCompany = { node, parent, ancestors, children: [], locations, descendants: 0 };
    companies.set(node.id, company);
    (parent?.children ?? roots).push(company);
    children.forEach(child => visit(child, company, []));
    company.descendants = company.children.reduce((count, child) => count + 1 + child.descendants, 0);
  }
  for (const id of tree.chartRootIds ?? []) {
    const root = nodes.get(id);
    if (!root) continue;
    const ancestors: string[] = [];
    const seen = new Set([id]);
    let ancestor = nodes.get(root.parentId ?? '');
    while (ancestor && !seen.has(ancestor.id)) {
      seen.add(ancestor.id);
      if (ancestor.kind === 'company' && ancestor.nodeType !== 'sector_group') ancestors.unshift(ancestor.name);
      ancestor = nodes.get(ancestor.parentId ?? '');
    }
    visit(root, null, ancestors);
  }
  return { roots, companies, nodes, direct, authorised };
}

export function cardSector(node: CompanyTreeNodeDTO) {
  return node.nodeType === 'holding' || node.nodeType === 'sub_holding' ? null : node.chartSector;
}

export function chartLabelKey(label: string) {
  return label.trim().normalize().replace(/[İIı]/g, 'i').toLowerCase();
}

export function chartLegend(visible: readonly ChartCompany[]) {
  const labels = new Map<string, NonNullable<CompanyTreeNodeDTO['chartSector']>>();
  for (const { node } of visible) {
    const sector = cardSector(node);
    if (!sector) continue;
    const key = chartLabelKey(sector.label);
    if (!labels.has(key)) labels.set(key, sector);
  }
  return [...labels.values()];
}
