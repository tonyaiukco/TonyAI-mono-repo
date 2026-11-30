# Open questions — WP3 fire suppression follow-ups

<!-- Moved verbatim from docs/roadmap_docs/project_status_roadmap_phases.md lines 1900–1908 at tag planning-file-final; only relative link targets were recomputed. -->

**WP3 fire suppression follow-ups (2026-11-25, `uat4-fire-suppression-entry`, #360; filed per the pre-pilot rule):**

- **External review list, the fire suppression edition (`TONYAI-EF-TR-FIRE-2026.11-AR6`):** (a) whether the package's 4% extinguisher and 2% system leak rates apply to CO2 equipment, whose basis (IPCC 2006 Vol. 3 Ch. 7) is written for fluorinated gases; (b) the zero for dry powder or foam, and whether a CO2 propellant cartridge or the CO2 a bicarbonate powder releases in a fire should be reported apart. Also for the reviewer: the transformer breaker's SF6 rate is credited to Vol. 3 Ch. 7, where SF6 in switchgear is Ch. 8 §8.2, and the GWP rows cite "AR6 WGI Table 7.15" where HFC-227ea and SF6 are in Table 7.SM.7 (both inherited from the TR build; fix with the next edition of either).
- **The same equipment under two categories:** the API and bulk upload still accept fire devices and HFC-227ea/SF6 on Refrigerants (design decision 7), so one FM200 system can be entered under both; only the form stops offering the overlap, and the review step is the guard. The bulk reference sheet still lists the nine devices for Refrigerants.
- **Grams by default:** "40" typed for a 40 kg system stores 0.04 kg (2.88 kgCO2e instead of 2,880); no check catches the small side; the kilogram figure beside the field is the guard.
- **Switchgear SF6 reports as Fire Suppression:** the transformer breaker is a fire device and SF6 is no longer offered on a new Refrigerants record; the Scope 1 total is unchanged, the category label is not.
- **Validator gaps:** a zero on any factor row is accepted (only `dry_powder_or_foam` should be), a TR capacity-method release needs only some default `leak_rate`, not one per accepted device, and `gwpSet` is not checked against the values.
- **Smaller:** the engine's English messages still say "A refrigerant record in Türkiye …" for Fire Suppression; `report_datasets_schema_check` and the probe's category list are pinned only in `test:int`; `draft-reprice` still names Refrigerants alone (correct today); the Data Entry page header overflows at 375 px (pre-existing); the Emissions chart hides a category whose total is 0; a gas list that follows the library and grams on reopen stay as in the change's design (Open Questions).

