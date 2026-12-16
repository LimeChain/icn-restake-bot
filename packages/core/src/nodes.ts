/**
 * Every ScalerNode on ICN, for choosing where to stake, and what each one passes to its stakers.
 *
 * What a staker earns on a node (HPRewards.sol, HPDelegationICNT.sol, live code):
 * - The base APY, from the lock length and the total ICNT staked on ICN. Same on every node.
 * - Plus the node's `nodeRewardShare` of its own rewards (capacity rewards, and booking rewards
 *   while a customer rents it), split over all ICNT staked on the node. The operator sets the
 *   share and can change it.
 *
 * Statuses (getProtocolScalerNodeStatus): Booked = validated and a customer rents some of its
 * capacity; Active = validated, in a cluster and fully collateralised, not rented; Registered =
 * not (yet) either; Offboarded = rejected. Any validated node accepts stake.
 */
import { decodeFunctionResult, encodeFunctionData } from "viem";
import { hpDelegationAbi, hpRewardsAbi, icnRegistryGettersAbi } from "./abis/index.ts";
import { icnProtocol } from "./addresses.ts";
import type { IcnClient } from "./client.ts";
import { ONE_DAY, ScalerNodeStatus, WAD, type ScalerNodeStatusName } from "./constants.ts";
import { CONFIRMATION_LAG } from "./snapshot.ts";

const PROXY = icnProtocol.address;
/** `ScalerNodeStatus.Validated` in IICNRegistryStorage.sol: the node accepts stake. */
const VALIDATED = 2;
const BATCH = 100;
const MAX_ID = 5_000;

export interface ScalerNodeSummary {
  id: bigint;
  name: string;
  status: ScalerNodeStatusName;
  /** Whether delegateCollateral accepts this node. */
  acceptsStake: boolean;
  /** Share of the node's rewards passed to its stakers (1e18 = 100%). */
  stakerShare: bigint;
  /** ICNT staked on the node by everyone. */
  totalStaked: bigint;
  totalCapacity: bigint;
  utilizedCapacity: bigint;
}

/** Reads every registered ScalerNode. Ids are sequential; stops after a batch with none. */
export async function readScalerNodes(client: IcnClient, blockNumber?: bigint): Promise<ScalerNodeSummary[]> {
  const block = blockNumber ?? (await client.getBlockNumber({ cacheTime: 0 })) - CONFIRMATION_LAG;
  const out: ScalerNodeSummary[] = [];
  for (let start = 1; start <= MAX_ID; start += BATCH) {
    const ids = Array.from({ length: BATCH }, (_, i) => BigInt(start + i));
    const res = await client.multicall({
      blockNumber: block,
      allowFailure: true,
      contracts: ids.flatMap((id) => [
        { address: PROXY, abi: icnRegistryGettersAbi, functionName: "getScalerNode", args: [id] },
        { address: PROXY, abi: icnRegistryGettersAbi, functionName: "getProtocolScalerNodeStatus", args: [id] },
        { address: PROXY, abi: hpDelegationAbi, functionName: "getNodeTotalDelegatedICNT", args: [id] },
      ] as const),
    });
    let found = 0;
    ids.forEach((id, k) => {
      const [node, status, staked] = [res[3 * k], res[3 * k + 1], res[3 * k + 2]];
      if (node?.status !== "success") return;
      found++;
      const sn = node.result as { status: number; name: string; nodeRewardShare: bigint; totalCapacity: bigint; utilizedCapacity: bigint };
      out.push({
        id,
        name: sn.name,
        status: status?.status === "success" ? (ScalerNodeStatus[status.result as number] ?? "None") : "None",
        acceptsStake: sn.status === VALIDATED,
        stakerShare: sn.nodeRewardShare,
        totalStaked: staked?.status === "success" ? (staked.result as bigint) : 0n,
        totalCapacity: sn.totalCapacity,
        utilizedCapacity: sn.utilizedCapacity,
      });
    });
    if (found === 0) break;
  }
  return out;
}

/**
 * ICNT a year that each node passes to all its stakers together, at today's rate. Measured, not
 * modelled: runs `unclaimedHpRewards` now and one day later in a simulation (eth_simulateV1) and
 * multiplies the difference by 365. Bookings that end, new bookings and share changes move it.
 * Nodes that pay stakers nothing (stakerShare 0) are skipped and reported as 0.
 */
export async function nodeStakerRewardsPerYear(client: IcnClient, nodes: ScalerNodeSummary[]): Promise<Map<bigint, bigint>> {
  const out = new Map<bigint, bigint>(nodes.map((n) => [n.id, 0n]));
  const paying = nodes.filter((n) => n.acceptsStake && n.stakerShare > 0n);
  if (paying.length === 0) return out;
  const blockNumber = (await client.getBlockNumber({ cacheTime: 0 })) - CONFIRMATION_LAG;
  const block = await client.getBlock({ blockNumber });
  const calls = paying.map((n) => ({ to: PROXY, data: encodeFunctionData({ abi: hpRewardsAbi, functionName: "unclaimedHpRewards", args: [n.id] }) }));
  const [now, later] = await client.simulateBlocks({
    blockNumber,
    validation: false,
    blocks: [{ calls }, { blockOverrides: { time: block.timestamp + BigInt(ONE_DAY) }, calls }],
  });
  paying.forEach((n, i) => {
    const a = now?.calls[i];
    const b = later?.calls[i];
    if (a?.status !== "success" || b?.status !== "success") return;
    const [, before] = decodeFunctionResult({ abi: hpRewardsAbi, functionName: "unclaimedHpRewards", data: a.data });
    const [, after] = decodeFunctionResult({ abi: hpRewardsAbi, functionName: "unclaimedHpRewards", data: b.data });
    // With no stake on the node the contract reports 0 for stakers; the share would go to the first one.
    out.set(n.id, after > before ? (after - before) * 365n : 0n);
  });
  return out;
}

/** Extra yearly rate (1e18 = 100%) for `amount` newly staked on a node that pays `perYear` to its stakers. */
export function nodeShareApy(perYear: bigint, totalStaked: bigint, amount: bigint): bigint {
  const after = totalStaked + amount;
  return after === 0n ? 0n : (perYear * WAD) / after;
}

/** Plain-language node status for people who don't know ICN's terms. */
export function nodeStatusText(status: ScalerNodeStatusName): string {
  switch (status) {
    case "Booked": return "rented";
    case "Active": return "not rented";
    case "Registered": return "not ready yet";
    case "Offboarded": return "removed from ICN";
    default: return "unknown";
  }
}
