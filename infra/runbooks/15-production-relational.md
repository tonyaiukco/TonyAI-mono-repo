# Production relational transfer

Use the manual release procedure in [runbook 14](14-production-release.md).
The relational module has no standalone cloud command. A successful rehearsal
does not authorize real data access. Keep the destination closed to customers,
direct Auth, email and background writers. Obtain separate approval for every
read, write, retry and expense. Before collecting any real data, require the
reviewed legal basis, provider arrangements, owner classification of all test
accounts and a proven recovery path. Never seed a hosted project.

## Private field mapping

The [field map](../scripts/production_relational_fields.json) lists every
application column in the 58 migrated public tables. Each field uses its original
PostgreSQL type through text input and output. Fixed UTC, ISO dates, hexadecimal
binary and round-trippable floats keep SQL NULL distinct from empty text and
JSON null. Check the ordered migration names and checksums against the accepted
revision. Keep the destination's own Prisma ledger. Reject incomplete migrations,
an unexpected application sequence, an unknown public table, missing columns,
trigger differences or privilege drift. The reviewed schema has no public
sequence. Never reset a provider sequence to a QA value.

| Scope | Rule |
| --- | --- |
| Organisations, subsidiaries, locations, access, staff, memberships, consents and decisions | Preserve all keys, flags, grants, prior removals, disabled accounts and archived tenants. Verify profile-to-Auth linkage. |
| Activity, inventory, declarations, bulk uploads, reports and audit history | Preserve each row and value. Keep tenant and object associations. Never recompute snapshots or overwrite prior audit rows. |
| `fuel_dedupe_keys.secret` | Sole protected organisation key. Require exactly 32 bytes and one row per keyed organisation. Fuel rows and keyed bulk rows require the matching key. Never regenerate it. |
| `auth.users` | [AUTH and OMIT](../scripts/production_relational.py) list copied and excluded fields. Keep IDs, email, confirmation, invitation and sign-in history, timestamps, restricted email-only metadata and role. Exclude all Auth delivery timestamps ending in `_sent_at`. Keep the original per-user `banned_until` values in the encrypted snapshot and owner-only production control storage after archive disposal. Place every destination account under the temporary Auth hold. |
| `auth.identities` | Keep email identity and provider IDs, UUID links, verified metadata and timestamps. The provider generates its email field. Require a single matching email identity per user. |
| Other Auth relations | Exclude `auth.audit_log_entries`, provider infrastructure, sessions, passwords, hashes, tokens, MFA, challenges, OAuth, logs and flow state. Refuse unsupported identity classes and active MFA. Any new provider relation requires classification. |
| Storage | The transfer uses the four private bucket inventories and verifies bytes independently. The database projection alone cannot recreate a file. Reject outstanding intents, in-progress imports and broken references. Fuel formats that never retained a source and a discarded bulk upload with an audited removal have no source to recover. Keep unreferenced objects. |
| Factor history and retired invitations | No fresh migration creates these rows. Never run the production factor loader before this copy. Independent IDs, timestamps and sealed events would be irreconcilable and could require rebuilding a fresh project. Preserve all originals. |
| Reviewed notices | Open classification question. Retain the existing exact comparison for `reviewed_notices` until separately resolved. A clean target starts empty. |
| Other application and durable Auth rows | Require an empty destination at first import. Never merge with pre-existing rows. |

The owner must inspect additional database schemas and the provider inventories
for custom extensions, nonstandard grants or durable data outside this mapping.
Any unexplained content blocks transfer. Check private historical payloads for
credentials before capture. The automated checks catch known credential fields
and link patterns but cannot classify arbitrary free text or opaque file content.
Do not send an encrypted archive, a database URL, raw hashes of organisation
keys, provider responses or query output to chat, Git, Terraform or logs.
Check provider logging, private memory and disk capacity against the rehearsal.
The relational snapshot is materialised in memory. A statement limit, memory
limit or possible plaintext leakage in provider logs is a stop condition.

## Transaction and verification

1. Under a coordinated quiet window, read one repeatable-read, read-only
   transaction. Check the hosted demo markers, pending writers, full inventory
   and encrypted manifest. Repeat the source read and object inventory while
   the hold is active. Any drift requires a new approved cutoff.
2. Hold the exclusive production receipt lock. Confirm the same approved
   project, journal, schema, access boundaries and target baseline. Refuse
   any unclassified data, open issuance, unsupported provider, pending Auth
   synchronization or migration drift. Password, session and link credentials
   must not move. Test direct Auth denial and fresh-access behavior against
   a disposable matching provider before live use.
3. Within one owner transaction, lock destination relations against concurrent
   writers, recheck catalog and contents, and stream escaped COPY input via
   private stdin into transaction-local staging tables. Let origin triggers run.
   Order by actual FKs and trigger dependencies. Load historical palette slots
   before the company tree to avoid fresh audit entries. Write home memberships
   through the pending membership path and restore exact acceptance fields.
   Restore archive timestamps last. Never weaken tenant, audit or record guards.
4. Force immediate constraint checking and compare both directions, including
   duplicate multiplicity, against every staged table. Scan the actual FK
   catalog independently, including compound and nullable keys. Reject extra
   audit events, changed grants, credentials, provider drift or altered values
   before commit. A failed statement closes the private session and rolls the
   transaction back. If the response was lost, reconcile from a fresh read
   against the same sealed snapshot and destination receipt before recovery.
5. Verify independent destination counts, checksums, identity restrictions,
   file associations, tenant isolation and the demo checks. Preserve the
   encrypted source through approved per-account activation and recovery.
   Respect the approved retention deadline. Resolve any conflict before
   capture. Disposal needs separate approval. No automatic login or mail.

## Exact-history stop conditions

Before scheduling, seek one approval per project for the read-only
[version check](../scripts/production_version_check.sql) after migrations.
Compare PostgreSQL and Auth versions. Require a false pending-migrations
flag and identical, non-null `catalog_sha256` digests. The preflight hashes
the full JSONB catalogue used by capture under the same session settings.
This covers the ordered migration history, public, Auth and Storage columns,
FK definitions and validity, trigger definitions and function digests,
sequence count, privilege text and replication mode. Coordinate supported
upgrades or a fresh matching target with the providers and recheck. Do not
normalize away ACL differences, edit migration history or downgrade a database.

With separate QA approval run the [history check](../scripts/production_history_check.sql).
It returns twenty-five booleans and no identifiers or customer payloads.
Repeat the scan if a previous result had six, twelve or seventeen columns.
Investigate every true result and verify the actual cutoff snapshot again.
The independent admission checks also inspect row relationships and period
overlaps. A clear history query does not authorize a write.

| Flag in SQL order | Meaning |
| --- | --- |
| 1 `factor_library_history` | Any of the five library tables has rows |
| 2 `reviewed_notices_present` | Legal notices require exact comparison pending classification |
| 3 `retired_invitation_history` | Legacy invitations exist |
| 4 `retired_parent` | Retired parent with a child |
| 5 `invalid_location_company` | Site under a retired node or sector group |
| 6 `closed_activity_entity` | Record on a closed site or ineligible company |
| 7 `unreportable_boundary_company` | Boundary includes an associate or sector group |
| 8 `invalid_exclusion_history` | Exclusion without an open organisation closure |
| 9 `historical_report_guard` | Retained report issuance |
| 10 `frozen_boundary_guard` | Frozen historical boundary |
| 11 `outstanding_invitation` | Open or unsettled invitation generation |
| 12 `unsettled_storage` | Upload or deletion intent |
| 13 `unvalidated_foreign_keys` | Public or Auth FK marked NOT VALID |
| 14 `orphan_review_audit` | Review or priced audit evidence without a source organisation |
| 15 `fuel_batch_activity` | Activity requiring a batch step |
| 16 `reporting_entity_drift` | Entry party or reporting company would change or be refused |
| 17 `unassignable_company_grant` | Grant on an associate or sector group |
| 18 `activity_records_slot_kind` | A live slot has both typed and untyped records |
| 19 `activity_records_single_entry` | Different entry parties overlap in a month |
| 20 `report_datasets_guard` | Historical report dataset |
| 21 `invalid_import_batch` | Foreign source path or unsettled processing state |
| 22 `guard_declaration_year` | Missing, foreign or unreportable company in a declaration |
| 23 `boundary_require_live_node` | Company or site missing from its declared parent |
| 24 `inventory_boundary_sites_frozen` | Missing company declaration or site outside its months |
| 25 `user_subsidiary_access_role_holder` | Masterkey or auditor holds a company grant, or a super admin lacks an organisation masterkey |

- The entire factor library, even a lone event or unsealed release, reviewed
  notices and retired invitations require separate comparisons. The ordinary
  loader will refuse differing history. Never load or reseal factors separately.
- Detect children of retired parents, locations under ineligible companies,
  activity against closed or non-reporting entities, outdated boundary
  membership and exclusions on reopened years. In the last case the exclusion
  also requires a closure created in the same transaction.
- The ALWAYS trigger `report_issuances_guard` restamps `issued_at` in
  origin mode. Its current INSERT path **does** return early in replica mode
  ([issuance migration](../../packages/db/prisma/migrations/20261201120000_phase3_issuance_final_ticks/migration.sql#L40)).
  The linked `report_datasets_guard` requires a frozen boundary and the
  ALWAYS trigger `inventory_boundaries_frozen` has no replica bypass.
  Refreezing restamps `frozen_at` and, for confirmed versions only, `decided_at`. It also copies
  `subsidiary_name` and `geography_code` from the current company and
  `location_name` and `geography_code` from the current location. Install
  frozen rows verbatim. Never insert unfrozen rows and freeze them again.
  Block the whole chain
  until a separately reviewed migration-level restore route is proven.
- A retained approve, self-approve, reject, decision transition, priced image
  or reprice must have a source organisation. The trigger permits a NULL
  organisation. Transfer also refuses this unscoped evidence. Never omit an
  audit row, manufacture a tenant, synthesize an entry-party selector or
  declare a fuel batch step to pass a guard.
- Resolve open invitation generations, including expired ones, and pending
  uploads and deletes by separately authorized lifecycle operations. Record
  audited dispositions where applicable. Do not purge queues to pass a gate.

### Restore decisions still required

Use the flag numbers above with the independent checks in
[relational admission](../scripts/production_relational.py). These are
options for separate owner review. One unresolved class stops the copy.

| Decision and flags | Current stop | Preservation option and required review |
| --- | --- | --- |
| D-01 · 1 | An empty migrated target lacks releases, factors, conversions, parameters and events. Any full-row multiset difference blocks admission. | Review atomic installation of original rows with data-factors and security, including versions, seals, actors, roles, order and times. Loading independently or resealing changes provenance. |
| D-01 · 3 | Retired invitations require their own matching baseline even when all library rows match. | Review original profile links, inviter, attempts, delivery errors and acceptance times with Auth and privacy reviewers. Never reissue. Matching both baselines clears only these comparisons. |
| D-02 · 7, 9, 10, 20, 22–24 | Frozen versions, datasets and issuances each block. Also check reportability, same-tenant parents for every declaration child, site membership and nested months. | Review the two migration options below. Preserve decisions, names, geography, policies, cells and sources through dataset content and fingerprint, issuance time, audit links and artifact identity, path, length and bytes. |
| D-03 · 4–6, 8 | Parent retirement, company eligibility, site closure and missing or reopened organisation closures can prevent insert. | Review parent-first and closure-before-exclusion order in one transaction with original final states. Require a separate contract if any effect changes. |
| D-03 · 15, 16, 18, 19 | Batch steps, recomputed entry party or reporting company, mixed typed slots and different parties in overlapping months block independently. | Compare creator and assigned or central grants, including historical nulls. Review a dedicated path preserving original periods, calculation snapshots and batch links without replay or repricing. |
| D-03 · 17, 25 | Check company eligibility and membership roles including the organisation masterkey prerequisite. | Security review must prove exact grant and restriction restoration without temporary access expansion. |
| D-03 · 13, 14 | Unvalidated keys or unscoped review evidence including priced JSON images block. | Require database review of validated FKs, origin triggers and RLS and independent comparison of all append-only audit owners, actors, times and associations. Never backfill audit. |
| Pending work · 11, 12, 21 | Independently classify invitation lifetimes, upload and cleanup intents, processing states and fixed import paths. | Obtain reviewed lifecycle dispositions described above and repeat admission. Verify linked bytes and documented removals as well as unreferenced objects. Unknown classes or effects stop review. |
| D-07 · 2 | A different notice baseline blocks even with all other flags clear. | Compare exact versions, both texts and publication times. Legal classification and owner disposition remain outstanding. |

For retired entities and associates, first evaluate dependency-ordered loading
followed by exact restoration of retirement, control and reopening fields.
Compare all effects inside one transaction. If triggers change any value,
stop. The alternative is a reviewed owner-only restore contract with explicit
constraint, FK, grant, event and audit verification. Both need a separate
design decision. No production replica switch exists.

For frozen boundaries, datasets and issuances, request architect, security-rls and data-factors review
of a separate migration. Prefer an owner-only, transaction-scoped restore
exception for original boundary rows and exact child declarations validated
against the sealed manifest. An alternative is a restricted staging procedure
that verifies the entire version and installs it atomically under a dedicated
restore role. Neither may depend on a caller-set flag alone, permit runtime
use, disable triggers, recompute snapshots or weaken normal immutability.
Prove rollback on any mismatch. No migration is authorized here.

Prefer holding the QA factor loader throughout both captures and include all
five library tables in the same repeatable-read snapshot. Alternatively bind
a single transaction to a proven write exclusion mechanism for its full
lifetime. A separate library export cannot establish a common cutoff.
For the privilege rehearsal prefer an isolated matching Supabase image with
the same extensions and non-superuser role. Check identity and parameter
privilege, test a transaction-local replica setting, roll back and prove
origin is restored. An alternative is separately approved provider-side
verification on an isolated provider test project. A vanilla superuser pass
cannot prove this permission. Do not grant privileges to force a pass.

### Mixed history on an empty destination

At #475 (`171ef0a8`), the release helper still stops capture, import,
resume, verification, opening and activation at R-30. The relational
projection covers 58 public tables and two Auth tables. The disposable
PostgreSQL 17 test [test_historical_refusal](../tests/test_production_relational_postgres.py)
applies the 113 baseline migrations and the owner history migration to both
databases. Only the source receives a
sent and accepted invitation before the identity migration retires the table.
The mixed snapshot raises flags 1–3, 5–10 and 20. Admission refuses all 14
affected classes before calling the writer.

Separate rollback-only INSERT probes with origin triggers active distinguish
the database restrictions from the admission checks.

- D-01. `factor_releases_before_insert` rejects original sealed or withdrawn
  releases (TA011). `factor_release_events_before_insert` rejects direct
  event insertion (TA010). `invitations_retired` rejects even a completed
  invitation (55000). Changing the insert order cannot resolve these refusals.
- D-02. `inventory_boundaries_frozen` rejects the frozen version (TA014).
  Without its parent, `report_datasets_guard` refuses the dataset (TA016)
  and `report_issuances_guard` refuses the issuance (TA017). With the dataset
  present on the source, the issuance guard replaces the supplied timestamp.
- D-03. Admission also names `locations_company_holds_records`,
  `activity_records_entity_open`, `inventory_boundary_subsidiaries_reportable`
  and `guard_year_exclusion_insert` for the retired company and site,
  associate and reopened year. The fixture does not prove a safe ordering.
- D-07. Admission requires an identical notice baseline. In isolation,
  `reviewed_notice_publication` accepts the effective disclosure followed by
  consent with exact row equality. This grants no publication approval.

The destination reconciles to its empty baseline after the probes.

### Owner history migration

The [history installer](../../packages/db/prisma/migrations/20261223010000_owner_history_install/migration.sql)
has no client or application grant. Its test calls it directly after loading
synthetic parent rows in the same transaction. The released writer still
refuses the mixed snapshot. Keep the copy blocked until the guarded writer
and independent readback have passed an isolated end-to-end rehearsal.

The installer covers 15 relations, including the five factor tables, retired
invitations, reviewed notices, versioned boundaries with their declarations,
datasets and issuances. It preserves an exact reference baseline and refuses
a partial library. It requires staging and a separate manifest from the same
authenticated source. For each row order the fields by column name, encode
non-null text as UTF-8 hex, encode NULL as a single hyphen and join with a
colon. Hash each result with SHA-256. Hash the concatenation of all sorted
lowercase hex digests, including duplicates, once per table. Keep the manifest
private. The test checks rollback on changed issuance time and inconsistent
factor event totals, then compares all 15 relations after commit.

Use a direct owner login with no role switch, READ COMMITTED, origin mode
and a top-level call in the locked transaction. Verify table ownership,
private schema and function definitions, privileges and the English PostgreSQL
call context on the matching isolated provider. A wrapper or different
diagnostic format can cause refusal. Do not expand privileges to force a pass.
The transaction must still reconcile every other table and check all keys.

Stop before writing on unsupported history, including a legacy release sealed
without a recorded seal event, a detached boundary declaration, or an old
final that fails the current issuance rule. Do not invent events, replace an
issuance, or discard these rows. The installer proof does not cover the
retired site, locked activity or reopened-year ordering in the full writer.

## Generated SQL boundary

`Database.execute` applies a denylist to internally generated SQL only. It
cannot validate arbitrary scripts. Never interpolate operator or tenant data
into non-COPY restore statements. Bind typed rows through escaped COPY payloads.
The complete fixed auxiliary-store and foreign-key checks contain dynamic
read-only queries. The guard rejects any other EXECUTE, including in a DO
block. It rejects trigger mode changes, session authorization changes and
RESET ALL. Preserve the origin checks before writes and before commit.

## INSERT trigger matrix

The migrated PostgreSQL rehearsal enumerates each non-internal INSERT trigger
in public and auth with origin or ALWAYS enablement. The synthetic Auth schema
has no such triggers. Hosted catalog differences still require separate review.
The matrix is keyed by relation and trigger. The rehearsal also checks that
each named test exists and rejects an extra ordinary BEFORE INSERT trigger.
All subsidiaries must be inserted in **one INSERT ... SELECT** in tree order.
The colour allocator must see the complete set of subsidiaries and the restored
palette together so that it reaches its fixed point without extra allocations
or audit events. Never split the statement into batches.

| Relation | Trigger | Class | Named refusal or proven safe in rehearsal | Test |
| --- | --- | --- | --- | --- |
| `public.activity_record_evidence` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.activity_record_evidence` | `guard_evidence_reporting_year` | Record, evidence, gas or staged row before year closure | Proven safe in rehearsal | `test_insert_trigger_matrix` |
| `public.activity_records` | `activity_records_entity_open` | Closed company or site | `activity_records_entity_open` | `test_historical_refusal` |
| `public.activity_records` | `activity_records_fuel_batch_step` | Packaged activity | `activity_records_fuel_batch_step` | `test_fuel_batch_refusal` |
| `public.activity_records` | `activity_records_lifecycle_writer` | Locked record under the table owner | Proven safe in rehearsal | `test_migrated_restore` |
| `public.activity_records` | `activity_records_reporting_entity` | Stored party or reporter would change | `activity_records_reporting_entity` | `test_entry_party_refusal` |
| `public.activity_records` | `activity_records_single_entry` | Conflicting parties in overlapping periods | `activity_records_single_entry` | `test_additional_insert_guards` |
| `public.activity_records` | `activity_records_slot_kind` | Mixed typed and untyped slot | `activity_records_slot_kind` | `test_additional_insert_guards` |
| `public.activity_records` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.activity_records` | `guard_record_reporting_year` | Record, evidence, gas or staged row before year closure | Proven safe in rehearsal | `test_insert_trigger_matrix` |
| `public.audit_log` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.audit_log` | `lock_review_audit_organisation` | Orphan review or priced evidence | `lock_review_audit_organisation` | `test_audit_restore_and_orphan_refusal` |
| `public.boundary_declaration_cells` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.boundary_declaration_cells` | `guard_declaration_year` | Ineligible or detached company in current declaration | `guard_declaration_year` | `test_additional_insert_guards` |
| `public.boundary_declaration_entities` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.boundary_declaration_entities` | `guard_declaration_year` | Ineligible or detached company in current declaration | `guard_declaration_year` | `test_additional_insert_guards` |
| `public.boundary_declaration_policies` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.boundary_declaration_policies` | `guard_declaration_year` | Ineligible or detached company in current declaration | `guard_declaration_year` | `test_additional_insert_guards` |
| `public.boundary_declaration_sources` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.boundary_declaration_sources` | `guard_declaration_year` | Ineligible or detached company in current declaration | `guard_declaration_year` | `test_additional_insert_guards` |
| `public.boundary_declarations` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.boundary_declarations` | `guard_declaration_year` | Ineligible or detached company in current declaration | `guard_declaration_year` | `test_additional_insert_guards` |
| `public.bulk_mappings` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.bulk_rows` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.bulk_rows` | `guard_packaged_row_reporting_year` | Record, evidence, gas or staged row before year closure | Proven safe in rehearsal | `test_insert_trigger_matrix` |
| `public.chart_sector_colours` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.emission_factors` | `emission_factors_before_insert` | Compare only, never insert | `public.emission_factors` | `test_named_history_refusals` |
| `public.emission_factors` | `emission_factors_record_insert` | Compare only, never insert | `public.emission_factors` | `test_named_history_refusals` |
| `public.evidence` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.evidence_readings` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.factor_parameters` | `factor_parameters_before_insert` | Compare only, never insert | `public.factor_parameters` | `test_named_history_refusals` |
| `public.factor_parameters` | `factor_parameters_record_insert` | Compare only, never insert | `public.factor_parameters` | `test_named_history_refusals` |
| `public.factor_release_events` | `factor_release_events_before_insert` | Compare only, never insert | `public.factor_release_events` | `test_named_history_refusals` |
| `public.factor_releases` | `factor_releases_before_insert` | Compare only, never insert | `public.factor_releases` | `test_named_history_refusals` |
| `public.factor_releases` | `factor_releases_record_event` | Compare only, never insert | `public.factor_releases` | `test_named_history_refusals` |
| `public.factor_releases` | `factor_releases_sealed_at_commit` | Compare only, never insert | `public.factor_releases` | `test_named_history_refusals` |
| `public.factor_releases` | `lock_factor_release_standing` | Compare only, never insert | `public.factor_releases` | `test_named_history_refusals` |
| `public.fuel_accounts` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.fuel_batches` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.fuel_dedupe_keys` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.fuel_rows` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.fuel_rows` | `guard_packaged_row_reporting_year` | Record, evidence, gas or staged row before year closure | Proven safe in rehearsal | `test_insert_trigger_matrix` |
| `public.import_batches` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.import_batches` | `import_batches_storage_path_fixed` | Foreign upload path | `import_batches_storage_path_fixed` | `test_additional_insert_guards` |
| `public.inventory_applicability_cells` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.inventory_applicability_cells` | `guard_legacy_boundary_writer` | Owner-only versioned boundary | Proven safe in rehearsal | `test_insert_trigger_matrix` |
| `public.inventory_applicability_cells` | `inventory_applicability_cells_frozen` | Frozen version or child | `inventory_boundaries_frozen` | `test_baseline_and_catalog_drift` |
| `public.inventory_attribution_policies` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.inventory_attribution_policies` | `guard_legacy_boundary_writer` | Owner-only versioned boundary | Proven safe in rehearsal | `test_insert_trigger_matrix` |
| `public.inventory_attribution_policies` | `inventory_attribution_policies_frozen` | Frozen version or child | `inventory_boundaries_frozen` | `test_baseline_and_catalog_drift` |
| `public.inventory_boundaries` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.inventory_boundaries` | `guard_legacy_boundary_writer` | Owner-only versioned boundary | Proven safe in rehearsal | `test_insert_trigger_matrix` |
| `public.inventory_boundaries` | `inventory_boundaries_frozen` | Frozen version or child | `inventory_boundaries_frozen` | `test_baseline_and_catalog_drift` |
| `public.inventory_boundary_sites` | `boundary_require_live_node` | Detached site or company | `boundary_require_live_node` | `test_additional_insert_guards` |
| `public.inventory_boundary_sites` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.inventory_boundary_sites` | `guard_legacy_boundary_writer` | Owner-only versioned boundary | Proven safe in rehearsal | `test_insert_trigger_matrix` |
| `public.inventory_boundary_sites` | `inventory_boundary_sites_frozen` | Detached site or months outside declaration | `inventory_boundary_sites_frozen` | `test_additional_insert_guards` |
| `public.inventory_boundary_subsidiaries` | `boundary_require_live_node` | Detached site or company | `boundary_require_live_node` | `test_additional_insert_guards` |
| `public.inventory_boundary_subsidiaries` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.inventory_boundary_subsidiaries` | `guard_legacy_boundary_writer` | Owner-only versioned boundary | Proven safe in rehearsal | `test_insert_trigger_matrix` |
| `public.inventory_boundary_subsidiaries` | `inventory_boundary_subsidiaries_frozen` | Frozen version or child | `inventory_boundaries_frozen` | `test_baseline_and_catalog_drift` |
| `public.inventory_boundary_subsidiaries` | `inventory_boundary_subsidiaries_reportable` | Ineligible boundary company | `inventory_boundary_subsidiaries_reportable` | `test_historical_refusal` |
| `public.inventory_sources` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.inventory_sources` | `guard_legacy_boundary_writer` | Owner-only versioned boundary | Proven safe in rehearsal | `test_insert_trigger_matrix` |
| `public.inventory_sources` | `inventory_sources_frozen` | Frozen version or child | `inventory_boundaries_frozen` | `test_baseline_and_catalog_drift` |
| `public.invitation_issuances` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.invitations` | `invitations_retired` | Compare only, never insert | `public.invitations` | `test_named_history_refusals` |
| `public.locations` | `boundary_preserve_node_identity` | Companies and sites before boundary rows | Proven safe in rehearsal | `test_insert_trigger_matrix` |
| `public.locations` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.locations` | `locations_company_holds_records` | Closed company or site | `locations_company_holds_records` | `test_historical_refusal` |
| `public.membership_access_removals` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.membership_notices` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.network_gas_compositions` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.network_gas_compositions` | `guard_gas_reporting_year` | Record, evidence, gas or staged row before year closure | Proven safe in rehearsal | `test_insert_trigger_matrix` |
| `public.organisation_memberships` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.organisation_memberships` | `organisation_memberships_role_holder` | Home membership before grants | Proven safe in rehearsal | `test_migrated_restore` |
| `public.organisations` | `claim_organisation_identity` | Organisation before permanent ID reconciliation | Proven safe in rehearsal | `test_migrated_restore` |
| `public.organisations` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.organisations` | `guard_organisation_archive_state` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.period_locks` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.profiles` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.profiles` | `profiles_home_membership` | Home membership before grants | Proven safe in rehearsal | `test_migrated_restore` |
| `public.profiles` | `profiles_org_role_holds_no_company` | Home membership before grants | Proven safe in rehearsal | `test_migrated_restore` |
| `public.report_datasets` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.report_datasets` | `report_datasets_guard` | Dataset requires frozen version | `report_datasets_guard` | `test_additional_insert_guards` |
| `public.report_issuances` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.report_issuances` | `report_issuances_guard` | Issuance timestamp | `report_issuances_guard` | `test_baseline_and_catalog_drift` |
| `public.reporting_year_closure_exclusions` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.reporting_year_closure_exclusions` | `guard_year_exclusion_insert` | Exclusion outside an organisation closure | `guard_year_exclusion_insert` | `test_trigger_specific_refusals` |
| `public.reporting_year_closure_exclusions` | `reporting_year_closure_exclusions_in_scope` | Exclusion outside an organisation closure | `guard_year_exclusion_insert` | `test_trigger_specific_refusals` |
| `public.reporting_year_closures` | `advance_reporting_year_revision` | Closure before exact revision restoration | Proven safe in rehearsal | `test_insert_trigger_matrix` |
| `public.reporting_year_closures` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.reporting_year_revisions` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.review_assignments` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.reviewed_notices` | `reviewed_notice_publication` | Compare only, never insert | `public.reviewed_notices` | `test_named_history_refusals` |
| `public.storage_intents` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.subsidiaries` | `boundary_preserve_node_identity` | Companies and sites before boundary rows | Proven safe in rehearsal | `test_insert_trigger_matrix` |
| `public.subsidiaries` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.subsidiaries` | `subsidiaries_chart_sectors` | Palette before company tree | Proven safe in rehearsal | `test_migrated_restore` |
| `public.subsidiaries` | `subsidiaries_parent_active` | Retired parent | `subsidiaries_parent_active` | `test_closed_entities` |
| `public.subsidiaries` | `subsidiaries_tree_shape` | Holding before child | Proven safe in rehearsal | `test_migrated_restore` |
| `public.subsidiary_denominators` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.subsidiary_logos` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.targets` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.unit_conversions` | `unit_conversions_before_insert` | Compare only, never insert | `public.unit_conversions` | `test_named_history_refusals` |
| `public.unit_conversions` | `unit_conversions_record_insert` | Compare only, never insert | `public.unit_conversions` | `test_named_history_refusals` |
| `public.user_subsidiary_access` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.user_subsidiary_access` | `user_subsidiary_access_assignable` | Ineligible company grant | `user_subsidiary_access_assignable` | `test_unassignable_grant_refusal` |
| `public.user_subsidiary_access` | `user_subsidiary_access_role_holder` | Role conflict or missing masterkey | `user_subsidiary_access_role_holder` | `test_additional_insert_guards` |


## Local rehearsal

Run the offline unit tests and the optional cached-image integration checks
from the repository root.

```bash
python3 -B -m unittest discover -s infra/tests -p 'test_production_relational.py' -v
TONYAI_LOCAL_PG_REHEARSAL=1 python3 -B -m unittest discover -s infra/tests -p 'test_production_relational_postgres.py' -v
```

The Docker harness accepts no database URL, publishes no ports, disables
networking and image pulls, and uses disposable PostgreSQL 17 storage. It
runs the application migrations and a small synthetic Auth schema. It checks
an archived company tree, historical palette audit, disabled user, linked
identity, access grant, protected key, period lock and locked calculation.

The privileged factor restore in [runbook 04](04-verify.md) is exercised
only on an isolated test instance, never against production without a separate owner decision.
The fixture includes all checked-in TR packages, withdrawals and a priced record.
It restores seals and events
together, scans all public and Auth FKs before commit, injects a wrong release
ID and proves rollback. The destination must also pass the owner role and factor library reconciliation. Production exposes no switch for that procedure.
The synthetic Auth schema cannot prove hosted GoTrue behavior, TLS, delivery,
credential rejection or the contents of QA. Require independent evidence for
these before opening.

## Local Auth proof

The separate GoTrue rehearsal uses cached images only and creates a fresh,
disconnected network namespace on PostgreSQL 17. Two GoTrue v2.197.0 services
and a Node 22.23.3 client share its loopback interface. The databases have the
application migrations and GoTrue's own Auth schema. Credentials, users and
signing keys are generated for that test. No project URL or live token is
accepted. Run from the repository root.

```bash
TONYAI_LOCAL_GOTRUE_REHEARSAL=1 python3 -B -m unittest discover -s infra/tests -p 'test_production_gotrue.py' -v
```

Verify the temporary hold, disabled profile and rejected recovery, old password,
source bearer and refresh tokens, and old recovery link. After releasing the
eligible user's hold, require a fresh recovery session for the same UUID.
The unprotected test is a positive SMTP control. Its success reproduces
unwanted delivery. The protected case uses a denial hook solely in the
disposable target. See [runbook 16](16-production-qualification.md) for
the unresolved hosted protection requirement.

GoTrue expects several unset string fields to contain empty strings. The
destination insert supplies empty constants for those fields, without reading
source passwords or token values. Rehearse again on the actual provider version
before live use. This local proof does not exercise hosted mail, DNS or TLS.

## D-05 synthetic inventory

Use the exact seven GoTrue cases pinned by `production_rehearsal.SUITES`.
The configuration case uses fresh held accounts against one disposable
database. Require C and M on both disabled-hook controls and no SMTP
activity on the intervening fault requests. See runbook 16 for the
provider state changes and the limits of the local experiment.
The four unprotected public requests must each produce C (connection) and
M (completed message). Compare rejection against unknown accounts and
compare success with discard against recovery issuance. Use separate
sacrificial verification identities. The short local sink wait has no
bearing on provider queues. Never submit these transcripts as hosted proof.

For independent review, freeze the full `production_suppression.matrix()`
and the inventory of effective routes, aliases, credential versions and
transports before observation. Version 1 covers these batches.

| Dimension | Required observations |
| --- | --- |
| Public | Direct provider, alias and mediated paths. No key, browser, previous, legacy and JWT. OTP default and without creation, magic link, recovery, signup and email-change resends, signup, invite, reauthentication, email change, security notification, public attempt at admin link creation, PKCE, redirects and alternate methods. |
| Failure | Normal, denial, lost permission, timeout, malformed response, disabled or misdirected hook, drift, retries, unknown action and provider failure. No fallback. |
| Identity | Unknown, HOLD, disabled, ordinary ban, pending sync, identity mismatch and eligible. Match confirmation state and prerequisites. |
| Challenge | Separate valid verification, expired link, password, refresh and old QA credential controls. No customer or real QA material. A deliberately expired link cannot prove denial of a valid challenge. |
| Application | Reset, invitation, handoff, resend, onboarding, registration, staff, notice, retry, disable, enable, sync retry and dispatch race. Include invalid membership, wrong tenant, stale generation, failed lookup, work queued before release and uncertain dispatch. Check notices even when eligible and compare equivalent inviters in two organisations. |

A matrix slot describes one variant. Refuse qualification if any enabled
origin, key, method, grant, body, notification or provider store is missing
or cannot be distinguished by the schema. Extend the reviewed inventory
and schema first. Require independent evidence of pre-lookup enforcement
and actual denial at the provider even when the mediated path is closed.

Use fresh random synthetic addresses and UUIDs for every case, control,
repeat and matched pair. Bind each to one unique random 256-bit tag in the
private observer ledger. Never derive tags from people or credentials.
Avoid previous minting and cooldowns. Use one identity across steps only
inside its own lifecycle. Prove health before and after each batch on the
same route and transport in an isolated equivalent. Correlate connection,
DATA, receipt, hook events and provider egress with independent observers.
A working application sender cannot establish provider health.

Pre-register randomized order, matched quotas and network conditions,
microsecond resolution and the observation plan. Version 1 requires 32
fresh independent pairs per case. Record signed elapsed differences, with
the 10th and 23rd sorted values strictly inside ±1 ms (a nonparametric
median interval). This is a screening bound. Reject noisy, biased or
underpowered measurements even within it. Inspect tails independently.
Require identical response bytes, error code and message, length, headers,
cookies, redirects, retry and quota behavior after removing only reviewed
identity-independent noise. Require a generic 202 for application reset
and fixed 403 denial on the protected test interface elsewhere.

Compare complete canonical records privately before, immediately after and
after the longest measured provider, queue and retry window. Observe
continuously for transient issuance and deliveries. Count changed rows in
each interval for users, identities, one-time tokens, flow state, Auth audit,
sessions, refresh tokens, MFA, other provider stores, cooldowns, invitations,
attempts, notices, queues and application audit. Separate authorized lifecycle
writes. Reject missing visibility, concurrent noise, silent throttling,
broken controls and incomplete cleanup. Preserve immutable audit and the
empty destination. Never run a fixture on the target without a separately
reviewed non-contaminating procedure. An isolated equivalent alone cannot
establish target safety.
