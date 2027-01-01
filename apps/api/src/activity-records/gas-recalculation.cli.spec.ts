import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { databaseFor, main, parseArgs, type Work } from './gas-recalculation.cli';
import { GAS_RECALCULATION_GROUPS, GasRecalculationRefused, parseManifest, type GasRecalculationList } from './gas-recalculation.service';

const LOCAL = 'postgresql://owner:secret@127.0.0.1:54322/local';
const REMOTE = 'postgresql://owner:secret@database.example.invalid/db';
const ID = '11111111-1111-4111-8111-111111111111';
const MANIFEST = { kind: 'tonyai-gas-recalculation', version: 1, records: [{ id: ID, oldHash: 'a'.repeat(64), newHash: 'b'.repeat(64) }] };
const LIST = {
  counts: {}, willChangeByInput: { volume: 1, grossEnergy: 0 }, voided: 0, corrected: 0, datasets: [],
  groups: { ...Object.fromEntries(GAS_RECALCULATION_GROUPS.map((g) => [g, []])), will_change: [MANIFEST.records[0]] },
} as unknown as GasRecalculationList;

let folder: string;
let file: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'gas-recalculation-'));
  file = join(folder, 'list.json');
  writeFileSync(file, JSON.stringify(MANIFEST));
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

/** `main` with a stand-in service: what it was called with, printed and answered. */
async function command(argv: string[], work: Partial<Work> = {}, env: Record<string, string> = { DATABASE_URL: LOCAL, DIRECT_URL: LOCAL }) {
  const out = vi.fn().mockReturnValue(true);
  const err = vi.fn().mockReturnValue(true);
  const urls: string[] = [];
  const service = { listWithNames: vi.fn().mockResolvedValue({ list: LIST, csv: 'names\r\n' }), run: vi.fn().mockResolvedValue({ mode: 'dry_run' }), ...work };
  const code = await main(argv, { write: out }, { write: err }, ((url: string, use: (s: never) => Promise<unknown>) => {
    urls.push(url);
    return use(service as never);
  }) as never, env);
  return { code, out: out.mock.calls.join(''), err: err.mock.calls.join(''), urls, service };
}

describe('gas-recalculation CLI', () => {
  it('lists by default, and writes the two files once, for their owner alone', async () => {
    const [manifestOut, namesOut] = [join(folder, 'out.json'), join(folder, 'names.csv')];
    const argv = [`--manifest-out=${manifestOut}`, `--names-out=${namesOut}`];
    const first = await command(argv);
    expect(first).toMatchObject({ code: 0, err: '', urls: [LOCAL] });
    expect(JSON.parse(first.out)).toMatchObject({ mode: 'list', willChangeByInput: { volume: 1 } });
    expect(first.service.run).not.toHaveBeenCalled();
    expect(parseManifest(readFileSync(manifestOut, 'utf8'))).toEqual(MANIFEST);
    expect(readFileSync(namesOut, 'utf8')).toBe('names\r\n');
    expect(statSync(namesOut).mode & 0o777).toBe(0o600);
    // An approved list is evidence: it is never overwritten.
    writeFileSync(manifestOut, 'approved');
    expect((await command(argv)).code).toBe(2);
    expect(readFileSync(manifestOut, 'utf8')).toBe('approved');
    // One of the two that cannot be written leaves the other unwritten.
    const fresh = join(folder, 'fresh.json');
    for (const other of [namesOut, fresh, join(folder, 'missing', 'names.csv')]) {
      expect(await command([`--manifest-out=${fresh}`, `--names-out=${other}`]), other).toMatchObject({ code: 2, out: '' });
    }
    expect(existsSync(fresh)).toBe(false);
  });

  it('runs dry with a file and a count, and writes only when told to', async () => {
    const dry = await command([`--manifest=${file}`, '--expected-count=1']);
    expect(dry.service.run).toHaveBeenCalledWith(MANIFEST, 1, { apply: false });
    const apply = await command([`--manifest=${file}`, '--expected-count=1', '--apply', '--operator=owner']);
    expect(apply.service.run).toHaveBeenCalledWith(MANIFEST, 1, { apply: true, operator: 'owner' });
  });

  it.each([
    [['--write']], [['--apply']], [['--apply=yes']], [['--manifest=x']], [['--expected-count=1']], [['--manifest=x', '--expected-count=one']],
    [['--manifest=x', '--expected-count=1', '--apply']], [['--manifest=x', '--expected-count=1', '--operator=owner']],
    [['--manifest=x', '--expected-count=1', '--allow-remote=h']], [['--manifest=x', '--expected-count=1', '--names-out=y']],
    [['--names-out=a', '--names-out=b']], [['--manifest=']],
  ])('refuses %j', (argv) => {
    expect(() => parseArgs(argv)).toThrow();
  });

  it('writes with the owner\'s login, and off this machine only when its host is named', () => {
    const write = (...more: string[]) => parseArgs([`--manifest=${file}`, '--expected-count=1', '--apply', '--operator=owner', ...more]);
    expect(databaseFor(parseArgs([]), { DATABASE_URL: LOCAL, DIRECT_URL: REMOTE })).toBe(LOCAL);
    expect(databaseFor(parseArgs([]), { DIRECT_URL: REMOTE })).toBe(REMOTE);
    expect(databaseFor(write(), { DATABASE_URL: REMOTE, DIRECT_URL: LOCAL })).toBe(LOCAL);
    expect(() => databaseFor(write(), { DATABASE_URL: LOCAL })).toThrow(/DIRECT_URL/);
    expect(() => databaseFor(write(), { DIRECT_URL: REMOTE })).toThrow(/--allow-remote/);
    expect(() => databaseFor(write('--allow-remote=other.example.invalid'), { DIRECT_URL: REMOTE })).toThrow(/--allow-remote/);
    expect(databaseFor(write('--allow-remote=database.example.invalid'), { DIRECT_URL: REMOTE })).toBe(REMOTE);
    // `?host=` sends the connection elsewhere than the host that is named.
    expect(() => databaseFor(write('--allow-remote=127.0.0.1'), { DIRECT_URL: `${LOCAL}?host=outside.example.invalid` })).toThrow(/--allow-remote/);
  });

  it('refuses a file it did not write, before it connects', async () => {
    const [record] = MANIFEST.records;
    for (const content of [
      'not json', '[]', 'null', JSON.stringify({ ...MANIFEST, version: 2 }), JSON.stringify({ ...MANIFEST, records: [record, record] }),
      JSON.stringify({ ...MANIFEST, records: [{ ...record, id: 'x' }] }), JSON.stringify({ ...MANIFEST, records: [{ ...record, newHash: record.oldHash }] }),
      JSON.stringify({ ...MANIFEST, records: [null] }),
    ]) {
      writeFileSync(file, content);
      const refused = await command([`--manifest=${file}`, '--expected-count=1']);
      expect(refused).toMatchObject({ code: 2, out: '', urls: [] });
    }
    expect(existsSync(join(folder, 'none.json'))).toBe(false);
    expect((await command([`--manifest=${join(folder, 'none.json')}`, '--expected-count=1'])).code).toBe(2);
  });

  it('reports each difference of a refused run, and never an error\'s own text', async () => {
    const argv = [`--manifest=${file}`, '--expected-count=1'];
    const refused = await command(argv, { run: vi.fn().mockRejectedValue(new GasRecalculationRefused([`${ID}: changed`])) });
    expect(refused).toMatchObject({ code: 2, err: '' });
    expect(JSON.parse(refused.out)).toEqual({ mode: 'refused', problems: [`${ID}: changed`] });
    const failed = await command(argv, { run: vi.fn().mockRejectedValue(Object.assign(new Error(`cannot reach ${REMOTE}`), { code: 'P1001' })) });
    expect(failed).toMatchObject({ code: 2, out: '' });
    expect(failed.err).toMatch(/^The recalculation failed \(P1001\)\./);
    expect(failed.err).not.toMatch(/secret|example\.invalid/);
  });
});
