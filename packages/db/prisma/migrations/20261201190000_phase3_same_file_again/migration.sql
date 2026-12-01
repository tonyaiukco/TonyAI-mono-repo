-- phase3: the same file again (owner decision 2026-12-01, option C).
--
-- A bulk file already sent for the organisation and category is no longer
-- refused whole: its draft is stored, its preview notes that it was uploaded
-- before, and its send is refused (`bulk_file_uploaded_before`, nothing
-- stored) only when it would add no new row. When rows of the earlier upload
-- were withdrawn, skipped or released, the same file sends just those rows.
-- So a second sent copy of a file is allowed, and the partial unique index
-- that kept one sent copy per organisation and category goes. Sends of one
-- file serialise on a transaction advisory lock in the API instead
-- (`pg_advisory_xact_lock(hashtext('tonyai.bulk_upload_file'), ...)`), so the
-- second of two concurrent sends plans against the first's stored rows; the
-- live-row dedupe index on `bulk_rows` still stores each repeat key once.

-- DropIndex
DROP INDEX IF EXISTS "import_batches_sent_file_key";

-- The lookup of a sent copy of a file (the preview's note, the send's check).
-- CreateIndex
CREATE INDEX "import_batches_organisation_id_category_sha256_idx" ON "import_batches"("organisation_id", "category", "sha256");
