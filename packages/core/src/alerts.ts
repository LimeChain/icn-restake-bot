/**
 * Alert rules. Pure: given the previous and current snapshot of a wallet, the user's settings and
 * the alerts already sent, returns the alerts to send now.
 *
 * Two kinds of rule:
 * - Conditions ("rewards above your threshold", "a claim is ready"): each true condition has a
 *   key. An alert goes out when a key first appears. Keys that stop being true drop out of the
 *   returned set, so the alert re-arms (for example after the user claims).
 * - Changes ("node went offline", "collateral dropped"): found by comparing the two snapshots.
 */
import { icnt, date } from "./format.ts";
import type { WalletSnapshot } from "./snapshot.ts";

export interface AlertSettings {
  /** Alert when rewards claimable now reach this many ICNT (wei). 0 turns the alert off. */
  claimableThreshold: bigint;
}

export type AlertKind =
  | "claimable-over-threshold"
  | "link-claims-ready"
  | "icnt-claims-ready"
  | "lock-ended"
  | "links-unstake-ready"
  | "icnt-reclaim-ready"
  | "idle-links"
  | "fixed-rewards"
  | "protocol-paused"
  | "node-status"
  | "node-collateral-drop"
  | "node-capacity";

export interface Alert {
  kind: AlertKind;
  message: string;
}

export interface AlertResult {
  alerts: Alert[];
  /** Condition keys that are true now. Store these and pass them back next time. */
  notified: Set<string>;
}

interface Condition {
  kind: AlertKind;
  key: string;
  amount?: bigint;
}

const sum = (xs: bigint[]) => xs.reduce((a, b) => a + b, 0n);

function conditions(s: WalletSnapshot, settings: AlertSettings): Condition[] {
  const now = s.protocol.timestamp;
  const era = s.protocol.era;
  const out: Condition[] = [];

  if (settings.claimableThreshold > 0n && s.totals.claimableNow >= settings.claimableThreshold) {
    out.push({ kind: "claimable-over-threshold", key: "claimable-over-threshold" });
  }
  for (const stake of s.linkStakes) {
    for (const c of stake.claims) {
      if (c.withdrawableAt <= now) {
        out.push({ kind: "link-claims-ready", key: `link-claim-ready:${stake.stakeId}:${c.withdrawableAt}:${c.amount}`, amount: c.amount });
      }
    }
    if (stake.unstakeReadyEra > 0n && !stake.unstaked && era >= stake.unstakeReadyEra) {
      out.push({ kind: "links-unstake-ready", key: `links-unstake-ready:${stake.stakeId}` });
    }
  }
  for (const c of s.icntPendingClaims) {
    if (c.unlockAt <= now) out.push({ kind: "icnt-claims-ready", key: `icnt-claim-ready:${c.unlockAt}:${c.amount}`, amount: c.amount });
  }
  for (const p of s.icnt) {
    const staked = sum(p.nodes.filter((nd) => nd.reclaimReadyEra === 0n).map((nd) => nd.amount));
    if (p.unlockAt <= now && staked + p.availableLockedTokens > 0n) {
      out.push({ kind: "lock-ended", key: `lock-ended:${p.unlockAt}:${p.apyScalingFactor}`, amount: staked + p.availableLockedTokens });
    }
    for (const nd of p.nodes) {
      if (nd.reclaimReadyEra > 0n && era >= nd.reclaimReadyEra) {
        out.push({ kind: "icnt-reclaim-ready", key: `icnt-reclaim-ready:${p.unlockAt}:${nd.nodeId}:${nd.amount}`, amount: nd.amount });
      }
    }
  }
  const idle = s.linksOwned - s.linksStaked;
  if (idle > 0) out.push({ kind: "idle-links", key: `idle-links:${idle}` });
  if (s.totals.fixedRewardsAvailable > 0n) {
    out.push({ kind: "fixed-rewards", key: `fixed-rewards:${s.totals.fixedRewardsAvailable}` });
  }
  if (s.protocol.paused) out.push({ kind: "protocol-paused", key: "protocol-paused" });
  return out;
}

function conditionMessage(kind: AlertKind, fresh: Condition[], s: WalletSnapshot): string {
  const total = icnt(sum(fresh.map((c) => c.amount ?? 0n)));
  switch (kind) {
    case "claimable-over-threshold":
      return `You have ${icnt(s.totals.claimableNow)} in rewards ready to claim (${icnt(s.totals.linkClaimable)} from ICN Links, ${icnt(s.totals.icntClaimable)} from ICNT staking).`;
    case "link-claims-ready":
      return `${total} of ICN Link rewards has finished its 90-day wait and is ready to withdraw.`;
    case "icnt-claims-ready":
      return `${total} of ICNT staking rewards is ready to collect.`;
    case "lock-ended":
      return `The lock on ${total} of staked ICNT has ended. It keeps earning while staked; you can now unstake and withdraw it if you want.`;
    case "links-unstake-ready":
      return `Your ICN Link unstaking wait is over. Finish unstaking to get the Links back.`;
    case "icnt-reclaim-ready":
      return `${total} of unstaked ICNT is ready to reclaim. Until you restake it, it earns nothing.`;
    case "idle-links": {
      const idle = s.linksOwned - s.linksStaked;
      return `${idle} of your ICN Links ${idle === 1 ? "isn't" : "aren't"} staked, so ${idle === 1 ? "it isn't" : "they aren't"} earning. Time unstaked is lost for good.`;
    }
    case "fixed-rewards":
      return `You have ${icnt(s.totals.fixedRewardsAvailable)} of one-time ICN Link rewards not yet claimed.`;
    case "protocol-paused":
      return "ICN has paused its staking contracts. Claims and restakes won't work until it unpauses them.";
    default:
      return "";
  }
}

function changes(prev: WalletSnapshot, curr: WalletSnapshot): Alert[] {
  const out: Alert[] = [];
  for (const [id, node] of Object.entries(curr.scalerNodes)) {
    const before = prev.scalerNodes[id];
    if (!before) continue;
    const label = `ScalerNode ${node.name ? `${node.name} ` : ""}(#${id})`;
    if (before.status !== node.status) {
      const earning = node.status === "Active" || node.status === "Booked";
      out.push({
        kind: "node-status",
        message: `${label} changed from ${before.status} to ${node.status}.${earning ? "" : " It may stop earning node rewards. Your staked ICNT still earns the base APY."}`,
      });
    }
    if (node.collateralAmount < before.collateralAmount) {
      out.push({
        kind: "node-collateral-drop",
        message: `${label}'s collateral dropped from ${icnt(before.collateralAmount, 0)} to ${icnt(node.collateralAmount, 0)}, which usually means it was slashed. Slashing takes only the operator's collateral; your staked ICNT is not affected.`,
      });
    }
    if (node.totalCapacity !== before.totalCapacity) {
      out.push({ kind: "node-capacity", message: `${label}'s capacity changed from ${before.totalCapacity} to ${node.totalCapacity}.` });
    }
  }
  for (const [id, node] of Object.entries(curr.hyperNodes)) {
    const before = prev.hyperNodes[id];
    if (!before || before.active === node.active) continue;
    out.push({
      kind: "node-status",
      message: node.active ? `HyperNode #${id} is active again.` : `HyperNode #${id} is no longer active.`,
    });
  }
  return out;
}

export function evaluateAlerts(
  prev: WalletSnapshot | undefined,
  curr: WalletSnapshot,
  settings: AlertSettings,
  alreadyNotified: ReadonlySet<string>,
): AlertResult {
  const now = conditions(curr, settings);
  const fresh = now.filter((c) => !alreadyNotified.has(c.key));
  const byKind = new Map<AlertKind, Condition[]>();
  for (const c of fresh) byKind.set(c.kind, [...(byKind.get(c.kind) ?? []), c]);

  const alerts: Alert[] = [...byKind].map(([kind, cs]) => ({ kind, message: conditionMessage(kind, cs, curr) }));
  if (prev) alerts.push(...changes(prev, curr));
  return { alerts, notified: new Set(now.map((c) => c.key)) };
}

/** One-line reminder used in digests: the next Link claim unlock, if any. */
export function nextUnlockLine(s: WalletSnapshot): string | undefined {
  if (!s.totals.nextClaimUnlockAt) return undefined;
  return `${icnt(s.totals.waitingInClaims)} of Link rewards is waiting; the next part unlocks on ${date(s.totals.nextClaimUnlockAt)}.`;
}
