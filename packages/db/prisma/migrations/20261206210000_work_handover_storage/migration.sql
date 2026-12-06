-- Expand-only: the previous API runs unchanged on it (no forward-only marker).
-- central-reporter-work-handover. The actual sender of each submission
-- attempt is already stored in review_assignments.submitted_by; this
-- migration adds no column to activity_records or fuel_batches. The actor
-- of a transfer and the assignee of a work item are members of the
-- item's organisation (organisation_memberships), never only of another.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- CreateTable
CREATE TABLE "work_transfer_events" (
    "id" UUID NOT NULL,
    "organisation_id" UUID NOT NULL,
    "subsidiary_id" UUID NOT NULL,
    "category" TEXT NOT NULL,
    "generation" INTEGER NOT NULL,
    "entry_party" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "actor_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "work_transfer_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "work_transfer_coverage" (
    "transfer_id" UUID NOT NULL,
    "organisation_id" UUID NOT NULL,
    "subsidiary_id" UUID NOT NULL,
    "record_id" UUID NOT NULL,

    CONSTRAINT "work_transfer_coverage_pkey" PRIMARY KEY ("transfer_id","record_id")
);

-- CreateTable
CREATE TABLE "work_handover_items" (
    "id" UUID NOT NULL,
    "organisation_id" UUID NOT NULL,
    "subsidiary_id" UUID NOT NULL,
    "record_id" UUID,
    "package_id" UUID,
    "assignee_id" UUID,
    "revision" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "work_handover_items_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "work_transfer_events_subsidiary_id_category_generation_key" ON "work_transfer_events"("subsidiary_id", "category", "generation");

-- CreateIndex
CREATE UNIQUE INDEX "work_transfer_events_id_subsidiary_id_organisation_id_key" ON "work_transfer_events"("id", "subsidiary_id", "organisation_id");

-- CreateIndex
CREATE INDEX "work_transfer_coverage_record_id_idx" ON "work_transfer_coverage"("record_id");

-- CreateIndex
CREATE UNIQUE INDEX "work_handover_items_record_id_key" ON "work_handover_items"("record_id");

-- CreateIndex
CREATE UNIQUE INDEX "work_handover_items_package_id_key" ON "work_handover_items"("package_id");

-- CreateIndex
CREATE INDEX "work_handover_items_organisation_id_assignee_id_id_idx" ON "work_handover_items"("organisation_id", "assignee_id", "id");

-- AddForeignKey
ALTER TABLE "work_transfer_events" ADD CONSTRAINT "work_transfer_events_subsidiary_id_organisation_id_fkey" FOREIGN KEY ("subsidiary_id", "organisation_id") REFERENCES "subsidiaries"("id", "organisation_id") ON DELETE CASCADE ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "work_transfer_events" ADD CONSTRAINT "work_transfer_events_actor_id_organisation_id_fkey" FOREIGN KEY ("actor_id", "organisation_id") REFERENCES "organisation_memberships"("profile_id", "organisation_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "work_transfer_coverage" ADD CONSTRAINT "work_transfer_coverage_transfer_id_subsidiary_id_organisat_fkey" FOREIGN KEY ("transfer_id", "subsidiary_id", "organisation_id") REFERENCES "work_transfer_events"("id", "subsidiary_id", "organisation_id") ON DELETE CASCADE ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "work_transfer_coverage" ADD CONSTRAINT "work_transfer_coverage_record_id_subsidiary_id_fkey" FOREIGN KEY ("record_id", "subsidiary_id") REFERENCES "activity_records"("id", "subsidiary_id") ON DELETE CASCADE ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "work_handover_items" ADD CONSTRAINT "work_handover_items_subsidiary_id_organisation_id_fkey" FOREIGN KEY ("subsidiary_id", "organisation_id") REFERENCES "subsidiaries"("id", "organisation_id") ON DELETE CASCADE ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "work_handover_items" ADD CONSTRAINT "work_handover_items_record_id_subsidiary_id_fkey" FOREIGN KEY ("record_id", "subsidiary_id") REFERENCES "activity_records"("id", "subsidiary_id") ON DELETE CASCADE ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "work_handover_items" ADD CONSTRAINT "work_handover_items_package_id_subsidiary_id_fkey" FOREIGN KEY ("package_id", "subsidiary_id") REFERENCES "fuel_batches"("id", "subsidiary_id") ON DELETE CASCADE ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "work_handover_items" ADD CONSTRAINT "work_handover_items_assignee_id_organisation_id_fkey" FOREIGN KEY ("assignee_id", "organisation_id") REFERENCES "organisation_memberships"("profile_id", "organisation_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE work_transfer_events
  ADD CHECK (generation > 0),
  ADD CHECK (entry_party IN ('central_reporter', 'company_user'));
ALTER TABLE work_handover_items
  ADD CHECK (num_nonnulls(record_id, package_id) = 1),
  ADD CHECK (revision > 0);

ALTER TABLE work_transfer_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE work_transfer_coverage ENABLE ROW LEVEL SECURITY;
ALTER TABLE work_handover_items ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  client_role text;
  target_table text;
BEGIN
  FOREACH client_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = client_role) THEN
      EXECUTE format('REVOKE ALL ON work_transfer_events, work_transfer_coverage, work_handover_items FROM %I', client_role);
    END IF;
  END LOOP;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'tonyai_runtime') THEN
    GRANT SELECT, INSERT ON work_transfer_events, work_transfer_coverage, work_handover_items TO tonyai_runtime;
    GRANT UPDATE (assignee_id, revision) ON work_handover_items TO tonyai_runtime;
    FOREACH target_table IN ARRAY ARRAY['work_transfer_events', 'work_transfer_coverage', 'work_handover_items'] LOOP
      EXECUTE format('CREATE POLICY runtime_access ON %I TO tonyai_runtime USING (true) WITH CHECK (true)', target_table);
    END LOOP;
  END IF;
END $$;

COMMIT;
