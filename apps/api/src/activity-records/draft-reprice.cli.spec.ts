import { describe, expect, it, vi } from 'vitest';
import { main, parseArgs, requireDatabase } from './draft-reprice.cli';
import { DraftRepriceUnread, type DraftRepriceReport } from './draft-reprice.service';

const LOCAL = 'postgresql://runtime@127.0.0.1:54322/local';
const REMOTE = 'postgresql://runtime@database.example.invalid/db';

function output() {
  return { write: vi.fn().mockReturnValue(true) };
}

describe('draft-reprice CLI', () => {
  it('defaults to a dry run and refuses unknown switches', () => {
    expect(parseArgs([])).toEqual({ apply: false, allowRemote: false });
    expect(parseArgs(['--apply', '--allow-remote'])).toEqual({ apply: true, allowRemote: true });
    expect(() => parseArgs(['--write'])).toThrow(/Expected/);
  });

  it('guards remote and redirected applies before connecting', async () => {
    const options = parseArgs(['--apply']);
    expect(() => requireDatabase(options, LOCAL)).not.toThrow();
    expect(() => requireDatabase(options, `${LOCAL}?host=outside.example.invalid`)).toThrow(/--allow-remote/);
    expect(() => requireDatabase(parseArgs([]), REMOTE)).not.toThrow();
    expect(() => requireDatabase(parseArgs(['--apply', '--allow-remote']), REMOTE)).not.toThrow();
    const execute = vi.fn();
    const err = output();
    expect(await main(['--apply'], output(), err, execute, REMOTE)).toBe(2);
    expect(execute).not.toHaveBeenCalled();
    expect(err.write).toHaveBeenCalledWith(expect.stringContaining('--allow-remote'));
  });

  it('prints refusals as a report and exits nonzero', async () => {
    const report: DraftRepriceReport = {
      mode: 'dry_run', gasRule: 'v3.1', counts: { would_reprice: 0, repriced: 0, up_to_date: 0, skipped: 0, refused: 1,
        stale_review: 0, uncomparable_review: 0 },
      records: [], reviewQueue: { stale: [], uncomparable: [] },
    };
    const out = output();
    const execute = vi.fn().mockResolvedValue(report);
    expect(await main([], out, output(), execute, LOCAL)).toBe(2);
    expect(execute).toHaveBeenCalledWith({ apply: false, allowRemote: false });
    expect(JSON.parse(out.write.mock.calls[0][0])).toEqual(report);
    // A record left out because it was busy asks for another run too; one that is closed does not.
    const skipped = (reason: string) => vi.fn().mockResolvedValue({ ...report, counts: { ...report.counts, refused: 0, skipped: 1 }, records: [{ outcome: 'skipped', reason }] });
    expect(await main([], output(), output(), skipped('busy'), LOCAL)).toBe(2);
    expect(await main([], output(), output(), skipped('write_unconfirmed'), LOCAL)).toBe(2);
    expect(await main([], output(), output(), skipped('closed_year'), LOCAL)).toBe(0);
    const err = output();
    expect(await main([], output(), err, vi.fn().mockRejectedValue(new DraftRepriceUnread()), LOCAL)).toBe(2);
    expect(err.write).toHaveBeenCalledWith(expect.stringMatching(/Nothing was written; run the command again\.\n$/));
    const inReview = vi.fn().mockResolvedValue({ ...report, counts: { ...report.counts, refused: 0 }, records: [], reviewQueue: { stale: [], uncomparable: [{ reason: 'busy' }] } });
    expect(await main([], output(), output(), inReview, LOCAL)).toBe(2);
  });
});
