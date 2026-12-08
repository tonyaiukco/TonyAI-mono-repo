import { createHash } from 'node:crypto';
import {
  BULK_NOT_FUEL,
  BULK_OUT_OF_SCOPE,
  BULK_SKIP_ANSWER,
  MOBILE_COMBUSTION_BULK_DEFINITION,
  MOBILE_COMBUSTION_BULK_FUELS,
  MOBILE_COMBUSTION_BULK_USAGES,
  bulkField,
  bulkNumberIssue,
  bulkPeriodOfDate,
  bulkProductKey,
  decideBulkNumberFormat,
  findBulkTotalRows,
  foldBulkHeader,
  foldCompanyName,
  isBlankBulkCell,
  isRoadPlate,
  mobileCombustionBulkTarget,
  normaliseBulkPlate,
  readBulkDate,
  readBulkNumber,
  recogniseBulkFuel,
  sumBulkDecimals,
  type BulkCell,
  type BulkHeaderColumn,
  type BulkDateTime,
  type BulkEntityTarget,
  type BulkNumberFormatDecision,
  type BulkPeriod,
  type BulkSkipReason,
  type FuelUsage,
  type ManualFuel,
} from '@tonyai/shared-types';
import type { BulkFileCell, BulkFileRow } from '../bulk-upload/bulk-file-reader';
import {
  decideEntityName,
  targetOf,
  type EntityDecision,
  type EntityRegister,
  type RegisterEntity,
  type SavedEntityAnswer,
} from './entities';

/**
 * A mobile combustion file's rows planned against the uploader's choices
 * (phase3 design D9, D10; bulk-upload and bulk-upload-mobile-combustion
 * specs). Pure: the file read, the register, the authority, the saved and the
 * current answers come in; each row's outcome — to send, skipped with its
 * reason, or waiting for an answer — and the distinct values with their marks
 * come out. The preview and the send run this one function, so what the
 * preview shows is what the send stores (the send re-runs it under the
 * re-read authority).
 */

export const MOBILE_COMBUSTION_COLUMN_FIELDS = ['entity', 'plate', 'fuel', 'quantity', 'period', 'recordNo', 'invoiceNo'] as const;
export type ColumnField = (typeof MOBILE_COMBUSTION_COLUMN_FIELDS)[number];
export type ColumnChoice = Partial<Record<ColumnField, number | null>>;

/** Values for a field the file has no column for, applying to every row. */
export interface FileValues {
  entity?: { entityKey: string };
  plate?: string;
  fuel?: ManualFuel;
  period?: BulkPeriod;
}

export type EntityAnswer = { entityKey: string } | typeof BULK_OUT_OF_SCOPE | typeof BULK_SKIP_ANSWER;
export type FuelAnswer = ManualFuel | typeof BULK_NOT_FUEL | typeof BULK_SKIP_ANSWER;

export interface Answers {
  /** By folded name (`foldCompanyName`). */
  entities: ReadonlyMap<string, EntityAnswer>;
  /** By product key (`bulkProductKey`). */
  fuels: ReadonlyMap<string, FuelAnswer>;
  /** By normalised plate or unit number. */
  usages: ReadonlyMap<string, FuelUsage>;
}

export interface SavedChoices {
  entities: ReadonlyMap<string, SavedEntityAnswer>;
  fuels: ReadonlyMap<string, FuelAnswer>;
  usages: ReadonlyMap<string, FuelUsage>;
}

export const NO_ANSWERS: Answers = { entities: new Map(), fuels: new Map(), usages: new Map() };

export interface PlanInput {
  rows: readonly BulkFileRow[];
  headers: readonly BulkHeaderColumn[];
  date1904: boolean;
  columns: ColumnChoice;
  fileValues: FileValues;
  register: EntityRegister;
  index: ReadonlyMap<string, readonly RegisterEntity[]>;
  /** The companies the uploader may write (`authorisedCompanies`). */
  authorised: ReadonlySet<string>;
  saved: SavedChoices;
  answers: Answers;
}

/** What a row stores in `bulk_rows.fields`: the plate normalised, and only there (D11). */
export interface RowFields {
  /** Expected package calculation for rows accepted by a priced preview. */
  priceHash?: string;
  entityName?: string;
  plate?: string;
  product?: string;
  fuel?: ManualFuel;
  usage?: FuelUsage;
  recordNo?: string;
  invoiceNo?: string;
  /** The date and time as the file writes it, no zone (`YYYY-MM-DDTHH:MM:SS`). */
  at?: string;
}

export interface PlannedRow {
  row: number;
  outcome: 'send' | 'skipped' | 'unanswered';
  reason: BulkSkipReason | null;
  field: string | null;
  subsidiaryId: string | null;
  locationId: string | null;
  period: BulkPeriod | null;
  /** Plain decimal text; null when unreadable or absent. */
  quantity: string | null;
  fields: RowFields;
  /** A row to send's repeat key (unkeyed; the send keys it with the organisation's key). */
  repeatKey: string | null;
  /** Lookup only: live numbered rows written before the header became part of the key. */
  legacyRecordKey?: string;
  /** The keys of the row's asked values (`boundedBulkKey`), as the values step names them; null where none. */
  valueKeys: { entity: string | null; fuel: string | null; usage: string | null };
}

export interface EntityValue {
  name: string;
  rows: number;
  decision: EntityDecision;
}
export interface FuelValue {
  name: string;
  rows: number;
  mark: 'recognised' | 'saved' | 'unknown';
  answer: FuelAnswer | null;
}
export interface UsageValue {
  rows: number;
  roadPlate: boolean;
  mark: 'recognised' | 'saved' | 'unknown';
  usage: FuelUsage | null;
}

export interface Plan {
  rows: PlannedRow[];
  numberFormat: BulkNumberFormatDecision | null;
  entityValues: Map<string, EntityValue>;
  fuelValues: Map<string, FuelValue>;
  usageValues: Map<string, UsageValue>;
  /** The current upload's answers that settled an asked value: what a send saves. */
  applied: {
    entities: Map<string, Exclude<EntityAnswer, typeof BULK_SKIP_ANSWER>>;
    fuels: Map<string, FuelAnswer>;
    usages: Map<string, FuelUsage>;
  };
}

/** The longest text kept from a cell in `fields` (display and storage only; never a key). */
const TEXT_MAX = 256;

/**
 * The longest key a value carries (owner review P2), in code points: what the
 * choices' DTO accepts back (`MaxLength`, which counts code points) and what
 * `bulk_mappings.folded_key` (`varchar(512)`) holds. Every key the values step
 * returns, an answer is read by, a saved choice is stored and looked up under
 * is `boundedBulkKey` of the folded value, so all of them agree.
 */
export const BULK_KEY_MAX = 512;
/** Hex digits of the whole value's sha256 that end a bounded key: 96 bits. */
const KEY_HASH_HEX = 24;

/**
 * A folded value as a key of at most `BULK_KEY_MAX` code points: itself when
 * it fits; else its first code points, `~` and the first `KEY_HASH_HEX` hex
 * digits of the sha256 of the WHOLE value — so two long values that share
 * their first 487 code points are still two keys (never collapsed by the cut).
 */
export function boundedBulkKey(key: string): string {
  const points = [...key];
  if (points.length <= BULK_KEY_MAX) return key;
  const digest = createHash('sha256').update(key, 'utf8').digest('hex').slice(0, KEY_HASH_HEX);
  return `${points.slice(0, BULK_KEY_MAX - 1 - KEY_HASH_HEX).join('')}~${digest}`;
}
const INVOICE_MAX = bulkField(MOBILE_COMBUSTION_BULK_DEFINITION, 'invoiceNo')!.maxLength!;
const QUANTITY_FIELD = bulkField(MOBILE_COMBUSTION_BULK_DEFINITION, 'quantity')!;

const text = (cell: BulkCell | undefined): string => (cell === undefined ? '' : cell.value.trim());
const kept = (value: string): string => [...value].slice(0, TEXT_MAX).join('');

/** `YYYY-MM-DDTHH:MM:SS`, the wall clock as the file writes it. */
export function wallClock(d: BulkDateTime): string {
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${p(d.year, 4)}-${p(d.month)}-${p(d.day)}T${p(d.hour)}:${p(d.minute)}:${p(d.second)}`;
}

/** A plain decimal in one written form: no trailing fraction zeros, no sign on zero. */
export function canonicalDecimal(decimal: string): string {
  let out = decimal.includes('.') ? decimal.replace(/0+$/, '').replace(/\.$/, '') : decimal;
  if (/^-0+$/.test(out)) out = '0';
  return out;
}

function periodKey(p: BulkPeriod): string {
  return p.kind === 'annual' ? `${p.year}` : `${p.year}-${String(p.month).padStart(2, '0')}`;
}

/** The cells of the chosen columns, by field. */
function cellsOf(row: BulkFileRow, columns: ColumnChoice): Partial<Record<ColumnField, BulkFileCell>> {
  const wanted = new Map<number, ColumnField[]>();
  for (const field of MOBILE_COMBUSTION_COLUMN_FIELDS) {
    const column = columns[field];
    if (typeof column === 'number') wanted.set(column, [...(wanted.get(column) ?? []), field]);
  }
  const out: Partial<Record<ColumnField, BulkFileCell>> = {};
  for (const cell of row.cells) {
    for (const field of wanted.get(cell.column) ?? []) out[field] = cell;
  }
  return out;
}

const hasColumn = (columns: ColumnChoice, field: ColumnField) => typeof columns[field] === 'number';

/**
 * The plan. Each row's first applicable reason, in this order: a total row; a
 * missing company or unit; its name out of scope, outside the uploader's
 * access or skipped; a missing plate, fuel or quantity; an invalid number; no
 * date (or no period); a value the category refuses; not fuel or a skipped
 * fuel; a vehicle whose usage is unanswered; a fuel and usage the category
 * does not take; a repeat inside the file (only a row with a record number or
 * a time-bearing date can repeat another row of its file). A
 * value still to be answered
 * leaves the row `unanswered` — neither sent nor skipped. Repeats of stored
 * rows are marked afterwards by `markStoredRepeats`, which needs the
 * organisation's key.
 */
export function planRows(input: PlanInput): Plan {
  const { rows, columns, fileValues, saved, answers } = input;
  // Saved column mappings use foldBulkHeader on the file's actual headers (headerSequenceHash).
  // Hash it once so even a long source header adds a fixed amount of text to each row key.
  const recordHeader = input.headers.find(header => header.index === columns.recordNo);
  const headerDigest = createHash('sha256').update(foldBulkHeader(recordHeader?.header ?? '')).digest('hex');
  const cells = rows.map((r) => cellsOf(r, columns));

  // The quantity column's number format, decided once from its text cells.
  const numberFormat = hasColumn(columns, 'quantity') ? decideBulkNumberFormat(cells.map((c) => c.quantity)) : null;
  const quantities = cells.map((c) => {
    if (!c.quantity) return { ok: false as const, reason: 'empty' as const };
    return readBulkNumber(c.quantity, numberFormat?.format ?? 'tr');
  });
  const totals = new Set(
    findBulkTotalRows(rows.map((r, i) => ({ cells: r.cells, quantity: quantities[i]!.ok ? (quantities[i] as { decimal: string }).decimal : null }))).map(
      (t) => t.index,
    ),
  );

  const plan: Plan = {
    rows: [],
    numberFormat,
    entityValues: new Map(),
    fuelValues: new Map(),
    usageValues: new Map(),
    applied: { entities: new Map(), fuels: new Map(), usages: new Map() },
  };

  // ── The distinct values, on the rows that are not totals ─────────────────
  // Each value is matched by its whole folded text and keyed by its bounded
  // form (`boundedBulkKey`): the key the values step returns, an answer is
  // read by and a saved choice is stored under.
  const entityKeyOf: (string | null)[] = [];
  const productKeyOf: (string | null)[] = [];
  const plateOf: (string | null)[] = [];
  const usageKeyOf: (string | null)[] = [];
  rows.forEach((_, i) => {
    const c = cells[i]!;
    const name = hasColumn(columns, 'entity') ? text(c.entity) : '';
    const folded = name ? foldCompanyName(name) : '';
    const entityKey = folded ? boundedBulkKey(folded) : '';
    entityKeyOf.push(entityKey || null);
    const product = hasColumn(columns, 'fuel') ? text(c.fuel) : '';
    const productFolded = product ? bulkProductKey(product) : '';
    const productKey = productFolded ? boundedBulkKey(productFolded) : '';
    productKeyOf.push(productKey || null);
    const rawPlate = hasColumn(columns, 'plate') ? text(c.plate) : (fileValues.plate ?? '');
    const plate = rawPlate ? normaliseBulkPlate(rawPlate) : '';
    plateOf.push(plate || null);
    const usageKey = plate ? boundedBulkKey(plate) : '';
    usageKeyOf.push(usageKey || null);
    if (totals.has(i)) return;
    if (entityKey) {
      const v = plan.entityValues.get(entityKey);
      if (v) v.rows += 1;
      else
        plan.entityValues.set(entityKey, {
          name: kept(name),
          rows: 1,
          decision: decideEntityName(folded, input.index, input.authorised, saved.entities.get(entityKey), input.register),
        });
    }
    if (productKey) {
      const v = plan.fuelValues.get(productKey);
      if (v) v.rows += 1;
      else plan.fuelValues.set(productKey, { name: kept(product), rows: 1, ...fuelMark(productFolded, saved) });
    }
    if (usageKey) {
      const v = plan.usageValues.get(usageKey);
      if (v) v.rows += 1;
      else plan.usageValues.set(usageKey, { rows: 1, ...usageMark(plate, saved) });
    }
  });

  // ── Each row ──────────────────────────────────────────────────────────────
  const seen = new Set<string>();
  /** How often each base key of a row with no record number and no time has occurred so far. */
  const occurrences = new Map<string, number>();
  rows.forEach((fileRow, i) => {
    const c = cells[i]!;
    const q = quantities[i]!;
    const quantity = q.ok ? q.decimal : null;
    const out: PlannedRow = {
      row: fileRow.row,
      outcome: 'skipped',
      reason: null,
      field: null,
      subsidiaryId: null,
      locationId: null,
      period: null,
      quantity: q.ok && bulkNumberIssue(QUANTITY_FIELD, Number(q.decimal)) === null ? quantity : null,
      fields: {},
      repeatKey: null,
      valueKeys: { entity: entityKeyOf[i] ?? null, fuel: productKeyOf[i] ?? null, usage: usageKeyOf[i] ?? null },
    };
    plan.rows.push(out);
    const skip = (reason: BulkSkipReason, field: string | null = null) => {
      out.outcome = 'skipped';
      out.reason = reason;
      out.field = field;
    };
    const wait = () => {
      out.outcome = 'unanswered';
    };

    if (totals.has(i)) return skip('total_row');

    // The company or unit.
    let target: BulkEntityTarget | null = null;
    if (hasColumn(columns, 'entity')) {
      const folded = entityKeyOf[i];
      if (!folded) return skip('missing_field', 'entity');
      out.fields.entityName = plan.entityValues.get(folded)!.name;
      const decision = plan.entityValues.get(folded)!.decision;
      if (decision.mark === 'outside_access') return skip('outside_access');
      if (decision.mark === 'unknown') {
        const answer = answers.entities.get(folded);
        if (answer === undefined) wait();
        else if (answer === BULK_SKIP_ANSWER) return skip('skipped_by_user', 'entity');
        else if (answer === BULK_OUT_OF_SCOPE) {
          plan.applied.entities.set(folded, answer);
          target = BULK_OUT_OF_SCOPE;
        } else {
          const entity = input.register.byKey.get(answer.entityKey);
          if (!entity || !input.authorised.has(entity.subsidiaryId)) return skip('outside_access');
          plan.applied.entities.set(folded, { entityKey: entity.key });
          target = targetOf(entity);
        }
      } else target = decision.target;
    } else if (fileValues.entity) {
      const entity = input.register.byKey.get(fileValues.entity.entityKey);
      if (!entity || !input.authorised.has(entity.subsidiaryId)) return skip('outside_access');
      target = targetOf(entity);
    } else return skip('missing_field', 'entity');
    if (target === BULK_OUT_OF_SCOPE) return skip('out_of_scope');
    if (target !== null) {
      out.subsidiaryId = target.subsidiaryId;
      out.locationId = target.locationId;
    }

    // The other fields a row needs.
    const plate = plateOf[i];
    if (!plate) return skip('missing_field', 'plate');
    out.fields.plate = plate;
    const productKey = productKeyOf[i];
    if (hasColumn(columns, 'fuel')) {
      if (!productKey) return skip('missing_field', 'fuel');
      out.fields.product = plan.fuelValues.get(productKey)!.name;
    } else if (!fileValues.fuel) return skip('missing_field', 'fuel');
    if (!hasColumn(columns, 'quantity') || (!q.ok && q.reason === 'empty')) return skip('missing_field', 'quantity');
    if (!q.ok || bulkNumberIssue(QUANTITY_FIELD, Number(q.decimal)) !== null) return skip('invalid_number', 'quantity');

    let at: string | null = null;
    let timed = false;
    if (hasColumn(columns, 'period')) {
      const date = isBlankBulkCell(c.period) ? null : readBulkDate(c.period, { date1904: input.date1904 });
      if (date === null) return skip('no_date', 'period');
      out.period = bulkPeriodOfDate(date);
      at = wallClock(date);
      timed = date.hasTime;
      out.fields.at = at;
    } else if (fileValues.period) out.period = fileValues.period;
    else return skip('missing_field', 'period');

    // The record number is stored cut to `TEXT_MAX`, but a row is keyed by
    // its whole text (owner review P2): two record numbers that differ only
    // past the cut are two rows, never one row and a repeat.
    const recordNo = hasColumn(columns, 'recordNo') ? text(c.recordNo) : '';
    if (recordNo) out.fields.recordNo = kept(recordNo);
    if (hasColumn(columns, 'invoiceNo') && text(c.invoiceNo)) {
      const invoice = text(c.invoiceNo);
      if ([...invoice].length > INVOICE_MAX) return skip('not_valid_for_category', 'invoiceNo');
      out.fields.invoiceNo = invoice;
    }

    // The fuel, in the fixed order: a saved answer, the words, the answer given now.
    let fuel: ManualFuel | null = null;
    if (hasColumn(columns, 'fuel')) {
      const value = plan.fuelValues.get(productKey!)!;
      let answer: FuelAnswer | null = value.answer;
      if (value.mark === 'unknown') {
        const given = answers.fuels.get(productKey!);
        if (given !== undefined) {
          plan.applied.fuels.set(productKey!, given);
          answer = given;
        }
      }
      if (answer === null) wait();
      else if (answer === BULK_NOT_FUEL) return skip('not_fuel');
      else if (answer === BULK_SKIP_ANSWER) return skip('skipped_by_user', 'fuel');
      else fuel = answer;
    } else fuel = fileValues.fuel!;
    if (fuel) out.fields.fuel = fuel;

    // The usage: an answer given now (a road plate's is changed in the
    // preview), else the road plate, else the saved answer, else asked.
    const usageKey = usageKeyOf[i]!;
    const usageValue = plan.usageValues.get(usageKey);
    let usage: FuelUsage | null = null;
    const given = answers.usages.get(usageKey);
    if (given !== undefined && usageValue?.mark !== 'saved') {
      usage = given;
      if (usageValue?.mark === 'unknown') plan.applied.usages.set(usageKey, given);
    } else if (usageValue && usageValue.usage !== null) usage = usageValue.usage;
    else if (isRoadPlate(plate)) usage = 'on_road';
    if (usage === null) wait();
    else out.fields.usage = usage;

    if (out.outcome === 'unanswered') return;
    if (mobileCombustionBulkTarget(fuel!, usage!) === null) return skip('not_valid_for_category');

    // A repeat inside the file: the header and record number when its column is mapped
    // and filled, else the entity, the vehicle, the time and the quantity.
    // A row with neither a record number nor a time is never a repeat of
    // another row of its file (owner decision 2026-12-01, option A): two equal
    // deliveries on one day are two deliveries. Its key carries its occurrence
    // in the file instead, so each stays distinct.
    let key: string;
    if (recordNo) {
      // Use the full source number for both digests. The display field can be truncated.
      key = JSON.stringify(['record', headerDigest, recordNo]);
      out.legacyRecordKey = JSON.stringify(['record', recordNo]);
    } else {
      key = fillRepeatKey(out, at);
      if (!timed) {
        const occurrence = (occurrences.get(key) ?? 0) + 1;
        occurrences.set(key, occurrence);
        if (occurrence > 1) key = fillRepeatKey(out, at, occurrence);
      }
    }
    if (seen.has(key)) return skip('repeat');
    seen.add(key);
    out.repeatKey = key;
    out.outcome = 'send';
    out.reason = null;
    out.field = null;
  });
  return plan;
}

/**
 * A fill without a record number is identified by entity, vehicle, time
 * (or the period with no date column) and quantity.
 *
 * `occurrence` (owner decision 2026-12-01, option A) numbers the rows of ONE
 * file that have neither a record number nor a time-bearing date and share
 * that key: the first is #1, the next equal row #2, and so on. Distinct keys
 * keep the live-row unique index from silently dropping the second of two
 * equal deliveries, and give multiset semantics across files: a file sent
 * again finds #1 and #2 stored (repeats); a later file with three equal rows
 * adds only the third.
 *
 * The first occurrence keeps the key's earlier form (no ordinal), so rows
 * stored by uploads sent before this rule — whose keys keep their old form;
 * there is no data migration — still match the first equal row of a new file.
 * A row with a time is always occurrence 1: equal rows of
 * one file share its key and the second is a repeat.
 */
export function fillRepeatKey(
  row: Pick<PlannedRow, 'fields' | 'subsidiaryId' | 'locationId' | 'quantity' | 'period'>,
  at: string | null,
  occurrence = 1,
): string {
  const key: (string | number | null)[] = [
    'row',
    row.subsidiaryId,
    row.locationId,
    row.fields.plate ?? null,
    at ?? (row.period ? periodKey(row.period) : null),
    row.quantity === null ? null : canonicalDecimal(row.quantity),
  ];
  if (occurrence > 1) key.push(occurrence);
  return JSON.stringify(key);
}

/** A product name's mark: recognised from its whole folded text, a saved answer looked up by its bounded key. */
function fuelMark(productKey: string, saved: SavedChoices): Pick<FuelValue, 'mark' | 'answer'> {
  const savedAnswer = saved.fuels.get(boundedBulkKey(productKey));
  if (savedAnswer === BULK_SKIP_ANSWER) return { mark: 'saved', answer: BULK_SKIP_ANSWER };
  const recognition = recogniseBulkFuel(productKey, {
    saved: (key) => {
      const a = saved.fuels.get(boundedBulkKey(key));
      return a === BULK_SKIP_ANSWER ? null : a;
    },
    fuels: MOBILE_COMBUSTION_BULK_FUELS,
  });
  if (recognition.outcome === 'fuel') return { mark: recognition.source === 'saved' ? 'saved' : 'recognised', answer: recognition.fuel };
  if (recognition.outcome === 'not_fuel') return { mark: recognition.source === 'saved' ? 'saved' : 'recognised', answer: BULK_NOT_FUEL };
  return { mark: 'unknown', answer: null };
}

function usageMark(plate: string, saved: SavedChoices): Pick<UsageValue, 'mark' | 'usage' | 'roadPlate'> {
  if (isRoadPlate(plate)) return { mark: 'recognised', usage: 'on_road', roadPlate: true };
  const answer = saved.usages.get(boundedBulkKey(plate));
  if (answer !== undefined && MOBILE_COMBUSTION_BULK_USAGES.includes(answer)) return { mark: 'saved', usage: answer, roadPlate: false };
  return { mark: 'unknown', usage: null, roadPlate: false };
}

/** Marks the rows to send whose keyed repeat is already stored (`stored(row)`), as repeats. */
export function markStoredRepeats(rows: PlannedRow[], stored: (row: PlannedRow) => boolean): void {
  for (const row of rows) {
    if (row.outcome === 'send' && stored(row)) {
      row.outcome = 'skipped';
      row.reason = 'repeat';
      row.field = null;
    }
  }
}

// ── Summaries ───────────────────────────────────────────────────────────────

export interface PlanSummary {
  rowsRead: number;
  rowsToSend: number;
  rowsSkipped: number;
  rowsUnanswered: number;
  fileTotal: string;
  totalToSend: string;
  byReason: Partial<Record<BulkSkipReason, { rows: number; quantity: string }>>;
  unanswered: { entities: number; fuels: number; usages: number };
  /** The rows to send by entity (key: location id, else company id). */
  groups: Map<string, { subsidiaryId: string; locationId: string | null; rows: number; quantity: string }>;
}

export function summarise(plan: Plan, answers: Answers): PlanSummary {
  const nonTotal: string[] = [];
  const toSend: string[] = [];
  const reasonQuantities = new Map<BulkSkipReason, string[]>();
  const groups = new Map<string, { subsidiaryId: string; locationId: string | null; rows: number; quantities: string[] }>();
  let rowsToSend = 0;
  let rowsSkipped = 0;
  let rowsUnanswered = 0;
  for (const row of plan.rows) {
    if (row.reason !== 'total_row' && row.quantity !== null) nonTotal.push(row.quantity);
    if (row.outcome === 'send') {
      rowsToSend += 1;
      toSend.push(row.quantity!);
      const key = row.locationId ?? row.subsidiaryId!;
      const g = groups.get(key) ?? { subsidiaryId: row.subsidiaryId!, locationId: row.locationId, rows: 0, quantities: [] };
      g.rows += 1;
      g.quantities.push(row.quantity!);
      groups.set(key, g);
    } else if (row.outcome === 'skipped') {
      rowsSkipped += 1;
      const list = reasonQuantities.get(row.reason!) ?? [];
      if (row.quantity !== null) list.push(row.quantity);
      else list.push('0');
      reasonQuantities.set(row.reason!, list);
    } else rowsUnanswered += 1;
  }
  const byReason: PlanSummary['byReason'] = {};
  for (const [reason, list] of reasonQuantities) {
    // A skipped row counts once, its quantity (when readable) in the sum.
    byReason[reason] = { rows: list.length, quantity: sumBulkDecimals(list) };
  }
  // Only the rows actually waiting count: a value asked whose rows all skip
  // for another reason is not in the way of a send.
  const waiting = plan.rows.filter((r) => r.outcome === 'unanswered');
  const entityKeys = new Set<string>();
  const fuelKeys = new Set<string>();
  const usageKeys = new Set<string>();
  // By the row's own keys: refolding the stored (cut) name would miss a long one.
  for (const row of waiting) {
    const { entity, fuel, usage } = row.valueKeys;
    if (entity && row.fields.entityName !== undefined && plan.entityValues.get(entity)?.decision.mark === 'unknown' && !answers.entities.has(entity)) {
      entityKeys.add(entity);
    }
    if (fuel && row.fields.product !== undefined && plan.fuelValues.get(fuel)?.mark === 'unknown' && !answers.fuels.has(fuel)) fuelKeys.add(fuel);
    if (usage && row.fields.plate && row.fields.usage === undefined) usageKeys.add(usage);
  }
  return {
    rowsRead: plan.rows.length,
    rowsToSend,
    rowsSkipped,
    rowsUnanswered,
    fileTotal: sumBulkDecimals(nonTotal),
    totalToSend: sumBulkDecimals(toSend),
    byReason,
    unanswered: { entities: entityKeys.size, fuels: fuelKeys.size, usages: usageKeys.size },
    groups: new Map(
      [...groups].map(([key, g]) => [key, { subsidiaryId: g.subsidiaryId, locationId: g.locationId, rows: g.rows, quantity: sumBulkDecimals(g.quantities) }]),
    ),
  };
}
