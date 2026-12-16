import { describe, expect, it } from "vitest";
import { date, icnt, parseIcnt, percent, relative, shortAddress } from "../src/format.ts";

const ICNT = 10n ** 18n;

describe("format", () => {
  it("formats ICNT amounts", () => {
    expect(icnt(0n)).toBe("0 ICNT");
    expect(icnt(1240n * ICNT + ICNT / 2n)).toBe("1,240.50 ICNT");
    expect(icnt(1n)).toBe("under 0.01 ICNT");
    expect(icnt(250n * ICNT, 0)).toBe("250 ICNT");
  });
  it("parses typed amounts and rejects junk", () => {
    expect(parseIcnt("1,240.5")).toBe(1240n * ICNT + ICNT / 2n);
    expect(parseIcnt("100")).toBe(100n * ICNT);
    expect(() => parseIcnt("-5")).toThrow();
    expect(() => parseIcnt("abc")).toThrow();
    expect(() => parseIcnt("1e3")).toThrow();
  });
  it("formats rates, dates and times", () => {
    expect(percent((219n * ICNT) / 1000n)).toBe("21.9%");
    expect(date(Date.UTC(2027, 1, 3) / 1000)).toBe("3 Feb 2027");
    expect(relative(1000 + 3 * 86_400, 1000)).toBe("in 3 days");
    expect(relative(1000 - 7200, 1000)).toBe("2 hours ago");
    expect(shortAddress("0x1234567890abcdef1234567890abcdef12345678")).toBe("0x1234…5678");
  });
});
