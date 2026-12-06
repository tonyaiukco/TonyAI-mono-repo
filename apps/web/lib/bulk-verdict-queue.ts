/**
 * The values step's verdict requests, one upload at a time (review fix 5).
 * Each values request is also a write on the server (it may make, demote or
 * retire the upload's draft), so dropping an older answer on screen is not
 * enough: never more than one request is in flight for an upload; answers
 * changed while one is in flight are sent once more, the latest alone, after
 * it returns; and only the answer of the request sent last is shown. A
 * request is asked for a selection (`bulkSelection`: the upload, its sheet and
 * header row): another selection drops what was pending for the earlier one,
 * and an answer is shown only while its own selection is on screen (review of
 * PR #412). Pure, so the order is tested in `bulk-verdict-queue.spec.ts`; the
 * box keeps the queue in a ref and does what each step answers.
 */

/** What the screen asks for: the upload written to, the selection it is asked for, and its request key (`verdictRequestKey`, which names the selection too). */
export interface VerdictAsk {
  uploadId: string;
  selection: string;
  key: string;
}

/** One sent request, with its sequence number. Its answer is applied only while its selection is still the one on screen. */
export interface VerdictRequest extends VerdictAsk {
  id: number;
}

export interface VerdictQueue {
  /** The selection on screen; a request for another one is never shown. */
  selection: string | null;
  inFlight: VerdictRequest | null;
  /** The latest answers asked while a request was in flight for the same upload: sent alone once it returns. */
  trailing: VerdictAsk | null;
  /** False once the in-flight request's answer is no longer wanted on screen (the values were read anew, or another selection came). */
  showInFlight: boolean;
  nextId: number;
}

export const IDLE_VERDICT_QUEUE: VerdictQueue = { selection: null, inFlight: null, trailing: null, showInFlight: true, nextId: 1 };

export interface VerdictStep {
  queue: VerdictQueue;
  /** The request to send now; null to send nothing. */
  send: VerdictRequest | null;
}

function start(queue: VerdictQueue, ask: VerdictAsk): VerdictStep {
  const send = { ...ask, id: queue.nextId };
  return { queue: { selection: ask.selection, inFlight: send, trailing: null, showInFlight: true, nextId: queue.nextId + 1 }, send };
}

/**
 * The answers on screen want a verdict: sent now when nothing is in flight for
 * the upload, else kept as the one trailing request (the latest replaces an
 * earlier one; answers back to what is in flight need none). A request in
 * flight for the same upload's other sheet or header row is still waited for
 * (it is a write on the same draft), but its answer is not shown.
 */
export function askVerdict(queue: VerdictQueue, ask: VerdictAsk): VerdictStep {
  const inFlight = queue.inFlight;
  if (inFlight === null || inFlight.uploadId !== ask.uploadId) return start(queue, ask);
  if (inFlight.selection !== ask.selection) return { queue: { ...queue, selection: ask.selection, trailing: ask, showInFlight: false }, send: null };
  if (ask.key === inFlight.key) return { queue: { ...queue, selection: ask.selection, trailing: null, showInFlight: true }, send: null };
  return { queue: { ...queue, selection: ask.selection, trailing: ask }, send: null };
}

/**
 * A request returned (answered or refused). `show`: its answer (or refusal)
 * is the one to show — it was sent last, nothing trails it, and its selection
 * is still on screen. A trailing request is sent now instead. A request the
 * queue no longer holds (another upload's) shows nothing and sends nothing.
 */
export function verdictReturned(queue: VerdictQueue, id: number): VerdictStep & { show: boolean; idle: boolean } {
  const inFlight = queue.inFlight;
  if (inFlight === null || inFlight.id !== id) return { queue, send: null, show: false, idle: inFlight === null };
  if (queue.trailing !== null) return { ...start(queue, queue.trailing), show: false, idle: false };
  const show = queue.showInFlight && inFlight.selection === queue.selection;
  return { queue: { ...queue, inFlight: null, showInFlight: true }, send: null, show, idle: true };
}

/**
 * The values are read anew (entering the step again): nothing trailing is
 * sent and the in-flight answer is not shown. The caller waits for the
 * in-flight request before sending its own, so the upload still has one.
 */
export function dropVerdicts(queue: VerdictQueue): VerdictQueue {
  return queue.inFlight === null ? { ...queue, trailing: null } : { ...queue, trailing: null, showInFlight: false };
}

/**
 * Another selection is on screen (a draft opened from "Recent uploads", a new
 * file, another sheet or header row, a reset): what was pending for the
 * earlier one is dropped — its trailing answers are not sent and its request
 * in flight is not shown. The request in flight stays held, so its late
 * return still settles here (as not shown) and the upload's next request
 * waits for it.
 */
export function switchSelection(queue: VerdictQueue, selection: string | null): VerdictQueue {
  return queue.selection === selection ? queue : { ...dropVerdicts(queue), selection };
}

/** Whether a request in flight writes to this upload (the next request for it must wait for that one). */
export function inFlightFor(queue: VerdictQueue, uploadId: string): boolean {
  return queue.inFlight !== null && queue.inFlight.uploadId === uploadId;
}
