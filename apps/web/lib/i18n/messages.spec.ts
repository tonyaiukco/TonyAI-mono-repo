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
  CATEGORIES,
  CATEGORY_ACTIVITY_TYPES,
  BULK_SUBMIT_ISSUE_CODES,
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
  FUEL_BATCH_STATUSES,
  FUEL_MARINE_USAGE,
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
      // A fuel spelled alike, a unit format and a count format with no words (inc28-fuel-bulk, phase3 package card).
      ...['fuels.lpg', 'litres', 'card.uploadCount'].map((key) => `fuel.${key}`),
      // A fuel spelled alike, a unit format and two formats with no words (phase3 bulk upload).
      ...['fuels.lpg', 'units.litres', 'recent.packageCount', 'preview.invalidFor'].map((key) => `bulkFlow.${key}`),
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
    for (const c of CATEGORIES) expect(MESSAGES.en.categories[c]).toBe(c === "Fuel" ? "Other fuels" : c === "Fugitive Gas" ? "Network natural gas leakage" : c);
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

describe("the fuel vocabularies (inc28-fuel-bulk; phase3 fuel-batch-review)", () => {
  it.each(SUPPORTED_LOCALES)("%s: one word per usage, fuel and package status, and one approver per kind", (locale) => {
    const fuel = MESSAGES[locale].fuel;
    expect(Object.keys(fuel.usages).sort()).toEqual([...FUEL_USAGES, FUEL_MARINE_USAGE].sort());
    expect(Object.keys(fuel.fuels).sort()).toEqual([...MANUAL_FUELS].sort());
    expect(Object.keys(fuel.status).sort()).toEqual([...FUEL_BATCH_STATUSES].sort());
    expect(Object.keys(fuel.card.approver).sort()).toEqual(["masterkey", "super_admin"]);
  });

  it("keeps no Fuel files, provider, account, tray or take-over copy (phase3 task 10.5)", () => {
    for (const locale of SUPPORTED_LOCALES) {
      expect(Object.keys(MESSAGES[locale])).not.toContain("fuelFiles");
      expect(Object.keys(MESSAGES[locale].nav)).not.toContain("fuelFiles");
      const text = JSON.stringify(MESSAGES[locale].fuel);
      for (const word of ["Shell", "Petrol Ofisi", "tray", "takeOver", "accounts", "/fuel-files"]) expect(text, `${locale} ${word}`).not.toContain(word);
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

  it("the company chart names a location \"konum\" in Turkish, as the side panel does (owner decision D-20261209-02)", () => {
    const chart = MESSAGES.tr.subsidiaries.chart;
    expect(chart.locations).toBe("{count} konum");
    expect(chart.search).toBe("Şirket veya konum ara");
    expect(JSON.stringify(chart)).not.toMatch(/lokasyon/i);
  });

  it("no Turkish screen says \"lokasyon\"; every one says \"konum\" (owner decision D-20261209-03)", () => {
    for (const [namespace, copy] of Object.entries(MESSAGES.tr)) {
      expect(JSON.stringify(copy), namespace).not.toMatch(/lokasyon/i);
    }
    expect(MESSAGES.tr.bulkFlow.preview.entity).toBe("Şirket ya da konum");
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

describe("operational screens omit the retired notices", () => {
  it.each(SUPPORTED_LOCALES)("%s omits standing banners and counters", (locale) => {
    expect(MESSAGES[locale].reports).not.toHaveProperty("provenance");
    expect(MESSAGES[locale].emissions).not.toHaveProperty("banner");
    for (const namespace of ["reports", "emissions", "dashboard", "targets"] as const) {
      expect(MESSAGES[locale][namespace]).not.toHaveProperty("nonAuthoritative");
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

import { slotDescription } from "../completeness-view";
import { copyFor, recordWordsFor } from "./testing";

it.each(["en", "tr"] as const)(
  "keeps open invoice slots neutral and location actions specific in %s",
  (locale) => {
    const messages = MESSAGES[locale];
    const copy = { ...copyFor("completeness", locale), words: recordWordsFor(locale) };
    expect(slotDescription("open", copy)).toBe(messages.completeness.slot.open);
    expect(messages.dashboard.grid.open).toBe(messages.completeness.slot.open);
    expect(messages.dashboard.annual.entry.readOnly).toBe(locale === "tr" ? "Salt okunur" : "Read only");
    const locationCopy = [
      messages.subsidiaries.locations,
      messages.subsidiaries.closure,
      messages.companySelection.deletion,
      messages.dataEntry,
      messages.evidence,
      messages.onboarding,
      messages.dashboard.annual,
      messages.companySelection.visibility.actions,
      messages.common.entity.unnamedSite,
      messages.completeness.slot.company,
      messages.completeness.duplicateOne,
      messages.completeness.duplicateMany,
      ...Object.entries(messages.completeness.reason)
        .filter(([key]) => /^(unattributed|outOfScope)/.test(key))
        .map(([, text]) => text),
      ...Object.entries(messages.bulkFlow.values)
        .filter(([key]) => /^(fileEntity|fileEntityHint|noMatch|ambiguous|allEntities|uploadOnlyAnswers)$/.test(key))
        .map(([, text]) => text),
      messages.bulkFlow.preview.entity,
      messages.bulkFlow.preview.packagesHint,
      messages.recordTrail.fields.location,
      // Company retirement and its move warning do not describe location actions.
      ...Array.from(leaves(messages.subsidiaries))
        .filter(([key]) => /location|site|facility/i.test(key) ||
          (key.startsWith("companyTree.") && !/^companyTree\.(inactive|retire|actions\.retire|move\.holdsRecords)(\.|$)/.test(key)))
        .map(([, text]) => text),
      ...Object.entries(messages.errors.codes)
        .filter(([key]) => /location|node_move|deletion_has_children/.test(key))
        .map(([, text]) => text),
    ];
    if (locale === "en") expect(messages.errors.codes.location_operating_month_invalid).toContain("closure month");
    expect(locationCopy.flatMap((copy) => Array.from(leaves(copy).values())).join("\n")).not.toMatch(
      /pasif|kullanımdan|devre dışı|etkisizleştir|retir|deactivat|disabl|inactivat|inactive/i,
    );
  },
);
