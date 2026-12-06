/**
 * The bulk upload's request bodies (phase3 design D9, D12), as the API's DTOs
 * (`apps/api/src/bulk-uploads/dto/bulk-upload.dto.ts`) read them. The answers
 * live in `@tonyai/shared-types`; the requests are only the web's, held on the
 * screen until send. Candidates for `@tonyai/shared-types` when a second
 * client needs them.
 */
import type { BULK_OUT_OF_SCOPE, BULK_SKIP_ANSWER, BulkPeriodKind, BulkReviewedAllocation } from "@/lib/types";

/** The file column chosen for each field (1-based), or null for none. */
export type BulkColumnChoice = Record<string, number | null>;

export interface BulkFilePeriodChoice {
  kind: BulkPeriodKind;
  year: number;
  /** 1–12, for a monthly period only. */
  month?: number;
}

/** One value for every row, for a field the file has no column for. */
export interface BulkFileValuesChoice {
  entity?: { entityKey: string };
  plate?: string;
  fuel?: string;
  period?: BulkFilePeriodChoice;
}

export type BulkEntityAnswerKind = "entity" | typeof BULK_OUT_OF_SCOPE | typeof BULK_SKIP_ANSWER;

export interface BulkEntityAnswer {
  key: string;
  answer: BulkEntityAnswerKind;
  /** For `entity`: the entity's key (the location's id, else the company's). */
  entityKey?: string;
}

export interface BulkFuelAnswer {
  key: string;
  answer: string;
}

export interface BulkUsageAnswer {
  key: string;
  usage: string;
}

export interface BulkAnswersChoice {
  entities: BulkEntityAnswer[];
  fuels: BulkFuelAnswer[];
  usages: BulkUsageAnswer[];
}

/** `POST /bulk-uploads/:id/values`. */
export interface BulkValuesRequest {
  columns: BulkColumnChoice;
  fileValues?: BulkFileValuesChoice;
  /** PR2 (item 29): the answers so far, so the values step's verdict (`eligibility`) counts them. */
  answers?: BulkAnswersChoice;
}

/** `POST /bulk-uploads/:id/preview` and `/send`. */
export type BulkChoicesRequest = BulkValuesRequest;

export type BulkSendRequest = BulkChoicesRequest & BulkReviewedAllocation;

/** `PATCH /bulk-uploads/:id`: another sheet or header row. */
export interface BulkUploadPick {
  sheetIndex?: number;
  headerRow?: number;
}

/** `PATCH /bulk-mappings/:id`: which fields apply depends on the choice's kind. */
export interface BulkMappingUpdate {
  entityKey?: string;
  outOfScope?: boolean;
  value?: string;
  columns?: BulkColumnChoice;
}
