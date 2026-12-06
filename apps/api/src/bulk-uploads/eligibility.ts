import {
  BULK_OUT_OF_SCOPE,
  can,
  type BulkEligibilityDTO,
  type BulkEligibilityMark,
  type BulkEligibilityValueDTO,
  type BulkSkipReason,
} from '@tonyai/shared-types';
import type { RequestUser } from '../auth/auth.types';
import type { EntityRegister, RegisterEntity, SavedEntityAnswer } from './entities';
import { summarise, type Answers, type Plan } from './plan';

/** How long an upload may stay an intake before it is discarded (PR2, item 29). */
export const BULK_INTAKE_TTL_MS = 24 * 60 * 60 * 1000;

export interface EligibilityContext {
  register: EntityRegister;
  index: ReadonlyMap<string, readonly RegisterEntity[]>;
  saved: { entities: ReadonlyMap<string, SavedEntityAnswer> };
}

/**
 * phase3-round2-access-tree-and-upload (item 29, task 5.1): the values step's
 * verdict on a file for the selected organisation, membership and upload.
 *
 *  - `unresolved` while any row still waits for an answer: no count is final;
 *  - otherwise `eligible`, with the rows this uploader may send (`rows`) and
 *    the rows not taken by reason. `rows === 0` is a FINAL zero: the file
 *    holds nothing this uploader may enter, and no draft is made.
 *
 * Per value, a mark (item 29.1): only this organisation's register is read,
 * so a name that exists only in another organisation is `unknown` here,
 * asked like any unknown name, with nothing about the other tenant. An
 * entity the uploader may not write is `outside_access` and its identity is
 * withheld — no target, no saved target; a canonical label is shown only for
 * a unique exact match (never a saved answer) of a company whose name the
 * reader can already read (its own companies; the whole organisation for an
 * organisation-wide role).
 */
export function eligibilityOf(
  plan: Plan,
  answers: Answers,
  context: EligibilityContext,
  user: Pick<RequestUser, 'role' | 'accessibleSubsidiaryIds'>,
  sourceRows: number,
): BulkEligibilityDTO {
  const summary = summarise(plan, answers);
  const readable = (subsidiaryId: string) =>
    can(user.role, 'scope.organisation') || user.accessibleSubsidiaryIds.includes(subsidiaryId);
  const values: BulkEligibilityValueDTO[] = [...plan.entityValues].map(([key, v]) => {
    const d = v.decision;
    const mark: BulkEligibilityMark = d.mark === 'unknown' ? (d.reason === 'ambiguous' ? 'ambiguous' : 'unknown') : d.mark;
    let target: BulkEligibilityValueDTO['target'] = null;
    let label: string | null = null;
    if ((d.mark === 'recognised' || d.mark === 'saved') && d.target !== BULK_OUT_OF_SCOPE) {
      target = { subsidiaryId: d.target.subsidiaryId, locationId: d.target.locationId };
      label = context.register.byKey.get(d.target.locationId ?? d.target.subsidiaryId)?.label ?? null;
    } else if (d.mark === 'outside_access' && !context.saved.entities.has(key)) {
      const matches = context.index.get(key) ?? [];
      if (matches.length === 1 && readable(matches[0]!.subsidiaryId)) label = matches[0]!.label;
    }
    return { key, name: v.name, rows: v.rows, mark, target, label };
  });
  if (summary.rowsUnanswered > 0) {
    const pendingValues = summary.unanswered.entities + summary.unanswered.fuels + summary.unanswered.usages;
    return { state: 'unresolved', sourceRows, pendingValues, values };
  }
  const notTaken = (Object.entries(summary.byReason) as [BulkSkipReason, { rows: number }][])
    .map(([reason, { rows }]) => ({ reason, rows }))
    .sort((x, y) => x.reason.localeCompare(y.reason));
  return { state: 'eligible', sourceRows, rows: summary.rowsToSend, notTaken, values };
}
