import { describe, expect, it } from "vitest";
import { evaluateAlerts } from "../src/alerts.ts";
import { ICNT, NOW, clone, makeSnapshot } from "./fixtures.ts";

const settings = { claimableThreshold: 50n * ICNT };
const kinds = (r: { alerts: { kind: string }[] }) => r.alerts.map((a) => a.kind).sort();

describe("condition alerts", () => {
  it("alerts once when claimable rewards cross the threshold, then stays quiet", () => {
    const s = makeSnapshot(); // 60 ICNT claimable
    const first = evaluateAlerts(undefined, s, settings, new Set());
    expect(kinds(first)).toEqual(["claimable-over-threshold"]);
    expect(first.alerts[0]!.message).toContain("60.00 ICNT");
    const second = evaluateAlerts(s, s, settings, first.notified);
    expect(second.alerts).toEqual([]);
  });

  it("re-arms after rewards drop below the threshold (for example after a claim)", () => {
    const high = makeSnapshot();
    const low = clone(high);
    low.totals.claimableNow = 10n * ICNT;
    const a = evaluateAlerts(undefined, high, settings, new Set());
    const b = evaluateAlerts(high, low, settings, a.notified);
    expect(b.alerts).toEqual([]);
    const c = evaluateAlerts(low, high, settings, b.notified);
    expect(kinds(c)).toEqual(["claimable-over-threshold"]);
  });

  it("threshold 0 turns the reward alert off", () => {
    expect(evaluateAlerts(undefined, makeSnapshot(), { claimableThreshold: 0n }, new Set()).alerts).toEqual([]);
  });

  it("tells the user when a Link claim finishes its 90-day wait, summing claims that unlock together", () => {
    const s = makeSnapshot();
    s.linkStakes[0]!.claims = [
      { amount: 100n * ICNT, withdrawableAt: NOW - 60 },
      { amount: 50n * ICNT, withdrawableAt: NOW - 30 },
      { amount: 70n * ICNT, withdrawableAt: NOW + 86_400 },
    ];
    const r = evaluateAlerts(undefined, s, { claimableThreshold: 0n }, new Set());
    expect(kinds(r)).toEqual(["link-claims-ready"]);
    expect(r.alerts[0]!.message).toContain("150.00 ICNT");
  });

  it("covers lock end, idle Links, unclaimed one-time rewards and a paused protocol", () => {
    const s = makeSnapshot({ linksOwned: 5 });
    s.icnt[0]!.unlockAt = NOW - 1;
    s.totals.fixedRewardsAvailable = 381n * ICNT;
    s.protocol.paused = true;
    const r = evaluateAlerts(undefined, s, { claimableThreshold: 0n }, new Set());
    expect(kinds(r)).toEqual(["fixed-rewards", "idle-links", "lock-ended", "protocol-paused"]);
    expect(r.alerts.find((a) => a.kind === "idle-links")!.message).toContain("3 of your ICN Links aren't staked");
  });

  it("knows when an unstake or reclaim wait is over", () => {
    const s = makeSnapshot();
    s.linkStakes[0]!.unstakeReadyEra = 500n; // current era is 500
    s.icnt[0]!.nodes[0]!.reclaimReadyEra = 501n; // not yet
    const r = evaluateAlerts(undefined, s, { claimableThreshold: 0n }, new Set());
    expect(kinds(r)).toEqual(["links-unstake-ready"]);
  });
});

describe("change alerts", () => {
  it("reports node status changes, collateral drops and capacity changes", () => {
    const prev = makeSnapshot();
    const curr = clone(prev);
    curr.scalerNodes["7"]!.status = "Offboarded";
    curr.scalerNodes["7"]!.collateralAmount = 4_000n * ICNT;
    curr.scalerNodes["7"]!.totalCapacity = 120n;
    curr.hyperNodes["4"]!.active = false;
    const r = evaluateAlerts(prev, curr, { claimableThreshold: 0n }, new Set());
    expect(kinds(r)).toEqual(["node-capacity", "node-collateral-drop", "node-status", "node-status"]);
    expect(r.alerts.find((a) => a.kind === "node-collateral-drop")!.message).toContain("your staked ICNT is not affected");
    expect(r.alerts.some((a) => a.message === "HyperNode #4 is no longer active.")).toBe(true);
  });

  it("says nothing on the first snapshot of an address", () => {
    const r = evaluateAlerts(undefined, makeSnapshot(), { claimableThreshold: 0n }, new Set());
    expect(r.alerts.filter((a) => a.kind.startsWith("node-"))).toEqual([]);
  });
});
