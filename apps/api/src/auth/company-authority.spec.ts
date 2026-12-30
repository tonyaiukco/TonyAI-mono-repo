import { describe, expect, it } from 'vitest';
import { companyAuthorities, offeredCompanies, type AccessRole, type AuthorityNode } from './company-authority';

const node = (id: string, parentId: string | null, over: Partial<AuthorityNode> = {}): AuthorityNode => ({
  id, parentId, nodeType: 'company', control: 'controlled', retiredAt: null, ...over,
});
const row = (subsidiaryId: string, role = 'super_admin', kind = 'assigned'): AccessRole => ({ subsidiaryId, role, kind });
const RETIRED = { retiredAt: new Date('2026-12-01T00:00:00Z') };

// root ── A ─┬─ B ── D
//            └─ C
//      └─ S (A's sibling)
const tree = [node('root', null, { nodeType: 'holding' }), node('A', 'root'), node('B', 'A'), node('C', 'A'), node('D', 'B'), node('S', 'root')];
const resolved = (nodes: AuthorityNode[], access: AccessRole[]) =>
  Object.fromEntries([...companyAuthorities(nodes, access)].map(([id, a]) => [id, `${a.role}@${a.rootId}${a.inherited ? ' inherited' : ''}`]));
const offered = (nodes: AuthorityNode[], access: AccessRole[]) =>
  offeredCompanies(nodes, 'standard_user', access).map((o) => [o.node.id, o.role, o.authorityRootId]);

describe('companyAuthorities', () => {
  it('a super-admin assignment reaches every company below it, at any depth, and nothing beside or above it', () => {
    expect(resolved(tree, [row('A')])).toEqual({
      A: 'super_admin@A', B: 'super_admin@A inherited', C: 'super_admin@A inherited', D: 'super_admin@A inherited',
    });
  });

  it("an explicit role wins at its own company and passes nothing down; the companies below keep the assignment above", () => {
    expect(resolved(tree, [row('A'), row('B', 'standard_user')])).toEqual({
      A: 'super_admin@A', B: 'standard_user@B', C: 'super_admin@A inherited', D: 'super_admin@A inherited',
    });
  });

  it('overlapping assignments: the nearest one above is the root', () => {
    expect(resolved(tree, [row('A'), row('B')])).toMatchObject({ B: 'super_admin@B', C: 'super_admin@A inherited', D: 'super_admin@B inherited' });
  });

  it('a standard role and a central reporter grant — even one naming super_admin — are never inherited', () => {
    expect(resolved(tree, [row('A', 'standard_user')])).toEqual({ A: 'standard_user@A' });
    expect(resolved(tree, [row('A', 'super_admin', 'central_reporter')])).toEqual({});
  });

  it('a central reporter grant at a company hides no authority from above', () => {
    expect(resolved(tree, [row('A'), row('B', 'standard_user', 'central_reporter')])).toMatchObject({ B: 'super_admin@A inherited' });
  });

  it('a row with a role this build does not know gives nothing there, and is not replaced by the role above', () => {
    expect(resolved(tree, [row('A'), row('B', 'owner')])).not.toHaveProperty('B');
  });

  it('never resolves a sector group or an associate below the assignment, but reaches the companies under them', () => {
    const nodes = [node('A', null), node('G', 'A', { nodeType: 'sector_group' }), node('X', 'A', { control: 'associate' }), node('E', 'G'), node('F', 'X')];
    expect(Object.keys(resolved(nodes, [row('A')]))).toEqual(['A', 'E', 'F']);
  });

  it('resolves a retired company (its history stays readable), which is no longer offered', () => {
    const nodes = [node('A', null), node('R', 'A', RETIRED), node('E', 'R')];
    expect(resolved(nodes, [row('A')])).toHaveProperty('R');
    expect(offered(nodes, [row('A')]).map(([id]) => id)).toEqual(['A', 'E']);
  });

  it('a parent cycle ends the walk, inside or outside an assignment', () => {
    const cycle = [node('P', 'Q'), node('Q', 'P'), node('L', 'P')];
    expect(resolved(cycle, [])).toEqual({});
    expect(resolved(cycle, [row('Q')])).toEqual({ Q: 'super_admin@Q', P: 'super_admin@Q inherited', L: 'super_admin@Q inherited' });
    expect(resolved([node('Z', 'Z')], [row('A')])).toEqual({});
  });

  it("ignores another organisation's rows and parents: only the nodes given resolve", () => {
    expect(resolved([node('B', 'foreign-parent')], [row('foreign-parent')])).toEqual({});
  });
});

describe('offeredCompanies', () => {
  it('offers each company once, with its role and authority root, in the order given', () => {
    expect(offered(tree, [row('A'), row('B', 'standard_user')])).toEqual([
      ['A', 'super_admin', 'A'], ['B', 'standard_user', 'B'], ['C', 'super_admin', 'A'], ['D', 'super_admin', 'A'],
    ]);
  });

  it('an organisation-wide role is offered the root and every active company that holds records, with no authority root', () => {
    const nodes = [...tree, node('G', 'root', { nodeType: 'sector_group' }), node('X', 'root', { control: 'associate' }), node('R', 'root', RETIRED)];
    for (const role of ['masterkey', 'auditor'] as const) {
      expect(offeredCompanies(nodes, role, []).map((o) => [o.node.id, o.role, o.authorityRootId])).toEqual(
        ['root', 'A', 'B', 'C', 'D', 'S'].map((id) => [id, role, null]),
      );
    }
  });

  it('never offers a sector group or an associate, not even one a stored role names', () => {
    const nodes = [node('A', null), node('G', 'A', { nodeType: 'sector_group' }), node('X', 'A', { control: 'associate' })];
    expect(offered(nodes, [row('A'), row('G'), row('X', 'standard_user')]).map(([id]) => id)).toEqual(['A']);
  });
});
