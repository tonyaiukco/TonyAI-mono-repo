import { describe, expect, it } from "vitest";
import { canApproveRecord, shouldStartReviewOnOpen } from "./record-lifecycle-view";
import { fuelBatchCursor, type FuelBatchDTO, type FuelPackageDTO } from "@/lib/types";
import {
  EMPTY_PACKAGE_ROW_FILTERS,
  appendPage,
  batchActions,
  batchTitle,
  cardFacts,
  evidenceDownloadUrl,
  hasMoreBatches,
  hasRowFilters,
  isPackage,
  isRevised,
  nextCursors,
  packageCard,
  packagePeriodLabel,
  packageRowQuery,
  periodOptions,
  periodValue,
  periodsLabel,
  reviewKey,
  rowWhen,
  shownOf,
  takesIntoReview,
  rowsReadReducer,
  rowsReadStart,
  rowsShown,
  withPage,
  type PackageBatch,
  type RowsReadAction,
  type RowsReadState,
} from "./fuel-batch-view";

const AUTHOR = { id: "u-author", role: "standard_user" };
const MASTERKEY = { id: "u-mk", role: "masterkey" };
const SUPER = { id: "u-sa", role: "super_admin" };
const AUDITOR = { id: "u-aud", role: "auditor" };

const batch = (over: Partial<FuelBatchDTO> = {}) =>
  ({ id: "b1", status: "draft", createdBy: AUTHOR.id, approver: null, submissionCount: 0, invoiceRef: "OZK-1", sequence: 1, ...over }) as FuelBatchDTO;

describe("which action each status and role is offered", () => {
  it.each([
    ["draft", { submit: true, recall: false, files: true, withdraw: true }],
    ["rejected", { submit: true, recall: false, files: true, withdraw: true }],
    ["submitted", { submit: false, recall: true, files: false, withdraw: false }],
    ["under_review", { submit: false, recall: false, files: false, withdraw: false }],
    ["approved", { submit: false, recall: false, files: false, withdraw: false }],
    ["withdrawn", { submit: false, recall: false, files: false, withdraw: false }],
  ] as const)("the author of a %s batch", (status, expected) => {
    expect(batchActions(batch({ status }), AUTHOR)).toMatchObject({ ...expected, decide: false });
  });

  it("lets a masterkey who is not the author withdraw an open batch, and nothing else of the author's", () => {
    expect(batchActions(batch(), MASTERKEY)).toEqual({ submit: false, recall: false, files: false, withdraw: true, decide: false });
    expect(batchActions(batch(), SUPER).withdraw).toBe(false);
  });

  it("offers the decision to the batch's approver only, never to its author or an auditor", () => {
    const pending = batch({ status: "submitted", approver: "super_admin" });
    expect(batchActions(pending, SUPER).decide).toBe(true);
    expect(batchActions(pending, MASTERKEY).decide).toBe(false);
    expect(batchActions(pending, AUDITOR).decide).toBe(false);
    expect(batchActions(batch({ status: "under_review", approver: "masterkey" }), MASTERKEY).decide).toBe(true);
    // A masterkey's own batch: decided by any masterkey, its author included (Phase 3, item 04).
    const own = batch({ status: "submitted", createdBy: MASTERKEY.id, approver: "masterkey" });
    expect(batchActions(own, MASTERKEY).decide).toBe(true);
    expect(batchActions(batch({ status: "submitted", createdBy: "other-masterkey", approver: "masterkey" }), MASTERKEY).decide).toBe(true);
    expect(batchActions(batch({ status: "approved", approver: null }), SUPER).decide).toBe(false);
  });

  it.each([
    // An API from before the authority root: the selected company itself.
    ["receiver", undefined, true], ["higher-ancestor", undefined, false],
    // A company below the assigned one decides what the assigned one receives, and nothing it receives itself.
    ["owner", "receiver", true], ["receiver", "higher-ancestor", false], ["receiver", null, false],
  ] as const)(
    "uses the selected membership %s under authority root %s for package and member review controls",
    (selectedMembership, selectedAuthorityRoot, allowed) => {
      const viewer = { id: SUPER.id, role: "super_admin" as const, selectedMembership, selectedAuthorityRoot };
      const assignment = {
        id: "package-assignment", organisationId: "org", subsidiaryId: "owner",
        receivingSubsidiaryId: "receiver", subject: "package", activityRecordId: null,
        fuelBatchId: "b1", packageAssignmentId: null, submissionCount: 1,
        submittedAt: "2026-12-09T00:00:00Z", submittedBy: AUTHOR.id,
        queue: "company_super_admins", reason: "company_super_admin",
      } as const;
      const pending = batch({
        subsidiaryId: "owner", status: "submitted", approver: "super_admin",
        routing: { kind: "assigned", assignment },
      });
      const member = {
        ...pending, routing: { kind: "assigned", assignment: {
          ...assignment, id: "member-assignment", subject: "record",
          activityRecordId: "member", packageAssignmentId: assignment.id,
        } },
      } as const;
      expect(batchActions(pending, viewer).decide).toBe(allowed);
      expect(takesIntoReview(pending, viewer, new Set())).toBe(allowed);
      expect(canApproveRecord(viewer, member)).toBe(allowed);
      expect(shouldStartReviewOnOpen(viewer, member)).toBe(allowed);
    },
  );

  it("offers nothing to no viewer", () => {
    expect(Object.values(batchActions(batch(), null)).some(Boolean)).toBe(false);
  });
});

describe("a batch's marks", () => {
  it("marks a resubmitted pending batch as revised", () => {
    expect(isRevised(batch({ status: "submitted", submissionCount: 2 }))).toBe(true);
    expect(isRevised(batch({ status: "submitted", submissionCount: 1 }))).toBe(false);
    expect(isRevised(batch({ status: "approved", submissionCount: 3 }))).toBe(false);
  });

  it("names a further batch of an invoice by its sequence", () => {
    expect(batchTitle(batch())).toBe("OZK-1");
    expect(batchTitle(batch({ sequence: 2 }))).toBe("OZK-1 · #2");
  });
});

describe("taking a batch into review from the queue (WP9 PR B review, P1)", () => {
  const first = "2026-11-20T10:00:00.000Z";
  const second = "2026-11-21T09:00:00.000Z";
  const pending = (over: Partial<FuelBatchDTO> = {}) => batch({ status: "submitted", approver: "super_admin", submittedAt: first, ...over });

  it("keys a submission by batch and submission time", () => {
    expect(reviewKey(pending())).not.toBe(reviewKey(pending({ submittedAt: second })));
    expect(reviewKey(pending())).not.toBe(reviewKey(pending({ id: "b2" })));
  });

  it("takes a submission once, and a resubmission of the same batch again", () => {
    const taken = new Set<string>();
    expect(takesIntoReview(pending(), SUPER, taken)).toBe(true);
    taken.add(reviewKey(pending()));
    expect(takesIntoReview(pending(), SUPER, taken)).toBe(false);
    // Returned, resubmitted: a new submission is taken although no other batch was opened between.
    expect(takesIntoReview(pending({ submittedAt: second }), SUPER, taken)).toBe(true);
  });

  it("never takes a batch the viewer does not decide, or one not submitted", () => {
    expect(takesIntoReview(pending(), AUDITOR, new Set())).toBe(false);
    expect(takesIntoReview(pending(), AUTHOR, new Set())).toBe(false);
    expect(takesIntoReview(pending({ status: "under_review" }), SUPER, new Set())).toBe(false);
  });
});

describe("a batch list past one page (WP9 PR B review, P2)", () => {
  const many = (n: number, from = 0) => Array.from({ length: n }, (_, i) => batch({ id: `b${from + i}` }));

  it("asks each filter for its next page until its total is listed", () => {
    const paged = { lists: [many(200), many(40, 500)], totals: [560, 40] };
    // The cursor is the last batch shown, so a batch leaving an earlier page never shifts the next one.
    expect(nextCursors(paged)).toEqual([fuelBatchCursor(paged.lists[0]![199]!), null]);
    expect(hasMoreBatches(paged)).toBe(true);
    expect(shownOf(paged)).toEqual({ shown: 240, total: 600 });
    expect(hasMoreBatches({ lists: [many(560)], totals: [560] })).toBe(false);
  });

  it("appends a page, keeping a batch already listed once", () => {
    const list = appendPage(many(3), [batch({ id: "b2" }), batch({ id: "b3" })]);
    expect(list.map((b) => b.id)).toEqual(["b0", "b1", "b2", "b3"]);
  });
});

describe("a short page ends the list (QA review of the WP9 PR B fixes)", () => {
  const many = (n: number, from = 0) => Array.from({ length: n }, (_, i) => batch({ id: `b${from + i}` }));

  it("keeps offering pages while full ones come back, and stops at a short one even below the stale total", () => {
    let paged = { lists: [many(200)], totals: [401] };
    paged = withPage(paged, 0, many(200, 200), 200);
    expect(hasMoreBatches(paged)).toBe(true);
    // One batch left the list meanwhile: the last page is empty, not the one expected.
    paged = withPage(paged, 0, [], 200);
    expect(paged.totals).toEqual([400]);
    expect(hasMoreBatches(paged)).toBe(false);
  });

  it("adds a page to its own filter only", () => {
    const paged = withPage({ lists: [many(2), many(1, 50)], totals: [2, 5] }, 1, many(2, 51), 200);
    expect(paged.lists.map((l) => l.map((b) => b.id))).toEqual([["b0", "b1"], ["b50", "b51", "b52"]]);
    expect(paged.totals).toEqual([2, 3]);
  });
});

describe("the review queue's row, without opening the batch (D10; sixth review of the branch, P2)", () => {
  it("names the months covered, oldest first, in the reader's locale", () => {
    const periods = [{ year: 2025, month: 3 }, { year: 2025, month: 4 }];
    expect(periodsLabel(periods, "en-GB")).toBe("Mar 2025, Apr 2025");
    expect(periodsLabel(periods, "tr-TR")).toBe("Mar 2025, Nis 2025");
    expect(periodsLabel([], "en-GB")).toBe("");
  });

});

// ── phase3 fuel-batch-review: the package card and the row table (task 10.4) ──

const PACKAGE: FuelPackageDTO = {
  uploadId: "u-1",
  fileName: "kart-2025.xlsx",
  locationId: null,
  locationName: null,
  entityName: "TonyAI Logistics",
  uploader: { id: "u-cr", name: "Entry User" },
  enteredByCentralReporter: false,
  periodRange: { first: { year: 2025, month: 1 }, last: { year: 2025, month: 3 } },
  unit: "litres",
  totalsByFuel: [
    { fuel: "diesel", rows: 1200, quantity: "35000.5" },
    { fuel: "petrol", rows: 283, quantity: "4210" },
  ],
  evidence: [{ id: "e-1", fileName: "invoice-march.pdf" }, { id: "e-2", fileName: "statement.xlsx" }],
  upload: { outOfScope: { rows: 12, quantity: "300" }, skipped: { rows: 3, quantity: "0" } },
};

const pkg = (over: Partial<FuelBatchDTO> = {}, packageOver: Partial<FuelPackageDTO> = {}) =>
  ({
    id: "p1",
    source: "bulk",
    subsidiaryId: "s-log",
    subsidiaryName: "TonyAI Logistics",
    accountId: null,
    accountCode: "",
    accountName: "",
    invoiceRef: null,
    sequence: null,
    hasSiblings: false,
    usage: null,
    status: "submitted",
    createdBy: "u-cr",
    createdByName: "Entry User",
    approver: "super_admin",
    submissionCount: 1,
    rowCount: 1483,
    litres: "39210.5",
    tCo2e: 104.25,
    periods: [{ year: 2025, month: 1 }, { year: 2025, month: 2 }, { year: 2025, month: 3 }],
    package: { ...PACKAGE, ...packageOver },
    ...over,
  }) as PackageBatch;

describe("the package card states what a reviewer needs (fuel-batch-review)", () => {
  it("states the entity, the first and last period, the rows, litres per fuel, tCO₂e, the evidence, the uploader and the upload's out-of-scope and skipped rows", () => {
    expect(packageCard(pkg(), "en-GB")).toEqual({
      kind: "package",
      id: "p1",
      entity: "TonyAI Logistics",
      company: null,
      periods: { first: "Jan 2025", last: "Mar 2025" },
      rows: 1483,
      unit: "litres",
      totalsByFuel: PACKAGE.totalsByFuel,
      tCo2e: 104.25,
      evidence: PACKAGE.evidence,
      uploader: "Entry User",
      centralReporter: false,
      outOfScope: { rows: 12, quantity: "300" },
      skipped: { rows: 3, quantity: "0" },
      fileName: "kart-2025.xlsx",
      status: "submitted",
      revised: false,
      approver: "super_admin",
    });
  });

  it("names the company beside a location, and one period once", () => {
    const facts = packageCard(
      pkg({}, { locationId: "l-1", locationName: "Izmir Depot", entityName: "Izmir Depot", periodRange: { first: { year: 2025, month: 3 }, last: { year: 2025, month: 3 } } }),
      "tr-TR",
    );
    expect(facts.entity).toBe("Izmir Depot");
    expect(facts.company).toBe("TonyAI Logistics");
    expect(facts.periods).toEqual({ first: "Mar 2025", last: null });
  });

  it("marks a central reporter's package, and a package resubmitted after a return as revised", () => {
    const facts = packageCard(pkg({ submissionCount: 2 }, { enteredByCentralReporter: true }), "en-GB");
    expect(facts.centralReporter).toBe(true);
    expect(facts.revised).toBe(true);
  });

  it("names a yearly package by its year, and states no range for a package of no row", () => {
    expect(packageCard(pkg({}, { periodRange: { first: { year: 2025, month: null }, last: { year: 2025, month: null } } }), "en-GB").periods).toEqual({ first: "2025", last: null });
    expect(packageCard(pkg({}, { periodRange: null }), "en-GB").periods).toBeNull();
  });

  it("carries no evidence-reading mark: nothing on the card compares the evidence with the figures", () => {
    const keys = Object.keys(packageCard(pkg(), "en-GB"));
    for (const key of keys) expect(key).not.toMatch(/assistant|reading|compar|consistent|tolerance/i);
  });

  it("shows a provider batch formed before phase3 (no package) by its invoice, account and usage, still decidable", () => {
    const legacy = batch({
      status: "submitted",
      approver: "super_admin",
      source: "petrol_ofisi",
      subsidiaryName: "TonyAI Logistics",
      accountCode: "PO-0001",
      accountName: "Logistics fleet",
      usage: "on_road",
      periods: [{ year: 2025, month: 3 }],
      rowCount: 16,
      litres: "1837.38",
      tCo2e: 4.9,
      createdByName: "Entry User",
      package: null,
    } as Partial<FuelBatchDTO>);
    expect(isPackage(legacy)).toBe(false);
    expect(cardFacts(legacy, "en-GB")).toMatchObject({
      kind: "legacy",
      company: "TonyAI Logistics",
      title: "OZK-1",
      account: "PO-0001 — Logistics fleet",
      usage: "on_road",
      months: "Mar 2025",
      rows: 16,
      litres: "1837.38",
      author: "Entry User",
    });
    expect(batchActions(legacy, SUPER).decide).toBe(true);
    expect(cardFacts(pkg(), "en-GB").kind).toBe("package");
  });
});

describe("a package's rows in a table, filtered by its fields (fuel-batch-review)", () => {
  it("asks for every row when nothing is filtered", () => {
    expect(hasRowFilters(EMPTY_PACKAGE_ROW_FILTERS)).toBe(false);
    expect(packageRowQuery(EMPTY_PACKAGE_ROW_FILTERS)).toEqual({ offset: 0, limit: 50 });
  });

  it("filters by fuel, usage, a month and a plate's text, and pages on", () => {
    const state = { fuel: "diesel", usage: "off_road", period: "m:2025-03", plate: "  34 ab " } as const;
    expect(hasRowFilters(state)).toBe(true);
    expect(packageRowQuery(state, 100)).toEqual({ offset: 100, limit: 50, fuel: "diesel", usage: "off_road", year: 2025, month: 3, plate: "34 ab" });
  });

  it("asks for a yearly period's rows as yearly rows of that year", () => {
    expect(packageRowQuery({ ...EMPTY_PACKAGE_ROW_FILTERS, period: "y:2025" })).toEqual({ offset: 0, limit: 50, year: 2025, annual: true });
  });

  it("sends no blank plate, and never more than the API reads", () => {
    expect(packageRowQuery({ ...EMPTY_PACKAGE_ROW_FILTERS, plate: "   " })).not.toHaveProperty("plate");
    expect(packageRowQuery({ ...EMPTY_PACKAGE_ROW_FILTERS, plate: "x".repeat(80) }).plate).toHaveLength(64);
  });

  it("offers each month from the first period to the last, across a year's end, or each year of a yearly package", () => {
    const months = periodOptions({ first: { year: 2024, month: 11 }, last: { year: 2025, month: 2 } });
    expect(months.map(periodValue)).toEqual(["m:2024-11", "m:2024-12", "m:2025-01", "m:2025-02"]);
    expect(periodOptions({ first: { year: 2024, month: null }, last: { year: 2025, month: null } }).map(periodValue)).toEqual(["y:2024", "y:2025"]);
    expect(periodOptions(null)).toEqual([]);
  });

  it("states a row's time as the file wrote it, or its period when the file was given one", () => {
    expect(rowWhen({ at: "2025-03-31T23:50:00", period: { year: 2025, month: 3 } }, "en-GB")).toBe("2025-03-31 23:50:00");
    expect(rowWhen({ at: null, period: { year: 2025, month: null } }, "en-GB")).toBe("2025");
    expect(packagePeriodLabel({ year: 2025, month: 4 }, "tr-TR")).toBe("Nis 2025");
  });
});

describe("a package's evidence opens or downloads (fuel-batch-review)", () => {
  it("downloads under the file's name through the signed URL, keeping its token", () => {
    const url = evidenceDownloadUrl("https://example.supabase.co/storage/v1/object/sign/evidence/a.pdf?token=abc", "Fatura Mart.pdf");
    const parsed = new URL(url);
    expect(parsed.searchParams.get("token")).toBe("abc");
    expect(parsed.searchParams.get("download")).toBe("Fatura Mart.pdf");
    expect(evidenceDownloadUrl("not a url", "a.pdf")).toBe("not a url");
  });
});

describe("owner review P2: the package rows table after a failed or late read", () => {
  /** A page as the table holds it: the rows and the total of what the filter keeps. */
  interface Page { filter: string; rows: string[]; total: string }
  const all: Page = { filter: "all", rows: ["r1", "r2", "r3"], total: "300" };
  const diesel: Page = { filter: "diesel", rows: ["r2"], total: "100" };
  const run = (...actions: RowsReadAction<Page>[]): RowsReadState<Page> => actions.reduce(rowsReadReducer<Page>, rowsReadStart<Page>());

  it("all fuels, then diesel whose read fails: the old rows and total are gone, the failure is shown", () => {
    const state = run({ type: "ask", ticket: 1 }, { type: "answered", ticket: 1, page: all }, { type: "ask", ticket: 2 }, { type: "failed", ticket: 2 });
    expect(state.page).toBeNull();
    expect(rowsShown(state)).toEqual({ kind: "failed" });
  });

  it("the first read fails: the table leaves loading and shows the failure", () => {
    const state = run({ type: "ask", ticket: 1 }, { type: "failed", ticket: 1 });
    expect(rowsShown(state)).toEqual({ kind: "failed" });
  });

  it("a retry after a failure loads again, and its answer is shown", () => {
    const failed = run({ type: "ask", ticket: 1 }, { type: "failed", ticket: 1 });
    const retrying = rowsReadReducer(failed, { type: "ask", ticket: 2 });
    expect(rowsShown(retrying)).toEqual({ kind: "loading" });
    expect(rowsShown(rowsReadReducer(retrying, { type: "answered", ticket: 2, page: diesel }))).toEqual({ kind: "page", page: diesel, stale: false });
  });

  it("an older answer never overwrites a newer filter's: all fuels answers after diesel did", () => {
    const state = run(
      { type: "ask", ticket: 1 },
      { type: "ask", ticket: 2 },
      { type: "answered", ticket: 2, page: diesel },
      { type: "answered", ticket: 1, page: all },
    );
    expect(rowsShown(state)).toEqual({ kind: "page", page: diesel, stale: false });
  });

  it("an older read's failure does not clear a newer filter's rows", () => {
    const state = run({ type: "ask", ticket: 1 }, { type: "ask", ticket: 2 }, { type: "answered", ticket: 2, page: diesel }, { type: "failed", ticket: 1 });
    expect(rowsShown(state)).toEqual({ kind: "page", page: diesel, stale: false });
  });

  it("while the next filter loads, the previous rows stay, marked stale", () => {
    const state = run({ type: "ask", ticket: 1 }, { type: "answered", ticket: 1, page: all }, { type: "ask", ticket: 2 });
    expect(rowsShown(state)).toEqual({ kind: "page", page: all, stale: true });
  });
});
