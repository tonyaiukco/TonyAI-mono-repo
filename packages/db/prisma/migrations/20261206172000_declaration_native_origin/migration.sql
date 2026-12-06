BEGIN;

-- A declaration first created by a direct cell edit has no historical version.
-- Rows copied from a version retain the complete immutable origin tuple.
ALTER TABLE "boundary_declarations"
  ALTER COLUMN "source_boundary_id" DROP NOT NULL,
  ALTER COLUMN "source_version" DROP NOT NULL,
  ALTER COLUMN "source_decision" DROP NOT NULL,
  ADD CONSTRAINT "boundary_declarations_origin_complete"
    CHECK (num_nonnulls("source_boundary_id", "source_version", "source_decision") IN (0, 3));

COMMIT;
