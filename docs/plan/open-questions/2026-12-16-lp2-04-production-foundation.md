# Open questions — LP2-04 production foundation (PR 1)

**PR 1 follow-ups (2026-12-16; the empty owner-only production foundation, branch `feat/hosted-production-foundation`, implemented by Codex and reviewed by Claude Code; filed per the pre-pilot rule).** The owner's ruling is [D-20261216-01](../../decisions/log/2026-12.md#d-20261216-01). Claude Code's review found no correctness, security or data-integrity defect. Its three smaller findings were fixed before the pull request was opened: a read-only SQL readback of the four empty private buckets in runbook 13, a production refusal in the Terraform application root itself, and the Supabase runbook renumbered to 13. What follows was not fixed in that change.

- **Before production opens (owner, PR 2).** Whether the copied QA test organisations and accounts pass G5's no-demo check as written, and the lawyer's KVKK transfer basis before real data is loaded (both unchanged by D-20261216-01).
