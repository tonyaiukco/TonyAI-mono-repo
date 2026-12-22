# Qualify a restricted production release

Follow [the owner release boundary](14-production-release.md). Every provider read,
change, paid operation, repeat and cleanup requires its own owner approval.
Keep inputs and receipts in the private production directory with mode 0600.
Use a separate directory for each rehearsal. Never log a token, Authorization
header, connection string, raw management response, confirmation URL or email.
Synthetic tests validate the gates locally. They cannot certify a live deployment.

**Blocked pending hosted mail protection.** The command unconditionally
refuses capture, import, resume, copy verification, opening and activation
before provider access. No local rehearsal, flag or artifact can clear this
stop. The checks below describe the required process once a hosted design
and its enforcement have been separately approved and implemented.

## Disposable provider check

`test_restricted_provider` runs GoTrue v2.197.0 with signup disabled, no
Send Email Hook and an isolated SMTP sink. With the target email provider
disabled, direct password, signup, OTP, magic link, recovery and resend
requests failed. The test observed no session, refresh token, one-time token,
flow state or SMTP connection. With email enabled on the same synthetic
database and signup still disabled, password login succeeded and an explicit
recovery reached the sink once. The source kept its normal email setting.

This test uses separate processes. It cannot prove managed settings, an
in-place hosted transition, propagation to every instance or revocation of
existing sessions. Verify the actual provider version, clean destination,
managed and public policy and restricted access before any copy.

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
   optional URL-only PATCH has a separate challenge. A failed or lost reply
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
  stage receipt and reviewed results before any activation. On failure
  maintain holds and follow runbook 14 containment. Preserve QA monitoring.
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
   Prepare an additional synthetic user and retain its unexpired session
   privately across account disable. Never change a copied account. If the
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
   through separately approved audited operations. Verify absence through
   both Storage and the same SQL query. Preserve all audit entries, including
   those for setup and cleanup. Recheck baseline rows and objects separately
   from the new audited events. Stop on extra activity or remaining fixtures.
   Append a `cleanup` record to the evidence copy of `probe-<run>.json`.
   Include remaining ID and object lists and the
   digest of the independently reconciled removed inventory. Repeat the
   no-demo query before requesting customer access.

## Live reads and owner evidence

Once hosted suppression is enforced, both `open` actions and **each**
activation run the following checks. Obtain approval for each provider read.

- Read the terminal transfer receipt and compare its identity, proof and
  original ban digest with the sealed local reconciliation. Reload the
  reviewed probe plan and original receipt and recompute the inventory
  digest. Query fixture absence and `hosted_no_demo_check.sql` through the
  owner database connection. Typed cleanup counts cannot replace those reads.
- Run the public key negative and positive controls. Read
  `/auth/v1/settings` again, require signup disabled, email enabled and all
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
  The reviewed configuration must have `hook_send_email_enabled` equal
  to the boolean true. Matching configuration alone cannot prove delivery
  suppression or enable any blocked command.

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
| `activation.json` | `activation-` followed by the canonical digest of this individual decision |

Each of the six individual activation claims below needs a separate proof.
A decision for a different user or a prior candidate cannot be reused.

## Hosted HOLD verification

Before opening repeat the isolated HOLD tests on the exact hosted GoTrue
version under separate approvals. Use only synthetic controlled addresses.
Check password, recovery, OTP, magic link, resend and invite generation.
Require denial on verification (400 or 403), zero outgoing messages and
no session. Exercise disable, enable, sync retry, invitation handoff and
concurrent owner activation. Check the ordinary profile audit trail and
verify that only a separately approved owner transaction releases a hold.
A failed test or inability to prove mail suppression blocks opening.

**Known blocker before transfer.** On the isolated v2.197.0 fixture, HOLD
alone allowed all four public mail requests (OTP, magic link, recovery and
resend) to reach the SMTP sink. Verification still refused sign-in. Use a
fresh controlled identity per route and test before generating a link.
A previous request can rate-limit the test and hide delivery. A rate limit,
unavailable SMTP server or expired link cannot prove suppression.

The isolated v2.197.0 denial hook produced the following public responses.
Each row used its own synthetic held account. The existing-account request
and the unknown-address control each left the complete `auth.users`,
`auth.one_time_tokens`, `auth.flow_state`, `auth.identities` and
`auth.audit_log_entries` snapshots unchanged. Compare before and after
each request, before exercising any separate admin link generation.

| Request | Held address | Unknown address |
| --- | --- | --- |
| `/otp` with account creation disabled | 403 | 422 |
| `/magiclink` | 403 | 422 |
| `/recover` | 403 | 200 |
| `/resend` for signup | 403 | 200 |

The isolated comparison also uses a loopback HTTP server that refuses both
requests before lookup. Use separate fresh held and unknown addresses for
that server and for the original endpoint. The local refusal returns the same
403, bytes and headers. Direct responses differ in body and headers even
while the local refusal works. Check cookie and redirect absence, retry and
quota headers, and elapsed time. These individual observations cannot
establish timing equivalence or provider quota behavior over time.

For the pinned disposable hook, permission loss and timeout return a 500
with a hook URI in the message. A raised PostgreSQL exception exposes its
code and message. Malformed output returns a JSON decoding error. Never
include user data or credentials in a hook error. A successful discard
changes both the recovery timestamp and one-time token state without SMTP.
Reject each of these configurations independently.

The response differences can disclose whether an account exists. This
denial hook is unsuitable for hosted use. Require indistinguishable
public responses as well as zero outgoing mail and unchanged Auth state.
The test-only hook leaves the application's admin-generated recovery
path available after activation.
No hosted hook or migration is included. Require separately reviewed,
owner-approved protection and proof on the actual target before any copy.
Check zero deliveries with a working positive control, verify no new
session and confirm controlled recovery after individual activation.
Do not use a local hook result as evidence of hosted protection.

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
- On the first failed release keep both origins restricted and retain evidence.
  For later rollbacks use `require_rollback` only after separate approval.
  Verify the previous production release receipt, project, source, registry,
  web/API digests and credential compatibility. Require the same verified
  schema and intact data. Restore both images together, then requalify under
  restricted access. A database or file incident requires a reviewed forward
  fix or isolated recovery. Never reset data, repeat the QA import, redirect
  to QA or reuse QA credentials.

## Activate one copied customer after opening

Opening the endpoints does not automatically unban imported accounts. Do not
run bulk activation or send mail as part of this step. During the approved
retention window, reconcile the completed opening and transfer receipts and
authenticate the original encrypted snapshot against its sealed manifest.
If the snapshot is unavailable or expired, keep the hold and obtain a
separately reviewed recovery decision.

1. Confirm the individual request and current identity through a fresh,
   independent channel. Verify refusal of QA tokens, old links and passwords
   with controlled synthetic checks. Never collect a customer's password.
   Confirm no copied credentials or sessions and no pending lifecycle work.
2. Prepare one private request with `user_id`, a target containing the
   production project_ref, source_sha and manifest_sha256, and the digest of
   the original successful qualification record as `qualification_sha256`.
   Require evidence for `opening_completed`, `credentials_excluded`,
   `qa_session_denied`, `old_links_denied`, `fresh_identity_confirmed` and
   `sealed_source_verified`. Bind the canonical digest of this request as
   `activation_sha256` in the owner review. The digest cannot authorize a write.
3. Use the verified production-only SQL adapter with
   `production_qualification_activation.activate`. The separately approved
   transaction acquires the Auth sync advisory lock in its own statement
   under READ COMMITTED, then locks the rows before comparing the held user,
   full profile, identity, memberships and grants to the protected snapshot.
   Contention requires a stop and fresh review. Existing bans, unconfirmed or disabled
   accounts, removed or pending memberships, archived or offboarded
   organisations, staff identities and outstanding authorizations block
   activation. It restores only the original, already expired or absent ban
   and appends one immutable audit event. It never sets a password.
4. Approve the independent readback of that single hold and audit result.
   On an interrupted reply, reconcile the audit digest and actual state
   before another decision. Never use a retry to override a restriction.
   Any subsequent production recovery message requires separate approval.

## D-05 independent observation protocol

**Stop before data transfer or access.** No provider policy has been
demonstrated to deny every direct public mail action before lookup while
retaining eligible password login, refresh, logout, user read, password
update and single-use verification. The [Send Email Hook](https://supabase.com/docs/guides/auth/auth-hooks/send-email-hook)
replaces delivery. It cannot normalize a request that never reaches it.
[Database network restrictions](https://supabase.com/docs/guides/platform/network-restrictions)
do not isolate the Auth HTTPS endpoint. Browser, SSR and proxy callers use
the exposed project URL and public key. DNS, CORS, UI hiding and an
application wrapper cannot establish direct denial. A successful discard
can still advance recovery time and issue a one-time token. A server-only
design requires separate proof of upstream isolation and separate review.

1. Require separate owner approval for **each** read, change, send, retry,
   cleanup, Docker change and cost. Begin with fresh effective access review.
   Reconcile the deployed Auth build, custom, generated and original hosts,
   all usable keys including legacy keys, application images, policy,
   sender and credential versions. Inspect settings after domain binding.
   Allow only specific grants and bodies. Check password update notifications,
   email changes and admin isolation. Never forward arbitrary privileged calls.
2. Require an independently enforced ingress boundary and egress containment
   during failures. Inspect the effective hook URI, definition digest, owner,
   grants, invoker rights, fixed search path and non-exposed schema. Only the
   Auth role needs usage and execution. Reject unknown actions. A hook may
   never log payloads or tokens. A missing or disabled hook can restore
   ordinary sending. Do not disable target protections to exercise controls.
3. Follow [the synthetic inventory](15-production-relational.md#d-05-synthetic-inventory)
   in isolation first. For a separately authorized lifecycle observe one
   audited release of the intended UUID, no implicit send, then a fresh
   authorized reset, exactly one authenticated production message and origin,
   one successful verification, password setup and login. Reject replay,
   old links and QA access. Verify a second held account remains unchanged.
   The live activation command stays blocked.
4. Inspect source records independently. Reconcile readbacks before, after
   and at review, and again before any future admission. Revoke the review
   on drift, uncertain versions, changed controls or lost visibility. Keep
   the existing positive invitation and recovery receipts separate.
5. On any doubt keep ingress and dispatch closed. Quarantine uncertain jobs,
   preserve redacted evidence and seek separate authorization for containment
   and rollback to a verified closed configuration. Never replay, remove the
   denial hook as a fallback, erase history or modify QA. For example, a
   synthetic post-batch control with zero receipts must stop at
   `Broken transport control.` No retry, cleanup, provider read or opening
   follows from that result.

### Application blockers

- PasswordResetController returns 202 after client quota. PasswordResetService
  queues only the address and checks HOLD when the worker runs. A request
  predating activation can claim cooldown and audit afterward. Check exact
  normalized email, UUID, regular or exceptional bootstrap eligibility,
  profile and sync state before any claim, mint and dispatch. Preserve
  AuthAdminService.isHeld sentinel semantics for sync. It misses ordinary
  bans and token generation can precede mismatch detection.
- UserLifecycleService invite and resend via AccessAdminService, registration,
  OnboardingOperator, OrganisationCreationService and StaffOrganisationsService
  reach InvitationDeliveryService. An existing identity can receive mail while
  disabled. A lost generation update can still be followed by MailService.
  InvitationAcceptanceService.open can mint separately. Check audience, expiry,
  generation, membership and tenant throughout. UsersQuery exposes attempts,
  status, times and errors. Keep the entire production flow closed pending
  D-10 parity for create, resend, list, detail, acceptance, retry and outcomes.
  No shared contract change is authorized here.
- AccessAdminService and UserLifecycleService also reach MembershipNoticeService.
  Pending or failed work can send through MailService independently of Auth.
  Deny notices including retries. Only individually eligible recovery and
  invitation delivery may be considered.
- Require ordering across replicas for disable, enable, sync retry, activation,
  mint and dispatch. An eligibility generation and fenced lease need separate
  design review. Drain or invalidate earlier work. Two checks leave a race.
  Never lock an Auth row over an operation needing it. Reconcile ambiguous
  outcomes and prove revocation before any authorized retry.

### Local experiment coverage

The mediated side was a local fixed-403 stub; it says nothing about a real mediator.

The disposable GoTrue suite exercises permission loss, a raised error,
timeout and malformed output. In addition to a control without a hook,
separate GoTrue processes share one isolated database and loopback SMTP
sink. Each request uses a fresh synthetic held account.

| Local experiment | Observed result |
| --- | --- |
| Enabled hook, then a process with the same installed hook disabled | The enabled process returned 403. The disabled process returned 200, issued a recovery token and completed SMTP delivery. A final disabled control repeated the send. |
| Misdirected URI | A different function returned its own distinct 403 message. No Auth change or SMTP connection occurred. |
| Unexpected action | GoTrue rejected an unknown resend type with 400. A separate recovery request reached a SQL wrapper that substituted an unknown action before invoking the denial function. The response was 403 with no Auth change or SMTP connection. |
| Sender fallback | A raised hook error returned 500 with no Auth change or SMTP connection between working delivery controls. |
| Function drift | Replacing the enabled function at the same URI with a success response produced 200 and issued a recovery token without SMTP activity. |

The action substitution is synthetic. The provider did not generate a
future action itself. The local 250 ms follow-up cannot exclude delayed
delivery, retries or fallback in a hosted service. A disabled hook can
restore sending, and a silent sink can coexist with token issuance.
R-30 remains unconditional. These observations cannot authorize admission.

### Private observation format

`production_suppression.verify(path, pin, scope)` checks structural
consistency only. A return of `None` means the supplied values fit the v1
format and agree with its constraints. A fabricated report and an identical
replay can both pass. Neither constitutes evidence of suppression. The
checker cannot authenticate observations, count actual events, reconstruct
responses, measure elapsed times or establish cleanup. The three readback
slots compare against `digest(scope)`. Anyone knowing the scope can copy that
value without reading the provider. This check detects inconsistent fields
only. Actual provider readbacks, correlating source records and a one-use
owner ledger would require independent inspection outside this tool.

Use an exclusive new 0600 regular file up to 128 MiB in a private 0700
directory, with an absolute physical path without links. Pin SHA-256 of
exact UTF-8 JSON bytes separately. Use compact JSON (about 97–102 MiB
for the full v1 matrix). Indenting by two spaces produces about 161.8 MiB
and exceeds the 128 MiB limit. Version 1 uses purpose
`hosted-production-suppression`. Bind a fresh nonce, UTC expiry within
24 hours of start, source and helper commit IDs, matrix digest and the
non-secret SHA-256 bindings in `BINDINGS`. Use field-specific fingerprints
for body, headers and cookies. See `test_production_suppression.py` for
synthetic examples. Never retain addresses, personal identifiers, provider
bodies, links, tokens, secrets or secret-derived hashes.

### Hosted feasibility and the clean destination

Version 1 is a synthetic exercise. Its 2,495 batches require 1,143,402
fresh fixtures including timing pairs and 4,990 real control emails.
The 24-hour expiry window is infeasible under the provider and ACS limits
assumed for this exercise. There is no “not applicable” slot for an origin
or credential closed by policy. Background sync, dispatch races, retries
and notices have no observable HTTP status to supply. Do not fabricate
one or skip a batch. A v2 design requires an owner decision.

A hosted target lifecycle can occur only after a separately reviewed
R-30 admission change. Keep the live activation command closed.
Target-clean means that the destination still satisfies every pre-import
emptiness and reconciliation check in runbook 15, including the absence of
fixture-created Auth and application audit rows. Deleting synthetic users
cannot establish this if immutable history remains. Never delete audit
rows or exempt them from the checks. If a probe would leave such rows,
stop before creating the fixture. The isolated rehearsal cannot substitute
for target proof or satisfy [the release stop](14-production-release.md#d-05-release-boundary).

### Application counterexample mutations

The five tests in `apps/api/src/users/hosted-mail.spec.ts` document current
counterexamples. Invert them when D-05 or D-10 enforcement lands. The
disposable API mutation run changes one behavior at a time.

| Test | Mutation |
| --- | --- |
| Lookup and post-mint mismatch | Replace `auth_user_mismatch` with `auth_unavailable` after mint. |
| Pre-activation reset | Change the public response from 202 to 200. |
| Disable during mint | Return before the provider ban when disabling. |
| Disabled existing identity | Drop the existing-identity delivery exception. |
| Failed notice retry | Allow only pending notices to reach dispatch. |
