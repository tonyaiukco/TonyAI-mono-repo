import { handoverChanges } from '../activity-records/record-trail';
import {
  displayRole,
  type FuelBatchTrailEventDTO,
  type FuelBatchTrailEventKind,
  type RecordTrailChangeDTO,
  type RecordTrailValue,
} from '@tonyai/shared-types';
import type { TrailAuditRow } from '../activity-records/record-trail';

/**
 * One fuel batch's audit rows as one history (INC-2.6 §1.2: a bulk package
 * follows the record's rules at package level, its trail included). Pure and
 * DB-free: the service reads the rows and the names, this turns them into
 * events.
 *
 * Built from an ALLOW-LIST, as the record's trail is: nothing of a row's
 * stored `diff` reaches the caller but the reasons, the declarations, the
 * counts a step added and a file's name. No import, account or evidence id, no
 * user id, no email.
 *
 * The rows it reads (entity `fuel_batch`, keyed by the batch id):
 * - `create` / `update` with `diff.fuelBatch` — formation, and rows joining an
 *   open batch (`rowsAdded`, `litresAdded`);
 * - `update` with `diff.declarations.{before, after}` — the author's change of
 *   usage (and, on a tanker batch, fuel, year and month);
 * - `submit` (with `submission` and `varianceReason` since 2026-11-28), `recall`, `review`, `reject` (with `reviewNote`), `approve`,
 *   `self_approve` — each with `diff.transition`;
 * - `attach` / `detach` with `diff.evidenceId`;
 * - `retract` with `diff.reason` — the withdrawal.
 */

export interface FuelBatchTrailLookups {
  /** Actor id → full name, confined to the reader's organisation. */
  names: ReadonlyMap<string, string>;
  /** Evidence id → the file's name as its upload recorded it, confined to the reader's organisation. */
  files: ReadonlyMap<string, string>;
  /** The organisation's role-model cut-over (`displayRole`). */
  cutOver: Date | null;
  /**
   * The batch's submits older than the rows passed (a trail cut at the cap):
   * a submit row written before its number was stored is numbered after them.
   */
  priorSubmissions?: number;
}

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

function text(v: unknown): string | null {
  return typeof v === 'string' && v.trim() !== '' ? v : null;
}

/** A table's own entry only: `constructor` or `toString` is never a kind. */
function own<T>(table: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;
}

const KIND_BY_ACTION: Readonly<Record<string, FuelBatchTrailEventKind>> = {
  recall: 'recalled',
  review: 'review_started',
  reject: 'returned',
  approve: 'approved',
  self_approve: 'self_approved',
  attach: 'evidence_attached',
  detach: 'evidence_detached',
  retract: 'withdrawn',
};

/** The declarations an author may change, in the order they are listed. */
const DECLARATIONS = ['usage', 'fuel', 'year', 'month'] as const;

/** A count as stored: a whole number when it reads as one, else null. */
function count(v: unknown): number | null {
  if (typeof v === 'number' && Number.isInteger(v)) return v;
  if (typeof v === 'string' && /^\d+$/.test(v.trim())) return Number(v);
  return null;
}

/**
 * Litres as stored: the decimal's text, never through a float, so the trail
 * reads what the batch's own figures read (50.0000001 L is not 50 L). A number
 * (never written so, read defensively) becomes its text.
 */
function decimalText(v: unknown): string | null {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v.trim())) return v.trim();
  return null;
}

function scalar(v: unknown): RecordTrailValue {
  return typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v)) ? v : null;
}

function addedChanges(step: Json): RecordTrailChangeDTO[] {
  const changes: RecordTrailChangeDTO[] = [];
  const rows = count(step.rowsAdded);
  const litres = decimalText(step.litresAdded);
  if (rows !== null) changes.push({ field: 'rows', before: null, after: rows });
  if (litres !== null) changes.push({ field: 'litres', before: null, after: litres });
  return changes;
}

function packageChanges(step: Json): RecordTrailChangeDTO[] {
  const changes: RecordTrailChangeDTO[] = [];
  const rows = count(step.rows);
  const litres = decimalText(step.quantity);
  if (rows !== null) changes.push({ field: 'rows', before: null, after: rows });
  if (litres !== null) changes.push({ field: 'litres', before: null, after: litres });
  return changes;
}

function declarationChanges(before: Json, after: Json): RecordTrailChangeDTO[] {
  const changes: RecordTrailChangeDTO[] = [];
  for (const key of DECLARATIONS) {
    const was = scalar(before[key]);
    const now = scalar(after[key]);
    if (was !== now) changes.push({ field: key, before: was, after: now });
  }
  return changes;
}

function fileChange(diff: Json, files: ReadonlyMap<string, string>, attached: boolean): RecordTrailChangeDTO[] {
  const id = text(diff.evidenceId);
  // By name only: a file the lookup cannot name is left out, never shown by its id.
  const name = id ? (files.get(id.toLowerCase()) ?? null) : null;
  if (name === null) return [];
  return [{ field: 'file', before: attached ? null : name, after: attached ? name : null }];
}

export function buildFuelBatchTrail(
  rows: readonly TrailAuditRow[],
  lookups: FuelBatchTrailLookups,
): FuelBatchTrailEventDTO[] {
  let submissions = lookups.priorSubmissions ?? 0;
  return rows.map((row) => {
    const diff = isObject(row.diff) ? row.diff : {};
    let kind: FuelBatchTrailEventKind;
    let changes: RecordTrailChangeDTO[] = [];
    let submission: number | null = null;
    let reason: string | null = null;

    if (row.action === 'update' && (diff.operation === 'handover_opened' || diff.operation === 'handover_assignment')) {
      kind = diff.operation;
      changes = handoverChanges(diff, lookups.names);
      reason = text(diff.reason);
    } else if (row.action === 'create' && isObject(diff.fuelBatch)) {
      kind = 'created';
      changes = addedChanges(diff.fuelBatch);
    } else if (row.action === 'create' && isObject(diff.fuelPackage)) {
      // A bulk upload's package (phase3 D9): formed whole, its rows and
      // quantity counted once (`fuelPackage` — never a plate or a cell).
      kind = 'created';
      changes = packageChanges(diff.fuelPackage);
    } else if (row.action === 'update' && isObject(diff.fuelBatch)) {
      kind = 'rows_added';
      changes = addedChanges(diff.fuelBatch);
    } else if (
      row.action === 'update' &&
      isObject(diff.declarations) &&
      isObject(diff.declarations.before) &&
      isObject(diff.declarations.after)
    ) {
      kind = 'edited';
      changes = declarationChanges(diff.declarations.before, diff.declarations.after);
    } else if (row.action === 'submit') {
      // Never lower than the order says, as on a record's trail. The stored
      // number, or the submits counted before a cut trail's window, keeps a
      // trail cut at the cap numbered right.
      submission =
        typeof diff.submission === 'number' && Number.isInteger(diff.submission) && diff.submission > 0
          ? Math.max(diff.submission, submissions + 1)
          : submissions + 1;
      submissions = submission;
      kind = submission > 1 ? 'resubmitted' : 'submitted';
      // Written on submit rows from 2026-11-28; an earlier row names none.
      reason = text(diff.varianceReason);
    } else {
      kind = own(KIND_BY_ACTION, row.action) ?? 'other';
      if (kind === 'returned') reason = text(diff.reviewNote);
      else if (kind === 'withdrawn') reason = text(diff.reason);
      else if (kind === 'evidence_attached' || kind === 'evidence_detached') {
        changes = fileChange(diff, lookups.files, kind === 'evidence_attached');
      }
    }

    return {
      id: row.id,
      at: row.createdAt.toISOString(),
      kind,
      action: row.action,
      actor: row.userId
        ? { name: lookups.names.get(row.userId) ?? null, role: displayRole(row.role, row.createdAt, lookups.cutOver) }
        : null,
      submission,
      reason,
      changes,
    };
  });
}
