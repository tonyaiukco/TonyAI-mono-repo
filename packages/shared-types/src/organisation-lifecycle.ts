import type { InvitationStateDTO } from './index';

export type SelectorTarget =
  | { kind: 'organisation'; organisationId: string }
  | { kind: 'company'; organisationId: string; subsidiaryId: string };

export interface SelectorPreferencesDTO {
  hidden: SelectorTarget[];
}

export interface StaffOrganisationDTO {
  id: string;
  legalName: string;
  archivedAt: string | null;
  /** Null for an organisation created without a linked first-customer invitation. */
  firstCustomerInvitation: InvitationStateDTO | null;
}

export type DeletionTarget = SelectorTarget |
  { kind: 'location'; organisationId: string; subsidiaryId: string; locationId: string };

export type ProtectedInventoryKind = 'activity' | 'bulkPackage' | 'evidence' | 'approvalDecision'
  | 'calculation' | 'publishedReport' | 'closedYear';

export interface DeletionCountsDTO {
  companies: number;
  locations: number;
  assignments: number;
  invitations: number;
  /** Setup rows removed with the target, counted independently of eligibility. */
  reductionTargets: number;
  intensityDenominators: number;
  /** Period locks are distinct from protected reporting-year closures. */
  periodLocks: number;
  boundaryRows: number;
  networkGasCompositions: number;
  bulkMappings: number;
}

export type DeletionDecision =
  | { allowed: true }
  | { allowed: false; reason: 'deletion_forbidden' | 'deletion_has_children' }
  | { allowed: false; reason: 'deletion_has_inventory'; protected: ProtectedInventoryKind[] };

export interface DeletionPreviewDTO {
  target: DeletionTarget;
  creatorId: string | null;
  counts: DeletionCountsDTO;
  decision: DeletionDecision;
}

export interface DeletedOrganisationDTO {
  id: string;
  deleted: true;
}
