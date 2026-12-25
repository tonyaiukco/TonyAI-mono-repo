import { describe, expect, it } from 'vitest';
import { companyRegisterRows, filterBySector, registerSectors, type RegisterNode } from './subsidiaries-view';
import { companyCreateBody, parentCompanyChoices, sectorChoices, EMPTY_COMPANY_FORM } from './company-form';

const node = (id: string, over: Partial<RegisterNode & { control: 'controlled' | 'associate' }> = {}) => ({
  id, parentId: null, nodeType: 'company' as const, control: 'controlled' as const, legalName: id, tradingName: null, sector: null, reportingStatus: 'active', ...over,
});

const ROOT = node('Sınamacı Holding', { nodeType: 'holding' });
const GAS = node('Doğal gaz', { nodeType: 'sector_group', parentId: ROOT.id });
const ORNEGA = node('Ornega', { parentId: GAS.id, sector: 'Doğal gaz' });
const KUZEY = node('Ornega Kuzey', { nodeType: 'child_company', parentId: ORNEGA.id, sector: 'Doğal gaz' });
const METAL = node('Sınamacı Metal', { parentId: ROOT.id, sector: 'Rafineri' });

describe('the company register lists companies (Phase 3, Bug Report v5 item 10)', () => {
  const rows = companyRegisterRows([ROOT, GAS, ORNEGA, KUZEY, METAL], 'tr');

  it('lists no sector group as a row', () => {
    expect(rows.map((r) => r.node.id)).not.toContain(GAS.id);
    expect(rows).toHaveLength(4);
  });

  it('reads the sector from the enclosing sector group, else the stored sector', () => {
    const sector = (id: string) => rows.find((r) => r.node.id === id)!.sector;
    expect(sector(ORNEGA.id)).toBe('Doğal gaz');
    expect(sector(METAL.id)).toBe('Rafineri');
    expect(sector(ROOT.id)).toBeNull();
  });

  it('names the nearest company above as the parent company, passing over a sector group', () => {
    const parent = (id: string) => rows.find((r) => r.node.id === id)!.parent?.id ?? null;
    expect(parent(ORNEGA.id)).toBe(ROOT.id);
    expect(parent(KUZEY.id)).toBe(ORNEGA.id);
    expect(parent(ROOT.id)).toBeNull();
  });

  it('a super_admin granted only a child company: its parent company is empty, and named nowhere', () => {
    const only = companyRegisterRows([KUZEY], 'tr');
    expect(only).toHaveLength(1);
    expect(only[0]!.parent).toBeNull();
    // What the screen shows of the row: its own names and sector, never the parent's name.
    const shown = only.map((r) => [r.node.legalName, r.node.tradingName, r.sector, r.parent?.legalName ?? null]).flat();
    expect(shown).not.toContain('Ornega');
  });

  it('one company and one sector: one row with the sector in its column', () => {
    const one = companyRegisterRows([node('Tek', { nodeType: 'holding', sector: 'Gıda' })], 'tr');
    expect(one.map((r) => [r.node.id, r.sector])).toEqual([['Tek', 'Gıda']]);
  });

  it('filters by sector, and offers each sector once', () => {
    expect(registerSectors(rows, 'tr')).toEqual(['Doğal gaz', 'Rafineri']);
    expect(filterBySector(rows, 'Rafineri').map((r) => r.node.id)).toEqual([METAL.id]);
    expect(filterBySector(rows, '')).toHaveLength(4);
  });
});

describe('the company form derives the type and the place in the tree (design D6)', () => {
  const nodes = [ROOT, GAS, ORNEGA, KUZEY, METAL];
  const label = (key: string) => ({ naturalGas: 'Doğal gaz', refinery: 'Rafineri' } as Record<string, string>)[key] ?? key;
  const sectors = sectorChoices(nodes, label as never);
  const form = { ...EMPTY_COMPANY_FORM, legalName: 'Ornega Ankara A.Ş.', tradingName: 'Ankara', geographyCode: 'TR' };

  it('offers the sector groups as sectors when the organisation has some, else the suggested names', () => {
    expect(sectors).toEqual([{ value: `group:${GAS.id}`, label: 'Doğal gaz', groupId: GAS.id }, { value: 'Other', label: 'other', groupId: null }]);
    const suggested = sectorChoices([ROOT], label as never);
    expect(suggested[0]).toEqual({ value: 'Doğal gaz', label: 'Doğal gaz', groupId: null });
    expect(suggested).toHaveLength(11);
    expect(suggested.at(-1)?.value).toBe('Other');
  });

  it('a sector group for a company under the root places it under that group, the sector stored by name', () => {
    const made = companyCreateBody({ ...form, sector: `group:${GAS.id}`, parentId: ROOT.id }, nodes, sectors);
    expect(made.body).toMatchObject({ nodeType: 'company', parentId: GAS.id, sector: 'Doğal gaz', tradingName: 'Ankara' });
  });

  it("never moves the company under a sector group beneath another parent than the one chosen (review P2)", () => {
    const SUB_HOLDING = node('Sınamacı Enerji Holding', { nodeType: 'sub_holding', parentId: ROOT.id });
    const DEEP = node('Madencilik', { nodeType: 'sector_group', parentId: SUB_HOLDING.id });
    const all = [...nodes, SUB_HOLDING, DEEP];
    const made = companyCreateBody({ ...form, sector: `group:${DEEP.id}`, parentId: ROOT.id }, all, sectorChoices(all, label as never));
    expect(made.body).toMatchObject({ nodeType: 'company', parentId: ROOT.id, sector: 'Madencilik' });
    // Chosen beneath the sub-holding, the group's own parent: placed under the group.
    const under = companyCreateBody({ ...form, sector: `group:${DEEP.id}`, parentId: SUB_HOLDING.id }, all, sectorChoices(all, label as never));
    expect(under.body).toMatchObject({ parentId: DEEP.id });
  });

  it('a company chosen as the parent company gives a child company under it', () => {
    const made = companyCreateBody({ ...form, sector: `group:${GAS.id}`, parentId: ORNEGA.id }, nodes, sectors);
    expect(made.body).toMatchObject({ nodeType: 'child_company', parentId: ORNEGA.id, sector: 'Doğal gaz' });
  });

  it('a suggested sector is stored by name, the company placed under the root', () => {
    const plain = sectorChoices([ROOT], label as never);
    const made = companyCreateBody({ ...form, sector: 'Doğal gaz', parentId: ROOT.id }, [ROOT], plain);
    expect(made.body).toMatchObject({ nodeType: 'company', parentId: ROOT.id, sector: 'Doğal gaz' });
    expect(made.body).not.toHaveProperty('reportingStatus');
    expect(made.body).not.toHaveProperty('control');
    expect(made.body).not.toHaveProperty('sharePercent');
  });

  it('asks for each required field in the form\'s order', () => {
    const base = { ...form, sector: `group:${GAS.id}`, parentId: ROOT.id };
    expect(companyCreateBody({ ...base, legalName: 'A' }, nodes, sectors).refusal).toBe('legalNameMissing');
    expect(companyCreateBody({ ...base, tradingName: ' ' }, nodes, sectors).refusal).toBe('tradingNameMissing');
    expect(companyCreateBody({ ...base, sector: '' }, nodes, sectors).refusal).toBe('sectorMissing');
    expect(companyCreateBody({ ...base, parentId: GAS.id }, nodes, sectors).refusal).toBe('parentMissing');
    expect(companyCreateBody({ ...base, geographyCode: '' }, nodes, sectors).refusal).toBe('geographyMissing');
    expect(companyCreateBody({ ...base, naceCode: 'ZZ' }, nodes, sectors).refusal).toBe('naceInvalid');
  });

  it('offers no sector group or stored associate as a parent company', () => {
    const associate = node('Katılım', { control: 'associate', parentId: ROOT.id });
    const ids = parentCompanyChoices([...nodes, associate], true).map((n) => n.id);
    expect(ids).toEqual([ROOT.id, ORNEGA.id, KUZEY.id, METAL.id]);
  });
});
