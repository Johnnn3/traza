import { describe, expect, it } from "vitest";
import { formatFiat, formatUnits, formatUsd, mulDiv, parseMicro, parseUnits, unitsToDecimal } from "@/lib/money";

describe("money", () => {
  it("parses decimals exactly", () => {
    expect(parseMicro("0.1")).toBe(100_000n);
    expect(parseMicro("9007199254740993.000001")).toBe(9007199254740993000001n);
    expect(parseMicro(".5")).toBe(500_000n);
  });
  it("rejects anything that isn't a plain amount", () => {
    for (const bad of ["", ".", "-1", "1e3", "1,000", "abc", "1.0000001", "NaN", "0x10"]) expect(parseMicro(bad), bad).toBeNull();
    expect(parseUnits("1.5", 0)).toBeNull();
  });
  it("formats without rounding up", () => {
    expect(formatUsd(1_999_999n)).toBe("$1.99");
    expect(formatUsd(1_234_567_890_000n)).toBe("$1,234,567.89");
    expect(formatUsd(-2_500_000n)).toBe("-$2.50");
    expect(formatUsd(4_000n)).toBe("$0.004");
    expect(formatUnits(1_500_000n, 5)).toBe("15");
    expect(unitsToDecimal(1n, 9)).toBe("0.000000001");
  });
  it("formats known currencies and never guesses unknown ones", () => {
    expect(formatFiat(1250n, "EUR")).toBe("12.50 EUR");
    expect(formatFiat(1250n, "JPY")).toBe("1,250 JPY");
    expect(formatFiat(1250n, "XYZ")).toContain("minor units");
  });
  it("rounds division down", () => expect(mulDiv(10n, 10n, 3n)).toBe(33n));
});
