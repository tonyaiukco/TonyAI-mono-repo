# TONYAI — Go-Live Readiness Review (1 December 2026) — Rev.3

**Date:** 24 November 2026 · **Rev.3 — go-live pack** (afternoon update: findings S16–S18, decisions 4–7)
**Scope:** INC-2.5, INC-2.6, INC-2.8, INC-2.9, BUG Report v4, Program Roadmap, Developer Handoff Index
**Method:** (1) cross-read of every spec against the others and against later decisions;
(2) the fuel pipeline tested end-to-end on Ahlatcı's real 2025 files — 8 Shell exports (6,433 rows),
Petrol Ofisi `SatisListesi` (44,902 rows), tanker purchases (52 rows), fleet list (1,263 vehicles),
4 OZK invoices and the 23-invoice Duman Petrol PDF.
**Status:** decisions taken and all fixes applied on 24 Nov (§7) — morning fixes in Rev.2; afternoon findings and
decisions in **Rev.3, now the version of all eight documents**. Go-live: **1 December 2026, full scope.**

---

## 0. Verdict

The architecture holds, and the most important question has a good answer: **the invoices reconcile
with the transaction data — 36 of 40 invoice lines match to the litre**, and the other 4 are
posting-lag shifts that cancel out between neighbouring invoices. The "assistant, not verdict"
design is the right one.

But the fuel go-live, built exactly as currently specced, would produce **wrong numbers on day one**:
the largest fuel flow in the group has no way in, ~6% of station fuel would be dropped by name
matching, the attribution rule doesn't work on the real fleet list, parent companies can't hold their
own fuel, and reviewers would face ~51,000 single approvals. All five are spec-level fixes,
achievable this week.

**Recommended path:** fix B1–B5 + the cheap should-fixes → refresh the stale docs → run the §4
readiness checklist → go live on 1 December.

**Status after the decisions (Rev.3, 24 Nov afternoon):** B1–B5 and S1–S15 are fixed in the specs, and so are three
more findings from re-testing — S16 shared invoices, S17 the invoice buyer block, S18 manual re-entry of card fuel.
**Everything goes live on 1 December; the team works through the weekend** (Decision 4). What remains is build and
test time, so "done" is defined by known answers: the acceptance tests in the handoff index §4 must reproduce the
real-file results in §1, and the full set runs on Monday 30 November.

---

## 1. What was tested

| Test | Result |
| :-- | :-- |
| Petrol Ofisi invoices (OZK) vs transactions, matched by invoice number | **7 / 7 lines exact** |
| Duman (Shell) invoices vs Shell export, matched by company + half-month | **29 / 33 exact**; 4 = two posting-lag pairs (31.86 L in March, 42.70 L in May) that net to zero |
| Fuel-name normalisation, rule-based | **0 unmapped** of 51,335 rows |
| Plate join to the fleet list | 76–79% raw → 88–91% after normalising formats |
| Tanker file vs card data | separate flow — 0 shared invoice numbers; file ends in a TOTAL row |
| Fleet vehicles with no fuel in any file | ÇEDAŞ (176), Hastane (9), Bixcod (3) |
| ÇEDAŞ overlap check (Rev.3) | 0 fill-ups for the 176 vehicles at ÇEDAŞ in any file. 2 ÇEDAŞ-registered cars used at Holding and Kuyumculuk fuel on those companies' Shell cards (3,302.7 L) and are counted there — nothing ÇEDAŞ enters can collide with the uploads |
| Upload simulation, Petrol Ofisi file end to end (Rev.3) | 44,902 rows → 0 rejected → 6 names → 2 fuels → 27 account codes (4 associate: 6,249 rows / 272,536 L excluded) → 38,653 rows / 1,521,036 L / **3,860 tCO₂e** → 563 batches from 502 invoices; re-upload → 0 new rows |
| Shared invoices, Petrol Ofisi (Rev.3) | 54 of 502 in-scope invoices carry rows from 2+ accounts → 115 of 563 batches (~27% of litres). The 4 OZK test invoices are single-account, so the invoice tests above didn't cover this case → S16 |

---

## 2. Go-live blockers (fix before 1 December)

### B1 — The tanker flow (41% of the group's mobile fuel) has no way in — and doubles if parsed naively
- **What:** INC-2.8 treats `PETROL OFİSİ TANKER ALIMLARI` as a summary of card transactions. It isn't:
  none of its invoice numbers appear among the 600 card invoices. It is 51 bulk deliveries
  (22–29k L each) into Ahlatcı Otomotiv İnşaat's own tank — **1,219,635 L**.
- **Impact:** not ingested → Scope 1 mobile understated by **≈3,250–3,540 tCO₂e (≈42–44% of mobile)**.
  The file's last row is a TOTAL (no invoice number, 1,219,635 L) → a naive parser reads 2,439,270 L.
- **Also:** no fuel-type, vehicle-mode or date column. The price (~39 TL/L ex-VAT) fits bulk diesel, and the
  fleet's 53 work machines drew only 815 L through cards all year — they are almost certainly fuelled from
  this tank, which points to **off-road diesel** (3,543 t) rather than on-road (3,252 t).
- **Fix:** a third adapter, "tanker / bulk delivery": reads only `EVRAK NO`, `AÇIKLAMA`, `MİKTAR`; rejects
  any row without an invoice number (kills the total row); fuel type + vehicle mode declared once per upload;
  owner = buyer (Otomotiv) unless a tank-dispensing log exists. → **Decision 2.**

### B2 — The review unit must be a batch, not a transaction
- **What:** INC-2.8 §5 / INC-2.9 §3.2 put every transaction row into the review queue as its own record:
  44,902 Petrol Ofisi + 6,433 Shell rows a year (Enerya Konya alone ≈ 4,950).
- **Fix:** bulk upload creates **batches**; the batch is what gets reviewed, approved, returned or recalled.
  Grouping = **owning company × invoice** — Petrol Ofisi by invoice number (an invoice spanning two
  companies — 54 of 600 do — splits into two batches), Shell by card account × half-month (= one Duman
  invoice), tanker by delivery invoice. The assistant compares the batch total with the invoice line;
  rows stay visible on drill-down. Manual entries keep working as today (a batch of one).

### B3 — "Plate → fleet list" can't attribute the real data. Use the card account.
- **Evidence:**
  - The fleet list can't tell Enerya's companies apart: **395 vehicles are labelled just "ENERYA"** — but
    Konya, Antalya, Denizli… are separate legal entities with separate inventories.
  - Plates are written differently across files (Shell pads the province code: `019AH890` vs `19AH890`);
    even after normalising, ~10% of fuel rows (≈5,750) have plates not in the fleet list; 14 vehicles are
    "STOK"; plate `19AH554` is listed twice — as a truck at İnşaat-Barut and a car at Otomotiv.
  - The card account (Petrol Ofisi `Filo`, Shell `Müşteri Adı`) is on **100% of rows** and is
    company-specific for Enerya.
  - Caveat: some cards are pooled — the Otomotiv Petrol Ofisi card (302k L) fuelled vehicles of ~27
    companies; only 17% were Otomotiv/İnşaat's own. The Holding Shell card is 57% holding vehicles.
- **Recommendation for go-live:** attribute by **card account** through the confirm-once mapping
  (≈36 raw account names → companies, set up once). Gives 100% coverage, one invoice → one company → one
  approver, an exact evidence match — and the unmatched tray shrinks from ~5,750 plate rows to ~36 names
  mapped once. The group total is unaffected (associate vehicles fuelled on in-boundary cards ≈ 3,400 L ≈ 9 t,
  0.1%). **Known limitation**, stated in the methodology note: pooled cards overstate the card owner
  (Otomotiv ≈ +650 t) and understate the users — fine for the group TSRS report, not for per-subsidiary
  standalone figures. If a subsidiary needs a standalone number, add fleet-based re-allocation later.
  Consequence: the fleet list is not needed for go-live. This reverses the INC-2.8 recommendation you
  accepted → **Decision 1.**

### B4 — Parent companies with their own fuel have nowhere to put it
- **What:** INC-2.6 §5 (and Roadmap L5) say roll-up sums leaves only and parents are display-only. But
  Ahlatcı Holding (≈86k L of its own fuel) and Enerya Enerji A.Ş. (≈100k L — the parent of the Enerya group)
  run their own vehicles.
- **Fix:** any legal-entity node (holding, sub_holding, company, child_company, location) may own records;
  **roll-up(node) = own records + Σ children.** Double counting stays impossible — what guarantees it is
  "each record has exactly one owner", not "leaves only". Only `sector_group` (a label, not a company)
  can't own records.

### B5 — 4 of Petrol Ofisi's 6 product names aren't mapped
- **What:** INC-2.8 maps "Kurşunsuz 95 V/Max" and "Motorin Med". The data also has "Kurşunsuz 95 Oktan",
  "Kurşunsuz 95 Ultimate", "Motorin Ultimate", "Motorin Diesel" (invoices add "Kurşunsuz 95 Benzin"):
  **114,527 L (6.4% of Petrol Ofisi, ≈290 t)** dropped or rejected.
- **Fix:** rule-based normalisation — contains MOTORİN / DIESEL / DİZEL → motorin; contains KURŞUNSUZ /
  BENZİN → benzin (case- and Turkish-character-insensitive); anything else → unmatched tray.
  Tested: 0 unmapped across 51,335 rows.

---

## 3. Should-fix (cheap; prevents wrong numbers or confusion)

| # | Finding | Fix |
| :-- | :-- | :-- |
| S1 | Petrol Ofisi `Dönem` is **not a date**: values are `YYYY-MM-01` / `YYYY-MM-02` = 1st / 2nd half of the month, which Excel turns into "2 Dec 2025". INC-2.8 §5 says period from "Tarih / Dönem". | Reporting period from `Tarih` (transaction time) only; `Dönem` is just the billing half-month. |
| S2 | Shell exports have **no invoice number**; INC-2.8 §5–6 and INC-2.9 §3.4 assume one. | Shell batches match Duman invoices by card account + half-month (tested — works). Dedupe keys per adapter: Petrol Ofisi `Satış ID` (verified unique), Shell `Kart No + İşlem Tarihi + Miktar + İstasyon Kodu`, tanker `EVRAK NO`. |
| S3 | The only differences in 40 invoice lines were two posting-lag pairs: fuel bought mid-month (e.g. 13 May) billed on the next half-month's invoice. A per-invoice check raises 4 false alarms (10%). | When an invoice differs, check the neighbouring invoice for the equal-and-opposite amount → 🟢 "dönem kayması — komşu faturayla dengeleniyor". The inventory is unaffected (it uses the transaction date). |
| S4 | One PDF ≠ one invoice: `duman_petrol.pdf` is **23 separate invoices** (Kuyumculuk, one per half-month). | On upload, split by `Fatura No`; store evidence at invoice level (file + page). INC-2.8 §6 "sayfa başına bir şirket" → "sayfa başına bir fatura". |
| S5 | Extraction must read product and litres from **the same table row**. My first test parser borrowed the product name from the line above and produced two fake ~15% "mismatches" on invoices that are exact — the failure you were worried about. | Row-scoped extraction + a regression set of known-good invoices (the 4 OZK + 23 Duman above) the reader must pass before every release. Human-sees-both-numbers stays the backstop. |
| S6 | Card fuel is effectively all on-road: work machines drew 815 L of 1.78M L through cards (0.05%). | Card uploads: on-road pre-selected, the rep can change it; drop the fleet-based "vehicle type → on/off-road" logic (INC-2.8 confirm #2). Tanker: the rep declares, no pre-selection. |
| S7 | INC-2.5 §1.3 gross→net divides the reference NCV by the actual invoice GCV: 8,250 / ~9,330 = 0.884 → ~2% understatement. Natural gas gross→net is ~0.90; the engine's own pair gives 8,250 / 9,155 = **0.9011**. | One fixed ratio 0.9011; drop the invoice-GCV branch. GV-NG-kWh-B → **0.1822 t** (0.1813–0.1831). UX: Turkish gas invoices state kWh at the upper heating value → pre-select "Faturadaki kWh (üst ısıl değer)" with plain labels; picking NET by mistake overstates ~11%. |
| S8 | BUG-12 puts equipment and gas in one dropdown. Your Veri Talep Formu collects **Cihaz Adı** (tüp / sistem / trafo kesici) and **Gaz Tipi** (CO₂ / FM200 / SF6) separately, with capacity and refill in **grams**. | Two dropdowns: equipment (→ leak rate) × agent (→ GWP), plus "Kuru kimyevi toz / köpük — sera gazı yok" (most extinguishers in Turkey are dry powder). Capacity / refill with an explicit g / kg selector defaulting to gram — the engine works in kg, so a gram figure typed as kg is a **1,000× error**. |
| S9 | `equity_share` is offered in the consolidation dropdown but `sharePercent` is optional → undefined result. | Disable at go-live ("yakında"). `financial_control` is safe (same 100% / 0% behaviour). |
| S10 | Recall says "not yet picked up" without defining it. | Recall allowed only in status `submitted`; opening a batch moves it to `under_review` (recall blocked). Status changes atomic (version check) so a recall and an approval can't both succeed. Acts on the batch (B2). |
| S11 | Central-reporter batches route to the owning company's super_admin — some companies may have none. | Fallback → masterkey. Note the load: every super_admin entry needs the masterkey — staff approvals accordingly. |
| S12 | INC-2.6 role table: standard_user = single entity; the Tedarik central reporter is a standard user entering for many companies. | "Single home entity + optional central-reporter grant" — otherwise the dev hard-codes single-entity and Tedarik can't upload. |
| S13 | Nothing stops data entry on `associate` entities. | Block user assignment / entry on associates ("kapsam dışı — veri girişi kapalı"); their bulk rows land as "excluded". |
| S14 | Recursive tree has no integrity rules. | No cycles; no deleting nodes with children or records; no re-parenting once records exist (or log it). |
| S15 | Geography dropdown offers geographies without loaded factors. | Offer only geographies with a loaded factor set (TR at go-live; UK only if DESNZ is loaded — BUG-R2-09 status unknown). Otherwise users hit 422 walls. |
| S16 | **Shared invoices (Rev.3):** 54 Petrol Ofisi invoices carry rows from two or more accounts (e.g. `OZK2025000011923`: AHL Gold 669.38 L + Otomotiv 19.63 L). Compared batch by batch, **all 115 batches on them — 1 in 5 — would show 🟠** for no real reason: exactly the "matching doesn't work" impression. | Compare at invoice level: all rows carrying that invoice number ↔ the invoice line; the batch card says "split across N accounts". Add a shared-invoice PDF to the golden set when one arrives. → INC-2.8 §7, INC-2.9 §5. |
| S17 | **Invoice buyer block (Rev.3):** the specs wrote "SAYIN" as if it were a field. It's a salutation; the buyer is the trade name after it, with its VKN (a private buyer: name + TCKN). The same company is spelled three ways across the files ("AHLATÇI METAL RAFİNERİ" / "… A.Ş" / "… A.Ş."). | Wording fixed; the buyer is shown, never used as a check; any future check goes by VKN / TCKN, not name text. → INC-2.8 §3.1, INC-2.9 §4.2 / §5. |
| S18 | **Manual re-entry of card fuel (Rev.3):** pooled cards mean one company's vehicles fuel on another's card (Otomotiv's card fuelled ~27 companies' vehicles). If the vehicle's company also keys that fuel by hand, it's counted twice. | One line on the manual fuel screen: fuel bought on group fuel cards is uploaded centrally — don't re-enter it. → INC-2.8 §8. |

---

## 4. Client onboarding & build checklist

*TonyAI supplies the infrastructure; the client's masterkey and company reps enter the data and make the
operational declarations (Emre, 24 Nov). The client items below are done by them in the tool — the tool must
support each.*

- [ ] **Masterkey creates every company that appears in the fuel files** and ticks controlled / associate before
      the first bulk upload — ≈8 not yet in the tree: Nanografi, AHL Pay, AHL Gold, Ahlatçı Yatırım, Goldforce
      Makine (same entity as Goldforce Savunma?), Ahlatçı Gayrimenkul, Ahlatçı Ödeme (= AHL Pay?), Supra Sağlık.
      `AHLATCI OTOMOTİV 01006129` is **not** a separate company: it is the Otomotiv account `120.01.1675` under a
      second name — code-based mapping merges it.
- [ ] **Masterkey maps each fuel-card account code to a company once** (≈36: 28 Petrol Ofisi + 8 Shell).
- [ ] **Boundaries ticked so gaps show red:** e.g. ÇEDAŞ has 176 vehicles but no fuel rows in the 2025 files
      (also Hastane 9, Bixcod 3) — the matrix shows its mobile combustion as missing until ÇEDAŞ's officers enter it
      after go-live (Decision 5).
- [ ] **Tanker uploads:** the rep declares fuel type, use (on-road / off-road / stationary) and period — the file
      carries none of these; no defaults.
- [ ] *(Build)* **UK factor set** loaded? If not, hide UK (S15).
- [ ] *(Build)* **Golden-invoice regression set** loaded (S5).
- [ ] *(Build)* **Acceptance tests pass on the real files** (handoff index §4) — full run on Monday 30 November.
- [ ] *(Build)* **Evidence assistant on at go-live**; its setting is an emergency off-switch only (Decision 4).

---

## 5. Document consistency (stale statements that would mislead Deniz)

| Doc | Stale | Fix |
| :-- | :-- | :-- |
| INC-2.6 §8 | Still the old "AI görüşü — uyuşuyor / uyuşmuyor" verdict model, a TonyAI template as the go-live path, "örnekler bekleniyor". | Replace with a pointer to INC-2.8 / INC-2.9. |
| INC-2.6 §9 | Calls INC-2.8 "Bulk & Semantic, samples pending"; palette open. | INC-2.8 = fuel, INC-2.9 = bulk / proof; palette parked. |
| INC-2.6 §5, Roadmap L5 | Leaf-only roll-up. | B4. |
| INC-2.8 §2, §3, §6, §8 | Diesel "≈2,6684 kg/L" (engine and GV-6 give **2,6662**); fuzzy name matching (contradicts INC-2.9's never-guess); verdict wording; Shell invoice number; open confirms. | 2,6662; B3; INC-2.9 assistant; S2; confirms resolved. |
| INC-2.9 §3.1, title, §4, §7 | Go-live bulk = Veri Talep Formu template (contradicts §6: fuel via provider adapters); "AI Opinion"; GES line → self-generation (deferred). | Fix. Electricity: the "Tüketiciler için Dağıtım Bedeli" line is also in kWh and is **net of the GES export** (149,045.40 − 2,949.98 = 146,095.42) — the reader must take "Aktif enerji" (grid import). Water: the "Toplam Tüketim" column says "ton" — read `Tüketim(m³)`. |
| INC-2.5 §2 | Self-generation presented as in scope. | Mark **DEFERRED** (BUG v4 §4). |
| Handoff index | No INC-2.9; `LOGIN-FIX-01` (now BUG-13); bug MD "to be revised" (v4 done); MUST includes self-generation; SHOULD includes electricity / gas proof-matching (go-live = fuel only). | Rewrite. |
| Roadmap | O1 / O2 / O5 decided, O3 parked, L7 refined (super_admins create child companies), L9 deferred, Phase 0 contents. | Refresh. |
| BUG v4 | BUG-11 ratio; BUG-12 single dropdown. | S7, S8. |
| INC-2.8 §3.1, INC-2.9 §4.2 | "SAYIN" written as if it were a field (Rev.3). | S17. |
| INC-2.9 §5–6, BUG v4, handoff index, roadmap | Assistant "starts switched off if not ready"; a SHOULD list; BUG-09/10 pending (Rev.3). | Decision 4 — everything goes live on 1 December; the assistant's setting is an emergency off only. |

---

## 6. Methodology confirms (non-blocking)

- **Refill + estimate (v2.4 refrigerant / fire):** `Kaçak = (Kapasite × Oran) + Yıllık Dolum`. A refill replaces
  gas that leaked, so adding the capacity estimate on top counts leakage twice when both exist — and the form
  asks for refill amounts (its own example: FM200 system 50,000 g, refilled 35,000 g). Recommend: refill when
  known, otherwise capacity × rate — never both. Confirm against the assured file's practice. → **Decision 3.**
- **BOTAŞ GCV correction (v2.4):** `NCV_eff = 8,250 × 9,155 / GCV_invoice` — a higher invoice GCV lowers the NCV.
  It reproduces the assured GV-3, so it doesn't block; confirm the physical direction against the assurance file
  before more gas data accrues (flagged 16 Nov, still open).

---

## 7. Decisions (resolved 24 Nov)

1. **Fuel attribution (B3): card account.** Confirmed against the files: every row carries the account (code +
   name, 0 missing), each card or vehicle tag serves exactly one vehicle, and every invoice is addressed to the
   account. Mapping is keyed on the **account code**. → INC-2.8 §3.
2. **Tanker (B1): no default from TonyAI.** The uploading rep declares fuel type, use and period; the tool makes
   these mandatory, explicit choices. → INC-2.8 §5.
3. **Refill rule (§6): refill if known, else estimate — never both.** → BUG-17.
4. **Go-live scope: everything, on 1 December** (Emre, 24 Nov afternoon) — INC-2.6 core, all three fuel adapters,
   the evidence assistant (on), BUG-09–17. No staged switch-on; the team works through the weekend. "Done" = the
   acceptance tests pass. → handoff index §2–§4, roadmap L15.
5. **ÇEDAŞ: its officers enter their fuel after go-live**; the infrastructure (tree node, ticked boundary, manual
   entry) is enough. Verified: no overlap with the 2025 uploads (§1).
6. **Invoice buyer, shared invoices, manual re-entry (S16–S18)** → INC-2.8 / INC-2.9 Rev.3.
7. **Dashboard AI reader and a more traceable, easier-to-navigate dashboard** — the green colour doesn't work as
   intended today. Noted as open item **O7**; Emre will elaborate; not added to the 1 December scope. → roadmap O7.

All fixes are applied: Rev.2 in the morning, Rev.2.1 / Rev.3 in the afternoon. **All eight documents of the go-live
pack are Rev.3.**
