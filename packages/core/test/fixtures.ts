import type { WalletSnapshot } from "../src/snapshot.ts";

export const ICNT = 10n ** 18n;
export const NOW = 1_800_000_000; // fixed clock for tests

/** A wallet with one Link stake on HyperNode 4 and one ICNT position on ScalerNode 7. */
export function makeSnapshot(over: Partial<WalletSnapshot> = {}): WalletSnapshot {
  const base: WalletSnapshot = {
    address: "0x1111111111111111111111111111111111111111",
    protocol: {
      blockNumber: 100n, timestamp: NOW, paused: false, era: 500n, maxApy: (835n * ICNT) / 1000n,
      totalDelegatedIcnt: 3_700_000n * ICNT, linkClaimWaitSeconds: 90 * 86_400,
    },
    icntBalance: 10n * ICNT,
    linksOwned: 2,
    linksStaked: 2,
    linkStakes: [{
      nodeType: "HyperNode", nodeTypeId: 1, stakeIndex: 0, stakeId: 9n, nodeId: 4n, linkIds: [10, 11],
      startedAt: NOW - 400 * 86_400, minUnstakeAt: NOW - 399 * 86_400, unstakeReadyEra: 0n, unstaked: false,
      pendingRewards: 40n * ICNT, claims: [{ amount: 120n * ICNT, withdrawableAt: NOW + 10 * 86_400 }],
    }],
    icnt: [{
      lockedDelegationIndex: 0, availableLockedTokens: 0n, apyScalingFactor: ICNT, unlockAt: NOW + 365 * 86_400,
      baseApy: (835n * ICNT) / 1000n,
      nodes: [{ nodeDelegationIndex: 0, nodeId: 7n, amount: 1_000n * ICNT, undelegationAllowedAt: 0, reclaimReadyEra: 0n, unclaimedRewards: 20n * ICNT }],
    }],
    icntPendingClaims: [],
    scalerNodes: { "7": { id: 7n, name: "FRA2", status: "Booked", nodeRewardShare: 0n, totalCapacity: 100n, utilizedCapacity: 50n, collateralAmount: 5_000n * ICNT } },
    hyperNodes: { "4": { id: 4n, active: true } },
    totals: {
      claimableNow: 60n * ICNT, linkClaimable: 40n * ICNT, icntClaimable: 20n * ICNT, waitingInClaims: 120n * ICNT,
      nextClaimUnlockAt: NOW + 10 * 86_400, lastLinkClaimAt: NOW - 80 * 86_400, withdrawableNow: 0n, fixedRewardsAvailable: 0n,
      icntStaked: 1_000n * ICNT,
    },
  };
  return { ...base, ...over };
}

export const clone = <T>(x: T): T => structuredClone(x);
