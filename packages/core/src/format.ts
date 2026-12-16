/** Plain-language formatting used by the bot. */
import { formatUnits, parseUnits } from "viem";
import { ONE_DAY } from "./constants.ts";

/**
 * "1,240.52 ICNT". Amounts under 0.01 show as "under 0.01 ICNT" (no "<": the text often goes into
 * Telegram HTML, where "<" starts a tag); zero as "0 ICNT".
 */
export function icnt(wei: bigint, digits = 2): string {
  if (wei === 0n) return "0 ICNT";
  const value = Number(formatUnits(wei, 18));
  if (value > 0 && value < 10 ** -digits) return `under ${(10 ** -digits).toFixed(digits)} ICNT`;
  return `${value.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })} ICNT`;
}

/** Parses a user-typed ICNT amount ("100", "1,240.5") to wei. Throws on bad input. */
export function parseIcnt(text: string): bigint {
  const clean = text.replace(/,/g, "").trim();
  if (!/^\d+(\.\d{1,18})?$/.test(clean)) throw new Error(`"${text}" is not an ICNT amount`);
  return parseUnits(clean, 18);
}

/** 1e18 = 100% → "21.9%". */
export function percent(rate: bigint, digits = 1): string {
  return `${(Number(formatUnits(rate, 18)) * 100).toFixed(digits)}%`;
}

/** "3 Feb 2027" in UTC. */
export function date(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}

/** "in 3 days", "in 5 hours", "2 days ago". */
export function relative(unixSeconds: number, now: number): string {
  const diff = unixSeconds - now;
  const abs = Math.abs(diff);
  const [value, unit] = abs >= ONE_DAY ? [Math.round(abs / ONE_DAY), "day"] : abs >= 3600 ? [Math.round(abs / 3600), "hour"] : [Math.max(1, Math.round(abs / 60)), "minute"];
  const text = `${value} ${unit}${value === 1 ? "" : "s"}`;
  return diff >= 0 ? `in ${text}` : `${text} ago`;
}

/** "0x1234…5678". */
export function shortAddress(address: string): string {
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}
