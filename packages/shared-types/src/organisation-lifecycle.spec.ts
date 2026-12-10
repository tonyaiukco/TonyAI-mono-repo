import { expect, it } from 'vitest';
import type { DeletionPreviewDTO } from './index';

const company = { kind: 'company', organisationId: 'org', subsidiaryId: 'company' } as const;
const counts = { companies: 0, locations: 2, assignments: 3, invitations: 0, reductionTargets: 2, intensityDenominators: 4, periodLocks: 6, boundaryRows: 0, networkGasCompositions: 0, bulkMappings: 0 };
const previews: DeletionPreviewDTO[] = [
  { target: company, creatorId: null, counts, decision: { allowed: false, reason: 'deletion_has_children' } },
  { target: { kind: 'organisation', organisationId: 'org' }, creatorId: null, counts: { ...counts, companies: 1 }, decision: { allowed: true } },
  { target: { ...company, kind: 'location', locationId: 'location' }, creatorId: 'creator', counts: { ...counts, locations: 0, reductionTargets: 0, intensityDenominators: 0, periodLocks: 0, boundaryRows: 0, networkGasCompositions: 0, bulkMappings: 0 },
    decision: { allowed: false, reason: 'deletion_has_inventory', protected: ['activity', 'bulkPackage', 'evidence', 'approvalDecision', 'calculation', 'publishedReport', 'closedYear'] } },
];

it('carries eligibility separately from creator evidence and confirmation counts', () => {
  const wire = JSON.parse(JSON.stringify(previews)) as DeletionPreviewDTO[];
  expect(wire.map(preview => preview.decision.allowed)).toEqual([false, true, false]);
  expect(wire[0]).toMatchObject({ creatorId: null, counts: { locations: 2 } });
  expect(wire[1]?.counts).toEqual({ companies: 1, locations: 2, assignments: 3, invitations: 0, reductionTargets: 2, intensityDenominators: 4, periodLocks: 6, boundaryRows: 0, networkGasCompositions: 0, bulkMappings: 0 });
  expect(wire[2]?.counts).toMatchObject({ reductionTargets: 0, intensityDenominators: 0, periodLocks: 0, boundaryRows: 0, networkGasCompositions: 0, bulkMappings: 0 });
  expect(wire[2]?.decision).toMatchObject({ reason: 'deletion_has_inventory', protected: expect.arrayContaining(['closedYear', 'calculation']) });
});
