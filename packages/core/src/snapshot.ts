/**
 * Reads everything Phase 1 shows for one wallet, in one consistent view of the chain (every read
 * is pinned to the same block). Read-only: no keys, no transactions.
 *
 * Amounts are ICNT in wei (18 decimals). Times are unix seconds. Rates use 1e18 = 100%.
 */
import { getAddress, type Address } from "viem";
import {
  accessControlAbi,
  eraManagerAbi,
  hpDelegationAbi,
  icnLinkAbi,
  icnRegistryGettersAbi,
  icnTokenAbi,
  linkRewardsAbi,
  linkStakingAbi,
} from "./abis/index.ts";
import { icnLink, icnProtocol, icnToken } from "./addresses.ts";
import type { IcnClient } from "./client.ts";
import { ICNT_TOTAL_SUPPLY, NodeType, ScalerNodeStatus, WAD, nodeTypeName, type NodeTypeId, type ScalerNodeStatusName } from "./constants.ts";

const PROXY = icnProtocol.address;
/** Stakes per node type are read in chunks until an index past the end reverts. */
const STAKE_CHUNK = 8;
/** Hard stop so a broken RPC can't loop forever. Far above any real wallet. */
const MAX_STAKES_PER_TYPE = 400;

export interface ProtocolState {
  blockNumber: bigint;
  timestamp: number;
  paused: boolean;
  era: bigint;
  /** Base APY before the lock scaling factor, from the current collateralization rate. */
  maxApy: bigint;
  totalDelegatedIcnt: bigint;
  /** How long a Link reward claim waits before it can be withdrawn (seconds). */
  linkClaimWaitSeconds: number;
}

export interface LinkClaim {
  amount: bigint;
  /** When this claim can be withdrawn to the wallet (90 days after claiming today). */
  withdrawableAt: number;
}

export interface LinkStakePosition {
  nodeType: "HyperNode" | "ScalerNode";
  nodeTypeId: NodeTypeId;
  stakeIndex: number;
  stakeId: bigint;
  nodeId: bigint;
  linkIds: number[];
  startedAt: number;
  /** Earliest time an unstake can be requested. */
  minUnstakeAt: number;
  /** Era from which `completeUnstaking` works; 0 when no unstake was requested. */
  unstakeReadyEra: bigint;
  /** Links already returned; the stake is kept only because claims remain. */
  unstaked: boolean;
  /** Rewards that can be claimed now. */
  pendingRewards: bigint;
  claims: LinkClaim[];
}

export interface IcntNodePosition {
  nodeDelegationIndex: number;
  nodeId: bigint;
  amount: bigint;
  undelegationAllowedAt: number;
  /** Era from which the amount can be reclaimed; 0 while still staked and earning. */
  reclaimReadyEra: bigint;
  /** Rewards not yet claimed; 0 once undelegated (they were moved into a pending claim). */
  unclaimedRewards: bigint;
}

export interface IcntPosition {
  lockedDelegationIndex: number;
  /** ICNT in this position that is not on any node (after a reclaim). */
  availableLockedTokens: bigint;
  apyScalingFactor: bigint;
  unlockAt: number;
  /** maxApy × scaling factor: the base APY this position earns now, before the node's share. */
  baseApy: bigint;
  nodes: IcntNodePosition[];
}

export interface IcntPendingClaim {
  amount: bigint;
  unlockAt: number;
}

export interface ScalerNodeInfo {
  id: bigint;
  name: string;
  status: ScalerNodeStatusName;
  /** Share of node rewards passed to stakers (1e18 = 100%). */
  nodeRewardShare: bigint;
  totalCapacity: bigint;
  utilizedCapacity: bigint;
  collateralAmount: bigint;
}

export interface HyperNodeInfo {
  id: bigint;
  active: boolean;
}

export interface WalletTotals {
  /** Link rewards + ICNT staking rewards that can be claimed now. */
  claimableNow: bigint;
  linkClaimable: bigint;
  icntClaimable: bigint;
  /** Link claims still inside their 90-day wait. */
  waitingInClaims: bigint;
  /** Next time a waiting Link claim becomes withdrawable; 0 if none. */
  nextClaimUnlockAt: number;
  /** Claims (Link or ICNT) that can be withdrawn to the wallet now. */
  withdrawableNow: bigint;
  /**
   * Latest Link reward claim still on record, estimated as its unlock time minus the claim wait.
   * 0 when no claim is on record (never claimed, or every claim already withdrawn).
   */
  lastLinkClaimAt: number;
  /** One-time 15% Link rewards not yet claimed. */
  fixedRewardsAvailable: bigint;
  icntStaked: bigint;
}

export interface WalletSnapshot {
  address: Address;
  protocol: ProtocolState;
  icntBalance: bigint;
  linksOwned: number;
  linksStaked: number;
  linkStakes: LinkStakePosition[];
  icnt: IcntPosition[];
  icntPendingClaims: IcntPendingClaim[];
  /** Nodes this wallet is staked on, keyed by decimal node id. */
  scalerNodes: Record<string, ScalerNodeInfo>;
  hyperNodes: Record<string, HyperNodeInfo>;
  totals: WalletTotals;
}

const n = (x: bigint): number => Number(x);

/**
 * How far behind the chain tip reads are pinned. Load-balanced RPCs (including the public Base
 * one) route calls to different nodes, and a node that hasn't seen the newest block yet answers
 * "block not found". Base makes a block every 0.2 seconds, so 10 blocks is about 2 seconds.
 */
export const CONFIRMATION_LAG = 10n;

export async function readProtocolState(client: IcnClient, blockNumber?: bigint): Promise<ProtocolState> {
  const target = blockNumber ?? (await client.getBlockNumber({ cacheTime: 0 })) - CONFIRMATION_LAG;
  const block = await client.getBlock({ blockNumber: target });
  const at = { blockNumber: block.number };
  const [paused, era, totalDelegatedIcnt, linkClaimWait] = await Promise.all([
    client.readContract({ ...at, address: PROXY, abi: accessControlAbi, functionName: "paused" }),
    client.readContract({ ...at, address: PROXY, abi: eraManagerAbi, functionName: "getEraManagerCurrentEra" }),
    client.readContract({ ...at, address: PROXY, abi: hpDelegationAbi, functionName: "getTotalDelegatedICNT" }),
    client.readContract({ ...at, address: PROXY, abi: linkRewardsAbi, functionName: "getMinWaitPeriodForClaimsWithdrawal" }),
  ]);
  const collateralizationRate = (totalDelegatedIcnt * WAD) / ICNT_TOTAL_SUPPLY;
  const maxApy = await client.readContract({
    ...at, address: PROXY, abi: hpDelegationAbi, functionName: "calculateMaxApy", args: [collateralizationRate],
  });
  return {
    blockNumber: block.number, timestamp: n(block.timestamp), paused, era, maxApy, totalDelegatedIcnt,
    linkClaimWaitSeconds: n(linkClaimWait),
  };
}

async function readLinkStakes(client: IcnClient, owner: Address, blockNumber: bigint): Promise<LinkStakePosition[]> {
  const out: LinkStakePosition[] = [];
  for (const nodeTypeId of [NodeType.HyperNode, NodeType.ScalerNode] as const) {
    let done = false;
    for (let start = 0; !done && start < MAX_STAKES_PER_TYPE; start += STAKE_CHUNK) {
      const indexes = Array.from({ length: STAKE_CHUNK }, (_, i) => start + i);
      const stakes = await client.multicall({
        blockNumber,
        allowFailure: true,
        contracts: indexes.map((i) => ({
          address: PROXY, abi: linkStakingAbi, functionName: "getStakedLinksBatch", args: [owner, nodeTypeId, BigInt(i)],
        }) as const),
      });
      const found: { index: number; stake: NonNullable<(typeof stakes)[number]["result"]> }[] = [];
      for (const [k, r] of stakes.entries()) {
        if (r.status !== "success") { done = true; break; } // first index past the end
        found.push({ index: indexes[k]!, stake: r.result });
      }
      if (found.length === 0) break;

      const details = await client.multicall({
        blockNumber,
        allowFailure: false,
        contracts: found.flatMap(({ index, stake }) => [
          { address: PROXY, abi: linkRewardsAbi, functionName: "getPendingRewards", args: [owner, BigInt(index), nodeTypeId] } as const,
          { address: PROXY, abi: linkRewardsAbi, functionName: "getPendingRewardClaims", args: [stake.stakeId] } as const,
        ]),
      });
      found.forEach(({ index, stake }, k) => {
        const pending = details[2 * k] as bigint;
        const claims = details[2 * k + 1] as readonly { withdrawAfterTs: bigint; amount: bigint }[];
        out.push({
          nodeType: nodeTypeName(nodeTypeId),
          nodeTypeId,
          stakeIndex: index,
          stakeId: stake.stakeId,
          nodeId: stake.nodeId,
          linkIds: stake.linksIds.map(Number),
          startedAt: n(stake.startTs),
          minUnstakeAt: n(stake.minUnstakeTs),
          unstakeReadyEra: stake.unstakingRequestEra,
          unstaked: stake.unstaked,
          pendingRewards: pending,
          claims: claims.map((c) => ({ amount: c.amount, withdrawableAt: n(c.withdrawAfterTs) })),
        });
      });
    }
  }
  return out;
}

async function readIcntPositions(client: IcnClient, owner: Address, protocol: ProtocolState) {
  const blockNumber = protocol.blockNumber;
  const [delegations, pendingClaims] = await Promise.all([
    client.readContract({ blockNumber, address: PROXY, abi: hpDelegationAbi, functionName: "getDelegations", args: [owner] }),
    client.readContract({ blockNumber, address: PROXY, abi: hpDelegationAbi, functionName: "getPendingDelegatorRewardsClaims", args: [owner] }),
  ]);

  // Only positions still staked can be asked for unclaimed rewards (the call reverts otherwise).
  const active = delegations.flatMap((d, i) =>
    d.nodeDelegations.map((nd, j) => ({ i, j, nd })).filter(({ nd }) => nd.reclaimAllowedAfterEra === 0n),
  );
  const unclaimed = protocol.paused || active.length === 0 ? [] : await client.multicall({
    blockNumber,
    allowFailure: true,
    contracts: active.map(({ i, j }) => ({
      address: PROXY, abi: hpDelegationAbi, functionName: "unclaimedDelegationRewards", args: [owner, BigInt(i), BigInt(j)],
    }) as const),
  });
  const unclaimedAt = new Map(active.map(({ i, j }, k) => {
    const r = unclaimed[k];
    return [`${i}:${j}`, r?.status === "success" ? r.result : 0n] as const;
  }));

  const positions: IcntPosition[] = delegations.map((d, i) => ({
    lockedDelegationIndex: i,
    availableLockedTokens: d.availableLockedTokens,
    apyScalingFactor: d.apyScalingFactor,
    unlockAt: n(d.unlockTimestamp),
    baseApy: (protocol.maxApy * d.apyScalingFactor) / WAD,
    nodes: d.nodeDelegations.map((nd, j) => ({
      nodeDelegationIndex: j,
      nodeId: nd.nodeId,
      amount: nd.amount,
      undelegationAllowedAt: n(nd.undelegationAllowedAfterTimestamp),
      reclaimReadyEra: nd.reclaimAllowedAfterEra,
      unclaimedRewards: unclaimedAt.get(`${i}:${j}`) ?? 0n,
    })),
  }));
  return {
    positions,
    pendingClaims: pendingClaims.map((c) => ({ amount: c.amount, unlockAt: n(c.unlockTimestamp) })),
  };
}

async function readNodes(client: IcnClient, blockNumber: bigint, scalerIds: bigint[], hyperIds: bigint[]) {
  const scalerNodes: Record<string, ScalerNodeInfo> = {};
  const hyperNodes: Record<string, HyperNodeInfo> = {};
  if (scalerIds.length) {
    const res = await client.multicall({
      blockNumber,
      allowFailure: true,
      contracts: scalerIds.flatMap((id) => [
        { address: PROXY, abi: icnRegistryGettersAbi, functionName: "getScalerNode", args: [id] } as const,
        { address: PROXY, abi: icnRegistryGettersAbi, functionName: "getProtocolScalerNodeStatus", args: [id] } as const,
      ]),
    });
    scalerIds.forEach((id, k) => {
      const node = res[2 * k];
      const status = res[2 * k + 1];
      if (node?.status !== "success" || status?.status !== "success") return;
      const sn = node.result as { name: string; totalCapacity: bigint; utilizedCapacity: bigint; nodeRewardShare: bigint; collateralAmount: bigint };
      scalerNodes[id.toString()] = {
        id,
        name: sn.name,
        status: ScalerNodeStatus[status.result as number] ?? "None",
        nodeRewardShare: sn.nodeRewardShare,
        totalCapacity: sn.totalCapacity,
        utilizedCapacity: sn.utilizedCapacity,
        collateralAmount: sn.collateralAmount,
      };
    });
  }
  if (hyperIds.length) {
    const res = await client.multicall({
      blockNumber,
      allowFailure: true,
      contracts: hyperIds.map((id) => ({ address: PROXY, abi: icnRegistryGettersAbi, functionName: "getHyperNode", args: [id] }) as const),
    });
    hyperIds.forEach((id, k) => {
      const r = res[k];
      if (r?.status !== "success") return;
      const [hn, registered] = r.result;
      hyperNodes[id.toString()] = { id, active: registered && hn.status };
    });
  }
  return { scalerNodes, hyperNodes };
}

const uniq = (xs: bigint[]) => [...new Set(xs.map(String))].map(BigInt);
const sum = (xs: bigint[]) => xs.reduce((a, b) => a + b, 0n);

export function computeTotals(s: Omit<WalletSnapshot, "totals">): WalletTotals {
  const now = s.protocol.timestamp;
  const linkClaimable = sum(s.linkStakes.map((x) => x.pendingRewards));
  const icntClaimable = sum(s.icnt.flatMap((p) => p.nodes.map((nd) => nd.unclaimedRewards)));
  const linkClaims = s.linkStakes.flatMap((x) => x.claims);
  const waiting = linkClaims.filter((c) => c.withdrawableAt > now);
  const ready = linkClaims.filter((c) => c.withdrawableAt <= now);
  const icntReady = s.icntPendingClaims.filter((c) => c.unlockAt <= now);
  return {
    claimableNow: linkClaimable + icntClaimable,
    linkClaimable,
    icntClaimable,
    waitingInClaims: sum(waiting.map((c) => c.amount)),
    nextClaimUnlockAt: waiting.length ? Math.min(...waiting.map((c) => c.withdrawableAt)) : 0,
    lastLinkClaimAt: linkClaims.length ? Math.max(...linkClaims.map((c) => c.withdrawableAt)) - s.protocol.linkClaimWaitSeconds : 0,
    withdrawableNow: sum(ready.map((c) => c.amount)) + sum(icntReady.map((c) => c.amount)),
    fixedRewardsAvailable: 0n, // filled in by readWalletSnapshot
    icntStaked: sum(s.icnt.flatMap((p) => p.nodes.filter((nd) => nd.reclaimReadyEra === 0n).map((nd) => nd.amount))),
  };
}

/** Reads one wallet's full ICN picture at the latest block. */
export async function readWalletSnapshot(client: IcnClient, wallet: string): Promise<WalletSnapshot> {
  const address = getAddress(wallet);
  const protocol = await readProtocolState(client);
  const blockNumber = protocol.blockNumber;

  const [icntBalance, linksOwned, linkStakes, icnt] = await Promise.all([
    client.readContract({ blockNumber, address: icnToken.address, abi: icnTokenAbi, functionName: "balanceOf", args: [address] }),
    client.readContract({ blockNumber, address: icnLink.address, abi: icnLinkAbi, functionName: "balanceOf", args: [address] }),
    readLinkStakes(client, address, blockNumber),
    readIcntPositions(client, address, protocol),
  ]);

  const stakedLinkIds = linkStakes.filter((x) => !x.unstaked).flatMap((x) => x.linkIds);
  const fixed = stakedLinkIds.length
    ? await client.readContract({
        blockNumber, address: PROXY, abi: linkRewardsAbi, functionName: "getAvailableFixedRewards", args: [stakedLinkIds.map(BigInt)],
      })
    : ([0n, []] as const);

  const scalerIds = uniq([
    ...icnt.positions.flatMap((p) => p.nodes.map((nd) => nd.nodeId)),
    ...linkStakes.filter((x) => x.nodeTypeId === NodeType.ScalerNode).map((x) => x.nodeId),
  ]);
  const hyperIds = uniq(linkStakes.filter((x) => x.nodeTypeId === NodeType.HyperNode).map((x) => x.nodeId));
  const nodes = await readNodes(client, blockNumber, scalerIds, hyperIds);

  const partial = {
    address,
    protocol,
    icntBalance,
    linksOwned: Number(linksOwned),
    linksStaked: stakedLinkIds.length,
    linkStakes,
    icnt: icnt.positions,
    icntPendingClaims: icnt.pendingClaims,
    ...nodes,
  };
  return { ...partial, totals: { ...computeTotals(partial), fixedRewardsAvailable: fixed[0] } };
}
