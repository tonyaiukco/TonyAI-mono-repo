# Open questions — Repository hygiene

**Repository hygiene follow-ups (2026-11-30, `prune-repo-dead-weight`; filed per the pre-pilot rule):** found by the `security-rls` and `qa-auditor` review of the branch `chore/repo-hygiene`; none is a correctness, security or data-integrity defect this change introduced. The findings it did introduce or that touched what it removed were fixed in the same pull request.

- **The QA deploy and rollback tests pin only two actions to a commit.** `infra/tests/test_workflow_security.py` checks `actions/checkout` and `azure/login` in `deploy-qa.yml` and `rollback-qa.yml`; a tag such as `docker/setup-buildx-action@v3` would pass. Requiring every action to be pinned to a full commit hash would close it.
