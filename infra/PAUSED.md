# Paused: the self-hosted Supabase route

The route that runs Supabase itself on Azure (R3, R4, the self-hosted QA application and its clean replacement) is **paused, never deleted**. QA and the pilot run on Supabase Cloud and Azure Container Apps instead ([D-20261028-01](../docs/decisions/log/2026-10.md#d-20261028-01); the hosted route is [`docs/plan/hosted-roadmap.md`](../docs/plan/hosted-roadmap.md)). The route resumes on the owner's word after the pilot launch, to move the Supabase side to Azure. Nothing listed here is deleted, and nothing is moved, without the owner's word that the route is abandoned. Its CI gates run only by hand meanwhile.

This file fences the route without moving a file. A path below is paused unless the section "Live dependencies" names it.

## Paused paths

Scripts and tests (globs over tracked files):

- `infra/scripts/r3_*`
- `infra/scripts/qa_*` — except `infra/scripts/qa_autodeploy.py`, which the live QA deploy and rollback run, and `infra/scripts/qa_smoke_database.py` (live dependency below)
- `infra/scripts/selfhost_*` — except `infra/scripts/selfhost_contract.py` (live dependency below)
- `infra/scripts/replacement*`
- `infra/tests/*r3_*`, `infra/tests/*selfhost*`, `infra/tests/*replacement*`, `infra/tests/test_qa_*`
- `infra/selfhost/` — except `infra/selfhost/database-image-policy.json` (live dependency below)

Terraform:

- `infra/terraform/selfhost/`
- `infra/terraform/application/qa/` and `infra/terraform/foundation/qa/` (the self-hosted QA sub-roots; hosted QA uses the roots `infra/terraform/application/` and `infra/terraform/foundation/` themselves)

Runbooks: `infra/runbooks/07-selfhost.md`, `08-qa-application.md`, `09-qa-integrity.md`, `10-qa-clean-replacement.md`.

Workflows, dispatch only: `.github/workflows/qa-candidate.yml`, `qa-infra.yml`, `r3-db-candidate.yml`, `r3-image-transport.yml`, `r3-native-noble.yml`, `r3-offline-inputs.yml`, `r3-qualification.yml`, `selfhost-checks.yml`.

Documents: [`docs/paused/selfhost/`](../docs/paused/selfhost/Azure_roadmap_plan.md).

## Live dependencies

Live code depends on three paused-route files; they stay working and tested:

- `infra/scripts/selfhost_contract.py` — imported by `infra/scripts/terraform_run.py`.
- `infra/selfhost/database-image-policy.json` — read by the `supabase-stack` action (`.github/actions/supabase-stack/action.yml`) that the integration, E2E and CI jobs start their database with.
- `infra/scripts/qa_smoke_database.py` — imported by `infra/scripts/smoke-fixtures.mjs`.

`node --test infra/tests/*.test.mjs` in `ci.yml` still runs the route's JavaScript tests on every pull request.
