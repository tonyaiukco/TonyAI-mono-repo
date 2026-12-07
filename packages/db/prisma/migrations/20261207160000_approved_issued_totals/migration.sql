BEGIN;
ALTER TABLE public.report_datasets DROP CONSTRAINT report_datasets_schema_check;
ALTER TABLE public.report_datasets ADD CONSTRAINT report_datasets_schema_check
  CHECK (schema_version IN (1, 2, 3, 4, 5, 6, 7, 8) AND canonicalization = 'tonyai-report-dataset-v1');
COMMIT;
