/**
 * The values step's verdict requests, one upload at a time (review fix 5).
 * Each values request is also a write on the server (it may make, demote or
 * retire the upload's draft), so dropping an older answer on screen is not
 * enough: never more than one request is in flight for an upload; answers
 * changed while one is in flight are sent once more, the latest alone, after
 * it returns; and only the answer of the request sent last is shown. Pure, so
 * the order is tested in `bulk-verdict-queue.spec.ts`; the box keeps the queue
 * in a ref and does what each step answers.
 */

/**
 * One sent request: its sequence number, the upload it was sent for, and its
 * request key (`verdictRequestKey`, which names the upload too). Its answer is
 * applied only while that upload is still the one on screen.
 */
export interface VerdictRequest {
  id: number;
  uploadId: string;
  key: string;
}

export interface VerdictQueue {
  /** The upload the queue serves; a request for another upload starts afresh. */
  uploadId: string | null;
  inFlight: VerdictRequest | null;
  /** The latest answers asked while a request was in flight: sent alone once it returns. */
  trailing: string | null;
  /** False once the in-flight request's answer is no longer wanted on screen (the values were read anew). */
  showInFlight: boolean;
  nextId: number;
}

export const IDLE_VERDICT_QUEUE: VerdictQueue = { uploadId: null, inFlight: null, trailing: null, showInFlight: true, nextId: 1 };

export interface VerdictStep {
  queue: VerdictQueue;
  /** The request to send now; null to send nothing. */
  send: VerdictRequest | null;
}

function start(queue: VerdictQueue, uploadId: string, key: string): VerdictStep {
  const send = { id: queue.nextId, uploadId, key };
  return { queue: { uploadId, inFlight: send, trailing: null, showInFlight: true, nextId: queue.nextId + 1 }, send };
}

/**
 * The answers on screen want a verdict: sent now when nothing is in flight for
 * the upload, else kept as the one trailing request (the latest replaces an
 * earlier one; answers back to what is in flight need none).
 */
export function askVerdict(queue: VerdictQueue, uploadId: string, key: string): VerdictStep {
  if (queue.uploadId !== uploadId || queue.inFlight === null) return start(queue, uploadId, key);
  if (key === queue.inFlight.key) return { queue: { ...queue, trailing: null, showInFlight: true }, send: null };
  return { queue: { ...queue, trailing: key }, send: null };
}

/**
 * A request returned (answered or refused). `show`: its answer (or refusal)
 * is the one to show — it was sent last and nothing trails it. A trailing
 * request is sent now instead. A request the queue no longer holds (another
 * upload's) shows nothing and sends nothing.
 */
export function verdictReturned(queue: VerdictQueue, id: number): VerdictStep & { show: boolean; idle: boolean } {
  if (queue.inFlight === null || queue.inFlight.id !== id || queue.uploadId === null || queue.inFlight.uploadId !== queue.uploadId) {
    return { queue, send: null, show: false, idle: queue.inFlight === null };
  }
  if (queue.trailing !== null) return { ...start(queue, queue.uploadId, queue.trailing), show: false, idle: false };
  return { queue: { ...queue, inFlight: null, showInFlight: true }, send: null, show: queue.showInFlight, idle: true };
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
 * Another upload is on screen (a draft opened from "Recent uploads", a new
 * file, a reset): the earlier upload's queue is dropped — its trailing
 * answers are not sent and its request in flight is not shown. The queue
 * keeps the earlier upload until the new one asks, so its late return still
 * settles here (as not shown).
 */
export function switchUpload(queue: VerdictQueue, uploadId: string | null): VerdictQueue {
  return queue.uploadId !== null && queue.uploadId !== uploadId ? dropVerdicts(queue) : queue;
}

/** Whether a request in flight belongs to this upload (the next request for it must wait for that one). */
export function inFlightFor(queue: VerdictQueue, uploadId: string): boolean {
  return queue.inFlight !== null && queue.inFlight.uploadId === uploadId;
}
