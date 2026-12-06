import { describe, expect, it } from "vitest";
import { gasCompositionRows, gasCompositionWords, readGasComposition } from "./network-gas-view";
import { formatDecimalInput } from "@/lib/i18n/number";
import { MESSAGES } from "@/messages";
import { createTranslator } from "use-intl/core";

// calc-engine-v2-1-conformance, task 3.7 (specification v2.1 §2.4).
describe("the company page's gas composition rows", () => {
  const today = new Date("2026-11-29T12:00:00");
  const dto = {
    subsidiaryId: "company-a",
    compositions: [{ active: true, subsidiaryId: "company-a", reportingYear: 2025, densityKgPerSm3: 0.75, methaneShare: 0.96, updatedBy: "u", updatedAt: "" }],
    defaults: [2024, 2025, 2026].map((reportingYear) => ({ reportingYear, densityKgPerSm3: 0.7409, methaneShare: 0.92, edition: "E" })),
  };

  it("lists every offered year, newest first, the company's values on its year and the default beside the others", () => {
    const rows = gasCompositionRows(dto, today);
    expect(rows.map((r) => r.year)).toEqual([2026, 2025, 2024, 2023, 2022, 2021, 2020, 2019, 2018, 2017, 2016]);
    expect(rows.find((r) => r.year === 2025)).toEqual({
      year: 2025, own: { densityKgPerSm3: 0.75, methaneShare: 0.96 }, fallback: { densityKgPerSm3: 0.7409, methaneShare: 0.92 },
    });
    expect(rows.find((r) => r.year === 2024)).toMatchObject({ own: null, fallback: { densityKgPerSm3: 0.7409 } });
    expect(rows.find((r) => r.year === 2020)).toMatchObject({ own: null, fallback: null });
  });

  it("keeps a held year the picker no longer offers", () => {
    const old = { ...dto, compositions: [{ ...dto.compositions[0], reportingYear: 2010 }] };
    expect(gasCompositionRows(old, today).at(-1)).toMatchObject({ year: 2010, own: { densityKgPerSm3: 0.75 } });
  });
});

describe("reading a typed gas composition", () => {
  it.each([
    ["en", "0.75", "0.96", { densityKgPerSm3: 0.75, methaneShare: 0.96 }],
    ["tr", "0,75", "0,96", { densityKgPerSm3: 0.75, methaneShare: 0.96 }],
    ["en", "0.7409", "1", { densityKgPerSm3: 0.7409, methaneShare: 1 }],
  ] as const)("%s reads %s and %s", (locale, density, share, value) => {
    expect(readGasComposition(density, share, locale)).toEqual({ ok: true, value });
  });

  it.each([
    ["a share typed as a percentage", "0.75", "92", "share_invalid"],
    ["a zero share", "0.75", "0", "share_invalid"],
    ["a zero density", "0", "0.96", "density_invalid"],
    ["an empty density", "", "0.96", "density_invalid"],
    ["text", "abc", "0.96", "density_invalid"],
  ] as const)("refuses %s", (_case, density, share, issue) => {
    expect(readGasComposition(density, share, "en")).toEqual({ ok: false, issue });
  });
});

describe("the scaled leakage volume's composition row", () => {
  it.each([
    ["en", "The company's own 0.75 kg/Sm³ and methane share 0.96: the volume × 1.05629"],
    ["tr", "Şirketin kendi 0,75 kg/Sm³ yoğunluğu ve 0,96 metan oranı: hacim × 1,05629"],
  ] as const)("%s names the values and the multiplier", (locale, expected) => {
    const t = createTranslator({ locale, messages: MESSAGES[locale] });
    const words = gasCompositionWords({ densityKgPerSm3: 0.75, methaneShare: 0.96, ratio: (0.75 * 0.96) / (0.7409 * 0.92) }, locale);
    expect(t("dataEntry.preview.gasCompositionValue", words)).toBe(expected);
    expect(t("emissions.drawer.gasCompositionValue", words)).toBe(expected);
  });
});

// Review of 3547cd7e: specification v2.1 §2.6 on screen.
describe("an electricity figure's market-based result", () => {
  it.each([
    ["en", "No market-based result"],
    ["tr", "Piyasa bazlı sonuç bulunmamaktadır"],
  ] as const)("%s says there is none, on the preview and the Emissions drawer", (locale, expected) => {
    const t = createTranslator({ locale, messages: MESSAGES[locale] });
    expect(t("dataEntry.preview.noMarketBased")).toBe(expected);
    expect(t("emissions.drawer.noMarketBased")).toBe(expected);
  });
});

// Review of 3547cd7e: a value opened for editing and saved untouched is the stored one.
describe("an opened composition, saved untouched", () => {
  it.each(["en", "tr"] as const)("%s reads back exactly what was stored", (locale) => {
    for (const [density, share] of [[0.73068, 0.92], [0.7409000000000001, 0.9600000000000001], [0.1 + 0.2, 1]]) {
      const read = readGasComposition(formatDecimalInput(density, locale), formatDecimalInput(share, locale), locale);
      expect(read).toEqual({ ok: true, value: { densityKgPerSm3: density, methaneShare: share } });
    }
  });
});
