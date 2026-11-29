import { describe, expect, it } from "vitest";
import { MESSAGES } from "@/messages";
import { FIRE_SUPPRESSION_EVIDENCE } from "./evidence-vault";

// calc-engine-v2-1-conformance, task 5.2 (specification v2.1 §2.5 B 4; INC-2.9 §2).
describe("the fire suppression evidence list", () => {
  it("names six documents: the three of INC-2.9 and the three of specification v2.1", () => {
    expect(FIRE_SUPPRESSION_EVIDENCE).toEqual(["trackingSheet", "drawings", "photos", "inventoryList", "inspectionForm", "serviceReport"]);
  });

  it.each(["en", "tr"] as const)("%s words each one and says no invoice is asked for", (locale) => {
    const note = MESSAGES[locale].evidence.fireSuppressionNote as Record<string, string>;
    for (const key of FIRE_SUPPRESSION_EVIDENCE) expect(note[key], key).toBeTruthy();
    expect(note.noInvoice).toMatch(locale === "en" ? /No invoice is asked for/ : /Fatura aranmaz/);
    expect(note.inventoryList).toMatch(locale === "en" ? /Signed fire equipment inventory list/ : /İmzalı yangın ekipman envanter listesi/);
    expect(note.serviceReport).toMatch(locale === "en" ? /Refill or drill service report/ : /Dolum ya da tatbikat servis tutanağı/);
  });
});
