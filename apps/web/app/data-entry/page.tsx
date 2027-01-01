"use client";

import { CategoryPicker } from "@/components/data-entry/category-picker";
import type { GroupKey } from "@/lib/category-presentation";
import { useDashboardDirtyForm } from "@/lib/dashboard-navigation";
import { EquipmentMassTrace } from "@/components/data-entry/equipment-mass-trace";
import { AnnualEditor } from "@/components/data-entry/annual-gas-editor";
import { editableLeakageDeclaration } from "@/lib/network-gas-view";
import {
  CORRECTION_FACTOR_FIELD,
  GasConfirmation,
  MeterIndexLine,
  NaturalGasVolumeInputs,
  READING_DATE_FIELDS,
  ReadingDates,
} from "@/components/data-entry/gas-inputs";
import {
  correctionFactorMissing,
  gasInputsAtRisk,
  holdsMeterReading,
  gasEntryToConfirm,
  gasTypedToConfirm,
  gasFieldsOf,
  gasPricedParameters,
  gasRecordParameters,
  hasReadingDate,
  isGasUnitWording,
  isTrNaturalGas,
  quantityFromIndexes,
  readingDatesIssue,
  gasInputsAfterSave,
  type FormerGasEdit,
  type GasSetAside,
  type StoredGasRecord,
} from "@/lib/natural-gas-view";
import type { ActivityTypeKey, ContextFieldKey, UnitBlockedKey, UnitLabelKey } from "@/lib/i18n/message-keys";
import { conversionNote, grossKwhPerSm3Of, grossToNetRatioOf } from "@/lib/conversion-view";
import { canSubmitEntry, saveErrorDescription } from "@/lib/record-lifecycle-view";
import { entryNodes, isRetired } from "@/lib/retired-nodes";
import { categoryGate, categoryGateMessage, closedCategories, companyAfterGrantChange, entryCompanies, fallbackCategory, grantCompaniesInView, offeredCategories, refusalRefreshesGrant } from "@/lib/entry-categories-view";
import {
  EMPTY_FUEL_PAIR,
  chooseFuel,
  filedAsStationary,
  fuelsOffered,
  missingChoice,
  pairOf,
  pairTarget,
  showsFuelPair,
  usagesOffered,
  type FuelPair,
} from "@/lib/fuel-entry-view";
import type { FuelEntryUsage, ManualFuel } from "@/lib/types";

import { Suspense, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useSearchParams } from "next/navigation";
import { Sidebar } from "@/components/dashboard/sidebar";
import { SignOutButton } from "@/components/dashboard/sign-out-button";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  AlertCircle,
  ChevronDown,
  Calculator,
  Info,
  Leaf,
  MoveRight,
  Pencil,
  PenLine,
  Plus,
  Save,
  Send,
  Upload,
} from "lucide-react";
import { toast } from "sonner";
import { useLocale, useTranslations } from "use-intl";
import { api, ApiError } from "@/lib/api";
import { useDescribeError, useErrorToast, useRecordWords, useStableErrorToast } from "@/lib/i18n/hooks";
import type { ErrorDescription } from "@/lib/i18n/errors";
import { checkActivityParse, formatNumber, type TypedDecimal } from "@/lib/i18n/number";
import { useDecimalInput } from "@/lib/i18n/use-decimal-input";
import { DecimalNote } from "@/components/i18n/decimal-note";
import { ContextNumberField } from "@/components/data-entry/context-number-field";
import {
  CalorificBasisChoice,
  EquipmentLines,
  NaturalGasInputs,
  SelfGenerationInputs,
  type ReferenceState,
} from "@/components/data-entry/record-inputs";
import {
  NO_GAS_INPUTS,
  equipmentIssue,
  equipmentParameters,
  equipmentTotal,
  clearsNetEnergyQuantity,
  copyKeepsOwnUnit,
  basisAfterUnitChange,
  effectiveGasBasis,
  previewedNetSource,
  unitCategoryAfterReset,
  savedCalculationEffect,
  type FormResetReason,
  unitChangeClearsBasis,
  unitChangeClearsQuantity,
  gasInputsFromRecord,
  EMPTY_SELF_GENERATION_FORM,
  selfGenerationBlock,
  selfGenerationFormFromRecord,
  selfGenerationFormIssue,
  selfGenerationFromRecord,
  selfGenerationRemovalNotice,
  type SelfGenerationField,
  type SelfGenerationForm,
  gasEnergyIssue,
  gasInputsInEffect,
  gasInputsIssue,
  gasParameters,
  linesFromRecord,
  linesForNewRecord,
  newEquipmentLine,
  newLineUnit,
  KG_DISPLAY,
  NO_GREENHOUSE_GAS,
  offersOtherGas,
  OTHER_GAS,
  recordInputMode,
  referenceValue,
  type EquipmentLineDraft,
  type CopySource,
  type GasInputs,
  type RefusedGasInputs,
} from "@/lib/record-inputs-view";
import {
  anomalyStatement,
  type AnomalyVerdictFields,
} from "@/lib/anomaly-view";

/** The three fields that make up a VAR §4 verdict, off a record DTO, and the
 *  saved amount a first-period ceiling flag states (BUG-R2-07 tier 3). Picked
 *  rather than spread so a future DTO field cannot quietly join the state. */
const verdictOf = (rec: {
  anomalyFlag: boolean;
  anomalyBaselinePriorCount: number | null;
  anomalyBaselineTCo2e: number | null;
  category: string;
  activityType?: string | null;
  activityValue: number;
  activityUnit: string;
  parameters?: unknown;
}): AnomalyVerdictFields => ({
  anomalyFlag: rec.anomalyFlag,
  anomalyBaselinePriorCount: rec.anomalyBaselinePriorCount,
  anomalyBaselineTCo2e: rec.anomalyBaselineTCo2e,
  category: rec.category,
  activityType: rec.activityType ?? null,
  activityValue: rec.activityValue,
  activityUnit: rec.activityUnit,
  parameters: rec.parameters,
});
import { cn } from "@/lib/utils";
import { useWriteIdentity } from "@/lib/use-write-identity";
import { matchesDashboardRecord, parseDashboardEntry } from "@/lib/dashboard-entry-link";
import { useAuthStore } from "@/lib/store";
import { useGateAccount } from "@/components/auth/onboarding-gate";
import { companiesInView, viewedCompanyId } from "@/lib/select-company-view";
import { parseReportingYearParam } from "@/lib/reporting-context-url";
import { EvidenceVault } from "@/components/data-entry/evidence-vault";
import { BulkUploadBox } from "@/components/bulk-upload/bulk-upload-box";
import { effectiveEntryMode, entryModesForSession, type EntryMode } from "@/lib/bulk-flow-view";
import { EntriesJump } from "@/components/data-entry/entries-jump";
import { RecordsTable, type AttachRequest } from "@/components/data-entry/records-table";
import { PackageSheet } from "@/components/fuel-packages/package-sheet";
import { attachableRecords, recordLabel, refrigerantShortcut } from "@/lib/evidence-view";
import { factorReleaseId, factorSourceLabel, formatSealDate, sealDateFor, type SealDates } from "@/lib/release-seal-view";
import { useReleaseSealDates } from "@/lib/use-release-seal-dates";
import {
  ACTIVITY_UNITS,
  ACTIVITY_VALUE_MAX,
  CATEGORY_ACTIVITY_TYPES,
  CATEGORY_PRESENTATION,
  type EntryCategoriesDTO,
  type BoundaryDeclarationDTO,
  CATEGORIES,
  DEFAULT_REPORTING_YEAR,
  isCalculated,
  isProvenanceSnapshot,
  type CvBasis,
  canonicalPeriodValue,
  isInvoiceTracked,
  MARINE_GAS_OIL_ACTIVITY_TYPE,
  naturalGasQuantities,
  type NaturalGasQuantities,
  type NaturalGasRule,
  mayAuthorRecords,
  MAX_PAGE_LIMIT,
  mayEditRecord,
  isCeilingFlag,
  needsEvidenceBeforeSubmit,
  isCapacityMethodCategory,
  tonnesDisplayOptions,
  offeredActivityTypes,
  PERIOD_VALUES,
  selectableReportingYears,
  unitSymbol,
  unitsForCategory,
  unitsForRecord,
  UNSPECIFIED_ACTIVITY_TYPE,
  recordParameterShape,
  selfGenerationBalance,
  usesTrCalculationRules,
  networkGasScaling,
} from "@/lib/types";
import { gasCompositionWords } from "@/lib/network-gas-view";
import { appendById, readPages } from "@/lib/cursor-pages";
import { uploadHeldFiles } from "@/lib/held-evidence";
import {
  blankRecordsFilter,
  fuelPackageOf,
  isNarrowed,
  pickRecordsFilter,
  recordsQuery,
  recordsYearOptions,
  resolveRecordsFilter,
  type RecordsFilter,
} from "@/lib/records-table-view";
import type {
  ActivityCalculationSnapshot,
  ActivityRecordDTO,
  ActivityRecordPageFilters,
  ActivityRecordPageItemDTO,
  Category,
  LocationDTO,
  RecordParameters,
  ReportingPeriod,
  SubsidiaryDTO,
} from "@/lib/types";
import { CONTEXT_FIELDS, contextFieldMessageKey, contextFieldSet, hasContextValue } from "@/lib/context-fields";
import type { Messages } from "@/messages";
import { geographyName } from "@/lib/vocabulary";
import { describeMove, hasMovedOffRecord } from "@/lib/record-identity";
import { copyPrefill, createFormSessions, describeEdit, evidencePlan, type EditIdentity } from "@/lib/record-edit-view";
import { useSignOut } from "@/lib/use-sign-out";

// --- Static option sets -----------------------------------------------------


/** In the order the select lists them; labelled by the catalogue's `periods.granularity`. */
const PERIODS: readonly ReportingPeriod[] = ["quarterly", "monthly", "annual"];

/** A record id as the API spells one; `?copyFrom=` takes nothing else. */
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The canonical vocabulary, from the contract rather than a local copy: this
// dropdown decides what a user can send, and the server now stores exactly
// these spellings. A copy that drifted would offer a value the API rejects.

/** The preview's figures, in the user's locale (LP3-01). */
/** A factor shows every digit it has, ungrouped — only the decimal separator follows the locale. */
const FACTOR_DIGITS = { maximumFractionDigits: 20, useGrouping: false } as const;

/** A record's reporting entity, in PROSE — it appears mid-sentence ("Moved to
 *  the whole company, draft saved"), which is why it is not `entityLabel`: that
 *  one is a standalone label and is now exported from `@tonyai/shared-types`,
 *  so two functions of one name would sit in one bundle. Same `locationId`
 *  degradation, which is where the shared helper's rule came from. */
function entityPhrase(rec: ActivityRecordDTO, t: (key: "aSite" | "theWholeCompany") => string): string {
  return rec.locationId ? (rec.locationName ?? t("aSite")) : t("theWholeCompany");
}

// The optional "context" fields from the elaborate mock, kept as demo extras
// saved into the record's `input`. The explicit value+unit above are the calc
// driver — these are never fed to the engine.
type ContextValues = Record<string, string | number>;

/**
 * `useSearchParams` opts the route out of static rendering unless it sits under
 * a Suspense boundary — without this wrapper `next build` fails. This is the
 * first deep-linked page in the app, so the boundary is new here.
 */
/** Pages a year's walk over the refrigerant records may read before it stops. */
const YEAR_GASES_MAX_PAGES = 50;

/**
 * Every record of one capacity-method category (Refrigerants or Fire
 * Suppression), subsidiary and reporting year, page by page (UAT round 2, K5;
 * UAT round 4, BUG-12): the shortcut is offered, and ticks, over the whole
 * year, never only the first page of it, and never across the two categories.
 */
function readYearGases(subsidiaryId: string, year: number, category: Category): Promise<ActivityRecordPageItemDTO[]> {
  return readPages(
    (cursor) =>
      api.listActivityRecordPage({
        subsidiaryId,
        year,
        category,
        limit: MAX_PAGE_LIMIT,
        ...(cursor ? { cursor } : {}),
      }),
    YEAR_GASES_MAX_PAGES,
  );
}

export default function DataEntryPage() {
  return (
    <Suspense fallback={null}>
      <DataEntryPageInner />
    </Suspense>
  );
}

function DataEntryPageInner() {
  const tRoles = useTranslations("users");
  const signOut = useSignOut();
  const searchParams = useSearchParams();
  const invalidEntry = useTranslations("dashboard")("annual.invalid");
  const { user, setUser } = useAuthStore();
  // phase3 (design D4): a company other than the root selected — the picker
  // offers that company alone. Read at mount: switching company reopens the page.
  const gateAccount = useGateAccount();
  const stillCurrent = useWriteIdentity(gateAccount);
  const viewedId = viewedCompanyId(user ?? gateAccount);
  const t = useTranslations("dataEntry");
  const tFuel = useTranslations("fuel");
  const tErrors = useTranslations("errors.codes");
  const tCommon = useTranslations("common");
  const locale = useLocale();
  const tCategories = useTranslations("categories");
  const tPeriods = useTranslations("periods");
  const describeError = useDescribeError();
  const errorToast = useErrorToast();
  const stableErrorToast = useStableErrorToast();
  const tAnomaly = useTranslations("anomaly");
  const tUnits = useTranslations("units");
  const tGeography = useTranslations("geography");
  const tStatus = useTranslations("recordStatus");
  const recordWords = useRecordWords();

  // Controls
  const [subsidiaries, setSubsidiaries] = useState<SubsidiaryDTO[]>([]);
  const [subsidiaryId, setSubsidiaryId] = useState("");
  const [locations, setLocations] = useState<LocationDTO[]>([]);
  // "" = whole subsidiary; otherwise the operational location id.
  const [locationId, setLocationId] = useState("");
  const [reportingYear, setReportingYear] = useState<number>(
    DEFAULT_REPORTING_YEAR,
  );
  const [reportingPeriod, setReportingPeriod] =
    useState<ReportingPeriod>("quarterly");
  const [periodValue, setPeriodValue] = useState("Q1");
  const [pendingGroup, setPendingGroup] = useState<GroupKey | null>(null);
  const [category, setCategory] = useState<Category>("Electricity");
  // The category a link asked for (inc26-roles-approval-chain): one not ticked
  // on a standard user's grant for the company opens the not-assigned message,
  // never the form. Cleared by a choice in the picker or another company.
  const [linkedCategory, setLinkedCategory] = useState<Category | null>(null);
  // The fuel or gas of a typed category (Fuel, Mobile Combustion,
  // Refrigerants — LP3-03); "" = none chosen. Never defaulted: a silently
  // pre-selected diesel would price petrol as diesel.
  const [activityType, setActivityType] = useState("");
  // inc28-fuel-bulk D6: a TR Mobile Combustion entry asks the fuel and the
  // usage apart; the pair decides the record (a stationary pair is a `Fuel`
  // record). `pairOrigin`: the open entry came from the pair, so a `Fuel`
  // category keeps the pair's controls. `pairLegacy`: an opened record whose
  // type no pair produces, shown as before.
  const [fuelPair, setFuelPair] = useState<FuelPair>(EMPTY_FUEL_PAIR);
  const [pairOrigin, setPairOrigin] = useState(false);
  const [pairLegacy, setPairLegacy] = useState(false);

  // Primary calc inputs
  // Typed in the user's locale; a language switch keeps the number it meant
  // (`useDecimalInput`, D15 — its spec covers the switch).
  const activity = useDecimalInput();
  const activityValue = activity.text;
  const [activityUnit, setActivityUnit] = useState("kWh");
  // The category the unit was chosen for: by the user, as a record's own, or
  // as a category's first unit. A unit carried over from another category is
  // replaced by the new one's first, once the geography is known, so a new TR
  // gas record starts on m³ even though kWh, the form's starting unit, is
  // offered there (ng-kwh-form). A geography change alone keeps the unit.
  const [unitCategory, setUnitCategory] = useState<string>("Electricity");

  // Optional context (demo extras)
  const [context, setContext] = useState<ContextValues>({});
  // Bumped whenever the context is replaced from outside the fields (a record
  // opened, a new record, a category change), so each number field remounts
  // and reads its stored value afresh.
  const [contextEpoch, setContextEpoch] = useState(0);
  // The two secondary sections start collapsed (BUG-R2-05).
  const [contextOpen, setContextOpen] = useState(false);
  const contextPanelId = useId();
  // "Manuel giriş" or "Toplu yükleme", on a category that opens bulk upload (phase3 D12).
  const [entryMode, setEntryMode] = useState<EntryMode>("manual");
  // The number fields whose text is refused; the save is refused while any is,
  // so editing a stored value into a typo never drops it. Reset with the epoch.
  const [refusedContext, setRefusedContext] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => setRefusedContext(new Set()), [contextEpoch]);

  // A TR record's calculation inputs (LP4-02 PR4, D3): natural gas's calorific
  // values and correction factor, or a refrigerant's equipment lines. Replaced
  // whole when a record is opened or the form starts over (the epoch remounts
  // their fields, which read their stored value once).
  const [gasInputs, setGasInputs] = useState<GasInputs>(NO_GAS_INPUTS);
  const [refusedGasInputs, setRefusedGasInputs] = useState<RefusedGasInputs>(() => new Map());
  // Specification v3.1. The rule in force here, as the parameters endpoint
  // answers it; null until the first Türkiye gas answer. Kept through later
  // reads, so a unit change never blinks the form back to the other rule.
  const [gasRule, setGasRule] = useState<NaturalGasRule | null>(null);
  // Raised to read the release's parameters again after a failure.
  const [referenceAttempt, setReferenceAttempt] = useState(0);
  // The attempt that read `gasRule`. Opening or copying a record raises the
  // attempt, so a rule read before it says nothing about that record.
  const [gasRuleReadIn, setGasRuleReadIn] = useState<number | null>(null);
  // Whether the quantity on screen was written from the meter indexes: it then
  // follows them until the user types one.
  const [quantityFromMeter, setQuantityFromMeter] = useState(false);
  // A save or submit was tried on an m³ record without its correction factor.
  const [factorAsked, setFactorAsked] = useState(false);
  // The opened or copied record as stored, for the inputs the rule reads in two
  // ways, and whether the author has chosen its unit since.
  const [storedGas, setStoredGas] = useState<StoredGasRecord | null>(null);
  const [gasUnitChosen, setGasUnitChosen] = useState(false);
  // What was changed in the former form, which has fields the v3.1 form lacks.
  const [gasFormer, setGasFormer] = useState<FormerGasEdit>(null);
  // When each gas field was last changed and a unit last chosen in the v3.1
  // form, in steps of one clock: the answer to a save settles what stood when
  // it was sent, whatever unit, site or rule the form went through since.
  const gasClock = useRef(0);
  const gasEditedAt = useRef(new Map<keyof GasInputs, number>()).current;
  const gasChosenAt = useRef(0);
  // The gas form a save on its way was sent from. A unit chosen meanwhile brings
  // back the basis of the record as stored; `basis` is what it brings back once
  // the save stands, so a save that fails has nothing to undo.
  const gasOnItsWay = useRef<{ at: number; v31: boolean; own: { unit: string; cvBasis: CvBasis | null }; basis: CvBasis | null } | null>(null);
  // The gas part of the record in Edit mode while its category is another one:
  // the record is still that gas record until a save re-files it, so choosing
  // Natural Gas again brings back its inputs and the question about its unit.
  const [gasSetAside, setGasSetAside] = useState<GasSetAside | null>(null);
  const lineSeq = useRef(0);
  const nextLineId = useCallback(() => `line-${(lineSeq.current += 1)}`, []);
  const [equipment, setEquipment] = useState<EquipmentLineDraft[]>(() => [newEquipmentLine("line-0")]);
  // The self-generation section's fields (self-gen-form, design 1): what an
  // Electricity save sends, an edit included. Filled from an opened or copied
  // record, emptied by a reset, and kept through a category change and back
  // (design 8), so a category picked by mistake and undone loses nothing.
  const [selfGeneration, setSelfGeneration] = useState<SelfGenerationForm>(EMPTY_SELF_GENERATION_FORM);
  const [refusedSelfGeneration, setRefusedSelfGeneration] = useState<ReadonlySet<SelfGenerationField>>(() => new Set());
  // Whether the record open in Edit mode held a block when it was read: a
  // category move then says, before the save, that it removes it (design 8).
  // Set and cleared with `ownBasis`.
  const [openedWithSelfGeneration, setOpenedWithSelfGeneration] = useState(false);
  // The section's own epoch: it moves only when the section is filled from a
  // record or emptied, never on a category change, so the fields keep what was
  // typed, a figure they could not read included, through a category change
  // and back (outside review of 833db34c: a refused "500," came back empty and
  // the save then dropped the stored exports).
  const [selfGenerationEpoch, setSelfGenerationEpoch] = useState(0);
  const [inputsEpoch, setInputsEpoch] = useState(0);
  useEffect(() => setRefusedSelfGeneration(new Set()), [selfGenerationEpoch]);
  // The release parameters the inputs default to (D2): never a constant here.
  const [reference, setReference] = useState<ReferenceState>({ status: "loading" });

  // Preview
  const [preview, setPreview] = useState<ActivityCalculationSnapshot | null>(null);
  // The preview on screen NOW, for a save's answer that arrives after the form moved on.
  const previewRef = useRef<ActivityCalculationSnapshot | null>(null);
  useEffect(() => {
    previewRef.current = preview;
  }, [preview]);
  // Bumped when a save asks for a fresh preview (`savedCalculationEffect`).
  const [gasEditorOpen, setGasEditorOpen] = useState(false);
  const [previewNonce, setPreviewNonce] = useState(0);
  // The failed call itself, not its sentence: the sentence is chosen at render,
  // so a language switch re-words a refusal already on screen (independent
  // review P3-3).
  const [previewError, setPreviewError] = useState<unknown>(null);
  const [previewing, setPreviewing] = useState(false);

  // Anomaly (VAR §4): server flags a value that deviates >±50% from the
  // baseline; a variance comment is then mandatory before submit.
  // The whole verdict, not just its flag: a screen holding only the boolean
  // cannot tell "checked and clean" from "never checked", which is the entire
  // point of WP21. `anomalyFlag` stays derived so the submit gate and the save
  // toast below read exactly as they did.
  const [verdict, setVerdict] = useState<AnomalyVerdictFields>({
    anomalyFlag: false,
    anomalyBaselinePriorCount: null,
    anomalyBaselineTCo2e: null,
  });
  const anomalyFlag = verdict.anomalyFlag;
  const [varianceReason, setVarianceReason] = useState("");

  // Records + saving. The subsidiary's loaded pages (LP4-05 PR C), newest
  // first; each row says whether its own period is locked.
  const [records, setRecords] = useState<ActivityRecordPageItemDTO[]>([]);
  const [recordsCursor, setRecordsCursor] = useState<string | null>(null);
  const [recordsTotal, setRecordsTotal] = useState<number | null>(null);
  // Every record of a subsidiary, whatever the table's filters narrow it to:
  // the count on the control at the top (BUG-15), kept with the subsidiary it
  // was read for. It is read apart from the table's rows and never holds them
  // back; null while it is not known.
  const [entriesTotal, setEntriesTotal] = useState<{ subsidiaryId: string; total: number } | null>(null);
  const [recordsLoading, setRecordsLoading] = useState(false);
  const [recordsLoadingMore, setRecordsLoadingMore] = useState(false);
  // A slower answer for an earlier subsidiary must not land over a newer one.
  const recordsSeq = useRef(0);
  // The subsidiary whose records the list shows (set as a switch starts its load).
  const shownSubsidiary = useRef("");
  // Which subsidiary the rows in `records` actually belong to. `records.length`
  // cannot answer that: an empty list means both "not fetched yet" and "fetched,
  // none exist", and the deep-link effect below has to tell those apart.
  const [recordsFetchedFor, setRecordsFetchedFor] = useState<string | null>(null);
  // The records table's filters (BUG-R2-05), kept per subsidiary; the year
  // follows the form's reporting year until the user picks one.
  const [recordsFilterState, setRecordsFilterState] = useState(() => blankRecordsFilter(""));
  // The reporting entity the loaded record belongs to. Kept so that moving the
  // form off that tuple can stop targeting it — see the effect below.
  const [editingTuple, setEditingTuple] = useState<{
    subsidiaryId: string;
    category: string;
    reportingYear: number;
    reportingPeriod: ReportingPeriod;
    periodValue: string;
    locationId: string;
    /** The opened record's own activity type, null when it names none. */
    activityType: string | null;
    /** Whether the opened record's own snapshot carries a figure. */
    calculated: boolean;
  } | null>(null);
  // What the deep link asked for, kept so the records effect below can act on it
  // once they arrive. A ref, not state: it must fire exactly once, and it is not
  // rendered.
  /**
   * A deep link from the dashboard. The matrix cell can only say "this category,
   * this year"; the WP17 invoice grid also names the SITE and the MONTH, which
   * is exactly the ambiguity the resolver below has to give up on otherwise.
   */
  const deepLink = useRef<{
    category: string;
    year: number;
    locationId?: string;
    period?: ReportingPeriod;
    periodValue?: string;
  } | null>(null);
  const deepLinkHandled = useRef(false);
  const [subsLoading, setSubsLoading] = useState(true);
  // The vault and edit guards share the record as opened or last saved.
  const [editingRecord, setEditingRecord] = useState<ActivityRecordDTO | null>(null);
  const editingId = editingRecord?.id ?? null;
  // The open record's `updatedAt` as this form read or last saved it, sent as
  // `seenUpdatedAt` with every edit: a record changed elsewhere since is
  // refused as `record_changed` rather than overwritten (self-gen-model review).
  const editingVersion = editingRecord?.updatedAt ?? null;
  const editingCreatedBy = editingRecord?.createdBy ?? null;
  const canSubmit = canSubmitEntry(user, editingId, editingCreatedBy);
  // Edit mode (BUG-R2-03): entered only by the Edit action. In it, a change of
  // category, type, year, period or location re-files the SAME record, and the
  // band says so before the save; outside it, the moved-off guard below starts
  // a new record as it always has.
  const [editMode, setEditMode] = useState(false);
  // The open record's files while in Edit mode, for the band's evidence part.
  const [editFiles, setEditFiles] = useState<{ id: string; fileName: string }[]>([]);
  // The files the user chose to remove on a type, year, period or location
  // change; and the confirmation a category change needs (owner decision D1).
  const [removedFiles, setRemovedFiles] = useState<ReadonlySet<string>>(() => new Set());
  const [confirmRemoveAll, setConfirmRemoveAll] = useState(false);
  // False while the open record's files are being read: Save waits, so the
  // band never shows "no files" for a record that has some.
  const [editFilesReady, setEditFilesReady] = useState(false);
  // Bumped to read the open record's files again for the band: Edit chosen
  // (again), a file added or removed in the vault, a refusal naming files.
  // Its own counter, not `evidenceVersion`, which remounts the vault.
  const [editFilesVersion, setEditFilesVersion] = useState(0);
  // Set while the form holds a copy of a voided record: a subsidiary switch
  // then keeps the copied values and clears only the location.
  const [copying, setCopying] = useState(false);
  // The copied record's category and type (ng-kwh-engine): while the copy is
  // still on them, its own unit stays listed, as an opened record's does, so a
  // kWh bill is not narrowed to Sm³ and its quantity cleared.
  // Keyed on the geography the source was priced under too: a copy moved to
  // the other side of the TR rules is narrowed like a new record (qa-auditor).
  const [copyTuple, setCopyTuple] = useState<CopySource | null>(null);
  // The opened or copied record's own unit (ng-kwh-engine review): listed while
  // the form is on the record's own type, so a unit picked by mistake can be
  // undone, whatever the TR rules offer a new record.
  const [ownUnit, setOwnUnit] = useState<string | null>(null);
  // ...and its stored calorific basis, restored when that unit is picked again (third review).
  const [ownBasis, setOwnBasis] = useState<CvBasis | null>(null);
  // The submitted record whose recall waits for the user's confirmation.
  const [recallTarget, setRecallTarget] = useState<ActivityRecordPageItemDTO | null>(null);
  /** The fuel package whose sheet is open: its records are changed with it (fuel-batch-review). */
  const [openPackage, setOpenPackage] = useState<string | null>(null);
  const [recalling, setRecalling] = useState(false);
  // Which action the form currently belongs to (owner review P2): a Cancel or
  // Copy answer that arrives after the user opened something else is dropped.
  const formSessions = useRef(createFormSessions()).current;
  // Files chosen on a record not saved yet (BUG-R2-05). The evidence API needs
  // a record id, so they wait in the browser for the save that creates the
  // record, and are uploaded to that record only. They belong to the form
  // session they were chosen in: every new session drops them.
  const [heldFiles, setHeldFiles] = useState<File[]>([]);
  // Files that did not upload after that save, and the record they were for.
  // The vault lists them with Retry only while that record is the one open.
  const [failedUploads, setFailedUploads] = useState<{ recordId: string; files: File[] } | null>(null);
  /** Begin a form session: the form has a new subject, so held files go. */
  function beginFormSession(): number {
    gasOnItsWay.current = null;
    setPendingGroup(null);
    setFormBaseline(null);
    setAmountBaseline(null);
    setHeldFiles([]);
    setFailedUploads(null);
    return formSessions.begin();
  }
  const [saving, setSaving] = useState<null | "draft" | "submit">(null);
  const [formBaseline, setFormBaseline] = useState<string | null>(null);
  const [amountBaseline, setAmountBaseline] = useState<string | null>(null);
  const formValues = JSON.stringify([subsidiaryId, locationId, reportingYear, reportingPeriod, periodValue,
    category, activityType, activityUnit, fuelPair, gasInputs, equipment, selfGeneration, context, varianceReason]);
  useDashboardDirtyForm((formBaseline !== null && formValues !== formBaseline) || (amountBaseline !== null && amountBaseline !== activityValue) || heldFiles.length > 0);
  function rememberFormBeforeEdit() {
    setFormBaseline(previous => previous ?? formValues);
  }


  const selectedSubsidiary = useMemo(
    () => subsidiaries.find((s) => s.id === subsidiaryId) ?? null,
    [subsidiaries, subsidiaryId],
  );

  // A retired location is offered to no new record (phase3-round2 PR2,
  // "Retire with history"); an opened record keeps its own listed.
  // The locations of a retired company go with it (the API omits them for entry).
  const availableLocations = useMemo(() => {
    const own = locations.filter((l) => l.subsidiaryId === subsidiaryId);
    if (!editingId && selectedSubsidiary && isRetired(selectedSubsidiary)) return [];
    return entryNodes(own, editingId ? locationId : null);
  }, [locations, subsidiaryId, editingId, locationId, selectedSubsidiary]);
  const selectedLocation = useMemo(
    () => availableLocations.find((l) => l.id === locationId) ?? null,
    [availableLocations, locationId],
  );
  // A location kept from the last entry and closed since: named, never carried on unseen.
  const locationClosed =
    editingId === null && locationId !== "" && selectedLocation === null && locations.some((l) => l.id === locationId);
  // The location (when chosen) drives the factor geography; else the subsidiary.
  const effectiveGeography =
    selectedLocation?.geographyCode ?? selectedSubsidiary?.geographyCode ?? null;

  // What the form offers a new record, by the TR rules where they apply
  // (LP4-02 PR4, D11); an opened record keeps its own type and unit listed,
  // so its select never goes blank.
  const typesForForm = useCallback((category: Category) => {
    const offered = offeredActivityTypes(category, effectiveGeography);
    const own = editingTuple?.category === category ? editingTuple.activityType : null;
    if (!own || offered.some((type) => type.value === own)) return offered;
    const spec = CATEGORY_ACTIVITY_TYPES[category]?.types.find((type) => type.value === own);
    return spec ? [...offered, spec] : offered;
  }, [effectiveGeography, editingTuple]);
  const activityTypes = useMemo(() => typesForForm(category), [typesForForm, category]);
  const isTypedCategory = activityTypes.length > 0;
  // An opened record still on its own category and type keeps its own unit
  // listed; once its type is changed it is narrowed like a new record, so a
  // vehicle mode's litres never stay on marine gas oil or the reverse.
  const onOwnType =
    (editingId !== null &&
      editingTuple?.category === category &&
      (editingTuple.activityType ?? "") === activityType) ||
    (copying && copyKeepsOwnUnit(copyTuple, category, activityType, effectiveGeography));
  const trRules = effectiveGeography !== null && usesTrCalculationRules(effectiveGeography);
  const pairUi = showsFuelPair({ category, trRules, pairOrigin, pairLegacy });
  const canSwitchReporterCompany = user?.selectedMembership === "central_reporter" && !editingId && !copying;
  const [entryDeclaration, setEntryDeclaration] = useState<BoundaryDeclarationDTO | null>(null);
  const [eligible, setEligible] = useState<{ key: string; result: EntryCategoriesDTO } | null>(null);
  const [failedEligibility, setFailedEligibility] = useState<string | null>(null);
  const [eligibilityAttempt, setEligibilityAttempt] = useState(0);
  const eligibilityKey = user && mayAuthorRecords(user) && subsidiaryId
    ? JSON.stringify([user.id, user.organisationId, user.selectedMembership, subsidiaryId, reportingYear, user.access, user.closedCategories]) : null;
  useEffect(() => {
    let active = true;
    setEligible(null);
    setPendingGroup(null);
    setFailedEligibility(null);
    if (eligibilityKey) {
      api.entryCategories(subsidiaryId, reportingYear).then(result => {
        if (active) setEligible({ key: eligibilityKey, result });
      }).catch(error => { if (active) { setFailedEligibility(eligibilityKey); stableErrorToast(error); } });
    }
    return () => { active = false; };
  }, [eligibilityKey, eligibilityAttempt, subsidiaryId, reportingYear, stableErrorToast]);
  const pairCategories = eligible?.key === eligibilityKey ? eligible?.result.categories ?? [] : [];
  useEffect(() => {
    let active = true;
    setEntryDeclaration(null);
    if (eligibilityKey && user?.role === "masterkey" && category === "Fugitive Gas") {
      api.currentDeclaration(reportingYear).then(result => { if (active) setEntryDeclaration(result); })
        .catch(error => { if (active) stableErrorToast(error); });
    }
    return () => { active = false; };
  }, [eligibilityKey, user?.role, category, reportingYear, stableErrorToast]);

  const chosenTarget = pairUi ? pairTarget(fuelPair) : null;
  // A TR mobile record's units follow its type: litres for a vehicle mode,
  // kg or tonnes for marine gas oil (UAT2 BUG-R2-11).
  const unitOptions = useMemo(() => {
    // A fuel and usage pair is priced in its own units only; none is converted (D6).
    const offered = chosenTarget
      ? chosenTarget.units
          .map((unit) => unitsForCategory(chosenTarget.category).find((u) => u.value === unit))
          .filter((u): u is NonNullable<typeof u> => u !== undefined)
      : unitsForRecord(category, effectiveGeography, activityType, gasRule ?? undefined);
    if (!onOwnType) return offered;
    const kept = [ownUnit, activityUnit]
      .filter((unit): unit is string => unit !== null && !offered.some((u) => u.value === unit))
      .filter((unit, index, all) => all.indexOf(unit) === index)
      // std m³ is in no category's list: the rule alone offers it.
      .map((unit) => [...unitsForCategory(category), ...unitsForRecord(category, effectiveGeography, activityType, "v3.1")].find((u) => u.value === unit))
      .filter((u): u is NonNullable<typeof u> => u !== undefined);
    return [...offered, ...kept];
  }, [category, effectiveGeography, activityType, onOwnType, activityUnit, ownUnit, chosenTarget, gasRule]);
  const marineGasOil = category === "Mobile Combustion" && activityType === MARINE_GAS_OIL_ACTIVITY_TYPE;
  const inputMode = recordInputMode(category, effectiveGeography, activityUnit);
  const refrigerantMode = inputMode === "refrigerant";
  // Türkiye natural gas under specification v3.1. A failed read leaves the
  // former form on screen, unless the record holds inputs that form would drop.
  const trGas = isTrNaturalGas(category, effectiveGeography);
  const gasV31 = trGas && gasRule === "v3.1";
  // Activity is a non-negative JSON number (D15). A true zero is valid.
  // Above ACTIVITY_VALUE_MAX the form shows a localised error before
  // preview or save would return `activity_value_too_large` (LP4-04).
  const valueCheck = checkActivityParse(activity.parsed);
  const gasTypedEntry = () =>
    gasTypedToConfirm({ value: valueCheck.ok ? valueCheck.value : null, unit: activityUnit, inputs: gasInputs, refused: refusedGasInputs });
  /** The gas entry with two readings under v3.1: what the form holds first, then what the record stores. */
  const gasEntryAsked = () => (gasFormer === "edited" ? gasTypedEntry() : gasFormer) ?? gasEntryToConfirm(storedGas, "v3.1");
  const gasToConfirm = gasV31 ? gasEntryAsked() : null;
  const gasUnitPending = gasToConfirm !== null && !gasUnitChosen;
  // The rule as read for the record on screen. The fields follow the last known
  // rule meanwhile, but only this one lets a save through.
  const gasRuleNow = gasRuleReadIn === referenceAttempt ? gasRule : null;
  // The Fire Suppression list's "Other gas" item (UAT round 4, BUG-12): never
  // an activity type. While it is chosen nothing is previewed, saved or sent.
  const otherGasChosen = offersOtherGas(category) && activityType === OTHER_GAS;
  const vehicleModes = category === "Mobile Combustion" && effectiveGeography !== null && usesTrCalculationRules(effectiveGeography);

  /**
   * Set while an OPEN record's location has been changed but not yet saved —
   * i.e. the next save re-attributes it rather than creating anything (WP18).
   *
   * Built as one finished sentence rather than as JSX with `{expr}` on its own
   * line, which drops the separating space (that bug shipped twice in WP17).
   */
  const movingTo = useMemo(() => {
    // The open record's OWN snapshot decides whether a factor is being
    // recalculated — not its category, which only says one is permitted to be
    // absent. Kept with the opened record, not looked up in the loaded pages:
    // a record opened by a deep link or from a later page need not be in them.
    return describeMove(
      editingId ? editingTuple : null,
      { locationId },
      new Map(availableLocations.map((l) => [l.id, l.name])),
      editingTuple?.calculated ?? true,
      { t, locale },
    );
  }, [editingId, editingTuple, locationId, availableLocations, t, locale]);

  // --- Edit mode (BUG-R2-03) ---------------------------------------------------
  // The record as stored and the form as it stands, in the band's terms.
  const editOriginal: EditIdentity | null = editMode && editingId && editingTuple ? editingTuple : null;
  const editForm: EditIdentity = {
    category,
    activityType: activityType || null,
    reportingYear,
    reportingPeriod,
    periodValue,
    locationId,
  };
  const editLines = useMemo(() => {
    if (!editOriginal) return [];
    const names = new Map(availableLocations.map((l) => [l.id, l.name]));
    return describeEdit(
      editOriginal,
      editForm,
      {
        category: (c) => tCategories(c as Category),
        activityType: (c, value) =>
          CATEGORY_ACTIVITY_TYPES[c as Category]?.types.some((type) => type.value === value)
            ? t(`activityTypes.${value}` as ActivityTypeKey)
            : value,
        period: (value) => recordWords.period(value),
        location: (id) => (id ? (names.get(id) ?? t("move.anotherSite")) : t("move.wholeCompany")),
      },
      { t, locale },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `editForm` is rebuilt from these
  }, [editOriginal, category, activityType, reportingYear, reportingPeriod, periodValue, locationId, availableLocations, t, locale, recordWords]);
  const plan = editOriginal
    ? evidencePlan(editOriginal, editForm, editFiles.map((f) => f.id), removedFiles, confirmRemoveAll)
    : { mode: "none" as const, detachIds: [] as string[], needsConfirmation: false };
  // Save waits for the confirmation, and in Edit mode for the file list itself.
  const saveBlocked = plan.needsConfirmation || (editOriginal !== null && !editFilesReady);

  // A TR refrigerant record's quantity is its total installed capacity, the
  // sum of its lines (D7), and zero for a refill alone; the field shows it.
  const equipmentProblem = refrigerantMode ? equipmentIssue(equipment) : null;
  const numericValue = refrigerantMode ? equipmentTotal(equipment) : valueCheck.ok ? valueCheck.value : NaN;
  const quantityReady = refrigerantMode
    ? equipmentProblem === null && numericValue <= ACTIVITY_VALUE_MAX
    : Number.isFinite(numericValue) && numericValue >= 0;
  const referenceRows = reference.status === "ready" ? reference.data.parameters : [];
  const defaultNcv = referenceValue(referenceRows, "reference_ncv");
  const gasProblem = inputMode === "natural_gas" && !gasV31 ? gasInputsIssue(gasInputs, activityUnit, defaultNcv) : null;
  // A record with v3.1 inputs until that rule is read: the former form has no
  // field for them and a save would drop them, so nothing is shown or saved.
  const gasRuleNeeded = trGas && gasInputsAtRisk(gasRuleNow, gasInputs, activityUnit, storedGas);
  // The former gas fields are on screen: that rule was read last, or none could be.
  const formerGasShown =
    inputMode === "natural_gas" && !gasRuleNeeded && (gasRule === "v2.1" || (gasRule === null && reference.status === "failed"));
  // An open record moved to a site outside Türkiye would lose its meter
  // indexes and reading dates: the author clears them first (D-20261231-10).
  // The unit chosen meanwhile only hides the indexes, it does not clear them.
  const meterReadingAtRisk =
    editingId !== null && category === "Natural Gas" && effectiveGeography !== null && !trGas && holdsMeterReading(gasInputs);
  // A record with two readings moved there would be saved as one of them: its
  // question is answered at a site in Türkiye first (D-20261231-05). Only the
  // former rule, as read for this record, knows no such question.
  const gasQuestionAbroad =
    category === "Natural Gas" && effectiveGeography !== null && !trGas && !gasUnitChosen &&
    gasRuleNow !== "v2.1" && gasEntryAsked() !== null;
  // Asked for on save or submit, never before (specification v3.1): it holds
  // the preview, not the buttons.
  const factorMissing = gasV31 && correctionFactorMissing(gasInputs, activityUnit);
  const datesIssue = gasV31 ? readingDatesIssue(gasInputs, refusedGasInputs) : null;
  // What the form shows, previews and saves: a bill with no held basis reads as
  // gross, the figure a gas bill in Türkiye states (uat4-quick-fixes, BUG-11).
  // `gasInputs` keeps what the record stores or the author picked.
  const gasInEffect = gasInputsInEffect(gasInputs, inputMode);
  // What the form stands on, for a save that answers after the author went on.
  const gasForm = {
    category, activityUnit, locationId, inputMode, inTurkiye: trGas, v31: gasV31, asked: gasUnitPending,
    cvBasis: gasInEffect.cvBasis, quantityTyped: activity.text.trim() !== "",
  };
  const gasFormNow = useRef(gasForm);
  useEffect(() => {
    gasFormNow.current = gasForm;
  });
  const gasEnergyProblem = gasEnergyIssue(gasInEffect, inputMode);
  // Only the fields on screen: the correction factor's field is gone in Sm³.
  const gasRefused =
    inputMode === "natural_gas" &&
    [...refusedGasInputs.keys()].some((field) =>
      gasV31
        ? (gasFieldsOf(activityUnit) as readonly string[]).includes(field)
        : field === "ncv" || field === "billedGcv" || (field === "volumeCorrectionFactor" && activityUnit === "cubic_metres"),
    );
  const recordParameters: RecordParameters | null =
    inputMode === "natural_gas" || inputMode === "natural_gas_energy"
      ? gasV31
        ? gasRecordParameters(gasInEffect, activityUnit)
        : gasParameters(gasInEffect, activityUnit, defaultNcv)
      : refrigerantMode && equipmentProblem === null
        ? equipmentParameters(equipment)
        : selfGenerationBlock(category, selfGeneration);
  // The section's block, held back while incomplete or out of bounds (design 4),
  // and the energy balance it implies, which only warns (D6).
  const selfGenerationProblem = selfGenerationFormIssue(category, selfGeneration, refusedSelfGeneration.size > 0);
  const selfGenerationEnergyBalance = selfGenerationBalance(
    valueCheck.ok ? valueCheck.value : null,
    activityUnit,
    selfGenerationBlock(category, selfGeneration),
  );
  // One string for the preview's dependencies: a new object each render is not a change.
  // An index or a reading date is never priced, so typing one asks for no preview.
  const previewParameters = gasV31 && inputMode !== null ? gasPricedParameters(gasInEffect, activityUnit) : recordParameters;
  const parametersKey = JSON.stringify(previewParameters);
  // Mirrors the API's `activity_type_required`: a typed category's record
  // names its activity type — unless it is a record written before LP3-03,
  // opened for editing and left untyped in its own category, the one untyped
  // record such a category may hold.
  const keepsLegacyUntyped =
    !!editingId &&
    editingTuple?.activityType === null &&
    editingTuple.category === category &&
    activityType === "";
  const activityTypeChosen = !isTypedCategory || activityType !== "" || keepsLegacyUntyped;
  // The geography a record is priced under (ng-kwh-engine reviews): its site's
  // when it names one, never the subsidiary's in its place. A site the page has
  // not loaded (created after it opened) holds the preview and the save until
  // it is read, so no figure is priced, or cleared, under the wrong geography.
  const geographyKnown =
    effectiveGeography !== null && (locationId === "" || selectedLocation !== null);
  const keepsHistoricCategory = editingId && eligible?.key === eligibilityKey &&
    editingTuple?.category === category && editingTuple.subsidiaryId === subsidiaryId &&
    editingTuple.reportingYear === reportingYear && offeredCategories(user, subsidiaryId).includes(category);
  const categoryChoice = categoryGate(
    user, subsidiaryId, linkedCategory ?? (editingId || copying ? category : null), category,
    keepsHistoricCategory && !pairCategories.includes(category) ? [...pairCategories, category] : pairCategories,
  );
  const closedHere = closedCategories(user, subsidiaryId);
  const categoryOpen = categoryChoice.kind === "open" && categoryChoice.categories.includes(category);
  const leafSelected = pendingGroup === null && categoryOpen;
  // What a save needs but the correction factor, which it asks for itself.
  const maySave =
    leafSelected && eligible?.key === eligibilityKey &&
    geographyKnown &&
    !!selectedSubsidiary &&
    !!category &&
    !!activityUnit &&
    activityTypeChosen &&
    quantityReady &&
    gasProblem === null &&
    gasEnergyProblem === null &&
    !gasRefused &&
    selfGenerationProblem === null &&
    !gasUnitPending &&
    // Until the rule is known, a gas volume's fields are not on screen.
    !(inputMode === "natural_gas" && gasRuleNow === null && reference.status !== "failed") &&
    !gasRuleNeeded &&
    !meterReadingAtRisk &&
    !gasQuestionAbroad &&
    !otherGasChosen;
  const hasValidInput = maySave && !factorMissing;
  // Specification v3.1's two figures to hold against the invoice, by the engine's own arithmetic.
  const referenceGcv = referenceValue(referenceRows, "reference_gcv");
  const grossKwhPerSm3 = reference.status === "ready" ? (reference.data.naturalGas?.grossKwhPerSm3 ?? null) : null;
  const gasComparison =
    gasV31 && gasFieldsOf(activityUnit).length > 0 && valueCheck.ok && referenceGcv !== null && grossKwhPerSm3 !== null
      ? naturalGasQuantities(
          { value: valueCheck.value, unit: activityUnit, parameters: gasPricedParameters(gasInputs, activityUnit) },
          { gcvKcalPerSm3: referenceGcv, grossKwhPerSm3 },
        )
      : null;

  const contextSet = contextFieldSet(category);

  // --- Data loading ---------------------------------------------------------

  /**
   * Keep the record list's evidence count in step with the vault.
   *
   * `evidenceCount` is a read-time snapshot from the list endpoint, and the
   * checkbox on Previous submissions reads it — so without this, attaching the
   * invoice an Electricity draft is waiting for leaves the row still saying
   * "Needs an evidence file", with no checkbox, until something else happens to
   * refetch. That is the one category the feature most needs to work on.
   *
   * `useCallback`, and not an inline arrow: `EvidenceVault.refresh` lists this
   * among its dependencies and an effect calls it, so a handler with a new
   * identity every render would refetch the vault forever. Patching the one row
   * rather than refetching the list keeps it to no requests at all.
   */
  // Bumped when one file was attached to several records from the list, so the
  // open record's vault — keyed on it — refetches the file it may just have
  // gained.
  const [evidenceVersion, setEvidenceVersion] = useState(0);

  // The refrigerant shortcut (UAT round 2, K5 option A): with a saved
  // refrigerant record open, the year's gas records of its subsidiary are read
  // on their own, whatever the records table is filtered to, so the shortcut
  // is offered exactly when two or more of them can take a file.
  const tEvidence = useTranslations("evidence");
  const [yearGases, setYearGases] = useState<ActivityRecordPageItemDTO[] | null>(null);
  const [yearGasesVersion, setYearGasesVersion] = useState(0);
  useEffect(() => {
    if (!editingId || !isCapacityMethodCategory(category) || !subsidiaryId) {
      setYearGases(null);
      return;
    }
    let live = true;
    readYearGases(subsidiaryId, reportingYear, category)
      .then((items) => live && setYearGases(items))
      // Advisory: without the list the shortcut is simply not offered.
      .catch(() => live && setYearGases(null));
    return () => {
      live = false;
    };
  }, [editingId, category, subsidiaryId, reportingYear, evidenceVersion, yearGasesVersion]);
  const gasShortcut = useMemo(() => {
    if (!yearGases) return null;
    const { attachableIds } = attachableRecords(yearGases, user, { t: tEvidence, locale, words: recordWords });
    return refrigerantShortcut(yearGases, attachableIds, reportingYear, category);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the copy follows `locale`/`recordWords`
  }, [yearGases, user, locale, recordWords, reportingYear, category]);
  const [attachRequest, setAttachRequest] = useState<AttachRequest | null>(null);
  // The query the rows on screen answer (set with them), so a request is
  // applied to the list it asked for, never to the one still showing.
  const [recordsFetchedQuery, setRecordsFetchedQuery] = useState<string | null>(null);
  // A request is for one subsidiary's table: switching drops it, so a remounted
  // table never opens its attach step for the previous subsidiary's records.
  useEffect(() => setAttachRequest(null), [subsidiaryId]);

  // The open record's files, read when Edit mode starts and after its vault
  // changes, so the band names what a category change would remove.
  useEffect(() => {
    if (!editMode || !editingId) return;
    let cancelled = false;
    setEditFilesReady(false);
    void (async () => {
      try {
        const files: { id: string; fileName: string }[] = [];
        let cursor: string | undefined;
        do {
          const page = await api.listEvidencePage(editingId, { limit: 100, ...(cursor ? { cursor } : {}) });
          files.push(...page.items.map((f) => ({ id: f.id, fileName: f.fileName })));
          cursor = page.nextCursor ?? undefined;
        } while (cursor && !cancelled);
        if (!cancelled) {
          setEditFiles(files);
          setEditFilesReady(true);
        }
      } catch (e) {
        if (!cancelled) stableErrorToast(e);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [editMode, editingId, evidenceVersion, editFilesVersion, stableErrorToast]);

  // A confirmation is for the files and the category on screen when it was
  // given: a new category, or a file list read again, asks again.
  useEffect(() => setConfirmRemoveAll(false), [category, editFiles]);

  const handleEvidenceCountChange = useCallback(
    (count: number) => {
      setRecords((rows) =>
        rows.map((r) => (r.id === editingId ? { ...r, evidenceCount: count } : r)),
      );
      // The refrigerant shortcut ticks only records with no file: a file added
      // to, or removed from, the open record changes what it ticks.
      setYearGases((rows) =>
        rows ? rows.map((r) => (r.id === editingId ? { ...r, evidenceCount: count } : r)) : rows,
      );
      // ...and the year is read again: a read still running began before the
      // change and would write the old count back over this one.
      setYearGasesVersion((v) => v + 1);
      // The band lists the record's files in Edit mode: a file added or
      // removed in the vault is read again there too.
      setEditFilesVersion((v) => v + 1);
    },
    [editingId],
  );

  // The filters in force, and the API query they make. The record reads are
  // stable callbacks, so they read the query from a ref kept current by an
  // effect declared before the one that refetches on a change.
  const recordsFilter = resolveRecordsFilter(recordsFilterState, subsidiaryId, reportingYear);
  const recordsQueryKey = JSON.stringify(recordsQuery(recordsFilter));
  const recordsQueryRef = useRef<Omit<ActivityRecordPageFilters, "subsidiaryId">>({});
  useEffect(() => {
    recordsQueryRef.current = JSON.parse(recordsQueryKey) as Omit<ActivityRecordPageFilters, "subsidiaryId">;
  }, [recordsQueryKey]);
  // Another subsidiary starts with no filters, A -> B -> A included (QA P2).
  useEffect(() => {
    setRecordsFilterState((state) => (state.subsidiaryId === subsidiaryId ? state : blankRecordsFilter(subsidiaryId)));
  }, [subsidiaryId]);
  const changeRecordsFilter = (change: Partial<RecordsFilter>) =>
    setRecordsFilterState((state) => pickRecordsFilter(state, subsidiaryId, change));

  /** The refrigerant shortcut: filter the table to the year's gas records, then open its attach step. */
  function startShareWithYear() {
    if (!gasShortcut?.offered) return;
    const preselect = gasShortcut.preselect;
    const change = { year: reportingYear, category, status: "all" } as const;
    changeRecordsFilter(change);
    setAttachRequest((prev) => ({
      nonce: (prev?.nonce ?? 0) + 1,
      queryKey: JSON.stringify(recordsQuery(change)),
      preselect,
    }));
  }

  /**
   * The subsidiary's first page and its record count — after every write, which
   * starts the cursor chain over (LP4-05's contract). A locked period refuses
   * every write, so each row carries `periodLocked`: without it the form would
   * open a record it cannot save, and the failure would surface only after the
   * user had typed.
   */
  const refreshRecords = useCallback(async (subId: string) => {
    // A refresh asked for by a write that settled after the user picked another
    // subsidiary is for a list no longer on screen: it never replaces the
    // current one (the review queue's Codex P2-2, the same race here).
    if (subId !== shownSubsidiary.current) return;
    const mine = ++recordsSeq.current;
    if (!subId) {
      setRecords([]);
      setRecordsCursor(null);
      setRecordsTotal(null);
      setEntriesTotal(null);
      setRecordsFetchedFor(null);
      return;
    }
    setRecordsLoading(true);
    try {
      const filters: ActivityRecordPageFilters = { subsidiaryId: subId, ...recordsQueryRef.current };
      // The table's own count is the subsidiary's when no filter narrows it.
      // Otherwise the subsidiary's whole count is asked on its own: a count
      // over every year may take longer than one filtered page, and the rows
      // must not wait for it (review of 3ebe20d5).
      const narrowed = Object.keys(recordsQueryRef.current).length > 0;
      if (narrowed) {
        void api.activityRecordMetadata({ subsidiaryId: subId }).then(
          (all) => {
            if (mine === recordsSeq.current) setEntriesTotal({ subsidiaryId: subId, total: all.total });
          },
          // Refused or failed: the control shows no count and still leads to the table.
          () => {
            if (mine === recordsSeq.current) setEntriesTotal(null);
          },
        );
      }
      const [page, meta] = await Promise.all([
        api.listActivityRecordPage(filters),
        // Any refusal of the count (422 query_too_broad, a quota, an outage) shows
        // it as unknown; the list itself still loads (K7).
        api.activityRecordMetadata(filters).catch(() => null),
      ]);
      if (mine !== recordsSeq.current) return;
      setRecords(page.items);
      setRecordsCursor(page.nextCursor);
      setRecordsTotal(meta?.total ?? null);
      if (!narrowed) setEntriesTotal(meta ? { subsidiaryId: subId, total: meta.total } : null);
      setRecordsFetchedFor(subId);
      // Which query these rows answer: the refrigerant shortcut waits for its own.
      setRecordsFetchedQuery(JSON.stringify(recordsQueryRef.current));
    } catch (e) {
      if (mine !== recordsSeq.current) return;
      // Cleared, not kept. Leaving the previous subsidiary's rows on screen
      // under the new subsidiary's header is bad enough while they are only
      // openable; with checkboxes beside them it is an irreversible action
      // offered against records the screen no longer claims to be showing.
      setRecords([]);
      setRecordsCursor(null);
      setRecordsTotal(null);
      setRecordsFetchedFor(null);
      stableErrorToast(e);
    } finally {
      if (mine === recordsSeq.current) setRecordsLoading(false);
    }
  }, []);

  async function loadMoreRecords() {
    if (!subsidiaryId || !recordsCursor) return;
    const mine = recordsSeq.current;
    setRecordsLoadingMore(true);
    try {
      const page = await api.listActivityRecordPage({
        subsidiaryId,
        ...recordsQueryRef.current,
        cursor: recordsCursor,
      });
      if (mine !== recordsSeq.current) return;
      setRecords((rows) => appendById(rows, page.items));
      setRecordsCursor(page.nextCursor);
    } catch (e) {
      if (mine !== recordsSeq.current) return;
      errorToast(e);
      // A cursor refused after a deployment: start the list again.
      if (e instanceof ApiError && e.status === 400) void refreshRecords(subsidiaryId);
    } finally {
      setRecordsLoadingMore(false);
    }
  }

  const sealDates = useReleaseSealDates();

  useEffect(() => {
    let live = true;
    api
      .me()
      .then(account => { if (live) setUser(account); })
      .catch((e) => { if (live) stableErrorToast(e); });

    (async () => {
      setSubsLoading(true);
      try {
        const [all, locs] = await Promise.all([
          api.listSubsidiaries(),
          // Retired locations too: an opened record on one resolves its own
          // (and its geography); `availableLocations` offers them to no new record.
          api.listLocations(undefined, { includeRetired: true }),
        ]);
        if (!live) return;
        // Only the nodes that hold records (inc26-group-tree): no associate,
        // no sector group.
        // A deep link, the default and a copy resolve from this list too, so a
        // link to a closed node opens nothing selected — never the node behind
        // an empty picker (owner review of WP7, P2).
        // Under the central reporter membership, the grant's companies alone
        // (phase3 design D8), and their locations with them.
        // The full list stays for names; a retired company is never the
        // default, a link's target or a copy's (phase3-round2 PR2).
        const known = grantCompaniesInView(companiesInView(entryCompanies(all), viewedId), user ?? gateAccount);
        const list = entryNodes(known);
        setSubsidiaries(known);
        setLocations(locs);

        // Deep link (tracking matrix → here). Validated against what this user
        // can actually see: an id outside the accessible set would leave the
        // Radix Select bound to a value with no matching item, i.e. a silently
        // blank control rather than an error.
        // A link's year is read exactly as written (LP3-02 N1). An invalid one
        // refuses the whole link, visibly: falling back to the default year
        // would open the form — and its "records already exist" check — on a
        // year the link never named.
        if (searchParams.getAll("from").includes("dashboard-completeness")) {
          const target = parseDashboardEntry(new URLSearchParams(searchParams.toString()));
          const refuse = () => toast.error(invalidEntry);
          if (
            !target ||
            !list.some((s) => s.id === target.subsidiaryId) ||
            (target.locationId &&
              !entryNodes(locs).some(
                (l) => l.id === target.locationId && l.subsidiaryId === target.subsidiaryId,
              ))
          ) {
            refuse();
            return;
          }
          const { subsidiaryId: id, year, category: source, activityType: subtype } = target;
          const geography =
            locs.find((site) => site.id === target.locationId)?.geographyCode ??
            list.find((company) => company.id === id)?.geographyCode ??
            null;
          if (
            !target.recordId &&
            subtype &&
            source !== "Fugitive Gas" &&
            !offeredActivityTypes(source, geography).some((type) => type.value === subtype)
          ) {
            refuse();
            return;
          }
          const eligible = await api.entryCategories(id, year);
          if (!live || !stillCurrent()) return;
          if (
            eligible.subsidiaryId !== id ||
            eligible.reportingYear !== year ||
            !eligible.categories.includes(source) ||
            !offeredCategories(user ?? gateAccount, id).includes(source) ||
            closedCategories(user ?? gateAccount, id).includes(source)
          ) {
            refuse();
            return;
          }
          const rec = target.recordId ? await api.getActivityRecord(target.recordId) : null;
          if (!live || !stillCurrent()) return;
          if (rec && !matchesDashboardRecord(target, rec)) {
            refuse();
            return;
          }
          const locks = await api.listPeriodLockPage({
            subsidiaryId: id,
            year,
            period: rec?.reportingPeriod ?? target.period,
            periodValue: rec?.periodValue ?? target.periodValue,
          });
          if (!live || !stillCurrent()) return;
          if (locks.items.length) {
            refuse();
            return;
          }
          if (rec) {
            loadRecord({ ...rec, periodLocked: false });
            return;
          }
          setSubsidiaryId(id);
          setLinkedCategory(source);
          setCategory(source);
          resetInputs(null, null, source);
          setLocationId(target.locationId ?? "");
          setReportingYear(year);
          setReportingPeriod(target.period);
          setPeriodValue(target.periodValue);
          setActivityType(source === "Fugitive Gas" ? "" : (subtype ?? ""));
          if (subtype) openPair(source, subtype);
          return;
        }
        const yearParams = searchParams.getAll("year");
        const wantedYear =
          yearParams.length === 0 ? undefined
            : yearParams.length === 1 ? parseReportingYearParam(yearParams[0])
              : null;
        if (wantedYear === null) {
          toast.error(t("invalidLinkYear"));
          if (list[0]) setSubsidiaryId(list[0].id);
          return;
        }
        // "Copy to new draft" from another screen (BUG-R2-03): the voided
        // record's own values, read from the API, fill the form.
        const copyFrom = searchParams.get("copyFrom");
        if (copyFrom) {
          // Anything but a record id leaves the form on its default subsidiary.
          if (!(await startCopy(copyFrom)) && list[0]) setSubsidiaryId(list[0].id);
          return;
        }
        const wantedSub = searchParams.get("subsidiaryId");
        const wantedCategory = searchParams.get("category");

        if (wantedSub && !list.some((sub) => sub.id === wantedSub)) {
          // A link to a company the user cannot enter data for (closed to it,
          // or not theirs): nothing selected and nothing else of the link
          // applied — never another company's form filled with the link's
          // category, year and period (owner's fourth review of WP7, P2).
          toast.error(t("subsidiaryUnavailable"));
          return;
        }
        const resolvedSub =
          wantedSub && list.some((sub) => sub.id === wantedSub)
            ? wantedSub
            : (list[0]?.id ?? "");
        if (resolvedSub) setSubsidiaryId(resolvedSub);

        if (wantedCategory) {
          if ((CATEGORIES as readonly string[]).includes(wantedCategory)) {
            setLinkedCategory(wantedCategory as Category);
            setCategory(wantedCategory as Category);
            resetInputs(null, null, wantedCategory);
          } else {
            toast.error(t("unknownCategory", { category: wantedCategory }));
          }
        }
        if (wantedYear !== undefined) setReportingYear(wantedYear);
        // The invoice grid's extra coordinates, validated the same way as the
        // rest: an unknown location or a non-canonical month is dropped rather
        // than trusted, so a hand-edited URL cannot put the form somewhere it
        // could not otherwise reach.
        const wantedLocation = searchParams.get("locationId");
        const wantedPeriod = searchParams.get("period");
        const wantedPeriodValue = searchParams.get("periodValue");
        const validPeriod =
          wantedPeriod && (PERIODS as readonly string[]).includes(wantedPeriod)
            ? (wantedPeriod as ReportingPeriod)
            : undefined;
        // Canonicalised rather than matched exactly. A link carrying
        // `?periodValue=january` used to fail the membership test and drop the
        // period silently, landing the user on the wrong month with nothing
        // said; the server accepts and stores that spelling as `January`, so
        // the form should arrive there too.
        const validPeriodValue =
          validPeriod && wantedPeriodValue
            ? (canonicalPeriodValue(validPeriod, wantedPeriodValue) ?? undefined)
            : undefined;

        if (validPeriod) setReportingPeriod(validPeriod);
        if (validPeriodValue) setPeriodValue(validPeriodValue);
        // Validated against the locations this user can actually see, and
        // against the resolved subsidiary — the same reason the subsidiary id
        // is checked above: a Select bound to a value with no matching item
        // renders as a silently blank control rather than an error. Applied
        // here, with `locs` in hand, so the form is already pointed at the site
        // whose month the user clicked.
        const validLocation =
          wantedLocation &&
          locs.some((l) => l.id === wantedLocation && l.subsidiaryId === resolvedSub)
            ? wantedLocation
            : undefined;
        if (validLocation) setLocationId(validLocation);

        if (wantedCategory && (CATEGORIES as readonly string[]).includes(wantedCategory)) {
          deepLink.current = {
            category: wantedCategory,
            year: wantedYear ?? DEFAULT_REPORTING_YEAR,
            // The VALIDATED value, not the raw one. They diverged: the form
            // control used the checked value while the matcher below narrowed
            // on whatever the URL said, so a rejected foreign location silently
            // suppressed the "records already exist" notice and served a blank
            // form instead.
            ...(validLocation ? { locationId: validLocation } : {}),
            ...(validPeriod ? { period: validPeriod } : {}),
            ...(validPeriodValue ? { periodValue: validPeriodValue } : {}),
          };
        }
      } catch (e) {
        if (live) stableErrorToast(e);
      } finally {
        if (live) setSubsLoading(false);
      }
    })();
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A new subsidiary or new filters start the list over. Both change in one
  // render on a switch (the filters are per subsidiary), so this runs once.
  useEffect(() => {
    shownSubsidiary.current = subsidiaryId;
    void refreshRecords(subsidiaryId);
  }, [subsidiaryId, refreshRecords, recordsQueryKey]);

  /**
   * Resolve a deep link against what the subsidiary already has.
   *
   * A matrix cell says "this category, this year" and nothing about the period,
   * so the target is a set. One match is unambiguous and opens. Several is NOT
   * guessable — picking the first would silently open a period the user did not
   * ask for — so it says how many there are and leaves the form alone. None
   * means the cell was empty, which is the ordinary "enter it now" case.
   */
  useEffect(() => {
    const wanted = deepLink.current;
    if (!wanted || deepLinkHandled.current) return;
    // Wait for the rows that belong to THIS subsidiary; acting earlier reads an
    // empty list as "nothing exists" and burns the one shot this effect gets.
    if (recordsLoading || !subsidiaryId || recordsFetchedFor !== subsidiaryId) return;
    deepLinkHandled.current = true;

    // Asked of the server with exactly what the link named, never searched for
    // in the first page of the list (LP4-05's contract): the period value is
    // already canonical, so the coverage rule's case-insensitive match holds.
    // A grid slot names all four, so "several records exist" — the answer a
    // matrix cell has to settle for — stops being the outcome for the one
    // caller that knows precisely which record it means.
    const filters: ActivityRecordPageFilters = {
      subsidiaryId,
      category: wanted.category as Category,
      year: wanted.year,
      ...(wanted.locationId !== undefined ? { locationId: wanted.locationId } : {}),
      ...(wanted.period !== undefined ? { period: wanted.period } : {}),
      ...(wanted.period !== undefined && wanted.periodValue !== undefined ? { periodValue: wanted.periodValue } : {}),
    };
    // The subsidiary's list as it was when the link was resolved: a switch (or a
    // refresh) before the answer makes it another subsidiary's, never opened.
    const seq = recordsSeq.current;
    void (async () => {
      try {
        const page = await api.listActivityRecordPage({ ...filters, limit: 2 });
        if (seq !== recordsSeq.current) return;
        if (page.items.length === 1 && page.nextCursor === null) {
          loadRecord(page.items[0]);
        } else if (page.items.length > 1) {
          const meta = await api.activityRecordMetadata(filters).catch(() => null);
          toast.info(
            meta
              ? t("recordsExist", {
                  total: formatNumber(meta.total, locale),
                  category: tCategories(wanted.category as Category),
                  year: wanted.year,
                })
              : t("severalRecordsExist", { category: tCategories(wanted.category as Category), year: wanted.year }),
          );
        }
      } catch (e) {
        stableErrorToast(e);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recordsLoading, recordsFetchedFor, subsidiaryId]);

  // --- Live preview (debounced) --------------------------------------------

  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (debounceRef.current) clearTimeout(debounceRef.current);

    if (!hasValidInput || !selectedSubsidiary) {
      setPreview(null);
      setPreviewError(null);
      setPreviewing(false);
      return;
    }

    let active = true;
    setPreview(null);
    setPreviewing(true);
    debounceRef.current = setTimeout(async () => {
      try {
        const result = await api.previewCalculation({
          category,
          ...(isTypedCategory && activityType ? { activityType } : {}),
          geographyCode: effectiveGeography ?? selectedSubsidiary.geographyCode,
          reportingYear,
          value: numericValue,
          unit: activityUnit,
          reportingPeriod,
          parameters: previewParameters,
          // Its gas composition prices TR leakage (calc-engine-v2-1-conformance).
          subsidiaryId: selectedSubsidiary.id,
        });
        if (!active) return;
        setPreview(result);
        setPreviewError(null);
      } catch (e) {
        if (!active) return;
        setPreview(null);
        // Never a falsy state: `null` means "no error" to the card.
        setPreviewError(e ?? new Error("preview failed"));
      } finally {
        if (active) setPreviewing(false);
      }
    }, 400);

    return () => {
      active = false;
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    hasValidInput,
    category,
    activityType,
    reportingYear,
    reportingPeriod,
    numericValue,
    activityUnit,
    subsidiaryId,
    effectiveGeography,
    parametersKey,
    previewNonce,
  ]);

  // --- TR calculation inputs (LP4-02 PR4) ----------------------------------

  // The release parameters this record's inputs default to: the reference NCV
  // and a gas's leak rates come from the release in force, read through the
  // engine's own lookup, so the form never holds 8,250 or a rate itself (D2).
  const referenceGas = refrigerantMode && !otherGasChosen ? activityType : "";
  // A bill reads its FACTOR's release, the one its gross ratio comes from (ng-kwh-form).
  const referenceUnit = inputMode === "natural_gas_energy" ? activityUnit : "";
  useEffect(() => {
    // "Other gas" asks the API nothing (UAT round 4, BUG-12).
    // Türkiye gas in any unit: the answer also says which rule the form follows.
    if ((inputMode === null && !trGas) || effectiveGeography === null || otherGasChosen) return;
    let active = true;
    setReference({ status: "loading" });
    api
      .releaseParameters({
        category,
        ...(referenceGas ? { activityType: referenceGas } : {}),
        ...(referenceUnit ? { unit: referenceUnit } : {}),
        geographyCode: effectiveGeography,
        year: reportingYear,
      })
      .then((data) => {
        if (!active) return;
        setReference({ status: "ready", data });
        if (trGas) {
          setGasRule(data.naturalGas?.rule ?? "v2.1");
          setGasRuleReadIn(referenceAttempt);
        }
      })
      .catch((e) => {
        if (!active) return;
        setReference({ status: "failed" });
        stableErrorToast(e);
      });
    return () => {
      active = false;
    };
  }, [inputMode, trGas, category, referenceGas, referenceUnit, effectiveGeography, reportingYear, stableErrorToast, otherGasChosen, referenceAttempt]);

  // A record with two readings outside Türkiye, opened there or moved before
  // its rule was read: only that rule says whether the question exists.
  const gasRuleUnreadAbroad = gasQuestionAbroad && gasRuleNow === null;
  const [gasRuleLostAbroad, setGasRuleLostAbroad] = useState(false);
  useEffect(() => {
    setGasRuleLostAbroad(false);
    if (!gasRuleUnreadAbroad) return;
    let active = true;
    api
      .releaseParameters({ category: "Natural Gas", geographyCode: "TR", year: reportingYear })
      .then((data) => {
        if (!active) return;
        setGasRule(data.naturalGas?.rule ?? "v2.1");
        setGasRuleReadIn(referenceAttempt);
      })
      .catch((e) => {
        if (!active) return;
        setGasRuleLostAbroad(true);
        stableErrorToast(e);
      });
    return () => {
      active = false;
    };
  }, [gasRuleUnreadAbroad, reportingYear, referenceAttempt, stableErrorToast]);

  // A new record moved under the TR rules (a site picked, a category chosen
  // by a link) may hold a unit or type they do not offer: picked again rather
  // than left bound to a value the select no longer lists. A typed value is
  // cleared with the unit, never re-read as another unit's quantity.
  // A type chosen under them re-narrows the unit too: a vehicle mode takes
  // litres, marine gas oil starts on kg. An opened record is left alone only
  // while it is on its own type; a changed type is narrowed the same way.
  useEffect(() => {
    if (onOwnType) return;
    const units = unitsForRecord(category, effectiveGeography, activityType, gasRule ?? undefined);
    const carriedOver = unitCategory !== category && effectiveGeography !== null;
    if (carriedOver) setUnitCategory(category);
    if (units.length > 0 && (!units.some((u) => u.value === activityUnit) || (carriedOver && units[0].value !== activityUnit))) {
      setActivityUnit(units[0].value);
      // A bill's basis means nothing for the volume it is narrowed to (qa-auditor N3).
      if (unitChangeClearsBasis(activityUnit, units[0].value)) {
        setGasInputs((prev) => ({ ...prev, cvBasis: null }));
        if (gasOnItsWay.current && category === "Natural Gas") gasOnItsWay.current.basis = null;
      }
      if (activity.text.trim() !== "") {
        activity.setValue(null);
        toast.info(t("inputs.unitReset", { unit: unitSymbol(units[0].value) }));
      }
    }
    // "Other gas" is the form's own item, never offered by the contract: kept.
    const keptOtherGas = offersOtherGas(category) && activityType === OTHER_GAS;
    if (activityType !== "" && !keptOtherGas && !offeredActivityTypes(category, effectiveGeography).some((type) => type.value === activityType)) {
      setActivityType("");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [category, effectiveGeography, onOwnType, activityUnit, activityType, unitCategory, gasRule]);

  // The capacity method is annual (D7): a new TR refrigerant record is filed
  // on the year. An opened one keeps its own period; the preview names the
  // refusal (`reporting_period_not_annual`) until it is moved.
  useEffect(() => {
    if (refrigerantMode && !editingId && reportingPeriod !== "annual") handlePeriodChange("annual");
  }, [refrigerantMode, editingId, reportingPeriod]);

  // A net bill where nothing prices it as net (ng-kwh-engine): outside the TR
  // rules an energy bill is priced as gross and no basis is sent, so the net
  // figure is cleared and asked for again rather than priced as gross without
  // a word. A state, checked once the geography is known: a move, an opened
  // draft whose site was re-classified since, a copy into another subsidiary.
  // Its basis goes with it: a figure typed meanwhile is gross, and returning
  // to the TR rules must not price it as net (qa-auditor S1).
  useEffect(() => {
    if (!geographyKnown) return;
    const sent = gasOnItsWay.current;
    if (sent && clearsNetEnergyQuantity(category, inputMode, activityUnit, sent.basis)) sent.basis = null;
    if (!clearsNetEnergyQuantity(category, inputMode, activityUnit, gasInputs.cvBasis)) return;
    setGasInputs((prev) => ({ ...prev, cvBasis: null }));
    if (activity.text.trim() !== "") {
      activity.setValue(null);
      toast.info(t("inputs.basisReset"));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [geographyKnown, category, inputMode, activityUnit, gasInputs.cvBasis]);

  // A site the page has not loaded yet (created after it opened): read the
  // list again, once per site, so the record's geography is its own.
  const relistedFor = useRef<string | null>(null);
  function relistLocations() {
    api.listLocations(undefined, { includeRetired: true }).then(setLocations).catch((e) => stableErrorToast(e));
  }
  useEffect(() => {
    if (subsLoading || locationId === "" || selectedLocation !== null || relistedFor.current === locationId) return;
    relistedFor.current = locationId;
    relistLocations();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [subsLoading, locationId, selectedLocation]);

  /** The former form changed: under v3.1 its entry may have two readings, whatever was answered before. */
  function noteFormerGasEdit() {
    setGasFormer("edited");
    setGasUnitChosen(false);
  }

  /** The bill's basis as the author picks it, or as the form clears it: whatever becomes of a save on its way. */
  function setGasBasis(cvBasis: CvBasis | null) {
    if (gasOnItsWay.current) gasOnItsWay.current.basis = cvBasis;
    setGasInputs((prev) => ({ ...prev, cvBasis }));
  }

  // A unit the user picks (ng-kwh-engine reviews): a figure entered for one
  // unit is not the same number in another, so it is asked for again; a bill's
  // basis goes too when the move is between energy and volume.
  function handleUnitChange(next: string) {
    // The first choice on a record with two readings says what its stored
    // figure is: the figure and its inputs stay for the author to compare.
    if (gasUnitPending) {
      setGasUnitChosen(true);
      gasChosenAt.current = ++gasClock.current;
      setGasFormer(gasToConfirm?.typed ? gasToConfirm : null);
      setActivityUnit(next);
      setUnitCategory(category);
      setGasBasis(null);
      return;
    }
    const previous = activityUnit;
    // A unit changed in the v3.1 form is a choice: the field it hides is not asked about.
    if (gasV31) {
      gasChosenAt.current = ++gasClock.current;
      setGasFormer((prev) => (prev === "edited" ? null : prev));
    } else if (formerGasShown || (category === "Natural Gas" && gasRuleNow === "v2.1")) {
      // Also where the former fields are hidden: abroad, or under a unit that only v3.1 knows.
      noteFormerGasEdit();
    }
    setFactorAsked(false);
    setActivityUnit(next);
    setUnitCategory(category);
    // The record's own basis comes back with its own energy unit, so a unit picked by mistake can be undone.
    setGasInputs((prev) => ({ ...prev, cvBasis: basisAfterUnitChange(previous, next, prev.cvBasis, { unit: ownUnit, cvBasis: ownBasis }) }));
    const sent = gasOnItsWay.current;
    if (sent && category === "Natural Gas") sent.basis = basisAfterUnitChange(previous, next, sent.basis, sent.own);
    if (unitChangeClearsQuantity(previous, next) && activity.text.trim() !== "") {
      activity.setValue(null);
      setQuantityFromMeter(false);
      toast.info(t("inputs.unitChangeReset"));
    }
    // Back on m³ with both indexes still typed: the blank value takes their difference.
    if (gasV31 && next === "cubic_metres" && previous !== next) fillFromIndexes(gasInputs, { blank: true, fromIndexes: false });
  }

  /** The gas form a save is sent from, read as it is sent: its rule, its unit and basis, and when. */
  const gasFormSent = () => (gasOnItsWay.current = {
    at: gasClock.current, v31: gasV31, own: { unit: activityUnit, cvBasis: gasInEffect.cvBasis }, basis: gasInputs.cvBasis,
  });

  /**
   * After a save the form holds what the record does, but for what was typed or
   * chosen since it was sent. A form on another unit or site by then is left
   * alone: what it shows is what the next save sends.
   */
  function settleGasInputs(rec: ActivityRecordDTO, sent: ReturnType<typeof gasFormSent>) {
    const now = gasFormNow.current;
    // Gas chosen again while the save filed the record elsewhere: its question still stands.
    if (now.category !== rec.category) return;
    setStoredGas(rec);
    // An answer given before the save went with it, or stood for an entry the
    // former form has saved otherwise since: the record as stored asks anew.
    if (gasChosenAt.current <= sent.at) setGasUnitChosen(false);
    // An edit in the former form still stands: it may be newer than the save.
    setGasFormer((prev) => (prev === "edited" ? prev : null));
    // A figure typed meanwhile was typed beside the basis on screen: when the
    // save leaves another one there, it is asked for again, never re-read.
    if (now.quantityTyped && now.inputMode === "natural_gas_energy" && effectiveGasBasis(sent.basis) !== now.cvBasis) {
      activity.setValue(null);
      toast.info(t("inputs.basisAfterSave"));
    }
    setGasBasis(sent.basis);
    if (now.activityUnit !== rec.activityUnit || now.locationId !== (rec.locationId ?? "")) return;
    setGasInputs((prev) =>
      gasInputsAfterSave(prev, rec.activityUnit, now.inTurkiye, sent.v31 && now.v31 && !now.asked, (field) => (gasEditedAt.get(field) ?? 0) > sent.at),
    );
  }

  /** The quantity as the meter indexes leave it (`quantityFromIndexes`). */
  function fillFromIndexes(inputs: GasInputs, quantity: { blank: boolean; fromIndexes: boolean }) {
    const next = quantityFromIndexes(inputs, quantity);
    if (next === undefined) return;
    activity.setValue(next);
    setQuantityFromMeter(next !== null || quantity.fromIndexes);
  }

  function changeGasInputs(next: Partial<GasInputs>, field: keyof GasInputs, refused: boolean, typed: TypedDecimal | null, entered: boolean) {
    // A refused text is not a value: the last one read stays, and the text is
    // kept beside it for a field mounted anew (another year, form or site).
    const changed = refused ? gasInputs : { ...gasInputs, ...next };
    // What counts is that the author entered it: the same number entered anew is
    // newer than a save on its way, and what a field says as it mounts is not.
    // A refused text that another language reads is a value no save has seen.
    if (entered || (!refused && typed !== null && refusedGasInputs.has(field))) {
      gasEditedAt.set(field, ++gasClock.current);
      if (formerGasShown) noteFormerGasEdit();
    }
    if (!refused) setGasInputs((prev) => ({ ...prev, ...next }));
    setRefusedGasInputs((prev) => {
      if (!refused && !prev.has(field)) return prev;
      const out = new Map(prev);
      if (refused) out.set(field, typed);
      else out.delete(field);
      return out;
    });
    // A field reports its stored value as it mounts: only a change moves the quantity.
    if ((field === "indexFirst" || field === "indexLast") && gasInputs[field] !== changed[field]) {
      fillFromIndexes(changed, { blank: activity.text.trim() === "", fromIndexes: quantityFromMeter });
    }
  }

  /**
   * What a save under specification v3.1 still needs: said at the field, with
   * the focus on it, and nothing sent. False when the save may go on.
   */
  function askForGasInputs(): boolean {
    if (factorMissing) {
      setFactorAsked(true);
      document.getElementById(CORRECTION_FACTOR_FIELD)?.focus();
      return true;
    }
    if (datesIssue !== null) {
      // The field at fault must be on screen to be fixed.
      flushSync(() => setContextOpen(true));
      toast.error(t("inputs.gas.readingDatesRefused"));
      document.getElementById(READING_DATE_FIELDS[datesIssue.endsWith("_first") ? "readingDateFirst" : "readingDateLast"])?.focus();
      return true;
    }
    return false;
  }

  /**
   * The inputs set to a record's stored parameters, read by its category; empty
   * with none. A blank line starts on `lineCategory`'s unit: grams for Fire
   * Suppression (UAT round 4, BUG-12).
   */
  function resetInputs(category: string | null = null, parameters: unknown = null, lineCategory: string = category ?? "") {
    const stored = category === null ? null : parameters;
    setGasInputs(gasInputsFromRecord(category ?? "", stored));
    setStoredGas(null);
    setGasUnitChosen(false);
    setGasFormer(null);
    setRefusedGasInputs(new Map());
    setFactorAsked(false);
    setQuantityFromMeter(false);
    setEquipment(linesFromRecord(stored, nextLineId, newLineUnit(lineCategory)));
    setInputsEpoch((n) => n + 1);
  }

  // --- Handlers -------------------------------------------------------------

  function handlePeriodChange(next: ReportingPeriod) {
    setReportingPeriod(next);
    setPeriodValue(PERIOD_VALUES[next][0]);
  }

  /**
   * Pull a saved record back into the form.
   *
   * Until now `editingId` was only ever set immediately after a save, so a draft
   * you navigated away from was unreachable: returning to the same period and
   * category produced a 409 with no way to continue the record. That is also
   * exactly where a tracking-matrix cell lands you.
   *
   * Only `draft` and `rejected` are editable server-side (`EDITABLE_RECORD_STATUSES`),
   * so anything else is shown, not opened — offering a form that the API will
   * refuse to save is worse than saying why.
   */
  function loadRecord(rec: ActivityRecordPageItemDTO, mode: "open" | "edit" = "open") {
    // A fuel package's record is never opened into the form: it is changed with
    // its package, so the form offers it nothing but the package's sheet (inc28-fuel-bulk D16).
    const packageId = fuelPackageOf(rec);
    if (packageId) {
      toast.info(tFuel("entry.openPackage"), { action: { label: tFuel("entry.packageMark"), onClick: () => setOpenPackage(packageId) } });
      return;
    }
    if (rec.status !== "draft" && rec.status !== "rejected") {
      toast.info(t("notEditable", { status: tStatus(`inline.${rec.status}`) }));
      return;
    }
    // Only a record's author edits it, masterkey included (BUG-R2-03,
    // `mayEditRecord`), so a colleague's draft would open, accept typing, and
    // only then 403. On a deep link this happens with no click at all — the
    // user would be looking at someone else's figures believing they were
    // their own.
    if (!mayEditRecord(user ?? gateAccount, rec)) {
      toast.info(t("notYourRecord"));
      return;
    }
    // A period lock only flips `approved → locked`, so a draft inside a locked
    // period keeps its status and would sail past the check above. Every write
    // to it is refused with a 409.
    if (rec.periodLocked) {
      toast.info(
        t("periodLockedRecord", {
          period: recordWords.period(rec.periodValue),
          year: rec.reportingYear,
        }),
      );
      return;
    }
    // Only once the record will open: a row that only says why it cannot
    // leaves the form — its held files, a save in flight — as it was (QA P2).
    beginFormSession();
    fillForm(rec);
    setEditMode(mode === "edit");
    // `fillForm` cleared the band's files; Edit on the record already open in
    // Edit mode changes none of the reader's other inputs (QA re-review P2).
    if (mode === "edit") setEditFilesVersion((v) => v + 1);
  }

  /**
   * Reads the release's parameters again for a gas record put into the form:
   * the capability may have changed since this page last read the rule. Until
   * the answer is in, no earlier one counts for this record (`gasRuleNow`).
   */
  function readGasRuleAgain(recordCategory: string) {
    if (recordParameterShape(recordCategory) !== "natural_gas") return;
    setReference({ status: "loading" });
    setReferenceAttempt((n) => n + 1);
  }

  /** The form set to a saved record's values; the record is then the open one. */
  function fillForm(rec: ActivityRecordDTO) {
    clearEditChoices();
    setCopying(false);
    setEditingRecord(rec);
    setSubsidiaryId(rec.subsidiaryId);
    setLocationId(rec.locationId ?? "");
    setReportingYear(rec.reportingYear);
    setReportingPeriod(rec.reportingPeriod);
    setPeriodValue(rec.periodValue);
    setCategory(rec.category as Category);
    setActivityType(rec.activityType ?? "");
    openPair(rec.category, rec.activityType ?? null);
    activity.setValue(rec.activityValue);
    setActivityUnit(rec.activityUnit);
    setUnitCategory(rec.category);
    setOwnUnit(rec.activityUnit);
    setOwnBasis(gasInputsFromRecord(rec.category, rec.parameters).cvBasis);
    setOpenedWithSelfGeneration(selfGenerationFromRecord(rec) !== null);
    setSelfGeneration(selfGenerationFormFromRecord(rec));
    setSelfGenerationEpoch((n) => n + 1);
    setContext((rec.input as ContextValues | null) ?? {});
    setContextEpoch((n) => n + 1);
    if (hasContextValue(rec.input) || hasReadingDate(rec.category, rec.parameters)) setContextOpen(true);
    resetInputs(rec.category, rec.parameters);
    setStoredGas(rec);
    readGasRuleAgain(rec.category);
    setVerdict(verdictOf(rec));
    setVarianceReason(rec.varianceReason ?? "");
    setPreviewError(null);
    setEditingTuple(tupleOf(rec));
  }

  /**
   * Stop targeting the loaded record once the form no longer describes it.
   *
   * `editingId` used to be set only by your own save, so "keep editing what I
   * just saved" was a fair reading. A matrix cell now sets it WITHOUT any user
   * intent, and the reporting-entity selects were unguarded — so opening a Fuel
   * Q3 draft and then switching to Electricity Q1 overwrote the Fuel record
   * with the Electricity numbers and reported "Draft saved". The Fuel record
   * simply ceased to exist. The subsidiary select already had this protection
   * (it calls `resetForm`); the rest of the tuple did not.
   *
   * **`locationId` is deliberately NOT in this list** (WP18). It was swept in
   * with the rest, and the consequence was the opposite of the bug above: the
   * API has accepted a location change on update since 2026-07-07 — it
   * re-targets the record and recomputes the snapshot from the new entity's
   * geography — but the client abandoned the edit first, so the save became a
   * POST and *created a second row*. Since the uniqueness index counts
   * `location_id`, both rows survive and BOTH feed the emissions total. The one
   * control a user would reach for to fix a mis-attributed record was the
   * control that manufactured the duplicate. Moving a record is now an edit,
   * and `movingTo` below makes it visible before it is saved.
   */
  useEffect(() => {
    // In Edit mode the user asked to re-file THIS record: nothing is dropped.
    if (!editingId || !editingTuple || editMode) return;
    const movedOff = hasMovedOffRecord(editingTuple, {
      category,
      reportingYear,
      reportingPeriod,
      periodValue,
      locationId,
    });
    if (!movedOff) return;
    // A new record now: answers still due for the record left behind (a save,
    // a submit) belong to it, not to this form (outside review of b8b0d78b).
    beginFormSession();
    setEditingRecord(null);
    setEditingTuple(null);
    setOwnUnit(null);
    setOwnBasis(null);
    // A new record's lines: no stored device, and a device the category no
    // longer offers for a new line is cleared (PR #360 re-review).
    setEquipment((lines) => linesForNewRecord(lines, category));
    // Nothing is stored for it either: a question about two meanings is about what the form holds.
    if (!gasUnitChosen && gasEntryToConfirm(storedGas, "v3.1") !== null) setGasFormer((prev) => prev ?? "edited");
    setStoredGas(null);
    // A new record now: no stored block for a move to remove. The fields stay
    // as typed, like every other field on the form.
    setOpenedWithSelfGeneration(false);
    toast.info(t("nowEnteringNew"));
  }, [
    editingId,
    editingTuple,
    editMode,
    category,
    reportingYear,
    reportingPeriod,
    periodValue,
    locationId,
    storedGas,
    gasUnitChosen,
  ]);

  function clearEditChoices() {
    setEditMode(false);
    setGasSetAside(null);
    setEditFilesReady(false);
    setEditFiles([]);
    setRemovedFiles(new Set());
    setConfirmRemoveAll(false);
  }

  /** An opened or copied record's pair: a TR Mobile Combustion record shows its fuel and usage; one no pair produces shows as before. */
  function openPair(recordCategory: string, recordType: string | null) {
    const pair = recordCategory === "Mobile Combustion" ? pairOf(recordCategory, recordType) : null;
    setFuelPair(pair ?? EMPTY_FUEL_PAIR);
    setPairOrigin(pair !== null);
    setPairLegacy(recordCategory === "Mobile Combustion" && pair === null);
  }

  function resetForm(reason: FormResetReason = "other") {
    beginFormSession();
    // A pair's next record starts with nothing chosen, on the Mobile Combustion entry it came from.
    if (pairOrigin || pairLegacy) {
      setFuelPair(EMPTY_FUEL_PAIR);
      setPairOrigin(false);
      setPairLegacy(false);
      setActivityType("");
      if (pairOrigin && category === "Fuel") setCategory("Mobile Combustion");
    }
    setContextOpen(false);
    clearEditChoices();
    setCopying(false);
    setOwnUnit(null);
    setOwnBasis(null);
    setOpenedWithSelfGeneration(false);
    setSelfGeneration(EMPTY_SELF_GENERATION_FORM);
    setSelfGenerationEpoch((n) => n + 1);
    // After a submit the next record does not inherit a TR gas bill's kWh or MWh:
    // it is narrowed to the category's first unit, m³ (ng-kwh-form review). Any
    // other reset, a subsidiary change included, keeps the unit the target offers.
    setUnitCategory((c) => unitCategoryAfterReset(inputMode, c, reason));
    activity.setValue(null);
    setContext({});
    setContextEpoch((n) => n + 1);
    resetInputs(null, null, category);
    setPreview(null);
    setPreviewError(null);
    setEditingRecord(null);
    setEditingTuple(null);
    // The next entry is often for the same location (item 50); its closing since
    // is seen when the list is read again.
    if (reason === "submitted" && locationId !== "") relistLocations();
    else setLocationId("");
    setVerdict({
      anomalyFlag: false,
      anomalyBaselinePriorCount: null,
      anomalyBaselineTCo2e: null,
    });
    setVarianceReason("");
  }

  function tupleOf(rec: ActivityRecordDTO) {
    return {
      subsidiaryId: rec.subsidiaryId,
      category: rec.category,
      reportingYear: rec.reportingYear,
      reportingPeriod: rec.reportingPeriod,
      periodValue: rec.periodValue,
      locationId: rec.locationId ?? "",
      // Not part of "moved off": changing the fuel edits the record in place.
      activityType: rec.activityType ?? null,
      calculated: isCalculated(rec.calculation),
    };
  }

  function buildInputPayload(): Record<string, unknown> | null {
    const entries = Object.entries(context).filter(
      ([, v]) => v !== "" && v !== null && v !== undefined,
    );
    if (entries.length === 0) return null;
    return Object.fromEntries(entries);
  }

  async function persist(): Promise<ActivityRecordDTO | null> {
    if (!hasValidInput || !selectedSubsidiary) {
      toast.error(t("pickRequired"));
      return null;
    }
    if (refusedContext.size > 0) {
      // The field at fault must be on screen to be fixed.
      setContextOpen(true);
      toast.error(t("context.refused"));
      return null;
    }
    const inputPayload = buildInputPayload();
    // "" means "whole subsidiary" → null; otherwise the chosen location id.
    const effectiveLocationId = locationId || null;
    const variance = varianceReason.trim() || null;
    if (editingId) {
      return api.updateActivityRecord(editingId, {
        locationId: effectiveLocationId,
        reportingYear,
        reportingPeriod,
        periodValue,
        category,
        // An implicit category clears any type (a Fuel draft re-filed as
        // Electricity must not carry "diesel"); a typed one sends its choice,
        // or nothing for a legacy untyped record left as it is.
        ...(isTypedCategory ? (activityType ? { activityType } : {}) : { activityType: null }),
        activityValue: numericValue,
        activityUnit,
        varianceReason: variance,
        input: inputPayload,
        // Sent on every edit, null included: a record moved off the TR rules
        // (another category or unit) clears what it no longer takes (D3), and
        // an Electricity record sends the self-generation block the form
        // shows, or none (self-gen-form, design 1). The version below keeps a
        // form older than the stored record from writing over it.
        parameters: recordParameters,
        // The version this form read: a record changed elsewhere since is
        // refused (409 `record_changed`), never overwritten.
        ...(editingVersion !== null ? { seenUpdatedAt: editingVersion } : {}),
        // The files the band says go (owner decision D1); the API refuses a
        // category change that leaves one attached.
        ...(editMode && plan.detachIds.length > 0 ? { detachEvidenceIds: plan.detachIds } : {}),
      });
    }
    return api.createActivityRecord({
      subsidiaryId: selectedSubsidiary.id,
      locationId: effectiveLocationId,
      reportingYear,
      reportingPeriod,
      periodValue,
      category,
      activityType: isTypedCategory ? activityType : null,
      activityValue: numericValue,
      activityUnit,
      varianceReason: variance,
      input: inputPayload,
      parameters: recordParameters,
    });
  }

  function showSaveError(e: unknown, moving: boolean, session: number) {
    // The record's files changed under the band (one was uploaded elsewhere):
    // read them again so the next confirmation names them all.
    if (e instanceof ApiError && (e.code === "evidence_detach_required" || e.code === "evidence_not_found")) {
      setEditFilesVersion((v) => v + 1);
    }
    const { title, description } = saveErrorDescription(e, moving, describeError, t);
    toast.error(title, description ? { description } : undefined);
    if (refusalRefreshesGrant(user, e)) void refreshGrant();
    // Only while the form is still on the record that was saved: a refusal
    // answered after the user opened another record leaves that one alone.
    if (e instanceof ApiError && e.code === "record_changed" && formSessions.isCurrent(session) && editingId) {
      void reloadAfterLostRace(editingId);
    }
  }

  /**
   * A save refused because the record changed since this form read it
   * (`record_changed`, self-gen-model review): the form and the list read the
   * record again as stored, with its version, so the user sees what is there
   * now and the next save is made on it. Typed changes are not kept: they were
   * made on values that no longer stand. Files that failed to upload to this
   * record stay listed with Retry, so the submit still waits for the user's
   * decision on them (review of `078ca233`).
   */
  async function reloadAfterLostRace(id: string) {
    const wasEdit = editMode;
    const keptFailures = failedUploads !== null && failedUploads.recordId === id ? failedUploads : null;
    const session = beginFormSession();
    if (keptFailures) setFailedUploads(keptFailures);
    void refreshRecords(subsidiaryId);
    try {
      const rec = await api.getActivityRecord(id);
      if (!formSessions.isCurrent(session)) return;
      if (rec.status !== "draft" && rec.status !== "rejected") {
        resetForm();
        return;
      }
      fillForm(rec);
      setEditMode(wasEdit);
      if (wasEdit) setEditFilesVersion((v) => v + 1);
    } catch (err) {
      if (!formSessions.isCurrent(session)) return;
      errorToast(err);
      resetForm();
    }
  }

  function toastFilesNotUploaded(files: readonly File[]) {
    toast.info(t("heldEvidence.notUploaded", { files: files.map((f) => f.name).join(", ") }));
  }

  /**
   * After the save that created `rec`, upload the files held for it (BUG-R2-05,
   * design D2) and return the record as the server now holds it, so the
   * evidence pre-check below reads the server's file count. Files go only to
   * this record, and none once the form has moved on (`session`). A failure
   * leaves the record a saved draft and its files listed with Retry.
   */
  async function attachHeldFiles(
    rec: ActivityRecordDTO,
    files: readonly File[],
    session: number,
  ): Promise<{ rec: ActivityRecordDTO; failed: File[] }> {
    if (files.length === 0) return { rec, failed: [] };
    const out = await uploadHeldFiles(
      rec.id,
      files,
      (id, file) => api.uploadEvidence(id, file),
      () => formSessions.isCurrent(session),
    );
    if (!formSessions.isCurrent(session)) {
      // The form moved on mid-upload: say which files the saved draft lacks,
      // rather than dropping them unseen (security review P3).
      const missed = [...out.failed.map((f) => f.file), ...out.abandoned];
      if (missed.length > 0) toastFilesNotUploaded(missed);
      return { rec, failed: [] };
    }
    setHeldFiles([]);
    const failed = out.failed.map((f) => f.file);
    setFailedUploads(failed.length > 0 ? { recordId: rec.id, files: failed } : null);
    if (failed.length > 0) {
      toast.error(t("heldEvidence.uploadFailed", { files: failed.map((f) => f.name).join(", ") }));
    }
    if (out.uploaded.length === 0) return { rec, failed };
    // The vault re-reads the record's files when it next mounts.
    setEvidenceVersion((v) => v + 1);
    try {
      // Only the file count is read again. Every other field, the version
      // included, stays the save's own answer, the values on screen: a re-read
      // version could carry another client's edit made during the upload, and
      // the next save would then overwrite it unrefused (review of `078ca233`).
      const fresh = await api.getActivityRecord(rec.id);
      return { rec: { ...rec, evidenceCount: fresh.evidenceCount }, failed };
    } catch {
      // Only the client's mirror of the gate reads this; the API decides.
      return { rec: { ...rec, evidenceCount: rec.evidenceCount + out.uploaded.length }, failed };
    }
  }

  /**
   * A save answered (ng-kwh-form review): the API priced it with the release in
   * force then, and the form may have moved on meanwhile, so the answer is never
   * written over the screen. It only decides whether a fresh preview of the
   * inputs on the form now is asked for (`savedCalculationEffect`); the preview
   * effect's own guard drops any older answer. Said when the edition changed.
   */
  function showSavedCalculation(rec: ActivityRecordDTO) {
    const effect = savedCalculationEffect(previewRef.current, rec.calculation);
    if (effect === "keep") return;
    if (effect === "revised") toast.info(t("inputs.recalculatedOnSave"));
    setPreviewNonce((n) => n + 1);
  }

  async function handleSaveDraft() {
    if (askForGasInputs()) return;
    setSaving("draft");
    // Read once, for use after the awaits. `movingTo` is a per-render const so
    // it could not change mid-handler either way; naming it here is what keeps
    // the success and failure branches describing the SAME attempt.
    const wasMoving = movingTo !== null;
    // Held files exist only on a record not saved yet; this save creates it.
    const session = formSessions.current();
    const held = editingId ? [] : heldFiles;
    const gasSent = gasFormSent();
    try {
      const saved = await persist();
      if (!saved) return;
      // The user started another record while this one saved: it is a draft,
      // and the new form is left alone (no file is uploaded to anything).
      if (!formSessions.isCurrent(session)) {
        toast.success(t("draftSaved"));
        if (held.length > 0) toastFilesNotUploaded(held);
        return;
      }
      const { rec } = await attachHeldFiles(saved, held, session);
      if (!formSessions.isCurrent(session)) return;
      // A saved copy is an ordinary draft from here on (QA review P1): a later
      // subsidiary switch must reset the form, not carry this record along.
      setCopying(false);
      const wasEditing = editMode;
      afterEditSaved();
      setEditingRecord(rec);
      setFormBaseline(null);
    setAmountBaseline(null);
      setEditingTuple(tupleOf(rec));
      // The saved record is the open one again: its own unit is the one saved.
      setOwnUnit(rec.activityUnit);
      setOwnBasis(gasInputsFromRecord(rec.category, rec.parameters).cvBasis);
      settleGasInputs(rec, gasSent);
      setOpenedWithSelfGeneration(selfGenerationFromRecord(rec) !== null);
      setVerdict(verdictOf(rec));
      showSavedCalculation(rec);
      if (wasEditing) {
        // A first period has no history: its flag is the typo ceiling, and the
        // history sentence would be untrue (BUG-R2-07 tier 3, qa-auditor P2).
        toast.success(
          t(
            !rec.anomalyFlag
              ? "editMode.saved"
              : isCeilingFlag(rec)
                ? "editMode.savedAboveCeiling"
                : "editMode.savedAnomalous",
          ),
        );
        await refreshRecords(subsidiaryId);
        return;
      }
      // Composed, not branched. A move is the operation most likely to RAISE
      // the anomaly flag — the baseline is keyed on the reporting entity, so
      // the value is re-scored against a different pool of periods — and an
      // either/or toast would announce the move and swallow the flag, leaving
      // the user to meet it later as a blocked Submit. The location comes from
      // the server's response, so it states what was actually written.
      const entity = entityPhrase(rec, t);
      toast.success(
        wasMoving
          ? t(rec.anomalyFlag ? "movedDraftSavedAnomalous" : "movedDraftSaved", { entity })
          : t(rec.anomalyFlag ? "draftSavedAnomalous" : "draftSaved"),
      );
      await refreshRecords(subsidiaryId);
    } catch (e) {
      showSaveError(e, wasMoving, session);
    } finally {
      gasOnItsWay.current = null;
      setSaving(null);
    }
  }

  /**
   * A record named in a toast told after the form moved on (outside review of
   * b8b0d78b): its company, then what, when and where, and its type where the
   * category has types to tell apart.
   */
  function recordNamed(rec: ActivityRecordDTO): string {
    const implicit = CATEGORY_ACTIVITY_TYPES[rec.category as Category]?.implicit;
    const type = rec.activityType && rec.activityType !== implicit ? activityLabel(rec.category, rec.activityType, t) : null;
    return [
      subsidiaries.find((s) => s.id === rec.subsidiaryId)?.legalName ?? null,
      recordLabel({ ...rec, locationName: rec.locationName ?? null }, recordWords),
      type,
    ]
      .filter((part): part is string => !!part)
      .join(" · ");
  }

  async function handleSubmit() {
    // Check before persist: an admin may save another author's edits but not submit them.
    if (!canSubmit) return;
    if (askForGasInputs()) return;
    // A file that did not upload is still listed: the user decides (Retry or
    // remove) before the record goes, so it never leaves without it unseen.
    if (failedUploads && failedUploads.recordId === editingId && failedUploads.files.length > 0) {
      toast.error(t("heldEvidence.resolveFailed"));
      return;
    }
    setSaving("submit");
    const wasMoving = movingTo !== null;
    const session = formSessions.current();
    const held = editingId ? [] : heldFiles;
    const gasSent = gasFormSent();
    // Set once the save has committed and the submit is sent: a refusal from
    // then on is the submit's, and the draft it leaves is saved (outside review
    // of 833db34c), so it never gets the save's "your changes were not saved".
    let submitting: ActivityRecordDTO | null = null;
    try {
      const saved = await persist();
      if (!saved) return;
      // As in Save draft: a form that moved on keeps its new subject, and the
      // record just saved stays a draft — it is not submitted behind the user.
      if (!formSessions.isCurrent(session)) {
        toast.success(t("draftSaved"));
        if (held.length > 0) toastFilesNotUploaded(held);
        return;
      }
      // Upload what was chosen before the save, then decide (design D2).
      const { rec, failed } = await attachHeldFiles(saved, held, session);
      if (!formSessions.isCurrent(session)) return;
      setCopying(false);
      afterEditSaved();
      // Keep the saved record "current" so that if submit is blocked (evidence
      // or anomaly gate), the vault + variance field stay visible to fix + retry.
      setEditingRecord(rec);
      setFormBaseline(null);
    setAmountBaseline(null);
      setEditingTuple(tupleOf(rec));
      // The saved record is the open one again: its own unit is the one saved.
      setOwnUnit(rec.activityUnit);
      setOwnBasis(gasInputsFromRecord(rec.category, rec.parameters).cvBasis);
      settleGasInputs(rec, gasSent);
      setOpenedWithSelfGeneration(selfGenerationFromRecord(rec) !== null);
      setVerdict(verdictOf(rec));
      showSavedCalculation(rec);
      // A file that did not upload: the record stays a draft, the vault lists
      // the file with Retry, and nothing is submitted (BUG-R2-05).
      if (failed.length > 0) {
        await refreshRecords(subsidiaryId);
        return;
      }
      // Mirror the server evidence gate (K3, BUG-R2-02): an evidence-required
      // record with no file stays open as the record just saved, with the vault
      // — which needs its id — on screen to take the file, and no submit is
      // sent to be refused. (QA saw no vault because, before K3, a Mobile
      // Combustion submit succeeded and the form reset.) The count is the saved
      // record's own (create and update return it); the API stays the final word.
      // Both pre-checks stop after a save, so Previous submissions is refreshed
      // as a draft save refreshes it; otherwise the record just written stays
      // missing from the list until a reload.
      if (needsEvidenceBeforeSubmit(rec)) {
        toast.error(t("evidenceBeforeSubmit"));
        await refreshRecords(subsidiaryId);
        return;
      }
      // Mirror the server anomaly gate (VAR §2.2 / §4.3): a flagged value needs
      // a variance comment before it can be submitted.
      if (rec.anomalyFlag && !varianceReason.trim()) {
        // A first period has no history: its flag is the typo ceiling
        // (BUG-R2-07 tier 3), and "looks anomalous" would not say why.
        toast.error(
          t(isCeilingFlag(rec) ? "aboveCeilingBeforeSubmit" : "anomalousBeforeSubmit"),
        );
        await refreshRecords(subsidiaryId);
        return;
      }
      submitting = rec;
      await api.submitActivityRecord(rec.id);
      // Answered after the user opened another record: the outcome is told,
      // naming the record, and the form they are on now is left alone
      // (outside review of 001d6f1c).
      if (!formSessions.isCurrent(session)) {
        toast.success(t("submitted"), { description: recordNamed(rec) });
        void refreshRecords(subsidiaryId);
        return;
      }
      // Announced here too. Submitting a moved record re-attributes it just as
      // a draft save does, and saying nothing made the two paths disagree about
      // an action with the same consequence.
      toast.success(
        wasMoving ? t("movedSubmitted", { entity: entityPhrase(rec, t) }) : t("submitted"),
      );
      resetForm("submitted");
      await refreshRecords(subsidiaryId);
    } catch (e) {
      if (submitting === null) {
        showSaveError(e, wasMoving, session);
      } else if (formSessions.isCurrent(session)) {
        // The draft is saved; the submit was refused. A record changed in
        // between is read again, so the next submit is made on it.
        errorToast(e);
        if (e instanceof ApiError && e.code === "record_changed") void reloadAfterLostRace(submitting.id);
        else void refreshRecords(subsidiaryId);
        if (refusalRefreshesGrant(user, e)) void refreshGrant();
      } else {
        // The user is on another record now: the refusal is still told, naming
        // the record that stays a draft, and that form is left alone.
        toast.error(describeError(e).title, { description: recordNamed(submitting) });
        void refreshRecords(subsidiaryId);
      }
    } finally {
      gasOnItsWay.current = null;
      setSaving(null);
    }
  }

  /** A save in Edit mode lands: leave it, and let the vault re-read the files. */
  function afterEditSaved() {
    if (!editMode) return;
    clearEditChoices();
    setEvidenceVersion((v) => v + 1);
  }

  /** Cancel Edit mode: the form goes back to the record as stored. */
  async function cancelEdit() {
    if (!editingId) return;
    const session = beginFormSession();
    try {
      const rec = await api.getActivityRecord(editingId);
      // The user opened or started something else meanwhile: leave it alone.
      if (!formSessions.isCurrent(session)) return;
      fillForm(rec);
    } catch (e) {
      if (!formSessions.isCurrent(session)) return;
      errorToast(e);
      resetForm();
    }
  }

  /** Recall the confirmed record to draft (BUG-R2-03); the API decides. */
  async function confirmRecall() {
    const target = recallTarget;
    if (!target) return;
    setRecalling(true);
    try {
      await api.recallActivityRecord(target.id);
      toast.success(t("recall.done"));
      setRecallTarget(null);
      await refreshRecords(subsidiaryId);
    } catch (e) {
      errorToast(e);
      setRecallTarget(null);
      await refreshRecords(subsidiaryId);
    } finally {
      setRecalling(false);
    }
  }

  /**
   * "Copy to new draft" (D04's re-entry, BUG-R2-03): a new record pre-filled
   * from a voided one — no id, no file — saved by whoever copies it, under the
   * create's own rules.
   */
  async function startCopy(id: string): Promise<boolean> {
    if (!UUID_SHAPE.test(id)) {
      toast.info(t("copy.notVoided"));
      return false;
    }
    const session = beginFormSession();
    try {
      const rec = await api.getActivityRecord(id);
      // A later action owns the form now; this copy would overwrite it.
      if (!formSessions.isCurrent(session)) return false;
      if (rec.status !== "voided") {
        toast.info(t("copy.notVoided"));
        return false;
      }
      const values = copyPrefill(rec);
      resetForm();
      setCopying(true);
      setCopyTuple({
        category: values.category,
        activityType: values.activityType || null,
        geography: isProvenanceSnapshot(rec.calculation) ? rec.calculation.geographyCode : null,
      });
      setSubsidiaryId(values.subsidiaryId);
      setLocationId(values.locationId);
      setReportingYear(values.reportingYear);
      setReportingPeriod(values.reportingPeriod);
      setPeriodValue(values.periodValue);
      setCategory(values.category as Category);
      setActivityType(values.activityType);
      openPair(values.category, values.activityType || null);
      activity.setValue(values.activityValue);
      setActivityUnit(values.activityUnit);
      setUnitCategory(values.category);
      setOwnUnit(values.activityUnit);
      setOwnBasis(gasInputsFromRecord(values.category, values.parameters).cvBasis);
      // A copy is a new record: it creates, so no stored block is removed.
      setOpenedWithSelfGeneration(false);
      setSelfGeneration(selfGenerationFormFromRecord(values));
      setSelfGenerationEpoch((n) => n + 1);
      setContext((values.input as ContextValues | null) ?? {});
      setContextEpoch((n) => n + 1);
      if (hasContextValue(values.input) || hasReadingDate(values.category, values.parameters)) setContextOpen(true);
      resetInputs(values.category, values.parameters);
      setStoredGas(values);
      readGasRuleAgain(values.category);
      // A copy is a new record: its lines keep no stored device, and one the
      // category no longer offers is cleared (PR #360 review).
      setEquipment((lines) => linesForNewRecord(lines, values.category));
      toast.info(t("copy.loaded"));
      return true;
    } catch (e) {
      if (formSessions.isCurrent(session)) errorToast(e);
      return false;
    }
  }

  async function handleLogout() {
    await signOut();
  }

  /**
   * A write refused because the central reporter grant changed while the form
   * was open (task 4.1, spec "Changed grant"): the grant is read again, so the
   * companies and categories offered are the ones it names now. A company it
   * no longer names leaves the form; a grant that ended sends the session to
   * the picker (`GET /me` drops the stale selection).
   */
  async function refreshGrant() {
    try {
      const fresh = await api.me();
      setUser(fresh);
      toast.info(t("centralReporterEntry.grantChanged"));
      const next = companyAfterGrantChange(entryNodes(grantCompaniesInView(subsidiaries, fresh)), subsidiaryId);
      if (next !== subsidiaryId) {
        beginFormSession();
        setSubsidiaryId(next);
        setLocationId("");
        setLinkedCategory(null);
      }
    } catch (e) {
      errorToast(e);
    }
  }

  const isBusy = saving !== null;

  function alignReporterCompany(next: Category) {
    if (canSwitchReporterCompany) {
      const companies = entryNodes(grantCompaniesInView(subsidiaries, user, next));
      if (!companies.some(company => company.id === subsidiaryId)) {
        beginFormSession();
        setSubsidiaryId(companies[0]?.id ?? "");
        setLocationId("");
      }
    }
  }

  /** The record's own gas entry again, after another category was chosen in Edit mode and not saved. */
  function restoreGas(held: GasSetAside) {
    setGasSetAside(null);
    setFuelPair(EMPTY_FUEL_PAIR);
    setPairOrigin(false);
    setPairLegacy(false);
    setCategory("Natural Gas");
    setActivityType(editingTuple?.activityType ?? "");
    resetInputs(null, null, "Natural Gas");
    setGasInputs(held.inputs);
    setStoredGas(held.stored);
    setGasUnitChosen(held.unitChosen);
    setGasFormer(held.former);
    setRefusedGasInputs(held.refused);
    activity.setValue(held.value);
    setQuantityFromMeter(held.valueFromMeter);
    setActivityUnit(held.unit);
    setUnitCategory("Natural Gas");
    setContext(held.context);
    setContextEpoch((n) => n + 1);
    toast.info(t("inputs.gas.restored"));
  }

  /** The picker's choice: the form's category and everything read by category. */
  function chooseCategory(next: Category) {
    setPendingGroup(null);
    alignReporterCompany(next);
    setLinkedCategory(null);
    // Back on the category the form already holds, after a look at another
    // group: the open record and everything typed stay as they are.
    if (next === category) return;
    if (editMode && editingTuple?.category === "Natural Gas") {
      if (category === "Natural Gas") {
        setGasSetAside({
          value: valueCheck.ok ? valueCheck.value : null, valueFromMeter: quantityFromMeter, unit: activityUnit,
          inputs: gasInputs, stored: storedGas, unitChosen: gasUnitChosen, former: gasFormer, refused: refusedGasInputs, context,
        });
      } else if (next === "Natural Gas" && gasSetAside) {
        restoreGas(gasSetAside);
        return;
      }
    }
    setFuelPair(EMPTY_FUEL_PAIR);
    setPairOrigin(false);
    setPairLegacy(false);
    // Another category reads the figure as something else (ng-kwh-engine review).
    if (activity.text.trim() !== "") {
      activity.setValue(null);
      toast.info(t("inputs.categoryReset"));
    }
    setCategory(next);
    setContext({});
    setContextEpoch((n) => n + 1);
    resetInputs(null, null, next);
    // Each typed category has its own list; a type chosen
    // for Fuel means nothing for Refrigerants.
    setActivityType("");
    // The unit list is category-scoped, so a unit that is
    // not offered for the new category would otherwise stay
    // selected and bind the Select to a value with no item —
    // a silently blank control, and a request the API now
    // rejects.
    const allowed = unitsForRecord(next, effectiveGeography);
    // In Edit mode the unit is chosen afresh for the new
    // category (BUG-R2-03): a kWh figure must not slide
    // into another category's kWh unnoticed.
    if (editMode || !allowed.some((u) => u.value === activityUnit)) {
      setActivityUnit(allowed[0]?.value ?? "kWh");
    }
  }

  /**
   * The fuel and usage chosen (D6): the pair's record decides the category
   * (Mobile Combustion, or `Fuel` for a stationary usage), the activity type
   * and the units. In Edit mode a change of usage is a change of category,
   * under its rules. Nothing is decided while a choice is missing.
   */
  function choosePair(next: FuelPair) {
    setFuelPair(next);
    setPairOrigin(true);
    const target = pairTarget(next);
    if (!target) {
      setActivityType("");
      return;
    }
    if (target.category !== category) {
      alignReporterCompany(target.category);
      setCategory(target.category);
      setUnitCategory(target.category);
      resetInputs(null, null, target.category);
    }
    setActivityType(target.activityType);
    // A pair priced in other units (litres ↔ kg or tonnes): the unit is picked
    // again and a typed quantity cleared, never re-read as the new unit's
    // (UAT2 BUG-R2-11, as the unit-narrowing effect does).
    if (!target.units.includes(activityUnit)) {
      setActivityUnit(target.units[0]!);
      if (activity.text.trim() !== "") {
        activity.setValue(null);
        toast.info(t("inputs.unitReset", { unit: unitSymbol(target.units[0]!) }));
      }
    }
  }

  /** "Add another fuel": the same company, site, year and period; fuel, usage and quantity cleared. */
  function addAnotherFuel() {
    const site = locationId;
    resetForm();
    setLocationId(site);
  }

  // Which categories the picker offers (inc26-roles-approval-chain, Decision
  // 6): a standard user only those ticked on their grant for the company.
  // A category a central reporter enters for the company is closed for its
  // own standard user (phase3 design D7): the notice in place of the form.
  // The grant's companies, whatever the category: choosing one sets the categories (task 4.1).
  // A retired company is offered to no new record; an opened record keeps its own listed.
  const selectableCompanies = entryNodes(grantCompaniesInView(subsidiaries, user ?? gateAccount), editingId ? subsidiaryId : null);
  const waitingForCategories = Boolean(eligibilityKey && eligible?.key !== eligibilityKey);
  const filteredByDeclaration = eligible?.key === eligibilityKey && categoryChoice.kind === "not_granted"
    && offeredCategories(user, subsidiaryId).includes(categoryChoice.category);
  const eligibilityFailed = !!eligibilityKey && failedEligibility === eligibilityKey;
  const categoryGateText = eligibilityFailed ? tCommon("routeError.title") : waitingForCategories ? tCommon("loading") : filteredByDeclaration ? tErrors("category_outside_boundary") : categoryGateMessage(
    categoryChoice,
    {
      company: selectedSubsidiary?.tradingName ?? selectedSubsidiary?.legalName ?? t("thisSubsidiary"),
      category: (value) => tCategories(value),
    },
    { t },
  );
  // A company whose grant does not tick the category the form holds moves the
  // form to the first one it ticks — never an open record or a copy, whose
  // category is the record's.
  const categoryFallback = editingId || copying || eligible?.key !== eligibilityKey ? null : fallbackCategory(categoryChoice, category, closedHere);
  useEffect(() => {
    if (!categoryFallback || pendingGroup) return;
    const parent = CATEGORY_PRESENTATION[0].nodes.find(node =>
      node.kind === "group" && node.children.some(child => child === categoryFallback));
    if (parent?.kind === "group") setPendingGroup(parent.key);
    else chooseCategory(categoryFallback);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only the fallback itself re-runs it
  }, [categoryFallback]);

  // "Manuel giriş" and "Toplu yükleme" (spec `bulk-upload` "Bulk upload is
  // offered where its category opens it"): both on a category that opens it
  // (Mobile Combustion), for a person who may enter it; manual entry alone
  // anywhere else, and while a record is open or copied.
  // Under the central reporter membership the common form follows the SELECTED
  // owning company (phase3-round2 PR2, task 4.1; item 27): its granted
  // categories alone, and Bulk upload only where it grants Mobile Combustion.
  const entryModes =
    categoryGateText === null && leafSelected && !editingId && !copying
      ? entryModesForSession(category, mayAuthorRecords(user), user, subsidiaryId)
      : (["manual"] as EntryMode[]);
  const bulkMode = effectiveEntryMode(entryMode, entryModes) === "bulk";
  const showEntryForm = categoryGateText === null && leafSelected && !bulkMode;
  // During a look at another group the typed fields are hidden, not unmounted:
  // a refused text would come back blank, and the save would take its value out.
  const keepEntryFields = categoryGateText === null && categoryOpen && !bulkMode;
  // Unmounted after all (another year's categories load), a field shows its last value again.
  useEffect(() => {
    if (!keepEntryFields) setRefusedContext(new Set());
  }, [keepEntryFields]);

  // The refusal's code says WHICH gap it is — no factor, a placeholder
  // refused, a conversion not loaded (LP3-03) — and is worded here, in the
  // current language. It names no "covered" year: the library's coverage is
  // the loaded releases', not one prototype year (QA BUG-01).
  const previewErrorShown: ErrorDescription | null = (() => {
    if (!previewError) return null;
    const { title, description } = describeError(previewError);
    return { title, ...(description ? { description } : {}) };
  })();

  // --- Render ---------------------------------------------------------------

  return (
    <div className="min-h-screen bg-background">
      <Sidebar />
      <main className="pl-[280px] transition-all duration-300">
        <div className="space-y-6 p-6">
          {/* Header */}
          <div className="flex items-start justify-between">
            <div>
              <h1 className="text-2xl font-semibold text-foreground">
                {t("title")}
              </h1>
              <p className="mt-1 text-sm text-muted-foreground">
                {t("subtitle")}
                {user ? ` · ${user.fullName} (${tRoles(`roles.${user.role}`)})` : ""}
              </p>
              {/* The records table is far below the form: a way to it from here (BUG-15). */}
              {/* A count read for another subsidiary is not this one's: unknown until its own arrives. */}
              {subsidiaryId && (
                <EntriesJump total={entriesTotal?.subsidiaryId === subsidiaryId ? entriesTotal.total : null} />
              )}
            </div>
            <SignOutButton onClick={handleLogout} />
          </div>

          <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
            {/* Left / center: form */}
            <div onChangeCapture={event => { if (!(event.target instanceof HTMLInputElement && event.target.name === "activityValue")) rememberFormBeforeEdit(); }} onClickCapture={event => {
              if (event.target instanceof Element && event.target.closest('[role="combobox"], [aria-pressed]')) rememberFormBeforeEdit();
            }} className={cn("space-y-6", bulkMode ? "lg:col-span-3" : "lg:col-span-2")}>
              {/* Scope selectors */}
              <Card>
                <CardHeader>
                  <CardTitle className="text-base">{t("reportingScope")}</CardTitle>
                </CardHeader>
                <CardContent className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <Field label={t("subsidiary")}>
                    {subsLoading ? (
                      <Skeleton className="h-9 w-full" />
                    ) : selectableCompanies.length === 0 ? (
                      // Every company retired (or none accessible): the empty state, not a blank picker.
                      <p className="text-sm text-muted-foreground">
                        {t("noSubsidiaries")}
                      </p>
                    ) : (
                      <Select
                        value={subsidiaryId}
                        onValueChange={(v) => {
                          // Every switch gives the form a new subject, so an
                          // answer still on its way (a second Copy, a Cancel)
                          // is dropped rather than refilling it (review P2).
                          beginFormSession();
                          setSubsidiaryId(v);
                          setLinkedCategory(null);
                          setLocationId("");
                          // A copy of a voided record may be filed under another
                          // subsidiary (BUG-R2-03): its values stay, and only the
                          // location — the old subsidiary's — goes.
                          if (copying && !editingId) return;
                          resetForm();
                        }}
                      >
                        <SelectTrigger>
                          <SelectValue placeholder={t("selectSubsidiary")} />
                        </SelectTrigger>
                        <SelectContent>
                          {selectableCompanies.map((s) => (
                            <SelectItem key={s.id} value={s.id}>
                              {s.tradingName ?? s.legalName} ({s.geographyCode})
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    )}
                  </Field>

                  {/* Reporting entity: whole subsidiary or one of its locations.
                      The chosen entity drives the factor geography (data_entry_page.md §5.2).
                      A bulk upload takes its entities from the file instead. */}
                  {!bulkMode && (
                  <Field label={t("location")}>
                    <Select
                      // A closed location stays no hidden choice: nothing is selected until one is picked.
                      value={locationClosed ? "" : locationId || "__whole__"}
                      onValueChange={(v) => setLocationId(v === "__whole__" ? "" : v)}
                      disabled={subsLoading || !subsidiaryId}
                    >
                      <SelectTrigger
                        aria-describedby={
                          movingTo ? "location-move-notice" : locationClosed ? "location-closed-notice" : undefined
                        }
                        aria-invalid={locationClosed || undefined}
                      >
                        <SelectValue placeholder={t("chooseLocation")} />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="__whole__">{t("wholeCompany")}</SelectItem>
                        {availableLocations.map((l) => (
                          <SelectItem key={l.id} value={l.id}>
                            {l.name} ({l.geographyCode})
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    {locationClosed && (
                      <p id="location-closed-notice" role="status" className="text-xs text-amber-700" data-testid="location-closed">
                        {t("locationClosed")}
                      </p>
                    )}
                    {/* Changing this on an open record MOVES it. Every other
                        field in this card starts a fresh record instead, so the
                        one that behaves differently has to say so — silently
                        re-attributing committed data on the next Save would be
                        worse than the duplicate this replaced. */}
                    {/* Mounted unconditionally, and never `display: none`.
                        A live region announces nothing if it is absent from the
                        accessibility tree when its text arrives — and `hidden`
                        removes it, so toggling that class made the region inert
                        while looking correct. Only the CHILDREN and the margin
                        toggle; an empty <p> occupies no space. This is the one
                        consequence warning on the page a keyboard user would
                        otherwise never hear, while the far less consequential
                        abandon path already announces itself via a toast. */}
                    <p
                      id="location-move-notice"
                      role="status"
                      className={cn(
                        "flex items-start gap-1.5 text-xs text-amber-700",
                        movingTo && "mt-1.5",
                      )}
                    >
                      {movingTo && (
                        <>
                          <MoveRight className="mt-0.5 h-3 w-3 shrink-0" />
                          <span>{movingTo}</span>
                        </>
                      )}
                    </p>
                  </Field>
                  )}

                  <Field label={t("reportingYear")}>
                    <Select
                      value={String(reportingYear)}
                      onValueChange={(v) => setReportingYear(Number(v))}
                    >
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {selectableReportingYears(reportingYear).map((y) => (
                          <SelectItem key={y} value={String(y)}>
                            {y}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>

                  <Field label={t("category")}>
                    {waitingForCategories || eligibilityFailed ? null : categoryChoice.kind === "none" ? (
                      // Nothing ticked for this company: no picker to offer.
                      <p className="text-sm text-muted-foreground" data-testid="category-none-assigned">
                        {t("categoryGate.noneShort")}
                      </p>
                    ) : (
                    <CategoryPicker
                      categories={categoryChoice.categories}
                      category={categoryChoice.kind === "not_granted" || !categoryChoice.categories.includes(category) ? null : category}
                      pending={pendingGroup}
                      onGroup={setPendingGroup}
                      onCategory={chooseCategory}
                      fuels={typesForForm("Fuel").map(type => t(`activityTypes.${type.value}` as ActivityTypeKey))}
                    />
                    )}
                    {selfGenerationRemovalNotice(editMode, openedWithSelfGeneration, category) && (
                      <p
                        role="status"
                        className="mt-1.5 flex items-start gap-1.5 text-xs text-amber-700"
                        data-testid="self-generation-removal-notice"
                      >
                        <AlertCircle className="mt-0.5 h-3 w-3 shrink-0" aria-hidden />
                        <span>{t("inputs.selfGeneration.removalNotice")}</span>
                      </p>
                    )}
                  </Field>

                  {categoryGateText === null && leafSelected && !bulkMode && (<>
                  {pairUi && (
                    <>
                      <Field label={tFuel("entry.fuel")}>
                        {/* "" (never undefined): a cleared pair shows its placeholder again — Radix keeps its last value for undefined. */}
                        <Select value={fuelPair.fuel} onValueChange={(v) => choosePair(chooseFuel(v as ManualFuel))}>
                          <SelectTrigger aria-label={tFuel("entry.fuel")} data-testid="fuel-pair-fuel">
                            <SelectValue placeholder={t("chooseOne")} />
                          </SelectTrigger>
                          <SelectContent>
                            {fuelsOffered(pairCategories).map((fuel) => (
                              <SelectItem key={fuel} value={fuel}>{tFuel(`fuels.${fuel}`)}</SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </Field>
                      <Field label={tFuel("entry.usage")}>
                        {fuelPair.usage === "marine" ? (
                          // Marine gas oil's one usage, fixed (C15).
                          <p className="py-2 text-sm" data-testid="fuel-pair-marine">{tFuel("usages.marine")}</p>
                        ) : (
                          <Select
                            value={fuelPair.usage}
                            disabled={!fuelPair.fuel}
                            onValueChange={(v) => choosePair({ ...fuelPair, usage: v as FuelEntryUsage })}
                          >
                            <SelectTrigger aria-label={tFuel("entry.usage")} data-testid="fuel-pair-usage">
                              <SelectValue placeholder={t("chooseOne")} />
                            </SelectTrigger>
                            <SelectContent>
                              {usagesOffered(fuelPair.fuel, pairCategories).map((usage) => (
                                <SelectItem key={usage} value={usage}>{tFuel(`usages.${usage}`)}</SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        )}
                        {missingChoice(fuelPair) && (
                          <p className="text-xs text-amber-700" role="status" data-testid="fuel-pair-missing">
                            {tFuel(missingChoice(fuelPair) === "fuel" ? "entry.chooseFuel" : "entry.chooseUsage")}
                          </p>
                        )}
                        {filedAsStationary(fuelPair) && (
                          <p className="text-xs text-muted-foreground" data-testid="fuel-pair-stationary">{tFuel("entry.stationaryLine")}</p>
                        )}
                        {marineGasOil && <p className="text-xs text-muted-foreground">{t("inputs.marineGasOilScope")}</p>}
                      </Field>
                    </>
                  )}
                  {isTypedCategory && !pairUi && (
                    // Labelled "Fuel or gas", never with the word "category":
                    // the e2e suite finds the Category field by that text. A
                    // TR mobile record names a vehicle mode instead (D6).
                    <Field label={vehicleModes ? t("vehicleMode") : t("fuelOrGas")}>
                      <Select value={activityType} onValueChange={setActivityType}>
                        <SelectTrigger aria-label={vehicleModes ? t("vehicleMode") : t("fuelOrGas")}>
                          <SelectValue
                            placeholder={
                              keepsLegacyUntyped
                                ? t("notSpecifiedLegacy")
                                : t("chooseOne")
                            }
                          />
                        </SelectTrigger>
                        <SelectContent>
                          {activityTypes.map((type) => (
                            <SelectItem key={type.value} value={type.value}>
                              {t(`activityTypes.${type.value}` as ActivityTypeKey)}
                            </SelectItem>
                          ))}
                          {offersOtherGas(category) && (
                            <SelectItem value={OTHER_GAS}>{t("inputs.fireSuppression.otherGas")}</SelectItem>
                          )}
                        </SelectContent>
                      </Select>
                      {/* UAT round 4, BUG-12: a gas the library does not price cannot be entered. */}
                      {otherGasChosen && (
                        <p className="text-xs text-amber-700" role="status" data-testid="other-gas-statement">
                          {t("inputs.fireSuppression.otherGasStatement")}
                        </p>
                      )}
                      {/* The option's meaning only: the figure of 0 is stated by a calculated preview, never before (PR #360 review). */}
                      {category === "Fire Suppression" && activityType === NO_GREENHOUSE_GAS && (
                        <p className="text-xs text-muted-foreground" data-testid="no-ghg-option">
                          {t("inputs.fireSuppression.noGreenhouseGasOption")}
                        </p>
                      )}
                      {/* What MGO covers and what it does not (Scope 1 only). */}
                      {marineGasOil && (
                        <p className="text-xs text-muted-foreground">{t("inputs.marineGasOilScope")}</p>
                      )}
                    </Field>
                  )}

                  {user?.role === "masterkey" && trRules && selectedSubsidiary && usesTrCalculationRules(selectedSubsidiary.geographyCode) && category === "Fugitive Gas" &&
                    entryDeclaration?.organisationId === user.organisationId && editableLeakageDeclaration(entryDeclaration, subsidiaryId, reportingYear) && (
                      <Dialog open={gasEditorOpen} onOpenChange={setGasEditorOpen}>
                        <Button type="button" variant="outline" onClick={() => setGasEditorOpen(true)}>{t("editLeakageComposition")}</Button>
                        <DialogContent>
                          <DialogHeader><DialogTitle>{t("editLeakageComposition")}</DialogTitle></DialogHeader>
                          <AnnualEditor key={JSON.stringify([user.id, user.organisationId, subsidiaryId, reportingYear, locale])}
                            company={subsidiaryId} year={reportingYear} locale={locale} onSaved={() => setPreviewNonce(n => n + 1)} />
                        </DialogContent>
                      </Dialog>
                    )}

                  <div className="grid grid-cols-2 gap-4">
                    <Field label={t("period")}>
                      <Select
                        value={reportingPeriod}
                        onValueChange={(v) =>
                          handlePeriodChange(v as ReportingPeriod)
                        }
                        // Annual by the capacity method (D7); an opened record
                        // that is not may still be moved.
                        disabled={refrigerantMode && !editingId}
                      >
                        <SelectTrigger>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {PERIODS.map((p) => (
                            <SelectItem key={p} value={p}>
                              {tPeriods(`granularity.${p}`)}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </Field>
                    <Field label={t("periodValue")}>
                      <Select value={periodValue} onValueChange={setPeriodValue}>
                        <SelectTrigger>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {PERIOD_VALUES[reportingPeriod].map((v) => (
                            <SelectItem key={v} value={v}>
                              {tPeriods(`values.${v}`)}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </Field>
                  </div>

                  {/* What actually decides the emission factor.
                      Round-1 DE-6 asked for Türkiye as a selectable "grid
                      region"; the field they were looking at was metadata that
                      never reached the engine. The geography is not a per-record
                      choice — it comes from the reporting entity (data_entry_page.md §5.2) — so
                      the honest fix is to show it, and to say where it came
                      from, rather than offer a control that changes nothing. */}
                  {effectiveGeography && (
                    <p className="text-xs text-muted-foreground">
                      {t("factorGeography")}{" "}
                      <span className="font-mono">{effectiveGeography}</span> —{" "}
                      {t("factorGeographySource", {
                        geography: geographyName(effectiveGeography, tGeography),
                        source: selectedLocation
                          ? t("locationSource", { name: selectedLocation.name })
                          : t("subsidiarySource", {
                              name:
                                selectedSubsidiary?.tradingName ??
                                selectedSubsidiary?.legalName ??
                                t("thisSubsidiary"),
                            }),
                      })}
                    </p>
                  )}
                  </>)}
                </CardContent>
              </Card>

              {/* "Manuel giriş" and "Toplu yükleme" on a category that opens bulk
                  upload — for the central reporter too, where the selected
                  company grants it (item 27). */}
              {entryModes.length > 1 && (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2" role="group" aria-label={t("entryMode.label")} data-testid="entry-mode">
                  {entryModes.map((mode) => {
                    const chosen = (mode === "bulk") === bulkMode;
                    return (
                      <button
                        key={mode}
                        type="button"
                        aria-pressed={chosen}
                        disabled={isBusy}
                        onClick={() => setEntryMode(mode)}
                        className={cn(
                          "flex items-start gap-3 rounded-xl border bg-card p-4 text-left shadow-sm transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                          chosen && "border-emerald-500 bg-emerald-500/5 hover:bg-emerald-500/10",
                        )}
                        data-testid={`entry-mode-${mode}`}
                      >
                        {mode === "bulk" ? (
                          <Upload className={cn("mt-0.5 h-5 w-5 shrink-0", chosen ? "text-emerald-600" : "text-muted-foreground")} aria-hidden />
                        ) : (
                          <PenLine className={cn("mt-0.5 h-5 w-5 shrink-0", chosen ? "text-emerald-600" : "text-muted-foreground")} aria-hidden />
                        )}
                        <span className="space-y-0.5">
                          <span className="block text-sm font-semibold text-foreground">{t(mode === "bulk" ? "entryMode.bulk" : "entryMode.manual")}</span>
                          <span className="block text-xs text-muted-foreground">{t(mode === "bulk" ? "entryMode.bulkHint" : "entryMode.manualHint")}</span>
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}

              {/* Not assigned (inc26-roles-approval-chain): a standard user is
                  offered only the categories ticked on their grant for the
                  company; with none, or on a link to another, the page says
                  who assigns them and shows no form. */}
              {categoryGateText !== null && categoryChoice.kind !== "closed" && (
                <Card className="border-amber-300 bg-amber-50/60" data-testid="category-not-assigned">
                  <CardContent className="flex items-start gap-2 pt-5 text-sm text-amber-900">
                    <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
                    <span role="status">{categoryGateText}</span>
                    {eligibilityFailed && <Button type="button" variant="outline" onClick={() => setEligibilityAttempt(n => n + 1)}>{tCommon("routeError.retry")}</Button>}
                  </CardContent>
                </Card>
              )}
              {/* Entered by a central reporter (phase3 design D7): no form; the
                  user's earlier records of the category stay listed below. */}
              {categoryGateText !== null && categoryChoice.kind === "closed" && (
                <Card className="border-sky-300 bg-sky-50/60" data-testid="category-closed">
                  <CardContent className="flex items-start gap-2 pt-5 text-sm text-sky-900">
                    <Info className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
                    <span role="status">{categoryGateText}</span>
                  </CardContent>
                </Card>
              )}

              {/* Activity value — the calc driver */}
              <Card hidden={!showEntryForm} className={!showEntryForm ? "hidden" : undefined}>
                <CardHeader>
                  <CardTitle className="text-base">{t("activityData")}</CardTitle>
                </CardHeader>
                <CardContent className="space-y-4">
                  {keepEntryFields && (<>
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-[1fr_220px]">
                    <Field label={refrigerantMode ? t("inputs.total") : t("activityValue")}>
                      {refrigerantMode ? (
                        // The record's quantity is its lines' total capacity
                        // (D7): shown, never typed, so the two cannot disagree.
                        <>
                          <Input
                            readOnly
                            value={formatNumber(numericValue, locale, KG_DISPLAY)}
                            aria-describedby="activity-total-note"
                            data-testid="equipment-total"
                          />
                          <p id="activity-total-note" className="mt-1 text-xs text-muted-foreground">
                            {t("inputs.totalHelp")}
                          </p>
                        </>
                      ) : (
                      <>
                      {/* Text, not type="number": a number input reads and
                          writes the browser's convention, not the user's, and
                          silently drops what it cannot parse. The value is read
                          here by the user's locale (D15, lib/i18n/number.ts). */}
                      <Input
                        type="text"
                        inputMode="decimal"
                        autoComplete="off"
                        name="activityValue"
                        placeholder={t("activityValuePlaceholder")}
                        value={activityValue}
                        // Not `onChange`: React keeps that one back when the text pasted in is the one already there.
                        onInput={({ currentTarget }) => {
                          setAmountBaseline(previous => previous ?? activityValue);
                          activity.setText(currentTarget.value);
                          setQuantityFromMeter(false);
                          // Typed beside a calorific value that v3.1 has no field for.
                          if (formerGasShown && gasTypedEntry() !== null) noteFormerGasEdit();
                        }}
                        onBlur={() => {
                          activity.blur();
                          // Left blank with both indexes given: their difference.
                          if (gasV31 && activityUnit === "cubic_metres" && !gasUnitPending && activity.text.trim() === "") {
                            fillFromIndexes(gasInputs, { blank: true, fromIndexes: false });
                          }
                        }}
                        aria-invalid={activityValue.trim() !== "" && !valueCheck.ok && !activity.typing}
                        aria-describedby="activity-value-note"
                      />
                      {/* What the other convention would have read is named, so a
                          1000× misreading is visible before saving. */}
                      <DecimalNote
                        id="activity-value-note"
                        check={valueCheck}
                        otherReading={activity.otherReading}
                        locale={activity.locale}
                        typing={activity.typing}
                      />
                      {gasV31 && activityUnit === "cubic_metres" && !gasUnitPending && (
                        <MeterIndexLine
                          inputs={gasInputs}
                          quantity={valueCheck.ok ? valueCheck.value : null}
                          onUse={(difference) => {
                            activity.setValue(difference);
                            setQuantityFromMeter(true);
                          }}
                        />
                      )}
                      </>
                      )}
                    </Field>
                    <Field label={t("unit")}>
                      <Select value={gasUnitPending ? "" : activityUnit} onValueChange={handleUnitChange} disabled={gasQuestionAbroad}>
                        {/* Named: the Additional context card has a field labelled Unit too. */}
                        <SelectTrigger aria-label={t("unit")}>
                          <SelectValue placeholder={t("inputs.gas.chooseUnit")} />
                        </SelectTrigger>
                        <SelectContent>
                          {/* Scoped to the category: offering therms for
                              Electricity used to produce a plausible number
                              rather than an error. */}
                          {unitOptions.map((u) => (
                            <SelectItem key={u.value} value={u.value}>
                              {gasV31 && isGasUnitWording(u.value)
                                ? t(`inputs.gas.units.${u.value}`)
                                : tUnits(`label.${u.value}` as UnitLabelKey)}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </Field>
                  </div>
                  <p className="text-xs text-muted-foreground">{t("unitHelp")}</p>
                  {(() => {
                    const spec = ACTIVITY_UNITS.find(
                      (u) => u.value === activityUnit,
                    );
                    if (spec?.blocked) {
                      return (
                        <p className="mt-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-900">
                          {tUnits(`blocked.${spec.value}` as UnitBlockedKey)}
                        </p>
                      );
                    }
                    const note = conversionNote(preview, previewing || !hasValidInput || !!previewError, locale, t, sealDates);
                    return note ? <p className="mt-2 text-xs text-muted-foreground" data-testid="conversion-note">{note}</p> : null;
                  })()}
                  {gasToConfirm && <GasConfirmation entry={gasToConfirm} chosen={gasUnitChosen} />}
                  {inputMode === "natural_gas_energy" && (
                    <CalorificBasisChoice
                      basis={gasInEffect.cvBasis}
                      quantity={valueCheck.ok ? valueCheck.value : null}
                      unit={activityUnit}
                      reference={reference}
                      previewed={previewedNetSource(preview)}
                      // A refused price leaves no derived figure, whatever the reference read holds.
                      priceRefused={previewError !== null}
                      issue={gasEnergyProblem}
                      // The figure is the bill's; the basis says how to read it, so it stays.
                      onChange={setGasBasis}
                    />
                  )}
                  {gasQuestionAbroad && (
                    <div className="flex flex-wrap items-center gap-x-2 text-xs text-destructive">
                      <p role="alert" data-testid="gas-move-unconfirmed">{t("inputs.gas.moveUnconfirmed")}</p>
                      {gasRuleLostAbroad && (
                        <Button type="button" variant="link" size="sm" className="h-auto p-0 text-xs" onClick={() => setReferenceAttempt((n) => n + 1)}>
                          {t("inputs.gas.ruleRetry")}
                        </Button>
                      )}
                    </div>
                  )}
                  {meterReadingAtRisk && (
                    <p role="alert" className="text-xs text-destructive" data-testid="gas-move-refused">{t("inputs.gas.moveRefused")}</p>
                  )}
                  {(gasRuleNeeded || (inputMode === "natural_gas" && gasRule === null)) && reference.status === "loading" && (
                    <p className="text-xs text-muted-foreground" role="status">{t("inputs.referenceLoading")}</p>
                  )}
                  {gasRuleNeeded && reference.status !== "loading" && (
                    <div role="alert" className="flex flex-wrap items-center gap-x-2 text-xs text-destructive" data-testid="gas-rule-unread">
                      <span>
                        {t(reference.status === "failed" ? "inputs.gas.ruleUnread" : "inputs.gas.ruleFormer")}
                        {/* In Edit mode another category would re-file this record, without its inputs. */}
                        {reference.status !== "failed" && !editMode && ` ${t("inputs.gas.ruleFormerLeave")}`}
                      </span>
                      <Button type="button" variant="link" size="sm" className="h-auto p-0 text-xs" onClick={() => setReferenceAttempt((n) => n + 1)}>
                        {t("inputs.gas.ruleRetry")}
                      </Button>
                    </div>
                  )}
                  {inputMode === "natural_gas" && gasV31 && !gasUnitPending && (
                    <NaturalGasVolumeInputs
                      unit={activityUnit}
                      inputs={gasInputs}
                      refused={refusedGasInputs}
                      reference={reference}
                      factorAsked={factorAsked}
                      epoch={inputsEpoch}
                      onChange={changeGasInputs}
                    />
                  )}
                  {formerGasShown && (
                    <NaturalGasInputs
                      unit={activityUnit}
                      inputs={gasInputs}
                      refused={refusedGasInputs}
                      reference={reference}
                      issue={gasProblem}
                      epoch={inputsEpoch}
                      onChange={changeGasInputs}
                    />
                  )}
                  {refrigerantMode && (
                    <EquipmentLines
                      category={category}
                      lines={equipment}
                      reference={reference}
                      issue={equipmentProblem}
                      epoch={inputsEpoch}
                      onChange={(id, next) =>
                        setEquipment((prev) => prev.map((line) => (line.id === id ? { ...line, ...next } : line)))
                      }
                      onAdd={() => setEquipment((prev) => [...prev, newEquipmentLine(nextLineId(), newLineUnit(category))])}
                      onRemove={(id) => setEquipment((prev) => prev.filter((line) => line.id !== id))}
                    />
                  )}
                  </>)}
                  {/* Hidden, not unmounted, off Electricity: its fields keep their text (design 8). */}
                  <div hidden={recordParameterShape(category) !== "electricity"}>
                    <SelfGenerationInputs
                      form={selfGeneration}
                      issue={selfGenerationProblem}
                      balance={selfGenerationEnergyBalance}
                      epoch={selfGenerationEpoch}
                      onChange={(next, field, refused) => {
                        setSelfGeneration((prev) => ({ ...prev, ...next }));
                        if (field === null) return;
                        setRefusedSelfGeneration((prev) => {
                          if (prev.has(field) === refused) return prev;
                          const out = new Set(prev);
                          if (refused) out.add(field);
                          else out.delete(field);
                          return out;
                        });
                      }}
                    />
                  </div>
                </CardContent>
              </Card>

              {showEntryForm && (<>
              {/* Evidence document (BUG-R2-05): always shown. A saved record's
                  vault uploads to it; on a record not saved yet the files are
                  held and the save that creates the record uploads them. For
                  evidence-required categories a file must be attached before
                  the record can be submitted (FR §4.1, K3). */}
              <EvidenceVault
                key={editingId ? `${editingId}:${evidenceVersion}` : "held"}
                saved={editingRecord}
                category={category}
                onCountChange={handleEvidenceCountChange}
                onShareWithYear={gasShortcut?.offered ? startShareWithYear : null}
                // An auditor does not author records (`record.author`; they
                // only read) and the evidence API 403s
                // them, so offering upload/delete controls here only produced
                // a button that always failed.
                canManage={mayAuthorRecords(user)}
                heldFiles={heldFiles}
                onHeldFilesChange={setHeldFiles}
                failedFiles={failedUploads && failedUploads.recordId === editingId ? failedUploads.files : []}
                // Only for the record the list is about: a Retry answering after
                // the user moved to another record must not relabel that
                // record's failed files as this one's (security review P3).
                // Removes ONE file from the list as it is now, never a list the
                // vault computed earlier: a Retry that lands after another file
                // was removed must not bring that one back (owner review P2).
                onFailedFileDone={(recordId, file) =>
                  setFailedUploads((prev) => {
                    if (!prev || prev.recordId !== recordId) return prev;
                    const files = prev.files.filter((f) => f !== file);
                    return files.length > 0 ? { recordId, files } : null;
                  })
                }
                busy={isBusy}
              />
              </>)}

              {keepEntryFields && (<>
              {/* Optional context — demo extras stored into `input` */}
              {/* Collapsed until wanted (BUG-R2-05); opened for a record that
                  holds a value, and by a save it blocks. Hidden, never
                  unmounted: a number field keeps its typed text and its refusal
                  note, so a refused value cannot vanish behind a closed toggle
                  while it still blocks the save (owner review P2). */}
              <Card data-testid="context-section" hidden={!showEntryForm} className={!showEntryForm ? "hidden" : undefined}>
                <CardHeader className="flex flex-row items-center justify-between gap-3">
                  <button
                    type="button"
                    aria-expanded={contextOpen}
                    aria-controls={contextPanelId}
                    onClick={() => setContextOpen((open) => !open)}
                    className="flex flex-1 items-center gap-2 rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <ChevronDown
                      className={cn("h-4 w-4 shrink-0 text-muted-foreground transition-transform", !contextOpen && "-rotate-90")}
                      aria-hidden
                    />
                    <CardTitle className="text-base">{t("context.title")}</CardTitle>
                  </button>
                  <Badge
                    variant="outline"
                    className="border-amber-500/30 bg-amber-500/10 text-amber-600"
                  >
                    {t("context.badge")}
                  </Badge>
                </CardHeader>
                <div id={contextPanelId} hidden={!contextOpen}>
                <CardContent className="space-y-4">
                  {gasV31 && inputMode !== null && (
                    <ReadingDates inputs={gasInputs} refused={refusedGasInputs} epoch={inputsEpoch} onChange={changeGasInputs} />
                  )}
                  {CONTEXT_FIELDS[contextSet].map((f) => {
                    const key = contextFieldMessageKey(contextSet, f);
                    const label = t(`${key}.label` as ContextFieldKey<"label">);
                    const placeholder = f.placeholder ? t(`${key}.placeholder` as ContextFieldKey<"placeholder">) : undefined;
                    // A text, date or note field's label names its box: a click on
                    // the label focuses it, and a screen reader reads the box by
                    // its visible name (review of 3ebe20d5). The number and select
                    // fields are composed controls and are not tied here.
                    const inputId =
                      f.type === "text" || f.type === "date" || f.type === "textarea" ? `context-field-${f.id}` : undefined;
                    return (
                      <Field key={f.id} label={label} htmlFor={inputId}>
                        {f.type === "select" ? (
                          <Select
                            value={String(context[f.id] ?? "")}
                            onValueChange={(v) =>
                              setContext((prev) => ({ ...prev, [f.id]: v }))
                            }
                          >
                            <SelectTrigger>
                              <SelectValue placeholder={t("context.selectPlaceholder")} />
                            </SelectTrigger>
                            <SelectContent>
                              {(f.options ?? []).map((opt) => (
                                <SelectItem key={opt.value} value={opt.value}>
                                  {opt.key ? t(`context.options.${opt.key}`) : opt.value}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        ) : f.type === "textarea" ? (
                          <Textarea
                            id={inputId}
                            placeholder={placeholder}
                            value={String(context[f.id] ?? "")}
                            onChange={(e) =>
                              setContext((prev) => ({
                                ...prev,
                                [f.id]: e.target.value,
                              }))
                            }
                          />
                        ) : f.type === "number" ? (
                          <ContextNumberField
                            key={`${contextEpoch}:${contextSet}:${f.id}`}
                            id={f.id}
                            stored={context[f.id]}
                            placeholder={placeholder}
                            onChange={(value, refused) => {
                              if (!refused) setContext((prev) => ({ ...prev, [f.id]: value }));
                              setRefusedContext((prev) => {
                                if (prev.has(f.id) === refused) return prev;
                                const next = new Set(prev);
                                if (refused) next.add(f.id);
                                else next.delete(f.id);
                                return next;
                              });
                            }}
                          />
                        ) : (
                          <Input
                            id={inputId}
                            type={f.type === "date" ? "date" : "text"}
                            placeholder={placeholder}
                            maxLength={f.maxLength}
                            value={String(context[f.id] ?? "")}
                            onChange={(e) =>
                              setContext((prev) => ({
                                ...prev,
                                [f.id]: e.target.value,
                              }))
                            }
                          />
                        )}
                      </Field>
                    );
                  })}
                </CardContent>
                </div>
              </Card>
              </>)}

              {showEntryForm && (<>
              {/* Anomaly warning + mandatory variance comment (VAR §4.3). Shown
                  once a save flags the value as deviating >±50% from history. */}
              {anomalyFlag && (
                <Card className="border-amber-300 bg-amber-50/60">
                  <CardContent className="space-y-3 pt-5">
                    <div className="flex items-start gap-2 text-sm text-amber-800">
                      <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                      <span>
                        {anomalyStatement(verdict, tAnomaly, locale).detail}{" "}
                        {t("anomaly.verifyAndExplain")}
                      </span>
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="variance-reason">{t("anomaly.varianceLabel")}</Label>
                      <Textarea
                        id="variance-reason"
                        value={varianceReason}
                        onChange={(e) => setVarianceReason(e.target.value)}
                        placeholder={t("anomaly.variancePlaceholder")}
                        rows={2}
                      />
                    </div>
                  </CardContent>
                </Card>
              )}

              {/* The other half of VAR §4, and the half that was invisible: a
                  saved record the rule could NOT run on, or ran on with only
                  one or two earlier periods. Rendering nothing here told the
                  author "fine" about a value nobody checked, or checked on
                  less than it looks. Neutral, not amber — this is the normal
                  state of a new series' first months and is not something to
                  act on. */}
              {editingId !== null &&
                !anomalyFlag &&
                anomalyStatement(verdict, tAnomaly, locale).qualified && (
                  <Card className="border-slate-200 bg-slate-50/60">
                    <CardContent className="flex items-start gap-2 pt-5 text-sm text-slate-600">
                      <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                      <span>
                        <span className="font-medium">
                          {anomalyStatement(verdict, tAnomaly, locale).headline}.
                        </span>{" "}
                        {anomalyStatement(verdict, tAnomaly, locale).detail}
                      </span>
                    </CardContent>
                  </Card>
                )}

              </>)}

              {/* Edit mode (BUG-R2-03): what the save will change, said before
                  it happens, and what becomes of the record's files. */}
              {editMode && editingId && (
                <Card className="border-primary/40 bg-primary/5" data-testid="edit-mode-band">
                  <CardContent className="space-y-3 pt-5 text-sm">
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex items-start gap-2">
                        <Pencil className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
                        <div>
                          <p className="font-medium text-foreground">
                            {t("editMode.title", { id: editingId.slice(0, 8) })}
                          </p>
                          <p className="text-muted-foreground">{t("editMode.hint")}</p>
                        </div>
                      </div>
                      <Button variant="ghost" size="sm" className="h-7 px-2" onClick={() => void cancelEdit()} disabled={isBusy}>
                        {t("editMode.cancel")}
                      </Button>
                    </div>
                    {showEntryForm && editLines.length > 0 && (
                      <ul role="status" className="list-disc space-y-1 pl-6 text-foreground">
                        {editLines.map((line) => (
                          <li key={line}>{line}</li>
                        ))}
                      </ul>
                    )}
                    {showEntryForm && plan.mode === "removeAll" && (
                      <div className="space-y-2 rounded-md border border-amber-300 bg-amber-50/60 p-3 text-amber-900">
                        <p className="font-medium">{t("editMode.evidence.removeAllTitle", { count: editFiles.length })}</p>
                        <ul className="list-disc pl-6">
                          {editFiles.map((f) => (
                            <li key={f.id}>{f.fileName}</li>
                          ))}
                        </ul>
                        <p>{t("editMode.evidence.deletionWarning")}</p>
                        <label className="flex items-center gap-2">
                          <Checkbox
                            checked={confirmRemoveAll}
                            onCheckedChange={(v) => setConfirmRemoveAll(v === true)}
                            aria-label={t("editMode.evidence.confirmRemoveAll", { count: editFiles.length })}
                          />
                          <span>{t("editMode.evidence.confirmRemoveAll", { count: editFiles.length })}</span>
                        </label>
                      </div>
                    )}
                    {showEntryForm && plan.mode === "choose" && (
                      <div className="space-y-2 rounded-md border border-border bg-background p-3">
                        <p className="font-medium text-foreground">{t("editMode.evidence.chooseTitle")}</p>
                        <p className="text-muted-foreground">{t("editMode.evidence.deletionWarning")}</p>
                        {editFiles.map((f) => (
                          <label key={f.id} className="flex items-center gap-2">
                            <Checkbox
                              checked={removedFiles.has(f.id)}
                              onCheckedChange={(v) =>
                                setRemovedFiles((prev) => {
                                  const next = new Set(prev);
                                  if (v === true) next.add(f.id);
                                  else next.delete(f.id);
                                  return next;
                                })
                              }
                              aria-label={t("editMode.evidence.removeFile", { fileName: f.fileName })}
                            />
                            <span>{t("editMode.evidence.removeFile", { fileName: f.fileName })}</span>
                          </label>
                        ))}
                      </div>
                    )}
                  </CardContent>
                </Card>
              )}

              {showEntryForm && (<>
              {/* Actions */}
              <div className="flex items-center justify-end gap-2">
                {editingId && (
                  <span className="mr-auto flex items-center gap-2 text-sm text-muted-foreground">
                    {t("editingDraft", { id: editingId.slice(0, 8) })}
                    {/* Edit mode on the open record (BUG-R2-03): its author only,
                        and never while already in it. */}
                    {!editMode && user && editingCreatedBy === user.id && mayAuthorRecords(user) && (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-7 gap-1 px-2"
                        onClick={() => setEditMode(true)}
                      >
                        <Pencil className="h-3.5 w-3.5" />
                        {t("rowActions.edit")}
                      </Button>
                    )}
                    {/* The only way out of edit mode used to be a successful
                        submit or a page reload — and a cell click can now put
                        you here without asking. */}
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-7 px-2"
                      onClick={() => resetForm()}
                    >
                      {t("startNewRecord")}
                    </Button>
                  </span>
                )}
                {/* A role that authors nothing (an auditor) is offered no
                    save: the API would refuse it (owner's review). */}
                {pairUi && editingId !== null && !isBusy && (
                  <Button variant="ghost" className="gap-2" onClick={addAnotherFuel} data-testid="add-another-fuel">
                    <Plus className="h-4 w-4" />
                    {tFuel("entry.addAnother")}
                  </Button>
                )}
                {mayAuthorRecords(user) && <Button
                  variant="outline"
                  className="gap-2"
                  onClick={handleSaveDraft}
                  disabled={isBusy || !maySave || saveBlocked}
                >
                  <Save className="h-4 w-4" />
                  {saving === "draft" ? t("saving") : t("saveDraft")}
                </Button>}
                {canSubmit && <Button
                  className="gap-2"
                  onClick={handleSubmit}
                  disabled={isBusy || !maySave || saveBlocked}
                >
                  <Send className="h-4 w-4" />
                  {saving === "submit" ? t("submitting") : t("submit")}
                </Button>}
              </div>
              </>)}

              {/* "Toplu yükleme" (phase3 design D12): the four-step upload in
                  place of the form, on a category that opens it. Every other
                  category offers manual entry alone — no upload box. */}
              {bulkMode && (
                <BulkUploadBox
                  key={JSON.stringify([eligibilityKey, category])}
                  category={category}
                  user={user}
                  onSent={() => {
                    // A package's records exist once formed: the selected
                    // company's records are read again.
                    if (subsidiaryId) void refreshRecords(subsidiaryId);
                  }}
                />
              )}
            </div>

            {/* Right: the live calculation preview. Kept in view beside a long form on wide screens
                (BUG-R2-05); below it on narrow ones. */}
            {!bulkMode && (
            <div className="space-y-6 lg:sticky lg:top-6 lg:max-h-[calc(100vh-3rem)] lg:self-start lg:overflow-y-auto">
              <PreviewCard
                previewing={previewing}
                preview={preview}
                error={previewErrorShown}
                hasValidInput={hasValidInput}
                waitingFor={gasUnitPending ? "previewWaitsUnit" : factorMissing && maySave ? "previewWaitsFactor" : null}
                gasComparison={gasComparison}
                geographyCode={effectiveGeography}
                sealDates={sealDates}
              />

            </div>
            )}
          </div>

          {/* Everything entered for this subsidiary, as one table under the
              form (BUG-R2-05): full width, so each row can show its value,
              unit, files and status, not just a label. */}
          <RecordsTable
            // Remounted per subsidiary, so a selection cannot survive a
            // switch. Without it, A -> B -> A resurrects ticks the user
            // made minutes ago, and a failed refetch leaves A's rows —
            // still tickable — under B's header.
            key={subsidiaryId}
            records={records}
            loading={recordsLoading}
            total={recordsTotal}
            hasMore={recordsCursor !== null}
            loadingMore={recordsLoadingMore}
            onLoadMore={() => void loadMoreRecords()}
            onOpen={(r) => loadRecord(r)}
            onEdit={(r) => loadRecord(r, "edit")}
            onRecall={(r) => setRecallTarget(r)}
            onCopy={(r) => void startCopy(r.id)}
            onOpenPackage={setOpenPackage}
            user={user}
            onSubmitted={() => void refreshRecords(subsidiaryId)}
            onEvidenceAttached={() => {
              void refreshRecords(subsidiaryId);
              setEvidenceVersion((v) => v + 1);
            }}
            filter={recordsFilter}
            onFilterChange={changeRecordsFilter}
            yearOptions={recordsYearOptions(selectableReportingYears(reportingYear), recordsFilter)}
            narrowed={isNarrowed(recordsFilter)}
            attachRequest={attachRequest}
            fetchedQueryKey={recordsFetchedQuery}
          />
        </div>
      </main>

      {/* A fuel package's sheet, opened from one of its records (fuel-batch-review). */}
      <PackageSheet
        batchId={openPackage}
        viewer={user}
        onClose={() => setOpenPackage(null)}
        onChanged={() => void refreshRecords(subsidiaryId)}
      />

      {/* Recall's confirmation (BUG-R2-03): a submitted record leaves the
          review queue and becomes the author's draft again. */}
      <Dialog open={recallTarget !== null} onOpenChange={(open) => !open && !recalling && setRecallTarget(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("recall.title")}</DialogTitle>
            <DialogDescription>
              {recallTarget
                ? t("recall.body", {
                    record: `${recordWords.period(recallTarget.periodValue)} ${recallTarget.reportingYear} ${tCategories(recallTarget.category as Category)}`,
                  })
                : null}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRecallTarget(null)} disabled={recalling}>
              {t("recall.cancel")}
            </Button>
            <Button onClick={() => void confirmRecall()} disabled={recalling}>
              {recalling ? t("recall.recalling") : t("recall.confirm")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

// --- Preview card -----------------------------------------------------------

function PreviewCard({
  previewing,
  preview,
  error,
  hasValidInput,
  waitingFor,
  gasComparison,
  geographyCode,
  sealDates,
}: {
  previewing: boolean;
  preview: ActivityCalculationSnapshot | null;
  error: ErrorDescription | null;
  hasValidInput: boolean;
  /** The one gas input the preview waits for, when nothing else is missing. */
  waitingFor: "previewWaitsUnit" | "previewWaitsFactor" | null;
  /** The volumes and energy to hold against the invoice, or null (specification v3.1). */
  gasComparison: NaturalGasQuantities | null;
  geographyCode: string | null;
  sealDates: SealDates | null;
}) {
  const t = useTranslations("dataEntry");
  const tCommon = useTranslations("common");
  const locale = useLocale();
  // Three decimals, but a small non-zero figure keeps its digits, so the kg
  // line and the normalised input never read 0 beside a positive figure
  // (0.1 g refilled is 0.0001 kgCO2e; PR #360 re-review).
  const numberFmt = { format: (n: number) => formatNumber(n, locale, tonnesDisplayOptions(n)) };
  return (
    <Card className="border-primary/20">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Calculator className="h-4 w-4 text-primary" />
          {t("previewTitle")}
        </CardTitle>
      </CardHeader>
      <CardContent>
        {!hasValidInput ? (
          <div className="flex items-start gap-2 py-4 text-sm text-muted-foreground">
            <Info className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{waitingFor ? t(`inputs.gas.${waitingFor}`) : t("previewPrompt")}</span>
          </div>
        ) : error ? (
          <div className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-sm text-amber-700">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <span className="space-y-1">
              <span className="block">{error.title}</span>
              {error.description && <span className="block text-xs text-amber-700/80">{error.description}</span>}
            </span>
          </div>
        ) : previewing || !preview ? (
          <div className="space-y-3">
            <Skeleton className="h-10 w-32" />
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-2/3" />
          </div>
        ) : !isCalculated(preview) ? (
          // The moment that has to be unambiguous: the user typed a valid
          // reading and no number came back. Saying so plainly — with the API's
          // own reason and what WILL still happen — is the difference between
          // "the app is broken" and "this category is tracked by invoice".
          <div className="space-y-4">
            <div className="flex items-start gap-2 rounded-lg border border-sky-500/30 bg-sky-500/10 p-3 text-sm text-sky-900">
              <Info className="mt-0.5 h-4 w-4 shrink-0" />
              <div className="space-y-1">
                <p className="font-medium">{tCommon("notCalculated")}</p>
                <p className="text-xs text-sky-900/80">{preview.reason}</p>
              </div>
            </div>
            <dl className="space-y-2 text-sm">
              <Row label={t("preview.emissionFactor")} value={tCommon("noFactor")} />
              <Row
                label={t("preview.recordedAs")}
                value={`${numberFmt.format(preview.inputValue)} ${unitSymbol(preview.inputUnit)}`}
              />
              {geographyCode && <Row label={t("preview.geography")} value={geographyCode} />}
            </dl>
            <p className="text-xs text-muted-foreground">
              {t("preview.invoiceRequired")}
              {isInvoiceTracked(preview.category) ? ` ${t("preview.invoiceCompleteness")}` : ""}
            </p>
          </div>
        ) : (
          <div className="space-y-4">
            <div>
              <div className="flex items-baseline gap-2">
                <span className="text-3xl font-bold text-foreground" data-testid="preview-tco2e">
                  {/* A small non-zero figure keeps its digits: 0.00024, never 0 (PR #360 review). */}
                  {formatNumber(preview.tCo2e, locale, tonnesDisplayOptions(preview.tCo2e))}
                </span>
                <span className="flex items-center gap-1 text-sm font-medium text-primary">
                  <Leaf className="h-4 w-4" />
                  tCO₂e
                </span>
              </div>
              <p className="mt-1 text-xs text-muted-foreground">
                {t("preview.scopeLine", { scope: preview.scope, kg: numberFmt.format(preview.kgCo2e) })}
              </p>
              {/* A zero priced by its own row: the agent holds no greenhouse gas (UAT round 4, BUG-12). */}
              {preview.category === "Fire Suppression" && "activityType" in preview && preview.activityType === NO_GREENHOUSE_GAS && (
                <p className="mt-1 text-xs text-muted-foreground" data-testid="preview-no-ghg">
                  {t("inputs.fireSuppression.noGreenhouseGas")}
                </p>
              )}
            </div>

            <Separator />

            {gasComparison && gasComparison.invoiceKwh !== null && (
              <div className="space-y-2 rounded-lg bg-secondary/60 p-2.5 text-sm" data-testid="gas-comparison">
                <dl className="space-y-2">
                  {preview.inputUnit === "cubic_metres" && gasComparison.correctedStdM3 !== null && (
                    <Row
                      label={t("inputs.gas.correctedVolume")}
                      value={formatNumber(gasComparison.correctedStdM3, locale, { maximumFractionDigits: 2 })}
                    />
                  )}
                  <Row
                    label={t("inputs.gas.invoiceEnergy")}
                    value={formatNumber(gasComparison.invoiceKwh, locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                  />
                </dl>
                <p className="text-xs text-muted-foreground">{t("inputs.gas.comparison")}</p>
              </div>
            )}

            <dl className="space-y-2 text-sm">
              <Row
                label={t("preview.emissionFactor")}
                value={`${formatNumber(preview.factorValue, locale, FACTOR_DIGITS)} ${preview.factorUnit}`}
              />
              <Row
                label={t("preview.normalisedInput")}
                value={`${numberFmt.format(preview.normalizedValue)} ${unitSymbol(preview.normalizedUnit)}`}
              />
              {(() => {
                // Leakage scaled by the company's gas composition (calc-engine-v2-1-conformance).
                const scaling = networkGasScaling(preview);
                return scaling ? (
                  <Row
                    label={t("preview.gasComposition")}
                    value={t("preview.gasCompositionValue", gasCompositionWords(scaling, locale))}
                  />
                ) : null;
              })()}
              {/* Specification v2.1 §2.6: no certificate or supplier factor is entered, so there is no market-based result. */}
              {preview.category === "Electricity" && (
                <Row label={t("preview.marketBased")} value={t("preview.noMarketBased")} />
              )}
              {isProvenanceSnapshot(preview) && (
                <Row label={t("preview.activity")} value={activityLabel(preview.category, preview.activityType, t)} />
              )}
              <Row label={t("preview.methodology")} value={preview.methodology} />
              <Row
                label={t("preview.source")}
                value={t("preview.sourceValue", { source: factorSourceLabel(preview.source), version: preview.version })}
              />
              <EquipmentMassTrace calculation={preview} />
{(() => {
                // The factor release's seal date (UAT round 2, S2), when the list knows it.
                const sealedAt = sealDateFor(sealDates, factorReleaseId(preview));
                return sealedAt ? (
                  <Row label={t("preview.sealedOn")} value={formatSealDate(sealedAt, locale)} />
                ) : null;
              })()}
              {geographyCode && (
                <Row label={t("preview.geography")} value={geographyCode} />
              )}
            </dl>

            {preview.conversionApplied && preview.inputUnit !== preview.normalizedUnit && (
              <div className="flex items-start gap-2 rounded-lg bg-secondary/60 p-2.5 text-xs text-muted-foreground">
                <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>
                  {t("preview.unitConverted", {
                    from: unitSymbol(preview.inputUnit),
                    to: unitSymbol(preview.normalizedUnit),
                  })}
                </span>
              </div>
            )}
            {/* A gross bill's reduction to net, by the factor release's own ratio (ng-kwh-engine). */}
            {grossToNetRatioOf(preview) !== null && (
              <div className="flex items-start gap-2 rounded-lg bg-secondary/60 p-2.5 text-xs text-muted-foreground" data-testid="gross-to-net-note">
                <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>
                  {(() => {
                    const ratio = formatNumber(grossToNetRatioOf(preview) as number, locale, { maximumFractionDigits: 6 });
                    const constant = grossKwhPerSm3Of(preview);
                    return constant === null
                      ? t("preview.grossToNet", { ratio })
                      : t("preview.grossToNetInvoice", { ratio, constant: formatNumber(constant, locale) });
                  })()}
                </span>
              </div>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

/**
 * An activity type as people read it ("Diesel", "Grid electricity"), from the
 * category's own list; `unspecified` is the lookup of a record entered before
 * fuels were tracked.
 */
function activityLabel(
  category: string,
  activityType: string,
  t: (key: "notSpecifiedLegacy" | `activityTypes.${keyof Messages["dataEntry"]["activityTypes"]}`) => string,
): string {
  if (activityType === UNSPECIFIED_ACTIVITY_TYPE) return t("notSpecifiedLegacy");
  const known = CATEGORY_ACTIVITY_TYPES[category as Category]?.types.some((type) => type.value === activityType);
  return known ? t(`activityTypes.${activityType as keyof Messages["dataEntry"]["activityTypes"]}`) : activityType;
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-2">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="text-right font-medium text-foreground">{value}</dd>
    </div>
  );
}

function Field({
  label,
  htmlFor,
  children,
}: {
  label: string;
  /** The id of the control the label names, where the field has one control of its own. */
  htmlFor?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="space-y-2">
      <Label htmlFor={htmlFor}>{label}</Label>
      {children}
    </div>
  );
}
