import { ForbiddenException } from '@nestjs/common';
import { BULK_OUT_OF_SCOPE, foldCompanyName } from '@tonyai/shared-types';
import { describe, expect, it } from 'vitest';
import type { RequestUser } from '../auth/auth.types';
import {
  assertMayUpload,
  authorisedCompanies,
  authorisedEntities,
  decideEntityName,
  nameIndex,
  nameSimilarity,
  suggestEntities,
  type EntityRegister,
  type RegisterEntity,
} from './entities';

/**
 * Assignment to entities is equality within the uploader's authority (phase3
 * design D10; bulk-upload spec "A name is assigned automatically only on an
 * exact match", "An uploader writes only to entities they may write").
 */

const A = 'aaaaaaaa-0000-4000-8000-00000000000a';
const B = 'bbbbbbbb-0000-4000-8000-00000000000b';
const C = 'cccccccc-0000-4000-8000-00000000000c';
const A_OFFICE = 'aaaaaaaa-1111-4000-8000-00000000000a';
const B_OFFICE = 'bbbbbbbb-1111-4000-8000-00000000000b';

function company(id: string, legal: string, short: string | null): RegisterEntity {
  return { key: id, subsidiaryId: id, locationId: null, names: [legal, ...(short ? [short] : [])], label: short ?? legal, companyLabel: short ?? legal };
}
function location(id: string, subsidiaryId: string, name: string, companyLabel: string): RegisterEntity {
  return { key: id, subsidiaryId, locationId: id, names: [name], label: name, companyLabel };
}

const entities = [
  company(A, 'Ornega Kuzey Gaz Dağıtım Anonim Şirketi', 'Kuzey Gaz'),
  company(B, 'Beta Lojistik A.Ş.', 'Beta'),
  company(C, 'Gamma Gıda San. ve Tic. A.Ş.', 'Gamma'),
  location(A_OFFICE, A, 'Merkez Ofis', 'Kuzey Gaz'),
  location(B_OFFICE, B, 'Merkez Ofis', 'Beta'),
];
const register: EntityRegister = { entities, byKey: new Map(entities.map((e) => [e.key, e])) };
const index = nameIndex(register);
const all = new Set([A, B, C]);
const decide = (name: string, authorised: ReadonlySet<string> = all, saved?: Parameters<typeof decideEntityName>[3]) =>
  decideEntityName(foldCompanyName(name), index, authorised, saved, register);

describe('decideEntityName — equality within the authority', () => {
  it('assigns an exact match written in other letters and abbreviations, without a question', () => {
    expect(decide('ORNEGA KUZEY GAZ DAĞ. A.Ş.')).toEqual({ mark: 'recognised', target: { subsidiaryId: A, locationId: null } });
    // The short name counts as well.
    expect(decide('kuzey gaz')).toEqual({ mark: 'recognised', target: { subsidiaryId: A, locationId: null } });
  });

  it('asks a near match and assigns nothing by resemblance', () => {
    expect(decide('Ornega Kuzey')).toEqual({ mark: 'unknown', reason: 'no_match' });
  });

  it('asks a name two entities share', () => {
    expect(decide('Merkez Ofis')).toEqual({ mark: 'unknown', reason: 'ambiguous' });
  });

  it('skips a name equal only to an entity outside the authority, and asks one shared with an entity outside it', () => {
    expect(decide('Gamma Gıda Sanayi ve Ticaret A.Ş.', new Set([A]))).toEqual({ mark: 'outside_access' });
    // One authorised "Merkez Ofis" beside another company's: never guessed.
    expect(decide('Merkez Ofis', new Set([A]))).toEqual({ mark: 'unknown', reason: 'ambiguous' });
  });

  it('prefers a unique authorised exact match over a saved target or exclusion', () => {
    const exact = { mark: 'recognised', target: { subsidiaryId: A, locationId: null } };
    expect(decide('Kuzey Gaz', all, { entityKey: B_OFFICE })).toEqual(exact);
    expect(decide('Kuzey Gaz', all, BULK_OUT_OF_SCOPE)).toEqual(exact);
  });

  it('uses a saved answer when an exact match cannot settle the name', () => {
    expect(decide('Merkez Ofis', new Set([A]), { entityKey: A_OFFICE })).toEqual({
      mark: 'saved', target: { subsidiaryId: A, locationId: A_OFFICE },
    });
    expect(decide('V Fleet', all, { entityKey: B_OFFICE })).toEqual({ mark: 'saved', target: { subsidiaryId: B, locationId: B_OFFICE } });
    expect(decide('V Fleet', all, BULK_OUT_OF_SCOPE)).toEqual({ mark: 'saved', target: BULK_OUT_OF_SCOPE });
    expect(decide('V Fleet', new Set([A]), { entityKey: B })).toEqual({ mark: 'outside_access' });
    // A saved answer pointing at a company deleted since asks nothing and assigns nothing.
    expect(decide('V Fleet', all, { entityKey: '99999999-0000-4000-8000-000000000099' })).toEqual({ mark: 'outside_access' });
  });
});

describe('suggestEntities — a display order over the authorised list only', () => {
  it('puts the three most similar first and never an entity outside the authority', () => {
    const mine = authorisedEntities(register, new Set([A, B]));
    const top = suggestEntities(foldCompanyName('Ornega Kuzey'), mine);
    expect(top[0]).toBe(A);
    expect(top.length).toBeLessThanOrEqual(3);
    expect(top).not.toContain(C);
    expect(nameSimilarity('abc', 'abc')).toBe(1);
    expect(nameSimilarity('', 'abc')).toBe(0);
  });
});

const base = { email: 'u@x', fullName: 'U', organisationId: 'org' };

describe('authorisedCompanies and assertMayUpload — the selected membership', () => {
  const masterkey: RequestUser = { ...base, id: 'm', role: 'masterkey', accessibleSubsidiaryIds: [A, B, C], membership: { kind: 'organisation', subsidiaryId: null } };
  const companyUser: RequestUser = {
    ...base,
    id: 's',
    role: 'standard_user',
    accessibleSubsidiaryIds: [A],
    categoryGrants: { [A]: ['Mobile Combustion'] },
    membership: { kind: 'company', subsidiaryId: A, authorityRootId: A },
  };
  const reporter: RequestUser = {
    ...base,
    id: 'r',
    role: 'standard_user',
    accessibleSubsidiaryIds: [A, B],
    categoryGrants: { [A]: ['Mobile Combustion'], [B]: ['Electricity'] },
    membership: { kind: 'central_reporter' },
  };
  const auditor: RequestUser = { ...base, id: 'a', role: 'auditor', accessibleSubsidiaryIds: [A, B, C], membership: { kind: 'organisation', subsidiaryId: null } };

  it('gives a masterkey the organisation, a company role its company, a central reporter the grant companies with the category', () => {
    expect([...authorisedCompanies(masterkey, 'Mobile Combustion', register)].sort()).toEqual([A, B, C]);
    expect([...authorisedCompanies(companyUser, 'Mobile Combustion', register)]).toEqual([A]);
    expect([...authorisedCompanies(reporter, 'Mobile Combustion', register)]).toEqual([A]);
    expect([...authorisedCompanies(auditor, 'Mobile Combustion', register)]).toEqual([]);
    // The list offered: A and its location, nothing of B or C.
    expect(authorisedEntities(register, authorisedCompanies(reporter, 'Mobile Combustion', register)).map((e) => e.key)).toEqual([A, A_OFFICE]);
  });

  it('refuses an auditor, and a category outside the grant with category_not_granted', () => {
    expect(() => assertMayUpload(auditor, 'Mobile Combustion')).toThrow(ForbiddenException);
    expect(() => assertMayUpload(reporter, 'Mobile Combustion')).not.toThrow();
    expect(() => assertMayUpload(reporter, 'Fuel')).toThrow(expect.objectContaining({ response: expect.objectContaining({ code: 'category_not_granted' }) }));
    expect(() => assertMayUpload({ ...companyUser, categoryGrants: { [A]: [] } }, 'Mobile Combustion')).toThrow(
      expect.objectContaining({ response: expect.objectContaining({ code: 'category_not_granted' }) }),
    );
    expect(() =>
      assertMayUpload({ ...companyUser, categoryGrants: { [A]: [] }, closedCategories: { [A]: ['Mobile Combustion'] } }, 'Mobile Combustion'),
    ).toThrow(expect.objectContaining({ response: expect.objectContaining({ code: 'category_entered_by_central_reporter' }) }));
    expect(() => assertMayUpload(masterkey, 'Mobile Combustion')).not.toThrow();
  });
});
