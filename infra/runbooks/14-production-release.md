# Manual production release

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
   For the interrupted first import see [storage-only recovery](#storage-only-recovery).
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

Omit both `first_copy` and `control_seal_helper_sha` from reviews for
[later manual promotions](#later-production-releases).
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

All observations below are outstanding. R-08 accepted an empty foundation only.
Before **every** row, the owner must separately approve each observation,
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

## Existing candidate and the runtime diagnostics fix

For the closed production candidate sealed by helper
`8ce85b00c7cac1548b8c602b4e0b672d13ef9cd6`, use a separately reviewed runner
only for `plan --stage runtime` and `apply --stage runtime`. Keep the original
evidence intact. Use the dedicated helper checkout with full Git history,
the reviewed local policy and the same private release directory. Before
switching commits, confirm the checkout is clean and preserve the original
review privately. Verify all evidence hashes again after switching. Never
repeat a completed or uncertain apply from an older snapshot.

Review the exact runner commit against the diagnostics fix
`50d1c254712f8a8040d51fcc956f5cb13af9507d`. Only the release command, its
test and this runbook may differ. In the private review, set `helper_sha`
to the reviewed runner commit and `runtime_seal_helper_sha` to the original
full helper commit above. Keep the candidate, acceptance and all evidence
pins unchanged. Never edit a seal, image receipt, rehearsal or database proof.
Both operations recheck live CI and QA, compare the full seal except for the
reviewed helper transition, and validate the original candidate and proofs.
Stop on any other difference. Separate approvals still apply to all reads,
plans and writes.

After successful apply, retain the original candidate's `applied-runtime.json`
and independently verify the grants before the next stage. Resume the
original helper with the complete updated records, restore its `helper_sha`
and remove `runtime_seal_helper_sha` from the reviewed configuration.

## Tracked failed restricted API (r001 only)

Stop normal retries when the application state tracks a tainted API.
Never untaint, edit state, import, target one instance, force-unlock or
delete the app manually. Prefer supported in-place repair. The following
exception requires a separate decision to replace the failed app. Keep
customer access and transfer closed throughout.

1. Preserve the original private directory, including the partial apply,
   retry refusal, state version, ETag, lineage and evidence index. Verify
   their hashes independently. Work in the same dedicated clean helper
   checkout and private directory. Verify the reviewed merge commit against
   `309492f3b736307b63653fad07737fc07ecdc185`. Only the release, Terraform
   and recovery Python scripts, the recovery test and this runbook may
   differ. Keep the original source, seals, receipts, proofs and inputs.
   Preserve byte copies of the original restricted review and matching
   partial failure as `recovery-original.json` and `recovery-partial.json`.
   Change only `helper_sha` and add `api_recovery` in the active review.
   Do not set the runtime exception. Use private owner files throughout.
2. With separate read approval, exclude concurrent writers, verify state
   retention and compare the unlocked application state with the original
   serial 3 failure. Check environment health, capacity, registry access,
   identities, secret versions and grants. Establish absence of dependents,
   active requests, traffic, replicas, revisions, storage attachments and
   custom bindings for the API. Check the web revision, routing, probes and
   HTTPS login (200). Stop on uncertainty, suspension or any recovery.
3. Independently review and pin the raw SHA-256 of
   `proof-api_recovery.json` under `api_recovery`. Use the standard artifact
   envelope for the original candidate and production project. Its subject
   is the canonical digest of an object with `helper` (runner SHA),
   `permit` (validated restricted application permit including allowed_ips),
   `api` (exact ARM ID), `partial` and `runtime` (canonical digests of the
   partial record and applied runtime receipt). Include in evidence:
   - UTC `observed_at` within 30 minutes, raw blob `state_sha256` and
     canonical `api_sha256` and `web_sha256` of the complete ARM GETs
     at API version 2025-01-01.
   - Independently verified true flags `exclusive_writer`, `state_retained`,
     `no_dependencies`, `no_traffic_or_replicas`, `environment_ready`,
     `quota_verified`, `pull_verified` and `web_login_verified`.
4. Run the release command with `recover-plan --source <accepted-checkout>`
   after plan approval. Inspect the complete plan privately. The pinned
   disposable copy alone omits the shared static lifecycle guard and matches
   web transport casing and probe order to Azure. Both checked-in apps keep
   prevent_destroy. The saved-plan validator requires exactly one tainted
   API delete then create and one unchanged web no-op. Reject drift, moves,
   imports, unknown security settings and every other action. Stop on any
   mismatch. Never invoke Terraform directly in the disposable copy.
5. Only after independent review, add the printed resource changes digest
   as `changes_sha256` in the evidence and repin the proof. With separate
   authorization use `recover-apply --source <accepted-checkout>`. It builds
   a fresh locked plan and requires the same full resource changes digest.
   Inspect the new saved plan, checksum, target, cost and outage risk before
   confirming deletion, cost and exact apply separately. The runner repeats
   state and live checks and exclusively records `recovery-attempt.json`
   before applying that saved file. Never remove or reset this marker.
6. Failure, timeout or lost response consumes the attempt. Stop for separately
   approved readback. Distinguish a surviving failed API, a missing API and a
   new API. Escalate recurrent provisioning failure for owner support review.
   Even a `recovery-returned.json` records only a successful Terraform return.
   Verify both normal tracked IDs, released lock, web baseline, API readiness,
   health endpoints, image, grants, routing, allowed and denied access and
   a full follow-up plan. Require separate reviewed reconciliation before
   recording restricted completion or resuming the original helper. Never
   fabricate an applied receipt or repeat restricted apply to obtain one.

### Operator IPv4 change during tracked recovery

Use this exception only if the sole authorized operator address changed
after the failed apply. The original commands still require unchanged web
and verified login. Never patch Container Apps directly or remove the last
ingress rule. Do not run a targeted plan to hide the tainted API.

1. Retain the original review, backend, failed state and all recovery
   evidence. Verify the new public IPv4 independently. Separately authorize
   and verify the production state firewall replacement, including the
   single new address, default deny, no bypass and unchanged state bytes.
2. In the private working copy change only `allowed_ipv4` in the backend
   to the single new /32. In addition to the normal recovery review fields,
   pin the new `backend_sha256`, set `previous_operator_cidr` to the exact
   original /32 and `operator_cidr` to the new /32. The runner reconstructs
   the old backend hash. Keep the original input and candidate pins.
3. Use the same recovery artifact with an additional `operator_transition`
   object in its subject containing exactly those three review fields.
   Verify both live apps still use the old operator-0 rule, web is healthy
   and the new operator gets HTTPS 403 on the generated web login URL.
   Require independent evidence flags `operator_verified` and
   `web_denied_before_rotation` instead of `web_login_verified`. A timeout,
   DNS failure or unrelated denial does not qualify. Keep all other checks.
4. Use only `recover-ip-plan` and `recover-ip-apply` with the accepted
   source and the separate approvals above. Review the entire saved plan.
   Require the same tainted API replacement with the new operator rule
   and exactly one in-place web update changing only that rule's address.
   Only the computed web output may become unknown. For IP replacement and
   two-address recovery only, the refresh may show this exact pair of updates:
   both apps report ingress transport `auto` as `Auto`, and web reports
   its three probes in Liveness, Readiness, Startup order instead of
   Startup, Liveness, Readiness. Compare every probe setting by type.
   Require all other fields unchanged and the refreshed values identical
   to the plan's starting values. Stop on partial or additional drift.
   When present, the reviewed changes digest covers both `resource_changes`
   and `resource_drift` in a single object. Confirm this ingress
   change separately from deletion, costs and the exact saved apply.
5. Terraform can execute both actions concurrently. Even on failure verify
   each app independently after separate read approval. Check both rules,
   old address removal, denial from an unlisted address, unchanged web
   revision, identity and traffic, login 200 from the new address and API
   health and readiness. Preserve the attempt marker. Stop on any partial
   result and reconcile before considering any further operation.

### Retain both operator networks during tracked recovery

For the separately approved two-address case, use only `recover-pair-plan`
and `recover-pair-apply`. The operator is back on the original network and
wants the second network retained. Follow the same r001 evidence, review,
locking, saved plan and one-attempt procedure with these differences.

1. Independently verify ownership of both public IPv4 /32 addresses. Keep
   `operator_cidr` unchanged. Add `additional_operator_cidr` for the second
   network and omit `previous_operator_cidr`. Preserve the original backend
   and review. Set the working backend's `allowed_ipv4` to the original
   address followed by the second, with only `backend_sha256` updated for
   that backend change. Verify that Storage allows exactly the two addresses
   with default deny and no bypass. Never add a subnet or a third address.
2. Bind both ordered addresses in the proof subject's permit. Use
   `additional_operator_cidr` and `backend_sha256` as the only fields in
   `operator_transition`. Record `both_operators_verified` and
   `web_login_verified` only after verifying both addresses and a fresh
   HTTPS 200 on the generated login URL from the original address.
   Both apps must still have only the original operator-0 rule before apply.
3. Require an in-place web update that keeps operator-0 and appends only
   operator-1. The replacement API must have exactly the same ordered
   pair. The exact paired Azure refresh exception above also applies.
   Confirm retaining both rules separately from deletion, cost and apply.
4. After any outcome inspect both apps independently. Verify both allowed
   networks and denial from a third, unlisted network before advancement.
   Subsequent stages do not inherit this recovery exception. Stop if any
   later plan would remove either rule without separate owner authorization.

### Create the missing restricted API after the pair conflict

Use this once only for the recorded pair deletion followed by HTTP 409
`FailedIdentityOperation`. A missing API does not prove that Azure has
released its identity. Stop if the conflict recurs. Never retry the pair
apply, edit state or change web to work around this failure.

1. Preserve `recovery-attempt.json` and all prior evidence. Copy the private
   pair result and independent post-attempt readback byte for byte to
   `recovery-conflict.json` and `recovery-absence.json`. Both must identify
   that attempt. Require completed deletion, failed creation, unlocked
   serial 4 with only normal web, confirmed API absence, both rules and
   successful login. Keep the original serial 3 partial record.
2. Rebuild the two-address review and subject above with the reviewed
   runner. Add the canonical readback digest as `absent_api_sha256` in the
   review. Add `creation` to the subject with `attempt`, `conflict` and
   `readback` set to the respective canonical digests. With fresh read
   approval repeat the prerequisites and both-address checks. Pin serial 4
   bytes and the unchanged web GET in the fresh proof. Omit `api_sha256`.
   Require complete web-only ARM inventory and a direct API GET returning
   HTTP 404 with exactly `ResourceNotFound` or `ContainerAppNotFound` in
   `error.code`. Stop on any ambiguity.
3. Separately authorize `recover-create-plan --source <accepted-checkout>`.
   Keep prevent_destroy even in the temporary root. Require one API create,
   unchanged web no-op, both ordered rules and zero drift. Review the full
   plan and repin `changes_sha256` as above. Only with separate approval use
   `recover-create-apply --source <accepted-checkout>`. Confirm creation,
   cost and the exact saved plan. The runner rechecks live evidence and
   exclusively records `creation-attempt.json` before calling Terraform.
4. Any outcome consumes this attempt. Keep both attempt markers. Even
   `creation-returned.json` requires independent readback and the same
   reconciliation, network checks and separate completion review above.

### Verify the recovered restricted pair

Use `recover-verify-plan --source <accepted-checkout>` only for the complete
r001 pair after a successful missing-API creation. This command has no apply
counterpart. It never records restricted completion or authorizes a later stage.

1. Retain the original review, partial record, pair conflict, absence evidence
   and both attempts. Preserve the successful creation return. Copy the
   independent post-creation readback byte for byte to `recovery-pair.json`.
   Verify its original review, candidate, creation attempt, unlocked serial 5,
   unchanged lineage, two normal IDs, routing, images, grants, healthy revisions,
   HTTPS 200 responses and unchanged web. Keep the independent network checks
   separate. A plan cannot demonstrate reachability from a different network.
2. Reconstruct the two-address creation review with the reviewed helper.
   Keep `absent_api_sha256` and add `recovered_pair_sha256` for the canonical
   readback. Use the same recovery proof subject but replace `creation` with
   `recovered` containing the canonical digests of the creation attempt,
   creation return and new readback under `attempt`, `returned` and `readback`.
   Independently pin fresh `observed_at`, `state_sha256`, `api_sha256`,
   `web_sha256`, `exclusive_writer` and `state_retained` in the proof.
3. Obtain separate plan approval. The complete plan must show exactly two
   unchanged resources with the same ordered operator rules. Preserve
   prevent_destroy. In the temporary verification module match Azure's
   transport casing and probe order for both apps. The only permitted
   refresh is on the newly created API. It must change transport from
   `auto` to `Auto` and move the entire Startup probe from first to last,
   leaving Liveness before Readiness. Require every nested probe setting
   and all other fields to match. Stop on any proposed action or other drift.
   Retain both printed digests for independent reconciliation.

## Bind after the restricted r001 recovery

Only for the closed serial 5 recovery verified by the runner at
`777682a2f81be206cfca51a206a7469d4f64baf7`, pin the independently approved
`restricted-recovery-closure.json` canonical digest as `bind_recovery_sha256`
in a separate bind review. Match the restricted receipt and the original
candidate. Use the reviewed bind commit as `helper_sha`. Preserve the
original seal, application images, QA acceptance and all receipts. Include
the verified SMTP grant in the access review. Keep the two operator addresses
in their original order using `operator_cidr` and one approved `monitor_cidrs`
entry. Require fresh DNS ownership evidence and all normal bind gates.

Use separate approvals for `plan --stage bind` and `apply --stage bind`.
The disposable module preserves prevent_destroy and the verified Azure
transport and probe order on both apps. Require exactly the API refresh
described above. Both updates must preserve the restricted configuration
and add only their own Disabled hostname and r002 revision suffix and tag.
Review the new saved plan and cost before applying. Stop on any other
drift, replacement or additional action. Independently verify both Disabled
hosts and both IP rules after apply. Restore the original sealed helper
review for subsequent stages. Never carry the bind exception forward.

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
| `complete-copy` | Only the [fully verified units](#complete-the-interrupted-receipt) of the sealed first copy. One conditional receipt update. | `reconciled.json` |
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
still blocks the release. Outside the explicit recovery exceptions above
and the paired refresh below, other stages permit provider drift only in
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

## Resume the partial monitoring stage

Use this procedure only for `ContainerAppInvalidName` after the operator group
and all three alerts were created. Keep ingress restricted. Verify both unlocked
states, version retention, the four healthy state entries and their live ARM
identities, the intended recipient and routing, and the absence of the job.
Stop on any other outcome. A missing verification can trigger the storage alert.

Keep the original accepted source, seal, candidate, inputs, proofs and receipts.
Copy the previous private monitoring review verbatim to
`monitoring-original-review.json`. In a clean helper checkout descended from
`04d027fb365e2987725028a207ec3fe96a8f47f2` review the six-file repair diff.
Change only `helper_sha` to that reviewed commit and add
`monitoring_repair_sha256` with the canonical digest of the original review.
Repeat the access, CI, QA and monitoring prerequisites. Separately approve
`plan --stage monitored` and `apply --stage monitored` with the original
`--source`, including fresh cost and saved-plan approvals.

The production helper renders the pinned monitoring template in its isolated
foundation copy for monitored and availability. Keep that rendering for later
availability work. Expect exactly one new job `tonyaiprod-production-verify`
and one in-place change to the JobName filter on the existing
`tonyaiprod-production-storage-verify` alert. No other resource may change.
Never rename the rule, import resources or edit state. After either outcome
verify both states and locks again. Check the job image, pinned secret
references, cleanup hold, 02:00 UTC schedule, alert query and operator routing.
Verify execution and actual alert receipt under runbook 16 before claiming
monitoring works. Do not open ingress or enable direct Auth.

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

### Storage approval for the first copy

For this owner-approved copy of 317 files (111,229,583 bytes), review the
private QA inventory before capture. Pin the canonical SHA-256 digest of the
sorted list of `[bucket, path, row]` entries returned by
`production_batch.inventory_digest` as `storage_batch_sha256` in the private
review and transfer binding. Include every version and all metadata. Keep the same pin through
verification and opening. Never print paths or include them in release evidence.

Each invocation prompts separately for cost and operation. Check the phase,
plan digest, payload budget, request count and expiry against the accepted
source and target. The fixed request and byte budgets bound consumption.
Check provider charges before approving. Capture authorizes two ordered
reads of the pinned versions (634 requests). SHA-256 is computed from the
actual bytes on both passes. Import binds the sealed manifest and its file
hashes, non-overwriting uploads, byte checks, final readback and the leased
journal writes and reads for each unit (2,219 requests). Verification and
each opening check authorize 317 downloads against the same manifest.
Database writes, lease operations, final proof and access changes stay separate.

The batch expires within one hour, earlier at the disposal deadline or the
end of the QA quiet window for capture. Stop on mismatch or interruption.
A new attempt needs fresh approval. Ordinary `resume` always uses per-object
approvals. Never reinitialize production.

### Storage-only recovery

Only the sealed first import interrupted during database readback on helper
`e1220c3d2e3eaaaa6bc76fdbf412cfa023d97dea` qualifies. Leave QA running.
Confirm the previous process ended, the lease is free and production remains
restricted with email login off. Follow [writer exclusion](#destination-writer-exclusion).
Keep the archive, its key, the original private import review and all receipts.
Do not repeat `capture` or `import`.

1. In the same clean, dedicated helper checkout, switch detached to the reviewed
   recovery commit. Only the release, transfer and batch scripts, the storage
   recovery test and this runbook may differ from the original helper. Change
   only `helper_sha` to that commit and `approved_operation` to `resume-storage`
   in the active review. Check the remaining archive and credential lifetimes.
2. Run `python3 -B infra/scripts/production_release.py resume-storage --source <accepted-checkout>`
   in a private terminal. Under the existing receipt's exclusive lease, the
   helper requires the original restrictions and only a pending relational
   checkpoint. It checks empty Storage before and after comparing production
   rows with the sealed archive. It never writes database rows. After recording
   the match it requests fresh cost and operation approvals for the same
   317-file, 2,219-request import batch. The one-hour limit still applies.
3. On any interruption stop and inspect the receipt. A verified relational
   checkpoint or any file progress disqualifies another storage-only run.
   After success keep `reconciled.json`, switch detached to the original helper
   and restore the original import review with only `approved_operation` changed
   to `verify-copy`. Run independent verification before `post-import-owner-check`
   and opening.

### Complete the interrupted receipt

Use this exception only after the first copy on `b85a3be0` stopped with all
317 files and the database individually verified. Keep QA running, production
restricted, email login disabled and all destination writers stopped. Check
the receipt and resolve any abandoned lease separately under cutoff step 7.
Never repeat the import or upload any files.

1. Preserve the private evidence. Use the clean, reviewed completion helper
   descended from `b85a3be0`. Only the release, transfer, receipt and batch
   scripts, storage recovery test and this runbook may differ. Start from
   the original import review, changing only `helper_sha` and setting
   `approved_operation` to `complete-copy`.
2. Run `python3 -B infra/scripts/production_release.py complete-copy --source <accepted-checkout>`.
   The unlocked receipt must be started with the original restrictions and
   exactly the verified units. Approve one ordered batch of 317 downloads.
   The helper compares every file and row to the sealed archive, checks
   writer exclusion again and requests separate approval to complete the
   receipt. It sends one conditional PUT with the original ETag and reads
   back the result. No lease is held during comparison. A changed version
   or an active lease prevents the update.
3. On interruption inspect the remote receipt before further action. If it is
   unchanged and unfinished, a newly approved comparison can start again.
   If complete, never repeat the write. Return to the original `e1220c3d`
   helper with the original import review changed only to `verify-copy`.
   Independently verify the completed transfer, rebuilding a missing local
   reconciliation if necessary, before the owner check and opening.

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

All items are outstanding. Before any real access, treat QA as potentially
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

**Evidence still owed.** Neither `rehearsal` nor `gotrue_rehearsal` is
proved. Require an authorized exact rehearsal, independent identity and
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

Complete independent verification before the retention deadline.
Bind `disposal_reviewed` to the capture receipt after confirming recoverability,
recovery evidence and separate approval. The `dispose` operation confirms the
terminal journal and authenticates the exact local files before prompting.
It only unlinks the approved archive. Separately authorize password-manager
key destruction and disposal of any backups. Verify the disposal receipt
at the deadline with `verify-disposal`. A late receipt is an incident.
After disposal starts or retention expires the helper refuses first opening. Interrupted disposal needs independent recovery review.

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


## Later production releases

**Retired. Do not use the promotion commands below.** Releases and changes to the apps'
settings go through the approved GitHub workflow in [runbook 17](17-production-deploy.md)
([D-20261225-04](../../docs/decisions/log/2026-12.md#d-20261225-04)). After a workflow deploy
this path refuses, because `previous-production.json` and the Terraform state still name the
older release. **Never plan or apply the application root against production:** its state is
older than the live apps, and an apply would put old images and settings back. The text
stays as the record of how the first releases were guarded.

The first successful opening records `production-release.json` after reading
both live production images, revision names and traffic. Preserve it with the
private release evidence. The project-scoped terminal receipt remains in
owner-only remote storage. A missing workstation file, lost reply or rollback
never resets that slot. Recover evidence separately and never run a new copy.

For each promotion use a fresh private release worktree. Preserve the previous
review bundle separately. Supply the last verified record as
`previous-production.json` and pin its canonical digest as
`previous_production_sha256`. Keep the same production journal and backend.
Use `seal`, both builds and `bind-images` for a new owner-accepted SHA after
successful main CI and QA rollout. The API uses the tested digest and the
web rebuild uses the production project and API. No QA database or Storage
credentials are used. QA keeps its automatic deployment and rollback.

1. Review the existing project, complete remote initialization identity and
   proof, ready production pair, current schema, backup and compatibility.
   Bind `promotion_ready` to the previous record for this candidate. Pin
   `candidate_sha256`, `migration_approved_sha` and `migration_chain_sha256`
   (the canonical digest of the candidate's ordered migration list).
   Save the independently reviewed current production `public`, redacted
   `managed` and `jwks` fields in `promotion-origins.json` with email login
   enabled. Pin its canonical digest as `promotion_origins_sha256` and
   refresh both management configuration digests as in runbook 16.
   Derive `auth_config_sha256` with email disabled in memory and
   `open_auth_config_sha256` with email enabled. Keep live email login on.
   Each promotion operation rechecks live Auth and signing keys before
   proceeding. Stop on drift and keep provider settings unchanged.
2. Run a fresh `probe`, then `promote-migrate --engine ENGINE` from the
   accepted source. The previous ledger must be an exact prefix, all
   migrations finished. Never use empty-target evidence on this path.
   Verify the resulting migration receipt and run fresh owner and runtime
   checks. Pin both database proofs as for first opening.
3. Use `inputs-open.json` with a new release ID, new source SHA and both
   image digests. Keep the production configuration unchanged. Verify SMTP,
   runtime, current access and `opening_verified`. Use `stage=open` in the
   review. Run `promote-plan` and then `promote-apply` without a stage argument.
   Set `approved_operation` to the exact command for each of the three
   promotion operations. Require separate approval for each invocation.
4. Verify the new production pair and preserve its new record. Stop on
   stale receipts, ledger or production drift. This path neither opens Auth
   nor reads the initial archive. There is no image rollback helper.
   Use a forward fix or contain the incident in the console by restricting
   ingress and turning off email login. Never reinitialise production or
   replay QA.
