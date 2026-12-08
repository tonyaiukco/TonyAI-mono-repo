import { describe, expect, it } from "vitest";
import { createTranslator } from "use-intl/core";
import { ApiError, apiError } from "@/lib/api";
import { MESSAGES } from "@/messages";
import type { Locale } from "@/lib/types";
import { describeApiError, type ErrorTranslator } from "./errors";

const translators: Record<Locale, ErrorTranslator> = {
  en: createTranslator({ locale: "en", messages: MESSAGES.en }) as unknown as ErrorTranslator,
  tr: createTranslator({ locale: "tr", messages: MESSAGES.tr }) as unknown as ErrorTranslator,
};
const describe_ = (e: unknown, locale: Locale) => describeApiError(e, translators[locale], locale);

describe("a code the catalogue knows", () => {
  it("is worded by the catalogue in both languages — the server's English never shown", () => {
    const e = new ApiError("This record was changed by someone else…", 409, "record_changed");
    expect(describe_(e, "tr")).toEqual({ title: MESSAGES.tr.errors.codes.record_changed });
    expect(describe_(e, "en")).toEqual({ title: MESSAGES.en.errors.codes.record_changed });
  });

  it.each(["category_outside_boundary", "reporting_year_closed", "boundary_frozen", "non_authoritative_approval_refused"] as const)(
    "shows the localised action remedy for %s", code => {
      const error = new ApiError("Old server wording", 409, code);
      for (const locale of ["en", "tr"] as const) {
        expect(describe_(error, locale)).toEqual({ title: MESSAGES[locale].errors.codes[code] });
      }
    },
  );

  it("fills its params, period and category in the user's language and the year ungrouped", () => {
    const locked = new ApiError("Reporting period March 2025 is locked", 409, "period_locked", { period: "March", year: 2025 });
    expect(describe_(locked, "tr").title).toBe(
      "Mart 2025 raporlama dönemi kilitli — içindeki bir şeyin değişebilmesi için bir Masterkey'in kilidi açması gerekir.",
    );
    expect(describe_(locked, "en").title).toMatch(/^Reporting period March 2025 is locked/);
    const evidence = new ApiError("x", 400, "evidence_required", { category: "Natural Gas" });
    expect(describe_(evidence, "tr").title).toMatch(/^Doğal gaz kategorisindeki/);
  });

  it("falls back to the status's sentence when a param it names did not arrive", () => {
    const e = new ApiError("Reporting period March 2025 is locked — …", 409, "period_locked", { period: "March" });
    expect(describe_(e, "tr")).toEqual({
      title: MESSAGES.tr.errors.codes.conflict,
      description: "Reporting period March 2025 is locked — …",
    });
    expect(describe_(e, "en")).toEqual({ title: "Reporting period March 2025 is locked — …" });
  });

  it("keeps an unknown period or category as sent rather than inventing one", () => {
    const e = new ApiError("x", 409, "period_locked", { period: "Week 3", year: 2025 });
    expect(describe_(e, "tr").title).toMatch(/^Week 3 2025 raporlama/);
  });

  it("names a role held in the company by its label (phase3: membership_role_conflict, membership_exists)", () => {
    const held = new ApiError("x", 409, "membership_role_conflict", { role: "super_admin" });
    expect(describe_(held, "en").title).toBe("This person already holds the role Super Admin here. Nothing was changed.");
    expect(describe_(held, "tr").title).toBe("Bu kişi burada zaten Süper yönetici rolüne sahip. Hiçbir şey değiştirilmedi.");
    const exists = new ApiError("x", 409, "membership_exists", { role: "standard_user" });
    expect(describe_(exists, "en").title).toContain("Standard User");
    const selection = new ApiError("x", 409, "company_selection_required");
    expect(describe_(selection, "tr").title).toBe(MESSAGES.tr.errors.codes.company_selection_required);
  });

  it("names an unpriced geography by its name in the user's language, the code beside it (inc26-group-tree)", () => {
    const e = new ApiError("No emission factor set … UK.", 422, "geography_without_factors", { geography: "UK" });
    expect(describe_(e, "en").title).toBe(
      "No emission factor set in this environment can price United Kingdom (UK). Choose a geography the factor library covers.",
    );
    expect(describe_(e, "tr").title).toMatch(/^Bu ortamdaki hiçbir emisyon faktörü seti Birleşik Krallık \(UK\) için/);
  });

  it("shows a blocked associate tick's server sentence, which names each blocker", () => {
    const e = new ApiError("This company cannot become an associate while it has user assignments. Nothing was changed.", 409, "control_change_blocked");
    expect(describe_(e, "en")).toEqual({ title: e.message });
    expect(describe_(e, "tr")).toEqual({ title: MESSAGES.tr.errors.codes.control_change_blocked, description: e.message });
  });

  it("a not-found code says which kind of thing, the same for everyone", () => {
    const e = new ApiError("Activity record not found", 404, "record_not_found");
    expect(describe_(e, "tr").title).toBe("Faaliyet kaydı bulunamadı — silinmiş olabilir.");
  });
});

describe("the variance refusal names its basis (BUG-R2-07 tier 3)", () => {
  it("words a ceiling refusal as a first-period ceiling, in both languages", () => {
    const e = new ApiError("x", 400, "variance_reason_required", { basis: "ceiling" });
    expect(describe_(e, "en").title).toBe(MESSAGES.en.errors.variants.variance_reason_required.ceiling);
    expect(describe_(e, "tr").title).toMatch(/^Bu değerin karşılaştırılacak kullanılabilir bir geçmişi yok/);
    expect(describe_(e, "en").title).not.toMatch(/historical average/);
  });

  it("keeps the history sentence for a history refusal", () => {
    const e = new ApiError("x", 400, "variance_reason_required", { basis: "history" });
    expect(describe_(e, "en").title).toBe(MESSAGES.en.errors.codes.variance_reason_required);
    expect(describe_(e, "tr").title).toBe(MESSAGES.tr.errors.codes.variance_reason_required);
  });

  it("falls back to the status's sentence when an older API sends no basis", () => {
    const e = new ApiError("API 400", 400, "variance_reason_required");
    expect(describe_(e, "tr").title).toBe(MESSAGES.tr.errors.codes.bad_request);
  });
});

describe("parameters_required names the missing input (ng-kwh-engine)", () => {
  it("asks a gas energy record for its net or gross basis, in both languages", () => {
    const e = new ApiError("API 400", 400, "parameters_required", { input: "cvBasis" });
    expect(describe_(e, "en").title).toBe(MESSAGES.en.errors.variants.parameters_required.cvBasis);
    expect(describe_(e, "tr").title).toBe(MESSAGES.tr.errors.variants.parameters_required.cvBasis);
    expect(describe_(e, "en").title).not.toMatch(/refrigerant/i);
  });

  it("titles a Turkish screen with the gas sentence when the server's English one is present", () => {
    const e = new ApiError("A natural gas record in kWh in Türkiye states its calorific basis.", 400, "parameters_required", { input: "cvBasis" });
    expect(describe_(e, "tr").title).toBe(MESSAGES.tr.errors.variants.parameters_required.cvBasis);
  });

  it("asks a self-generation block for each missing input by name, in both languages (self-gen-model)", () => {
    for (const input of ["generationTopology", "selfGenerationSource", "selfGeneratedKwh"] as const) {
      const e = new ApiError("API 400", 400, "parameters_required", { input });
      for (const locale of ["en", "tr"] as const) {
        const sentence = MESSAGES[locale].errors.variants.parameters_required[input];
        expect(sentence, `${locale}: ${input}`).toBeTruthy();
        expect(describe_(e, locale).title, `${locale}: ${input}`).toBe(sentence);
        expect(describe_(e, locale).title).not.toBe(MESSAGES[locale].errors.codes.parameters_required);
      }
    }
  });

  it("keeps the refrigerant's equipment sentence for its own input", () => {
    const e = new ApiError("API 400", 400, "parameters_required", { input: "equipment" });
    expect(describe_(e, "en").title).toBe(MESSAGES.en.errors.codes.parameters_required);
    expect(describe_(e, "tr").title).toBe(MESSAGES.tr.errors.codes.parameters_required);
  });
});

describe("LP4-04 slice 2 PR C's codes (M3)", () => {
  it("words a record status and a granularity in the user's language", () => {
    const status = new ApiError('Cannot modify a record in status "under_review"', 400, "record_not_editable", { status: "under_review" });
    // By its label (WP5), never the stored code.
    expect(describe_(status, "en").title).toBe('Cannot modify a record in status "Under review"');
    expect(describe_(status, "tr").title).toBe('Durumu "İncelemede" olan bir kayıt değiştirilemez.');
    const period = new ApiError("x", 400, "period_lock_value_invalid", { granularity: "quarterly" });
    expect(describe_(period, "en").title).toBe("That is not a valid period for a quarterly lock.");
    expect(describe_(period, "tr").title).toBe("Bu, çeyreklik bir kilit için geçerli bir dönem değil.");
  });

  it("names a late recall's status by its label (WP5)", () => {
    const recall = new ApiError("x", 400, "record_not_recallable", { status: "under_review" });
    expect(describe_(recall, "tr").title).toContain('"İncelemede"');
    expect(describe_(recall, "en").title).toContain('"Under review"');
    const approved = new ApiError("x", 400, "record_not_recallable", { status: "approved" });
    expect(describe_(approved, "en").title).toContain('"Approved"');
  });

  it.each(["record_not_approvable", "record_not_rejectable", "record_not_reviewable", "record_not_submittable"] as const)(
    "%s holds no stored status code in either language",
    (code) => {
      for (const status of ["under_review", "submitted", "approved", "rejected", "draft"]) {
        const e = new ApiError(`x (current status "${status}")`, 400, code, { status });
        for (const locale of ["en", "tr"] as const) {
          expect(describe_(e, locale).title).not.toMatch(/under_review|\b(submitted|approved|rejected|draft)\b"/);
          expect(describe_(e, locale).title).not.toContain("under_review");
        }
      }
    },
  );

  it("words the author's refused start of review in both languages (WP5)", () => {
    const e = new ApiError("You created this record, so someone else must review it.", 403, "self_review_forbidden");
    // inc26-roles-approval-chain: only a non-masterkey author meets it, and a masterkey decides that record.
    expect(describe_(e, "en").title).toBe("You cannot take a record you created into review. A Masterkey decides it.");
    expect(describe_(e, "tr").title).toBe("Kendi oluşturduğunuz bir kaydı incelemeye alamazsınız. Bu kayda bir Masterkey karar verir.");
  });

  it("groups every count param — a period's pending records too", () => {
    const pending = new ApiError("x", 409, "period_records_awaiting_review", { pending: 1200 });
    expect(describe_(pending, "tr").title).toMatch(/^Bu dönemde 1\.200 kayıt/);
    expect(describe_(pending, "en").title).toMatch(/^1,200 record\(s\)/);
    const big = new ApiError("x", 400, "evidence_file_too_large", { limitMb: 1024 });
    expect(describe_(big, "en").title).toBe("File exceeds the 1,024 MB limit");
  });

  it("groups a count by the locale, and leaves a year as it is", () => {
    const rows = new ApiError("x", 400, "bulk_too_many_rows", { rows: 1001, max: 1000 });
    expect(describe_(rows, "en").title).toBe("The file has 1,001 rows; the limit is 1,000. Split it and upload the parts.");
    expect(describe_(rows, "tr").title).toBe("Dosyada 1.001 satır var; sınır 1.000. Dosyayı bölüp parçaları yükleyin.");
  });

  it("an unknown status or granularity is shown as sent, never invented", () => {
    const e = new ApiError("x", 400, "record_not_submittable", { status: "archived" });
    expect(describe_(e, "tr").title).toMatch(/"archived"/);
  });

  it("a refusal naming each dependent or record keeps that English, and Turkish adds it beneath", () => {
    for (const [code, status, params] of [
      ["subsidiary_in_use", 409, undefined],
      ["evidence_records_refused", 400, { refused: 1, total: 2 }],
      ["evidence_backs_locked_records", 409, { count: 1, reach: "visible" }],
    ] as const) {
      const sentence = "This subsidiary still holds 2 record(s) awaiting review, …";
      const e = new ApiError(sentence, status, code, params);
      expect(describe_(e, "en")).toEqual({ title: sentence });
      expect(describe_(e, "tr").description).toBe(sentence);
      expect(describe_(e, "tr").title).not.toBe(sentence);
    }
  });

  it("a shared file blocked by records outside the reader's access is refused with no count (inc26, owner's review)", () => {
    const e = new ApiError("…", 409, "evidence_backs_locked_records", { count: 0, reach: "hidden" });
    const title = describe_(e, "tr").title;
    expect(title).toContain("erişiminizin dışında");
    expect(title).not.toMatch(/\d/);
  });

  it("drops a caller's text the server's sentence quoted — the catalogue never echoes it", () => {
    const e = new ApiError('Unsupported file type "text/html<script>". Allowed: …', 400, "evidence_file_type");
    expect(describe_(e, "en").title).toBe("Choose a PDF, JPG, PNG or XLSX file. Individual records also accept CSV.");
    expect(describe_(e, "tr").description).toBeUndefined();
  });
});

describe("a calculation refusal keeps its lookup-specific English (independent review P3-7)", () => {
  const sentence = 'Unit "litres" is not valid for "Electricity". Accepted: kWh, MWh.';
  const refusal = new ApiError(sentence, 400, "unit_not_for_category");

  it("English: the server's sentence, which names the unit, category and accepted units — as before LP3-01", () => {
    expect(describe_(refusal, "en")).toEqual({ title: sentence });
  });

  it("Turkish: the catalogue's sentence, with the English detail beneath", () => {
    expect(describe_(refusal, "tr")).toEqual({ title: MESSAGES.tr.errors.codes.unit_not_for_category, description: sentence });
  });

  it("with no sentence to show, the catalogue's alone", () => {
    const bare = new ApiError("API 422", 422, "no_factor");
    expect(describe_(bare, "en")).toEqual({ title: MESSAGES.en.errors.codes.no_factor });
  });

  it("other specific codes are still worded by the catalogue alone", () => {
    const changed = new ApiError("This record was changed by someone else…", 409, "record_changed");
    expect(describe_(changed, "tr")).toEqual({ title: MESSAGES.tr.errors.codes.record_changed });
  });
});

describe("a generic code, or none (decision K5)", () => {
  it("English: the server's own sentence, exactly as before LP3-01", () => {
    const e = new ApiError("Only masterkey may manage targets", 403, "forbidden");
    expect(describe_(e, "en")).toEqual({ title: "Only masterkey may manage targets" });
  });

  it("Turkish: the generic sentence, with the server's English beneath it", () => {
    const e = new ApiError("Only masterkey may manage targets", 403, "forbidden");
    expect(describe_(e, "tr")).toEqual({
      title: "Bu işlem için yetkiniz yok.",
      description: "Only masterkey may manage targets",
    });
  });

  it("a code this build does not know is shown by its status", () => {
    // `api.ts` drops an unregistered code, so it arrives as none.
    const e = new ApiError("A newer refusal", 409);
    expect(describe_(e, "tr")).toEqual({ title: MESSAGES.tr.errors.codes.conflict, description: "A newer refusal" });
    expect(describe_(e, "en")).toEqual({ title: "A newer refusal" });
  });

  it.each([
    [401, "unauthorized", "Invalid or expired token"],
    [429, "rate_limited", "ThrottlerException: Too Many Requests"],
    [500, "internal_error", "Internal server error"],
    [503, "internal_error", "Internal server error"],
  ] as const)("%i: the catalogue's sentence in both — the server's adds nothing", (status, code, message) => {
    const e = new ApiError(message, status, code);
    expect(describe_(e, "en")).toEqual({ title: MESSAGES.en.errors.codes[code] });
    expect(describe_(e, "tr")).toEqual({ title: MESSAGES.tr.errors.codes[code] });
  });

  it("a 401 keeps the session-expired sentence the pages always used", () => {
    expect(describe_(new ApiError("Unauthorized", 401), "en").title).toBe("Your session has expired — please sign in again.");
  });

  it("a body with no sentence (a proxy's 413) is worded by the catalogue alone", () => {
    const e = new ApiError("API 413", 413);
    expect(describe_(e, "en")).toEqual({ title: MESSAGES.en.errors.codes.payload_too_large });
    expect(describe_(e, "tr")).toEqual({ title: MESSAGES.tr.errors.codes.payload_too_large });
  });
});

describe("not an API answer", () => {
  it("a failed fetch is a network problem", () => {
    expect(describe_(new TypeError("Failed to fetch"), "tr")).toEqual({ title: MESSAGES.tr.errors.network });
  });

  it("anything else is unexpected — its text is never shown", () => {
    expect(describe_(new Error("Cannot read properties of undefined"), "en")).toEqual({ title: MESSAGES.en.errors.unexpected });
    expect(describe_("boom", "tr")).toEqual({ title: MESSAGES.tr.errors.unexpected });
  });
});

describe("apiError — what api.ts keeps from a failed response", () => {
  const response = (status: number, body: unknown) =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  it("keeps a registered code and plain params", async () => {
    const e = await apiError(response(409, { statusCode: 409, message: "locked", code: "period_locked", params: { period: "March", year: 2025 } }));
    expect(e).toMatchObject({ status: 409, message: "locked", code: "period_locked", params: { period: "March", year: 2025 } });
  });

  it("drops a code it does not know, and a prototype key", async () => {
    expect((await apiError(response(409, { message: "x", code: "from_the_future" }))).code).toBeUndefined();
    expect((await apiError(response(409, { message: "x", code: "constructor" }))).code).toBeUndefined();
  });

  it("drops params that are not plain strings or finite numbers", async () => {
    const e = await apiError(
      response(409, { message: "x", code: "period_locked", params: { period: "March", year: 2025, html: { a: 1 }, list: [1], n: null } }),
    );
    expect(e.params).toEqual({ period: "March", year: 2025 });
    expect((await apiError(response(409, { message: "x", params: ["a"] }))).params).toBeUndefined();
  });

  it("joins a validation list and survives a non-JSON body", async () => {
    expect((await apiError(response(400, { message: ["a must be x", "b must be y"], code: "validation_failed" }))).message).toBe(
      "a must be x, b must be y",
    );
    const proxy = await apiError(new Response("<html>413</html>", { status: 413 }));
    expect(proxy).toMatchObject({ status: 413, message: "API 413", code: undefined });
  });
});

// calc-engine-v2-1-conformance (specification v2.1 §2.3): a Türkiye mobile
// record without its vehicle mode answers 422; Data Entry's sentence is the
// code's, as on the 400.
describe("activity_type_required on a 422", () => {
  it.each(["en", "tr"] as const)("%s reads the code from the body and says exactly what the 400 says", async (locale) => {
    const body = (status: number) =>
      new Response(JSON.stringify({ statusCode: status, code: "activity_type_required", message: "A Mobile Combustion record must name its activity type." }), { status });
    const e = await apiError(body(422));
    expect(e.status).toBe(422);
    expect(e.code).toBe("activity_type_required");
    expect(describe_(e, locale)).toEqual(describe_(await apiError(body(400)), locale));
    if (locale === "tr") expect(describe_(e, locale).title).toBe(MESSAGES.tr.errors.codes.activity_type_required);
  });
});

describe("handover_transfer_refused names why the reasoned transfer was refused", () => {
  it.each(["central_grant_remains", "period_closed"] as const)("words %s in both languages", (cause) => {
    const e = new ApiError("API 409", 409, "handover_transfer_refused", { cause });
    expect(describe_(e, "en").title).toBe(MESSAGES.en.errors.variants.handover_transfer_refused[cause]);
    expect(describe_(e, "tr").title).toBe(MESSAGES.tr.errors.variants.handover_transfer_refused[cause]);
  });

  it("falls back to the code's own sentence for a cause with none (a replay)", () => {
    const e = new ApiError("API 409", 409, "handover_transfer_refused", { cause: "not_transferable" });
    expect(describe_(e, "en").title).toBe(MESSAGES.en.errors.codes.handover_transfer_refused);
    expect(describe_(e, "tr").title).toBe(MESSAGES.tr.errors.codes.handover_transfer_refused);
  });
});

describe("handover_revision_conflict keeps its sentence with or without the current revision (#421 review, P2)", () => {
  const response = (body: unknown) => new Response(JSON.stringify(body), { status: 409 });
  it.each(["en", "tr"] as const)("%s: the revision reaches the client and the sentence is the code's own", async (locale) => {
    const e = await apiError(response({ statusCode: 409, code: "handover_revision_conflict", message: "The work assignment has changed.", params: { currentRevision: 7 } }));
    expect(e.params).toEqual({ currentRevision: 7 });
    expect(describe_(e, locale).title).toBe(MESSAGES[locale].errors.codes.handover_revision_conflict);
  });

  it.each(["en", "tr"] as const)("%s: without the revision it is still the code's own sentence, not the generic 409", async (locale) => {
    const e = await apiError(response({ statusCode: 409, code: "handover_revision_conflict", message: "The work assignment has changed." }));
    expect(e.params).toBeUndefined();
    expect(describe_(e, locale).title).toBe(MESSAGES[locale].errors.codes.handover_revision_conflict);
  });
});
