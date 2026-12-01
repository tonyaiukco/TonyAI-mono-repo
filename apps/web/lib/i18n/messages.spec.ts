import { describe, expect, it } from "vitest";
import { MESSAGES } from "@/messages";
import { CONTEXT_FIELDS } from "@/lib/context-fields";
import {
  ACTIVITY_VALUE_MAX,
  VOLUME_CORRECTION_FACTOR_MAX,
  VOLUME_CORRECTION_FACTOR_MIN,
  API_ERROR_CODES,
  API_ERROR_PARAMS,
  API_ERROR_SENTENCE_SELECTORS,
  VARIANCE_BASES,
  PARAMETERS_REQUIRED_INPUTS,
  RECORD_APPROVERS,
  BULK_UPLOAD_ISSUE_CODES,
  FUEL_INVOICE_REF_MAX_LENGTH,
  FUEL_ROW_ISSUE_CODES,
  CATEGORIES,
  CATEGORY_ACTIVITY_TYPES,
  BULK_SUBMIT_ISSUE_CODES,
  BULK_UPLOAD_COLUMNS,
  FACTOR_STATUSES,
  CALORIFIC_BASES,
  PERIOD_VALUES,
  REPORTING_PERIODS,
  SUPPORTED_LOCALES,
  LOCALE_FORMAT_TAGS,
  ACTIVITY_RECORD_STATUSES,
  ACTIVITY_UNITS,
  GEOGRAPHY_CODES,
  GEOGRAPHY_LABELS,
  INTENSITY_METRIC_KEYS,
  SUBSIDIARY_STATUSES,
  INTENSITY_METRIC_META,
  UNNAMED_SITE_ENTITY_LABEL,
  WHOLE_COMPANY_ENTITY_LABEL,
  FUEL_ACCOUNT_STATES,
  FUEL_BATCH_STATUSES,
  FUEL_MARINE_USAGE,
  FUEL_PREVIEW_OUTCOMES,
  FUEL_ROW_STATES,
  FUEL_SOURCES,
  FUEL_USAGES,
  MANUAL_FUELS,
} from "@/lib/types";
import { TARGET_BASES, TARGET_STATUSES } from "@/lib/vocabulary";

/** Every leaf of a catalogue, as `dotted.key → message`. */
function leaves(node: unknown, prefix = ""): Map<string, string> {
  const out = new Map<string, string>();
  if (typeof node === "string") {
    out.set(prefix, node);
    return out;
  }
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    for (const [k, v] of leaves(value, prefix ? `${prefix}.${key}` : key)) out.set(k, v);
  }
  return out;
}

/** The ICU arguments a message names. Catalogues hold simple `{name}`
 *  arguments only — the test below fails on anything richer, which would need
 *  a real parser here first. */
function args(message: string): string[] {
  return [...message.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
}

/** A control, bidi or zero-width code point — built from numbers, because
 *  the characters themselves would be invisible in this file too. */
function hasInvisible(message: string): boolean {
  return [...message].some((ch) => {
    const c = ch.codePointAt(0) ?? 0;
    return (
      c <= 0x1f ||
      c === 0x7f ||
      c === 0xa0 || // no-break space
      c === 0xad || // soft hyphen
      c === 0x2009 || // thin space
      (c >= 0x200b && c <= 0x200f) ||
      (c >= 0x202a && c <= 0x202f) || // bidi embeddings, narrow no-break space
      c === 0x2060 || // word joiner
      (c >= 0x2066 && c <= 0x2069) ||
      c === 0xfeff
    );
  });
}

const en = leaves(MESSAGES.en);

describe("the catalogues", () => {
  it.each(SUPPORTED_LOCALES.filter((l) => l !== "en"))("%s has exactly English's keys", (locale) => {
    const other = leaves(MESSAGES[locale]);
    expect([...other.keys()].sort()).toEqual([...en.keys()].sort());
  });

  it.each(SUPPORTED_LOCALES.filter((l) => l !== "en"))("%s names the same ICU arguments in every message", (locale) => {
    const other = leaves(MESSAGES[locale]);
    for (const [key, message] of en) expect(args(other.get(key) ?? ""), key).toEqual(args(message));
  });

  it.each(SUPPORTED_LOCALES)("%s: no empty message, no message left untranslated as a key path", (locale) => {
    for (const [key, message] of leaves(MESSAGES[locale])) {
      expect(message.trim(), key).not.toBe("");
      expect(message, key).not.toBe(key);
    }
  });

  it.each(SUPPORTED_LOCALES)("%s: only simple {name} arguments (no plural/select the test cannot check)", (locale) => {
    for (const [key, message] of leaves(MESSAGES[locale])) {
      const braces = message.match(/[{}]/g)?.length ?? 0;
      expect(braces, key).toBe(args(message).length * 2);
    }
  });

  it.each(SUPPORTED_LOCALES.filter((l) => l !== "en"))("%s translates every message — none left in English", (locale) => {
    // A sentence identical in both languages is almost always one nobody
    // translated. A key that genuinely reads the same (a unit, a code) goes in
    // this list, deliberately.
    const SAME_IN_EVERY_LANGUAGE = new Set<string>([
      // A list row of names and an address, with no words of its own.
      'onboarding.superAdmins.row',
      // Brand names, a fuel spelled alike, and a unit format (inc28-fuel-bulk).
      ...['sources.shell', 'sources.petrol_ofisi', 'fuels.lpg', 'litres', 'batches.line'].map((key) => `fuelFiles.${key}`),
      // A fuel spelled alike (inc29-evidence-assistant, the manual record's line).
      'evidenceAssistant.fuels.lpg',
      // "Logo" is the word in both languages (Phase 3, Bug Report v5 item 08).
      'subsidiaries.form.logo',
      ...['lpg', 'cng', 'lng', 'R-22', 'HFC-227ea', 'R-32', 'R-134a', 'R-404A', 'R-407C', 'R-407F',
        'R-410A', 'R-448A', 'R-449A', 'R-1234yf', 'R-123', 'FK-5-1-12'].map((key) => `dataEntry.activityTypes.${key}`),
      // A unit, a file kind, a format with no words (LP4-03 PR B).
      ...['tonnes', 'columns.tco2e', 'coverage.gapCount', 'issued.downloadPdf', 'issued.downloadXlsx', 'issued.downloadCsv', 'issued.issuanceLine']
        .map((key) => `reports.${key}`),
      // Formats with no words (LP4-03 PR C).
      ...['subsidiaries.monthRange', 'gaps.line', 'gaps.lineWithSources'].map((key) => `boundary.${key}`),
      // Units and formats with no words, and a name spelled alike (LP4-04 slice 2).
      'anomaly.tonnes',
      // A role name spelled alike in both languages (INC-2.6 §1: "masterkey").
      'users.roles.masterkey',
      // The root's type name, alike in both languages (INC-2.6 §2: "Holding").
      'subsidiaries.tree.types.holding',
      'bulkUpload.groupHeading',
      'bulkUpload.sizeCap',
      'bulkUpload.tonnes.figure',
      'completeness.panel.slotLabel',
      'dataEntry.preview.sourceValue',
      // A unit with no words (BUG-R2-05's records table).
      'dataEntry.records.columns.emissions',
      // A year range with no words (BUG-R2-09).
      'dataEntry.factorCoverage.yearRange',
      'dataEntry.submissions.tonnes',
      'evidence.size.mb',
      'evidence.size.kb',
      'evidence.size.bytes',
      'evidence.removeAria',
      'geography.TR',
      // A dash for an absent value and an action shown by its own name (WP5).
      'recordTrail.emptyValue',
      'recordTrail.kinds.other',
      // Mass units and a figure in kg, with no words (UAT round 4, BUG-12).
      'dataEntry.inputs.fireSuppression.units.g',
      'dataEntry.inputs.fireSuppression.units.kg',
      'dataEntry.inputs.fireSuppression.inKg',
      // The calorific basis "net" is the same word in Turkish (ng-kwh-engine).
      'dataEntry.inputs.cvBasis.net',
      'review.sheet.calorificBasisValue.net',
      // Units and formats with no words (LP4-04 slice 2 PR B).
      'common.tco2e',
      'dashboard.tonnes',
      'dashboard.cell.ariaTonnes',
      'emissions.tonnes',
      'emissions.periodYear',
      'emissions.trend.month',
      'emissions.drawer.periodWithGranularity',
      'emissions.void.subject',
      'targets.tonnes',
      'intensity.perUnit',
      'intensity.formula',
      // Formats with no words (LP4-04 slice 2 PR C).
      'review.periodYear',
      'review.tonnes',
      'review.sheet.title',
      'review.sheet.factorSource',
      'audit.transition',
      'audit.sheet.title',
      'subsidiaries.detail.personPlaceholder',
      'subsidiaries.detail.phonePlaceholder',
      'subsidiaries.detail.titleLine',
      'subsidiaries.locations.personPlaceholder',
      'subsidiaries.locks.periodYear',
      'subsidiaries.locks.granularity',
      // A bare unit symbol, offered for more than one category (QA BUG-04).
      'units.label.kWh',
      'units.label.MWh',
    ]);
    const other = leaves(MESSAGES[locale]);
    for (const [key, message] of en) {
      if (SAME_IN_EVERY_LANGUAGE.has(key)) continue;
      expect(other.get(key), key).not.toBe(message);
    }
  });

  it("has no key with a dot — use-intl reads it as a path (categories and periods are keyed by canonical value)", () => {
    const walk = (node: unknown, path: string) => {
      if (typeof node !== "object" || node === null) return;
      for (const [key, value] of Object.entries(node)) {
        expect(key.includes("."), `${path}${key}`).toBe(false);
        walk(value, `${path}${key}/`);
      }
    };
    for (const locale of SUPPORTED_LOCALES) walk(MESSAGES[locale], `${locale}:`);
  });

  it("has no control, bidi, zero-width or no-break character (they render invisibly and survive review)", () => {
    for (const locale of SUPPORTED_LOCALES) {
      for (const [key, message] of leaves(MESSAGES[locale])) {
        expect(hasInvisible(message), `${locale} ${key}`).toBe(false);
      }
    }
  });
});

describe("the error codes", () => {
  it("every registered code has a sentence — and no sentence is for a code that does not exist", () => {
    const keys = [...en.keys()].filter((k) => k.startsWith("errors.codes.")).map((k) => k.slice("errors.codes.".length));
    expect(keys.sort()).toEqual([...API_ERROR_CODES].sort());
  });

  it("every variance basis has a sentence: its own variant, or the code's own on purpose", () => {
    // `history` IS the code's own sentence; every other basis has a variant.
    for (const basis of VARIANCE_BASES) {
      if (basis === "history") continue;
      for (const locale of SUPPORTED_LOCALES) {
        const variants = (MESSAGES[locale].errors as { variants?: Record<string, Record<string, string>> }).variants;
        expect(variants?.variance_reason_required?.[basis], `${locale}: ${basis}`).toBeTruthy();
      }
    }
  });

  it("every parameters_required input has a sentence: its own variant, or the code's own on purpose (ng-kwh-engine)", () => {
    // `equipment` IS the code's own sentence (the refrigerant's); every other input has a variant.
    for (const input of PARAMETERS_REQUIRED_INPUTS) {
      if (input === "equipment") continue;
      for (const locale of SUPPORTED_LOCALES) {
        const variants = (MESSAGES[locale].errors as { variants?: Record<string, Record<string, string>> }).variants;
        expect(variants?.parameters_required?.[input], `${locale}: ${input}`).toBeTruthy();
      }
    }
  });

  it("every record approver has its own not_record_approver sentence (inc26-roles-approval-chain)", () => {
    // The code's own sentence is only the fallback for an approver this build does not know.
    for (const approver of RECORD_APPROVERS) {
      for (const locale of SUPPORTED_LOCALES) {
        const variants = (MESSAGES[locale].errors as { variants?: Record<string, Record<string, string>> }).variants;
        expect(variants?.not_record_approver?.[approver], `${locale}: ${approver}`).toBeTruthy();
      }
    }
  });

  it("each sentence names exactly the params its code carries (API_ERROR_PARAMS)", () => {
    for (const code of API_ERROR_CODES) {
      // A selector param picks the sentence and is named in none of them.
      const named = (API_ERROR_PARAMS[code] ?? []).filter((p) => p !== API_ERROR_SENTENCE_SELECTORS[code]);
      expect(args(en.get(`errors.codes.${code}`) ?? ""), code).toEqual([...named].sort());
    }
  });
});

describe("the canonical vocabularies", () => {
  it("every category has a label, keyed by its canonical value", () => {
    expect(Object.keys(MESSAGES.en.categories).sort()).toEqual([...CATEGORIES].sort());
  });

  it("every period value and granularity has a label", () => {
    expect(Object.keys(MESSAGES.en.periods.granularity).sort()).toEqual([...REPORTING_PERIODS].sort());
    expect(Object.keys(MESSAGES.en.periods.values).sort()).toEqual(Object.values(PERIOD_VALUES).flat().sort());
  });

  it("English labels are the canonical values themselves — the screen reads as it did", () => {
    for (const c of CATEGORIES) expect(MESSAGES.en.categories[c]).toBe(c);
    for (const v of Object.values(PERIOD_VALUES).flat()) {
      expect(MESSAGES.en.periods.values[v as keyof typeof MESSAGES.en.periods.values]).toBe(v);
    }
  });
});


describe('factor web consumer vocabularies', () => {
  it.each(SUPPORTED_LOCALES)('%s covers every contract value exactly', (locale) => {
    const messages = MESSAGES[locale];
    const activities = [...new Set(Object.values(CATEGORY_ACTIVITY_TYPES)
      .flatMap((category) => category.types.map((type) => type.value)))];
    expect(Object.keys(messages.dataEntry.activityTypes).sort()).toEqual(activities.sort());
    expect(Object.keys(messages.dataEntry.bulkColumns).sort()).toEqual([...BULK_UPLOAD_COLUMNS].sort());
    expect(Object.keys(messages.errors.bulkIssues).sort()).toEqual([...BULK_SUBMIT_ISSUE_CODES].sort());
    expect(Object.keys(messages.dataEntry.conversionNote.status).sort()).toEqual([...FACTOR_STATUSES].sort());
    expect(Object.keys(messages.dataEntry.conversionNote.basis).sort()).toEqual([...CALORIFIC_BASES].sort());
  });
});

describe("the value bound (LP4-04)", () => {
  it.each(SUPPORTED_LOCALES)("%s: activity_value_too_large states ACTIVITY_VALUE_MAX as that language writes it", (locale) => {
    // The sentence carries no param, so it spells the bound out: this keeps it
    // from going stale if the constant moves.
    const written = new Intl.NumberFormat(LOCALE_FORMAT_TAGS[locale]).format(ACTIVITY_VALUE_MAX);
    expect(MESSAGES[locale].errors.codes.activity_value_too_large).toContain(written);
  });

  it.each(SUPPORTED_LOCALES)("%s: volume_correction_out_of_range states the factor's bounds as that language writes them", (locale) => {
    const format = new Intl.NumberFormat(LOCALE_FORMAT_TAGS[locale]);
    const sentence = MESSAGES[locale].errors.codes.volume_correction_out_of_range;
    expect(sentence).toContain(format.format(VOLUME_CORRECTION_FACTOR_MIN));
    expect(sentence).toContain(format.format(VOLUME_CORRECTION_FACTOR_MAX));
  });
});

describe("the bulk import's issue labels (LP4-04)", () => {
  // The template import's codes and a fuel upload's row codes (inc28-fuel-bulk)
  // share the namespace; the hold reasons reuse the template import's names.
  const ISSUE_CODES = [...new Set<string>([...BULK_UPLOAD_ISSUE_CODES, ...FUEL_ROW_ISSUE_CODES])];
  it.each(SUPPORTED_LOCALES)("%s: a fuel reference over the limit names the limit the contract holds", (locale) => {
    const labels = MESSAGES[locale].errors.bulkUploadIssues as Record<string, string>;
    expect(labels.fuel_reference_too_long).toContain(String(FUEL_INVOICE_REF_MAX_LENGTH));
  });

  it.each(SUPPORTED_LOCALES)("%s: one non-empty, distinct label per BULK_UPLOAD_ISSUE_CODES and FUEL_ROW_ISSUE_CODES entry, and no stray", (locale) => {
    const labels = MESSAGES[locale].errors.bulkUploadIssues as Record<string, string>;
    expect(Object.keys(labels).sort()).toEqual([...ISSUE_CODES].sort());
    expect(Object.values(labels).every((v) => v.trim() !== "")).toBe(true);
    expect(new Set(Object.values(labels)).size).toBe(ISSUE_CODES.length);
  });
});

describe("the fuel files vocabularies (inc28-fuel-bulk)", () => {
  it.each(SUPPORTED_LOCALES)("%s: one word per fuel source, usage, fuel, row state, batch status, preview outcome and account state", (locale) => {
    const fuel = MESSAGES[locale].fuelFiles;
    expect(Object.keys(fuel.sources).sort()).toEqual([...FUEL_SOURCES].sort());
    expect(Object.keys(fuel.usages).sort()).toEqual([...FUEL_USAGES, FUEL_MARINE_USAGE].sort());
    expect(Object.keys(fuel.fuels).sort()).toEqual([...MANUAL_FUELS].sort());
    expect(Object.keys(fuel.rowStates).sort()).toEqual([...FUEL_ROW_STATES].sort());
    expect(Object.keys(fuel.batchStatus).sort()).toEqual([...FUEL_BATCH_STATUSES].sort());
    expect(Object.keys(fuel.previewOutcomes).sort()).toEqual([...FUEL_PREVIEW_OUTCOMES].sort());
    expect(Object.keys(fuel.accountStates).sort()).toEqual([...FUEL_ACCOUNT_STATES].sort());
  });

  it("names every fuel row code in both languages, as a bulk upload issue", () => {
    for (const locale of SUPPORTED_LOCALES) {
      const issues = MESSAGES[locale].errors.bulkUploadIssues as Record<string, string>;
      for (const code of FUEL_ROW_ISSUE_CODES) expect(issues[code], `${locale} ${code}`).toBeTruthy();
    }
  });
});

describe("the shared vocabularies (LP4-04 slice 2)", () => {
  it.each(SUPPORTED_LOCALES)("%s: one status word per ACTIVITY_RECORD_STATUSES entry, as a badge and inside a sentence", (locale) => {
    const statuses = MESSAGES[locale].recordStatus;
    expect(Object.keys(statuses.label).sort()).toEqual([...ACTIVITY_RECORD_STATUSES].sort());
    expect(Object.keys(statuses.inline).sort()).toEqual([...ACTIVITY_RECORD_STATUSES].sort());
  });

  it.each(SUPPORTED_LOCALES)("%s: one label per ACTIVITY_UNITS entry and one reason per blocked unit", (locale) => {
    const units = MESSAGES[locale].units;
    expect(Object.keys(units.label).sort()).toEqual(ACTIVITY_UNITS.map((u) => u.value).sort());
    expect(Object.keys(units.blocked).sort()).toEqual(ACTIVITY_UNITS.filter((u) => u.blocked).map((u) => u.value).sort());
  });

  it("English is the contract's own wording, unchanged (units, blocked reasons, geography names)", () => {
    const en = MESSAGES.en;
    for (const unit of ACTIVITY_UNITS) {
      expect(en.units.label[unit.value as keyof typeof en.units.label], unit.value).toBe(unit.label);
      if (unit.blocked) expect(en.units.blocked[unit.value as keyof typeof en.units.blocked]).toBe(unit.blocked);
    }
    expect(en.geography).toEqual(GEOGRAPHY_LABELS);
  });

  it.each(SUPPORTED_LOCALES)("%s: one name per GEOGRAPHY_CODES entry", (locale) => {
    expect(Object.keys(MESSAGES[locale].geography).sort()).toEqual([...GEOGRAPHY_CODES].sort());
  });

  it.each(SUPPORTED_LOCALES)("%s: every Additional context field has its label, its placeholder when it shows one, and its options' labels", (locale) => {
    const context = MESSAGES[locale].dataEntry.context as unknown as Record<string, Record<string, { label?: string; placeholder?: string }>>;
    const options = MESSAGES[locale].dataEntry.context.options as Record<string, string>;
    const shared = new Set<string>();
    for (const [set, fields] of Object.entries(CONTEXT_FIELDS)) {
      // A set's words are its own fields'; a shared field's are under `shared` (BUG-16).
      expect(Object.keys(context[set] ?? {}).sort(), set).toEqual(fields.filter((f) => !f.shared).map((f) => f.id).sort());
      for (const field of fields) {
        if (field.shared) shared.add(field.id);
        const words = context[field.shared ? "shared" : set];
        expect(words[field.id].label, `${set}.${field.id}`).toBeTruthy();
        expect(words[field.id].placeholder !== undefined, `${set}.${field.id} placeholder`).toBe(field.placeholder === true);
        for (const option of field.options ?? []) {
          if (option.key) expect(options[option.key], `${set}.${field.id}.${option.value}`).toBeTruthy();
        }
      }
    }
    expect(Object.keys(context.shared).sort()).toEqual([...shared].sort());
  });

  it("names the invoice number and the supplier in both languages (BUG-16)", () => {
    expect(MESSAGES.en.dataEntry.context.shared.invoice_no.label).toBe("Invoice number");
    expect(MESSAGES.en.dataEntry.context.shared.supplier.label).toBe("Supplier");
    expect(MESSAGES.tr.dataEntry.context.shared.invoice_no.label).toBe("Fatura no");
    expect(MESSAGES.tr.dataEntry.context.shared.supplier.label).toBe("Tedarikçi");
  });
});

describe("the dashboard and Emissions vocabularies (LP4-04 slice 2 PR B)", () => {
  it.each(SUPPORTED_LOCALES)("%s: one word per TargetStatus, TargetBasis and intensity metric", (locale) => {
    const m = MESSAGES[locale];
    expect(Object.keys(m.targetStatus).sort()).toEqual([...TARGET_STATUSES].sort());
    expect(Object.keys(m.targetBasis).sort()).toEqual([...TARGET_BASES].sort());
    expect(Object.keys(m.intensityMetrics).sort()).toEqual([...INTENSITY_METRIC_KEYS].sort());
    // LP4-04 slice 2 PR C: a subsidiary's status, one word per SUBSIDIARY_STATUSES entry.
    expect(Object.keys(m.subsidiaryStatus).sort()).toEqual([...SUBSIDIARY_STATUSES].sort());
  });

  it("English is the contract's own wording, unchanged (metric labels, the reporting entity's phrases)", () => {
    const en = MESSAGES.en;
    for (const key of INTENSITY_METRIC_KEYS) expect(en.intensityMetrics[key], key).toBe(INTENSITY_METRIC_META[key].label);
    // The generated report prints shared-types' phrases; the screens print these.
    expect(en.common.entity.wholeCompany).toBe(WHOLE_COMPANY_ENTITY_LABEL);
    // Phase 3 (design D8): the screens name a location "Location", the report
    // keeps "Facility" until its renderer's next revision.
    expect(en.common.entity.unnamedSite).toBe(UNNAMED_SITE_ENTITY_LABEL.replace('Facility', 'Location'));
  });

  it.each(SUPPORTED_LOCALES)("%s: a short matrix header and a label per category", (locale) => {
    expect(Object.keys(MESSAGES[locale].dashboard.matrix.short).sort()).toEqual([...CATEGORIES].sort());
  });
});

describe("rich text (LP4-04 slice 2 PR B)", () => {
  // `args()` reads only {arguments}: a Turkish message that lost <strong> or
  // <actor> would pass it, and `t.rich` would then drop or garble the text.
  const tags = (message: string) => (message.match(/<\/?\w+>/g) ?? []).sort();
  it.each(SUPPORTED_LOCALES.filter((l) => l !== "en"))("%s carries every message's tags", (locale) => {
    const other = leaves(MESSAGES[locale]);
    for (const [key, message] of leaves(MESSAGES.en)) {
      expect(tags(other.get(key) ?? ""), key).toEqual(tags(message));
    }
  });
});

describe("the provenance banners (QA L10)", () => {
  // Reports and Emissions said every figure came from "prototype demo emission
  // factors" while the TR releases priced them as authoritative. Standing is a
  // figure's: the fixed banners call nothing prototype and claim no authority,
  // and the data-driven warning (`nonAuthoritative`, shown only when the
  // summary counts such figures) names placeholders explicitly.
  const qualifier = { en: /need not all be authoritative/, tr: /hepsi yetkili olmayabilir/ } as const;
  const placeholder = { en: /placeholder \(demo\)/, tr: /yer tutucu \(demo\)/ } as const;
  it.each(SUPPORTED_LOCALES)("%s: the fixed banners call nothing prototype or demo, and say standing varies", (locale) => {
    for (const banner of [MESSAGES[locale].reports.provenance, MESSAGES[locale].emissions.banner]) {
      expect(banner).not.toMatch(/prototyp|prototip|demo/i);
      expect(banner).toMatch(qualifier[locale]);
    }
  });
  it.each(SUPPORTED_LOCALES)("%s: the warning for non-authoritative figures says placeholder (demo) on both screens", (locale) => {
    const m = MESSAGES[locale];
    for (const warning of [m.reports.nonAuthoritative, m.emissions.nonAuthoritative, m.emissions.nonAuthoritativeTrends]) {
      expect(warning).toMatch(placeholder[locale]);
    }
  });
});

describe("a withdrawn record's wording (UAT round 2, BUG-R2-12)", () => {
  it("no dashboard or Emissions message calls a withdrawn record one that counts towards nothing", () => {
    for (const namespace of ["dashboard", "emissions"] as const) {
      for (const [key, message] of leaves(MESSAGES.tr[namespace], namespace)) {
        expect(message, key).not.toMatch(/hiçbir şeye sayılmaz/);
      }
      for (const [key, message] of leaves(MESSAGES.en[namespace], namespace)) {
        expect(message, key).not.toMatch(/towards? nothing/);
      }
    }
  });

  it("says the record is not included in the calculation, in both languages", () => {
    const { tr, en } = MESSAGES;
    for (const message of [tr.dashboard.cell.withdrawnOne, tr.dashboard.cell.withdrawnMany]) {
      expect(message).toContain("hesaplamaya dahil edilmedi");
    }
    for (const message of [tr.emissions.void.withdrawnNoFigure, tr.emissions.void.staysOnTrail]) {
      expect(message).toMatch(/hesaplamaya dahil edilm(iyor|ez)/);
    }
    for (const message of [en.dashboard.cell.withdrawnOne, en.dashboard.cell.withdrawnMany, en.emissions.void.withdrawnNoFigure, en.emissions.void.staysOnTrail]) {
      expect(message).toContain("not included in the calculation");
    }
  });
});
