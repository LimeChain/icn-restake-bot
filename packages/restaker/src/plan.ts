/**
 * Restake planning. Pure: given a fresh snapshot of a wallet and the user's restake settings,
 * returns the calls that claim every reward and restake it on the chosen nodes, split by weight,
 * with the chosen lock. The same plan serves Approve mode (the user's wallet sends the calls) and Auto mode (the
 * helper key sends them through the delegations).
 *
 * Flows, from docs/reward-flow.md:
 * - ICN Link rewards: claimRewards turns pending rewards into a claim with a 90-day wait;
 *   batchDelegateRewards then stakes claims (still waiting or not) straight into ICNT on a
 *   ScalerNode. No token approval needed. The lock must be a whole number of days and at least
 *   the longest remaining wait, so the planner only accepts locks of 90 days or more.
 * - ICNT staking rewards: initiate a claim, claim it (the wait is 0 today), then
 *   delegateCollateral the amount, which pulls ICNT from the wallet through an allowance.
 *
 * Splitting: a Link claim can only be restaked whole, onto one node. So the planner hands out the
 * Link rewards first, one staked Link at a time, then uses the ICNT rewards (which can be split to
 * the wei) to bring each node as close to its share as it can.
 *
 * Claim indexes are positions in on-chain lists, so a plan is only valid for the state it was
 * built from. Always simulate a plan right before it is sent.
 */
import { encodeFunctionData, type Address, type Hex } from "viem";
import {
  MIN_LINK_RESTAKE_LOCK_DAYS,
  MAX_LOCK_DAYS,
  ONE_DAY,
  hpDelegationAbi,
  icnProtocol,
  icnToken,
  icnTokenAbi,
  linkRewardsAbi,
  type WalletSnapshot,
} from "@icn-agent-toolkit/core";

export interface RestakeTarget {
  nodeId: bigint;
  /** Relative share: weights 1,1,1 split equally; 50,30,20 split 50% / 30% / 20%. */
  weight: number;
}

export interface RestakeSettings {
  /** ScalerNodes that receive the restake, at most MAX_RESTAKE_NODES. */
  targets: RestakeTarget[];
  /** Lock for the new stake, whole days, 90 to 1,440. */
  lockDays: number;
  /** Don't restake below this many ICNT (wei) in total. */
  minAmount: bigint;
}

export interface PlannedCall {
  to: Address;
  data: Hex;
  /** Plain-language description shown to the user. */
  label: string;
}

export interface NodeAllocation extends RestakeTarget {
  linkAmount: bigint;
  icntAmount: bigint;
}

export interface RestakePlan {
  owner: Address;
  /** One entry per target, in the order given; an amount can be 0n if the rewards are too small to split. */
  allocations: NodeAllocation[];
  lockDays: number;
  /** ICN Link rewards restaked: new rewards plus claims already waiting or withdrawable. */
  linkAmount: bigint;
  /** ICNT staking rewards claimed and staked again. */
  icntAmount: bigint;
  total: bigint;
  /** ICNT allowance the plan sets for the ICN proxy, or 0n when the current one is enough. */
  approval: bigint;
  calls: PlannedCall[];
  /** Why the plan is empty, if it is. */
  nothingToDo?: string;
  /** Set when ICNT staking rewards were left for later because the budget (allowance) can't cover them. */
  icntSkipped?: { amount: bigint; budget: bigint };
  /** ICNT staking rewards left on small positions for a later run (minPositionReward). */
  dustLeft?: { amount: bigint; positions: number };
  /** With rotation: the node this run went to. */
  rotatedTo?: bigint;
}

/**
 * How the plan deals with the wallet's ICNT allowance for the ICN proxy:
 * - "exact": Approve mode. If the allowance is too small, approve exactly what this restake needs.
 * - "keep-budget": Approve mode while Auto mode is on. The allowance is Auto mode's budget, so
 *   approve allowance + this restake, which leaves the budget as it was afterwards.
 * - "none": Auto mode. Never approve (the helper key can't); if the budget can't cover the ICNT
 *   staking rewards, leave them unclaimed for later and restake the ICN Link rewards only.
 */
export type ApprovalMode = "exact" | "keep-budget" | "none";

export interface PlanOptions {
  /** Node names for the step labels, by id; the snapshot only knows nodes the wallet uses. */
  nodeNames?: Record<string, string>;
  approvals?: ApprovalMode;
  /**
   * Put the whole restake on ONE of the targets, taking turns by weight (see rotationTarget):
   * one new stake per run instead of one per node. `run` counts the restakes done so far.
   */
  rotation?: { run: number };
  /**
   * Leave a position's ICNT staking rewards for a later run while they're below this (wei), so
   * small positions don't add gas to every claim. Positions whose lock ends within
   * CLAIM_BEFORE_UNLOCK_DAYS are always claimed. Default 0n: claim every position with rewards.
   */
  minPositionReward?: bigint;
}

/** Positions this close to the end of their lock are claimed whatever their rewards. */
export const CLAIM_BEFORE_UNLOCK_DAYS = 30;

const P = icnProtocol.address;
/** batchDelegateRewards takes at most this many claims. */
const MAX_CLAIMS_PER_RESTAKE = 1_000;
export const MAX_RESTAKE_NODES = 5;
const MAX_UINT256 = 2n ** 256n - 1n;

export function validateSettings(s: RestakeSettings): void {
  if (!Number.isInteger(s.lockDays) || s.lockDays < MIN_LINK_RESTAKE_LOCK_DAYS || s.lockDays > MAX_LOCK_DAYS) {
    throw new Error(`The lock must be a whole number of days from ${MIN_LINK_RESTAKE_LOCK_DAYS} to ${MAX_LOCK_DAYS}.`);
  }
  if (s.targets.length === 0) throw new Error("Choose a ScalerNode.");
  if (s.targets.length > MAX_RESTAKE_NODES) throw new Error(`Choose at most ${MAX_RESTAKE_NODES} ScalerNodes.`);
  if (new Set(s.targets.map((t) => t.nodeId)).size !== s.targets.length) throw new Error("Each ScalerNode can be chosen once.");
  for (const t of s.targets) {
    if (t.nodeId <= 0n) throw new Error("Choose a ScalerNode.");
    if (!Number.isInteger(t.weight) || t.weight < 1 || t.weight > 1_000) throw new Error("Shares must be whole numbers from 1 to 1000.");
  }
  if (s.minAmount < 0n) throw new Error("The minimum can't be negative.");
}

/**
 * @param allowance the wallet's current ICNT allowance for the ICN proxy
 */
export function planRestake(
  snapshot: WalletSnapshot,
  settings: RestakeSettings,
  allowance: bigint,
  options: PlanOptions = {},
): RestakePlan {
  const nodeNames = options.nodeNames ?? {};
  const approvals = options.approvals ?? "exact";
  validateSettings(settings);
  const lock = BigInt(settings.lockDays * ONE_DAY);
  const now = snapshot.protocol.timestamp;
  const calls: PlannedCall[] = [];
  const empty = (nothingToDo: string): RestakePlan => ({
    owner: snapshot.address, allocations: settings.targets.map((t) => ({ ...t, linkAmount: 0n, icntAmount: 0n })), lockDays: settings.lockDays,
    linkAmount: 0n, icntAmount: 0n, total: 0n, approval: 0n, calls: [], nothingToDo,
  });
  if (snapshot.protocol.paused) return empty("ICN's staking contracts are paused.");

  // --- What there is to restake ---------------------------------------------------------------
  // ICN Link rewards, grouped per staked Link (a group always goes to one node, see splitRewards).
  const claimCalls: PlannedCall[] = [];
  const groups: LinkGroup[] = [];
  for (const stake of snapshot.linkStakes) {
    const g: LinkGroup = { nodeTypeId: stake.nodeTypeId, stakeIndex: stake.stakeIndex, claimIndexes: [], amount: 0n };
    stake.claims.forEach((c, claimIndex) => {
      g.claimIndexes.push(claimIndex);
      g.amount += c.amount;
    });
    // Rewards stop accruing once unstaking starts, but what accrued can still be claimed.
    if (stake.pendingRewards > 0n) {
      claimCalls.push({
        to: P,
        data: encodeFunctionData({ abi: linkRewardsAbi, functionName: "claimRewards", args: [BigInt(stake.stakeIndex), stake.nodeTypeId] }),
        label: `Claim ICN Link rewards from ${stake.nodeType} #${stake.nodeId}`,
      });
      g.claimIndexes.push(stake.claims.length); // claimRewards appends the new claim
      g.amount += stake.pendingRewards;
    }
    if (g.claimIndexes.length > 0) groups.push(g);
  }
  // The contract removes a fully unstaked Link's entry once its last claim is restaked, moving the
  // last entry into its place. Handling stakes from the highest index down keeps every index we
  // still need valid, so groups are kept in that order across all restake calls.
  groups.sort((a, b) => b.nodeTypeId - a.nodeTypeId || b.stakeIndex - a.stakeIndex);
  let claimCount = 0;
  const usable = groups.filter((g) => (claimCount += g.claimIndexes.length) <= MAX_CLAIMS_PER_RESTAKE); // the rest goes in the next run
  const linkAmount = usable.reduce((a, g) => a + g.amount, 0n);

  // ICNT staking rewards.
  let toInitiate = snapshot.icnt.flatMap((p) =>
    p.nodes.filter((nd) => nd.reclaimReadyEra === 0n && nd.unclaimedRewards > 0n).map((nd) => ({ p, nd })),
  );
  let dustLeft: RestakePlan["dustLeft"];
  const minPositionReward = options.minPositionReward ?? 0n;
  if (minPositionReward > 0n) {
    const soon = now + CLAIM_BEFORE_UNLOCK_DAYS * ONE_DAY;
    const small = toInitiate.filter(({ p, nd }) => nd.unclaimedRewards < minPositionReward && p.unlockAt > soon);
    if (small.length > 0) {
      dustLeft = { amount: small.reduce((a, { nd }) => a + nd.unclaimedRewards, 0n), positions: small.length };
      toInitiate = toInitiate.filter((x) => !small.includes(x));
    }
  }
  let readyClaims = snapshot.icntPendingClaims.map((c, index) => ({ ...c, index })).filter((c) => c.unlockAt <= now);
  let icntAmount = toInitiate.reduce((a, { nd }) => a + nd.unclaimedRewards, 0n) + readyClaims.reduce((a, c) => a + c.amount, 0n);
  let icntSkipped: RestakePlan["icntSkipped"];
  if (approvals === "none" && icntAmount > allowance) {
    icntSkipped = { amount: icntAmount, budget: allowance };
    toInitiate = [];
    readyClaims = [];
    icntAmount = 0n;
  }

  const total = linkAmount + icntAmount;
  if (total === 0n) return { ...empty("There are no rewards to restake right now."), icntSkipped, dustLeft };
  if (total < settings.minAmount) return { ...empty("Rewards are below your minimum."), linkAmount, icntAmount, total, icntSkipped, dustLeft };

  // With rotation, this run's whole restake goes to one target; the others get 0 this time.
  const rotatedTo = options.rotation && settings.targets.length > 1 ? rotationTarget(settings.targets, options.rotation.run).nodeId : undefined;
  let split = splitRewards(usable, icntAmount, rotatedTo === undefined ? settings.targets : [{ nodeId: rotatedTo, weight: 1 }]);
  if (rotatedTo !== undefined) {
    const got = split.allocations[0]!;
    split = {
      ...split,
      allocations: settings.targets.map((t) => (t.nodeId === rotatedTo ? { ...t, linkAmount: got.linkAmount, icntAmount: got.icntAmount } : { ...t, linkAmount: 0n, icntAmount: 0n })),
    };
  }
  const nodeName = (id: bigint) => nodeNames[id.toString()] || snapshot.scalerNodes[id.toString()]?.name;
  const onNode = (id: bigint) => (nodeName(id) ? `${nodeName(id)} (#${id})` : `ScalerNode #${id}`);

  // --- Calls --------------------------------------------------------------------------------
  calls.push(...claimCalls);
  for (const part of split.linkCalls) {
    // Within a call the contract wants claims sorted descending by node type, stake index, claim index.
    const claims = part.groups.flatMap((g) => [...g.claimIndexes].sort((x, y) => y - x).map((claimIndex) => ({ g, claimIndex })));
    calls.push({
      to: P,
      data: encodeFunctionData({
        abi: linkRewardsAbi,
        functionName: "batchDelegateRewards",
        args: [
          claims.map((c) => BigInt(c.g.stakeIndex)),
          claims.map((c) => c.g.nodeTypeId),
          claims.map((c) => BigInt(c.claimIndex)),
          part.nodeId,
          lock,
        ],
      }),
      label: `Stake ICN Link rewards on ${onNode(part.nodeId)}, locked ${settings.lockDays} days`,
    });
  }

  if (toInitiate.length > 0) {
    calls.push({
      to: P,
      data: encodeFunctionData({
        abi: hpDelegationAbi,
        functionName: "batchInitiateDelegationRewardsClaim",
        args: [toInitiate.map(({ p }) => BigInt(p.lockedDelegationIndex)), toInitiate.map(({ nd }) => BigInt(nd.nodeDelegationIndex))],
      }),
      label: `Start claiming ICNT staking rewards from ${toInitiate.length} position${toInitiate.length === 1 ? "" : "s"}`,
    });
  }
  // batchInitiateDelegationRewardsClaim adds ONE combined claim after the existing ones (checked
  // by simulation on live wallets). Claim the highest index first, so that a list that removes
  // paid claims (swap and pop) never moves a claim we still have to pay.
  const claimIndexes = [
    ...readyClaims.map((c) => c.index),
    ...(toInitiate.length > 0 ? [snapshot.icntPendingClaims.length] : []),
  ].sort((a, b) => b - a);
  for (const index of claimIndexes) {
    calls.push({
      to: P,
      data: encodeFunctionData({ abi: hpDelegationAbi, functionName: "claimDelegationRewards", args: [BigInt(index)] }),
      label: "Collect ICNT staking rewards into the wallet",
    });
  }
  let approval = 0n;
  if (icntAmount > 0n) {
    if (approvals === "exact" && allowance < icntAmount) {
      approval = icntAmount;
    } else if (approvals === "keep-budget" && allowance < MAX_UINT256 - icntAmount) {
      approval = allowance + icntAmount;
    }
    if (approval > 0n) {
      calls.push({
        to: icnToken.address,
        data: encodeFunctionData({ abi: icnTokenAbi, functionName: "approve", args: [P, approval] }),
        label: approvals === "exact"
          ? "Allow ICN staking to take exactly that much ICNT from the wallet"
          : "Allow ICN staking to take that much ICNT, on top of your Auto mode budget",
      });
    }
    for (const a of split.allocations.filter((x) => x.icntAmount > 0n)) {
      calls.push({
        to: P,
        data: encodeFunctionData({ abi: hpDelegationAbi, functionName: "delegateCollateral", args: [a.nodeId, a.icntAmount, lock] }),
        label: `Stake ICNT rewards on ${onNode(a.nodeId)}, locked ${settings.lockDays} days`,
      });
    }
  }

  return { owner: snapshot.address, allocations: split.allocations, lockDays: settings.lockDays, linkAmount, icntAmount, total, approval, calls, icntSkipped, dustLeft, rotatedTo };
}

/**
 * The target for restake number `run` when taking turns: smooth weighted round-robin, so equal
 * weights go A, B, C, A, B, C… and 2:1:1 goes A, B, A, C… Over any full cycle each target gets
 * runs in proportion to its weight.
 */
export function rotationTarget(targets: RestakeTarget[], run: number): RestakeTarget {
  if (targets.length === 0) throw new Error("Choose a ScalerNode.");
  const total = targets.reduce((a, t) => a + t.weight, 0);
  const steps = (((Math.floor(run) % total) + total) % total) + 1;
  const current = targets.map(() => 0);
  let pick = 0;
  for (let s = 0; s < steps; s++) {
    targets.forEach((t, i) => (current[i]! += t.weight));
    pick = current.reduce((best, c, i) => (c > current[best]! ? i : best), 0);
    current[pick]! -= total;
  }
  return targets[pick]!;
}

/** The Link rewards of one staked Link: its claims, which must all go to the same node. */
export interface LinkGroup {
  nodeTypeId: number;
  stakeIndex: number;
  claimIndexes: number[];
  amount: bigint;
}

/**
 * Splits the rewards over the targets by weight.
 * 1. Link groups, already in contract order (highest stake first), are handed out in that order,
 *    filling the biggest share first: each goes to the current node while that brings it closer to
 *    its share, then the next node.
 *    Keeping the order means one restake call per node also keeps the contract's order overall.
 * 2. The ICNT rewards fill what each node is still short of its share, in proportion.
 */
export function splitRewards(groups: LinkGroup[], icntAmount: bigint, targets: RestakeTarget[]) {
  const total = groups.reduce((a, g) => a + g.amount, 0n) + icntAmount;
  const weightSum = BigInt(targets.reduce((a, t) => a + t.weight, 0));
  const goal = targets.map((t) => (total * BigInt(t.weight)) / weightSum);
  const link = targets.map(() => 0n);
  const linkCalls: { nodeId: bigint; groups: LinkGroup[] }[] = [];
  // Fill the biggest shares with Link rewards first: they're the ones that can take a whole claim.
  const order = targets.map((_, i) => i).sort((a, b) => targets[b]!.weight - targets[a]!.weight || a - b);
  let k = 0;
  for (const g of groups) {
    // Move on once the node has some Link rewards and this group would take it past its share by
    // more than half the group. A node with none always takes the group, so a Link bigger than
    // every share lands on the biggest share.
    while (k < order.length - 1 && link[order[k]!]! > 0n && link[order[k]!]! + g.amount / 2n > goal[order[k]!]!) k++;
    const i = order[k]!;
    link[i] = link[i]! + g.amount;
    const last = linkCalls.at(-1);
    if (last?.nodeId === targets[i]!.nodeId) last.groups.push(g);
    else linkCalls.push({ nodeId: targets[i]!.nodeId, groups: [g] });
  }
  const short = goal.map((x, i) => (x > link[i]! ? x - link[i]! : 0n));
  const shortSum = short.reduce((a, b) => a + b, 0n);
  const base = shortSum > 0n ? short : targets.map((t) => BigInt(t.weight));
  const baseSum = shortSum > 0n ? shortSum : weightSum;
  const icnt = base.map((b) => (icntAmount * b) / baseSum);
  // Rounding leftovers (a few wei) go to the node with the largest part.
  const rest = icntAmount - icnt.reduce((a, b) => a + b, 0n);
  if (rest > 0n) {
    const top = icnt.indexOf(icnt.reduce((a, b) => (b > a ? b : a), 0n));
    icnt[top] = icnt[top]! + rest;
  }
  return {
    allocations: targets.map((t, i): NodeAllocation => ({ ...t, linkAmount: link[i]!, icntAmount: icnt[i]! })),
    linkCalls,
  };
}
