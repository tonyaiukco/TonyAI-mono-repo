# Manual production release

**Completed.** This is how production's first release and the one copy of QA's data were made; the
owner accepted the result ([D-20261225-03](../../docs/decisions/log/2026-12.md#d-20261225-03)).
**Do not run it against today's production:** releases and settings go through
[runbook 17](17-production-deploy.md), and QA is never copied again. It stays for building a new
production environment from nothing and for reading the receipts. The one-off recoveries of the
first attempts, and the terminal promotion path that runbook 17 replaced
([D-20261225-04](../../docs/decisions/log/2026-12.md#d-20261225-04)), are in git:
`git show 4224974f:infra/runbooks/14-production-release.md`.

## First copy of the accepted QA release

For [D-20261223-02](../../docs/decisions/log/2026-12.md#d-20261223-02)
follow this sequence. It supersedes the general stage order and evidence
lists below only for the first copy of the reviewed history extension. Accept the exact
green main merge of `d1795c36` into `48463c64` after QA serves both images.
The helper checks both parents and the complete reviewed tree. Work in a fresh clean
helper checkout with the existing private production backend, project
journal and target policy. Preserve the earlier checkout and all receipts.
Use a private owner terminal and the [operator commands](#operator-command-and-receipts).

1. Pin the [QA acceptance](#accepted-source), helper and project in the
   private release review. Set `first_copy` to `D-20261223-02`. Confirm the
   waiver at the prompt. Keep the signed-in owner, environment, exact secret
   versions and private `release-control` container checks described below.
   `access_closed` records the restricted starting state of this transfer.
   Retain that original value for receipt recovery and archive disposal.
   Do not create proof of waived access reviews, legal checks, rehearsals,
   restore drills, synthetic probes, no-demo checks or monitoring.
2. Read both restricted apps. Save the observed `source_sha` (full
   `55059c18` revision), common `release_id`, `supabase_project_ref`,
   `api_digest` and `web_digest` as `restricted-baseline.json`. Pin its
   `restricted_baseline_sha256` and the actual `restricted_ips` in the
   review. Use canonical digests throughout. Run `seal`, `build-api`,
   `build-web` and `bind-images`. Keep email login disabled throughout.
   Pin the fresh candidate. Do not reuse earlier receipts, images or the
   old `control_seal_helper_sha` override.
3. Verify both TLS bindings, then follow the [Auth transition](16-production-qualification.md#live-reads-and-owner-evidence)
   with `approved_operation=restrict-auth`. Pin `restricted_origins_sha256`
   from the closed `restricted-origins.json`. Keep email login off until
   opening. Run the database connectivity `probe`, then `migrate` with
   `approved_operation=migrate` and the accepted `migration_approved_sha`.
   Only the empty, idle target with the exact first 114 migrations, existing
   owner installer and no
   initialization receipt qualifies. Check the single applied migration and
   all 115 checksums. Run `owner-check` and `runtime-check`. No reset or seed.
4. With `approved_operation=tls`, use the bound DNS readback as
   `dns-tls.json` and pin it and `smtp.json`. Use the same restricted /32
   addresses in order (operator then any additional addresses in
   `monitor_cidrs`). Plan and apply `--stage tls` with a fresh suffix and
   cleanup held. Pin `tls_inputs_sha256` to `inputs-tls.json`. This rebind
   updates the apps in place. The real TLS receipt replaces earlier stage
   receipts. Set `previous_stage_verified` only after checking the live
   baseline for TLS and the new restricted pair for opening.
5. Check [pending work](15-production-relational.md#first-copy-exceptions)
   before pausing QA. Follow [the cutoff](#one-approved-cutoff) from step 2.
   Include `first_copy` in the transfer binding. Existing delivered application
   invitations remain unchanged. No invitation is needed to sign in with
   an existing password. Use one capture and import,
   then `verify-copy`. Keep the original manifest, receipt and reconciliation.
   Never reinitialize the project. Resume QA after a stable sealed capture.
6. Pin `qualification.json` with just `target` (the QA and production
   projects, source SHA, manifest, both image digests, default domain,
   signing key ID and verification ID), bound `dns`, closed `origins` and
   `mail`. Set `approved_operation=open` and `opening_reviewed` only with
   owner approval. Clear `monitor_cidrs` for this stage. Use the same TLS
   inputs with only a new revision suffix. Keep `storage_cleanup_hold=true`.
   Drain production before each opening plan and apply. Each verifies the
   complete copy again before allowing public access. Follow [opening](#opening)
   for a lost PATCH reply. Preserve both final records and the remote receipt.

Merges continue to deploy eligible releases to QA only. Never copy QA again.

## General release procedure

Runbooks 12 and 13 must have passed. Never use the QA workflows, QA credentials
or a QA rollback to release production. Keep both QA workflows enabled. Use a
private owner terminal, a clean checkout of the reviewed helper and a second
clean checkout at the accepted source. Start with umask 077. Keep all input,
evidence and output files outside Git in the private production directory
`.infra-local/production`. Do not record passwords, keys, connection strings,
customer rows or raw provider responses in evidence.

Keep production closed until every live prerequisite is verified. A rehearsal
or merge grants no access. For the first copy pin the reviewed candidate,
production project and exact `approved_operation` in the private review for
each of `restrict-auth`, `capture`, `import`, `resume`, `resume-storage`, `complete-copy`, `verify-copy` and `open`.
Use the [restricted Auth procedure](16-production-qualification.md#live-reads-and-owner-evidence)
before exposing any real identity to the target. Never issue a legacy activation.
The owner requires all QA accounts with their existing passwords and all
`platform_staff` rows to transfer unchanged.

## Owner and scope

1. Obtain separate approval for **each** read, write, retry and cost. Stop on
   any mismatch or unknown result. A review record is not approval. The
   interactive helper displays the operation and a challenge derived from
   its scope. Enter it only after the owner approves that exact operation.
   Never pipe answers or run in CI. After a lost response, do not repeat
   the operation except for the [record-only opening rerun](#opening) in
   step 5. Each Auth readback retry asks again for the browser key and
   approvals.
2. Verify the independent production policy, backend, completed Supabase
   journal and live owner as in runbooks 12 and 13. Keep QA identities,
   automation, landing and all their transitive memberships out of both
   resource groups and inherited access. Check group membership separately
   before each stage. Never copy unreviewed provider data into an allowlist.
3. Prepare private `release-review.json`. Use `production_authority.digest`
   on the parsed independent policy and backend for `policy_sha256` and
   `backend_sha256`. Set `project_ref`, `versions` and `default_domain` from
   the verified provider readbacks. Record the denied principal and group
   IDs as `excluded_principals`. Under `assignments`, set `resource_group`
   and `backend_resource_group` to separately reviewed, complete ARM assignment
   lists normalized with `production_authority.role_inventory`. Include
   inherited and child scopes. Reject unknown users, group grants or role
   definitions, deployers and secret access beyond the approved stage.
   Set `effective_access_reviewed` true only after comparison. After each
   applied stage, review the exact authorized RBAC delta before updating it.
   No approval covers another operation or customer access.

## Restricted release review

Each row is a check to make for the release at hand; none carries over from an
earlier one. Before **every** row, the owner must separately approve each observation,
plan, apply and retry. An independent reviewer checks the preceding applied
stage, candidate and input digests, fresh revision suffix where applicable,
closed access and the following evidence. Stop on any missing approval,
unknown result or drift and re-establish the affected bindings before continuing.

| Step | Required input | Independent observation and stop condition |
| --- | --- | --- |
| Access | Production owner, backend, project, journal and pinned Key Vault versions | Repeat the effective-access review above including inherited, group, elevated and alternate paths. Exclude QA principals. Resolve legacy signing-key trust separately. Version metadata cannot establish contents. No secret reads or rotations in this review. |
| Source | Written owner acceptance after successful main CI run and attempt | Both ready QA revisions must still serve 100% each. Match SHA, source manifest, lockfile, ordered migrations and reviewed helper tree. Rebind after any change. |
| Images and database | Promoted QA API digest and same-source web rebuild for production API and project | Reject QA assets or credentials in web. Require initial empty-target proof before migration, exact migrated baseline, owner and runtime privilege checks. No seed or separate library load. |
| runtime | Verified migration evidence and production-only secret versions | Verify runtime identity and grants against the approved plan. Stop on excess access or version drift. |
| restricted | Runtime readback and pinned pair | Confirm both revisions, operator-only ingress and blocked public access. |
| mail | Restricted pair and independent European ACS setup | Check [sender isolation](16-production-qualification.md#sender-and-availability), domain and separate credentials. Configuration proves neither delivery nor suppression. |
| bind | Mail stage and [ownership evidence](16-production-qualification.md#dns-managed-certificates-and-origins) | Verify app.tonyai.io and api.tonyai.io CNAME and asuid, preserve QA and mail DNS. Require both bindings Disabled after apply. |
| certificates | Disabled bindings and verified SMTP evidence | Check both managed certificates and authoritative validation TXT. On drift repeat every authority check in runbook 16. |
| tls | Issued certificates and pinned SMTP version | Verify both SNI bindings, chains, production CORS, issuer and redirects, disabled signup and continued restriction. |
| monitored | Bound hosts and restricted monitoring inputs | Require [independent observations](16-production-qualification.md#live-reads-and-owner-evidence) of health, readiness, operator login and alert receipt. Stop before opening or public availability. |

Preserve evidence on failure. There is no image rollback helper.
Use a forward fix or [console containment](16-production-qualification.md#recovery-opening-and-rollback)
by restricting ingress and turning off email login. Never reinitialise
production or replay QA.

## Accepted source

Record written QA acceptance in private `acceptance.json`. A redacted example follows.
Replace each placeholder with observed evidence. Use the exact CI run update time,
even if different from the owner's acceptance time.

```json
{
  "source_sha": "<40 hex>",
  "source_manifest_sha256": "<digest of source_manifest(source, source_sha)>",
  "accepted_by": "<owner object id>",
  "accepted_at": "<UTC timestamp>",
  "qa_project_ref": "<QA ref>",
  "ci": {"id": 123, "attempt": 1, "completed": "<UTC timestamp>"},
  "apps": {
    "api": {"revision": "tonyaiqt-staging-api--ci1", "traffic": 100, "digest": "sha256:<hex>"},
    "web": {"revision": "tonyaiqt-staging-web--ci1", "traffic": 100, "digest": "sha256:<hex>"}
  }
}
```

Pin its canonical digest as `acceptance_sha256` in the review, the independent
reviewed helper commit as `helper_sha` and `tonyaiacr.azurecr.io` as `qa_registry`.
Verify the registry resource `tonyaiacr` in `tonyai-qatmp-apps` under the
reviewed QA subscription. Both serving images and the API import source
must use this registry. Stop on drift and review any registry change separately.
The source manifest covers the lockfile, Prisma schema, CA, migration lock and
each SQL file in order. Obtain separate approval for the CI run and each QA
revision read. If QA moves before the snapshot, obtain fresh acceptance. Do
not pause automated deployment or silently substitute a different revision.

## Plan approval and certificate drift

For the initial [production foundation](12-production-foundation.md), inspect
the saved plan and confirm interactively with `yes`. The helper checks the
saved bytes against their pre-inspection SHA-256 before applying that file.
A pipe, decline or changed plan stops bootstrap. Later release stages use
their own saved plan and approval. Keep ingress restricted.

Follow [certificate qualification](16-production-qualification.md). Keep
the CNAME and `asuid.<host>` ownership TXT intact. A changed certificate
validation token requires fresh `_dnsauth.app.tonyai.io.` or
`_dnsauth.api.tonyai.io.` TXT evidence. Review every server in the independent
`dns_authorities` list and approve each affected host and server read separately.
The helper runs `dig @SERVER HOST. TXT +norecurse +noall +comments +answer +tries=1 +time=5`
with a fresh empty HOME, system default PATH and LC_ALL=C only. Each process
has ten seconds. Require one successful, authoritative, untruncated response
with one question and one IN TXT answer for that host and exact token.
Timeout, conflicting evidence or any mismatch stops apply. Investigate
privately and obtain fresh approval before another read or plan.

## Build, migrate and verify

The helper and accepted source must have identical tracked Terraform roots,
locks and release configuration. For `build-api` approve the destination
repository and tag inventory reads first. An existing source-SHA tag must
resolve to the reviewed QA API digest. Only an absent tag permits a separately
approved import. After a lost import reply, review the outcome and authorize
a fresh invocation. An exact digest match skips import. Stop on any different
digest, incomplete read or error. Never overwrite a tag. Inspect the accepted revision and
linux/amd64 provenance. The API receives production settings only at runtime.
Do not grant either QA automation or a runtime identity import rights.
For `build-web`, approve ACR login together with logout of this exact
registry. Clear Docker overrides including DOCKER_CONFIG before entering
the owner shell. Check the local Unix socket, default configuration under
HOME, credential helper and Buildx plugin privately. ACR login, push,
digest pull, inspection, asset extraction and logout share the checked
PATH, HOME and DOCKER_HOST. Only Buildx receives the reviewed public build
variables. After successful login expect one logout from that registry even
on archive or build failure. A failed logout blocks success.
On interruption or failed logout, review local credentials privately and obtain
approval for any recovery. Approve the production
rebuild, push and digest pull. Keep the Buildx plain progress log private
(mode 0600). Set an owner-approved retention deadline for each `web-build-*.log`
before the build. Limit access to the incident reviewer, inspect failures
privately and never copy raw output into a ticket. Once the incident hold
and retention period end, obtain disposal approval, remove only the identified
private logs and verify their absence. Retain the disposition receipt and
image digest. Web needs the public browser key at a hidden prompt.
Reject a failed negative control, QA origin, unscanned assets or mutable tag.
The web uses the final production API origin even during restricted rollout.

Use the reviewed Linux schema engine from runbook 03 and a cached API image
at the exact production digest. Run the read-only probe, migrate the empty
target once and check the owner privileges. Investigate any finding against
runbook 05 before proceeding. No seed or manual migration replay is allowed.
Use runbook 05's initial runtime handoff at the **production** pooler only.
Store the independently generated runtime URL via the production hidden
prompt before activating the runtime login. Update the owner review with
`database_secret_version`. Verify the runtime role after activation.
The backend version comes from the completed production journal. Only the
owner can use the direct URL. Obtain separate approvals for password entry,
login activation, vault operations and role verification.

On interruption keep ingress restricted. Inspect existing images and
migration history first. Any rebuild needs new acceptance of its resulting
digests. Follow the containment and forward fix procedure in runbook 16.
Never reset the database.

## Operator command and receipts

Run one command at a time from the reviewed helper root. Replace `OPERATION`
with one item from the table. The source directory must remain clean. Use
Node 22, Python 3.12, the pinned Terraform CLI and PostgreSQL 17 client.
Read the evidence before entering any challenge. Wait for independent
approval before every billable step, including data transfer or storage reads.

```bash
python3 -B infra/scripts/production_release.py OPERATION --source /private/path/to/accepted-checkout
```

| Operation | Extra arguments and prerequisites | Local result |
| --- | --- | --- |
| `seal` | Accepted revision and independently reviewed inputs | `seal.json` |
| `build-api`, `build-web` | Each separately reviewed | Per-image `build-*.json` |
| `bind-images` | Fresh CI and QA comparison | `candidate.json`. Record its reviewed digest as `candidate_sha256`. |
| `rehearse` | Bound candidate, clean helper and source, separately approved disposable offline containers | Exclusive private PostgreSQL and GoTrue logs and proof files |
| `probe`, `bucket-preflight`, `migrate`, `owner-check`, `runtime-check` | Add `--engine /private/path/to/schema-engine`. For initial migration verify `empty_target_verified`, `access_closed` and exact `migration_approved_sha`. | One redacted `db-OPERATION.json` per check, bound to candidate, project and secret version. |
| `store-runtime`, `store-smtp`, `verify-runtime` | Owner hidden prompts only. Do not reuse a QA value. | New version IDs for initial storage. A present value blocks replacement. |
| `plan`, `apply` | Add `--stage STAGE`. Apply obtains a new plan, inspects and hashes it, then prompts again. | `applied-STAGE.json` only after successful apply |
| `capture` | Agreed quiet window, reviewed restrictions and encrypted temporary space | `capture-receipt.json` |
| `import`, `resume`, `resume-storage`, `verify-copy` | Exactly one sealed capture. Verification alone never writes cloud data. | `reconciled.json` |
| `complete-copy` | Only the fully verified units of the sealed first copy. One conditional receipt update. | `reconciled.json` |
| `release-lease` | Verified abandoned writer, private lease record, reviewed `no_active_writer` proof, no runtime sessions, explicit owner approval | Releases only the recorded lease on the original blob |
| `post-import-owner-check` | Add `--engine /private/path/to/schema-engine` after a completed copy and reconciliation | `db-post-import-owner-check.json` |
| `dispose`, `verify-disposal` | Independently approved local archive removal and readback | `disposal-started.json` and `disposed.json` |

All names in this table are under the private production directory. Files
are created exclusively. Never delete a receipt to work around a refusal.
On an uncertain apply, preserve the reviewed inputs, read back resources
and state with separate permission and require recovery review before
continuing. Commands refuse missing evidence and return a nonzero status
without dumping provider bodies or local inputs.

Use the [Terraform stage table](../terraform/README.md) in order. Review
`inputs-STAGE.json` using the same foundation or application input shape as
the corresponding root. Pin `stage`, `inputs_sha256`, `operator_cidr` and,
if required, approved `monitor_cidrs`. Require recorded evidence for
`previous_stage_verified`, `migrations_verified`, `runtime_privileges_verified`
and `access_closed`. For runtime, the previous stage is the verified empty
foundation and database handoff. For each later step match its predecessor
receipt and independently verify actual resources. Reserve a fresh release
ID for a changed Container Apps template. At `runtime` only, the existing
production environment's `container-logs` diagnostic setting may report
`location` changing from explicit null to `swedencentral` as the sole drift.
Verify the workspace and log categories. Any planned write to this setting
still blocks the release. Outside the paired refresh below, other stages permit provider drift only in
the production app's `output.properties.latestReadyRevisionName` or
the managed certificate's `output.properties.validationToken`. Stop on
changes to the resource ID, body, tags or any other output.

For `tls` and `open`, Azure may return ingress transport `auto` as
`Auto` and move the entire Startup probe behind Liveness and Readiness.
Both production apps must show exactly this refresh, with only the computed
ready revision also allowed to change. Each refreshed resource must equal
the starting value of its corresponding in-place update. Check that the
plan restores the configured casing and order with every probe setting
unchanged. Stop on partial normalization or any additional drift.

Follow [runbook 16](16-production-qualification.md) alongside those stages.
Bind `dns-STAGE.json` using `dns_sha256` and the independent `verification_id`
for bind, certificates, tls and monitored. The four corresponding DNS
states are ownership, disabled, certificates and bound. Bind `smtp.json`
with `smtp_sha256` at certificates, tls and open. Provision and verify DNS
and mail outside the command, each change separately approved. If proof of
a stage is unavailable, stop with ingress restricted. In particular, verify
the sending domain independently before approving its ACS link. Do not
proceed to opening immediately after the monitored stage.

## Evidence and independent review

Use the protected owner directory with file mode 0600. Put each named gate's
lowercase SHA-256 of the **exact bytes** of `proof-GATE.json` in the matching
review field. Keep evidence private and redacted. The envelope contains
`gate`, `candidate` (canonical candidate digest), `project_ref`, `subject`
(canonical digest of the value below, JSON null when unspecified), and a
nonempty `evidence` object with reviewed results. The canonical digest uses
`production_authority.digest`. Hashing binds evidence to review. It cannot
authenticate its author or replace independent inspection of provider records.

- Set `eligibility` to reviewed empty lists under both `resource_group` and
  `backend_resource_group`. Check PIM with both the unfiltered and
  `atScope()` reads. Inaccessible results or incomplete pages stop the run.
  The owner must separately authorize a live read to identify the tenant's
  actual response. HTTP 200 with a complete empty list uses the normal path.
  For a failed read the sole licensing exception accepts only the Azure CLI
  2.91 single-line form `ERROR: <reason>(<JSON body>)` with empty stdout.
  Pin the independently reviewed HTTP reason, exact error code and complete
  message in `pim_licence_absent.reason`, `.code` and `.message`. Require
  `Bad Request` for both `NotLicensed` and `AadPremiumLicenseRequired`.
  Omitting the code permits only `NotLicensed`. Stop on any
  discrepancy, extra response field or denied access. For each matching
  licence error require a fresh Graph `subscribedSkus`
  inventory matching `pim_licence_absent.skus` by SKU ID, each with the
  SKU part number as `name` and sorted service plan names as `plans`.
  Independently rule out PIM entitlement before approving the inventory.
  Stop for a premium P2, governance or privileged plan, unknown SKU, mixed
  response, free-form CLI error or any mismatch. Never infer absence from
  denied access. This exception still requires the reviewed empty lists.
- Under `identities` pin both group keys with the exact lowercase identity
  names mapped to lowercase `id` (principal object ID) and `client_id`.
  No identity may have federated credentials. Review group memberships
  and directory roles separately.
  Pin the complete normalized ARM list as `control_assignments` at
  `release-control`. The two inherited subscription Owner assignments
  must match the previously accepted pair exactly. Verify the independent
  `CONTROL_OWNERS` digest over `{operator, owners}` using the operating
  user ID and the two original subscription rows in `role_inventory` order.
  The only additional assignment must be Storage Blob Data Contributor for
  that operator on this container alone, without conditions or delegation.
  Reject any missing, changed or extra row. Do not grant the second Owner
  blob access. Subscription Owners retain authority to change role assignments.
- Set `principal_credentials` to a map keyed by each assigned service
  principal's lowercase object ID, or an empty object if none. Review
  its lowercase `client_id`, `principal` and `application` credential metadata
  and `federation` independently. Both metadata objects contain
  `passwordCredentials` and `keyCredentials` lists with only `keyId`,
  `startDateTime` and `endDateTime`, sorted by key ID. For a group-managed
  user-assigned identity pin only `id`, `client_id` and `type` equal to
  `ManagedIdentity`. Platform key rotations do not change this identity.
  For a tenant application review the full Graph federation list sorted by
  ID and the complete `owners` list of lowercase object IDs sorted by ID.
  Never copy credential values or password hints.
- Inventory inherited subscription-scope grants on both resource groups and
  the state account, including first-party and system principals. Verify
  publisher, owning tenant, exact assignment, role, scope and operational
  necessity independently. A familiar display name grants no exception.
  Stop on a foreign, unresolved or unsupported principal and request a
  separate authority review. Never omit inherited rows to pass this check.
- For `empty_target_verified`, include actual emptiness checks of application,
  Auth and Storage data. Bind to a map of `probe` to its database receipt
  digest. The probe alone tests connectivity. For `migrations_verified` use
  the migration receipt digest as subject. For `runtime_privileges_verified`
  bind a map of `probe`, `migrate`, `owner-check` and `runtime-check` to their
  receipt digests. Inspect all provider default findings independently.
- After `bind-images`, run `rehearse` locally with cached images. It checks
  clean helper and accepted source revisions and identical migration, factor,
  runtime-role and Auth restriction inputs. It uses the stored acceptance and
  performs no cloud verification. It creates `proof-GATE.log` and
  `proof-GATE.json` exclusively with mode 0600 for `rehearsal` (PostgreSQL)
  and `gotrue_rehearsal`. Retain both streams in the combined log. Preserve
  failed or partial evidence for review. Never hand-edit or reuse a result.
  Verify both SHAs, candidate digest and cached image IDs independently.
  Pin the exact proof file hashes in the review. Verification rehashes each
  log and parses its header, the complete ordered suite, test count, final
  `OK` without skips and zero exit status. Pins attest bytes only. A
  consistent edit made **before pinning** can pass. The reviewer must
  observe or independently repeat the rehearsal and compare local image
  IDs with the config digests from the recorded platform-specific registry
  manifests. A manifest digest and an image config ID identify different
  objects. Do not fetch images without separate approval.
- Use a dedicated helper checkout. Before and after each suite, keep `infra`,
  migrations, factor releases, the runtime role script, the API HOLD contract
  and its lock-vector test free of changes, including ignored files.
  The sole required ignored file is `infra/config/hosted-production.local.json`.
  Use a regular file at that exact path with no symlinks. The runner validates
  the policy and compares its canonical digest with the reviewed `policy_sha256`
  before the first suite and after each suite. Keep local Terraform state and
  recovery files in their original checkout, outside the rehearsal checkout.
  Python runs with the user site disabled and a new private
  bytecode directory per suite. Keep caches and provider installations
  elsewhere. If the second suite fails, neither proof is published. For
  any partial attempt stop the runner, verify its candidate, inventory
  and hash both gates' existing logs and proofs, and obtain owner approval
  to move the **entire attempt** to a fresh private 0700 archive directory
  on the same volume. Use exclusive names, retain 0600 modes and compare
  hashes after the move. Keep the original review record with the attempt.
  Confirm no current gate files remain before a separately approved rerun
  of both suites. Never combine attempts, overwrite or discard evidence.
- After import or readback, run `post-import-owner-check` against the
  accepted API digest. The command checks the completed remote proof,
  identity and original ban digest against `reconciled.json` before the
  owner runtime-role and factor check. Require `PRIVILEGES_CHECKED` as
  `postgres` with `library_skipped` zero. Inspect the new receipt's
  candidate, project, direct URL version and canonical reconciliation digest.
  Bind `post_import_verified` to the entire receipt. Opening rechecks the binding. The initial owner check cannot replace it.
- See [runbook 16](16-production-qualification.md) for the individual
  predicate proofs required in addition to the grouped evidence.
- Bind `dns_chain`, `alert_receipt`, `restore_drill`, `mail_delivery`,
  `origin_checks`, `cleanup` and `no_demo_loaded` respectively to the
  qualification fields `dns`, `monitoring`, `recovery`, `mail`, `origins`,
  `probe` and `after_load`. Retain the observed chain, alert receipt, RPO
  and RTO measurements and delivery evidence. Never include tokens.

### Storage approval

Before a capture, review the private inventory of the source and pin the canonical SHA-256 digest
of the sorted `[bucket, path, row]` entries (`production_batch.inventory_digest`) as
`storage_batch_sha256` in the review and the transfer binding. Keep the same pin through
verification and opening. Never print paths. Each invocation prompts separately for cost and
operation; check the phase, plan digest, payload budget, request count and expiry against the
accepted source and target. A batch expires within one hour. Stop on a mismatch or interruption: a
new attempt needs fresh approval. The first copy moved 317 files (111,229,583 bytes).

## Destination writer exclusion

Production uses a zero minimum for the API at `restricted`, `bind` and
`tls`. At `open` the minimum returns to one. The zero minimum permits
scale-down but HTTP requests can wake the app. A cleanup hold alone cannot
stop all timers. Finish restricted smoke checks, hold all incoming traffic
including operator probes, wait for active revisions to drain and separately
verify zero running API replicas. Keep other workers stopped. Schedule the
entire operation outside the storage verification job at 02:00 UTC and
verify no prior execution is active. Never disable the QA workflow.

`import`, `resume`, `resume-storage`, `complete-copy`, `verify-copy`, `post-import-owner-check` and the initial
opening plan and apply each read `pg_catalog.pg_stat_activity` under owner
authority and require zero `tonyai_runtime` sessions, including idle
connections. Drain again after probes and before each opening check,
except the record-only rerun after email login is on.
The query is a point-in-time check. Maintain independent traffic and writer exclusion
throughout the entire operation. If a replica wakes or another writer can
connect, stop and reconcile before any resume. Do not copy unsettled intakes.

### Pending work stops capture

Use the database snapshot instant for both queues. History flags 11 and 12
signal outstanding generations and Storage work. The private check reports
only category totals. Open issuance links are `unexpired` or `expired_open`
at and after expiry. Legacy links stay separate. Only one valid terminal
outcome with no open key clears a generation. Uploads remain in grace through
15 minutes, then become stale. Delete leases include their endpoint and
take precedence. Other deletes are due at next_attempt_at or waiting,
split by initial versus retry. Unknown or inconsistent items count as
`unclassified`. Every count blocks, including expired links and stale files.
Processing imports retain their independent check.

Never clear keys, change leases or remove files to pass a check. Require
separately authorized, audited application resolution and a fresh clean
snapshot. Check again before sealing and on archive read. Stop on any new
work, reconcile partial files privately and obtain new approval. A clean
count releases no other gate.

### Historical fidelity requirements

The guarded owner installer binds the encrypted manifest to one stable cutoff and
reviewed migrations, with an empty or exactly matched destination, catalog,
owner and privilege checks. See [the admission matrix](15-production-relational.md).

| Decision | Originals to compare together |
| --- | --- |
| D-01 | Release IDs, editions and seal times with every factor, conversion, parameter and event, including actor, role, order fields and occurrence time. Compare retired invitations separately by profile with their complete delivery and acceptance history. |
| D-02 | Boundary ID, version, decision, decided_at and frozen_at with company and site snapshots, stored names, geography, months, policies, cells, sources and linked declarations. Follow boundary_id to dataset content and fingerprint, then dataset_id to issuance, issued_at, audit entity links and artifact ID, path, length and SHA-256. |
| D-03 | Preserve other historical rows including grants, activity calculations and related audit identities and timestamps. |
| D-07 | Compare published notice versions, timestamps and both language texts. Disposition remains undecided. |

Require complete row multisets and per-table counts and digests. The
owner-only transaction must stage originals in dependency order, validate
all references, grants, events, audit rows and immutable values before
commit and roll back on any difference. Never regenerate names, reseal,
refreeze, restamp or bypass triggers. Private objects cannot roll back with
SQL. Verify their bytes independently and withhold completion on mismatch.
Reconcile partial outcomes before any separately approved retry, without
automatic deletion. Require isolated combined rehearsal, injected failures,
rollback and independent readback. D-04 still blocks real snapshot rehearsal.

## D-04 prerequisite review

**Waived for the first copy** by the owner, who accepted the risk
([D-20261223-02](../../docs/decisions/log/2026-12.md#d-20261223-02)); it is not recorded as
performed. It applies in full to any other transfer. Before any real access, treat QA as potentially
personal data. Stop on a missing or uncertain item, unresolved Auth containment or
[unsupported history](15-production-relational.md#supported-ordering-and-hard-stops).
Even a complete paper review grants no authority.

| Evidence | Responsible reviewer and required record |
| --- | --- |
| legal_basis | Counsel documents KVKK transfer basis and applicable UK GDPR processing, purpose, location and retention limits. |
| provider_paperwork | Counsel and owner verify provider agreements, subprocessors and coverage of the isolated destination, logs and backups. |
| test_accounts_classified | Data owner classifies accounts, tenants and files, including test and potential demo data. Never silently omit rows. |
| provider_logging_safe | Security reviewer verifies containment and redaction of provider, database and application logs, including failure paths. |
| historical_payloads_reviewed | Data owner and security reviewer approve handling of historic JSON, audit and files, encrypted private storage, separate key custody, retention and verified disposal including backups. |
| rollback_ready | Recovery owner records an isolated restore plan, failure injection, rollback criteria, RPO and RTO limits and a separately approved cost ceiling for compute, storage, reads, egress and cleanup. |
| access_closed | Owner and independent security reviewer verify a version-compatible isolated destination distinct from both QA and production, restricted writers, blocked customer access, restricted Auth and outbound containment. |

Before any future attempt, independently bind source, candidate, migrations,
provider versions, isolated target and one UTC cutoff across database, Auth,
evidence, import-sources, company-logos and report-artifacts. Obtain separate
owner approval per operation. A mismatched target, stale cutoff, gap in
continuous writer exclusion, unsettled upload or expired `quiet_until`
invalidates the attempt. Preserve evidence and seek fresh approval. Record
actual snapshot time separately and reconcile it against the agreed window.
`dispose_by` limits retention. Never shift the cutoff, combine attempts,
delete QA data, disable QA automation or schedule recurring synchronization.

**Rehearsal.** Neither `rehearsal` nor `gotrue_rehearsal` was proved for the
first copy. For another transfer require an authorized exact rehearsal, independent identity and
closed-provider checks, injected failure and rollback, isolated recovery and measured
[RPO and RTO](16-production-qualification.md#recovery-opening-and-rollback).
Independently read back grants, audit, full row counts and digests and all
object metadata and bytes. Preserve the single destination receipt and
reconcile before any retry. G5 no-demo, synthetic production RLS probes,
independent mail proof and a separate owner opening decision
remain downstream. No rehearsal or live operation is authorized here.

## One approved cutoff

1. Review [runbook 15](15-production-relational.md) and the admission checks.
   Run the isolated rehearsal with equivalent provider versions. Separately
   confirm and record `legal_basis`, `provider_paperwork`, `test_accounts_classified`,
   `rehearsal`, `gotrue_rehearsal`, `rollback_ready`, `provider_logging_safe`,
   `historical_payloads_reviewed` as evidence digests. Confirm `access_closed` separately.
   Never record a pass to bypass an untested provider. Test historical content
   before any production write. Unsupported rows block the entire transfer.
2. Obtain approval for a private **separate** `release-control` container
   in the reviewed production storage account. Do not place it inside the
   foundation or application state containers. Use operator-only blob access,
   audited Blob data access, versioning, retention and recovery checks.
   Verify container privacy, the scoped owner role and absence of QA or
   runtime access. Update the independently reviewed assignments and
   `control_container_private`. Never grant account keys or public access.
   Budget transactions, temporary disk, recovery and egress separately.
3. Agree UTC `cutoff`, `quiet_until` and `dispose_by`. Review the exact
   `binding_for(owner, candidate)` in the helper and pin its canonical
   digest as `transfer_sha256`. Hold writers across Auth, cleanup, uploads,
   migrations and application traffic for the window. Obtain evidence
   for `writers_paused`, `cleanup_held`, `dispatch_paused`, `retries_paused`, `auth_quiet` and `uploads_settled`.
   Coordinate merges with the owner without disabling QA deployment. If
   a quiet window cannot be proven, abandon the cutoff.
4. Run `capture`. Enter a fresh random 32-byte key as 64 lowercase hex
   characters from the password manager. Keep it separate from the
   archive. Provide the QA session URL and QA Storage credential only
   at the private prompts. QA uses read-only SQL transactions and
   Storage GETs. The encrypted manifest records the actual database snapshot time separately from the agreed cutoff. Without visibility such as `pg_read_all_stats`, other sessions’ `backend_xid` may be hidden. Require independent writer coordination. The helper checks source and migration identity, database
   writer counters, inventory pages, stable private rows and fresh downloads.
   Counters can lag. They supplement the operator hold. If anything drifts,
   retain evidence and agree a new cutoff. Never merge two captures.
5. Each file in `capture-<binding digest>` is encrypted with AES-256-GCM,
   an independent random nonce and authenticated binding and unit name.
   The relational snapshot must fit private RAM. Files are processed one
   object at a time with the bucket size bound. Stop before capture if
   the cost or time estimate, including manual confirmations per object,
   exceeds approval. After sealing, review `capture-receipt.json`, record
   `manifest_sha256` from its manifest field and release the QA quiet window.
   Later QA work does not enter this copy.
6. `import` creates a single conditional destination receipt, then acquires
   an exclusive Azure blob lease. Before acquisition the owner must approve
   both acquisition and automatic release of this exact proposed lease ID,
   including the cost of both operations and one interrupted-release retry.
   Release runs during cleanup without a second interactive prompt. The
   helper never breaks another lease. The slot is keyed by production project
   only. It records pending intent before relational or object writes.
   Never approve a second writer. Read back each unit after writing.
   Require original object paths, byte counts, content types, cache policy,
   user metadata and SHA-256. A generated Storage version or ETag stays
   provider-specific. Stop on unclassified ownership, undocumented missing
   files, auxiliary stores with data or any unfinished upload.
7. A lost reply requires a new decision. Verify no active writer before any
   separately reviewed lease recovery. Before acquisition the helper writes
   `lease-<record digest>.json` exclusively with mode 0600. Keep the ID
   private. After a crash, confirm that the original process has exited
   and no workstation, storage worker or scheduled job is writing. Review
   the current journal identity and original blob. Pin the record's canonical
   digest as `lease_record_sha256` and bind `no_active_writer` to that record.
   With separate approval run `release-lease`. The command requires zero
   runtime sessions, rechecks the journal and sends only the saved ID to
   the original blob. A different or missing lease stops recovery. Never
   break a lease or infer that a writer died from a timeout alone.
   `resume` requires the original archive, unchanged binding and pending
   remote receipt. Previously written units must match on independent
   readback. No overwrite or deletion is permitted. If the completion
   acknowledgement was lost, use `verify-copy` before opening to
   rebuild local proof from the terminal receipt and independent reads.
   If the receipt itself is missing, stop for recovery. Never initialize
   again from a different workstation.
8. Compare table, tenant and bucket counts and SHA-256 in protected memory.
   Review only redacted totals and the aggregate proof. Preserve the
   terminal receipt permanently. Record any failure privately without
   customer payloads. Follow the approved retention and key disposal
   procedure for the archive, including partial captures. Disposal,
   renewals and any restored copy require separate owner decisions.

## Opening

1. Keep both apps restricted and all providers closed. Confirm the separate
   `verify-copy` result, original restrictions, exact objects, no demo rows,
   probe cleanup, rollback readiness and the post-import owner check. Verify
   the same managed and public Auth state and signing keys as before import.
2. Assemble `qualification.json` per runbook 16 including both image digests.
   Pin `qualification_sha256`. Separately approve customer access with
   `opening_reviewed` and `approved_operation=open`. Run the reviewed plan.
3. Apply the same candidate. Treat ingress as the first potential exposure.
   Keep email login disabled through the Terraform operation. The owner
   helper checks both Auth views again and creates `opening-patch-sent.json`
   with the candidate, inputs and origins digests immediately before the
   PATCH. It refuses to overwrite the file. The PATCH changes only
   `external_email_enabled`. Each Auth
   readback retry asks again for the browser key and approvals. The helper
   verifies both policies with signup still off before recording success.
   If the opening PATCH reply is lost, follow step 5 before continuing.
4. With controlled identities verify the original UUID, password, company
   grants, a denied tenant, disabled accounts and rejection of QA tokens.
   Verify no automatic messages, then test one approved fresh recovery.
   Record `opening_verified` before separately approving paid availability
   checks. Retain the unchanged monitored inputs except for availability.
5. After a lost opening PATCH reply, check the management policy. If email
   login is on and there is no incident, leave Auth as found and rerun the
   same approved `apply --stage open` once. With a matching PATCH record and
   no `api_recovery` in the review, it only re-verifies Auth, the live pair
   and the receipt and writes `production-release.json` and `applied-open.json`.
   It sends no PATCH, reads no archive and requires no drain. Stop on any
   mismatch or unknown outcome. Close Auth only to contain a real incident
   using the procedure below. Recovery after containment requires a
   separate owner decision.

## Retention and incident handling

Store original account deadlines in the encrypted-at-rest, owner-only
control journal before writes. Verify them against the archive on recovery
and retain them through disposal. Review legal retention separately.
Consider version-level time-based immutability for the terminal receipt
version after completion. Confirm provider support, recovery, duration
and costs before any lock. Never lock the writable in-progress journal.

**The first copy's archive and its key are destroyed.** That is the owner's statement of
2026-12-25; the repository holds no disposal receipt for it. Nothing can be recovered or compared
from that archive any more: the terminal receipt in `release-control` and production itself are
what remains.

For another archive, verify independently before the retention deadline, bind `disposal_reviewed` to
the capture receipt, run `dispose`, destroy the key and any backup separately, and confirm with
`verify-disposal`. A late receipt is an incident. After disposal starts or retention expires the helper refuses a first
opening.

If an apply loses its response, stop. Compare the reviewed resource ID,
provisioning state, dependencies and backend inventory under separate
read approvals. For an untracked failed certificate or app with no traffic,
data or dependents, preserve evidence, obtain explicit deletion approval
for that single ID, verify absence and resolve DNS or RBAC propagation.
Only then request a fresh reviewed plan and separate retry approval.
Never remove a working or ambiguous resource. A reviewed import procedure
would need a separate change. The current runner rejects imports.

For emergency containment stop dispatch and retries. Obtain separate
approval to restore the last restricted operator-only IP rule on each
production app through the owner console. Verify denial on both generated
and custom hosts from an unlisted address. Contain direct Auth separately.
Keep secrets and receipts intact. Compare actual state to the restricted
configuration before any further plan. Stop on replacement or reopening.
Record the SMTP Entra credential expiry, version and owner reminder in the
private credential register. Review rollback and SMTP rotation independently.
