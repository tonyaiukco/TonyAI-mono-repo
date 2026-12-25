# 6. Operations: readiness, monitoring and safe rollouts

> **QA's environment.** These are the procedures that built hosted QA (Supabase Cloud in
> Stockholm, Azure Container Apps in Sweden Central, groups `tonyai-qatmp-*`, prefix
> `tonyaiqt`, environment `staging`). They stay for operating it and for building such an
> environment again. QA's ordinary releases deploy themselves
> ([runbook 11](11-qa-hosted.md#automatic-deploy-on-merge)); production has its own runbooks,
> 12 to 17. Each live operation needs the owner's approval. The route and the labels L1 to
> L10 are explained in the [hosted roadmap](../../docs/plan/hosted-roadmap.md).

Record each result privately with source SHA, API/web digests, environment, UTC time and the
named operator. Use dedicated synthetic tenants. Never load a placeholder or demo factor
release, load a factor by hand or run the local seed in the cloud. Preserve audit rows.

An availability or API alert has fired? Start with the readiness checks below, then the
[storage verification section](#scheduled-storage-verification-and-operator-delivery) for a
`storage-verify` alert. On production follow the same reading, change nothing in the portal, and
go to [runbook 17](17-production-deploy.md#when-a-run-fails). The one exception is an incident that
needs access stopped: [contain it](16-production-qualification.md#contain-an-incident).

## Readiness and authenticated synthetic checks

`GET /api/v1/health` checks the running HTTP process. Readiness at `/health/ready`
uses runtime `SELECT 1` in a transaction (500 ms pool wait, 1,500 ms transaction,
1,000 ms statement timeout), plus authenticated metadata reads for all four private
Storage buckets (2,000 ms fetch deadline). It returns generic 503 on failure and
has a 2,500 ms outer deadline and a five-second cache. A pending probe aged
10 seconds is abandoned for scheduling purposes; a later request can start a
replacement. At most two unresolved probes may exist per process. If both hang,
readiness stays false until one settles or the operator restarts the process. It reads no tenant rows, migration tables or privileged DB catalogues.
Run it with the **actual least-privilege runtime credential**; success
is connectivity proof, not a complete grant/isolation proof. Prisma connects on
Nest startup, so an initial DB outage can prevent HTTP boot; this existing limit
is not hidden by liveness. ACA startup/liveness use `/health`; readiness alone
uses `/health/ready`, avoiding dependency-triggered restart loops after boot.

Using a dedicated synthetic user's short-lived token in a private terminal,
request `/api/v1/health/synthetic`: expect 200. Repeat without a token and with an
expired/foreign-project token: expect 401. The normal global guard verifies the
token, profile and tenant grants; there is no separate bypass key. Run the same
login through the deployed web and verify `/me` and tenant-scoped data.

In an isolated staging rehearsal, deny DB connectivity to the already-running
API (owner-controlled network rule), then restore it. Repeat separately for
Storage. Allow up to 7.5 seconds for a cached success to expire and the next
probe deadline, plus the polling interval; record readiness 503 and liveness 200
through the in-process/container address (ACA ingress may remove unready replicas).
Confirm expected readiness 503s produce no error stack or Sentry event. Record no
restart loop and recovery on the next eligible probe after cache expiry. Rehearse
a hung connection separately: replacement is eligible once the flight is at least
10 seconds old and the cache expires. Two unresolved flights exhaust the cap;
prove recovery when one settles, or record the required operator restart. Do not weaken grants or
probe customer data to simulate failure. Also test a cold start with DB down.

Measured at G2 (2026-11-08) on `ci17-1`'s API image against local Supabase, not on
hosted QA, so ACA ingress was not exercised. Database and Storage loss: readiness
503 at 4.2 s and 6.1 s, liveness 200, no restart, no Sentry event from readiness,
readiness 200 within the five-second cache of the dependency returning (0 to 6.1 s
across three runs). A paused (hung) database
for 76 s: 503 at 7.1 s, liveness 200, and 200 as soon as it resumed, with no operator
restart. The Storage sweeper may log one `Storage sweep failed` error with a stack
during a database outage, depending on its timer; that is not a readiness failure and
sent no Sentry event. A cold start with the database down exits in about 1.5 s
without opening HTTP, reports one event if a DSN is set, and needs a restart once the
database is back. The Sentry SDK also posts `client_report` telemetry every 60 s,
so count events by type, not posts.

## Scheduled Storage verification and operator delivery

After selecting the deployed API digest, add `config.monitoring` to the private
foundation input (all other foundation fields remain unchanged):

```json
{
  "operator_name": "<named operator>",
  "operator_email": "<operator email>",
  "api_digest": "sha256:<deployed API digest>",
  "supabase_project_ref": "<staging ref>",
  "database_secret_version": "<current runtime version>",
  "backend_secret_version": "<current backend key version>"
}
```

No default recipient is guessed. `runtime_secrets_ready` must be true. Owner
plan/applies the foundation through runbook 01; no GitHub settings or deployer
permissions change. Review that only the intended job/action group/alert changes.
The job uses the API identity's existing runtime-secret and ACR grants, runs at
02:00 UTC daily, with no retries and a 16-minute replica timeout. Its wrapper
runs `node dist/storage/reconcile.cli.js --verify --allow-remote`, with the hold
set, a 15-minute child deadline and a bounded output buffer. It emits only
`storage_verify` plus exitCode, never raw paths, report contents or child errors.
Exit 1 (including truncated coverage) and exit 2 require attention. No result in
26 hours also alerts, covering image pull, scheduling and timeout failures. The
missing-result alert fires from enablement until the first result is ingested;
run an initial verification and confirm ingestion when enabling monitoring.

Update these **pinned job references on every release and rotation**, before
retiring the old versions; application deployment does not update owner-managed
foundation resources. Keep the same runtime privilege checks as the API.

Start an on-demand execution using `az containerapp job start --resource-group
"$RESOURCE_GROUP" --name "$PREFIX-staging-storage-verify"`. Read execution status
and the structured result privately. Confirm the `ContainerAppConsoleLogs`
`JobName`/`Log` fields contain that execution before accepting the alert query;
Azure schema/ingestion behavior remains a live check. Use the Azure action-group
**Test** action and retain the named operator's received time/acknowledgement.
Then in the isolated synthetic rehearsal remove one synthetic object's bytes
while retaining its row: the next verify must exit 1 and the operator must
receive the alert. Restore the bytes, rerun and confirm clean verification.
Also exercise exit 2 and the missing-result condition. An email test alone does
not prove the job-to-alert chain. Do not publish raw Log Analytics output.

The alert stays active while a failed result remains in its 26-hour window;
record the clean rerun and acknowledgement instead of disabling the rule.
For triage, run the original reconciliation CLI in a private matching-image
shell and retain the report securely. Default coverage is 500 items per list;
truncation requires an explicit coverage plan with the storage owner.

## Error reporting and secrets

**No `SENTRY_DSN` in an environment holding real tenant data until the request,
breadcrumb and transaction protections below are deployed and the required
security review passes.** API event requests contain only method and queryless
URL; request headers, cookies, body and query are excluded, incoming body
buffering is disabled, and path tags lose the query. HTTP/fetch breadcrumbs are
dropped. API transaction telemetry is forced off, even if
`SENTRY_TRACES_SAMPLE_RATE` is set; do not enable tracing without a separately
reviewed real-SDK span privacy test. These guarantees do not sanitise arbitrary
exception messages or establish the web SDK's privacy properties.

Before enabling a real-data DSN, retain the real-SDK regression result for the
exact source SHA: it calls `initSentry()`, captures envelopes using a memory
transport, sends a real multipart request with synthetic Authorization/cookie,
query and file markers, raises an in-request 500 and calls Storage with an object
path/token. Assert that no marker and no transaction reach the envelopes, and
that the request contains only method and queryless URL. Repeat in isolated
staging with a dedicated synthetic tenant and a Storage-failure upload rehearsal;
privately inspect the resulting event and confirm the same fields are absent.
Use synthetic bytes and credentials only; no public crash endpoint is added.

For delivery, in a private owner shell using the built API image, provide the
isolated staging DSN through the approved secret channel and run
`node dist/observability/sentry-check.cli.js`. This fixed-message check fails if
disabled or flush times out. It proves neither request redaction nor receipt by
itself: confirm the event/release in Sentry and delivery/acknowledgement by the
named operator. Do not paste DSNs or event tenant data.

Exercise [runbook 05](05-rotation.md) in the isolated staging rehearsal: record
old references, store new versions, retain deployed image digests, verify exact
versions, deploy a new revision, update the scheduled job, then run readiness,
synthetic login and all four bucket checks. Only then revoke old provider keys and
disable old Vault versions. Prove revoked credentials fail using a private
provider probe. Exercise an interruption after storing/validating the new URL but **before**
changing the PostgreSQL password: the old release and password remain usable;
resume with the same selected new version IDs. Once `\password` has run, old
revisions may fail to reconnect even before deployment: keep the write-free
maintenance window and recover forward. Follow runbook 05's ordered runtime
rotation, including immediate identity/privilege proof and explicit refusal of
the old password through Supavisor before disabling old versions. The runtime and
migration credentials rotate separately.

## Migration compatibility and rollback

**Every migration must work with the release before it.** During a rollout the old code keeps
answering against the new schema for several minutes, because the owner check runs in between. If
the deploy stops there, it does so until the next successful run. Then the API drains for two to three
minutes, and the old revision may run briefly beside the new one. A change that the previous
release cannot live with goes in two releases, or in a migration marked
`-- tonyai:forward-only`, after which an image rollback is refused and recovery is a fixed
release.

1. Before a release with migrations, keep the previous qualified digests, the migration list, the
   enabled secret references and a recent backup. Record the compatibility decision for **each
   migration**.
2. CI replays the whole chain on a fresh database and compares it with the Prisma schema. A
   separate read-only catalogue check verifies the raw unique index (`NULLS NOT DISTINCT` and
   its voided predicate) before either an empty diff or the exact known `DROP INDEX`
   representation can pass; the DROP is never executed. The diff cannot see RLS policies,
   grants, CHECK constraints or triggers: `rls-probe` and `test:int` guard those. None of this
   proves that the old binary works on the new schema. When in doubt, run the previous image
   against the migrated chain on an isolated database.
3. If the old binary fails there, plan a maintenance window and a forward fix. An image rollback
   never restores a database.
4. QA rolls back through [runbook 11](11-qa-hosted.md#on-demand-rollback). An owner rollback
   uses [runbook 05](05-rotation.md#roll-back-images): compatible digests, current credentials, a
   new revision ID, and an explicit cleanup hold and sweep interval. Never clear a hold before
   runbook 04's report review. Repeat readiness and one signed-in journey afterwards.

**A journey that needs no factor.** To prove the record lifecycle on an environment without
figures: as author create a **Water** entry (it is invoice-tracked), expect `201` and a snapshot
with `reasonCode: "no_emission_factor"`, attach evidence and submit; as a different super_admin
review and approve; then download the PDF, XLSX and CSV. Water is Scope 3, so it is absent from
the Scope 1/2 ledger, totals and CSV, and the PDF and XLSX disclose Scope 3 as "Not covered".
Never show it as a zero and never insert a snapshot to fill the display. Approval of one's own
record, submission by a non-author and foreign-tenant IDs must be refused. A response with
`code: "placeholder_refused"` means a placeholder release is loaded, which is a finding.

Resource contracts: [Container Apps jobs](https://learn.microsoft.com/en-us/azure/templates/microsoft.app/2025-01-01/jobs),
[log alerts](https://learn.microsoft.com/en-us/azure/templates/microsoft.insights/2023-12-01/scheduledqueryrules),
[console log schema](https://learn.microsoft.com/en-us/azure/azure-monitor/reference/tables/containerappconsolelogs).

### LP4-05 runtime limits and maintenance rollouts

API quotas and admission are process-local. Keep the API at one serving replica;
never scale out or reactivate an old revision while a replacement may be live.
Use `deploy_apps.py`: it creates the reviewed plan, deactivates outgoing API
revisions, waits for their replicas to disappear, applies, waits for the rollover
to finish and verifies the candidate. Owner-run first creation requires a successful app inventory proving
the API is absent; a failed lookup alone never permits apply. This intentionally creates a maintenance interval. A failed drain or
apply needs operator inspection; automatic reactivation could overlap a candidate
whose apply acknowledgment was lost. An already active target (same-release
retry or web-only change) is left active if no other revision has replicas. If
the target already exists but is inactive, the tool refuses: inspect both
revision and replica lists, confirm no overlap, and explicitly recover the
reviewed target before retrying. Rollback to an existing inactive revision also
requires this owner recovery; do not assume a no-op Terraform apply activates it.

**The drain shortens an overlap; it does not prevent one.** In Single mode Azure
keeps traffic on the newest existing revision until the new one is ready, even a
deactivated one. On `r004` (2026-11-01) it restarted the drained `r003`: both
containers started at 23:38:07 UTC, traffic moved at 23:38:18, and `r003` stopped
at about 23:38:49. Treat every release as one that may run briefly beside its
predecessor, including across a migration. The tool waits for this rollover before
verifying, and fails without retrying if an outgoing revision stays live.

`release.runtime_limits` accepts registered integer settings only. See the runtime table in
[`docs/api/bounded-access.md`](../../docs/api/bounded-access.md) ("Runtime enforcement") and `infra/config/runtime-limits.json`. Recheck API startup and
actual ingress with spoofed `X-Forwarded-For`, quota refusal and `Retry-After`
after deployment. Azure proxy mode is valid only while the Node target port is
reachable exclusively through trusted ingress. Readiness probes are exempt from
user quotas. Restart clears counters. No setting here is a throughput claim;
LP5-03 owns load and recovery qualification.

Runtime rollout corrections: the interactive path saves and shows the plan and
asks for confirmation before deactivating any API revision. A declined plan
leaves the API serving. Revision inventory includes inactive revisions (`--all`),
and their replicas must be absent before replacement. The narrow deactivation
step is the deployment tool's exception to Terraform-only writes; never manually
activate a revision. Recovery uses a new manifest with a fresh `release_id`.

The API has a 120-second default termination grace, derived from
`SHUTDOWN_GRACE_MS`; it must exceed the larger bulk/PDF deadline by 50 seconds (15 seconds for the last row, 30 for finalization attempts, 5 for close).
New admission stops before waiting for settled work and destroying providers.
Drain polling allows the configured grace plus 30 seconds. Cloud command latency
can extend the polling duration; a failed apply/drain leaves maintenance visible.
Persistent database failure can still prevent final bookkeeping.

Before rollout, re-store any runtime URL carrying `connection_limit` or
`pool_timeout` without those parameters and verify the selected secret version
with runbook 05. Secret verification rejects URL pool parameters; the runtime
also overrides valid legacy values from environment budgets, preventing a
conflicting old pool setting from blocking boot after drain. CI is not granted
secret-value read access. Malformed/duplicate URL parameters remain invalid.
