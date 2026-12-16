/**
 * Runs a plan's calls with eth_simulateV1 on the current Base state, as if the wallet sent them
 * one after another. Nothing is signed or sent. The rule: every write is simulated first
 * and only sent if the simulation passes.
 */
import { decodeErrorResult, type Abi, type Address, type Hex } from "viem";
import * as abis from "@icn-agent-toolkit/core";
import { CONFIRMATION_LAG, type IcnClient } from "@icn-agent-toolkit/core";
import type { PlannedCall } from "./plan.ts";

export interface SimulatedCall {
  label: string;
  ok: boolean;
  /** Decoded revert reason when the call failed. */
  reason?: string;
  gasUsed: bigint;
}

export interface SimulationResult {
  ok: boolean;
  blockNumber: bigint;
  calls: SimulatedCall[];
  /** First failure, in plain words, if any. */
  failure?: string;
}

const errorAbi: Abi = [
  abis.linkRewardsAbi, abis.linkStakingAbi, abis.hpDelegationAbi, abis.hpRewardsAbi, abis.icnTokenAbi,
  abis.accessControlAbi, abis.eraManagerAbi, abis.delegationManagerAbi,
].flatMap((abi) => (abi as Abi).filter((x) => x.type === "error"));

export function decodeRevert(data: Hex | undefined): string {
  if (!data || data === "0x") return "reverted without a reason";
  try {
    const e = decodeErrorResult({ abi: errorAbi, data }) as { errorName: string; args?: readonly unknown[] };
    return e.errorName === "Error" ? String(e.args?.[0]) : e.errorName;
  } catch {
    return `unknown error ${data.slice(0, 10)}`;
  }
}

export async function simulateCalls(client: IcnClient, from: Address, calls: PlannedCall[]): Promise<SimulationResult> {
  const blockNumber = (await client.getBlockNumber({ cacheTime: 0 })) - CONFIRMATION_LAG;
  const [block] = await client.simulateBlocks({
    blockNumber,
    validation: false,
    blocks: [{ calls: calls.map((c) => ({ from, to: c.to, data: c.data })) }],
  });
  const results: SimulatedCall[] = (block?.calls ?? []).map((r, i) => ({
    label: calls[i]!.label,
    ok: r.status === "success",
    reason: r.status === "success" ? undefined : decodeRevert(r.data),
    gasUsed: r.gasUsed,
  }));
  const firstFailure = results.find((r) => !r.ok);
  return {
    ok: results.length === calls.length && !firstFailure,
    blockNumber,
    calls: results,
    failure: firstFailure ? `"${firstFailure.label}" would fail: ${firstFailure.reason}` : undefined,
  };
}
