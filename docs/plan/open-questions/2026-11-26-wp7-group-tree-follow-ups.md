# Open questions — WP7 group tree follow-ups

<!-- Moved verbatim from docs/roadmap_docs/project_status_roadmap_phases.md lines 1777–1794 at tag planning-file-final; only relative link targets were recomputed. -->

**WP7 group tree follow-ups (2026-11-26, `inc26-group-tree`; filed per the pre-pilot rule):**

- **A `super_admin` cannot fix a typo in a child company it created** (RD8): the masterkey edits it. A usability note for after the pilot.
- **A company whose only records are voided can never be ticked associate** (RD3, fail-closed).
- **Targets, intensity denominators and period locks still accept a sector group or an associate** (masterkey-only writes): intensity leaves a closed node's denominator out since the review, but a target on a company later ticked associate reads 0 emissions in its progress (`architect`).
- **No dataset or issued report records the approach it was captured under**: datasets are fingerprinted and schema-versioned (design non-goal).
- **A direct database client reads `parent_id` as stored** (design risk): the API answers an unreadable parent's id as `null`, but the RLS policy returns the granted row whole, so a PostgREST reader sees the parent's opaque id (no name, no row). `security-rls` ruled it no defect (a same-organisation opaque id; it reveals only which granted companies share a parent); kept as a note.
- **An operator moving a company to another organisation now names its parent there too**: the tree key is same-organisation (the `cascade-guard` int spec's case).
- **`docs/md_docs/permissions_and_roles.md` sections 4–7 still use the role names of before 2026-11-25**: §2 and §3 were rewritten from `ROLE_CAPABILITIES` in this package; the rest predates WP6.
- **A carried-over root created empty shows in the KPI company count and the completeness matrix** (`architect`): one more company with no record for an organisation that had no company named after it (none of the registered pilot organisations). Emission figures are unchanged.
- **A raced `control_change_blocked` names every kind TA018 checks** (`architect`): only the API's own refusal knows which blocker fired, and the code carries no params, so a Turkish reader is not told which kind.
- **Between the migration and the rollout, the previous image's delete of a root with children, or of a company with facilities, is a 500** (`architect`; owner review): nothing is written, and RD9 holds; a deploy-note item.
- **TA018 makes a parentless first node the root whatever type it asked for** (`architect`, `qa-auditor`): the API refuses a non-holding first node before it writes; another writer (seed, fixture) gets a holding.
- **A one-company live report still names every readable associate in its methodology** (`architect`); **the carry-over's audit diff shape differs from the API's** (`{before, after}` per field); **`/emissions/roll-up` takes `reportingYear` where the summary takes `year`**.
- **A writer other than the API (the owner, a script) can still meet a lock-order deadlock in TA018** (`qa-auditor`): the trigger locks the row before the tree lock; the API takes them in the other order. A `40P01`, never wrong data.
- **The trigger functions run as their invoker** (`security-rls`): harmless while RLS refuses every write by `authenticated`; a future write policy would let TA018 read a partial tree. **`created_by_role` is writable by `service_role`** (display only).
- **Trigger branches no spec pins** (`qa-auditor`): TA018's READ COMMITTED guard, the UPDATE paths of TA019 and TA021, the replica-mode exemption, the roll-up's query budget and withdrawn-release exclusion, a sector group's geography change; and `e2e/locations.spec.ts` no longer asserts the deleted facility's name in its audit row.

