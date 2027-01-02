# Open questions — L10 tooling follow-ups

<!-- Moved verbatim from docs/roadmap_docs/project_status_roadmap_phases.md lines 2080–2086 at tag planning-file-final; only relative link targets were recomputed. -->

**L10 tooling follow-ups (2026-11-04; not correctness/security/data-integrity, filed per the pre-pilot rule):**

- **Hosted web cold start:** *(closed: QA and production each keep one web replica running; QA's is stated in Terraform, production's in its settings record, #491)* with `minReplicas = 0`, a cold `/login` took 26 s (measured once, 2026-11-04), so the first user after idle waits, and the smoke's 30 s browser limit has little margin. Mitigated for the probe by waking the web first (runbook 11).
- **Smoke failures carry no step name:** the browser child withholds all errors to protect credentials, so a STOP cannot be told apart from a cleanup failure without journals, logs and timing. A sanitised failing-step name would shorten diagnosis.
- **Fault-injected rollout drill (option D):** proving `rollout`'s automatic restore against a deliberately unready candidate needs its own safe-candidate design; not part of L10.
- **`qa_autodeploy.py --help` prints `FAIL: QA deploy step failed; details withheld.`** and exits non-zero, because `main`'s `except BaseException` also catches argparse's `SystemExit`. Cosmetic; deploy behaviour is unaffected.

