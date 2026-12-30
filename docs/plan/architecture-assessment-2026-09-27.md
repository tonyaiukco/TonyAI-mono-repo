# Architecture assessment archive

The assessment examined commit `410a259`. Its release judgement, scope, roles and schedule are historical. Use the [launch plan](launch-plan.md) for current gates and the [backlog](backlog.md) for delivery evidence.

## C5. Prioritised findings

The identifiers below preserve the mapping to [execution rules B8](execution-rules.md#b8-traceability-and-definition-of-done). Each entry identifies a historical review topic. Check the linked task and current source before treating a finding as open.

- F01 — authoritative factors/model
- F02 — audit atomicity
- F03 — lifecycle/period/evidence races
- F04 — consistent report dataset
- F05 — approval versus completeness
- F06 — tenant trust boundary/grants
- F07 — provisioning/user lifecycle
- F08 — reporting context/year
- F09 — localisation/numeric correctness
- F10 — release checks
- F11 — deployment/readiness/rollback
- F12 — recovery of DB and files
- F13 — resource bounds
- F14 — recoverable file operations
- F15 — boundary/governance policies
- F16 — UAT/documentation drift
- F17 — XLSX escape follow-up
- F18 — maintainability

To inspect one original finding, replace both occurrences of F12 with the requested ID. The pinned revision retains the evidence, impact and acceptance criteria.

```bash
git show 08f57e64:docs/plan/architecture-assessment-2026-09-27.md | awk '/^### F12 / {show=1} /^##/ && !/^### F12 / {show=0} show'
```
