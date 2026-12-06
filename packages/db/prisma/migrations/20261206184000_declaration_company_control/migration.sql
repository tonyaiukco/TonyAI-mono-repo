CREATE OR REPLACE FUNCTION "public"."subsidiaries_tree_shape"() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  root_id uuid;
  parent_type text;
  parent_control text;
  subtree uuid[];
BEGIN
  IF pg_catalog.current_setting('session_replication_role') = 'replica' THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW."node_type" IS DISTINCT FROM OLD."node_type" THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA018',
      MESSAGE = format('node_type_fixed: subsidiary %s keeps the type it was created with', OLD."id");
  END IF;
  -- A change of organisation (an owner session only; TA004) is a placement
  -- change too: a moved root must not become an organisation's second root.
  IF TG_OP = 'UPDATE'
     AND NEW."parent_id" IS NOT DISTINCT FROM OLD."parent_id"
     AND NEW."control" IS NOT DISTINCT FROM OLD."control"
     AND NEW."organisation_id" IS NOT DISTINCT FROM OLD."organisation_id" THEN
    RETURN NEW;
  END IF;
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA018',
      MESSAGE = 'write the group tree under READ COMMITTED: a stricter isolation level cannot see a node or record committed meanwhile';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtext('tonyai.subsidiary_tree'),
    pg_catalog.hashtext(NEW."organisation_id"::text));

  -- A company written without a parent, by any writer (the previous image, the
  -- seed, a fixture): under the root, or the root itself when there is none
  -- (RD14).
  IF TG_OP = 'INSERT' AND NEW."parent_id" IS NULL AND NEW."node_type" <> 'holding' THEN
    SELECT s."id" INTO root_id
      FROM "public"."subsidiaries" s
     WHERE s."organisation_id" = NEW."organisation_id"
       AND s."node_type" = 'holding'
       AND s."id" <> NEW."id";
    IF root_id IS NULL THEN
      NEW."node_type" := 'holding';
    ELSE
      NEW."parent_id" := root_id;
    END IF;
  END IF;

  -- The holding is the one root.
  IF NEW."node_type" = 'holding' THEN
    IF NEW."parent_id" IS NOT NULL THEN
      RAISE EXCEPTION USING
        ERRCODE = 'TA018',
        MESSAGE = format('node_placement_invalid: subsidiary %s is the holding, the root: it has no parent', NEW."id");
    END IF;
    IF EXISTS (
      SELECT 1 FROM "public"."subsidiaries" s
       WHERE s."organisation_id" = NEW."organisation_id"
         AND s."node_type" = 'holding'
         AND s."id" <> NEW."id"
    ) THEN
      RAISE EXCEPTION USING
        ERRCODE = 'TA018',
        MESSAGE = format('node_placement_invalid: organisation %s already has its holding', NEW."organisation_id");
    END IF;
  ELSIF NEW."parent_id" IS NULL THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA018',
      MESSAGE = format('node_placement_invalid: subsidiary %s needs a parent: only the holding has none', NEW."id");
  END IF;

  -- Placement by type (RD7); never under an associate.
  IF NEW."parent_id" IS NOT NULL
     AND (TG_OP = 'INSERT' OR NEW."parent_id" IS DISTINCT FROM OLD."parent_id") THEN
    SELECT s."node_type"::text, s."control"::text INTO parent_type, parent_control
      FROM "public"."subsidiaries" s
     WHERE s."id" = NEW."parent_id"
       AND s."organisation_id" = NEW."organisation_id";
    IF NOT FOUND THEN
      RAISE EXCEPTION USING
        ERRCODE = 'TA018',
        MESSAGE = format('node_placement_invalid: the parent of subsidiary %s is not a node of its organisation', NEW."id");
    END IF;
    IF parent_control = 'associate'
       OR NOT (
         (parent_type IN ('holding', 'sub_holding') AND NEW."node_type" IN ('sub_holding', 'sector_group', 'company'))
         OR (parent_type = 'sector_group' AND NEW."node_type" = 'company')
         OR (parent_type IN ('company', 'child_company') AND NEW."node_type" = 'child_company')
       ) THEN
      RAISE EXCEPTION USING
        ERRCODE = 'TA018',
        MESSAGE = format('node_placement_invalid: a %s cannot sit under a %s %s', NEW."node_type", parent_control, parent_type);
    END IF;
  END IF;

  -- A move: never under the node's own subtree, and never while the subtree
  -- holds a record in any status (RD6). The subtree's rows are locked before
  -- the records are counted, so a record being created for a node beneath —
  -- which share-locks that node's row (TA019) — has committed or waits.
  IF TG_OP = 'UPDATE' AND NEW."parent_id" IS DISTINCT FROM OLD."parent_id" THEN
    IF NEW."parent_id" = NEW."id" OR EXISTS (
      WITH RECURSIVE up ("id", "parent_id") AS (
        SELECT s."id", s."parent_id" FROM "public"."subsidiaries" s WHERE s."id" = NEW."parent_id"
        UNION
        SELECT s."id", s."parent_id" FROM "public"."subsidiaries" s JOIN up ON s."id" = up."parent_id"
      )
      SELECT 1 FROM up WHERE up."id" = NEW."id"
    ) THEN
      RAISE EXCEPTION USING
        ERRCODE = 'TA018',
        MESSAGE = format('tree_cycle: subsidiary %s cannot move under itself or a node beneath it', NEW."id");
    END IF;
    WITH RECURSIVE down ("id") AS (
      SELECT NEW."id"
      UNION
      SELECT s."id" FROM "public"."subsidiaries" s JOIN down d ON s."parent_id" = d."id"
    )
    SELECT pg_catalog.array_agg(down."id") INTO subtree FROM down;
    PERFORM 1 FROM "public"."subsidiaries" s WHERE s."id" = ANY (subtree) FOR NO KEY UPDATE;
    IF EXISTS (SELECT 1 FROM "public"."activity_records" r WHERE r."subsidiary_id" = ANY (subtree)) THEN
      RAISE EXCEPTION USING
        ERRCODE = 'TA018',
        MESSAGE = format('node_move_blocked: subsidiary %s or a node beneath it holds activity records', NEW."id");
    END IF;
  END IF;

  -- Associate: a company or child company only, and only while it has no
  -- child, no record and no grant (RD3; the API also checks the boundary).
  -- The node's own row is locked by this UPDATE, so a record or grant being
  -- created for it — which share-locks that row (TA019, TA020) — has
  -- committed, and is counted, or waits and is then refused.
  IF NEW."control" = 'associate'
     AND (TG_OP = 'INSERT' OR OLD."control" IS DISTINCT FROM 'associate') THEN
    IF NEW."node_type" NOT IN ('company', 'child_company') THEN
      RAISE EXCEPTION USING
        ERRCODE = 'TA018',
        MESSAGE = format('node_placement_invalid: a %s is always controlled', NEW."node_type");
    END IF;
    -- A current declaration keeps its company reportable.
    IF TG_OP = 'UPDATE' AND (
      EXISTS (SELECT 1 FROM "public"."subsidiaries" c WHERE c."parent_id" = NEW."id")
      OR EXISTS (SELECT 1 FROM "public"."activity_records" r WHERE r."subsidiary_id" = NEW."id")
      OR EXISTS (SELECT 1 FROM "public"."user_subsidiary_access" a WHERE a."subsidiary_id" = NEW."id")
      OR EXISTS (
        SELECT 1
          FROM "public"."boundary_declaration_entities" d
         WHERE d."organisation_id" = NEW."organisation_id" AND d."subsidiary_id" = NEW."id")
    ) THEN
      RAISE EXCEPTION USING
        ERRCODE = 'TA018',
        MESSAGE = format('control_change_blocked: subsidiary %s has a child, a record, a grant or a declaration in a current boundary', NEW."id");
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;
