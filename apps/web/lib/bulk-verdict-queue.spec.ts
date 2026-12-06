import { describe, expect, it } from 'vitest';
import { IDLE_VERDICT_QUEUE, askVerdict, dropVerdicts, inFlightFor, switchUpload, verdictReturned, type VerdictQueue, type VerdictRequest } from './bulk-verdict-queue';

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
    ask(uploadId: string, key: string) {
      const step = askVerdict(queue, uploadId, key);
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
    /** Another upload comes on screen. */
    switchTo(uploadId: string | null) {
      queue = switchUpload(queue, uploadId);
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
    expect(h.queue.trailing).toBe('d');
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
    expect(h.queue.trailing).toBe('b');
    h.switchTo(null);
    expect(h.queue.trailing).toBeNull();
    expect(h.returns(h.sent[0].id)).toMatchObject({ show: false, send: null });
    expect(h.shown).toEqual([]);
  });
});
