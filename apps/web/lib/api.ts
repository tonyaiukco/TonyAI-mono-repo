import {
  isOperatingMonth, isReportingYear, type LocationClosureResult, type CloseLocationRequest, type ReopenLocationRequest,
  type ConfirmLocationClosureRequest, type SetAnnualWaterRequest, type AnnualWaterResult,
  validDashboardDisplay, validDashboardSummary, validDashboardDetails,
  type DashboardDetailParams, type DashboardDetailResponse,
  type DashboardSummary,
} from "@/lib/types";
import type {
  SelectorTarget,
  SelectorPreferencesDTO,
  StaffOrganisationDTO,
  DeletionPreviewDTO,
  DeletedOrganisationDTO,
  BulkColumnsDTO,
  BulkMappingDTO,
  BulkPackagesResultDTO,
  BulkPreviewDTO,
  BulkOpenUploadsParams,
  BulkRecentUploadDTO,
  BulkRecentUploadsDTO,
  BulkUploadSummaryDTO,
  BoundaryDeclarationDTO,
  EntryCategoriesDTO,
  PutDeclarationCellRequest,
  PutDeclarationCellResult,
  CloseYearRequest,
  ReopenYearRequest,
  YearClosureDTO,
  BulkReleaseResultDTO,
  BulkSendResultDTO,
  BulkUploadDTO,
  BulkValuesDTO,
  BulkSubmitFuelBatchesRequest,
  BulkSubmitFuelBatchesResultDTO,
  FuelBatchDTO,
  FuelBatchAuditTrailDTO,
  FuelBatchDetailDTO,
  FuelBatchFilters,
  FuelBatchMetadataDTO,
  FuelBatchRowDTO,
  AcceptNoticeRequest,
  NoticeReceiptDTO,
  FuelPackageRowFilters,
  FuelPackageSummaryDTO,
  FuelPackageRowsDTO,
  FuelPackagesEvidenceUploadDTO,
  SubmitFuelBatchRequest,
  WithdrawFuelBatchRequest,
} from "@/lib/types";
import type {
  CompanyTreeDTO,
  CreateOrganisationRequest,
  CreateOrganisationResponse,
  MembershipRowDTO,
  MoveTreeNodeRequest,
  RestoreAccessRequest,
  RetireTreeNodeRequest,
  AcceptInvitationRequest,
  AcceptInvitationResponse,
  InvitationOpenDTO,
  InvitationOpenRequest,
  ReleaseParametersDTO,
  FactorCoverageDTO,
  SealedFactorReleaseDTO,
  ReleaseParametersQuery,
  ActivityRecordDTO,
  EvidenceAssistantRecordDTO,
  FuelBatchEvidenceUploadDTO,
  RecordAuditTrailDTO,
  ApproveInput,
  StartReviewInput,
  CaptureReportDatasetRequest,
  CreateInventoryBoundaryRequest,
  InventoryBoundaryVersionDTO,
  InventoryBoundaryVersionSummary,
  PutInventoryBoundarySubsidiaryRequest,
  IssueReportRequest,
  ReportDatasetList,
  ReportDatasetSummary,
  ReportIssuance,
  ReportIssuanceList,
  ReportIssuancePreview,
  ApiErrorCode,
  PasswordSetFlow,
  RecordPasswordSetRequest,
  ApiErrorParams,
  AuditLogDTO,
  AuthUser,
  ListAuditParams,
  ActivityRecordPageParams,
  ActivityRecordPageFilters,
  ActivityRecordPageItemDTO,
  ActivityRecordListMetadataDTO,
  CursorPage,
  CursorPageParams,
  PeriodLockPageParams,
  TargetPageParams,
  TargetProgressParams,
  DenominatorPageParams,
  Paginated,
  ActivityCalculationSnapshot,
  CalculationPreviewInput,
  CreateActivityRecordInput,
  CreateDenominatorInput,
  CreateLocationInput,
  CreatePeriodLockInput,
  CreateSubsidiaryInput,
  CreateTargetInput,
  DashboardKpi,
  BoundaryExclusionDTO,
  NetworkGasCompositionDTO,
  PutNetworkGasCompositionInput,
  NetworkGasCompositionsDTO,
  OrganisationDTO,
  RollUpResponse,
  UpdateConsolidationApproachInput,
  DenominatorDTO,
  EvidenceDTO,
  EvidenceDetachDTO,
  EvidenceUrlDTO,
  ImportBatchDetailDTO,
  ImportBatchDTO,
  LocationDTO,
  PeriodLockDTO,
  EmissionsSummary,
  EmissionsSummaryParams,
  ReportingContext,
  ReportingContextResponse,
  ReportingExportParams,
  ReportingIntensityData,
  ReportExportType,
  ReportMetaDTO,
  TargetDTO,
  TargetProgressDTO,
  SubsidiaryCompletenessDTO,
  TrackingMatrixDTO,
  RejectInput,
  VoidInput,
  SubsidiaryDTO,
  SubsidiaryLogoUrlDTO,
  SubsidiarySummaryDTO,
  UpdateActivityRecordInput,
  UpdateDenominatorInput,
  UpdateLocationInput,
  UpdateSubsidiaryInput,
  UpdateTargetInput,
  BulkSubmitReportDTO,
  UpdatePreferencesRequest,
  InviteUserRequest,
  ListUsersParams,
  PasswordResetRequest,
  RegistrationRequest,
  RegistrationStatus,
  ReplaceUserAccessRequest,
  UpdateUserRoleRequest,
  ListedUserDTO,
  UserSummaryDTO,
  CentralReporterGrantInput,
} from "@tonyai/shared-types";
import {
  BULK_OPEN_UPLOADS_FIRST_PAGE, DEFAULT_PAGE_LIMIT, INHERITED_COMPANIES_HEADER, MEMBERSHIP_HEADER, ORGANISATION_HEADER, TARGET_PROGRESS_MAX_IDS, isApiErrorCode, isCursorPage,
  REPORTING_CONTEXT_API_PATHS, REPORTING_CONTEXT_KEYS, GROUP_INTENSITY_METRICS,
  isReportingContext, matchesReportingContext,
} from "@tonyai/shared-types";
import { endingSessionHere } from "./session-watch";
import { SELECT_COMPANY_PATH, isSelectCompanyPath } from "./select-company-view";
import { answersSelection, membershipKeyFor, organisationIdFor, sameSelection, useReportingContextStore, type SelectedMembership } from "./store";
import { getSupabaseBrowserClient } from "./supabase";
import type { BulkChoicesRequest, BulkMappingUpdate, BulkSendRequest, BulkUploadPick, BulkValuesRequest } from "./bulk-requests";

// Preserve the old import path; shared-types is the canonical definition.
export type { EmissionsSummaryParams } from "@tonyai/shared-types";

const BASE_URL =
  process.env.NEXT_PUBLIC_API_BASE_URL ?? "http://localhost:3001/api/v1";

/**
 * The session's bearer token, and the selected membership as
 * `X-TonyAI-Membership` (phase3 design D3) when this session's user selected
 * one — never another person's selection left in the tab. With `by`, only
 * while that person is the one signed in: the request is theirs or nobody's.
 */
async function authHeaders(by?: string): Promise<Record<string, string>> {
  const supabase = getSupabaseBrowserClient();
  const { data } = await supabase.auth.getSession();
  if (by !== undefined && data.session?.user?.id !== by) throw new ApiError("The session that asked for this has ended.", 401);
  const token = data.session?.access_token;
  if (!token) return {};
  const selected = useReportingContextStore.getState().membership;
  const key = membershipKeyFor(selected, data.session?.user?.id);
  // phase3-round2-foundation: the organisation first, when the selection names one.
  const organisationId = organisationIdFor(selected, data.session?.user?.id);
  return {
    Authorization: `Bearer ${token}`,
    ...(organisationId ? { [ORGANISATION_HEADER]: organisationId } : {}),
    ...(key ? { [MEMBERSHIP_HEADER]: key } : {}),
  };
}

/**
 * What a screen says when the API answers 401: the session ended. The pages
 * that already handled it all used this sentence; it lives here so a new
 * error mapper cannot fall through to the raw "Unauthorized".
 */
export const SESSION_EXPIRED_MESSAGE = 'Your session has expired — please sign in again.';

/**
 * Error thrown by the API client. A screen branches on `code` (LP3-01's
 * registry in `@tonyai/shared-types`) and words it through the catalogue —
 * `describeApiError` in `lib/i18n/errors.ts` — never on `message`, the
 * server's English sentence, which is kept for logs and the K5 fallback.
 */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** Absent when the body had none this build knows: a proxy's non-JSON
     *  413, or a code from an API newer than this page. */
    readonly code?: ApiErrorCode,
    readonly params?: ApiErrorParams,
    /** Raw Retry-After value on a 429, if exposed by the API/proxy. PR B exposes
     * it through CORS. No automatic batch retry is implied. */
    readonly retryAfter?: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** Serialize LP4-05's page contracts without broadening a query: null site
 * means company-level, an empty cursor/targetIds is sent for the API to refuse,
 * and only the documented empty status set means no filter. */
const PAGE_KEYS = ["limit", "cursor"] as const satisfies readonly (keyof CursorPageParams)[];
// `awaitingMyDecision`: the review queue's default view (inc26-roles-approval-chain), sent as `true`.
// `inBatch`: `false` keeps a fuel batch's records out of the review queue's Records list (inc28-fuel-bulk D10).
// `queue`: the company or the masterkey review queue (phase3 design D6).
const ACTIVITY_FILTER_KEYS = ["subsidiaryId", "year", "period", "category", "status", "locationId", "periodValue", "scope", "search", "awaitingMyDecision", "inBatch", "queue"] as const satisfies readonly (keyof ActivityRecordPageFilters)[];
const ACTIVITY_PAGE_KEYS = [...PAGE_KEYS, ...ACTIVITY_FILTER_KEYS, "sort"] as const satisfies readonly (keyof ActivityRecordPageParams)[];
const PERIOD_LOCK_PAGE_KEYS = [...PAGE_KEYS, "subsidiaryId", "year", "period", "periodValue"] as const satisfies readonly (keyof PeriodLockPageParams)[];
const TARGET_PAGE_KEYS = [...PAGE_KEYS, "subsidiaryId"] as const satisfies readonly (keyof TargetPageParams)[];
const TARGET_PROGRESS_KEYS = ["targetIds"] as const satisfies readonly (keyof TargetProgressParams)[];
const DENOMINATOR_PAGE_KEYS = [...PAGE_KEYS, "subsidiaryId", "year"] as const satisfies readonly (keyof DenominatorPageParams)[];
const BULK_OPEN_UPLOADS_KEYS = [...PAGE_KEYS, "category", "open"] as const satisfies readonly (keyof BulkOpenUploadsParams)[];

// `satisfies` rejects unknown keys, but optional fields can still be omitted.
// Fail compilation if any endpoint forgets a key, including a future filter.
const _noMissingQueryKeys: never = null as unknown as (
  | Exclude<keyof CursorPageParams, (typeof PAGE_KEYS)[number]>
  | Exclude<keyof ActivityRecordPageFilters, (typeof ACTIVITY_FILTER_KEYS)[number]>
  | Exclude<keyof ActivityRecordPageParams, (typeof ACTIVITY_PAGE_KEYS)[number]>
  | Exclude<keyof PeriodLockPageParams, (typeof PERIOD_LOCK_PAGE_KEYS)[number]>
  | Exclude<keyof TargetPageParams, (typeof TARGET_PAGE_KEYS)[number]>
  | Exclude<keyof TargetProgressParams, (typeof TARGET_PROGRESS_KEYS)[number]>
  | Exclude<keyof DenominatorPageParams, (typeof DENOMINATOR_PAGE_KEYS)[number]>
  | Exclude<keyof BulkOpenUploadsParams, (typeof BULK_OPEN_UPLOADS_KEYS)[number]>
);
void _noMissingQueryKeys;

function boundedQuery(params: object, keys: readonly string[]): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (!keys.includes(key)) continue;
    if (value === undefined || (key === "status" && Array.isArray(value) && !value.length)) continue;
    if (value === null && key !== "locationId") {
      throw new ApiError("Invalid query parameter.", 400, "validation_failed");
    }
    search.set(key, value === null ? "none" : Array.isArray(value) ? value.join(",") : String(value));
  }
  const query = search.toString();
  return query ? `?${query}` : "";
}

/** Every bounded route answers one page shape (LP4-05 PR C). A response that
 * is not one — an old API's array, an oversized or non-progressing page —
 * fails explicitly instead of passing for complete history. This checks the
 * envelope, not each domain DTO. */
async function apiCursorPage<T>(path: string, params: CursorPageParams, keys: readonly string[] = PAGE_KEYS): Promise<CursorPage<T>> {
  const result = await apiFetch<unknown>(`${path}${boundedQuery(params, keys)}`);
  if (!isCursorPage(result) || result.limit !== (params.limit ?? DEFAULT_PAGE_LIMIT) ||
      (result.nextCursor !== null && result.nextCursor === params.cursor)) {
    throw new ApiError("The server returned an incompatible page response.", 502, "internal_error");
  }
  return result as CursorPage<T>;
}

/** Only plain string or finite-number values survive — a param is rendered
 *  into a sentence, so nothing else from a response body may reach one. */
function errorParams(raw: unknown): ApiErrorParams | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const params: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "string" || (typeof value === "number" && Number.isFinite(value))) {
      params[key] = value;
    }
  }
  return Object.keys(params).length > 0 ? params : undefined;
}

/**
 * Turn a failed response into an `ApiError` carrying the server's own sentence.
 *
 * Extracted because there were three byte-identical copies — in `apiFetch`, in
 * `uploadEvidence` and in the report download — and the two multipart/blob calls
 * this file gains next would have made five. The duplication exists at all
 * because `apiFetch` sets `Content-Type: application/json` unconditionally,
 * which suppresses the browser's multipart boundary, so a file upload cannot
 * go through the wrapper.
 *
 * RETURNS the error rather than throwing it, so every call site reads
 * `throw await apiError(res)`. A helper that throws is one a caller can
 * `await` without `throw` — or call without `await` — and both compile clean,
 * because `no-floating-promises` is deliberately off in this repo.
 */
export async function apiError(res: Response, options: { accountRead?: boolean } = {}): Promise<ApiError> {
  let message: string | string[] = `API ${res.status}`;
  let code: ApiErrorCode | undefined;
  let params: ApiErrorParams | undefined;
  try {
    const body = await res.json();
    message = body?.message ?? message;
    code = isApiErrorCode(body?.code) ? body.code : undefined;
    params = errorParams(body?.params);
  } catch {
    /* a 413 from the proxy, or any non-JSON body — keep the status sentence */
  }
  if (code === "notice_acknowledgement_required" && typeof window !== "undefined") {
    window.dispatchEvent(new Event("tonyai-notice-pending"));
  }
  if (res.status === 401 && (code === "account_disabled" || code === "session_revoked")) endSession(code);
  // A person in several organisations whose request named none, like one with
  // several companies: the picker (phase3-round2-foundation).
  if (code === "company_selection_required" || code === "organisation_selection_required") toCompanyPicker();
  // `access_changed`: a read whose company left the scope while it was answered.
  if (!options.accountRead && (isUnknownSelection(code) || code === "access_changed")) confirmSelection();
  return new ApiError(
    Array.isArray(message) ? message.join(", ") : String(message),
    res.status,
    code,
    params,
    res.status === 429 ? res.headers.get("Retry-After") ?? undefined : undefined,
  );
}

/** Where a disabled account lands: the sign-in page, which says why. */
export const ACCOUNT_DISABLED_PATH = "/login?reason=account_disabled";
/** Where a revoked session lands (the account was disabled since it began). */
export const SESSION_REVOKED_PATH = "/login?reason=session_revoked";
let endingSession = false;

/**
 * D19 (LP4-01): the API refuses a disabled account on its next request with
 * 401 `account_disabled`, and a token whose session began before the account's
 * sessions were revoked with 401 `session_revoked` — whatever the token still claims.
 * Every failed call (`apiFetch` and the multipart/blob calls alike) passes
 * through `apiError`, so this is the one place the session ends: the local
 * session is dropped (Auth has revoked it, so nothing server-side is needed)
 * and the browser goes to the sign-in page. Once, however many calls fail.
 */
function endSession(reason: "account_disabled" | "session_revoked"): void {
  if (endingSession || typeof window === "undefined") return;
  endingSession = true;
  // This tab leaves for the reason's page itself: the session watcher must not
  // send it to the plain sign-in page first.
  endingSessionHere(true);
  void getSupabaseBrowserClient()
    .auth.signOut({ scope: "local" })
    .catch(() => undefined)
    .finally(() => window.location.assign(reason === "account_disabled" ? ACCOUNT_DISABLED_PATH : SESSION_REVOKED_PATH));
}

export { SELECT_COMPANY_PATH };
let leavingForPicker = false;

/**
 * phase3 (design D3): a person with several memberships whose request named
 * none — the tab's selection was lost, or never made — is answered 409
 * `company_selection_required`. The selection is dropped and the browser goes
 * to the picker, once however many calls fail; on the picker itself only the
 * selection is dropped.
 */
function toCompanyPicker(): void {
  const { membership, forgetMembership } = useReportingContextStore.getState();
  // A dropped company names nothing already, and the picker still has to say so.
  if (!membership?.dropped) forgetMembership();
  if (leavingForPicker || typeof window === "undefined") return;
  if (isSelectCompanyPath(window.location.pathname)) return;
  leavingForPicker = true;
  window.location.assign(SELECT_COMPANY_PATH);
}

const isUnknownSelection = (code: ApiErrorCode | undefined) => code === "subsidiary_not_found" || code === "organisation_not_found";
let confirmingSelection = false;
/** The selection a request was refused under while a confirmation was out. */
let refusedMeanwhile: SelectedMembership | null = null;

/**
 * A request refused as an unknown company or organisation, or for access that
 * changed meanwhile: the one it asked for, or the selected one every request names. `GET /me` tells them apart —
 * it names nothing but the selection — and drops a lost one (`readAccount`),
 * on which the gate opens the picker from any screen. A selection that stands
 * changes nothing, so a screen is not read again. One read at a time, however
 * many calls fail; the refusal itself stays the caller's. A refusal that comes
 * while one is out may be later than what that read saw, so it is confirmed
 * once more afterwards, if the selection is still the one it was refused under.
 */
function confirmSelection(): void {
  const { membership } = useReportingContextStore.getState();
  if (typeof window === "undefined" || !membership || (membership.key === null && !membership.organisationId)) return;
  if (confirmingSelection) {
    refusedMeanwhile = membership;
    return;
  }
  confirmingSelection = true;
  void readAccount()
    .catch(() => undefined)
    .finally(() => {
      confirmingSelection = false;
      const refused = refusedMeanwhile;
      refusedMeanwhile = null;
      if (refused && sameSelection(refused, useReportingContextStore.getState().membership)) confirmSelection();
    });
}

const sessionUserId = async () => (await getSupabaseBrowserClient().auth.getSession()).data.session?.user?.id;
const readMe = () => accountFetch("/me");

/** An account answer, asked with the inherited companies this web can open and lose safely. */
function accountFetch(path: string, options: RequestInit = {}, only: SendOnly = {}): Promise<AuthUser> {
  return apiFetch<AuthUser>(path, { ...options, headers: { [INHERITED_COMPANIES_HEADER]: "true" } }, { accountRead: true, ...only });
}

/**
 * The account under the selection the tab holds when it is answered.
 *
 * A selection the API no longer knows (404), or answers another one for, is
 * dropped and the account read again with none, so the picker is offered and
 * says so (`dropMembership`) — the company alone, or, when the organisation
 * itself is gone, both. An answer read for a selection, or a session, that was
 * replaced meanwhile is read again: it would show, and could select, the
 * previous company. Each further read follows such a change, never a failure.
 *
 * `write` is a change answered with the account. It is made again only when it
 * was refused with the selection, and `repeat` answers null, sending nothing,
 * once it is no longer to be made.
 */
async function readAccount(write?: { send: () => Promise<AuthUser>; repeat: () => Promise<AuthUser | null> }): Promise<AuthUser> {
  const repeat = async () => (await write!.repeat()) ?? readMe();
  for (let read = write?.send ?? readMe; ;) {
    const askedBy = await sessionUserId();
    const asked = useReportingContextStore.getState().membership;
    let me: AuthUser;
    try {
      me = await read();
    } catch (error) {
      const store = useReportingContextStore.getState();
      if (!(error instanceof ApiError) || !isUnknownSelection(error.code) || !store.membership) throw error;
      // Another choice made while this was read: the refusal is not of it.
      if (sameSelection(store.membership, asked)) {
        const { userId, key, organisationId } = store.membership;
        if (error.code === "organisation_not_found" ? !organisationId : key === null) throw error; // nothing was named
        // A company that is gone leaves the person in its organisation, whose
        // current companies are then listed.
        store.dropMembership(userId, error.code === "subsidiary_not_found" ? organisationId : undefined);
      }
      const changing = read === write?.send || read === repeat;
      const samePerson = askedBy === await sessionUserId();
      // A refused change was the previous person's: the one signed in now neither repeats nor answers it.
      if (changing && !samePerson) throw error;
      read = changing ? repeat : readMe;
      continue;
    }
    const stillAskedBy = await sessionUserId();
    const { membership, dropMembership } = useReportingContextStore.getState();
    const unchanged = askedBy === stillAskedBy && sameSelection(membership, asked);
    if (unchanged && membership && !answersSelection(me, membership)) {
      dropMembership(membership.userId, me.selectedOrganisationId ?? undefined);
      // The organisation itself is gone, as with `organisation_not_found`: this
      // answer lists what is left and is of none of it.
      if (membership.organisationId && me.selectedOrganisationId === null) {
        read = readMe;
        continue;
      }
    }
    if (unchanged || (askedBy === stillAskedBy && membership?.key && answersSelection(me, membership))) return me;
    read = readMe;
  }
}

let preferenceWrites = 0;

/** Saves the caller's own preferences: as the person who asked, and never over a choice they made since. */
async function savePreferences(body: UpdatePreferencesRequest): Promise<AuthUser> {
  const turn = ++preferenceWrites;
  const by = await sessionUserId();
  // Nobody's choice: whoever signs in next did not make it.
  if (by === undefined) throw new ApiError("Nobody is signed in.", 401);
  const change: RequestInit = { method: "PATCH", body: JSON.stringify(body) };
  return readAccount({
    send: () => accountFetch("/me/preferences", change, { by }),
    repeat: () => accountFetch("/me/preferences", change, { by, unless: () => turn !== preferenceWrites })
      .catch((error: unknown) => { if (error instanceof Superseded) return null; throw error; }),
  });
}

/** Whom a request is sent for, and what is asked at the moment it would leave: true sends nothing. */
interface SendOnly { by?: string; unless?: () => boolean }
class Superseded extends Error {}

async function apiFetch<T>(path: string, options: RequestInit = {}, { by, unless, ...refusal }: { accountRead?: boolean } & SendOnly = {}): Promise<T> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(await authHeaders(by)),
    ...((options.headers as Record<string, string>) ?? {}),
  };
  if (unless?.()) throw new Superseded();
  const res = await fetch(`${BASE_URL}${path}`, { ...options, headers });
  if (!res.ok) throw await apiError(res, refusal);
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

/** Drop view-local status/search/sort/limit/cursor keys, but refuse unsupported
 * inventory narrowing, including null (company-level in legacy site filters).
 * Never coerce an invalid/empty selection into an unfiltered request. */
function reportingContext(params: ReportingContext): ReportingContext {
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    throw new ApiError("Invalid reporting context.", 400, "validation_failed");
  }
  const wider = params as unknown as Record<string, unknown>;
  if (["locationId", "period", "periodValue"].some((key) => wider[key] !== undefined)) {
    throw new ApiError("Unsupported reporting context filter.", 400, "validation_failed");
  }
  const context = Object.fromEntries(REPORTING_CONTEXT_KEYS.map((key) => [key, params[key]]));
  if (!isReportingContext(context)) {
    throw new ApiError("Invalid reporting context.", 400, "validation_failed");
  }
  return context;
}

async function apiReporting<T>(path: string, params: ReportingContext): Promise<ReportingContextResponse<T>> {
  // Capture before awaiting auth/network: a caller changing its object cannot
  // change the context against which this response is checked.
  const context = reportingContext(params);
  const result = await apiFetch<ReportingContextResponse<T>>(`${path}${boundedQuery(context, REPORTING_CONTEXT_KEYS)}`);
  if (!result || !matchesReportingContext(result.context, context) || result.data === undefined || result.data === null) {
    throw new ApiError("The server returned an incompatible reporting context.", 502, "internal_error");
  }
  return result;
}

/** Verify coverage and D14 at the new client boundary too. This validates the
 * envelope and coverage, not the server's emissions arithmetic. */
function validReportingIntensity(data: ReportingIntensityData, context: ReportingContext, readsOneCompany: boolean): boolean {
  if (!Array.isArray(data.selectedSubsidiaryIds) || !Array.isArray(data.metrics)) return false;
  const ids = data.selectedSubsidiaryIds;
  if (ids.some((id) => typeof id !== 'string' || !id.trim()) || new Set(ids).size !== ids.length) return false;
  if (context.subsidiaryId !== undefined && ids.some((id) => id !== context.subsidiaryId)) return false;
  // Physical metrics are one company's (D14): the request names it, or the
  // screen reads one company — selected, or a company role's own
  // (`intensityReadsOneCompany`, phase3-follow-ups-group-a D6) — and the answer
  // covers that one company alone.
  const oneCompany = context.subsidiaryId !== undefined || (readsOneCompany && ids.length === 1);
  const validMetrics = data.metrics.every((metric) => metric &&
    Number.isSafeInteger(metric.uncalculatedRecordCount) && metric.uncalculatedRecordCount >= 0 &&
    (oneCompany || (GROUP_INTENSITY_METRICS as readonly string[]).includes(metric.metric)) &&
    Array.isArray(metric.contributingSubsidiaryIds) && metric.contributingSubsidiaryIds.length > 0 &&
    new Set(metric.contributingSubsidiaryIds).size === metric.contributingSubsidiaryIds.length &&
    metric.contributingSubsidiaryIds.every((id) => ids.includes(id)));
  if (!validMetrics) return false;
  const groups = new Map<string, { units: Set<string>; contributors: Set<string> }>();
  for (const metric of data.metrics) {
    const group = groups.get(metric.metric) ?? { units: new Set<string>(), contributors: new Set<string>() };
    if (group.units.has(metric.unit)) return false;
    if (metric.contributingSubsidiaryIds.some((id) => group.contributors.has(id))) return false;
    group.units.add(metric.unit);
    metric.contributingSubsidiaryIds.forEach((id) => group.contributors.add(id));
    groups.set(metric.metric, group);
  }
  return true;
}

const dashboardPath = "/emissions/context/dashboard-completeness";
const present = (s: unknown): s is string => typeof s === "string" && s.trim().length > 0;

async function dashboardDetails(params: ReportingContext, selection: DashboardDetailParams) {
  const context = reportingContext(params);
  const { rowKind, rowId, displayCategory, cursor } = selection;
  const selector = { rowKind, rowId, displayCategory, cursor };
  if (!["company", "group"].includes(rowKind) || !present(rowId) || !validDashboardDisplay(displayCategory, context)
    || (cursor !== undefined && !present(cursor))) {
    throw new ApiError("Invalid dashboard selection.", 400, "validation_failed");
  }
  const query = boundedQuery({ ...context, ...selector }, [...REPORTING_CONTEXT_KEYS, "rowKind", "rowId", "displayCategory", "cursor"]);
  const membership = useReportingContextStore.getState().membership;
  const result = await apiFetch<DashboardDetailResponse>(dashboardPath + "/details" + query);
  if (membership !== useReportingContextStore.getState().membership || !result
    || !matchesReportingContext(result.context, context) || !validDashboardDetails(result.data, context, selector)) {
    throw new ApiError("Incompatible dashboard detail.", 502, "internal_error");
  }
  return result;
}

async function changeClosure(locationId: string, action: "close" | "confirm-closure" | "reopen", month: string | null) {
  const reopen = action === "reopen";
  if (!(reopen && month === null) && !isOperatingMonth(month)) {
    throw new ApiError("Invalid operating month.", 400, "location_operating_month_invalid");
  }
  const result = await apiFetch<LocationClosureResult>(`/locations/${encodeURIComponent(locationId)}/${action}`, {
    method: "POST", body: JSON.stringify(
      reopen ? { expectedLastOperatingMonth: month } : { lastOperatingMonth: month },
    ),
  });
  const closure = result?.closure;
  if (!closure || result.locationId !== locationId || !Array.isArray(closure.actions)
    || (action === "reopen"
      ? closure.state !== "open" || closure.lastOperatingMonth !== null || closure.retiredAt !== null || closure.retiredBy !== null
        || !closure.actions.every(value => value === "close")
      : closure.state !== "closed" || closure.lastOperatingMonth !== month || !present(closure.retiredAt)
        || !(present(closure.retiredBy) || (action === "confirm-closure" && closure.retiredBy === null))
        || !closure.actions.every(value => value === "reopen"))) {
    throw new ApiError("Incompatible closure result.", 502, "internal_error");
  }
  return result;
}

async function setAnnualWater(year: number, subsidiaryId: string, input: SetAnnualWaterRequest) {
  const { selected, expectedSelected, confirmAffectedRecords } = input;
  if (!isReportingYear(year) || typeof selected !== "boolean" || !(expectedSelected === null || typeof expectedSelected === "boolean")
    || (confirmAffectedRecords !== undefined && (selected || !Number.isSafeInteger(confirmAffectedRecords) || confirmAffectedRecords < 1))) {
    throw new ApiError("Invalid annual Water request.", 400, "validation_failed");
  }
  const result = await apiFetch<AnnualWaterResult>(
    `/boundary-declarations/${year}/companies/${encodeURIComponent(subsidiaryId)}/water`,
    { method: "PUT", body: JSON.stringify({ selected, expectedSelected, confirmAffectedRecords }) },
  );
  if (!result || result.subsidiaryId !== subsidiaryId || result.reportingYear !== year || result.selected !== selected
    || !(result.status === "applied" || (result.status === "confirmation_required" && !selected
      && Number.isSafeInteger(result.affectedRecords) && result.affectedRecords > 0))) {
    throw new ApiError("Incompatible Water result.", 502, "internal_error");
  }
  return result;
}

/** Cheap context invariants, not a replacement for server aggregation tests. */
function validReportingMatrix(data: TrackingMatrixDTO, context: ReportingContext): boolean {
  if (data.reportingYear !== context.year || !Array.isArray(data.rows)) return false;
  return data.rows.every((row) => row &&
    (context.subsidiaryId === undefined || row.subsidiaryId === context.subsidiaryId) &&
    Array.isArray(row.cells) && row.cells.every((cell) => cell &&
      (context.scope === undefined || cell.scope === context.scope) &&
      (context.category === undefined || cell.category === context.category)));
}

/** No legacy-route fallback: a pre-LP3-02 API must refuse the new request. */
async function downloadReportingReport(kind: ReportExportType, params: ReportingExportParams): Promise<void> {
  const context = reportingContext(params);
  const query = boundedQuery({ ...context, template: params.template,
    includeMethodologyNotes: params.includeMethodologyNotes, includeEvidenceSummary: params.includeEvidenceSummary,
  }, [...REPORTING_CONTEXT_KEYS, "template", "includeMethodologyNotes", "includeEvidenceSummary"]);
  const res = await fetch(`${BASE_URL}${REPORTING_CONTEXT_API_PATHS[kind]}${query}`, { headers: await authHeaders() });
  if (!res.ok) throw await apiError(res);
  await saveDownload(res, `tonyai-report-${context.year}.${kind === "excel" ? "xlsx" : kind}`);
}

function packageRowsPath(id: string, filters: FuelPackageRowFilters, download = false): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (download && (key === "offset" || key === "limit")) continue;
    if (value !== undefined && value !== "" && value !== false) query.set(key, String(value));
  }
  return `/fuel-batches/${encodeURIComponent(id)}/package-rows${download ? ".xlsx" : ""}${query.size ? `?${query}` : ""}`;
}

/** Save a download under the name the server gave it (`Content-Disposition`), else `fallback`. */
async function saveDownload(res: Response, fallback: string): Promise<void> {
  const blob = await res.blob();
  const disposition = res.headers.get("Content-Disposition") ?? "";
  const filename = /filename="([^"]+)"/.exec(disposition)?.[1] ?? fallback;
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

/** An issued report's retained PDF, or its workbook or CSV written from its retained dataset (LP4-03 K5). */
async function downloadIssuance(issuanceId: string, format: IssuedFileFormat): Promise<void> {
  const res = await fetch(`${BASE_URL}/report-issuances/${encodeURIComponent(issuanceId)}/${format}`, { headers: await authHeaders() });
  if (!res.ok) throw await apiError(res);
  await saveDownload(res, `tonyai-report-${issuanceId.slice(0, 8)}.${format}`);
}

/** The issued report's three files: the retained PDF and its two projections. */
export type IssuedFileFormat = "pdf" | "xlsx" | "csv";

/** A file posted with its fields (multipart; the browser sets the boundary): a bulk upload. */
async function postMultipart<T>(path: string, file: File, fields: Record<string, string | undefined>): Promise<T> {
  const form = new FormData();
  form.append("file", file);
  for (const [key, value] of Object.entries(fields)) if (value !== undefined) form.append(key, value);
  const res = await fetch(`${BASE_URL}${path}`, { method: "POST", headers: await authHeaders(), body: form });
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as T;
}

/** `GET /fuel-batches` filters as a query string. */
function fuelBatchQuery(filters: FuelBatchFilters): string {
  const search = new URLSearchParams();
  if (filters.status) search.set("status", filters.status);
  if (filters.subsidiaryId) search.set("subsidiaryId", filters.subsidiaryId);
  if (filters.awaitingMyDecision) search.set("awaitingMyDecision", "true");
  // phase3 (design D6): the masterkey queue; the company queue is the default and is not sent.
  if (filters.queue === "masterkey") search.set("queue", "masterkey");
  if (filters.mine) search.set("mine", "true");
  if (filters.inReview) search.set("inReview", "true");
  if (filters.after) search.set("after", filters.after);
  const qs = search.toString();
  return qs ? `?${qs}` : "";
}

export const api = {
  // LP4-03 PR C: the inventory boundary — a year's versions and one version's
  // declarations. Reads take the READ quota, writes the WRITE one; every write
  // is masterkey's and only an open version takes one (a frozen version
  // answers `boundary_frozen`, so new facts mean a new version).
  entryCategories: (subsidiaryId: string, year: number) =>
    apiFetch<EntryCategoriesDTO>(`/boundary-declarations/${year}/companies/${encodeURIComponent(subsidiaryId)}/entry-categories`),
  currentDeclaration: (year: number) => apiFetch<BoundaryDeclarationDTO>(`/boundary-declarations/${year}`),
  putDeclarationCell: (year: number, body: PutDeclarationCellRequest) =>
    apiFetch<PutDeclarationCellResult>(`/boundary-declarations/${year}/cells`, { method: "PUT", body: JSON.stringify(body) }),
  closeReportingYear: (body: CloseYearRequest) =>
    apiFetch<YearClosureDTO>("/year-closures", { method: "POST", body: JSON.stringify(body) }),
  reopenReportingYear: (id: string, body: ReopenYearRequest) =>
    apiFetch<YearClosureDTO>(`/year-closures/${encodeURIComponent(id)}/reopen`, { method: "POST", body: JSON.stringify(body) }),
  listInventoryBoundaries: (reportingYear: number) =>
    apiFetch<InventoryBoundaryVersionSummary[]>(`/inventory-boundaries${boundedQuery({ reportingYear }, ["reportingYear"])}`),
  getInventoryBoundary: (id: string) =>
    apiFetch<InventoryBoundaryVersionDTO>(`/inventory-boundaries/${encodeURIComponent(id)}`),
  createInventoryBoundary: (body: CreateInventoryBoundaryRequest) =>
    apiFetch<InventoryBoundaryVersionDTO>("/inventory-boundaries", { method: "POST", body: JSON.stringify(body) }),
  putInventoryBoundarySubsidiary: (id: string, subsidiaryId: string, body: PutInventoryBoundarySubsidiaryRequest) =>
    apiFetch<InventoryBoundaryVersionDTO>(
      `/inventory-boundaries/${encodeURIComponent(id)}/subsidiaries/${encodeURIComponent(subsidiaryId)}`,
      { method: "PUT", body: JSON.stringify(body) },
    ),
  deleteInventoryBoundarySubsidiary: (id: string, subsidiaryId: string) =>
    apiFetch<InventoryBoundaryVersionDTO>(
      `/inventory-boundaries/${encodeURIComponent(id)}/subsidiaries/${encodeURIComponent(subsidiaryId)}`,
      { method: "DELETE" },
    ),
  confirmInventoryBoundary: (id: string) =>
    apiFetch<InventoryBoundaryVersionDTO>(`/inventory-boundaries/${encodeURIComponent(id)}/confirm`, { method: "POST" }),
  deleteInventoryBoundary: (id: string) =>
    apiFetch<void>(`/inventory-boundaries/${encodeURIComponent(id)}`, { method: "DELETE" }),
  // LP4-03 PR B: the issued side of Reports — datasets, the issuance preview
  // and issue, the issuance list and its files. Every write and every
  // dataset-sized read takes the EXPORT quota (5 a minute): call them on a
  // user's action, never per row.
  listReportDatasets: (year: number) =>
    apiFetch<ReportDatasetList>(`/report-datasets${boundedQuery({ year }, ["year"])}`),
  captureReportDataset: (body: CaptureReportDatasetRequest) =>
    apiFetch<ReportDatasetSummary>("/report-datasets", { method: "POST", body: JSON.stringify(body) }),
  previewIssuance: (datasetId: string) =>
    apiFetch<ReportIssuancePreview>(`/report-datasets/${encodeURIComponent(datasetId)}/issuance-preview`),
  issueReport: (body: IssueReportRequest) =>
    apiFetch<ReportIssuance>("/report-issuances", { method: "POST", body: JSON.stringify(body) }),
  listReportIssuances: (year: number, status?: "final" | "partial") =>
    apiFetch<ReportIssuanceList>(`/report-issuances${boundedQuery({ year, status }, ["year", "status"])}`),
  downloadIssuance,

  // LP3-02: the annual screens (dashboard, emissions, intensity, reports) read
  // and export through these, with the URL's one reporting context (N1).
  reportingSummary: (params: ReportingContext) =>
    apiReporting<EmissionsSummary>(REPORTING_CONTEXT_API_PATHS.summary, params),
  dashboardCompleteness: async (params: ReportingContext) => {
    const membership = useReportingContextStore.getState().membership;
    const result = await apiReporting<DashboardSummary>(dashboardPath, params);
    if (membership !== useReportingContextStore.getState().membership
      || !validDashboardSummary(result.data, result.context)) throw new ApiError("Incompatible dashboard summary.", 502, "internal_error");
    return result;
  },
  dashboardDetails,
  closeLocation: (id: string, body: CloseLocationRequest) => changeClosure(id, "close", body.lastOperatingMonth),
  confirmLocationClosure: (id: string, body: ConfirmLocationClosureRequest) => changeClosure(id, "confirm-closure", body.lastOperatingMonth),
  reopenLocation: (id: string, body: ReopenLocationRequest) => changeClosure(id, "reopen", body?.expectedLastOperatingMonth),
  setAnnualWater,
  reportingMatrix: async (params: ReportingContext) => {
    const result = await apiReporting<TrackingMatrixDTO>(REPORTING_CONTEXT_API_PATHS.matrix, params);
    if (!validReportingMatrix(result.data, result.context)) {
      throw new ApiError("The server returned incompatible matrix data.", 502, "internal_error");
    }
    return result;
  },
  reportingMeta: async (params: ReportingContext) => {
    const result = await apiReporting<ReportMetaDTO>(REPORTING_CONTEXT_API_PATHS.meta, params);
    if (result.data.recordLimit !== undefined &&
        (!Number.isSafeInteger(result.data.recordLimit) || result.data.recordLimit < 1)) {
      throw new ApiError("The server returned an incompatible report limit.", 502, "internal_error");
    }
    return result;
  },
  /** `options.readsOneCompany`: the screen reads one company without naming it (`intensityReadsOneCompany`). */
  reportingIntensity: async (params: ReportingContext, options: { readsOneCompany?: boolean } = {}) => {
    const result = await apiReporting<ReportingIntensityData>(REPORTING_CONTEXT_API_PATHS.intensity, params);
    if (!validReportingIntensity(result.data, result.context, options.readsOneCompany === true)) {
      throw new ApiError("The server returned incompatible intensity coverage.", 502, "internal_error");
    }
    return result;
  },
  downloadReportingReport,
  /** `GET /me`, for the selection the tab holds (`readAccount`). */
  me: (): Promise<AuthUser> => readAccount(),
  /** The caller's own preferences (today the UI language); answers the updated user. */
  updateMyPreferences: savePreferences,

  // --- Users and invitations (LP4-01; a masterkey for the organisation, a
  // super_admin for the standard users of its own companies) ---
  /** Members the caller administers, newest first; a super_admin reads only the grants inside its companies. */
  listUsersPage: (params: ListUsersParams = {}) => apiCursorPage<ListedUserDTO>("/users", params),
  /** Invites an account with its `access` (a super_admin's companies, or a
   *  standard user's one company and categories; none for an auditor); the
   *  answer's `invitation` says whether the email went out. */
  inviteUser: (body: InviteUserRequest) =>
    apiFetch<UserSummaryDTO>("/users/invitations", { method: "POST", body: JSON.stringify(body) }),
  resendInvitation: (id: string) =>
    apiFetch<UserSummaryDTO>(`/users/${id}/invitation/resend`, { method: "POST" }),
  /** PR2 (item 19): cancels the open invitation; 409 `invitation_closed` when none is open. */
  cancelInvitation: (id: string) =>
    apiFetch<UserSummaryDTO>(`/users/${id}/invitation/cancel`, { method: "POST" }),
  /** PR2 (item 22): the membership rows the caller administers, paged by person like `listUsersPage`. */
  listMembershipsPage: (params: ListUsersParams = {}) => apiCursorPage<MembershipRowDTO>("/users/memberships", params),
  /** PR2 (item 22): gives back one kept withdrawal; answers the person's rows. */
  restoreAccess: (id: string, body: RestoreAccessRequest) =>
    apiFetch<MembershipRowDTO[]>(`/users/${id}/access/restore`, { method: "POST", body: JSON.stringify(body) }),
  setUserRole: (id: string, body: UpdateUserRoleRequest) =>
    apiFetch<UserSummaryDTO>(`/users/${id}/role`, { method: "PATCH", body: JSON.stringify(body) }),
  /** The complete set of a super_admin's or standard user's grants within the
   *  caller's own scope; grants outside it are left untouched. */
  replaceUserAccess: (id: string, body: ReplaceUserAccessRequest) =>
    apiFetch<UserSummaryDTO>(`/users/${id}/access`, { method: "PUT", body: JSON.stringify(body) }),
  /** A standard user's central reporter grant, the whole of it — a masterkey's (inc26-central-reporter-onboarding). */
  setCentralReporterGrant: (id: string, body: CentralReporterGrantInput) =>
    apiFetch<UserSummaryDTO>(`/users/${id}/central-reporter-grant`, { method: "PUT", body: JSON.stringify(body) }),
  disableUser: (id: string) => apiFetch<UserSummaryDTO>(`/users/${id}/disable`, { method: "POST" }),
  enableUser: (id: string) => apiFetch<UserSummaryDTO>(`/users/${id}/enable`, { method: "POST" }),
  /**
   * `POST /me/password-set`: Auth accepted a new password from an email link
   * (`pre-g5-security-hardening`). With the token of the session read that
   * checked who is signed in (`recordPasswordSet`), never a second read.
   */
  recordPasswordSet: (flow: PasswordSetFlow, changeId: string, accessToken: string) =>
    apiFetch<void>("/me/password-set", {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({ flow, changeId } satisfies RecordPasswordSetRequest),
    }),
  /**
   * The invitee, once `verifyOtp` signed them in (`/auth/confirm`). With the
   * token of the session read that checked who is signed in, never a second
   * read (`acceptOwnInvitation`).
   */
  acceptInvitation: (accessToken: string, invitationToken?: string | null) =>
    apiFetch<AcceptInvitationResponse>("/invitations/accept", {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}` },
      // PR2: the link's secret accepts exactly its membership; without one,
      // only a pre-PR2 invitation of the caller is accepted.
      body: JSON.stringify((invitationToken ? { token: invitationToken } : {}) satisfies AcceptInvitationRequest),
    }),
  /**
   * PR2 (items 19, 22): what an invitation link opens — public, so no session
   * header; consumes nothing. 410 `invitation_no_longer_valid` for every
   * closed or unknown link.
   */
  openInvitation: async (token: string): Promise<InvitationOpenDTO> => {
    const res = await fetch(`${BASE_URL}/invitations/open`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token } satisfies InvitationOpenRequest),
    });
    if (!res.ok) throw await apiError(res);
    return (await res.json()) as InvitationOpenDTO;
  },
  /**
   * "Forgot password" — public, so no session header. The API answers 202 with
   * no body for every address (nothing to parse), or 429 past its quota.
   */
  requestPasswordReset: async (body: PasswordResetRequest): Promise<void> => {
    const res = await fetch(`${BASE_URL}/auth/password-reset`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw await apiError(res);
  },
  /**
   * Whether this environment registers companies — public, so no session
   * header. Null when it does not (404 `registration_unavailable`): the page
   * then shows no form. Any other failure is thrown.
   */
  acceptNotice: (body: AcceptNoticeRequest) => apiFetch<NoticeReceiptDTO>("/me/notices", { method: "POST", body: JSON.stringify(body) }),
  getRegistrationStatus: async (): Promise<RegistrationStatus | null> => {
    const res = await fetch(`${BASE_URL}/auth/registration`, { headers: { Accept: "application/json" } });
    if (res.ok) return (await res.json()) as RegistrationStatus;
    const error = await apiError(res);
    if (error.status === 404 && error.code === "registration_unavailable") return null;
    throw error;
  },
  /**
   * Registers a company and its first administrator — public. 202 with no
   * body for every address once the code is right; 403
   * `registration_code_invalid` on a wrong code, 429 past the quota.
   */
  register: async (body: RegistrationRequest): Promise<void> => {
    const res = await fetch(`${BASE_URL}/auth/registration`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw await apiError(res);
  },
  listSubsidiaries: () => apiFetch<SubsidiaryDTO[]>("/subsidiaries"),
  getSubsidiary: (id: string) => apiFetch<SubsidiaryDTO>(`/subsidiaries/${id}`),
  /** Counts of everything hanging off a subsidiary, plus why a delete would be
   *  refused — the guard's own sentences, so the panel never restates them. */
  getSubsidiarySummary: (id: string) =>
    apiFetch<SubsidiarySummaryDTO>(`/subsidiaries/${id}/summary`),
  createSubsidiary: (body: CreateSubsidiaryInput) =>
    apiFetch<SubsidiaryDTO>("/subsidiaries", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updateSubsidiary: (id: string, body: UpdateSubsidiaryInput) =>
    apiFetch<SubsidiaryDTO>(`/subsidiaries/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  deleteSubsidiary: (id: string) =>
    apiFetch<{ id: string; deleted: true }>(`/subsidiaries/${id}`, {
      method: "DELETE",
    }),
  // --- A company's logo (Phase 3, Bug Report v5 item 08) ---
  /** A short-lived signed URL of the logo, or `{ url: null }` when it has none. */
  /**
   * A company's logo. `membership`: the membership to read it under — the
   * picker reads each tile's logo under that tile's own membership, since a
   * person with company roles reads only the selected company otherwise.
   */
  getSubsidiaryLogo: (id: string, membership?: string) =>
    apiFetch<SubsidiaryLogoUrlDTO>(
      `/subsidiaries/${encodeURIComponent(id)}/logo`,
      membership ? { headers: { [MEMBERSHIP_HEADER]: membership } } : {},
    ),
  /** Set or replace the logo: a PNG or JPEG of at most 1 MB. Multipart, so the
   *  browser sets the boundary; same auth and error shape as `apiFetch`. */
  uploadSubsidiaryLogo: async (id: string, file: File) => {
    const form = new FormData();
    form.append("file", file);
    const res = await fetch(`${BASE_URL}/subsidiaries/${encodeURIComponent(id)}/logo`, {
      method: "PUT",
      headers: await authHeaders(),
      body: form,
    });
    if (!res.ok) throw await apiError(res);
    return (await res.json()) as SubsidiaryLogoUrlDTO;
  },
  deleteSubsidiaryLogo: (id: string) =>
    apiFetch<void>(`/subsidiaries/${encodeURIComponent(id)}/logo`, { method: "DELETE" }),
  // --- A company's network gas composition (calc-engine-v2-1-conformance) ---
  listNetworkGasCompositions: (subsidiaryId: string) =>
    apiFetch<NetworkGasCompositionsDTO>(`/subsidiaries/${encodeURIComponent(subsidiaryId)}/network-gas-compositions`),
  putNetworkGasComposition: (subsidiaryId: string, year: number, body: PutNetworkGasCompositionInput) =>
    apiFetch<NetworkGasCompositionDTO>(`/subsidiaries/${encodeURIComponent(subsidiaryId)}/network-gas-compositions/${year}`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  deleteNetworkGasComposition: (subsidiaryId: string, year: number) =>
    apiFetch<void>(`/subsidiaries/${encodeURIComponent(subsidiaryId)}/network-gas-compositions/${year}`, { method: "DELETE" }),
  /** inc26-group-tree: the associates the caller can read (the
   *  boundary-exclusions note); empty for anyone holding no associate. */
  listBoundaryExclusions: () => apiFetch<BoundaryExclusionDTO[]>("/subsidiaries/boundary-exclusions"),
  kpi: () => apiFetch<DashboardKpi>("/kpi"),

  // --- The organisation (inc26-group-tree) ---
  listSelectorPreferences: () => apiFetch<SelectorPreferencesDTO>("/me/selector-preferences"),
  setSelectorVisibility: (target: SelectorTarget, hidden: boolean) =>
    apiFetch<SelectorPreferencesDTO>("/me/selector-preferences", {
      method: "PUT", body: JSON.stringify({ target, hidden }),
    }),
  previewSubsidiaryDeletion: (id: string) => apiFetch<DeletionPreviewDTO>(`/subsidiaries/${id}/deletion-preview`),
  previewLocationDeletion: (id: string) => apiFetch<DeletionPreviewDTO>(`/locations/${id}/deletion-preview`),
  listStaffOrganisations: () => apiFetch<StaffOrganisationDTO[]>("/staff/organisations"),
  resendFirstCustomerInvitation: (id: string) =>
    apiFetch<StaffOrganisationDTO>(`/staff/organisations/${id}/first-customer-invitation/resend`, { method: "POST" }),
  setOrganisationArchive: (id: string, archived: boolean) =>
    apiFetch<StaffOrganisationDTO>(`/staff/organisations/${id}/archive`, {
      method: "PUT", body: JSON.stringify({ archived }),
    }),
  previewOrganisationDeletion: (id: string) => apiFetch<DeletionPreviewDTO>(`/staff/organisations/${id}/deletion-preview`),
  deleteOrganisation: (id: string) => apiFetch<DeletedOrganisationDTO>(`/staff/organisations/${id}`, { method: "DELETE" }),
  getOrganisation: () => apiFetch<OrganisationDTO>("/organisation"),
  /**
   * PR2 (item 23): a masterkey opens an independent organisation; the caller
   * then selects it (`selectMembership` with its id) and its setup wizard
   * starts. `requestId` (a UUID chosen once per attempt) makes a retry answer
   * the same organisation.
   */
  createOrganisation: (body: CreateOrganisationRequest) =>
    apiFetch<CreateOrganisationResponse>("/organisations", { method: "POST", body: JSON.stringify(body) }),
  /** PR2 (items 23, 26): the selected organisation's company tree, as the caller may see it. */
  getCompanyTree: () => apiFetch<CompanyTreeDTO>("/company-tree"),
  /** PR2: a masterkey moves a record-free company or a reference-free location; answers the tree. */
  moveTreeNode: (body: MoveTreeNodeRequest) =>
    apiFetch<CompanyTreeDTO>("/company-tree/move", { method: "POST", body: JSON.stringify(body) }),
  /** PR2: a masterkey retires a company or a location from future entry; answers the tree. */
  retireTreeNode: (body: RetireTreeNodeRequest) =>
    apiFetch<CompanyTreeDTO>("/company-tree/retire", { method: "POST", body: JSON.stringify(body) }),
  /** The masterkey finishes the setup wizard (inc26-central-reporter-onboarding D8); a second call answers the finished organisation. */
  completeOnboarding: () => apiFetch<OrganisationDTO>("/organisation/onboarding/complete", { method: "POST" }),
  setConsolidationApproach: (body: UpdateConsolidationApproachInput) =>
    apiFetch<OrganisationDTO>("/organisation/consolidation-approach", {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  /** Each node's own figure and roll-up for a year, within the caller's scope. */
  rollUp: (reportingYear: number) =>
    apiFetch<RollUpResponse>(`/emissions/roll-up?reportingYear=${encodeURIComponent(String(reportingYear))}`),

  // --- Operational locations ---
  /**
   * The caller's locations. A retired location (and every location of a
   * retired company) is omitted unless `includeRetired` asks for history:
   * entry pickers leave it off, history and an opened record pass it.
   */
  listLocations: (subsidiaryId?: string, options: { includeRetired?: boolean } = {}) => {
    const query = new URLSearchParams();
    if (subsidiaryId) query.set("subsidiaryId", subsidiaryId);
    if (options.includeRetired) query.set("includeRetired", "true");
    const qs = query.toString();
    return apiFetch<LocationDTO[]>(`/locations${qs ? `?${qs}` : ""}`);
  },
  createLocation: (body: CreateLocationInput) =>
    apiFetch<LocationDTO>("/locations", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updateLocation: (id: string, body: UpdateLocationInput) =>
    apiFetch<LocationDTO>(`/locations/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  deleteLocation: (id: string) =>
    apiFetch<{ id: string; deleted: true }>(`/locations/${id}`, {
      method: "DELETE",
    }),

  // --- Calculation engine ---
  previewCalculation: (input: CalculationPreviewInput) =>
    // Union, not CalculationResult: the preview mirrors what would be stored,
    // and an invoice-tracked category with no factor previews as the explicit
    // "not calculated" shape. Typed narrowly this compiled fine and lied.
    apiFetch<ActivityCalculationSnapshot>("/calculations/preview", {
      method: "POST",
      body: JSON.stringify(input),
    }),

  /** The release parameters a TR record's inputs default to (LP4-02 PR4, D2). */
  releaseParameters: (query: ReleaseParametersQuery) => {
    const search = new URLSearchParams({
      category: query.category,
      geographyCode: query.geographyCode,
      year: String(query.year),
    });
    if (query.activityType) search.set("activityType", query.activityType);
    // A gas bill in kWh or MWh reads its factor's release (ng-kwh-form).
    if (query.unit) search.set("unit", query.unit);
    return apiFetch<ReleaseParametersDTO>(`/factors/parameters?${search.toString()}`);
  },

  /** The geographies and years the library prices under this API's placeholder
   *  policy — the Data Entry coverage legend (UAT round 2, BUG-R2-09). */
  factorCoverage: () => apiFetch<FactorCoverageDTO>("/factors/coverage"),
  /** The sealed releases with their database-set seal date (UAT round 2, S2), for
   *  the "Package sealed on" line beside the release a figure names. */
  listFactorReleases: () => apiFetch<SealedFactorReleaseDTO[]>("/factors/releases"),

  // --- Activity records ---
  /** One page of records (LP4-05 PR C). Never automatically drains later pages. */
  listActivityRecordPage: (params: ActivityRecordPageParams = {}) =>
    apiCursorPage<ActivityRecordPageItemDTO>("/activity-records", params, ACTIVITY_PAGE_KEYS),
  /** The same scoped filters as the list, without cursor/order: the whole filtered set's size and newest year. */
  activityRecordMetadata: (params: ActivityRecordPageFilters = {}) =>
    apiFetch<ActivityRecordListMetadataDTO>(`/activity-records/metadata${boundedQuery(params, ACTIVITY_FILTER_KEYS)}`),
  getActivityRecord: (id: string) =>
    apiFetch<ActivityRecordDTO>(`/activity-records/${encodeURIComponent(id)}`),
  getRecordEvidenceAssistant: (id: string) =>
    apiFetch<EvidenceAssistantRecordDTO>(`/activity-records/${encodeURIComponent(id)}/evidence-assistant`),
  /** One record's history, oldest first (WP5): who may read it is `mayReadRecordTrail`. */
  getRecordAuditTrail: (id: string) =>
    apiFetch<RecordAuditTrailDTO>(`/activity-records/${encodeURIComponent(id)}/audit-trail`),
  createActivityRecord: (body: CreateActivityRecordInput) =>
    apiFetch<ActivityRecordDTO>("/activity-records", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updateActivityRecord: (id: string, body: UpdateActivityRecordInput) =>
    apiFetch<ActivityRecordDTO>(`/activity-records/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  submitActivityRecord: (id: string) =>
    apiFetch<ActivityRecordDTO>(`/activity-records/${id}/submit`, {
      method: "POST",
    }),
  /** Take the caller's own submitted record back to draft before review (BUG-R2-03). */
  recallActivityRecord: (id: string) =>
    apiFetch<ActivityRecordDTO>(`/activity-records/${id}/recall`, {
      method: "POST",
    }),

  // The review verbs. Each is a POST with no body except `reject`, which
  // carries the reason the submitter will read. The routing (the record's
  // `approver` — a super_admin, a masterkey, or a masterkey author as a
  // self-approval; `mayDecideRecord`) is enforced by the API — the UI hides
  // what a role cannot do, it does not decide it.
  reviewActivityRecord: (id: string, body: StartReviewInput = {}) =>
    apiFetch<ActivityRecordDTO>(`/activity-records/${id}/review`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  approveActivityRecord: (id: string, body: ApproveInput) =>
    apiFetch<ActivityRecordDTO>(`/activity-records/${id}/approve`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  rejectActivityRecord: (id: string, body: RejectInput) =>
    apiFetch<ActivityRecordDTO>(`/activity-records/${id}/reject`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  /** Withdraw an approved figure from the inventory (the void path), masterkey only. */
  voidActivityRecord: (id: string, body: VoidInput) =>
    apiFetch<ActivityRecordDTO>(`/activity-records/${id}/void`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  // --- Evidence (a file backs one or more records of one subsidiary) ---
  /** Files ordered by createdAt DESC, id DESC. Each file's
   * linkedRecords remains complete and bounded by EVIDENCE_MAX_LINKED_RECORDS;
   * a violated stored bound is refused, never silently truncated. */
  listEvidencePage: (recordId: string, params: CursorPageParams = {}) =>
    apiCursorPage<EvidenceDTO>(`/activity-records/${recordId}/evidence`, params),
  uploadEvidence: async (recordId: string, file: File) => {
    // Multipart: let the browser set Content-Type (with boundary), so this
    // bypasses the JSON apiFetch wrapper but keeps the same auth + error shape.
    const form = new FormData();
    form.append("file", file);
    const res = await fetch(
      `${BASE_URL}/activity-records/${recordId}/evidence`,
      { method: "POST", headers: await authHeaders(), body: form },
    );
    if (!res.ok) throw await apiError(res);
    return (await res.json()) as EvidenceDTO;
  },
  /**
   * One file for several records of one subsidiary. All or nothing: a refusal
   * is a 400 whose sentence names every record that could not take it.
   */
  uploadEvidenceForRecords: async (file: File, recordIds: string[]) => {
    const form = new FormData();
    form.append("file", file);
    form.append("recordIds", JSON.stringify(recordIds));
    const res = await fetch(`${BASE_URL}/evidence`, {
      method: "POST",
      headers: await authHeaders(),
      body: form,
    });
    if (!res.ok) throw await apiError(res);
    return (await res.json()) as EvidenceDTO;
  },
  getEvidenceUrl: (id: string) =>
    apiFetch<EvidenceUrlDTO>(`/evidence/${id}/url`),
  /** Take a file off one record; the API deletes it when that was its last. */
  detachEvidence: (recordId: string, evidenceId: string) =>
    apiFetch<EvidenceDetachDTO>(
      `/activity-records/${recordId}/evidence/${evidenceId}`,
      { method: "DELETE" },
    ),

  // --- Period locks (FR §4.2) ---
  /** Audit trail (masterkey only), retaining its offset contract. */
  listAudit: (params: ListAuditParams = {}) => {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== "") search.set(key, String(value));
    }
    const qs = search.toString();
    return apiFetch<Paginated<AuditLogDTO>>(`/audit${qs ? `?${qs}` : ""}`);
  },
  /** Absence from a general page never proves unlocked state; only the exact
   * subsidiary/year/period/periodValue query (or a record's `periodLocked`) does. */
  listPeriodLockPage: (params: PeriodLockPageParams = {}) =>
    apiCursorPage<PeriodLockDTO>("/period-locks", params, PERIOD_LOCK_PAGE_KEYS),
  lockPeriod: (body: CreatePeriodLockInput) =>
    apiFetch<PeriodLockDTO>("/period-locks", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  unlockPeriod: (id: string) =>
    apiFetch<{ id: string; deleted: true }>(`/period-locks/${id}`, {
      method: "DELETE",
    }),

  // --- Targets & intensity (WP5) ---
  listTargetPage: (params: TargetPageParams = {}) =>
    apiCursorPage<TargetDTO>("/targets", params, TARGET_PAGE_KEYS),
  /** Progress only for the ids on the visible target page (1–100, request order). */
  targetPageProgress: async (params: TargetProgressParams) => {
    const result = await apiFetch<unknown>(`/targets/progress${boundedQuery(params, TARGET_PROGRESS_KEYS)}`);
    const requestedIds = params.targetIds.map((id) => id.toLowerCase());
    let previousIndex = -1;
    if (!Array.isArray(result) || result.length > TARGET_PROGRESS_MAX_IDS || !result.every((row) => {
      if (row === null || typeof row !== "object" || typeof row.targetId !== "string") return false;
      const index = requestedIds.indexOf(row.targetId.toLowerCase());
      if (index <= previousIndex) return false;
      previousIndex = index;
      return true;
    })) {
      throw new ApiError("The server returned incompatible target progress.", 502, "internal_error");
    }
    return result as TargetProgressDTO[];
  },
  createTarget: (body: CreateTargetInput) =>
    apiFetch<TargetDTO>("/targets", { method: "POST", body: JSON.stringify(body) }),
  updateTarget: (id: string, body: UpdateTargetInput) =>
    apiFetch<TargetDTO>(`/targets/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  deleteTarget: (id: string) =>
    apiFetch<{ id: string; deleted: true }>(`/targets/${id}`, { method: "DELETE" }),

  listDenominatorPage: (params: DenominatorPageParams = {}) =>
    apiCursorPage<DenominatorDTO>("/denominators", params, DENOMINATOR_PAGE_KEYS),
  createDenominator: (body: CreateDenominatorInput) =>
    apiFetch<DenominatorDTO>("/denominators", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updateDenominator: (id: string, body: UpdateDenominatorInput) =>
    apiFetch<DenominatorDTO>(`/denominators/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  deleteDenominator: (id: string) =>
    apiFetch<{ id: string; deleted: true }>(`/denominators/${id}`, {
      method: "DELETE",
    }),

  // --- Bulk submit (WP8) ---

  /**
   * Send many imported drafts for review at once.
   *
   * Ids, not a filter: there is no batch id to filter on, and a draft is
   * submittable by any colleague who can see the subsidiary — so a filter
   * would sweep someone else's work-in-progress into review unenumerated.
   */
  bulkSubmitActivityRecords: (recordIds: string[]) =>
    apiFetch<BulkSubmitReportDTO>("/activity-records/bulk-submit", {
      method: "POST",
      body: JSON.stringify({ recordIds }),
    }),

  // --- Import batches (one per applied bulk import) ---
  listImportBatches: (limit = 10) =>
    apiFetch<ImportBatchDTO[]>(`/import-batches?limit=${limit}`),
  getImportBatch: (id: string) => apiFetch<ImportBatchDetailDTO>(`/import-batches/${id}`),
  /** A short-lived signed URL for the file the batch was imported from. */
  getImportBatchSourceUrl: (id: string) =>
    apiFetch<EvidenceUrlDTO>(`/import-batches/${id}/source-url`),
  /** Send for review every draft of the batch the caller may send. */
  submitImportBatch: (id: string) =>
    apiFetch<BulkSubmitReportDTO>(`/import-batches/${id}/submit`, { method: "POST" }),

  // --- Fuel packages (inc28-fuel-bulk; phase3 fuel-batch-review) ---
  // A package is formed by the bulk upload (`/bulk-uploads`) and is the
  // lifecycle unit of its records. A provider batch formed before phase3 is
  // still read and decided here; its rows stay on `/rows`.

  listFuelBatches: (filters: FuelBatchFilters = {}) =>
    apiFetch<FuelBatchDTO[]>(`/fuel-batches${fuelBatchQuery(filters)}`),
  fuelBatchMetadata: (filters: FuelBatchFilters = {}) =>
    apiFetch<FuelBatchMetadataDTO>(`/fuel-batches/metadata${fuelBatchQuery(filters)}`),
  bulkUploadSummary: (id: string) => apiFetch<BulkUploadSummaryDTO>(`/bulk-uploads/${encodeURIComponent(id)}/summary`),
  fuelPackageSummary: (id: string) => apiFetch<FuelPackageSummaryDTO>(`/fuel-batches/${encodeURIComponent(id)}/summary`),
  getFuelBatch: (id: string, compact = false) => apiFetch<FuelBatchDetailDTO>(`/fuel-batches/${encodeURIComponent(id)}${compact ? "?compact=true" : ""}`),
  getFuelBatchAuditTrail: (id: string) =>
    apiFetch<FuelBatchAuditTrailDTO>(`/fuel-batches/${encodeURIComponent(id)}/audit-trail`),
  fuelBatchRows: (id: string, page: { offset?: number; limit?: number } = {}) => {
    const search = new URLSearchParams();
    if (page.offset !== undefined) search.set("offset", String(page.offset));
    if (page.limit !== undefined) search.set("limit", String(page.limit));
    const qs = search.toString();
    return apiFetch<{ rows: FuelBatchRowDTO[]; total: number }>(`/fuel-batches/${encodeURIComponent(id)}/rows${qs ? `?${qs}` : ""}`);
  },
  /** An upload's package's rows, filtered (fuel, usage, period, plate text), with the total of the rows kept. */
  fuelPackageRows: (id: string, filters: FuelPackageRowFilters = {}) =>
    apiFetch<FuelPackageRowsDTO>(packageRowsPath(id, filters)),
  async downloadPackageRows(id: string, filters: FuelPackageRowFilters) {
    const res = await fetch(`${BASE_URL}${packageRowsPath(id, filters, true)}`, { headers: await authHeaders() });
    if (!res.ok) throw await apiError(res);
    await saveDownload(res, `package-${id}.xlsx`);
  },
  // --- Bulk upload (phase3 D9, D12) ---
  // The file is posted once and kept as a draft; every later step names the
  // draft by id, so going back a step never sends the file again.

  /** "Son yüklemeler": the latest uploads of a category the caller may read and the first page of its own open ones; `openNextCursor` continues them. */
  listBulkUploads: (category: string) =>
    apiFetch<BulkRecentUploadsDTO>(`/bulk-uploads?category=${encodeURIComponent(category)}`),
  /** The caller's own open (draft and unfinished) uploads of a category, a page from `openNextCursor` or a page's `nextCursor`. */
  listOpenBulkUploads: (category: string, cursor: string, limit: number = BULK_OPEN_UPLOADS_FIRST_PAGE) => {
    const params: BulkOpenUploadsParams = { category, open: "true", cursor, limit };
    return apiCursorPage<BulkRecentUploadDTO>("/bulk-uploads", params, BULK_OPEN_UPLOADS_KEYS);
  },
  /** The file step: stores the file as a draft (or answers the caller's draft of the same file, `existingDraft`). */
  createBulkUpload: (file: File, category: string) =>
    postMultipart<BulkUploadDTO>("/bulk-uploads", file, { category }),
  getBulkUpload: (id: string) => apiFetch<BulkUploadDTO>(`/bulk-uploads/${encodeURIComponent(id)}`),
  /** Another sheet or header row for a draft. */
  updateBulkUpload: (id: string, pick: BulkUploadPick) =>
    apiFetch<BulkUploadDTO>(`/bulk-uploads/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(pick) }),
  /** Discards a draft; its stored file is removed. */
  discardBulkUpload: (id: string) =>
    apiFetch<BulkUploadDTO>(`/bulk-uploads/${encodeURIComponent(id)}`, { method: "DELETE" }),
  /** A short-lived signed URL of the file as uploaded. */
  bulkUploadFileUrl: (id: string) => apiFetch<EvidenceUrlDTO>(`/bulk-uploads/${encodeURIComponent(id)}/file`),
  bulkUploadColumns: (id: string) => apiFetch<BulkColumnsDTO>(`/bulk-uploads/${encodeURIComponent(id)}/columns`),
  bulkUploadValues: (id: string, body: BulkValuesRequest) =>
    apiFetch<BulkValuesDTO>(`/bulk-uploads/${encodeURIComponent(id)}/values`, { method: "POST", body: JSON.stringify(body) }),
  previewBulkUpload: (id: string, body: BulkChoicesRequest) =>
    apiFetch<BulkPreviewDTO>(`/bulk-uploads/${encodeURIComponent(id)}/preview`, { method: "POST", body: JSON.stringify(body) }),
  sendBulkUpload: (id: string, body: BulkSendRequest) =>
    apiFetch<BulkSendResultDTO>(`/bulk-uploads/${encodeURIComponent(id)}/send`, { method: "POST", body: JSON.stringify(body) }),
  /** Forms a sent upload's remaining packages: the send's second step, and how an interrupted send resumes. */
  formBulkUploadPackages: (uploadId: string) =>
    apiFetch<BulkPackagesResultDTO>(`/bulk-uploads/${encodeURIComponent(uploadId)}/packages`, { method: "POST" }),
  /** The uploader gives up an entity's staged rows that formation keeps refusing. */
  releaseBulkUploadEntity: (uploadId: string, entity: { subsidiaryId: string; locationId: string | null }) =>
    apiFetch<BulkReleaseResultDTO>(`/bulk-uploads/${encodeURIComponent(uploadId)}/release`, { method: "POST", body: JSON.stringify(entity) }),
  /** "Kayıtlı eşleştirmeler": the organisation's saved column and value choices. */
  listBulkMappings: (category?: string) =>
    apiFetch<BulkMappingDTO[]>(`/bulk-mappings${category ? `?category=${encodeURIComponent(category)}` : ""}`),
  updateBulkMapping: (id: string, body: BulkMappingUpdate) =>
    apiFetch<BulkMappingDTO>(`/bulk-mappings/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(body) }),
  deleteBulkMapping: (id: string) =>
    apiFetch<{ id: string }>(`/bulk-mappings/${encodeURIComponent(id)}`, { method: "DELETE" }),
  submitFuelBatch: (id: string, body: SubmitFuelBatchRequest = {}) =>
    apiFetch<FuelBatchDetailDTO>(`/fuel-batches/${encodeURIComponent(id)}/submit`, { method: "POST", body: JSON.stringify(body) }),
  bulkSubmitFuelBatches: (batchIds: string[]) =>
    apiFetch<BulkSubmitFuelBatchesResultDTO>("/fuel-batches/bulk-submit", { method: "POST", body: JSON.stringify({ batchIds } satisfies BulkSubmitFuelBatchesRequest) }),
  recallFuelBatch: (id: string) =>
    apiFetch<FuelBatchDetailDTO>(`/fuel-batches/${encodeURIComponent(id)}/recall`, { method: "POST" }),
  /** The batch's review, approval and return name its submission, as a record's do. */
  reviewFuelBatch: (id: string, body: StartReviewInput = {}, compact = false) =>
    apiFetch<FuelBatchDetailDTO>(`/fuel-batches/${encodeURIComponent(id)}/review${compact ? "?compact=true" : ""}`, { method: "POST", body: JSON.stringify(body) }),
  approveFuelBatch: (id: string, body: ApproveInput) =>
    apiFetch<FuelBatchDetailDTO>(`/fuel-batches/${encodeURIComponent(id)}/approve`, { method: "POST", body: JSON.stringify(body) }),
  rejectFuelBatch: (id: string, body: RejectInput) =>
    apiFetch<FuelBatchDetailDTO>(`/fuel-batches/${encodeURIComponent(id)}/reject`, { method: "POST", body: JSON.stringify(body) }),
  withdrawFuelBatch: (id: string, body: WithdrawFuelBatchRequest) =>
    apiFetch<FuelBatchDetailDTO>(`/fuel-batches/${encodeURIComponent(id)}/withdraw`, { method: "POST", body: JSON.stringify(body) }),
  /** One file for every live record of a draft or returned batch (author only). */
  uploadFuelBatchEvidence: async (batchId: string, file: File) => {
    const form = new FormData();
    form.append("file", file);
    form.append("fuelBatchId", batchId);
    const res = await fetch(`${BASE_URL}/evidence`, { method: "POST", headers: await authHeaders(), body: form });
    if (!res.ok) throw await apiError(res);
    return (await res.json()) as FuelBatchEvidenceUploadDTO;
  },
  /** "Tüm paketlere ekle": one file for several open packages, stored once per package (author only). */
  uploadPackagesEvidence: async (batchIds: string[], file: File) => {
    const form = new FormData();
    form.append("file", file);
    form.append("fuelBatchIds", JSON.stringify(batchIds));
    const res = await fetch(`${BASE_URL}/evidence`, { method: "POST", headers: await authHeaders(), body: form });
    if (!res.ok) throw await apiError(res);
    return (await res.json()) as FuelPackagesEvidenceUploadDTO;
  },
  detachFuelBatchEvidence: (batchId: string, evidenceId: string) =>
    apiFetch<{ fileDeleted: boolean }>(
      `/fuel-batches/${encodeURIComponent(batchId)}/evidence/${encodeURIComponent(evidenceId)}`,
      { method: "DELETE" },
    ),

  // --- Emissions analytics ---
  emissionsSummary: (params: EmissionsSummaryParams = {}) => {
    const search = new URLSearchParams();
    if (params.subsidiaryId) search.set("subsidiaryId", params.subsidiaryId);
    if (params.year !== undefined) search.set("year", String(params.year));
    if (params.scope !== undefined) search.set("scope", String(params.scope));
    if (params.category) search.set("category", params.category);
    const qs = search.toString();
    return apiFetch<EmissionsSummary>(
      `/emissions/summary${qs ? `?${qs}` : ""}`,
    );
  },
  /**
   * Which invoice slots are open for one subsidiary and year (WP17 / DASH-3).
   *
   * Both params are required — the invoice rule is twelve months for one year
   * at one subsidiary, and this endpoint has no yes/no fallback to offer.
   */
  completeness: (params: { subsidiaryId: string; year: number }) => {
    const search = new URLSearchParams({
      subsidiaryId: params.subsidiaryId,
      year: String(params.year),
    });
    return apiFetch<SubsidiaryCompletenessDTO>(
      `/emissions/completeness?${search.toString()}`,
    );
  },
};
