/**
 * How fast a wallet's rewards come in, measured rather than guessed: the same reward reads the
 * snapshot makes are simulated (eth_simulateV1) at the snapshot's block and 7 days later, and
 * the difference is divided by 7. Nothing is sent.
 *
 * Checked on a live wallet (10 Dec 2026): both kinds grow linearly with time, and the ICNT part
 * matches stake × base APY. Assumes nothing changes meanwhile (no new stakes, same reward rates),
 * so it is "at today's pace".
 */
import { decodeFunctionResult, encodeFunctionData, type Address, type Hex } from "viem";
import { hpDelegationAbi, linkRewardsAbi } from "./abis/index.ts";
import { icnProtocol } from "./addresses.ts";
import type { IcnClient } from "./client.ts";
import { ONE_DAY } from "./constants.ts";
import type { WalletSnapshot } from "./snapshot.ts";

export interface RewardPace {
  /** ICN Link rewards per day, in wei. */
  linkPerDay: bigint;
  /** ICNT staking rewards per day, in wei. */
  icntPerDay: bigint;
  perDay: bigint;
}

const WINDOW_DAYS = 7n;

interface Read { kind: "link" | "icnt"; data: Hex; decode: (data: Hex) => bigint }

export async function measureRewardPace(client: IcnClient, s: WalletSnapshot): Promise<RewardPace> {
  const owner = s.address as Address;
  const reads: Read[] = [
    ...s.linkStakes.filter((l) => !l.unstaked).map((l): Read => ({
      kind: "link",
      data: encodeFunctionData({ abi: linkRewardsAbi, functionName: "getPendingRewards", args: [owner, BigInt(l.stakeIndex), l.nodeTypeId] }),
      decode: (data) => decodeFunctionResult({ abi: linkRewardsAbi, functionName: "getPendingRewards", data }) as bigint,
    })),
    ...s.icnt.flatMap((p) => p.nodes.filter((nd) => nd.reclaimReadyEra === 0n).map((nd): Read => ({
      kind: "icnt",
      data: encodeFunctionData({ abi: hpDelegationAbi, functionName: "unclaimedDelegationRewards", args: [owner, BigInt(p.lockedDelegationIndex), BigInt(nd.nodeDelegationIndex)] }),
      decode: (data) => decodeFunctionResult({ abi: hpDelegationAbi, functionName: "unclaimedDelegationRewards", data }) as bigint,
    }))),
  ];
  const pace: RewardPace = { linkPerDay: 0n, icntPerDay: 0n, perDay: 0n };
  if (reads.length === 0 || s.protocol.paused) return pace;

  const calls = reads.map((r) => ({ to: icnProtocol.address, data: r.data }));
  const t = BigInt(s.protocol.timestamp);
  const [now, later] = await client.simulateBlocks({
    blockNumber: s.protocol.blockNumber,
    validation: false,
    blocks: [
      { blockOverrides: { time: t + 1n }, calls },
      { blockOverrides: { time: t + 1n + WINDOW_DAYS * BigInt(ONE_DAY) }, calls },
    ],
  });
  reads.forEach((r, i) => {
    const a = now?.calls[i];
    const b = later?.calls[i];
    if (a?.status !== "success" || b?.status !== "success") return;
    const grew = r.decode(b.data) - r.decode(a.data);
    if (grew <= 0n) return;
    if (r.kind === "link") pace.linkPerDay += grew / WINDOW_DAYS;
    else pace.icntPerDay += grew / WINDOW_DAYS;
  });
  pace.perDay = pace.linkPerDay + pace.icntPerDay;
  return pace;
}
