import { BadRequestException, ConflictException, HttpException } from '@nestjs/common';
import { BULK_FILE_MAX_SIZE_BYTES } from '@tonyai/shared-types';
import { ResourceNotFoundError, errorBody } from '../common/api-error';
import { fileTooLarge } from '../bulk-upload/bulk-file-reader';

/** An upload of another organisation, or one the caller may not read, answers as one that does not exist. */
export class BulkUploadNotFoundError extends ResourceNotFoundError {
  constructor() {
    super('bulk_upload_not_found');
  }
}

/** A saved choice of another organisation, or of a category the caller may not manage, answers as unknown. */
export class BulkMappingNotFoundError extends ResourceNotFoundError {
  constructor() {
    super('bulk_mapping_not_found');
  }
}

/**
 * "This file was uploaded before" (bulk-upload spec), at the send only: the
 * same file sent before would add no new row (owner decision 2026-12-01,
 * option C). A file that still adds rows is sent, only those rows.
 */
export class BulkFileUploadedBeforeError extends ConflictException {
  constructor() {
    super(errorBody('bulk_file_uploaded_before', 'This file was uploaded before and adds no new row.'));
  }
}

export const OUTSIDE_SELECTED_COMPANY = 'bulk_upload_outside_selected_company';

/** The bulk upload's refusals, each with its code (`localise-ui` recipe B). */
export const bulkErrors = {
  fileMissing: (): HttpException => new BadRequestException(errorBody('bulk_file_missing', 'No file was uploaded.')),
  fileTooLarge: (): HttpException => fileTooLarge(BULK_FILE_MAX_SIZE_BYTES),
  noRows: (): HttpException => new BadRequestException(errorBody('bulk_no_rows', 'The file has no data rows.')),
  categoryClosed: (category: string): HttpException =>
    new BadRequestException(
      errorBody('bulk_category_closed', `The category "${category}" is entered one record at a time; it does not open bulk upload.`, {
        category,
      }),
    ),
  uploadedBefore: (): HttpException => new BulkFileUploadedBeforeError(),
  pricingUnavailable: (): HttpException => new ConflictException(errorBody('bulk_pricing_unavailable', 'Resolve the missing fuel pricing before sending.')),
  previewRequired: (): HttpException =>
    new ConflictException(errorBody('bulk_preview_required', 'Review the current upload preview before sending.')),
  /** PR2 (item 29): no final, positive count of rows the uploader may enter. */
  notEligible: (): HttpException =>
    new ConflictException(errorBody('bulk_upload_not_eligible', 'There are no rows in this file you can enter yet. Answer the remaining values, or ask your masterkey for access.')),
  notDraft: (): HttpException =>
    new ConflictException(errorBody('bulk_upload_not_draft', 'This upload was already sent or discarded.')),
  otherMembership: (): HttpException =>
    new ConflictException(
      errorBody('bulk_upload_other_membership', 'This upload was made under another of your memberships. Switch to it to continue.'),
    ),
  /** Rows of companies the authority root reaches and the selected company does not. */
  outsideSelectedCompany: (): HttpException =>
    new ConflictException(
      errorBody(OUTSIDE_SELECTED_COMPANY, 'This file has rows for companies outside the selected company. Switch to the company above it to continue.'),
    ),
  columnsInvalid: (): HttpException =>
    new BadRequestException(errorBody('bulk_columns_invalid', 'Choose each field’s column from the file’s columns, one column per field.')),
  valuesUnanswered: (count: number): HttpException =>
    new BadRequestException(
      errorBody('bulk_values_unanswered', `${count} value(s) still need an answer before the upload can be sent.`, { count }),
    ),
  periodInvalid: (): HttpException => new BadRequestException(errorBody('validation_failed', ['fileValues.period is not a month or a year the product takes'])),
  answerInvalid: (): HttpException => new BadRequestException(errorBody('validation_failed', ['an entity answer names no entityKey'])),
  mappingTargetInvalid: (): HttpException =>
    new HttpException(errorBody('bulk_mapping_target_invalid', 'This saved choice cannot take that answer.'), 422),
};

