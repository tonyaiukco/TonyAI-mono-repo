# Production relational transfer

**Completed.** The one copy of QA's data into production is done and accepted; QA is never copied
again. This stays as the contract of that transfer and the reference for the owner history
migration, whose tests read it. **The hold is still on.** `infra/config/production-settings.json` has `"storage_cleanup_hold": true`. The
eleven due deletions below are still waiting for the owner:
[runbook 17](17-production-deploy.md#the-storage-cleanup-hold).

## First-copy exceptions

The [approved first copy](14-production-release.md#first-copy-of-the-accepted-qa-release)
uses the exact 115-migration ledger. Compare all catalog fields. The only
permitted version difference is PostgreSQL 17.11 on QA and 17.12 on production.
Both auxiliary Storage lifecycle tables must be empty. Keep the eight
profile-only masterkey memberships as recorded, without creating logins.
All existing Auth identities and password verifiers must still match.
The waived demo check records a null result. The first copy preserves
activities belonging to matching sent bulk uploads through the owner
installer and retains eligible schema-2 finals issued before 9 November
2026 UTC. No activity is recreated through an application batch step and
no report is reissued.

Preserve delivered application invitations as issued, including open ones.
Keep each verifier digest and expiry unchanged. No email or new invitation
is issued. An existing application code may work independently in both
environments until expiry. Preserve legacy history without transferring
provider links or session material. Keep the eleven due, unclaimed
deletion records and all eleven files under a production cleanup hold,
including after opening. This also queues new production deletions until
the owner separately releases the hold. Stop for a missing or linked file, a lease,
an upload or a changed queue. Never clear a queue to make the copy pass.

## General admission rules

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
| `auth.users` | [AUTH and OMIT](../scripts/production_relational.py) list copied and excluded fields. Keep IDs, email, confirmation, invitation and sign-in history, timestamps, restricted email-only metadata and role. Exclude all Auth delivery timestamps ending in `_sent_at`. Keep the original per-user `banned_until` values in the encrypted snapshot and owner-only production control storage after archive disposal. Keep every original restriction including expired bans. Copy only an existing supported bcrypt verifier in `encrypted_password` byte for byte. Preserve NULL or empty text exactly. Reject legacy transfer holds. |
| `auth.identities` | Keep email identity and provider IDs, UUID links, verified metadata and timestamps. The provider generates its email field. Require a single matching email identity per user. |
| Other Auth relations | Exclude `auth.audit_log_entries`, provider infrastructure, sessions, plaintext passwords, tokens, MFA, challenges, OAuth, logs and flow state. Refuse unsupported identity classes and active MFA. Any new provider relation requires classification. |
| Storage | The transfer uses the four private bucket inventories and verifies bytes independently. The database projection alone cannot recreate a file. Reject outstanding intents, in-progress imports and broken references. Fuel formats that never retained a source and a discarded bulk upload with an audited removal have no source to recover. Keep unreferenced objects. |
| Factor history and retired invitations | No fresh migration creates these rows. Never run the production factor loader before this copy. Independent IDs, timestamps and sealed events would be irreconcilable and could require rebuilding a fresh project. Preserve all originals. |
| Reviewed notices | Install disclosure before consent on an empty target or match every existing row. Require owner review of the publication scope. |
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
   writers are paused. Any drift requires a new approved cutoff.
2. Hold the exclusive production receipt lock. Confirm the same approved
   project, journal, schema, access boundaries and target baseline. Refuse
   any unclassified data, open issuance, unsupported provider, pending Auth
   synchronization or migration drift. Session and link credentials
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
   encrypted source through first verification and recovery preparation.
   Use the owner-approved disposal operation by the retention deadline.
   Verify deletion of all authenticated frames and dispose of the key and
   any authorized temporary copies. Keep only private completion evidence.

The `tonyai-account-transfer-v2` format binds capture and receipt to the
project pair, accepted SHA, migration list, candidate and UTC cutoff.
The authenticated manifest also binds the complete catalog and row inventory.
Reject prior formats. Never output a verifier or its individual digest.
Use encrypted frames, private stdin and in-memory comparisons. Stop before
capture if statement or error logging could reveal COPY input. Keep the
organisation deduplication key separate from Auth credentials. Inspect
session, refresh, one-time and flow stores independently on the destination.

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

The flags identify classes for review. A positive flag needs the corresponding
admission and readback proof. Never independently load or reseal the library.

- A retained approve, self-approve, reject, decision transition, priced image
  or reprice must have a source organisation. The trigger permits a NULL
  organisation. Transfer also refuses this unscoped evidence. Never omit an
  audit row, manufacture a tenant, synthesize an entry-party selector or
  declare a fuel batch step to pass a guard.
- Resolve open invitation generations, including expired ones, and pending
  uploads and deletes by separately authorized lifecycle operations. Record
  audited dispositions where applicable. Do not purge queues to pass a gate.

### Supported ordering and hard stops

- D-01 and D-07. Install the full original sealed library with its events,
  retired invitations with terminal outcomes and reviewed notice texts through
  the owner installer. An existing library must match as a whole. Independently
  compare any existing invitation or notice baseline with full multiplicity.
- D-02. Install frozen versions and children verbatim, including a historical
  associate superseded in the same tenant and year. Preserve dataset content,
  fingerprints, issuance times and referenced artifacts. Current declarations
  require valid parents and current reportability. No refreeze or reissue.
- D-03. In one transaction restore palette, tree and sites before dependants.
  Keep retired companies inactive until restoring exact retirement fields.
  Insert each closure with its exclusions before restoring any reopening,
  then reconcile revisions. Preserve assigned grants, removals, disabled
  profiles, locked records and audit associations. Reject a grant the current
  role cannot hold, a batch outside the first-copy exception, a change of reporting entity or party,
  or slot and period conflicts. Abort on any extra audit or other side effect.

### Mixed history on an empty destination

The relational projection covers 58 public tables and two Auth tables. The disposable
PostgreSQL 17 test [test_historical_refusal](../tests/test_production_relational_postgres.py)
applies the 113 baseline migrations and both owner history migrations to both
databases. Only the source receives a
sent invitation before retirement and a terminal acceptance on its linked issuance afterwards.
The mixed snapshot raises flags 1–3, 5–10 and 20. The old admission refused 14 classes. The guarded
writer now installs this fixture with exact independent readback.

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
- D-03. The original admission named `locations_company_holds_records`,
  `activity_records_entity_open`, `inventory_boundary_subsidiaries_reportable`
  and `guard_year_exclusion_insert` for the retired company and site,
  associate and reopened year. The ordered transaction now preserves both rounds of exclusions.
- D-07. An existing notice baseline must match. In isolation,
  `reviewed_notice_publication` accepts the effective disclosure followed by
  consent with exact row equality. This grants no publication approval.

The destination reconciles to its empty baseline after the probes.

### Owner history migration

The [history installer](../../packages/db/prisma/migrations/20261223010000_owner_history_install/migration.sql)
and its [bulk and legacy final extension](../../packages/db/prisma/migrations/20261224010000_owner_bulk_and_legacy_finals/migration.sql)
have no client or application grant. The installer now requires all 16 staged
relations including activity records. Load company grants, uploads and batches
before invoking it. Retain a bulk record only for a matching sent upload,
company, location, reporting company and category. Only the installer may
retain a confirmed, gap-free schema-2 final with empty obligations issued
before 9 November 2026 UTC. Normal writes still require a batch step and
current final eligibility. The database migration alone does not authorize
a transfer. Verify the accepted QA build and matching ledger separately.

Catalog admission checks both function
bodies, ownership, invoker mode, search path and private grants before transfer.
Keep the live copy blocked until isolated rehearsal and separate approval.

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
issuance, or discard these rows.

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
| `public.emission_factors` | `emission_factors_before_insert` | Owner installer or exact baseline | `public.emission_factors` | `test_named_history_refusals` |
| `public.emission_factors` | `emission_factors_record_insert` | Owner installer or exact baseline | `public.emission_factors` | `test_named_history_refusals` |
| `public.evidence` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.evidence_readings` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.factor_parameters` | `factor_parameters_before_insert` | Owner installer or exact baseline | `public.factor_parameters` | `test_named_history_refusals` |
| `public.factor_parameters` | `factor_parameters_record_insert` | Owner installer or exact baseline | `public.factor_parameters` | `test_named_history_refusals` |
| `public.factor_release_events` | `factor_release_events_before_insert` | Owner installer or exact baseline | `public.factor_release_events` | `test_named_history_refusals` |
| `public.factor_releases` | `factor_releases_before_insert` | Owner installer or exact baseline | `public.factor_releases` | `test_named_history_refusals` |
| `public.factor_releases` | `factor_releases_record_event` | Owner installer or exact baseline | `public.factor_releases` | `test_named_history_refusals` |
| `public.factor_releases` | `factor_releases_sealed_at_commit` | Owner installer or exact baseline | `public.factor_releases` | `test_named_history_refusals` |
| `public.factor_releases` | `lock_factor_release_standing` | Owner installer or exact baseline | `public.factor_releases` | `test_named_history_refusals` |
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
| `public.invitations` | `invitations_retired` | Owner installer or exact baseline | `public.invitations` | `test_named_history_refusals` |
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
| `public.reviewed_notices` | `reviewed_notice_publication` | Owner installer or exact baseline | `public.reviewed_notices` | `test_named_history_refusals` |
| `public.storage_intents` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.subsidiaries` | `boundary_preserve_node_identity` | Companies and sites before boundary rows | Proven safe in rehearsal | `test_insert_trigger_matrix` |
| `public.subsidiaries` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.subsidiaries` | `subsidiaries_chart_sectors` | Palette before company tree | Proven safe in rehearsal | `test_migrated_restore` |
| `public.subsidiaries` | `subsidiaries_parent_active` | Retired parent | `subsidiaries_parent_active` | `test_closed_entities` |
| `public.subsidiaries` | `subsidiaries_tree_shape` | Holding before child | Proven safe in rehearsal | `test_migrated_restore` |
| `public.subsidiary_denominators` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.subsidiary_logos` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.targets` | `guard_archived_tenant_write` | Archived tenant with deferred timestamp | Proven safe in rehearsal | `test_migrated_restore` |
| `public.unit_conversions` | `unit_conversions_before_insert` | Owner installer or exact baseline | `public.unit_conversions` | `test_named_history_refusals` |
| `public.unit_conversions` | `unit_conversions_record_insert` | Owner installer or exact baseline | `public.unit_conversions` | `test_named_history_refusals` |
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

The isolated factor restore uses the same guarded origin transaction.
The fixture includes all checked-in TR packages, withdrawals and a priced record.
It restores seals and events
together, scans all public and Auth FKs before commit, rejects a wrong release ID and proves rollback on altered history. The destination must also pass the owner role and factor library reconciliation. Production exposes no switch for that procedure.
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

Test direct denial while closed. After opening check the original password,
UUID, scoped access, disabled profile and rejection of QA tokens and links.
Verify independent password changes and a fresh recovery at the local sink.

GoTrue expects several unset string fields to contain empty strings. The
destination insert supplies empty constants for those fields, without reading
source token values. Rehearse again on the actual provider version
before live use. This local proof does not exercise hosted mail, DNS or TLS.

## Integrated synthetic results

The disposable PostgreSQL rehearsal used the guarded writer and an encrypted
archive with an in-memory receipt and object transport. The mixed fixture
covered all 60 projected relations, the four private bucket inventories,
one linked report artifact and four unreferenced objects. A lost SQL commit
reply resumed against the same receipt with a single destination write.
The independent comparison accepted the exact bytes and rejected a changed
object of the same length and count. No source rows or files changed.
The separate GoTrue fixture exercised the same resume path and a working
mail sink. Hosted versions, storage service behavior, owner privileges,
real account classification, delivery, containment and recovery still need
separately authorized live evidence.
