import { describe, expect, it } from 'vitest';
import type { UserRole } from '@tonyai/shared-types';
import type { InventoryBoundary } from '@tonyai/db';
import { ResourceNotFoundError } from '../common/api-error';
import { boundaryGaps } from './boundary-gaps';
import { buildBoundarySnapshot, type BoundaryRows } from './boundary-snapshot';
import { versionDTO, versionSummary } from './boundary-version';
import { complete, policy, source, SUB, SUB_B, without } from '../../test/boundary-fixtures';

/**
 * The routes' view of a version (LP3-04's write path; the contract's `view`):
 * the whole declared inventory for an organisation-wide reader (masterkey,
 * auditor); a granted reader's (standard_user, and the scoped super_admin —
 * `scope.granted`) view is its granted subsidiaries' part — and none at all, answered as a missing
 * version, when it declares none of them (the boundary's RLS, W3).
 */

const HEADER: InventoryBoundary = {
  id: 'b-1', organisationId: 'org-a', reportingYear: 2026, version: 3, decision: 'unconfirmed',
  decidedBy: null, decidedAt: null, frozenAt: null,
  createdBy: 'user-admin', createdAt: new Date('2026-10-15T09:00:00.000Z'),
};

/** Sub B's Fuel policy missing: one gap of each subsidiary's, so a filter shows. */
function rows(): BoundaryRows {
  const base = complete();
  return {
    ...base,
    header: HEADER,
    policies: [...base.policies],
    cells: [...base.cells],
    // One gap in each subsidiary, from a named source still undecided (the
    // gaps that remain since Phase 3, design D10).
    sources: [
      ...base.sources,
      source({ id: 'g-8', applicability: 'undetermined', reason: 'Unclear meter', reportingPeriod: null }),
      source({ id: 'f-8', subsidiaryId: SUB_B, category: 'Fuel', activityType: 'diesel', applicability: 'undetermined', reason: 'Unclear tank', reportingPeriod: null }),
    ],
  };
}

const viewer = (role: UserRole, accessibleSubsidiaryIds: string[] = [SUB, SUB_B]) => ({ role, accessibleSubsidiaryIds });
const loaded = (r: BoundaryRows = rows()) => ({ header: HEADER, rows: r });
/** The roles a boundary is read through a grant by (`scope.granted`). */
const GRANTED = ['standard_user', 'super_admin'] as const;

describe('versionSummary', () => {
  it("names the version as the list does — its bookkeeping, the API's own author, ISO dates", () => {
    const frozen = { ...HEADER, decision: 'confirmed', decidedBy: 'user-admin', decidedAt: new Date('2026-10-16T08:00:00.000Z'), frozenAt: new Date('2026-10-16T08:00:00.000Z') };
    expect(versionSummary(frozen)).toEqual({
      id: 'b-1', reportingYear: 2026, version: 3, decision: 'confirmed',
      decidedBy: 'user-admin', decidedAt: '2026-10-16T08:00:00.000Z', frozenAt: '2026-10-16T08:00:00.000Z',
      createdBy: 'user-admin', createdAt: '2026-10-15T09:00:00.000Z',
    });
    expect(versionSummary(HEADER)).toMatchObject({ decision: 'unconfirmed', decidedBy: null, decidedAt: null, frozenAt: null });
  });
});

describe('versionDTO', () => {
  it.each(['masterkey', 'auditor'] as const)('%s reads the whole declared inventory and every gap', (role) => {
    const dto = versionDTO(loaded(), viewer(role, [SUB]));
    const snapshot = buildBoundarySnapshot(rows());
    expect(dto.view).toBe('organisation');
    expect(dto.boundary).toEqual(snapshot);
    expect(dto.boundaryGaps).toEqual(boundaryGaps(snapshot));
    expect(dto.boundaryGaps.map((g) => g.entity.subsidiaryId)).toEqual([SUB, SUB_B]);
    expect(dto).toMatchObject(versionSummary(HEADER));
  });

  it.each(GRANTED)("%s reads its granted subsidiaries' part only — every collection and gap filtered, nothing of the other named", (role) => {
    const dto = versionDTO(loaded(), viewer(role, [SUB]));
    expect(dto.view).toBe('granted_subsidiaries');
    expect(dto.boundary.subsidiaryIds).toEqual([SUB]);
    expect(dto.boundary.entities.every((e) => e.subsidiaryId === SUB)).toBe(true);
    expect(dto.boundary.entities).toHaveLength(3);
    expect(dto.boundary.applicability.every((c) => c.subsidiaryId === SUB)).toBe(true);
    expect(dto.boundary.attribution.every((p) => p.subsidiaryId === SUB)).toBe(true);
    expect(dto.boundary.sources.every((s) => s.entity.subsidiaryId === SUB)).toBe(true);
    expect(dto.boundaryGaps.map((g) => [g.code, g.entity.subsidiaryId, g.category])).toEqual([
      ['applicability_undetermined', SUB, 'Natural Gas'],
    ]);
    const json = JSON.stringify(dto);
    expect(json).not.toContain(SUB_B);
    expect(json).not.toContain(`Company ${SUB_B}`);
  });

  it.each(GRANTED)('%s: a granted view holds exactly the gaps its subsidiaries would have alone — every rule stays inside one subsidiary', (role) => {
    const all = rows();
    for (const subsidiaryId of [SUB, SUB_B]) {
      const alone: BoundaryRows = {
        ...all,
        subsidiaries: all.subsidiaries.filter((s) => s.subsidiaryId === subsidiaryId),
        sites: all.sites.filter((s) => s.subsidiaryId === subsidiaryId),
        policies: all.policies.filter((p) => p.subsidiaryId === subsidiaryId),
        cells: all.cells.filter((c) => c.subsidiaryId === subsidiaryId),
        sources: all.sources.filter((s) => s.subsidiaryId === subsidiaryId),
      };
      const dto = versionDTO(loaded(all), viewer(role, [subsidiaryId]));
      expect(dto.boundaryGaps).toEqual(boundaryGaps(buildBoundarySnapshot(alone)));
      expect(dto.boundary).toEqual(buildBoundarySnapshot(alone));
    }
  });

  it.each(GRANTED)('%s granted none of the declared subsidiaries reads a FROZEN version as missing — byte for byte', (role) => {
    const missing = new ResourceNotFoundError('boundary_not_found').getResponse();
    const frozen = { header: { ...HEADER, decision: 'confirmed' as const, frozenAt: new Date('2026-10-16T08:00:00.000Z') }, rows: rows() };
    for (const granted of [[], ['sub-elsewhere']]) {
      let thrown: unknown;
      try {
        versionDTO(frozen, viewer(role, granted));
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(ResourceNotFoundError);
      expect(JSON.stringify((thrown as ResourceNotFoundError).getResponse())).toBe(JSON.stringify(missing));
      expect((thrown as ResourceNotFoundError).getStatus()).toBe(404);
    }
  });

  it('a standard user reads an OPEN version declaring none of its companies as missing too', () => {
    expect(() => versionDTO(loaded(), viewer('standard_user', ['sub-elsewhere']))).toThrow(ResourceNotFoundError);
  });

  it('a super_admin reads the open version declaring none of its companies — the granted view, nothing of another company (inc26-group-tree, D7)', () => {
    const dto = versionDTO(loaded(), viewer('super_admin', ['sub-elsewhere']));
    expect(dto.view).toBe('granted_subsidiaries');
    expect(dto.boundary.subsidiaryIds).toEqual([]);
    expect(dto.boundary.entities).toEqual([]);
    expect(dto.boundary.attribution).toEqual([]);
    expect(dto.boundary.applicability).toEqual([]);
    expect(dto.boundary.sources).toEqual([]);
    expect(dto.boundaryGaps).toEqual([]);
    expect(JSON.stringify(dto)).not.toContain(SUB);
  });

  it('a version declaring no subsidiary is no standard user’s; the open one is a super_admin’s, empty — and an organisation-wide reader’s, empty', () => {
    const empty: BoundaryRows = { ...rows(), subsidiaries: [], sites: [], policies: [], cells: [], sources: [] };
    expect(() => versionDTO(loaded(empty), viewer('standard_user', [SUB]))).toThrow(ResourceNotFoundError);
    expect(versionDTO(loaded(empty), viewer('super_admin', [SUB])).boundary.subsidiaryIds).toEqual([]);
    const dto = versionDTO(loaded(empty), viewer('auditor'));
    expect(dto.boundary.subsidiaryIds).toEqual([]);
    expect(dto.boundaryGaps).toEqual([]);
    expect(dto.view).toBe('organisation');
  });

  it.each(GRANTED)('%s: keeps a policy row of a subsidiary out of view along with it', (role) => {
    const r = rows();
    const others = without(r.policies, (p) => p.category === 'Fuel' && p.subsidiaryId === SUB_B);
    const dto = versionDTO(loaded({ ...r, policies: [...others, policy('Fuel', 'company', 'annual', SUB_B)] }), viewer(role, [SUB_B]));
    expect(dto.boundary.attribution.map((p) => p.subsidiaryId)).toEqual(Array(7).fill(SUB_B));
  });
});
