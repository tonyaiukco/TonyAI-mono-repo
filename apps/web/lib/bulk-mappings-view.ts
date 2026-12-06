/**
 * "Kayıtlı eşleştirmeler" (Saved mappings; spec `bulk-upload` "A masterkey and
 * a central reporter manage the saved choices"): the organisation's saved
 * column and value choices, grouped for the screen, and the correction each
 * select turns into. Who is offered the screen is `mayManageBulkMappings`
 * (`lib/bulk-flow-view.ts`); the API checks it again on every request.
 */
import { entryNodes } from "@/lib/retired-nodes";
import {
  BULK_NOT_FUEL,
  BULK_OUT_OF_SCOPE,
  BULK_SKIP_ANSWER,
  MOBILE_COMBUSTION_BULK_FUELS,
  MOBILE_COMBUSTION_BULK_USAGES,
  type AuthUser,
  type BulkMappingDTO,
  type BulkMappingKind,
  type LocationDTO,
  type SubsidiaryDTO,
} from "@/lib/types";
import { grantCompaniesInView } from "@/lib/entry-categories-view";
import type { BulkColumnChoice, BulkMappingUpdate } from "@/lib/bulk-requests";

/** The screen's order: names first, the column sets last. */
export const MAPPING_GROUPS: readonly BulkMappingKind[] = ["entity", "value", "usage", "column_set"];

export function groupMappings(mappings: readonly BulkMappingDTO[]): { kind: BulkMappingKind; items: BulkMappingDTO[] }[] {
  return MAPPING_GROUPS.map((kind) => ({
    kind,
    items: mappings.filter((m) => m.kind === kind).sort((a, b) => a.key.localeCompare(b.key)),
  })).filter((g) => g.items.length > 0);
}

/** An entity a saved name may point to: a company, or one of its locations. */
export interface MappingEntityOption {
  key: string;
  subsidiaryId: string;
  locationId: string | null;
  label: string;
}

/**
 * The entities a saved name may be corrected to: the companies the reader may
 * enter (the API answers a masterkey the organisation, a central reporter its
 * grant) and their locations, a location labelled with its company.
 */
export function mappingEntityOptions(
  companies: readonly (Pick<SubsidiaryDTO, "id" | "legalName" | "tradingName"> & Partial<Pick<SubsidiaryDTO, "retiredAt">>)[],
  locations: readonly (Pick<LocationDTO, "id" | "subsidiaryId" | "name"> & Partial<Pick<LocationDTO, "retiredAt">>)[],
  user: Pick<AuthUser, "access" | "selectedMembership"> | null | undefined,
  category: string,
): MappingEntityOption[] {
  const out: MappingEntityOption[] = [];
  const name = (c: Pick<SubsidiaryDTO, "legalName" | "tradingName">) => c.tradingName ?? c.legalName;
  // A retired company or location is no target for a later upload (phase3-round2 PR2).
  const sorted = entryNodes(grantCompaniesInView(companies, user, category)).sort((a, b) => name(a).localeCompare(name(b)));
  for (const c of sorted) {
    out.push({ key: c.id, subsidiaryId: c.id, locationId: null, label: name(c) });
    for (const l of entryNodes(locations.filter((x) => x.subsidiaryId === c.id)).sort((a, b) => a.name.localeCompare(b.name))) {
      out.push({ key: l.id, subsidiaryId: c.id, locationId: l.id, label: `${name(c)} / ${l.name}` });
    }
  }
  return out;
}

/** The answers a saved choice of each kind may be corrected to (select values). */
export function mappingAnswers(m: Pick<BulkMappingDTO, "kind" | "fieldKey">): string[] {
  switch (m.kind) {
    case "value":
      return [...MOBILE_COMBUSTION_BULK_FUELS, BULK_NOT_FUEL, BULK_SKIP_ANSWER];
    case "usage":
      return [...MOBILE_COMBUSTION_BULK_USAGES];
    default:
      return [];
  }
}

/** A saved choice's current answer as a select value: `entity:<key>`, `out_of_scope`, a fuel, a usage; "" for none. */
export function mappingAnswerValue(m: Pick<BulkMappingDTO, "kind" | "value" | "target">): string {
  if (m.kind === "entity") {
    if (m.target === BULK_OUT_OF_SCOPE) return BULK_OUT_OF_SCOPE;
    if (m.target) return `entity:${m.target.locationId ?? m.target.subsidiaryId}`;
    return "";
  }
  return typeof m.value === "string" ? m.value : "";
}

/** The correction a select's new value asks for; null when it is no change or not an answer of the kind. */
export function mappingUpdateFor(m: Pick<BulkMappingDTO, "kind" | "value" | "target" | "fieldKey">, selected: string): BulkMappingUpdate | null {
  if (selected === "" || selected === mappingAnswerValue(m)) return null;
  switch (m.kind) {
    case "entity":
      if (selected === BULK_OUT_OF_SCOPE) return { outOfScope: true };
      if (selected.startsWith("entity:") && selected.length > "entity:".length) return { entityKey: selected.slice("entity:".length) };
      return null;
    case "value":
    case "usage":
      return mappingAnswers(m).includes(selected) ? { value: selected } : null;
    default:
      return null;
  }
}

/** A column set's map, as the screen edits it: field → 1-based column. */
export function columnSetOf(m: Pick<BulkMappingDTO, "kind" | "value">): BulkColumnChoice {
  if (m.kind !== "column_set" || m.value === null || typeof m.value !== "object") return {};
  return { ...m.value };
}

/**
 * A column set's correction: whole positive column numbers, at least one
 * field, never one column for two fields. Null when the map cannot be sent.
 */
export function columnSetUpdate(columns: BulkColumnChoice): BulkMappingUpdate | null {
  const map: BulkColumnChoice = {};
  for (const [field, column] of Object.entries(columns)) {
    if (column === null) continue;
    if (!Number.isInteger(column) || column < 1) return null;
    map[field] = column;
  }
  const values = Object.values(map);
  if (values.length === 0 || new Set(values).size !== values.length) return null;
  return { columns: map };
}
