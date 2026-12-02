import { describe, expect, it } from 'vitest';
import { ApiError } from '@/lib/api';
import { copyFor, describeFor } from '@/lib/i18n/testing';
import { SUBSIDIARY_BLOCKER_KINDS, type SubsidiaryBlockerCount } from '@/lib/types';
import { parseNaceCode, blockerLines, deletableNote, subsidiaryError } from './subsidiaries-view';

const en = copyFor('subsidiaries');
const tr = copyFor('subsidiaries', 'tr');

/** The API's own phrases (SubsidiariesService.describeBlockers), copied here
 *  so the screen's English is held to them word for word. */
const SERVER: Record<string, (n: number) => string> = {
  terminalRecords: (n) =>
    `${n} approved, locked or voided activity record(s) belong to this subsidiary, and deleting it would permanently destroy them along with their evidence. Those records cannot be deleted at any point, so a subsidiary that has reported data stays. Set its status to "inactive" to retire it instead.`,
  frozenBoundaryVersions: (n) =>
    `This subsidiary is declared in ${n} confirmed or captured inventory boundary version(s), which record the inventory a report was issued from and never change, so a subsidiary declared in one stays. Set its status to "inactive" to retire it instead.`,
  reviewRecords: (n) => `${n} record(s) awaiting review`,
  openRecords: (n) => `${n} draft or returned record(s)`,
  locationsHoldingForeignRecords: (n) => `${n} location(s) holding a record that belongs to another subsidiary`,
  periodLocks: (n) => `${n} closed reporting period(s)`,
  targets: (n) => `${n} reduction target(s)`,
  denominators: (n) => `${n} intensity denominator(s)`,
  openBoundaryVersions: (n) => `${n} open inventory boundary version(s) declaring it`,
  // inc26-group-tree (RD9): a child node and any facility block.
  children: (n) => `${n} company(ies) beneath it`,
  locations: (n) => `${n} location(s)`,
  // inc26-central-reporter-onboarding: shown to an organisation-wide reader only.
  reportedRecords: (n) => `${n} record(s) of other companies naming it as their reporting company`,
  centralReporters: (n) => `${n} central reporter(s) whose main company it is`,
  // inc28-fuel-bulk: rows of uploaded fuel files keep the company; a mapped or proposed account blocks.
  fuelRows: (n) =>
    `${n} row(s) of uploaded fuel files belong to this subsidiary. Fuel rows are never deleted, so a subsidiary that holds them stays. Set its status to "inactive" to retire it instead.`,
  fuelAccounts: (n) => `${n} fuel account(s) mapped or proposed to it`,
};

describe('blockerLines', () => {
  it.each(SUBSIDIARY_BLOCKER_KINDS)('%s: English is the server sentence, word for word', (kind) => {
    const counts: SubsidiaryBlockerCount[] = [{ kind, count: 3 }];
    expect(blockerLines({ blockers: ['ignored'], blockerCounts: counts }, en)).toEqual([SERVER[kind](3)]);
  });

  it('keeps the order the facts came in, and words them in Turkish', () => {
    const summary = {
      blockers: ['x', 'y'],
      blockerCounts: [
        { kind: 'reviewRecords', count: 2 },
        { kind: 'targets', count: 1200 },
      ] satisfies SubsidiaryBlockerCount[],
    };
    expect(blockerLines(summary, tr)).toEqual(['İnceleme bekleyen 2 kayıt', '1.200 azaltım hedefi']);
    expect(blockerLines(summary, en)).toEqual(['2 record(s) awaiting review', '1,200 reduction target(s)']);
  });

  it('falls back to the English sentences when an older API sends no facts', () => {
    expect(blockerLines({ blockers: ['1 reduction target(s)'], blockerCounts: [] }, tr)).toEqual(['1 reduction target(s)']);
    expect(blockerLines({ blockers: ['a'] } as never, tr)).toEqual(['a']);
  });
});

describe('deletableNote', () => {
  it('says nothing goes with the company: a facility now blocks the delete (inc26-group-tree, RD9)', () => {
    expect(deletableNote(en)).toBe('Nothing depends on this subsidiary, so it can be deleted from the register.');
    expect(deletableNote(tr)).toBe(tr.t('dependents.deletableNothing'));
  });
});

describe('subsidiaryError', () => {
  const describeEn = describeFor('en');
  const describeTr = describeFor('tr');

  it("words the page's own statuses, and leaves everything else to the code", () => {
    expect(subsidiaryError(new ApiError('x', 403), en, describeEn)).toEqual({ title: 'You do not have access to this subsidiary.' });
    expect(subsidiaryError(new ApiError('x', 503), en, describeEn)).toEqual({ title: 'The service is unavailable right now.' });
    expect(subsidiaryError(new ApiError('x', 503), tr, describeTr)).toEqual({ title: 'Hizmet şu anda kullanılamıyor.' });
    expect(subsidiaryError(new ApiError('x', 401), en, describeEn)).toEqual({
      title: 'Your session has expired — please sign in again.',
    });
    const inUse = new ApiError('This subsidiary still holds 1 reduction target(s). …', 409, 'subsidiary_in_use');
    expect(subsidiaryError(inUse, en, describeEn)).toEqual({ title: inUse.message });
    expect(subsidiaryError(inUse, tr, describeTr).description).toBe(inUse.message);
  });
});

describe('parseNaceCode', () => {
  it('reads a NACE code, upper-cased, blank as none', () => {
    expect(parseNaceCode('')).toBeNull();
    expect(parseNaceCode(' c10.11 ')).toBe('C10.11');
    for (const ok of ['C', '10', '10.1', '35.21']) expect(parseNaceCode(ok), ok).toBe(ok);
    for (const bad of ['Z', '1', '10.111', 'C10.11.1', 'hello']) expect(parseNaceCode(bad), bad).toBe('invalid');
  });
});

describe('the central reporting blockers on the panel (inc26-central-reporter-onboarding, task 5.6)', () => {
  it("words both for a masterkey, whose summary carries them, in English and Turkish", () => {
    const summary = {
      blockers: ['x', 'y'],
      blockerCounts: [{ kind: 'reportedRecords', count: 40 }, { kind: 'centralReporters', count: 1 }] satisfies SubsidiaryBlockerCount[],
    };
    expect(blockerLines(summary, en)).toEqual([
      '40 record(s) of other companies naming it as their reporting company',
      '1 central reporter(s) whose main company it is',
    ]);
    expect(blockerLines(summary, tr)).toEqual([
      'Onu raporlayan şirket olarak gösteren, başka şirketlere ait 40 kayıt',
      'Ana şirketi bu şirket olan 1 merkezi raportör',
    ]);
  });

  it('shows nothing to a company-scoped reader, whose summary the API answers without them', () => {
    expect(blockerLines({ blockers: [], blockerCounts: [] }, tr)).toEqual([]);
  });
});
