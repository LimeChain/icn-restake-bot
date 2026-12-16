import { describe, expect, it } from "vitest";
import { decodeAbiParameters, encodeFunctionData, numberToHex, slice, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { hpDelegationAbi, linkRewardsAbi } from "../src/abis/index.ts";
import { icnProtocol } from "../src/addresses.ts";
import {
  PIN_OFFSETS,
  ROOT_AUTHORITY,
  buildHelperGrant,
  groupForCall,
  withGroup,
  delegationTypedData,
  encodeRedeem,
  isSignedByDelegator,
} from "../src/delegation.ts";
import { enforcers } from "../src/metamask.ts";

const owner = privateKeyToAccount(generatePrivateKey());
const helper = privateKeyToAccount(generatePrivateKey()).address;
const policy = { owner: owner.address, helper, nodeIds: [7n, 9n], lockDays: 365, validUntil: 1_900_000_000 };
const word = (n: bigint) => numberToHex(n, { size: 32 });
const at = (data: Hex, offset: number) => slice(data, offset, offset + 32);

describe("calldata pin offsets", () => {
  it("batchDelegateRewards keeps nodeId and lock where the pins look, whatever the array sizes", () => {
    for (const n of [1, 3, 20]) {
      const ids = Array.from({ length: n }, (_, i) => BigInt(i));
      const data = encodeFunctionData({ abi: linkRewardsAbi, functionName: "batchDelegateRewards",
        args: [ids, ids.map(() => 1), ids, 7n, 365n * 86_400n] });
      expect(at(data, PIN_OFFSETS.batchDelegateRewards.nodeId)).toBe(word(7n));
      expect(at(data, PIN_OFFSETS.batchDelegateRewards.lock)).toBe(word(365n * 86_400n));
    }
  });
  it("delegateCollateral keeps nodeId and lock where the pins look", () => {
    const data = encodeFunctionData({ abi: hpDelegationAbi, functionName: "delegateCollateral", args: [7n, 123n, 365n * 86_400n] });
    expect(at(data, PIN_OFFSETS.delegateCollateral.nodeId)).toBe(word(7n));
    expect(at(data, PIN_OFFSETS.delegateCollateral.lock)).toBe(word(365n * 86_400n));
  });
});

describe("buildHelperGrant", () => {
  const g = buildHelperGrant(policy);
  const d = g.delegation;
  const orTerms = d.caveats.find((c) => c.enforcer === enforcers.logicalOr.address)!.terms;
  const [groups] = decodeAbiParameters([{ type: "tuple[]", components: [{ type: "tuple[]", name: "caveats", components: [
    { type: "address", name: "enforcer" }, { type: "bytes", name: "terms" }, { type: "bytes", name: "args" }] }] }], orTerms);

  it("is one root delegation from the staker to the helper, limited to the ICN proxy, 0 ETH and an end date", () => {
    expect(d).toMatchObject({ delegate: helper, delegator: owner.address, authority: ROOT_AUTHORITY, signature: "0x" });
    const terms = Object.fromEntries(d.caveats.map((c) => [c.enforcer, c.terms]));
    expect(terms[enforcers.allowedTargets.address]?.toLowerCase()).toBe(icnProtocol.address.toLowerCase());
    expect(terms[enforcers.valueLte.address]).toBe(word(0n));
    expect(BigInt(slice(terms[enforcers.timestamp.address]!, 16, 32))).toBe(1_900_000_000n);
  });

  it("has a claim group without pins and, per node, restake and stake groups with node and lock pinned", () => {
    expect(groups).toHaveLength(1 + 2 * policy.nodeIds.length);
    const pins = (i: number) => groups[i]!.caveats.filter((c) => c.enforcer === enforcers.allowedCalldata.address).map((c) => c.terms);
    expect(pins(g.groups.claim)).toEqual([]);
    expect(pins(g.groups.restakeLinkRewards["7"]!)).toEqual([
      `${word(BigInt(PIN_OFFSETS.batchDelegateRewards.nodeId))}${word(7n).slice(2)}`,
      `${word(BigInt(PIN_OFFSETS.batchDelegateRewards.lock))}${word(365n * 86_400n).slice(2)}`,
    ]);
    expect(pins(g.groups.stakeIcnt["9"]!)).toEqual([
      `${word(BigInt(PIN_OFFSETS.delegateCollateral.nodeId))}${word(9n).slice(2)}`,
      `${word(BigInt(PIN_OFFSETS.delegateCollateral.lock))}${word(365n * 86_400n).slice(2)}`,
    ]);
    // Every group names exactly which functions it allows.
    for (const grp of groups) expect(grp.caveats[0]!.enforcer).toBe(enforcers.allowedMethods.address);
  });

  it("finds the group for each planned call, and none for anything else", () => {
    const stake = (node: bigint, lock = 365n) => encodeFunctionData({ abi: hpDelegationAbi, functionName: "delegateCollateral", args: [node, 1n, lock * 86_400n] });
    expect(groupForCall(g, icnProtocol.address, stake(9n))).toBe(g.groups.stakeIcnt["9"]);
    expect(groupForCall(g, icnProtocol.address, stake(8n))).toBeUndefined();
    expect(groupForCall(g, icnProtocol.address, "0x49478ccd" + "00".repeat(64) as Hex)).toBe(g.groups.claim);
    expect(groupForCall(g, owner.address, stake(9n))).toBeUndefined();
    const restake = encodeFunctionData({ abi: linkRewardsAbi, functionName: "batchDelegateRewards", args: [[0n], [1], [0n], 7n, 365n * 86_400n] });
    expect(groupForCall(g, icnProtocol.address, restake)).toBe(g.groups.restakeLinkRewards["7"]);
  });

  it("sets the chosen group in the unsigned args only, so the signature still holds", async () => {
    const signed = { ...d, signature: await owner.signTypedData(delegationTypedData(d)) };
    const picked = withGroup(signed, 2);
    expect(await isSignedByDelegator(picked)).toBe(true);
    const args = picked.caveats.find((c) => c.enforcer === enforcers.logicalOr.address)!.args;
    const [sel] = decodeAbiParameters([{ type: "tuple", components: [{ type: "uint256", name: "groupIndex" }, { type: "bytes[]", name: "caveatArgs" }] }], args);
    expect(sel.groupIndex).toBe(2n);
    expect(sel.caveatArgs).toHaveLength(groups[2]!.caveats.length);
  });

  it("rejects bad policies", () => {
    expect(() => buildHelperGrant({ ...policy, lockDays: 30 })).toThrow();
    expect(() => buildHelperGrant({ ...policy, lockDays: 90.5 })).toThrow();
    expect(() => buildHelperGrant({ ...policy, lockDays: 2000 })).toThrow();
    expect(() => buildHelperGrant({ ...policy, helper: owner.address })).toThrow();
    expect(() => buildHelperGrant({ ...policy, nodeIds: [] })).toThrow();
    expect(() => buildHelperGrant({ ...policy, nodeIds: [1n, 1n] })).toThrow();
    expect(() => buildHelperGrant({ ...policy, nodeIds: [1n, 2n, 3n, 4n, 5n, 6n] })).toThrow();
  });

  it("recognises the staker's signature and nothing else", async () => {
    const signed = { ...d, signature: await owner.signTypedData(delegationTypedData(d)) };
    expect(await isSignedByDelegator(signed)).toBe(true);
    expect(await isSignedByDelegator(d)).toBe(false);
    const other = privateKeyToAccount(generatePrivateKey());
    expect(await isSignedByDelegator({ ...d, signature: await other.signTypedData(delegationTypedData(d)) })).toBe(false);
    expect(await isSignedByDelegator({ ...signed, caveats: signed.caveats.slice(1) })).toBe(false);
  });

  it("encodes a redeem and refuses an empty one", () => {
    expect(encodeRedeem([{ delegation: d, to: icnProtocol.address, data: "0x49478ccd" }]).slice(0, 10)).toBe("0xcef6d209");
    expect(() => encodeRedeem([])).toThrow();
  });
});
