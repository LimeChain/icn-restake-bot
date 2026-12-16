import { describe, expect, it } from "vitest";
import { decodeFunctionData, type Hex } from "viem";
import { hpDelegationAbi, icnTokenAbi, linkRewardsAbi } from "@icn-agent-toolkit/core";
import { CLAIM_BEFORE_UNLOCK_DAYS, planRestake, rotationTarget, splitRewards, validateSettings, type LinkGroup } from "../src/plan.ts";
import { ICNT, NOW, clone, makeSnapshot } from "../../core/test/fixtures.ts";

const settings = { targets: [{ nodeId: 7n, weight: 1 }], lockDays: 360, minAmount: 0n };
const MAX = 2n ** 256n - 1n;
const abi = [...linkRewardsAbi, ...hpDelegationAbi, ...icnTokenAbi];
const decode = (data: Hex) => decodeFunctionData({ abi, data }) as { functionName: string; args: readonly unknown[] };

describe("planRestake", () => {
  it("claims and restakes Link rewards (pending + waiting claims) and ICNT rewards, in order", () => {
    const plan = planRestake(makeSnapshot(), settings, MAX);
    expect(plan.calls.map((c) => decode(c.data).functionName)).toEqual([
      "claimRewards", "batchDelegateRewards", "batchInitiateDelegationRewardsClaim", "claimDelegationRewards", "delegateCollateral",
    ]);
    expect(plan.linkAmount).toBe(160n * ICNT); // 40 pending + 120 already waiting
    expect(plan.icntAmount).toBe(20n * ICNT);
    expect(plan.total).toBe(180n * ICNT);
    const restake = decode(plan.calls[1]!.data).args;
    expect(restake).toEqual([[0n, 0n], [1, 1], [1n, 0n], 7n, 360n * 86_400n]); // new claim (index 1) first: descending
    expect(decode(plan.calls[3]!.data).args).toEqual([0n]);
    expect(decode(plan.calls[4]!.data).args).toEqual([7n, 20n * ICNT, 360n * 86_400n]);
  });

  it("sorts claims descending by node type, stake index, claim index across stakes", () => {
    const s = makeSnapshot();
    const sn = { ...clone(s.linkStakes[0]!), nodeType: "ScalerNode" as const, nodeTypeId: 0 as const, stakeIndex: 3, claims: [] };
    const hn2 = { ...clone(s.linkStakes[0]!), stakeIndex: 2, claims: [{ amount: ICNT, withdrawableAt: NOW + 1 }] };
    s.linkStakes.push(sn, hn2);
    const args = decode(planRestake(s, settings, MAX).calls.find((c) => decode(c.data).functionName === "batchDelegateRewards")!.data).args;
    expect(args.slice(0, 3)).toEqual([[2n, 2n, 0n, 0n, 3n], [1, 1, 1, 1, 0], [1n, 0n, 1n, 0n, 0n]]);
  });

  it("collects ready ICNT claims too, highest index first, and adds one new combined claim", () => {
    const s = makeSnapshot();
    s.icntPendingClaims = [
      { amount: 5n * ICNT, unlockAt: NOW - 10 },
      { amount: 7n * ICNT, unlockAt: NOW + 3_600 }, // not ready yet
      { amount: 3n * ICNT, unlockAt: NOW - 10 },
    ];
    const plan = planRestake(s, settings, MAX);
    const claims = plan.calls.filter((c) => decode(c.data).functionName === "claimDelegationRewards").map((c) => decode(c.data).args[0]);
    expect(claims).toEqual([3n, 2n, 0n]);
    expect(plan.icntAmount).toBe(28n * ICNT);
  });

  it("approves exactly the amount when the allowance is too small", () => {
    const plan = planRestake(makeSnapshot(), settings, 1n);
    const approve = plan.calls.find((c) => decode(c.data).functionName === "approve")!;
    expect(decode(approve.data).args[1]).toBe(20n * ICNT);
    expect(plan.approval).toBe(20n * ICNT);
  });

  it("does nothing below the minimum, with nothing to claim, or while ICN is paused", () => {
    expect(planRestake(makeSnapshot(), { ...settings, minAmount: 1_000n * ICNT }, MAX)).toMatchObject({ calls: [], nothingToDo: "Rewards are below your minimum." });
    const none = makeSnapshot({ linkStakes: [], icnt: [] });
    expect(planRestake(none, settings, MAX).calls).toEqual([]);
    const paused = makeSnapshot();
    paused.protocol.paused = true;
    expect(planRestake(paused, settings, MAX).nothingToDo).toContain("paused");
  });

  it("refuses locks a Link restake can't use", () => {
    expect(() => planRestake(makeSnapshot(), { ...settings, lockDays: 30 }, MAX)).toThrow();
  });

  it("refuses bad node lists", () => {
    const base = { lockDays: 360, minAmount: 0n };
    expect(() => validateSettings({ ...base, targets: [] })).toThrow();
    expect(() => validateSettings({ ...base, targets: [1, 2, 3, 4, 5, 6].map((n) => ({ nodeId: BigInt(n), weight: 1 })) })).toThrow();
    expect(() => validateSettings({ ...base, targets: [{ nodeId: 1n, weight: 1 }, { nodeId: 1n, weight: 2 }] })).toThrow();
    expect(() => validateSettings({ ...base, targets: [{ nodeId: 1n, weight: 0 }] })).toThrow();
  });
});

describe("splitting over several nodes", () => {
  const three = { targets: [{ nodeId: 1n, weight: 1 }, { nodeId: 8n, weight: 1 }, { nodeId: 9n, weight: 1 }], lockDays: 360, minAmount: 0n };

  it("puts a Link's rewards on one node whole and evens out with ICNT rewards", () => {
    // Fixture: 160 ICNT of Link rewards from one Link, 20 ICNT of ICNT rewards. Goal 60 each.
    const plan = planRestake(makeSnapshot(), three, MAX);
    expect(plan.allocations.map((a) => [a.nodeId, a.linkAmount, a.icntAmount])).toEqual([
      [1n, 160n * ICNT, 0n], [8n, 0n, 10n * ICNT], [9n, 0n, 10n * ICNT],
    ]);
    const names = plan.calls.map((c) => decode(c.data).functionName);
    expect(names.filter((n) => n === "batchDelegateRewards")).toHaveLength(1);
    const stakes = plan.calls.filter((c) => decode(c.data).functionName === "delegateCollateral").map((c) => decode(c.data).args.slice(0, 2));
    expect(stakes).toEqual([[8n, 10n * ICNT], [9n, 10n * ICNT]]);
    // Every ICNT reward is staked, none twice.
    expect(plan.allocations.reduce((a, x) => a + x.icntAmount, 0n)).toBe(plan.icntAmount);
  });

  it("splits ICNT rewards exactly by weight when there are no Link rewards", () => {
    const s = makeSnapshot({ linkStakes: [] });
    s.icnt[0]!.nodes[0]!.unclaimedRewards = 100n * ICNT;
    const plan = planRestake(s, { ...three, targets: [{ nodeId: 1n, weight: 50 }, { nodeId: 8n, weight: 30 }, { nodeId: 9n, weight: 20 }] }, MAX);
    expect(plan.allocations.map((a) => a.icntAmount)).toEqual([50n * ICNT, 30n * ICNT, 20n * ICNT]);
  });

  it("hands out several Links in contract order, one restake call per node, and keeps all rewards", () => {
    const g = (stakeIndex: number, amount: bigint): LinkGroup => ({ nodeTypeId: 1, stakeIndex, claimIndexes: [0], amount });
    const groups = [g(5, 50n), g(4, 50n), g(3, 50n), g(2, 50n), g(1, 50n), g(0, 50n)];
    const r = splitRewards(groups, 30n, [{ nodeId: 1n, weight: 1 }, { nodeId: 2n, weight: 1 }]);
    expect(r.linkCalls.map((c) => [c.nodeId, c.groups.map((x) => x.stakeIndex)])).toEqual([[1n, [5, 4, 3]], [2n, [2, 1, 0]]]);
    expect(r.allocations.map((a) => a.linkAmount + a.icntAmount)).toEqual([165n, 165n]);
  });

  it("never loses wei to rounding", () => {
    const r = splitRewards([], 1_000_000_000_000_000_001n, [{ nodeId: 1n, weight: 1 }, { nodeId: 2n, weight: 1 }, { nodeId: 3n, weight: 1 }]);
    expect(r.allocations.reduce((a, x) => a + x.icntAmount, 0n)).toBe(1_000_000_000_000_000_001n);
  });
});

describe("taking turns (rotation)", () => {
  const three = { targets: [{ nodeId: 1n, weight: 1 }, { nodeId: 8n, weight: 1 }, { nodeId: 9n, weight: 1 }], lockDays: 360, minAmount: 0n };

  it("goes round the nodes in order, and by weight when shares differ", () => {
    expect([0, 1, 2, 3, 4, 5].map((r) => rotationTarget(three.targets, r).nodeId)).toEqual([1n, 8n, 9n, 1n, 8n, 9n]);
    const weighted = [{ nodeId: 1n, weight: 2 }, { nodeId: 8n, weight: 1 }, { nodeId: 9n, weight: 1 }];
    const cycle = [0, 1, 2, 3].map((r) => rotationTarget(weighted, r).nodeId);
    expect(cycle.filter((n) => n === 1n)).toHaveLength(2);
    expect(new Set(cycle)).toEqual(new Set([1n, 8n, 9n]));
  });

  it("puts the whole restake on one node and lists the others with nothing", () => {
    const plan = planRestake(makeSnapshot(), three, MAX, { rotation: { run: 1 } });
    expect(plan.rotatedTo).toBe(8n);
    expect(plan.allocations.map((a) => [a.nodeId, a.linkAmount + a.icntAmount])).toEqual([[1n, 0n], [8n, plan.total], [9n, 0n]]);
    const stakes = plan.calls.map((c) => decode(c.data)).filter((d) => d.functionName === "batchDelegateRewards" || d.functionName === "delegateCollateral");
    expect(stakes.map((d) => (d.functionName === "delegateCollateral" ? d.args[0] : d.args[3]))).toEqual([8n, 8n]);
    // Same total as splitting: taking turns only changes where it goes.
    expect(plan.total).toBe(planRestake(makeSnapshot(), three, MAX).total);
  });

  it("does nothing different with one node", () => {
    expect(planRestake(makeSnapshot(), settings, MAX, { rotation: { run: 5 } }).rotatedTo).toBeUndefined();
  });
});

describe("leaving dust on small positions", () => {
  it("skips positions below the minimum and says how much waits", () => {
    const plan = planRestake(makeSnapshot(), settings, MAX, { minPositionReward: 21n * ICNT });
    expect(plan.dustLeft).toEqual({ amount: 20n * ICNT, positions: 1 });
    expect(plan.calls.map((c) => decode(c.data).functionName)).not.toContain("batchInitiateDelegationRewardsClaim");
    expect(plan.icntAmount).toBe(0n);
  });

  it("claims a small position anyway when its lock ends soon", () => {
    const s = makeSnapshot();
    s.icnt[0]!.unlockAt = NOW + (CLAIM_BEFORE_UNLOCK_DAYS - 1) * 86_400;
    const plan = planRestake(s, settings, MAX, { minPositionReward: 21n * ICNT });
    expect(plan.dustLeft).toBeUndefined();
    expect(plan.icntAmount).toBe(20n * ICNT);
  });

  it("claims everything by default, as before", () => {
    expect(planRestake(makeSnapshot(), settings, MAX).dustLeft).toBeUndefined();
  });
});
