import { describe, expect, it } from 'vitest';
import { MESSAGES } from '@/messages';
import { treeActionsFor, type CompanyTreeDTO, type CompanyTreeNodeDTO, type CompanyTreePersonDTO, type MembershipDTO, type NodeType, type TreeActor } from '@/lib/types';
import {
  affectedLocationCount,
  companyChart,
  chartLegend,
  cardSector,
  chartPalette,
  initiallyExpanded,
  isRetired,
  managePeopleHref,
  nodeStatus,
  mayBrowseTree,
  moveRequest,
  moveTargets,
  panelActions,
  peopleAt,
  retireRequest,
  subtreeIds,
  treeIsReadOnly,
  treeOf,
} from './company-tree-view';

/**
 * The shared company tree (phase3-round2 tasks 3.3, 3.4; spec
 * `organisation-hierarchy`): its shape, the actions its panel offers, where a
 * move may go and what it carries, and who browses it at all.
 */

const ORG = 'org-1';
const company = (id: string, parentId: string, nodeType: NodeType, extra: Partial<CompanyTreeNodeDTO> = {}): CompanyTreeNodeDTO => ({
  kind: 'company', id, parentId, name: id, nodeType, active: true, holdsRecords: false, actions: [], ...extra,
});
const location = (id: string, parentId: string, extra: Partial<CompanyTreeNodeDTO> = {}): CompanyTreeNodeDTO => ({
  kind: 'location', id, parentId, name: id, nodeType: null, active: true, holdsRecords: false, actions: [], ...extra,
});
const organisation: CompanyTreeNodeDTO = { kind: 'organisation', id: ORG, parentId: null, name: 'Holding plc', nodeType: null, active: true, holdsRecords: true, actions: [] };

// holding ─┬─ energy (sector group) ── gas (company) ─┬─ gas-site (location)
//          │                                           └─ gas-child (child company) ── child-site
//          ├─ metal (company) ── metal-site
//          └─ old (company, retired)
const nodes: CompanyTreeNodeDTO[] = [
  organisation,
  company('holding', ORG, 'holding'),
  location('metal-site', 'metal'),
  company('energy', 'holding', 'sector_group'),
  company('gas', 'energy', 'company'),
  location('gas-site', 'gas'),
  company('gas-child', 'gas', 'child_company'),
  location('child-site', 'gas-child'),
  company('metal', 'holding', 'company'),
  company('old', 'holding', 'company', { active: false }),
];
const person = (profileId: string, subsidiaryId: string | null, role: CompanyTreePersonDTO['role'], state: CompanyTreePersonDTO['state'] = 'active'): CompanyTreePersonDTO => ({
  profileId, fullName: profileId, email: `${profileId}@example.com`, subsidiaryId, role, state, kind: 'assigned',
});
const tree: CompanyTreeDTO = {
  organisationId: ORG,
  nodes,
  people: [person('mk', null, 'masterkey'), person('aud', null, 'auditor'), person('sa', 'gas', 'super_admin'), person('su', 'gas', 'standard_user', 'invitation_pending')],
};
const node = (id: string) => nodes.find((n) => n.id === id)!;

describe('the tree from its list', () => {
  it('roots at the organisation, locations before companies under each company', () => {
    const root = treeOf({ nodes: [...tree.nodes, location('holding-site', 'holding')] })!;
    expect(root.node.id).toBe(ORG);
    expect(root.children.map((c) => c.node.id)).toEqual(['holding']);
    const holding = root.children[0]!;
    expect(holding.children.map((c) => c.node.id)).toEqual(['holding-site', 'energy', 'metal', 'old']);
    const gas = holding.children[1]!.children[0]!;
    expect(gas.node.id).toBe('gas');
    expect(gas.children.map((c) => c.node.id)).toEqual(['gas-site', 'gas-child']);
    expect(gas.depth).toBe(3);
  });

  it('places a node whose parent is not shown under the organisation, and answers null without one', () => {
    const orphan = company('orphan', 'unseen', 'company');
    expect(treeOf({ nodes: [organisation, orphan] })!.children.map((c) => c.node.id)).toEqual(['orphan']);
    expect(treeOf({ nodes: [company('a', ORG, 'holding')] })).toBeNull();
  });

  it('opens the organisation and every company, not the locations', () => {
    const open = initiallyExpanded(tree);
    expect(open.has(ORG) && open.has('gas') && open.has('old')).toBe(true);
    expect(open.has('gas-site')).toBe(false);
  });
});

describe('a move', () => {
  it('carries every location of the company and the companies beneath it; a location carries itself', () => {
    expect([...subtreeIds(tree, 'gas')].sort()).toEqual(['child-site', 'gas', 'gas-child', 'gas-site']);
    expect(affectedLocationCount(tree, node('gas'))).toBe(2);
    expect(affectedLocationCount(tree, node('metal'))).toBe(1);
    expect(affectedLocationCount(tree, node('gas-site'))).toBe(1);
    expect(affectedLocationCount(tree, organisation)).toBe(0);
  });

  it('offers active parents that admit the company by type — never itself, its current parent, beneath it or a retired one', () => {
    // A company sits under the holding, a sub-holding or a sector group.
    expect(moveTargets(tree, node('metal')).map((n) => n.id)).toEqual(['energy']);
    expect(moveTargets(tree, node('gas')).map((n) => n.id)).toEqual(['holding']);
    // A child company under a company or a child company — not under itself or its own parent.
    expect(moveTargets(tree, node('gas-child')).map((n) => n.id)).toEqual(['metal']);
  });

  it('a location moves to another active company that is not a sector group', () => {
    expect(moveTargets(tree, node('gas-site')).map((n) => n.id)).toEqual(['holding', 'gas-child', 'metal']);
    expect(moveTargets(tree, organisation)).toEqual([]);
  });

  it('names the target and its new parent; the organisation never moves or retires', () => {
    expect(moveRequest(node('gas'), 'holding')).toEqual({ target: { kind: 'company', id: 'gas' }, newParentId: 'holding' });
    expect(moveRequest(node('gas-site'), 'metal')).toEqual({ target: { kind: 'location', id: 'gas-site' }, newParentId: 'metal' });
    expect(retireRequest(node('metal-site'))).toEqual({ target: { kind: 'location', id: 'metal-site' } });
    expect(moveRequest(organisation, 'holding')).toBeNull();
    expect(retireRequest(organisation)).toBeNull();
  });
});

describe('the side panel offers exactly the node\'s actions', () => {
  const masterkey: TreeActor = { role: 'masterkey', companyIds: [] };
  const superAdmin: TreeActor = { role: 'super_admin', companyIds: ['gas'] };
  const auditor: TreeActor = { role: 'auditor', companyIds: [] };
  const withActions = (actor: TreeActor, n: CompanyTreeNodeDTO) => ({ ...n, actions: treeActionsFor(actor, n) });

  it('a masterkey: every action at a company, adding and people at the organisation', () => {
    expect(panelActions(withActions(masterkey, node('gas')))).toEqual(['add_company', 'add_location', 'rename', 'move', 'retire', 'manage_people']);
    expect(panelActions(withActions(masterkey, organisation))).toEqual(['add_company', 'manage_people']);
    expect(panelActions(withActions(masterkey, node('gas-site')))).toEqual(['rename', 'move', 'retire']);
  });

  it('a super_admin: a child company, a location and its standard users in its own company only — no rename, move or retire', () => {
    expect(panelActions(withActions(superAdmin, node('gas')))).toEqual(['add_company', 'add_location', 'manage_people']);
    expect(panelActions(withActions(superAdmin, node('metal')))).toEqual([]);
    expect(panelActions(withActions(superAdmin, node('gas-site')))).toEqual([]);
  });

  it('an auditor reads only', () => {
    const read = { ...tree, nodes: nodes.map((n) => withActions(auditor, n)) };
    expect(read.nodes.every((n) => panelActions(n).length === 0)).toBe(true);
    expect(treeIsReadOnly(read)).toBe(true);
    expect(treeIsReadOnly({ nodes: [withActions(masterkey, node('gas'))] })).toBe(false);
  });

  it('a retired node offers nothing (the API lists none); a host may leave an action out', () => {
    expect(panelActions(node('old'))).toEqual([]);
    expect(isRetired(node('old'))).toBe(true);
    expect(panelActions(withActions(masterkey, node('gas')), ['manage_people', 'rename'])).toEqual(['rename', 'manage_people']);
  });

  it('a company not reporting yet is inactive, not retired: it keeps its actions and may take a company', () => {
    const pending = { ...withActions(masterkey, company('new', 'holding', 'company')), active: false };
    expect(isRetired(pending)).toBe(false);
    expect(nodeStatus(pending)).toBe('inactive');
    expect(nodeStatus(location('gone', 'gas', { active: false }))).toBe('retired');
    expect(nodeStatus(node('gas'))).toBe('active');
    expect(panelActions(pending)).toContain('move');
    const withPending: CompanyTreeDTO = { ...tree, nodes: [...nodes, { ...pending, nodeType: 'sector_group' }] };
    expect(moveTargets(withPending, node('metal')).map((n) => n.id)).toEqual(['energy', 'new']);
  });
});

describe('the people of the Users tree', () => {
  it('organisation-wide roles at the organisation, company people at their company, none at a location', () => {
    expect(peopleAt(tree, organisation).map((p) => p.profileId)).toEqual(['mk', 'aud']);
    expect(peopleAt(tree, node('gas')).map((p) => [p.profileId, p.state])).toEqual([['sa', 'active'], ['su', 'invitation_pending']]);
    expect(peopleAt(tree, node('metal'))).toEqual([]);
    expect(peopleAt(tree, node('gas-site'))).toEqual([]);
  });

  it('"Manage people" leads to Users with the node selected', () => {
    expect(managePeopleHref(organisation)).toBe('/users?view=tree');
    expect(managePeopleHref(node('gas'))).toBe('/users?view=tree&node=gas');
  });

  it('every state and action has its label in both languages', () => {
    for (const locale of ['en', 'tr'] as const) {
      const copy = MESSAGES[locale].subsidiaries.companyTree;
      expect(Object.keys(copy.states).sort()).toEqual(['access_removed', 'active', 'invitation_expired', 'invitation_pending']);
      expect(Object.keys(copy.actions).sort()).toEqual(['add_company', 'add_location', 'manage_people', 'move', 'rename', 'retire']);
    }
    expect(MESSAGES.tr.subsidiaries.companyTree.actions.retire).toBe('Kullanımdan kaldır');
  });
});

describe('who browses the tree', () => {
  const reporter: MembershipDTO = { key: 'central_reporter', kind: 'central_reporter', subsidiaryId: null, shortName: null, hasLogo: false, role: 'standard_user', root: false };
  const gas: MembershipDTO = { key: 'gas', kind: 'company', subsidiaryId: 'gas', shortName: 'Gas', hasLogo: false, role: 'super_admin', root: false };

  it('a masterkey, an auditor and a super_admin; never a standard user or the central reporter', () => {
    expect(mayBrowseTree({ role: 'masterkey' })).toBe(true);
    expect(mayBrowseTree({ role: 'auditor' })).toBe(true);
    expect(mayBrowseTree({ role: 'super_admin', memberships: [gas, reporter], selectedMembership: 'gas' })).toBe(true);
    expect(mayBrowseTree({ role: 'standard_user' })).toBe(false);
    expect(mayBrowseTree({ role: 'standard_user', memberships: [gas, reporter], selectedMembership: 'central_reporter' })).toBe(false);
    expect(mayBrowseTree(null)).toBe(false);
  });
});

describe('the chart projection', () => {
  it('keeps canonical parents while promoting nested groups inside authorised roots', () => {
    const nested = company('nested', 'energy', 'sector_group');
    const gas = { ...node('gas'), parentId: nested.id };
    const chart = companyChart({ ...tree, nodes: [...nodes.filter(n => n.id !== gas.id), nested, gas], chartRootIds: ['energy', 'metal'] });
    expect(chart.roots.map(root => root.node.id)).toEqual(['gas', 'metal']);
    expect(chart.nodes.get('gas')?.parentId).toBe('nested');
    expect(chart.roots[0].ancestors).toEqual(['holding']);
    expect(chart.companies.get('gas-child')?.parent?.node.id).toBe('gas');
    expect(chart.roots[0].locations.map(site => site.id)).toEqual(['gas-site']);
    expect(chart.roots[0].descendants).toBe(1);
    expect(chart.authorised.has('old')).toBe(false);
    expect(companyChart(tree).roots).toEqual([]);
  });

  it('uses supplied sectors, preserving distinct labels after palette reuse and folding', () => {
    const sector = { label: 'IŞIK', paletteSlot: 2 };
    const chart = companyChart({ ...tree, chartRootIds: ['holding'], nodes: nodes.map(n => ({
      ...n, chartSector: n.id === 'gas-child' ? { ...sector, label: 'ışık' } :
        n.id === 'metal' ? { ...sector, label: 'Metal' } : n.id === 'old' ? null : sector,
    })) });
    expect(cardSector(chart.roots[0].node)).toBeNull();
    expect(cardSector(chart.companies.get('old')!.node)).toBeNull();
    expect(new Set(chartPalette).size).toBe(12);
    expect(chartLegend([...chart.companies.values()])).toEqual([sector, { ...sector, label: 'Metal' }]);
    expect(chartLegend(chart.roots)).toEqual([]);
  });
});
