/**
 * What a transaction actually staked, read from its receipt rather than from the plan: each
 * `CollateralDelegated` event the ICN proxy emitted for the wallet (from delegateCollateral and
 * from batchDelegateRewards alike).
 */
import { decodeEventLog, getAddress, type Log } from "viem";
import { hpDelegationAbi } from "./abis/index.ts";
import { icnProtocol } from "./addresses.ts";

export interface NewStake {
  nodeId: bigint;
  amount: bigint;
  unlockAt: number;
}

export function stakesFromLogs(logs: readonly Pick<Log, "address" | "data" | "topics">[], owner: string): NewStake[] {
  const out: NewStake[] = [];
  for (const log of logs) {
    if (getAddress(log.address) !== icnProtocol.address) continue;
    try {
      // decodeEventLog picks the event by its topic, whatever eventName says, so check the name.
      // ICN also emits CollateralDelegatedV2 for the same stake; counting only V1 avoids doubling.
      const e = decodeEventLog({ abi: hpDelegationAbi, data: log.data, topics: log.topics as never });
      if (e.eventName !== "CollateralDelegated" || getAddress(e.args.delegator) !== getAddress(owner)) continue;
      out.push({ nodeId: e.args.nodeId, amount: e.args.amount, unlockAt: Number(e.args.unlockTimestamp) });
    } catch {
      // another event
    }
  }
  return out;
}
