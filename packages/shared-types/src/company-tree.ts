/**
 * phase3-round2-foundation — the live company tree (Round 2 items 23, 26). PR1
 * publishes the read contract, the per-role actions and the targeted
 * mutation inputs, and stores a location's retirement; PR2 implements the
 * routes (`GET /company-tree`, `POST /company-tree/move`,
 * `POST /company-tree/retire`) and their rules — a move only where no record
 * is held, no cycle, the role matrix. Contract and availability:
 * docs/api/endpoints.md "Company tree".
 */
import type { NodeType } from './group-tree';
import type { MembershipState } from './organisations';
import { can, type InviteUserRequest, type UserRole } from './index';

/** An organisation (the tree's top), a company, or a location of a company. */
export type TreeNodeKind = 'organisation' | 'company' | 'location';

/** What a caller may do at a node; nothing outside this list is offered. */
export const TREE_ACTIONS = ['add_company', 'add_location', 'rename', 'move', 'retire', 'manage_people'] as const;
export type TreeAction = (typeof TREE_ACTIONS)[number];

export interface CompanyTreeNodeDTO {
  /** Location nodes only. Absent on older servers. */
  closure?: import("./dashboard-administration").LocationClosure;
  kind: TreeNodeKind;
  /** The organisation's, company's or location's own id: never re-issued by a move. */
  id: string;
  /** A company's parent company, or the organisation's id for the root company;
   *  a location's company; null for the organisation itself. */
  parentId: string | null;
  name: string;
  /** A company's node type; null for an organisation or a location. */
  nodeType: NodeType | null;
  /** Active, or `inactive` (a company) / retired (a location): its records stay. */
  active: boolean;
  /** Whether it, or (for a company) anything under it, holds a record: a move is refused then. */
  holdsRecords: boolean;
  actions: TreeAction[];
  /** Presentation metadata for an accessible company. A neutral company has no sector. */
  chartSector?: { label: string; paletteSlot: number } | null;
}

/** A person shown at a node of the Users tree: masterkeys at the organisation, others at their companies. */
export interface CompanyTreePersonDTO {
  profileId: string;
  fullName: string;
  email: string;
  /** The organisation (`null`) or the company the role is held in. */
  subsidiaryId: string | null;
  role: UserRole;
  /**
   * PR2 review (N6): what the row is — a company role (`assigned`) or a
   * central reporter grant (`central_reporter`, a standard user's categories
   * granted by a masterkey; its role is not changed from the tree). A person
   * holding both in one company appears once per kind. At the organisation
   * (`subsidiaryId` null — an organisation-wide role, or a company role not
   * yet placed in a company) it is `assigned`.
   */
  kind: 'assigned' | 'central_reporter';
  state: MembershipState;
}

/** `GET /company-tree` (PR2): the selected organisation's tree, as the caller may see it. */
export interface CompanyTreeDTO {
  organisationId: string;
  /** Topmost authorised company branches, excluding context ancestors. */
  chartRootIds?: string[];
  nodes: CompanyTreeNodeDTO[];
  /** People and roles in the caller's scope only; empty for a reader that administers nobody (an auditor). */
  people: CompanyTreePersonDTO[];
}

/** `POST /company-tree/move` (PR2): a company (with its locations) or a location under another company. */
export interface MoveTreeNodeRequest {
  target: { kind: 'company' | 'location'; id: string };
  newParentId: string;
}

/** `POST /company-tree/retire` (PR2): a company made inactive, or a location retired; nothing is deleted. */
export interface RetireTreeNodeRequest {
  target: { kind: 'company' | 'location'; id: string };
}

/** The caller as the tree rule reads it: its role in the selected organisation and, for a super_admin, its companies. */
export interface TreeActor {
  role: UserRole;
  /** The companies a super_admin holds that role in; ignored for an organisation-wide role. */
  companyIds: readonly string[];
}

/**
 * The actions a caller may take at a node, from `ROLE_CAPABILITIES` alone
 * (Round 2 item 26; INC-2.6 §6) and the caller's scope — the whole
 * organisation for an organisation-wide role, its own companies otherwise:
 *  - add a company: `company.write` anywhere, `company.create_child` under a
 *    company in scope;
 *  - add a location: `location.write` at a company in scope;
 *  - rename a company or a location: `company.write` (item 26: renaming,
 *    moving and retiring are the masterkey's alone);
 *  - move and retire a company or a location: `tree.restructure`;
 *  - manage people: `users.set_role` at the organisation (its masterkeys and
 *    auditors), `users.set_access` at a company in scope.
 * An auditor reads the tree and holds none of these; a standard user is not
 * shown it.
 */
export function treeActionsFor(actor: TreeActor, node: Pick<CompanyTreeNodeDTO, 'kind' | 'id' | 'parentId'>): TreeAction[] {
  const role = actor.role;
  const inScope = (companyId: string | null) =>
    can(role, 'scope.organisation') || (companyId !== null && actor.companyIds.includes(companyId));
  const out: TreeAction[] = [];
  if (node.kind === 'organisation') {
    if (can(role, 'company.write')) out.push('add_company');
    if (can(role, 'users.set_role')) out.push('manage_people');
    return out;
  }
  if (node.kind === 'company') {
    if (can(role, 'company.write') || (can(role, 'company.create_child') && inScope(node.id))) out.push('add_company');
    if (can(role, 'location.write') && inScope(node.id)) out.push('add_location');
    if (can(role, 'company.write')) out.push('rename');
    if (can(role, 'tree.restructure')) out.push('move', 'retire');
    if (can(role, 'users.set_access') && inScope(node.id)) out.push('manage_people');
    return out;
  }
  if (can(role, 'company.write')) out.push('rename');
  if (can(role, 'tree.restructure')) out.push('move', 'retire');
  return out;
}

/** Creates an independent organisation and its root company. */
export interface CreateOrganisationRequest {
  /** Required by the staff handler. Optional during the transition from the customer selector. */
  firstCustomer?: Pick<InviteUserRequest, 'fullName' | 'email' | 'language'>;
  legalName: string;
  tradingName?: string | null;
  /** ISO 3166-1 alpha-2, as registration takes it. */
  country: string;
  geographyCode: string;
  /**
   * PR2: a client-chosen id for this creation (a UUID), kept as the new
   * organisation's id — a retry of the same request answers the same
   * organisation and creates nothing more.
   */
  requestId?: string;
}

/** The two identifiers remain stable on a retry by the original creator. */
export interface CreateOrganisationResponse {
  organisationId: string;
  rootSubsidiaryId: string;
}
