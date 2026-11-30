# Open questions — UAT round 2 / Data Entry layout notes

<!-- Moved verbatim from docs/roadmap_docs/project_status_roadmap_phases.md lines 1997–2003 at tag planning-file-final; only relative link targets were recomputed. -->

**UAT round 2 / Data Entry layout notes (2026-11-11; filed per the pre-pilot rule):**

- **The app shell is not built for phones:** every page pads by a fixed 280 px sidebar (`pl-[280px]`, nine pages), so at 390 px the whole page scrolls sideways. Data Entry's own layout stacks and holds at tablet width (820 px). A responsive shell is its own change.
- **A file chosen while a save runs is refused, not queued:** the picker is disabled during a save and a drop or programmatic choice gets a "choose it again" notice. Queuing it for the record the save creates would be friendlier.
- **Retrying an upload that succeeded on the server but timed out in the browser adds the file twice;** removing the duplicate is one click in the vault.
- **Untested at page level:** the refusal toast for a held file of the wrong type or size (unit-tested in `held-evidence.spec.ts`), a refused save keeping held files, a consultant seeing no picker in held mode, the `Missing` cell and the voided strike-through in the table.

