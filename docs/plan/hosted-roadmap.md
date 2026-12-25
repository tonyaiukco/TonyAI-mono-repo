# The hosted route: Supabase Cloud and Azure

QA and production run on two hosted services: the database, Auth and Storage on **Supabase
Cloud (Pro)**, the web and the API on **Azure Container Apps**. This document says what the
route is, the rules it keeps and what is still open. Status is in
[`STATUS.md`](../status/STATUS.md), procedures are in the
[runbooks](../../infra/README.md#runbooks) and each decision is in the
[decision index](../decisions/README.md). The dated preparation and execution record this file
used to hold is in git: `git show 4224974f:docs/plan/hosted-roadmap.md`.

## 1. What runs where

| | QA | Production |
|---|---|---|
| Web / API | `qa.tonyai.io` / `api.qa.tonyai.io` | `app.tonyai.io` / `api.tonyai.io` |
| Azure Container Apps | Sweden Central (`swedencentral`) | Sweden Central (`swedencentral`) |
| Resource group / state group | `tonyai-qatmp-apps` / `tonyai-qatmp-tfstate` | `tonyai-prod-apps` / `tonyai-prod-tfstate` |
| Name prefix, Terraform environment | `tonyaiqt`, `staging` | `tonyaiprod`, `production` |
| Supabase project | its own, Stockholm (`eu-north-1`) | its own, Stockholm (`eu-north-1`) |
| Mail | Azure Communication Services Email, Europe, `no-reply@tonyai.io` | the same service with its own identity and sending subdomain |
| Data | synthetic only | a one-time copy of QA's data, then its own |
| New release | every merge to `main` with green CI, `deploy-qa.yml` ([runbook 11](../../infra/runbooks/11-qa-hosted.md#automatic-deploy-on-merge)) | by hand, with an approval, `deploy-production.yml` ([runbook 17](../../infra/runbooks/17-production-deploy.md)) |
| Rollback | `rollback-qa.yml`, images only ([runbook 11](../../infra/runbooks/11-qa-hosted.md#on-demand-rollback)) | none on demand: revert on `main` and deploy again |

Claude Code orchestrates and plans, and Codex implements a task only when the owner hands it
over ([D-20261107-02](../decisions/log/2026-11.md#d-20261107-02)). Apart from the automatic QA
deploy, the owner runs or approves every live operation. A merged pull request or a passing
mock never authorizes an apply, a deploy or a deletion.

## 2. Architecture and rules

```
Users ──HTTPS──▶ ACA app: <prefix>-<environment>-web (Next.js, NEXT_PUBLIC_* baked at build)
                   │
                   ▼
                 ACA app: <prefix>-<environment>-api (NestJS, /api/v1)
                   ├─ Supavisor pooler (IPv4) ─▶ PostgreSQL 17   ┐
                   ├─ Supabase Auth (ES256, JWKS)                │ Supabase Cloud, Pro
                   ├─ Supabase Storage: evidence · import-sources ┘
                   │    · report-artifacts · company-logos (private)
                   └─ SMTP: ACS Email (smtp.azurecomm.net:587, STARTTLS)
```

These rules hold in both environments and are not negotiable:

- Tenant isolation through the API guard and the service scope. RLS is enabled and never
  `FORCE`d.
- The running API logs in as `tonyai_runtime`. The owner's `DIRECT_URL` never reaches an app.
- `audit_log` is append-only.
- JWTs are verified with ES256 over JWKS: the token scheme is `jwks`, with no legacy JWT secret.
- The seed, the local RLS harness and the local E2E suite never run against the cloud
  (`seed-guards.ts`).
- Emission factors arrive only through the factor-release loader, and only authoritative
  releases are priced ([D-20261106-01](../decisions/log/2026-11.md#d-20261106-01),
  [D-20261105-01](../decisions/log/2026-11.md#d-20261105-01)).
- `ALLOW_INSECURE_LOCAL_AUTH` and `ALLOW_PLACEHOLDER_FACTORS` are never set in the cloud.
- No secret in git, chat, Terraform state or logs.
- `infra/config/deployment-policy.json` is not edited and `deployment_policy.py:9` stays
  verbatim. A mutation test pins it.

Design choices worth knowing before a change:

- **Database connections go through the Supavisor pooler.** ACA egress is IPv4 and Supabase's
  direct host is IPv6-only. The runtime uses the transaction pooler (6543); migrations and the
  factor loader use the session pooler (5432).
- **No VNet**, private endpoint or self-hosted runner. Every dependency is a public endpoint
  with TLS and authentication.
- **Terraform covers Azure only**, through AzAPI under `check_terraform_policy.py`. Supabase
  stays on the reviewed Management API scripts, because its provider keeps the database password
  in state and cannot create buckets, signing keys or database roles.
- **Production's application root is not planned or applied again.** Its settings live in
  `infra/config/production-settings.json`
  ([D-20261225-04](../decisions/log/2026-12.md#d-20261225-04)).
- **The web image is built per environment**, because the browser settings are compiled in. The
  API image is promoted by digest.

### Isolation inside the shared subscription

| Fence | Rule |
|---|---|
| Resource groups | Each environment has its own pair (section 1). Never a `tonyai-staging-*` group: those belonged to the retired self-hosted route |
| Name prefix | `tonyaiqt` or `tonyaiprod`, never `tonyai` |
| Terraform state | A backend account per environment. No other account is written or adopted |
| Network | No VNet, subnet, NSG, route table, private endpoint or private DNS zone |
| Role assignments | Scoped to the environment's groups and their resources, never to the subscription. QA's automation holds no production permission |
| Subscription gate | `infra/config/hosted-qa-exception.json` names QA's exact target. `require_hosted_target` admits it only on an exact match and negative tests keep the retired targets refused. Production has its own private policy file ([infra/README.md](../../infra/README.md#production-target)) |
| Cost | A subscription budget alert |

## 3. Continuous integration

`main` is protected by the ruleset `protect-main`: changes arrive by pull request, and `build`,
`docker-build`, `rls-probe` and `migration-diff` must pass. `infra.yml` runs the hosted checks
when infrastructure files change: unit tests, `check_mutations.py`, the Terraform policy, the
`foundation` and `application` roots, runtime and grant mutations, and the Docker context.
`infra/tests/test_ci_durations.py` pins those checks and keeps the retired workflows absent. The
CI database image is pinned in `infra/config/database-image-policy.json`; its PostgreSQL major
must match the Supabase projects'.

## 4. Work packages

| WP | State |
|---|---|
| WP-0, WP-1 | Done: the 2026-10-28 re-scope and the CI pause (#252) |
| WP-2 | Done: hosted regions, the QA exception and ACS Email (#253) |
| WP-3 | Done: buckets, smoke fixtures and runbooks (#254) |
| WP-4 | Not needed: QA prices with the authoritative releases |
| WP-5 | Done: fixes found during the live steps |
| WP-6 | Done in another shape: `deploy-qa.yml` for QA (#268) and `deploy-production.yml` for production (#487). The staging workflows it named were deleted ([D-20261130-05](../decisions/log/2026-11.md#d-20261130-05)) |
| WP-8 | Done: production, LP2-04 (section 7) |

## 5. The first QA rollout

The runbooks still use these labels for the order in which QA was built. A recreated environment
follows the same order; every step needs its own approval.

| # | Step | Runbook |
|---|---|---|
| L1 | Check accounts, inputs and tools. Nothing is created | [00](../../infra/runbooks/00-session.md) |
| L1b | Create the SMTP application and service principal in Entra | [01](../../infra/runbooks/01-azure.md#14-acs-email-identity-and-domain-preparation) |
| L2, L3 | Bootstrap the Terraform backend, then apply the foundation | [01](../../infra/runbooks/01-azure.md) |
| L4 | Create the Supabase project with `supabase_setup.py` | [02](../../infra/runbooks/02-supabase.md) |
| L4a | Read back region, version, pooler, CA and owner privileges. On failure stop: never weaken RLS, tenant guards or migration privileges | [05](../../infra/runbooks/05-rotation.md) |
| L5, L6 | Store the runtime secret, build the images, migrate, activate the runtime login | [03](../../infra/runbooks/03-deploy.md), [05](../../infra/runbooks/05-rotation.md) |
| L7 | Store the SMTP secret and grant it | [03](../../infra/runbooks/03-deploy.md) |
| L8 | Deploy the two apps | [03](../../infra/runbooks/03-deploy.md) |
| L9 | Create the first organisation and its accounts | [04](../../infra/runbooks/04-verify.md#46-lp4-01-hosted-auth-and-first-organisation-owner-run) |
| L10 | Accept the release | [11](../../infra/runbooks/11-qa-hosted.md) |

All ten are complete. L10 closed on 2026-11-07 on `ci17-1`
([evidence](../../infra/runbooks/11-qa-hosted.md#ci4-1-l10-acceptance-from-2026-11-04)) and G2
was met on 2026-11-08 ([evidence](../../infra/runbooks/11-qa-hosted.md#g2-closure-2026-11-08)).

## 6. The retired self-hosted route

Paused on 2026-10-28 and retired on 2026-12-10 by
[D-20261210-03](../decisions/log/2026-12.md#d-20261210-03): its Azure groups were deleted without
a backup and its code, workflows, Terraform roots and runbooks 07–10 were removed. There is no
fallback route. Moving the database off Supabase Cloud would be a new decision and a new design.

## 7. Pilot production (LP2-04, feeds G5)

Production is open and LP2-04 is accepted
([D-20261225-03](../decisions/log/2026-12.md#d-20261225-03)). It started as an empty foundation
([D-20261216-01](../decisions/log/2026-12.md#d-20261216-01)), received one full copy of QA's data
that kept every account and password
([D-20261223-01](../decisions/log/2026-12.md#d-20261223-01)), and has been separate from QA since.
QA is never copied into it again. Runbooks [12](../../infra/runbooks/12-production-foundation.md)
to [16](../../infra/runbooks/16-production-qualification.md) are the completed first-time
procedures; [runbook 17](../../infra/runbooks/17-production-deploy.md) is the living one.

The owner waived a list of gates for the opening and accepted the risk
([D-20261223-02](../decisions/log/2026-12.md#d-20261223-02)): among them the legal transfer basis,
the restore drill, the synthetic RLS probes, the no-demo check and the paid availability tests.
They were not performed, and no document may record them as performed.

Rules that stay:

- **Residency.** Both Supabase projects and every Azure resource stay in the EU, and ACS Email's
  data location is Europe.
- **Sentry stays off in production** until an EU-region Sentry organisation and its DPA are
  approved. Production's settings name no DSN.
- **Mail** goes out on a verified domain. The Azure-managed domain's quota (5 a minute, 10 an
  hour) was only ever for QA's first days.

## 8. Working on this route

- Follow `CLAUDE.md` and the [execution rules](execution-rules.md). The deployment gate, secrets
  handling, RLS and authentication need the independent review that `CLAUDE.md` describes.
- Every generated migration is inspected for the spurious
  `DROP INDEX activity_records_reporting_entity_period_category_key`.
- A migration must work with the release before it: both run together during a rollout
  ([runbook 06](../../infra/runbooks/06-operations.md#migration-compatibility-and-rollback)).

## 9. Owner decisions

| # | Decision |
|---|---|
| D1, D2, D4, D5 | 2026-10-27: the QA names; ACS Email; images built with `build-images.sh`; Terraform for Azure only |
| D3 | A placeholder factor release for QA. Superseded by O6 |
| O1 | Supabase in Stockholm, Azure in Sweden Central; `supabase_setup.py` creates a project from scratch and never adopts one |
| O2 | Production's names are chosen in LP2-04. Done: `tonyai-prod-*`, `tonyaiprod` |
| O3 | Keep the paused self-hosted resources. Superseded by [D-20261210-03](../decisions/log/2026-12.md#d-20261210-03) |
| O4 | Claude Code has no role by default. Superseded by [D-20261107-02](../decisions/log/2026-11.md#d-20261107-02) |
| O5 | The point-in-time-recovery add-on is decided against LP5-03's recovery target. Open |
| O6 | No figure on QA until an authoritative release is loaded. Superseded by [D-20261106-01](../decisions/log/2026-11.md#d-20261106-01) and [D-20261105-01](../decisions/log/2026-11.md#d-20261105-01) |
| O7 | QA uses Pro's included compute with the spend cap on. Production's compute size is decided with LP5-03's results. Open |

## 10. Still open

- **Recovery (LP5-03).** No consistent restore of database and Storage has been proven. RPO and
  RTO are targets until the
  [drill](../../infra/runbooks/04-verify.md#database-restore-procedure-and-lp5-03-drill) measures
  them. Pro keeps daily backups for seven days, and they do not hold Storage's file bytes.
- **Law.** The KVKK transfer basis, the UK GDPR position and the processor agreements wait for the
  lawyer (LP5-02, [D-20261130-04](../decisions/log/2026-11.md#d-20261130-04)).
- **Production's storage cleanup is on hold**, with eleven due deletions waiting for the owner
  ([runbook 17](../../infra/runbooks/17-production-deploy.md#the-storage-cleanup-hold)).
- **Azure readback differences** on QA: the diagnostic setting reads `null` instead of
  `Dedicated`, and the vault returns no `networkAcls`
  ([runbook 01](../../infra/runbooks/01-azure.md),
  [open question](open-questions/2026-10-29-lp2-hq-l3-readback-follow-ups.md)).
