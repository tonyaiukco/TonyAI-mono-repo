# Qualify a restricted production release

**Completed** for production's opening. The checks stay for building a new production environment.
Two parts serve today's production: [containing an incident](#contain-an-incident) and the
[containment probes](#production-only-containment-checks), which were waived for the opening and
have not been run there.

## Contain an incident

There is no image rollback helper for production. To stop access while a fix is prepared:

1. Restrict ingress of both production apps to the operator's address in the Azure portal, and
   verify the refusal on the generated and the custom hosts from another address.
2. Turn off email login in production's Supabase project. Restricting the apps does not protect
   direct access to Supabase.
3. End the sessions of the affected accounts, or of everyone, in Supabase Auth. Turning off email
   login stops new sign-ins only. An access token already issued keeps working against Supabase
   for up to one hour. If a key or a secret leaked, rotate it ([runbook 05](05-rotation.md)).
4. Stop dispatch and retries, then inspect sessions, queued sends and production writes. Keep
   secrets, receipts and logs intact.
5. Fix forward. Never reinitialise production, replay or redirect to QA, or reuse QA's
   credentials. Do not run `supabase_setup.py --reconcile-auth-only` while access is stopped: its
   policy turns email login on again.

[Deploy Production](17-production-deploy.md#what-the-run-checks) refuses apps that are restricted by
address, and it checks this after the approval. To keep the faulty release closed for as long as
possible: start the run, wait for the approval prompt, lift the restriction, approve at once, and
verify the new release. Turn email login back on last. Reopening is the owner's decision.

## Scope and handling

For the [approved first copy](14-production-release.md#first-copy-of-the-accepted-qa-release),
use the bound DNS and Auth checks below. The owner waived the rehearsals,
synthetic production probes, restore drill, monitoring and general
qualification checklist for that release. Keep the independent full copy
readback and the separate opening approval.

Follow [the owner release boundary](14-production-release.md). Every provider read,
change, paid operation, repeat and cleanup requires its own owner approval.
Keep inputs and receipts in the private production directory with mode 0600.
Use a separate directory for each rehearsal. Never log a token, Authorization
header, connection string, raw management response, confirmation URL or email.
Synthetic tests validate the gates locally. They cannot certify a live deployment.

Restrict the entire production Auth project during the copy. Retain the
production project's signing keys and source account restrictions. Keep
QA unchanged and treat any uncertain transition as possible exposure.
By owner decision, all QA accounts with their existing passwords and all
`platform_staff` rows transfer unchanged.

## Disposable provider check

`test_restricted_provider` runs the pinned GoTrue version with signup disabled against an isolated
SMTP sink. It proves that a disabled email provider refuses every sign-in and mail flow, and that
enabling it restores password login and one explicit recovery. It cannot prove managed settings,
propagation or revocation of existing sessions: verify those on the live project.

## DNS, managed certificates and origins

1. Before changes, capture authoritative DNS for the QA pair, their ownership
   records, mail records and Google Workspace MX. Preserve the zone's old values
   and TTLs privately. Verify that the production names are unused or stop.
   Obtain approval for each new record. Use DNS-only CNAMEs from `app.tonyai.io`
   to `tonyaiprod-production-web.<default_domain>` and from `api.tonyai.io` to
   `tonyaiprod-production-api.<default_domain>`. Copy the verified ACA
   custom-domain verification ID into each corresponding `asuid.<host>` TXT.
   Inspect authoritative answers and compare both targets with the production
   foundation. Read the actual DNS answers again after propagation.
2. Call `production_qualification.require_dns` at each stage. Use separate web
   and API records with the fields in `infra/tests/test_production_qualification.py`
   function `records`. Replace synthetic values with direct readbacks.
   `ownership` requires no binding. After the restricted application bind,
   `disabled` requires both bindings Disabled. Request the two managed
   certificates using production TXT validation. Check inherited CAA and
   ensure issuance by `digicert.com` is permitted. Production allows two
   hours for creation. While the approved apply is Pending, obtain separate
   approval for each ARM GET in a second private terminal. Use the verified
   production subscription and resource group with the resource path
   `Microsoft.App/managedEnvironments/tonyaiprod-production-env/managedCertificates/tonyaiprod-production-<kind>-cert`
   and API version `2025-01-01` for each of `web` and `api`. Verify the ID,
   subject and TXT validation method. Read `properties.validationToken`
   during issuance. Waiting for a final Terraform output can prevent
   issuance. Publish the approved TXT at `_dnsauth.app` or `_dnsauth.api`
   in the parent zone and verify it authoritatively. Retain those records
   for renewal. Compare the token to `dns_contract.hosts[kind].dnsauth.value`
   when available. At `certificates` and `bound` record the reviewed
   `validation_token` and the observed authoritative value `dnsauth_txt`
   per host. Both fields must be present and equal. Pin the complete
   `dns_authorities` list of authoritative servers in the independent
   release review. A changed certificate token in plan drift names the
   host and forces a fresh nonrecursive `dig` query on every reviewed
   server. Approve each read. Require an authoritative answer containing
   exactly the current token. Stop on missing token, conflicting DNS or
   unsupported validation. Keep routing CNAME and asuid records intact. QA keeps its
   CNAME validation. After apply, authorize both live certificate reads.
   The helper records `applied-certificates` only if both are Succeeded.
   Check `certificates` before allowing the TLS stage. Keep generated and custom
   endpoints restricted to approved testing throughout. If issuance or
   monitoring requires wider access, stop for review.

   If either certificate remains Pending, keep access restricted and
   authorize fresh reads before any retry. If a tracked certificate ends
   Failed, preserve state and the failure evidence. With separate approvals,
   compare the tracked ID with ARM, confirm no traffic or active bindings
   depend on it, and correct verified DNS, CAA or ownership problems.
   Recheck provisioning. Once both succeed, review a fresh certificate
   stage plan and authorize a separate apply and readback. If replacement
   is required, stop for an owner decision on a narrowly scoped recovery
   stage. Do not remove it from state, manually delete it or bypass the
   replacement refusal. Runbook 14 covers untracked failed resources.
3. For `bound`, verify SniEnabled on both apps, each certificate resource ID,
   the served hostname and trust chain, expiry and managed renewal. Check HTTP
   redirects preserve the intended HTTPS hostname. Reject partial results.
   Outside the reviewed IP list verify denial through all four names.
   Verify unchanged QA and mail DNS before continuing.
4. Save the verified bound records as `certified-dns.json` and record their
   canonical `production_authority.digest` as `certified_dns_sha256` and the
   independently verified TXT value as `verification_id` in `release-review.json`.
   Run `python3 infra/scripts/production_qualification_auth.py` from the root in
   the private owner terminal. After owner checks, each Auth read and the
   optional redirect and email-provider PATCH has a separate challenge. A failed or lost reply
   requires a fresh read before retry. Unrelated drift stops the command.
5. Read public Auth settings, signing ID, JWKS and provider issuer independently.
   Compare the browser API base `https://api.tonyai.io/api/v1`, Supabase project,
   API issuer and authenticated audience, web URL and CORS list. Keep only
   the public and generated production web origins and the managed login and
   confirmation redirects. Test QA token and Origin refusal, registration and
   public signup denial, direct Auth containment and alternate host restrictions.
   Never store the full management response. Retain only the managed policy
   fields, unused provider flags and redacted check outcomes.
6. On failure keep ingress restricted, stop delivery and preserve the current
   state. With separate approvals revert Auth to the verified generated-only
   policy and verify it, remove the production CNAMEs or restore their exact
   former values, then reconcile bindings and certificates with the owner.
   Preserve verification records until release of the names is safe.
   Never route production to QA or delete the environment.

## Sender and availability

- Obtain owner selection of a dedicated sending subdomain under tonyai.io.
  Reserve the QA, app, API and root names. Provision a distinct Entra
  registration and principal and ACS Email in Europe through the reviewed mail
  stage. Verify the assignment is scoped only to this Communication Service.
  Enter the production SMTP credential directly into the production vault.
  Use its enabled pinned version, API identity only, and compare the resulting
  Key Vault URI. Never place a password in Terraform inputs.
- Publish only the provider-issued ownership, SPF and two DKIM records at
  the new sender names. Check existing SPF before merging any sender
  authorization. Verify one SPF policy, both DKIM selectors, DMARC alignment
  and the verified linked domain and sender. Confirm QA and Workspace DNS
  are identical to the original readback. Configure smtp.azurecomm.net on
  port 587 with mandatory STARTTLS and the dedicated production SMTP user.
  Leave unrelated Auth email flows disabled.
- With approval for each send, use only owner-controlled synthetic recipients.
  Check invitation and password recovery in the inbox, sender identity and
  passing SPF/DKIM/DMARC. Inspect each URL in memory with `inspect_link`.
  An invitation has a token fragment at `/invitation`. Recovery uses
  `/auth/confirm` with type recovery. Verify one successful use, then denial
  of reuse. Record only the returned origin and path. Quarantine unexpected
  delivery immediately.
- At `monitored`, use the allowed operator address to verify API health,
  readiness, web login and an authenticated smoke test. Enter `operator_checks`
  in monitoring with `api` and `web`, each containing its exact `url` and
  observed `status` of 200. Test operator receipt of the API 5xx, restart
  and storage alerts. Leave public availability `tests` out of this record.
- Only after `open`, seek independent cost approval for `availability`.
  Periodic `/login` probes can keep the scale-to-zero web replica warm.
  Production checks for at least 14 days of certificate lifetime.
  QA keeps its seven-day setting. Confirm three configured locations
  every 900 seconds, SSL, alert routing
  and observed controlled alerts for both `/login` and `/api/v1/health`.
  Use the `tests` shape from the qualification fixture. Require the applied
  stage receipt and reviewed results. On failure
  restrict access and follow runbook 14 containment. Preserve QA monitoring.
- Proposed cost controls at `monitored` are a resource-group
  `Microsoft.Consumption/budgets` monthly budget with actual and forecast
  notifications to the operator action group, plus a Log Analytics daily
  ingestion cap. Confirm the owner-selected amounts, thresholds, recipient
  and loss of diagnostic coverage on cap exhaustion before implementation.
  A budget notification cannot enforce a spending ceiling.

## Production-only containment checks

Only after the sealed transfer, verify all six results of
`infra/scripts/hosted_no_demo_check.sql` are zero and PASS. Keep ingress
restricted. Never aim the local seed or loopback RLS suite at a hosted project.

1. Prepare `probe-plan.json` in the private production directory. Use the
   `plan` function in `infra/tests/test_production_probe.py` as a schema.
   Bind `target` to the production project_ref, accepted source_sha and
   sealed manifest_sha256. Reserve a new UUIDv4 run and distinct random
   fixture IDs. Set one tenant's `role` to `standard_user` and the other's
   to `super_admin`. Verify actual grants. Pin `object_checks` by bucket to
   positive `size` and the lowercase `sha256` of reviewed synthetic bytes.
   The helper performs positive owner downloads before denial probes.
   Before writing any fixture, run
   `python3 infra/scripts/production_probe.py --absence-sql` locally. Run
   its one SELECT in the verified production SQL Editor after approval.
   Require every count zero and save the returned row as `before`.
2. Use reviewed, individually approved, audited fixture operations. Prepare
   two synthetic organisations, each with two independent companies and one
   active, accepted user granted only the allowed company. Use a standard user
   in one and a super admin in the other. Ensure required notices are accepted.
   Prepare an additional synthetic user. Only after the original readback,
   use a separately approved administrator-generated recovery link for each
   new synthetic identity. Verify it privately to obtain a short-lived
   session with public email login still disabled. Retain the third session
   privately across account disable. Stop if the reviewed provider cannot
   do this without sending email. Never target a copied account. If the
   supported lifecycle cannot create or clean up the exact inventory, stop.
3. Create a small synthetic object in each private bucket at the path returned
   by `production_probe.fixture_inventory`. Read back successful owner downloads
   and verify the bytes. Independently inventory IDs, grants and paths into
   `created`. Record each write and its audit entry. Confirm the plan's
   predicates and bind its digest as `probe_sha256` in `release-review.json`.
4. Run `python3 infra/scripts/production_probe.py`. Enter only the public
   browser key and three synthetic session tokens at hidden prompts. After
   owner verification each GET requires approval. Expect two PostgREST
   single-company results, six API reads including four scoped denials,
   eight authenticated Storage denials and an account-disabled refusal.
   Wrong codes, empty positive controls, redirection or a stale JWT stop
   the check. The command never creates or deletes data.
5. On success or interruption reconcile every fixture. Verify all four objects
   still exist before cleanup to exclude false denials. Remove only the exact
   recorded objects and synthetic accounts, grants, memberships and companies
   through separately approved audited operations. Revoke the fixture
   sessions, discard credentials and links and verify no session, refresh
   token or one-time token remains. Verify absence through
   both Storage and the same SQL query. Preserve all audit entries, including
   those for setup and cleanup. Recheck baseline rows and objects separately
   from the new audited events. Stop on extra activity or remaining fixtures.
   Append a `cleanup` record to the evidence copy of `probe-<run>.json`.
   Include remaining ID and object lists and the
   digest of the independently reconciled removed inventory. Separately
   reconcile each retained setup and cleanup audit against the reviewed
   operations. Pin their complete projected rows for the two reserved
   tenant IDs as `cleanup.retained_audit_sha256` using the canonical digest
   of the list sorted by audit ID. The opening readback verifies these rows
   and the two issued IDs exactly before comparing the original snapshot.
   Any orphan, unrelated change or missing audit stops the release. Repeat the
   no-demo query before requesting customer access.

## Live reads and owner evidence

Before capture save the redacted closed origins as `restricted-origins.json`
and bind `restricted_auth` to that document for this project and candidate.
Pin the canonical configuration digests for both states as described below.
After verified TLS use `approved_operation=restrict-auth` and the transition
helper. It accepts only the reviewed generated or bound policy and writes
the two bound redirect fields and `external_email_enabled=false`. Confirm
both readbacks. Recheck on capture, import, resume and verification. Keep
the target free of other sessions or ways to issue credentials.

For both opening actions obtain approval for each provider read.

- Read the terminal transfer receipt and compare its identity, proof and
  original ban digest with the sealed local reconciliation. Reload the
  reviewed probe plan and original receipt and recompute the inventory
  digest. Query fixture absence and `hosted_no_demo_check.sql` through the
  owner database connection. Typed cleanup counts cannot replace those reads.
- Run the public key negative and positive controls. Read
  `/auth/v1/settings` again, require signup disabled, email disabled and all
  other providers off, and compare the complete response with
  `origins.public`. Read `/auth/v1/.well-known/jwks.json`, validate the
  signing key ID and compare the full key list with `origins.jwks`.
- Enter a management token only at the hidden prompt for the separate
  `GET /v1/projects/<ref>/config/auth`. Check the managed lifecycle policy
  and generated and custom origins, then compare every reviewed field in
  `origins.managed`. Independently pin `auth_config_sha256` in the review
  using `production_evidence.auth_config_digest`. Its projection includes
  `disable_signup`, `smtp_host`, `smtp_port`, `smtp_admin_email`,
  `smtp_sender_name`, `smtp_user`, `hook_send_email_enabled`,
  `hook_send_email_uri` and every `external_*` or `hook_*` field ending in
  `_enabled` or `_uri`. Never persist the raw response or include tokens,
  passwords, hook secrets or provider credentials in the reviewed data.
  Require the Send Email Hook disabled with no URI. Pin the reviewed SMTP
  values and unused provider flags even when unset. Derive
  `open_auth_config_sha256` from the same settings with only
  `external_email_enabled=true`. Verify managed and public responses after
  the switch, including the unchanged redirects, issuer, signing key,
  public signup prohibition and all other providers remaining disabled.
  QA continues to use the original enabled email policy.
- Complete all other gates before opening ingress. The final step of the
  approved open apply enables email login once. Each Auth readback retry
  asks again for the browser key and approvals. If the opening PATCH reply
  is lost, check the management policy. If email login is on and there is
  no incident, leave Auth as found and rerun the same approved
  `apply --stage open` once. With a matching `opening-patch-sent.json` and
  no `api_recovery` in the review, the rerun only re-verifies Auth, the live
  pair and the receipt and writes `production-release.json` and
  `applied-open.json`. It sends no PATCH, reads no archive and requires no
  drain. Stop on a mismatch or unknown outcome.
- Close Auth only to contain a real incident. Restrict ingress, disable
  email login and inspect sessions, queued sends and production writes.
  Recovery after containment requires a separate owner decision.

Owner-attested evidence includes DNS and TLS observations, inbox results,
alert delivery, three-location availability, recovery measurements, legal
clearance, identity checks and historical results. These observations are
not repeated by the command. The post-import owner receipt is rechecked
against the reconciliation as described in [runbook 14](14-production-release.md).

In addition to grouped proofs, bind each asserted true field in the checked
documents to its own private `proof-check-SCOPE-PATH.json`. Use the runbook
14 envelope. Set the gate and matching review key to `check-SCOPE-PATH`,
pin the file's exact SHA-256 and set the subject to the canonical digest of
the entire document. Include the candidate digest, project reference and
nonempty redacted evidence. Use `production_evidence.attestations` to list
the names without printing the documents. Join nested keys with hyphens.
For example, `check-qualification-monitoring-api_5xx_alert` binds the full
qualification document.

| Document | Scope |
| --- | --- |
| `dns-STAGE.json` for bind, certificates, tls or monitored | `dns-STAGE` |
| `smtp.json`, `probe-plan.json`, `qualification.json` | Corresponding filename without extension |
| `availability-results.json` | `availability` |

## Silent transfer and delivery

Keep the API drained and both apps restricted through independent verification.
Confirm no runtime sessions, running dispatch, retry workers, Auth sync, cleanup
jobs or verification jobs. Stop on pending or failed membership notices,
open invitations (even expired ones), unsettled Auth sync or cleanup work.
Resolve these at source with independent authorization. Keep original sent
records and terminal issuances. Never drain a queue by sending customer mail.

In an isolated rehearsal count connections and completed messages separately.
Use a working synthetic recipient as a delivery control. Require zero attempts
and zero messages during import, same-receipt resume and opening. The provider
fixture loses a commit acknowledgement, reconciles without a second write,
and proves silence before and after the switch. An explicitly requested new
recovery must arrive once. Exercise a fresh single-use link and reject replay
and old QA links. Bind the results, writer pauses and live pre-opening
observations to qualification. Keep any historical hook experiment outside
release authority.

After verification and opening approval restore normal delivery only for new
eligible requests. Independently check no automatic sends on the actual
opening before testing controlled mail. Stop and contain on any unexpected
attempt, missing evidence, failed delivery control or change to QA.

## Recovery, opening and rollback

- Before transfer prove legal clearance, provider paperwork and restoration
  in rehearsal. For qualification restore production backups to an approved
  isolated project distinct from QA and production. Disable delivery and use
  independent credentials. Compare database and Auth integrity, object names,
  metadata and downloaded bytes, and configuration against the sealed evidence.
  Measure the interval of lost writes and elapsed recovery time in seconds.
  Compare both against the approved RPO and RTO. Never test recovery in place.
- Assemble the release-bound qualification record using `fixture` in
  `infra/tests/test_production_qualification.py` as a field reference.
  Each predicate needs private evidence from this candidate. Never promote
  a synthetic record. Verify the source, manifest, live environment, signing
  key and images against their independent approved records. Require the
  post-load and post-cleanup reports, completed transfer receipt and explicit
  disposition of every QA test account. A failed check keeps access closed.
  `require_qualification` also requires a separate customer opening decision.
  Passing this local check makes no cloud change.
- On the first failed release keep both origins restricted, retain evidence and
  [contain the incident](#contain-an-incident).
