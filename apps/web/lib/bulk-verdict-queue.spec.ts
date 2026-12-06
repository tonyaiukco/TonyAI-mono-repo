import { describe, expect, it } from 'vitest';
import { IDLE_VERDICT_QUEUE, askVerdict, dropVerdicts, inFlightFor, switchSelection, verdictReturned, type VerdictQueue, type VerdictRequest } from './bulk-verdict-queue';

/**
 * The values step's verdict requests (review fix 5): each is a write on the
 * server, so one is in flight per upload, the latest answers trail it alone,
 * and only the answer of the request sent last is shown.
 */

/** Drives the queue as the box does, recording what is sent and what is shown. */
function harness() {
  let queue: VerdictQueue = IDLE_VERDICT_QUEUE;
  const sent: VerdictRequest[] = [];
  const shown: string[] = [];
  return {
    /** Asks for a verdict; the selection defaults to the upload itself (one sheet, one header row). */
    ask(uploadId: string, key: string, selection: string = uploadId) {
      const step = askVerdict(queue, { uploadId, selection, key });
      queue = step.queue;
      if (step.send) sent.push(step.send);
    },
    /** The request with this id returns. */
    returns(id: number) {
      const request = sent.find((r) => r.id === id)!;
      const step = verdictReturned(queue, id);
      queue = step.queue;
      if (step.show) shown.push(request.key);
      if (step.send) sent.push(step.send);
      return step;
    },
    drop() {
      queue = dropVerdicts(queue);
    },
    /** Another selection (upload, sheet or header row) comes on screen. */
    switchTo(selection: string | null) {
      queue = switchSelection(queue, selection);
    },
    get queue() {
      return queue;
    },
    sent,
    shown,
  };
}

describe('one values request in flight per upload', () => {
  it('rapid changes: the first is sent, the rest wait, and exactly one more goes with the latest answers', () => {
    const h = harness();
    h.ask('u1', 'a');
    h.ask('u1', 'b');
    h.ask('u1', 'c');
    h.ask('u1', 'd');
    expect(h.sent.map((r) => r.key)).toEqual(['a']);
    expect(h.queue.trailing?.key).toBe('d');
    const first = h.returns(h.sent[0].id);
    expect(first).toMatchObject({ show: false, idle: false });
    expect(h.sent.map((r) => r.key)).toEqual(['a', 'd']);
    const last = h.returns(h.sent[1].id);
    expect(last).toMatchObject({ show: true, idle: true, send: null });
    // Only the answer of the request sent last reaches the screen.
    expect(h.shown).toEqual(['d']);
    expect(h.queue.inFlight).toBeNull();
  });

  it('a lone request is shown when it returns', () => {
    const h = harness();
    h.ask('u1', 'a');
    expect(h.returns(h.sent[0].id)).toMatchObject({ show: true, idle: true });
    expect(h.shown).toEqual(['a']);
  });

  it('answers changed back to the request in flight need no trailing one', () => {
    const h = harness();
    h.ask('u1', 'a');
    h.ask('u1', 'b');
    h.ask('u1', 'a');
    expect(h.queue.trailing).toBeNull();
    h.returns(h.sent[0].id);
    expect(h.sent.map((r) => r.key)).toEqual(['a']);
    expect(h.shown).toEqual(['a']);
  });

  it('answers changed again while the trailing request is in flight trail it in turn', () => {
    const h = harness();
    h.ask('u1', 'a');
    h.ask('u1', 'b');
    h.returns(h.sent[0].id);
    h.ask('u1', 'c');
    expect(h.sent.map((r) => r.key)).toEqual(['a', 'b']);
    h.returns(h.sent[1].id);
    h.returns(h.sent[2].id);
    expect(h.sent.map((r) => r.key)).toEqual(['a', 'b', 'c']);
    expect(h.shown).toEqual(['c']);
  });

  it('a refused request with answers trailing sends them, and only the last one decides what is shown', () => {
    const h = harness();
    h.ask('u1', 'a');
    h.ask('u1', 'b');
    // The first is refused: the box shows no error for it, the trailing one goes.
    expect(h.returns(h.sent[0].id)).toMatchObject({ show: false, send: { key: 'b' } });
  });

  it('request ids are unique, so the same answers sent twice are told apart', () => {
    const h = harness();
    h.ask('u1', 'a');
    h.ask('u1', 'b');
    h.returns(h.sent[0].id);
    h.ask('u1', 'a');
    h.returns(h.sent[1].id);
    expect(h.sent.map((r) => r.key)).toEqual(['a', 'b', 'a']);
    expect(new Set(h.sent.map((r) => r.id)).size).toBe(3);
    // A late return of the first, already settled, changes nothing.
    expect(h.returns(h.sent[0].id)).toMatchObject({ show: false, send: null, idle: false });
    h.returns(h.sent[2].id);
    expect(h.shown).toEqual(['a']);
  });

  it('values read anew: nothing trailing is sent and the request in flight is not shown', () => {
    const h = harness();
    h.ask('u1', 'a');
    h.ask('u1', 'b');
    h.drop();
    expect(h.returns(h.sent[0].id)).toMatchObject({ show: false, send: null, idle: true });
    expect(h.sent.map((r) => r.key)).toEqual(['a']);
    expect(h.shown).toEqual([]);
    // The next answers are shown again.
    h.ask('u1', 'c');
    h.returns(h.sent[1].id);
    expect(h.shown).toEqual(['c']);
  });

  it('another upload starts afresh; the earlier upload’s late answer is not shown', () => {
    const h = harness();
    h.ask('u1', 'a');
    h.ask('u2', 'x');
    expect(h.sent.map((r) => r.key)).toEqual(['a', 'x']);
    expect(h.returns(h.sent[0].id)).toMatchObject({ show: false, send: null });
    h.returns(h.sent[1].id);
    expect(h.shown).toEqual(['x']);
  });

  it('each request carries its upload', () => {
    const h = harness();
    h.ask('u1', 'a');
    h.ask('u2', 'x');
    expect(h.sent.map((r) => [r.uploadId, r.key])).toEqual([['u1', 'a'], ['u2', 'x']]);
    expect(inFlightFor(h.queue, 'u2')).toBe(true);
    expect(inFlightFor(h.queue, 'u1')).toBe(false);
  });
});

describe('the queue is kept per upload (review: a response applied to another upload)', () => {
  it('A in flight, B opened: A’s answer is not shown, its trailing answers are not sent, and B is asked even with the same key', () => {
    const h = harness();
    h.ask('A', 'same');
    h.ask('A', 'later');
    h.switchTo('B');
    expect(h.queue.trailing).toBeNull();
    expect(inFlightFor(h.queue, 'B')).toBe(false);
    // A returns before B asks: nothing shown, nothing sent for A.
    expect(h.returns(h.sent[0].id)).toMatchObject({ show: false, send: null, idle: true });
    // B asks with the very same key: it is sent, and its answer is shown.
    h.ask('B', 'same');
    expect(h.sent.map((r) => [r.uploadId, r.key])).toEqual([['A', 'same'], ['B', 'same']]);
    h.returns(h.sent[1].id);
    expect(h.shown).toEqual(['same']);
  });

  it('A returning after B asked settles nothing for B', () => {
    const h = harness();
    h.ask('A', 'k');
    h.switchTo('B');
    h.ask('B', 'k');
    expect(h.returns(h.sent[0].id)).toMatchObject({ show: false, send: null, idle: false });
    expect(h.queue.inFlight).toMatchObject({ uploadId: 'B', key: 'k' });
    h.returns(h.sent[1].id);
    expect(h.shown).toEqual(['k']);
  });

  it('a reset (no upload on screen) drops the queue as well; the same upload keeps it', () => {
    const h = harness();
    h.ask('A', 'a');
    h.ask('A', 'b');
    h.switchTo('A');
    expect(h.queue.trailing?.key).toBe('b');
    h.switchTo(null);
    expect(h.queue.trailing).toBeNull();
    expect(h.returns(h.sent[0].id)).toMatchObject({ show: false, send: null });
    expect(h.shown).toEqual([]);
  });
});

describe('the queue is kept per selection: the same draft’s sheet or header row (review of PR #412)', () => {
  it('sheet 1’s delayed verdict is not shown after sheet 2 is chosen, and sheet 2 is asked with the very same column positions', () => {
    const h = harness();
    // Sheet 1's request is in flight; the user picks sheet 2 of the same draft.
    h.ask('A', '{"sheet":1,"columns":"same"}', 'A/sheet1');
    h.ask('A', '{"sheet":1,"columns":"later"}', 'A/sheet1');
    h.switchTo('A/sheet2');
    expect(h.queue.trailing).toBeNull();
    // Still the same draft: its next request waits for the write in flight.
    expect(inFlightFor(h.queue, 'A')).toBe(true);
    // Sheet 2 asks while sheet 1 is in flight: queued behind it, not sent alongside.
    h.ask('A', '{"sheet":2,"columns":"same"}', 'A/sheet2');
    expect(h.sent).toHaveLength(1);
    expect(h.queue.trailing).toMatchObject({ selection: 'A/sheet2' });
    // Sheet 1's (11-row) answer returns late: not shown; sheet 2's request goes now.
    expect(h.returns(h.sent[0].id)).toMatchObject({ show: false, idle: false });
    expect(h.sent.map((r) => [r.selection, r.key])).toEqual([
      ['A/sheet1', '{"sheet":1,"columns":"same"}'],
      ['A/sheet2', '{"sheet":2,"columns":"same"}'],
    ]);
    expect(h.returns(h.sent[1].id)).toMatchObject({ show: true, idle: true });
    expect(h.shown).toEqual(['{"sheet":2,"columns":"same"}']);
  });

  it('sheet 1 returning before sheet 2 asks shows nothing; sheet 2 is then sent on its own', () => {
    const h = harness();
    h.ask('A', 'k1', 'A/sheet1');
    h.switchTo('A/sheet2');
    expect(h.returns(h.sent[0].id)).toMatchObject({ show: false, send: null, idle: true });
    h.ask('A', 'k2', 'A/sheet2');
    expect(h.sent.map((r) => r.selection)).toEqual(['A/sheet1', 'A/sheet2']);
    h.returns(h.sent[1].id);
    expect(h.shown).toEqual(['k2']);
  });

  it('a request in flight for a selection no longer on screen is never shown, even if asked again with its own key', () => {
    const h = harness();
    h.ask('A', 'k', 'A/sheet1');
    h.switchTo('A/sheet2');
    h.switchTo('A/sheet1-again');
    h.ask('A', 'k', 'A/sheet1-again');
    expect(h.returns(h.sent[0].id)).toMatchObject({ show: false, idle: false });
    expect(h.sent.map((r) => r.selection)).toEqual(['A/sheet1', 'A/sheet1-again']);
    h.returns(h.sent[1].id);
    expect(h.shown).toEqual(['k']);
  });
});
