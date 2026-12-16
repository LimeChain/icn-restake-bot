import { describe, expect, it } from "vitest";
import { fromJson, toJson } from "../src/serialize.ts";
import { makeSnapshot } from "./fixtures.ts";

describe("snapshot JSON", () => {
  it("round-trips bigints exactly, including values beyond 2^53", () => {
    const s = makeSnapshot({ icntBalance: 123456789012345678901234567890n });
    expect(fromJson(toJson(s))).toEqual(s);
  });
  it("leaves ordinary objects alone", () => {
    expect(fromJson(toJson({ a: 1, b: "x", c: [1, 2] }))).toEqual({ a: 1, b: "x", c: [1, 2] });
  });
});
