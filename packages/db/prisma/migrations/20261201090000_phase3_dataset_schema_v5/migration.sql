-- Phase 3 (Bug Report v5 item 17; design D10): report dataset schema 5 — schema
-- 4's shape assessed under the declaration-by-tick rules (a company-level
-- included cell with no named source covers every record of its company and
-- category; a declared company's undeclared category is outside the
-- boundary). Only the version CHECK widens; the canonicalization tag is
-- unchanged, so every retained dataset of versions 1 to 4 keeps its
-- fingerprint and is recomputed under the rules it was captured under.

ALTER TABLE "report_datasets"
  DROP CONSTRAINT "report_datasets_schema_check";
ALTER TABLE "report_datasets"
  ADD CONSTRAINT "report_datasets_schema_check"
    CHECK ("schema_version" IN (1, 2, 3, 4, 5) AND "canonicalization" = 'tonyai-report-dataset-v1');
