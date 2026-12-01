import { describe, expect, it } from "vitest";
import { formatLitres, formatLitresText, plainLitres } from "./fuel-litres";

describe("litres printed from their text, never a float", () => {
  const en = (v: bigint) => new Intl.NumberFormat("en-GB", { maximumFractionDigits: 0 }).format(v);
  const tr = (v: bigint) => new Intl.NumberFormat("tr-TR", { maximumFractionDigits: 0 }).format(v);
  it("keeps every decimal, groups the whole part, and writes out an exponent", () => {
    expect(formatLitresText("0.000000000000000000001", en, ".")).toBe("0.000000000000000000001");
    expect(formatLitresText("15973.750", en, ".")).toBe("15,973.75");
    expect(formatLitresText("15973.750", tr, ",")).toBe("15.973,75");
    expect(formatLitresText("1e-7", en, ".")).toBe("0.0000001");
    expect(formatLitresText("40", tr, ",")).toBe("40");
    // A whole part past 2^53 keeps every digit.
    expect(formatLitresText("9007199254740993.25", tr, ",")).toBe("9.007.199.254.740.993,25");
    expect(plainLitres("abc")).toBeNull();
  });

  it("prints in the reader's locale, and shows anything unreadable as sent", () => {
    expect(formatLitres("1168.50", "en")).toBe("1,168.5");
    expect(formatLitres("1168.50", "tr")).toBe("1.168,5");
    expect(formatLitres("0.0004", "en")).toBe("0.0004");
    expect(formatLitres("n/a", "en")).toBe("n/a");
  });
});
