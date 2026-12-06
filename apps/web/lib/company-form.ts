import {
  admitsChild,
  NACE_CODE_MAX_LENGTH,
  NACE_CODE_PATTERN,
  type CreateSubsidiaryInput,
  type NodeType,
  type SubsidiaryDTO,
} from '@/lib/types';
import { SECTOR_GROUP_SUGGESTIONS, type SectorGroupSuggestion } from '@/lib/onboarding-view';

/**
 * The company form (Phase 3, Bug Report v5 item 08; design D6): legal name,
 * short name, sector, parent company, geography, NACE code — and a logo, set
 * once the company exists. The form offers no type, status, share percent or
 * associate: the node type and its place in the tree follow from the parent
 * company and the sector. Shared by the company register and the setup
 * wizard's companies step.
 */
export interface CompanyFormValues {
  legalName: string;
  tradingName: string;
  /** A `SectorChoice.value`: `group:<id>` for a sector group, else the name itself. */
  sector: string;
  businessArea: string;
  parentId: string;
  geographyCode: string;
  naceCode: string;
}

export const EMPTY_COMPANY_FORM: CompanyFormValues = {
  legalName: '',
  tradingName: '',
  sector: '',
  businessArea: '',
  parentId: '',
  geographyCode: '',
  naceCode: '',
};

type Node = Pick<SubsidiaryDTO, 'id' | 'parentId' | 'nodeType' | 'control' | 'legalName'>;

export interface SectorChoice {
  value: string;
  label: string;
  /** The sector group this choice is, or null for a suggested name. */
  groupId: string | null;
}

/** The organisation's root: its one holding with no parent. */
export function rootCompanyOf<N extends Pick<Node, 'parentId' | 'nodeType'>>(nodes: readonly N[]): N | null {
  return nodes.find((n) => n.parentId === null && n.nodeType === 'holding') ?? null;
}

/**
 * The sector choices (D6): the organisation's sector groups, or — when it has
 * none — the suggested sector names, in the user's language.
 */
export function sectorChoices(nodes: readonly Node[], suggestion: (key: SectorGroupSuggestion | 'other') => string): SectorChoice[] {
  const groups = nodes.filter((n) => n.nodeType === 'sector_group');
  const choices = groups.length > 0 ? groups.map((g) => ({ value: `group:${g.id}`, label: g.legalName, groupId: g.id })) : SECTOR_GROUP_SUGGESTIONS.map((key) => {
    const label = suggestion(key);
    return { value: label, label, groupId: null };
  });
  return [...choices, { value: 'Other', label: suggestion('other'), groupId: null }];
}

/** Stored sector names for edit forms, including any existing custom value. */
export function editableSectors(choices: SectorChoice[], current?: string | null): SectorChoice[] {
  const byName = new Map<string, SectorChoice>();
  for (const choice of choices) {
    if (choice.value !== 'Other') byName.set(choice.label, { ...choice, value: choice.label });
  }
  if (current && !byName.has(current)) byName.set(current, { value: current, label: current, groupId: null });
  byName.delete('Other');
  return [...byName.values(), ...choices.filter((choice) => choice.value === 'Other')];
}

/**
 * The parent companies the form offers: every company node — never a sector
 * group or a stored associate — that admits a company beneath it. A
 * super_admin's list is the companies it reads (the API checks its grant).
 */
export function parentCompanyChoices<N extends Node>(nodes: readonly N[], canManage: boolean): N[] {
  return nodes.filter(
    (n) =>
      n.nodeType !== 'sector_group' &&
      n.control !== 'associate' &&
      (canManage ? admitsChild(n, 'company') || admitsChild(n, 'child_company') : admitsChild(n, 'child_company')),
  );
}

/** The catalogue key of the form's refusal, under `subsidiaries.form`. */
export type CompanyFormRefusal =
  | 'legalNameMissing'
  | 'tradingNameMissing'
  | 'sectorMissing'
  | 'parentMissing'
  | 'geographyMissing'
  | 'naceInvalid';

export type CompanyCreate = { refusal: CompanyFormRefusal; body?: never } | { refusal?: never; body: CreateSubsidiaryInput };

/**
 * The create request the form sends (D6). A parent company that admits a
 * `company` (the root, a sub-holding) gives a `company`; any other a
 * `child_company`. A sector group chosen for a company directly under the root
 * places it under that sector group. The chosen sector's name is stored in
 * `sector` in every case. The first refusal found is answered, in the form's
 * order.
 */
export function companyCreateBody(form: CompanyFormValues, nodes: readonly Node[], sectors: readonly SectorChoice[]): CompanyCreate {
  const legalName = form.legalName.trim();
  const tradingName = form.tradingName.trim();
  if (legalName.length < 2) return { refusal: 'legalNameMissing' };
  if (!tradingName) return { refusal: 'tradingNameMissing' };
  const sector = sectors.find((s) => s.value === form.sector);
  if (!sector) return { refusal: 'sectorMissing' };
  const parent = nodes.find((n) => n.id === form.parentId);
  if (!parent || parent.nodeType === 'sector_group') return { refusal: 'parentMissing' };
  if (!form.geographyCode) return { refusal: 'geographyMissing' };
  const nace = form.naceCode.trim();
  if (nace && (nace.length > NACE_CODE_MAX_LENGTH || !NACE_CODE_PATTERN.test(nace.toUpperCase()))) return { refusal: 'naceInvalid' };
  const nodeType: NodeType = admitsChild(parent, 'company') ? 'company' : 'child_company';
  // Under the sector group only when that group sits directly beneath the
  // chosen parent company: a group elsewhere in the tree would move the company
  // under another parent than the one chosen (review P2). Otherwise the sector
  // is stored by name and the parent stays as chosen.
  const group = sector.groupId === null ? undefined : nodes.find((n) => n.id === sector.groupId);
  const underGroup = nodeType === 'company' && group !== undefined && group.parentId === parent.id;
  return {
    body: {
      legalName,
      tradingName,
      sector: sector.value === 'Other' ? 'Other' : sector.label,
      ...(form.businessArea.trim() ? { businessArea: form.businessArea.trim() } : {}),
      parentId: underGroup ? (sector.groupId as string) : parent.id,
      nodeType,
      geographyCode: form.geographyCode,
      naceCode: nace ? nace.toUpperCase() : null,
      locations: [],
    },
  };
}
