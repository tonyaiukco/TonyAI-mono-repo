import { ApiError, api } from "@/lib/api";
import type { BulkSendDeps } from "@/lib/bulk-flow-view";
import { API_ERROR_STATUS, isApiErrorCode } from "@/lib/types";

/** The send's calls, through the API client (`lib/bulk-flow-view.ts` takes them injected, so a spec can stub them). */
export const BULK_SEND_DEPS: BulkSendDeps<File> = {
  send: (id, body) => api.sendBulkUpload(id, body),
  formPackages: (id) => api.formBulkUploadPackages(id),
  uploadToPackage: (batchId, file) => api.uploadFuelBatchEvidence(batchId, file),
  uploadToPackages: (batchIds, file) => api.uploadPackagesEvidence(batchIds, file),
  submitPackages: (batchIds) => api.bulkSubmitFuelBatches(batchIds),
};

/** A refusal named only by its code (a package's submit, a formation step) as an error the catalogue words. */
export function codeAsError(code: string): ApiError {
  return isApiErrorCode(code) ? new ApiError("", API_ERROR_STATUS[code], code) : new ApiError("", 500);
}
