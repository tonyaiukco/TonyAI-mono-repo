import { renderToStaticMarkup } from "react-dom/server";
import { IntlProvider } from "use-intl";
import { describe, expect, it } from "vitest";
import { MESSAGES } from "@/messages";
import type { BulkValuesDTO } from "@/lib/types";
import { AllocationSummary } from "./allocation-summary";

describe.each(["en", "tr"] as const)("fuel allocation in %s", locale => {
  function render(props: Pick<BulkValuesDTO, "pricing" | "boundaryExclusions">) {
    return renderToStaticMarkup(<IntlProvider locale={locale} messages={MESSAGES[locale]}>
      <AllocationSummary {...props} companyName={id => id === "north" ? "North" : "South"} />
    </IntlProvider>);
  }

  it("preserves server precision, company totals, LPG and each excluded year", () => {
    const html = render({
      pricing: { state: "settled", companies: [
        { subsidiaryId: "north", litres: "1234.56789", tCo2e: 0.00002345,
          fuels: [{ fuel: "lpg", litres: "1234.56789", tCo2e: 0.00002345 }] },
        { subsidiaryId: "south", litres: "20", tCo2e: 0.15,
          fuels: [{ fuel: "diesel", litres: "20", tCo2e: 0.15 }] },
      ] },
      boundaryExclusions: [{ subsidiaryId: "north", reportingYear: 2024, rows: 3 },
        { subsidiaryId: "south", reportingYear: 2025, rows: 1 }],
    });
    expect(html).toContain("North · 2024");
    expect(html).toContain("South · 2025");
    expect(html).toContain(MESSAGES[locale].fuel.fuels.lpg);
    expect(html).toContain(locale === "tr" ? "1.234,56789" : "1,234.56789");
    expect(html).toContain(locale === "tr" ? "0,00002345" : "0.00002345");
  });

  it("shows the pricing error without a fabricated amount and tolerates legacy summaries", () => {
    const html = render({ pricing: { state: "unavailable" } });
    expect(html).toContain(MESSAGES[locale].errors.codes.bulk_pricing_unavailable);
    expect(html).not.toContain("<table");
    expect(render({})).toBe("");
  });
});
