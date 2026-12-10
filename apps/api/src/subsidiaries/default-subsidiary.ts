import { Prisma, SubsidiaryControl, SubsidiaryNodeType, SubsidiaryStatus, TrackingGranularity } from '@tonyai/db';
import type { AuditService } from '../audit/audit.service';

/**
 * What a new organisation's default subsidiary is born with (UAT round 2, K1;
 * Decisions 2026-11-12). Written out rather than left to the column defaults,
 * so a change of default elsewhere cannot silently change what every new
 * customer starts with. Tracking at subsidiary level lets records be entered
 * before any facility exists.
 */
export const DEFAULT_SUBSIDIARY_SETTINGS = Object.freeze({
  // Phase 3 (Bug Report v5 item 08): a new company is active.
  reportingStatus: SubsidiaryStatus.active,
  includedScopes: Object.freeze([1, 2]) as readonly number[],
  trackingGranularity: TrackingGranularity.subsidiary,
  // The root of the organisation's tree (inc26-group-tree): a controlled
  // `holding` with no parent. Stated, not left to the trigger's default
  // placement, which would reach the same answer for a new organisation.
  nodeType: SubsidiaryNodeType.holding,
  control: SubsidiaryControl.controlled,
});

export interface DefaultSubsidiaryInput {
  organisationId: string;
  personnelId?: string;
  /** The organisation's legal name: the subsidiary represents the company itself. */
  legalName: string;
  tradingName?: string | null;
  sector?: string | null;
  /** The organisation's geography — one of `GEOGRAPHY_CODES`; callers check it. */
  geographyCode: string;
  /**
   * The caller's audit origin: registration's `{ source: 'auth:registration' }`
   * or the operator's `{ source: 'onboarding:provision', operator }`. Only these
   * two fields are copied into the row — named one by one, never spread — so
   * nothing else a caller passes can carry a name into the audit log (D20).
   */
  source: { source: string; operator?: string };
}

/**
 * Creates the one subsidiary every new organisation starts with, inside the
 * caller's transaction, and audits it as a system row (no acting user — there
 * is none: the public registration job or the operator CLI). The diff never
 * holds the legal name, trading name or sector: registration's audit rows keep
 * the company name out (D20), and the organisation's own provisioning row
 * omits it too. After this the subsidiary is an ordinary one — renamed,
 * edited, given facilities or deleted through the normal paths.
 */
export async function createDefaultSubsidiary(
  tx: Pick<Prisma.TransactionClient, 'subsidiary' | 'auditLog'>,
  audit: Pick<AuditService, 'recordSystem' | 'recordPersonnel'>,
  input: DefaultSubsidiaryInput,
): Promise<{ id: string }> {
  const created = await tx.subsidiary.create({
    data: {
      organisationId: input.organisationId,
      ...(input.personnelId ? { creatorId: input.personnelId } : {}),
      legalName: input.legalName,
      tradingName: input.tradingName ?? null,
      sector: input.sector ?? null,
      geographyCode: input.geographyCode,
      reportingStatus: DEFAULT_SUBSIDIARY_SETTINGS.reportingStatus,
      includedScopes: [...DEFAULT_SUBSIDIARY_SETTINGS.includedScopes],
      trackingGranularity: DEFAULT_SUBSIDIARY_SETTINGS.trackingGranularity,
      nodeType: DEFAULT_SUBSIDIARY_SETTINGS.nodeType,
      control: DEFAULT_SUBSIDIARY_SETTINGS.control,
      // No creator role: registration and the operator's provisioning create
      // it before any account exists, audited as the system — the tree card
      // says "created by the system, or before the group tree" (owner's
      // second and third reviews of WP7, P3).
      parentId: null,
    },
    select: { id: true },
  });
  const entry = {
      action: 'create' as const,
      entity: 'subsidiary' as const,
      entityId: created.id,
      diff: {
        source: input.source.source,
        ...(input.source.operator !== undefined ? { operator: input.source.operator } : {}),
        default: true,
        geographyCode: input.geographyCode,
        includedScopes: [...DEFAULT_SUBSIDIARY_SETTINGS.includedScopes],
        trackingGranularity: DEFAULT_SUBSIDIARY_SETTINGS.trackingGranularity,
        reportingStatus: DEFAULT_SUBSIDIARY_SETTINGS.reportingStatus,
        nodeType: DEFAULT_SUBSIDIARY_SETTINGS.nodeType,
        control: DEFAULT_SUBSIDIARY_SETTINGS.control,
      },
    };
  if (input.personnelId) await audit.recordPersonnel(input.personnelId, input.organisationId, entry, tx);
  else await audit.recordSystem({ ...entry, organisationId: input.organisationId }, tx);
  return { id: created.id };
}
