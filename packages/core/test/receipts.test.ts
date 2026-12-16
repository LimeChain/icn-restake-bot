import { describe, expect, it } from "vitest";
import { encodeAbiParameters, encodeEventTopics, type Hex } from "viem";
import { hpDelegationAbi, icnProtocol, stakesFromLogs } from "../src/index.ts";

const OWNER = "0x00000000000000000000000000000000000A11cE";
const OTHER = "0x0000000000000000000000000000000000000001";

/** Encodes an ICN delegation event as the proxy would emit it. */
function log(eventName: "CollateralDelegated" | "CollateralDelegatedV2", args: Record<string, unknown>, address: string = icnProtocol.address) {
  const item = hpDelegationAbi.find((x) => x.type === "event" && x.name === eventName) as { inputs: readonly { name: string; type: string; indexed?: boolean }[] };
  const indexed = Object.fromEntries(item.inputs.filter((i) => i.indexed).map((i) => [i.name, args[i.name]]));
  const plain = item.inputs.filter((i) => !i.indexed);
  return {
    address: address as Hex,
    topics: encodeEventTopics({ abi: hpDelegationAbi, eventName, args: indexed as never }) as [Hex, ...Hex[]],
    data: encodeAbiParameters(plain as never, plain.map((i) => args[i.name] ?? 0n) as never),
  };
}

describe("stakesFromLogs", () => {
  const stake = { nodeId: 8n, delegator: OWNER, amount: 478n, apyScalingFactor: 1n, unlockTimestamp: 1_921_307_289n };
  it("reads the wallet's new stakes, once each, from the ICN proxy only", () => {
    const v2 = hpDelegationAbi.find((x) => x.type === "event" && x.name === "CollateralDelegatedV2") as { inputs: readonly { name: string }[] };
    const v2args = Object.fromEntries(v2.inputs.map((i) => [i.name, i.name === "delegator" ? OWNER : (stake as Record<string, unknown>)[i.name] ?? 0n]));
    const logs = [
      log("CollateralDelegated", stake),
      log("CollateralDelegatedV2", v2args), // same stake again, must not count twice
      log("CollateralDelegated", { ...stake, delegator: OTHER }),
      log("CollateralDelegated", stake, "0x000000000000000000000000000000000000dEaD"),
    ];
    expect(stakesFromLogs(logs, OWNER)).toEqual([{ nodeId: 8n, amount: 478n, unlockAt: 1_921_307_289 }]);
  });
});
