# Open questions — UAT round 2 / MGO notes

<!-- Moved verbatim from docs/roadmap_docs/project_status_roadmap_phases.md lines 2036–2041 at tag planning-file-final; only relative link targets were recomputed. -->

**UAT round 2 / MGO notes (2026-11-10; filed per the pre-pilot rule):**

- **`publishedAt` means two things:** the TR releases and the MGO edition date themselves by their seal or compilation, while the contract documents "date of publication". The explanation sits only in `notes`, which snapshots do not carry. Redefine the field, or carry the qualifier.
- ~~**MGO outside TR:** UK and EU Mobile Combustion offer `marine_gas_oil` and `tonnes`; both answer `no_factor`. DESNZ files marine gas oil under Fuels, so the category may diverge when UK returns.~~ *Resolved 2026-11-12 (S3, Decisions 2026-11-12): MGO stays Scope 1 Mobile Combustion in the UI when UK factors return; a DESNZ load maps its "Fuels" marine gas oil rows to Mobile Combustion.*
- **Small test gaps:** the int spec checks only the CO2e row's source; the boundary note is not tied to its select by `aria-describedby`.

