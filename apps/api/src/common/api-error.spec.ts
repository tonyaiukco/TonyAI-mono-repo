import { staleCursor } from '../emissions/dashboard-details';
import { invalidMonth, closureConflict } from '../locations/location-closure';
import { GasCompositionOutsideBoundaryError } from '../inventory-boundary/errors';
import { pendingNoticeError, changedNoticeError } from '../auth/reviewed-notices';
import { companyLogoInvalid } from '../subsidiaries/company-logo-file';
import { companyAlreadyRegistered } from '../subsidiaries/company-names';
import 'reflect-metadata';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  InternalServerErrorException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ThrottlerException } from '@nestjs/throttler';
import {
  ACTIVITY_VALUE_MAX,
  API_ERROR_PARAMS,
  EVIDENCE_MAX_SIZE_BYTES,
  API_ERROR_STATUS,
  DOMAIN_ERROR_STATUS,
  type ApiErrorCode,
  type DomainErrorCode,
} from '@tonyai/shared-types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ActivityValueReentryRequiredError,
  ActivityTypeSlotConflictError,
  CalculationStaleError,
  CreateRoleRefusedError,
  DuplicateActivityRecordError,
  EvidenceRequiredError,
  ApprovalEvidenceMissingError,
  AuthorOnlyRefusedError,
  EvidenceDetachRequiredError,
  PeriodLockedError,
  RecordNotRecallableError,
  RecordChangedError,
  SelfApprovalRefusedError,
  SelfReviewRefusedError,
  SnapshotImmutableError,
  SubmitAuthorRefusedError,
  SubmitRoleRefusedError,
  VarianceReasonRequiredError,
} from '../activity-records/errors';
import { UpdatePreferencesDto } from '../auth/dto/update-preferences.dto';
import { HttpExceptionFilter } from '../observability/http-exception.filter';
import {
  BoundaryConfirmRequiresCopyError,
  BoundaryDraftOpenError,
  BoundaryFrozenError,
  ReportingYearClosedError,
  BoundaryIncompleteError,
} from '../inventory-boundary/errors';
import { UploadExpiredError } from '../storage/storage-intents.service';
import { checkEvidenceFile } from '../evidence/file-content';
import { unpackedTooLarge, unreadableWorkbook } from '../bulk-upload/zip-reader';
import { xlsTooLarge } from '../bulk-upload/xls-reader';
import { fileTooLarge, headerRowNotOffered, readTooSlow } from '../bulk-upload/bulk-file-reader';
import { sheetPositionMissing } from '../bulk-upload/xlsx-reader';
import { BulkMappingNotFoundError, BulkUploadNotFoundError, bulkErrors } from '../bulk-uploads/errors';
import { ReportAlreadyIssuedError, ReportFinalForbiddenError } from '../report-issuances/report-issuances.service';
import { errorBody, errorCodeOf, QueryTooBroadError, ResourceNotFoundError, toErrorBody } from './api-error';
import { plainToInstance } from 'class-transformer';
import { Max, Min, validateSync, type ValidationError } from 'class-validator';
import { CreateActivityRecordDto } from '../activity-records/dto/create-activity-record.dto';
import { UpdateActivityRecordDto } from '../activity-records/dto/update-activity-record.dto';
import { CalculationInputDto } from '../calculations/dto/calculation-input.dto';
import {
  CodedValidationPipe,
  codedConstraint,
  failureCode,
  GLOBAL_VALIDATION_OPTIONS,
} from './coded-validation.pipe';
import { ParseUuidParamPipe } from './parse-uuid-param.pipe';
import {
  AccessRoleMismatchError,
  AccountDisabledError,
  EmailUnavailableError,
  InviteRefusalsExhaustedError,
  RegistrationCodeInvalidError,
  InvitationClosedError,
  LastMasterkeyError,
  ReporterGrantReviewRequiredError,
  OwnAccountError,
  SessionRevokedError,
  MembershipExistsError,
  MembershipRoleConflictError,
  UserDisabledError,
  CompanySelectionRequiredError,
  AccountInAnotherOrganisationError,
  InvitationNoLongerValidError,
  AccessRestoreIncompleteError,
  AccessRestoreSupersededError,
  AccessChangedError,
  NonAuthoritativeApprovalRefusedError,
  OrganisationSelectionRequiredError,
} from '../auth/access-errors';
import { CategoryOutsideBoundaryError } from '../inventory-boundary/entry-eligibility';
import { NotRecordApproverError } from '../activity-records/record-approver';
import { CategoryEnteredByCentralReporterError, CategoryNotGrantedError } from '../activity-records/record-scope';
import {
  boundarySubsidiaryNotReportable,
  controlChangeBlocked,
  entityClosedToDataEntry,
  geographyWithoutFactors,
  nodeMoveBlocked,
  nodePlacementInvalid,
  nodeTypeFixed,
  subsidiaryNotAssignable,
  treeCycle,
} from '../subsidiaries/tree-errors';
import {
  SingleEntryPeriodConflictError,
} from '../central-reporting/central-reporting-errors';

vi.mock('../observability/sentry', () => ({ captureException: vi.fn() }));
afterEach(() => vi.clearAllMocks());

/** What the filter sends for `exception`, and what it logged. */
function send(exception: unknown) {
  const json = vi.fn();
  const status = vi.fn().mockReturnValue({ json });
  const host = {
    switchToHttp: () => ({
      getRequest: () => ({ method: 'POST', url: '/api/v1/activity-records' }),
      getResponse: () => ({ status, setHeader: vi.fn(), headersSent: false }),
    }),
  };
  const logger = { event: vi.fn() };
  new HttpExceptionFilter(logger as never).catch(exception, host as never);
  return {
    status: status.mock.calls[0][0] as number,
    body: json.mock.calls[0][0] as Record<string, unknown>,
    logged: JSON.stringify(logger.event.mock.calls),
  };
}

const PERIOD = { periodValue: 'March', reportingYear: 2025 };

/**
 * One thrower per domain code — the registry must not hold a code nothing
 * answers with (a catalogue entry nobody can see), and every thrower must
 * answer with its code's status.
 */
const THROWERS: Record<DomainErrorCode, () => HttpException> = {
  // The pipe's own factory over the DTO's real failure: an update naming
  // only an over-bound value (every update field is optional).
  activity_value_too_large: () =>
    new CodedValidationPipe(GLOBAL_VALIDATION_OPTIONS).createExceptionFactory()(
      validateSync(plainToInstance(UpdateActivityRecordDto, { activityValue: ACTIVITY_VALUE_MAX * 2 })),
    ) as HttpException,
  activity_value_reentry_required: () => new ActivityValueReentryRequiredError(),
  invalid_id: () => {
    try {
      new ParseUuidParamPipe().transform('nope');
    } catch (e) {
      return e as HttpException;
    }
    throw new Error('the pipe accepted a non-UUID');
  },
  evidence_required: () => new EvidenceRequiredError('Electricity'),
  approval_evidence_missing: () => new ApprovalEvidenceMissingError('Mobile Combustion'),
  variance_reason_required: () => new VarianceReasonRequiredError(),
  record_create_forbidden: () => new CreateRoleRefusedError(),
  record_submit_forbidden: () => new SubmitRoleRefusedError(),
  record_author_forbidden: () => new SubmitAuthorRefusedError(false),
  self_approval_forbidden: () => new SelfApprovalRefusedError(),
  self_review_forbidden: () => new SelfReviewRefusedError(),
  not_record_approver: () => new NotRecordApproverError('super_admin'),
  category_outside_boundary: () => new CategoryOutsideBoundaryError(),
  category_not_granted: () => new CategoryNotGrantedError('Electricity'),
  category_entered_by_central_reporter: () => new CategoryEnteredByCentralReporterError('Mobile Combustion'),
  subsidiary_not_found: () => new ResourceNotFoundError('subsidiary_not_found'),
  dashboard_cursor_stale: staleCursor,
  location_operating_month_invalid: invalidMonth,
  location_closure_conflict: closureConflict,
  location_not_found: () => new ResourceNotFoundError('location_not_found'),
  record_not_found: () => new ResourceNotFoundError('record_not_found'),
  evidence_not_found: () => new ResourceNotFoundError('evidence_not_found'),
  evidence_content_missing: () => new NotFoundException(errorBody('evidence_content_missing', 'gone')),
  period_lock_not_found: () => new ResourceNotFoundError('period_lock_not_found'),
  user_not_found: () => new ResourceNotFoundError('user_not_found'),
  access_grant_not_found: () => new ResourceNotFoundError('access_grant_not_found'),
  record_duplicate: () => new DuplicateActivityRecordError(),
  period_locked: () => new PeriodLockedError('Reporting period March 2025 is locked.', PERIOD),
  record_changed: () => new RecordChangedError(),
  slot_holds_untyped: () => new ActivityTypeSlotConflictError(true),
  slot_holds_typed: () => new ActivityTypeSlotConflictError(false),
  snapshot_immutable: () => new SnapshotImmutableError(),
  calculation_stale: () => new CalculationStaleError(),
  upload_expired: () => new UploadExpiredError(),
  query_too_broad: () => new QueryTooBroadError(),
  invitation_not_found: () => new ResourceNotFoundError('invitation_not_found'),
  registration_unavailable: () => new ResourceNotFoundError('registration_unavailable'),
  registration_code_invalid: () => new RegistrationCodeInvalidError(),
  account_disabled: () => new AccountDisabledError(),
  session_revoked: () => new SessionRevokedError(),
  own_account_forbidden: () => new OwnAccountError('disable'),
  reporter_grant_review_required: () => new ReporterGrantReviewRequiredError(),
  last_masterkey: () => new LastMasterkeyError(),
  company_already_registered: () => companyAlreadyRegistered('Sınamacı Metal Rafineri A.Ş.'),
  company_logo_invalid: () => companyLogoInvalid(),
  access_role_mismatch: () => new AccessRoleMismatchError(),
  membership_role_conflict: () => new MembershipRoleConflictError('standard_user'),
  membership_exists: () => new MembershipExistsError('standard_user'),
  email_unavailable: () => new EmailUnavailableError(),
  invite_refusals_exhausted: () => new InviteRefusalsExhaustedError(60),
  invitation_closed: () => new InvitationClosedError(),
  user_disabled: () => new UserDisabledError(),
  boundary_not_found: () => new ResourceNotFoundError('boundary_not_found'),
  report_dataset_not_found: () => new ResourceNotFoundError('report_dataset_not_found'),
  report_issuance_not_found: () => new ResourceNotFoundError('report_issuance_not_found'),
  report_artifact_missing: () => new NotFoundException(errorBody('report_artifact_missing', 'gone')),
  report_final_forbidden: () => new ReportFinalForbiddenError(),
  report_already_issued: () => new ReportAlreadyIssuedError(),
  boundary_frozen: () => new BoundaryFrozenError(),
  boundary_draft_open: () => new BoundaryDraftOpenError(),
  boundary_confirm_requires_copy: () => new BoundaryConfirmRequiresCopyError(),
  boundary_incomplete: () => new BoundaryIncompleteError(),
  // LP4-04 slice 2 PR C (M3). The services' throw sites are pinned by their
  // own specs (code and params); a sync helper is called here where one exists.
  target_not_found: () => new ResourceNotFoundError('target_not_found'),
  denominator_not_found: () => new ResourceNotFoundError('denominator_not_found'),
  import_batch_not_found: () => new ResourceNotFoundError('import_batch_not_found'),
  import_source_not_retained: () => new NotFoundException(errorBody('import_source_not_retained', 'none')),
  import_source_missing: () => new NotFoundException(errorBody('import_source_missing', 'gone')),
  subsidiary_location_required: () => new BadRequestException(errorBody('subsidiary_location_required', 'x')),
  subsidiary_in_use: () => new ConflictException(errorBody('subsidiary_in_use', 'x')),
  location_in_boundary: () => new ConflictException(errorBody('location_in_boundary', 'x', { count: 2 })),
  location_has_records: () => new ConflictException(errorBody('location_has_records', 'x', { count: 1 })),
  location_has_uploaded_rows: () => new ConflictException(errorBody('location_has_uploaded_rows', 'x', { count: 1 })),
  location_declared_during_delete: () => new ConflictException(errorBody('location_declared_during_delete', 'x')),
  period_lock_value_invalid: () =>
    new BadRequestException(errorBody('period_lock_value_invalid', 'x', { granularity: 'quarterly' })),
  period_records_awaiting_review: () =>
    new ConflictException(errorBody('period_records_awaiting_review', 'x', { pending: 2 })),
  period_records_rejected: () => new ConflictException(errorBody('period_records_rejected', 'x', { rejected: 1 })),
  period_records_open: () =>
    new ConflictException(errorBody('period_records_open', 'x', { pending: 2, rejected: 1 })),
  period_already_locked: () => new ConflictException(errorBody('period_already_locked', 'x')),
  target_year_order: () => new BadRequestException(errorBody('target_year_order', 'x')),
  target_not_reduction: () => new BadRequestException(errorBody('target_not_reduction', 'x')),
  denominator_duplicate: () => new ConflictException(errorBody('denominator_duplicate', 'x')),
  evidence_file_missing: () => thrown(() => checkEvidenceFile(undefined)),
  evidence_file_type: () => thrown(() => checkEvidenceFile(evidenceFile('text/html', 'x'))),
  evidence_file_too_large: () =>
    thrown(() => checkEvidenceFile({ ...evidenceFile('application/pdf', 'x'), size: EVIDENCE_MAX_SIZE_BYTES + 1 })),
  evidence_file_empty: () => thrown(() => checkEvidenceFile(evidenceFile('application/pdf', ''))),
  evidence_file_macro: () => new BadRequestException(errorBody('evidence_file_macro', 'x')),
  evidence_file_mismatch: () => thrown(() => checkEvidenceFile(evidenceFile('application/pdf', 'not a pdf'))),
  evidence_record_not_editable: () =>
    new BadRequestException(errorBody('evidence_record_not_editable', 'x', { status: 'approved' })),
  evidence_records_mixed_subsidiaries: () =>
    new BadRequestException(errorBody('evidence_records_mixed_subsidiaries', 'x')),
  evidence_records_refused: () =>
    new BadRequestException(errorBody('evidence_records_refused', 'x', { refused: 1, total: 2 })),
  evidence_backs_locked_records: () =>
    new ConflictException(errorBody('evidence_backs_locked_records', 'x', { count: 1, reach: 'visible' })),
  record_period_invalid: () =>
    new BadRequestException(errorBody('record_period_invalid', 'x', { granularity: 'monthly' })),
  record_not_editable: () => new BadRequestException(errorBody('record_not_editable', 'x', { status: 'approved' })),
  record_not_submittable: () =>
    new BadRequestException(errorBody('record_not_submittable', 'x', { status: 'approved' })),
  record_not_reviewable: () => new BadRequestException(errorBody('record_not_reviewable', 'x', { status: 'draft' })),
  record_not_approvable: () => new BadRequestException(errorBody('record_not_approvable', 'x', { status: 'draft' })),
  record_not_voidable: () => new BadRequestException(errorBody('record_not_voidable', 'x', { status: 'locked' })),
  record_not_rejectable: () => new BadRequestException(errorBody('record_not_rejectable', 'x', { status: 'draft' })),
  record_not_recallable: () => new RecordNotRecallableError('under_review'),
  evidence_detach_required: () => new EvidenceDetachRequiredError(2),
  bulk_file_missing: () => new BadRequestException(errorBody('bulk_file_missing', 'x')),
  bulk_file_type: () => new BadRequestException(errorBody('bulk_file_type', 'x')),
  bulk_file_empty: () => new BadRequestException(errorBody('bulk_file_empty', 'x')),
  bulk_no_rows: () => new BadRequestException(errorBody('bulk_no_rows', 'x')),
  bulk_too_many_rows: () => new BadRequestException(errorBody('bulk_too_many_rows', 'x', { rows: 2, max: 1 })),
  bulk_file_encoding: () => new BadRequestException(errorBody('bulk_file_encoding', 'x')),
  bulk_workbook_encoding: () => new BadRequestException(errorBody('bulk_workbook_encoding', 'x')),
  bulk_workbook_unreadable: () => unreadableWorkbook(),
  bulk_workbook_no_sheets: () => new BadRequestException(errorBody('bulk_workbook_no_sheets', 'x')),
  bulk_workbook_first_sheet_not_worksheet: () => new BadRequestException(errorBody('bulk_workbook_first_sheet_not_worksheet', 'x')),
  bulk_workbook_too_large: () => unpackedTooLarge(10 * 1024 * 1024),
  bulk_xls_too_large: () => xlsTooLarge(),
  node_placement_invalid: () => nodePlacementInvalid(),
  node_type_fixed: () => nodeTypeFixed(),
  tree_cycle: () => treeCycle(),
  node_move_blocked: () => nodeMoveBlocked(),
  control_change_blocked: () => controlChangeBlocked(['records', 'assignments']),
  entity_closed_to_data_entry: () => entityClosedToDataEntry(),
  subsidiary_not_assignable: () => subsidiaryNotAssignable(),
  boundary_subsidiary_not_reportable: () => boundarySubsidiaryNotReportable(),
  geography_without_factors: () => geographyWithoutFactors('UK'),
  company_selection_required: () => new CompanySelectionRequiredError(),
  organisation_selection_required: () => new OrganisationSelectionRequiredError(),
  first_customer_self_invitation_forbidden: () => new ForbiddenException(errorBody('first_customer_self_invitation_forbidden', 'x')),
  staff_required: () => new ForbiddenException(errorBody('staff_required', 'x')),
  current_organisation_hide_forbidden: () => new ConflictException(errorBody('current_organisation_hide_forbidden', 'x')),
  organisation_archived: () => new ConflictException(errorBody('organisation_archived', 'x')),
  organisation_id_retired: () => new ConflictException(errorBody('organisation_id_retired', 'x')),
  deletion_forbidden: () => new ForbiddenException(errorBody('deletion_forbidden', 'x')),
  deletion_has_children: () => new ConflictException(errorBody('deletion_has_children', 'x')),
  deletion_has_inventory: () => new ConflictException(errorBody('deletion_has_inventory', 'x')),
  organisation_not_found: () => new ResourceNotFoundError('organisation_not_found'),
  account_in_another_organisation: () => new AccountInAnotherOrganisationError(),
  invitation_no_longer_valid: () => new InvitationNoLongerValidError(),
  access_restore_incomplete: () => new AccessRestoreIncompleteError(),
  access_restore_superseded: () => new AccessRestoreSupersededError(),
  access_changed: () => new AccessChangedError(),
  notice_acknowledgement_required: pendingNoticeError,
  notice_version_changed: changedNoticeError,
  gas_composition_outside_boundary: () => new GasCompositionOutsideBoundaryError(),
  reporting_year_closed: () => new ReportingYearClosedError(),
  non_authoritative_approval_refused: () => new NonAuthoritativeApprovalRefusedError(),
  single_entry_period_conflict: () =>
    new SingleEntryPeriodConflictError('central_reporter', { category: 'Electricity', reportingYear: 2026, periodValue: 'March' }),
  fuel_file_sheet_missing: () => new BadRequestException(errorBody('fuel_file_sheet_missing', 'x')),
  record_in_batch: () => new ConflictException(errorBody('record_in_batch', 'x')),
  fuel_batch_not_found: () => new ResourceNotFoundError('fuel_batch_not_found'),
  fuel_batch_not_open: () => new ConflictException(errorBody('fuel_batch_not_open', 'x')),
  fuel_batch_reporting_changed: () => new ConflictException(errorBody('fuel_batch_reporting_changed', 'x')),
  bulk_file_too_large: () => fileTooLarge(32 * 1024 * 1024),
  bulk_read_too_slow: () => readTooSlow(30_000),
  bulk_header_row_not_offered: () => headerRowNotOffered(25),
  bulk_sheet_not_found: () => sheetPositionMissing(2),
  bulk_category_closed: () => bulkErrors.categoryClosed('Electricity'),
  bulk_file_uploaded_before: () => bulkErrors.uploadedBefore(),
  bulk_upload_not_eligible: () => bulkErrors.notEligible(),
  bulk_upload_not_found: () => new BulkUploadNotFoundError(),
  bulk_upload_not_draft: () => bulkErrors.notDraft(),
  bulk_staged_pricing_changed: () => new ConflictException(errorBody('bulk_staged_pricing_changed', 'Release the staged rows and upload again.')),
  bulk_pricing_unavailable: () => bulkErrors.pricingUnavailable(),
  bulk_preview_required: () => bulkErrors.previewRequired(),
  bulk_upload_other_membership: () => bulkErrors.otherMembership(),
  bulk_upload_outside_selected_company: () => bulkErrors.outsideSelectedCompany(),
  bulk_columns_invalid: () => bulkErrors.columnsInvalid(),
  bulk_values_unanswered: () => bulkErrors.valuesUnanswered(3),
  bulk_mapping_not_found: () => new BulkMappingNotFoundError(),
  bulk_mapping_target_invalid: () => bulkErrors.mappingTargetInvalid(),
};

/** What `fn` threw — it must throw. */
function thrown(fn: () => unknown): HttpException {
  try {
    fn();
  } catch (e) {
    return e as HttpException;
  }
  throw new Error('expected a refusal');
}

function evidenceFile(mimetype: string, content: string): Express.Multer.File {
  const buffer = Buffer.from(content);
  return { mimetype, buffer, size: buffer.length, originalname: 'f' } as Express.Multer.File;
}

describe('every domain code, as the client receives it', () => {
  it('keeps budget refusals byte-identical despite caller text, counts and extra fields', () => {
    const expected = {
      statusCode: 422, error: 'Unprocessable Entity',
      message: 'Narrow the request and try again.', code: 'query_too_broad',
    };
    const clean = send(new QueryTooBroadError());
    expect(clean.status).toBe(422);
    expect(clean.body).toEqual(expected);
    for (const raw of [
      { code: 'query_too_broad', message: 'Tenant A has 10000 records', matchedRows: 10000, params: { id: 'foreign' } },
      { code: 'query_too_broad', message: ['secret'], coverage: { ids: ['private'] }, limit: 10, error: 'secret' },
    ]) {
      expect(JSON.stringify(send(new HttpException(raw, 422)).body)).toBe(JSON.stringify(clean.body));
    }
  });
  it('tells the client when to retry an invitation past the refusal bound (pre-g5-security-hardening)', () => {
    const setHeader = vi.fn();
    const host = {
      switchToHttp: () => ({
        getRequest: () => ({ method: 'POST', url: '/api/v1/users/invitations' }),
        getResponse: () => ({ status: vi.fn().mockReturnValue({ json: vi.fn() }), setHeader, headersSent: false }),
      }),
    };
    new HttpExceptionFilter({ event: vi.fn() } as never).catch(new InviteRefusalsExhaustedError(1_234), host as never);
    expect(setHeader).toHaveBeenCalledWith('Retry-After', 1_234);
  });
  it('has a thrower — no registry code goes unused', () => {
    expect(Object.keys(THROWERS).sort()).toEqual(Object.keys(DOMAIN_ERROR_STATUS).sort());
  });

  it.each(Object.entries(THROWERS))('%s: its status, its code, exactly its declared params', (code, make) => {
    const exception = make();
    const { status, body } = send(exception);
    expect(status).toBe(API_ERROR_STATUS[code as ApiErrorCode]);
    expect(body.code).toBe(code);
    expect(body.statusCode).toBe(status);
    expect(typeof body.message).toBe('string');
    expect(Object.keys((body.params as object | undefined) ?? {}).sort()).toEqual(
      [...(API_ERROR_PARAMS[code as ApiErrorCode] ?? [])].sort(),
    );
    expect(errorCodeOf(exception)).toBe(code);
  });

  it('keeps each class the Nest exception it extends (instanceof readers, toThrow(message) specs)', () => {
    expect(new RecordChangedError()).toBeInstanceOf(ConflictException);
    expect(new SelfApprovalRefusedError()).toBeInstanceOf(ForbiddenException);
    expect(new SelfReviewRefusedError()).toBeInstanceOf(ForbiddenException);
    expect(new EvidenceRequiredError('Electricity')).toBeInstanceOf(BadRequestException);
    expect(new ApprovalEvidenceMissingError('Refrigerants')).toBeInstanceOf(BadRequestException);
    expect(new ResourceNotFoundError('record_not_found')).toBeInstanceOf(NotFoundException);
    expect(new ResourceNotFoundError('record_not_found').message).toBe('Activity record not found');
    expect(new SubmitAuthorRefusedError(true).message).toMatch(/resubmit/);
    expect(new AuthorOnlyRefusedError('edit').message).toMatch(/edit/);
    expect(new AuthorOnlyRefusedError('recall').message).toMatch(/recall/);
    expect(new AuthorOnlyRefusedError('edit').getStatus()).toBe(403);
  });

  it('carries canonical params — period and year as stored, category as stored', () => {
    expect(send(new PeriodLockedError('x', PERIOD)).body.params).toEqual({ period: 'March', year: 2025 });
    expect(send(new EvidenceRequiredError('Natural Gas')).body.params).toEqual({ category: 'Natural Gas' });
  });
});

describe('a not-found answer says what kind of thing, never why', () => {
  it('is the same body every time — nothing of the request or the row in it', () => {
    const first = send(new ResourceNotFoundError('record_not_found')).body;
    const second = send(new ResourceNotFoundError('record_not_found')).body;
    expect(first).toEqual(second);
    expect(first).toEqual({
      statusCode: 404,
      error: 'Not Found',
      message: 'Activity record not found',
      code: 'record_not_found',
    });
  });

  it('keeps the sentences the routes always answered with', () => {
    expect(send(new ResourceNotFoundError('subsidiary_not_found')).body.message).toBe('Subsidiary not found');
    expect(send(new ResourceNotFoundError('location_not_found')).body.message).toBe('Location not found');
    expect(send(new ResourceNotFoundError('access_grant_not_found')).body.message).toBe('Grant not found');
  });
});

describe('the filter codes what arrives uncoded', () => {
  it.each([
    [new BadRequestException('nope'), 400, 'bad_request'],
    [new UnauthorizedException('Invalid or expired token'), 401, 'unauthorized'],
    [new ForbiddenException('Only a masterkey may read the audit trail'), 403, 'forbidden'],
    [new NotFoundException('Target not found'), 404, 'not_found'],
    [new ConflictException('This reporting period is already locked.'), 409, 'conflict'],
    [new ThrottlerException(), 429, 'rate_limited'],
    [new HttpException('Gone', 410), 410, 'bad_request'],
  ] as const)('%s → %i %s, its message kept', (exception, status, code) => {
    const { status: sent, body } = send(exception);
    expect(sent).toBe(status);
    expect(body.code).toBe(code);
    expect(body.message).toBe((exception as Error).message);
  });

  it("an oversized body from body-parser is a 413 'payload_too_large'", () => {
    const err = Object.assign(new Error('request entity too large'), { type: 'entity.too.large' });
    const { status, body } = send(err);
    expect(status).toBe(413);
    expect(body.code).toBe('payload_too_large');
    expect(body.message).toMatch(/smaller batches/);
  });

  it('keeps a calculation refusal whole — its code and its coverage', () => {
    const coverage = { category: 'Fuel', activityType: 'diesel', geographyCode: 'GB', reportingYear: 2019, unit: 'litres' };
    const body = toErrorBody(422, { statusCode: 422, message: 'No factor', code: 'no_factor', coverage });
    expect(body).toMatchObject({ statusCode: 422, error: 'Unprocessable Entity', code: 'no_factor', coverage });
  });

  it('drops a coverage code thrown at its old 404 — the map and the class move together', () => {
    // Decisions 2026-11-20, D4: `no_factor` answers 422. A 404 carrying it is
    // a half-done change, and the filter answers the 404's generic code.
    const body = toErrorBody(404, { statusCode: 404, message: 'No factor', code: 'no_factor' });
    expect(body).toMatchObject({ statusCode: 404, code: 'not_found' });
  });
});

describe('what an error body can never carry', () => {
  it('a 5xx cause — InternalServerErrorException text is replaced, and logged instead', () => {
    const { status, body, logged } = send(
      new InternalServerErrorException('Failed to store file: name resolution failed for storage.internal'),
    );
    expect(status).toBe(500);
    expect(body).toEqual({
      statusCode: 500,
      code: 'internal_error',
      message: 'Internal server error',
      error: 'Internal Server Error',
    });
    expect(logged).toContain('name resolution failed');
  });

  it('a 5xx that names a 4xx code still answers internal_error, with its own status text', () => {
    expect(send(new HttpException({ code: 'record_changed', message: 'secret detail' }, 503)).body).toEqual({
      statusCode: 503,
      code: 'internal_error',
      message: 'Internal server error',
      error: 'Service Unavailable',
    });
  });

  it('a status with no text of ours keeps the one it was thrown with', () => {
    expect(toErrorBody(410, { message: 'x', error: 'Gone' })).toMatchObject({ code: 'bad_request', error: 'Gone' });
  });

  it('a code it does not answer with — status, code and error text always agree', () => {
    expect(toErrorBody(400, { message: 'x', code: 'record_changed', error: 'Conflict' })).toMatchObject({
      statusCode: 400,
      code: 'bad_request',
      error: 'Bad Request',
    });
    expect(toErrorBody(404, { message: 'x', code: 'record_not_found' }).code).toBe('record_not_found');
  });

  it('a code outside the registry, or a prototype key', () => {
    expect(toErrorBody(409, { message: 'x', code: 'made_up' }).code).toBe('conflict');
    expect(toErrorBody(409, { message: 'x', code: 'constructor' }).code).toBe('conflict');
    expect(toErrorBody(409, { message: 'x', code: '__proto__' }).code).toBe('conflict');
  });

  it('params that are not plain strings or finite numbers, or keyed oddly', () => {
    const body = toErrorBody(409, {
      message: 'x',
      code: 'period_locked',
      params: {
        period: 'March',
        year: 2025,
        nested: { leak: 'B' },
        list: ['a'],
        nan: Number.NaN,
        inf: Number.POSITIVE_INFINITY,
        flag: true,
        'bad key': 'x',
      },
    });
    expect(body.params).toEqual({ period: 'March', year: 2025 });
    // An own `__proto__` key, as JSON.parse makes one (an object literal would not).
    const proto = toErrorBody(409, JSON.parse('{"message":"x","params":{"__proto__":"x","constructor":"y","period":"May"}}'));
    // A conflict without its own code declares no params, so none survive.
    expect(proto.params).toBeUndefined();
    const locked = toErrorBody(
      409,
      JSON.parse('{"message":"x","code":"period_locked","params":{"__proto__":"x","constructor":"y","period":"May","year":2025}}'),
    );
    expect(locked.params).toEqual({ period: 'May', year: 2025 });
    expect(Object.getPrototypeOf(locked.params)).toBe(Object.prototype);
    expect(toErrorBody(409, { message: 'x', params: ['a'] }).params).toBeUndefined();
  });

  it('a param the code does not declare — an id or caller text cannot ride along (independent review P3-2)', () => {
    const body = toErrorBody(409, {
      message: 'x',
      code: 'period_locked',
      params: { period: 'March', year: 2025, recordId: '3e84c2a0-0000-4000-8000-000000000000', category: '<img src=x>' },
    });
    expect(body.params).toEqual({ period: 'March', year: 2025 });
  });

  it("no params at all once a code is downgraded to its status's generic one", () => {
    const body = toErrorBody(400, { message: 'x', code: 'period_locked', params: { period: 'March', year: 2025 } });
    expect(body.code).toBe('bad_request');
    expect(body.params).toBeUndefined();
    expect(toErrorBody(409, { message: 'x', params: 'a' }).params).toBeUndefined();
  });

  it('a message that is not a sentence or a list of them', () => {
    expect(toErrorBody(400, { message: { nested: true } }).message).toBe('Bad Request');
    expect(toErrorBody(400, { message: ['ok', 3] }).message).toBe('Bad Request');
  });

  it('a statusCode other than the one sent', () => {
    expect(toErrorBody(404, { statusCode: 200, message: 'x' }).statusCode).toBe(404);
  });
});

describe('CodedValidationPipe', () => {
  const pipe = new CodedValidationPipe(GLOBAL_VALIDATION_OPTIONS);
  const meta = { type: 'body' as const, metatype: UpdatePreferencesDto };

  async function refusal(value: unknown) {
    try {
      await pipe.transform(value, meta);
    } catch (e) {
      return send(e).body;
    }
    throw new Error('the pipe accepted it');
  }

  it('answers a refused DTO with validation_failed and Nest\'s list of sentences', async () => {
    const body = await refusal({ language: 'de' });
    expect(body.code).toBe('validation_failed');
    expect(body.statusCode).toBe(400);
    expect(Array.isArray(body.message)).toBe(true);
    expect((body.message as string[]).join(' ')).toMatch(/language/);
  });

  it('refuses a field the DTO does not declare', async () => {
    const body = await refusal({ language: 'tr', theme: 'dark' });
    expect(body.code).toBe('validation_failed');
    expect((body.message as string[]).join(' ')).toMatch(/theme should not exist/);
  });

  it('accepts a supported locale', async () => {
    await expect(pipe.transform({ language: 'tr' }, meta)).resolves.toMatchObject({ language: 'tr' });
  });
});

describe('CodedValidationPipe — a constraint with its own code (LP4-04)', () => {
  const pipe = new CodedValidationPipe(GLOBAL_VALIDATION_OPTIONS);
  const CREATE = {
    subsidiaryId: '22222222-2222-2222-2222-222222220001',
    reportingYear: 2026,
    reportingPeriod: 'monthly',
    periodValue: 'January',
    category: 'Electricity',
    activityValue: 1200,
    activityUnit: 'kWh',
  };
  const PREVIEW = { category: 'Electricity', geographyCode: 'UK', reportingYear: 2026, value: 1200, unit: 'kWh' };

  async function refusal(metatype: new () => object, value: unknown) {
    try {
      await pipe.transform(value, { type: 'body', metatype });
    } catch (e) {
      return send(e).body;
    }
    throw new Error('the pipe accepted it');
  }

  it.each([
    ['CreateActivityRecordDto', CreateActivityRecordDto, { ...CREATE, activityValue: ACTIVITY_VALUE_MAX + 1 }],
    ['UpdateActivityRecordDto', UpdateActivityRecordDto, { activityValue: ACTIVITY_VALUE_MAX + 1 }],
    ['CalculationInputDto', CalculationInputDto, { ...PREVIEW, value: ACTIVITY_VALUE_MAX + 1 }],
  ])('%s: a value above ACTIVITY_VALUE_MAX alone answers activity_value_too_large', async (_, Dto, body) => {
    const refused = await refusal(Dto, body);
    expect(refused.code).toBe('activity_value_too_large');
    expect(refused.statusCode).toBe(400);
    // The field's English sentence, as one string like every domain code's.
    expect(refused.message).toMatch(/^(activityValue|value) must not be greater than 1000000000000$/);
    expect(refused.params).toBeUndefined();
  });

  it('accepts the bound itself — only a value past it is refused', async () => {
    await expect(
      pipe.transform({ ...CREATE, activityValue: ACTIVITY_VALUE_MAX }, { type: 'body', metatype: CreateActivityRecordDto }),
    ).resolves.toMatchObject({ activityValue: ACTIVITY_VALUE_MAX });
    await expect(
      pipe.transform({ ...PREVIEW, value: ACTIVITY_VALUE_MAX }, { type: 'body', metatype: CalculationInputDto }),
    ).resolves.toMatchObject({ value: ACTIVITY_VALUE_MAX });
  });

  it('keeps validation_failed when another field is refused too — one code must not hide the other refusal', async () => {
    const refused = await refusal(CreateActivityRecordDto, {
      ...CREATE,
      activityValue: ACTIVITY_VALUE_MAX + 1,
      category: 'Nope',
    });
    expect(refused.code).toBe('validation_failed');
  });

  it.each([
    // The coded field FIRST in declaration order, then after: the answer
    // must not depend on which failure class-validator lists first.
    ['the over-bound value before a bad unit', { ...CREATE, activityValue: ACTIVITY_VALUE_MAX + 1, activityUnit: 'furlongs' }],
    ['a bad year before the over-bound value', { ...CREATE, reportingYear: 1066, activityValue: ACTIVITY_VALUE_MAX + 1 }],
  ])('keeps validation_failed with %s', async (_, body) => {
    expect((await refusal(CreateActivityRecordDto, body)).code).toBe('validation_failed');
  });

  it('keeps validation_failed for a value that fails an uncoded rule as well (a string fails isNumber, min and max)', async () => {
    expect((await refusal(CreateActivityRecordDto, { ...CREATE, activityValue: '2e12' })).code).toBe('validation_failed');
  });

  it('keeps validation_failed for a negative value — only the bound is coded', async () => {
    expect((await refusal(CreateActivityRecordDto, { ...CREATE, activityValue: -1 })).code).toBe('validation_failed');
  });
});

describe('failureCode', () => {
  class Probe {
    @Min(0)
    @Max(10, codedConstraint('activity_value_too_large'))
    v!: unknown;
  }
  const failure = (v: unknown): ValidationError => validateSync(plainToInstance(Probe, { v }))[0];

  it('names the code when every failed constraint declares it', () => {
    expect(failureCode(failure(11))).toBe('activity_value_too_large');
  });

  it('is null when a failed constraint declares none', () => {
    expect(failureCode(failure(-1))).toBeNull();
    expect(failureCode(failure('x'))).toBeNull();
  });

  it('is null for a failure with nested children or no constraints, and for a context that is not a registry code', () => {
    // Coded on its own constraints, but with nested failures beneath it.
    expect(
      failureCode({
        property: 'p',
        constraints: { max: 'too big' },
        contexts: { max: { code: 'activity_value_too_large' } },
        children: [failure(-1)],
      } as ValidationError),
    ).toBeNull();
    expect(
      failureCode({
        property: 'p',
        constraints: { max: 'too big' },
        contexts: { max: { code: 'activity_value_too_large' } },
        children: [],
      } as ValidationError),
    ).toBe('activity_value_too_large');
    expect(failureCode({ property: 'p', children: [] } as ValidationError)).toBeNull();
    expect(
      failureCode({
        property: 'p',
        constraints: { max: 'too big' },
        contexts: { max: { code: 'not_a_code' } },
      } as ValidationError),
    ).toBeNull();
    // An Object.prototype key is not a code.
    expect(
      failureCode({
        property: 'p',
        constraints: { max: 'too big' },
        contexts: { max: { code: 'toString' } },
      } as ValidationError),
    ).toBeNull();
  });
});

// calc-engine-v2-1-conformance (specification v2.1 §2.3): a Türkiye mobile
// record without its vehicle mode keeps its code on a 422; any other code
// thrown at a status not its own still loses it.
describe('toErrorBody — activity_type_required on 422', () => {
  it('keeps the code on 422 and on 400', () => {
    expect(toErrorBody(422, { statusCode: 422, message: 'name its type', code: 'activity_type_required' }).code).toBe('activity_type_required');
    expect(toErrorBody(400, { statusCode: 400, message: 'name its type', code: 'activity_type_required' }).code).toBe('activity_type_required');
  });

  it('still drops a code thrown at a status it does not answer with', () => {
    expect(toErrorBody(409, { statusCode: 409, message: 'x', code: 'activity_type_required' }).code).not.toBe('activity_type_required');
    expect(toErrorBody(422, { statusCode: 422, message: 'x', code: 'unit_not_for_category' }).code).not.toBe('unit_not_for_category');
  });
});
