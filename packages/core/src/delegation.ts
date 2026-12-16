/**
 * Auto-mode permissions: the delegations a staker signs for the toolkit's helper key, and the
 * calls the helper key makes with them. Pure encoding, no network access.
 *
 * Read docs/safety-model.md first. In short:
 * - The helper key never holds tokens or the staker's key. It can only ask the staker's wallet
 *   (upgraded with EIP-7702 to MetaMask's EIP7702StatelessDeleGator) to call ICN, and only within
 *   the caveats below, which MetaMask's enforcer contracts check on every call.
 * - MetaMask's enforcers only accept single calls, and a calldata pin sits at one fixed byte
 *   position. Different ICN functions keep the node id in different positions, so the one
 *   delegation holds a LogicalOrWrapperEnforcer with a complete rule set (group) per function and
 *   node; each call picks the group that allows it.
 */
import {
  concat,
  decodeAbiParameters,
  encodeAbiParameters,
  encodeFunctionData,
  encodePacked,
  hashStruct,
  numberToHex,
  recoverTypedDataAddress,
  toFunctionSelector,
  type Address,
  type Hex,
} from "viem";
import { delegationManagerAbi, hpDelegationAbi, linkRewardsAbi } from "./abis/index.ts";
import { BASE_CHAIN_ID, icnProtocol } from "./addresses.ts";
import { ONE_DAY } from "./constants.ts";
import { delegationManager, enforcers } from "./metamask.ts";

export interface Caveat {
  enforcer: Address;
  terms: Hex;
  /** Extra data passed at redemption time. Not signed. Only the OR enforcer uses it (the group). */
  args: Hex;
}

export interface Delegation {
  /** Who may use the delegation: the helper key's address. */
  delegate: Address;
  /** Who grants it: the staker's wallet. */
  delegator: Address;
  /** ROOT_AUTHORITY for a delegation granted directly by the wallet. */
  authority: Hex;
  caveats: Caveat[];
  /** Makes otherwise identical delegations distinct (and so separately revocable). */
  salt: bigint;
  /** The staker's EIP-712 signature. "0x" until signed. */
  signature: Hex;
}

/** Marks a delegation granted directly by the delegator, not re-delegated. */
export const ROOT_AUTHORITY: Hex = "0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff";
/** ERC-7579 mode: single call, revert on failure. The only mode the enforcers accept. */
export const SINGLE_CALL_MODE: Hex = numberToHex(0, { size: 32 });

// ---------------------------------------------------------------------------------------------
// EIP-712 (matches DelegationManager v1.3.0: EncoderLib and Constants.sol)

export const delegationDomain = {
  name: "DelegationManager",
  version: "1",
  chainId: BASE_CHAIN_ID,
  verifyingContract: delegationManager.address,
} as const;

export const delegationTypes = {
  Delegation: [
    { name: "delegate", type: "address" },
    { name: "delegator", type: "address" },
    { name: "authority", type: "bytes32" },
    { name: "caveats", type: "Caveat[]" },
    { name: "salt", type: "uint256" },
  ],
  Caveat: [
    { name: "enforcer", type: "address" },
    { name: "terms", type: "bytes" },
  ],
} as const;

const message = (d: Delegation) => ({
  delegate: d.delegate,
  delegator: d.delegator,
  authority: d.authority,
  caveats: d.caveats.map(({ enforcer, terms }) => ({ enforcer, terms })),
  salt: d.salt,
});

/** What the staker's wallet signs (eth_signTypedData_v4). */
export function delegationTypedData(d: Delegation) {
  return { domain: delegationDomain, types: delegationTypes, primaryType: "Delegation" as const, message: message(d) };
}

/** The id DelegationManager uses for a delegation, e.g. in disabledDelegations(hash). */
export function delegationHash(d: Delegation): Hex {
  return hashStruct({ data: message(d), primaryType: "Delegation", types: delegationTypes });
}

/** True when the delegation carries a valid signature by its delegator. */
export async function isSignedByDelegator(d: Delegation): Promise<boolean> {
  if (d.signature === "0x") return false;
  try {
    const signer = await recoverTypedDataAddress({ ...delegationTypedData(d), signature: d.signature });
    return signer.toLowerCase() === d.delegator.toLowerCase();
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------------
// Caveat terms (formats from each enforcer's getTermsInfo)

export const caveat = {
  /** AllowedTargetsEnforcer: packed 20-byte addresses. */
  allowedTargets: (targets: Address[]): Caveat => ({ enforcer: enforcers.allowedTargets.address, terms: concat(targets), args: "0x" }),
  /** AllowedMethodsEnforcer: packed 4-byte selectors. */
  allowedMethods: (selectors: Hex[]): Caveat => ({ enforcer: enforcers.allowedMethods.address, terms: concat(selectors), args: "0x" }),
  /** AllowedCalldataEnforcer: 32-byte start offset, then the bytes that must appear there. */
  calldataEquals: (offset: number, value: Hex): Caveat => ({
    enforcer: enforcers.allowedCalldata.address,
    terms: concat([numberToHex(offset, { size: 32 }), value]),
    args: "0x",
  }),
  /** TimestampEnforcer: uint128 "not before" (0 = none), then uint128 "not after". */
  validUntil: (unixSeconds: number): Caveat => ({
    enforcer: enforcers.timestamp.address,
    terms: concat([numberToHex(0, { size: 16 }), numberToHex(unixSeconds, { size: 16 })]),
    args: "0x",
  }),
  /** ValueLteEnforcer: the most ETH (wei) a call may carry. */
  maxValue: (wei: bigint): Caveat => ({ enforcer: enforcers.valueLte.address, terms: numberToHex(wei, { size: 32 }), args: "0x" }),
};

// ---------------------------------------------------------------------------------------------
// What the helper key may do

const selector = (abi: readonly unknown[], name: string): Hex => {
  const item = (abi as { type: string; name?: string }[]).find((x) => x.type === "function" && x.name === name);
  if (!item) throw new Error(`${name} is not in the ABI`);
  return toFunctionSelector(item as never);
};

/**
 * Functions each delegation allows. All are called on the ICN Protocol proxy and act on the
 * caller's own positions; rewards always go to the caller (the staker's wallet).
 */
export const HELPER_FUNCTIONS = {
  /** Claim functions: they only move rewards into a claim or into the staker's wallet. */
  claim: [
    ["linkRewards", "claimRewards"],
    ["linkRewards", "batchClaimRewards"],
    ["linkRewards", "claimFixedRewards"],
    ["hpDelegation", "initiateDelegationRewardsClaim"],
    ["hpDelegation", "batchInitiateDelegationRewardsClaim"],
    ["hpDelegation", "claimDelegationRewards"],
  ],
  /** Restakes ICN Link reward claims straight into an ICNT stake. */
  restakeLinkRewards: [["linkRewards", "batchDelegateRewards"]],
  /** Stakes ICNT from the wallet. Limited by the ICNT allowance the staker gave the proxy. */
  stakeIcnt: [["hpDelegation", "delegateCollateral"]],
} as const;

const MODULE_ABIS = { linkRewards: linkRewardsAbi, hpDelegation: hpDelegationAbi } as const;
const selectorsOf = (group: keyof typeof HELPER_FUNCTIONS) =>
  HELPER_FUNCTIONS[group].map(([module, fn]) => selector(MODULE_ABIS[module], fn));

/**
 * Byte offsets of the pinned arguments in the calldata (4-byte selector, then 32-byte words).
 * batchDelegateRewards(uint256[] stakeIndexes, uint8[] nodeTypes, uint256[] claimIndexes, uint256 nodeId, uint256 lockDuration):
 *   three array offsets come first, so nodeId is word 3 and lockDuration word 4.
 * delegateCollateral(uint256 _nodeId, uint256 _amount, uint256 _lockupDurationInSeconds):
 *   nodeId is word 0 and the lock word 2.
 * Unit tests encode real calls and check these positions.
 */
export const PIN_OFFSETS = {
  batchDelegateRewards: { nodeId: 4 + 32 * 3, lock: 4 + 32 * 4 },
  delegateCollateral: { nodeId: 4, lock: 4 + 32 * 2 },
} as const;

export interface HelperPolicy {
  /** The staker's wallet (delegator). */
  owner: Address;
  /** The helper key's address (delegate). */
  helper: Address;
  /** ScalerNodes restakes may go to, at most MAX_HELPER_NODES. */
  nodeIds: bigint[];
  /** Lock for every restake, in whole days. Link reward restakes need at least 90. */
  lockDays: number;
  /** Unix time after which the helper can no longer act. */
  validUntil: number;
  /** Distinguishes this grant from earlier ones. Defaults to validUntil. */
  salt?: bigint;
}

export const MIN_LINK_RESTAKE_LOCK_DAYS = 90;
export const MAX_LOCK_DAYS = 1_440;
export const MAX_HELPER_NODES = 5;

/** Which OR group allows which action. Indexes into the LogicalOrWrapperEnforcer terms. */
export interface HelperGroups {
  claim: number;
  /** By node id. */
  restakeLinkRewards: Record<string, number>;
  stakeIcnt: Record<string, number>;
}

export interface HelperGrant {
  /** The one delegation the staker signs. */
  delegation: Delegation;
  groups: HelperGroups;
}

const caveatGroupsType = [{ type: "tuple[]", components: [{ type: "tuple[]", name: "caveats", components: [
  { type: "address", name: "enforcer" }, { type: "bytes", name: "terms" }, { type: "bytes", name: "args" },
] }] }] as const;
const selectedGroupType = [{ type: "tuple", components: [{ type: "uint256", name: "groupIndex" }, { type: "bytes[]", name: "caveatArgs" }] }] as const;

/**
 * The single delegation for a policy. The staker signs it once in their wallet.
 *
 * Caveats on every use: target is the ICN proxy only, no ETH, expires at validUntil. Plus one
 * LogicalOrWrapperEnforcer caveat whose groups are, each complete on its own:
 *   - claim: the claim functions only;
 *   - per node: batchDelegateRewards with that node id and the lock pinned;
 *   - per node: delegateCollateral with that node id and the lock pinned.
 * The helper picks a group on each call, so every group must be safe on its own (they are: the
 * weakest is "claim", which only moves rewards to the staker).
 */
export function buildHelperGrant(p: HelperPolicy): HelperGrant {
  if (!Number.isInteger(p.lockDays) || p.lockDays < MIN_LINK_RESTAKE_LOCK_DAYS || p.lockDays > MAX_LOCK_DAYS) {
    throw new Error(`lock must be a whole number of days from ${MIN_LINK_RESTAKE_LOCK_DAYS} to ${MAX_LOCK_DAYS}`);
  }
  if (p.owner.toLowerCase() === p.helper.toLowerCase()) throw new Error("the helper key must not be the staker's wallet");
  if (p.nodeIds.length === 0 || p.nodeIds.length > MAX_HELPER_NODES) throw new Error(`choose 1 to ${MAX_HELPER_NODES} nodes`);
  if (new Set(p.nodeIds).size !== p.nodeIds.length || p.nodeIds.some((n) => n <= 0n)) throw new Error("node ids must be distinct and positive");
  const word = (n: bigint) => numberToHex(n, { size: 32 });
  const lock = word(BigInt(p.lockDays * ONE_DAY));
  const groups: Caveat[][] = [[caveat.allowedMethods(selectorsOf("claim"))]];
  const index: HelperGroups = { claim: 0, restakeLinkRewards: {}, stakeIcnt: {} };
  for (const id of p.nodeIds) {
    index.restakeLinkRewards[id.toString()] = groups.length;
    groups.push([
      caveat.allowedMethods(selectorsOf("restakeLinkRewards")),
      caveat.calldataEquals(PIN_OFFSETS.batchDelegateRewards.nodeId, word(id)),
      caveat.calldataEquals(PIN_OFFSETS.batchDelegateRewards.lock, lock),
    ]);
    index.stakeIcnt[id.toString()] = groups.length;
    groups.push([
      caveat.allowedMethods(selectorsOf("stakeIcnt")),
      caveat.calldataEquals(PIN_OFFSETS.delegateCollateral.nodeId, word(id)),
      caveat.calldataEquals(PIN_OFFSETS.delegateCollateral.lock, lock),
    ]);
  }
  const orTerms = encodeAbiParameters(caveatGroupsType, [groups.map((caveats) => ({ caveats }))]);
  return {
    groups: index,
    delegation: {
      delegate: p.helper,
      delegator: p.owner,
      authority: ROOT_AUTHORITY,
      caveats: [
        caveat.allowedTargets([icnProtocol.address]),
        caveat.maxValue(0n),
        caveat.validUntil(p.validUntil),
        { enforcer: enforcers.logicalOr.address, terms: orTerms, args: "0x" },
      ],
      salt: p.salt ?? BigInt(p.validUntil),
      signature: "0x",
    },
  };
}

/** The OR group that allows this call, or undefined if none does (then the helper must not send it). */
export function groupForCall(grant: HelperGrant, to: Address, data: Hex): number | undefined {
  if (to.toLowerCase() !== icnProtocol.address.toLowerCase() || data.length < 10) return undefined;
  const sel = data.slice(0, 10).toLowerCase();
  if (selectorsOf("claim").some((s) => s.toLowerCase() === sel)) return grant.groups.claim;
  const wordAt = (offset: number) => BigInt(`0x${data.slice(2 + offset * 2, 2 + offset * 2 + 64)}`).toString();
  if (selectorsOf("restakeLinkRewards")[0]!.toLowerCase() === sel) return grant.groups.restakeLinkRewards[wordAt(PIN_OFFSETS.batchDelegateRewards.nodeId)];
  if (selectorsOf("stakeIcnt")[0]!.toLowerCase() === sel) return grant.groups.stakeIcnt[wordAt(PIN_OFFSETS.delegateCollateral.nodeId)];
  return undefined;
}

/** The grant's delegation with the OR caveat's args set to pick `groupIndex` (args are not signed). */
export function withGroup(d: Delegation, groupIndex: number): Delegation {
  const caveats = d.caveats.map((c) => {
    if (c.enforcer.toLowerCase() !== enforcers.logicalOr.address.toLowerCase()) return c;
    const [groups] = decodeAbiParameters(caveatGroupsType, c.terms);
    const group = groups[groupIndex];
    if (!group) throw new Error(`no OR group ${groupIndex}`);
    return { ...c, args: encodeAbiParameters(selectedGroupType, [{ groupIndex: BigInt(groupIndex), caveatArgs: group.caveats.map(() => "0x" as Hex) }]) };
  });
  return { ...d, caveats };
}

// ---------------------------------------------------------------------------------------------
// Using the delegations (helper key side) and revoking them (staker side)

const caveatTuple = { type: "tuple[]", name: "caveats", components: [
  { type: "address", name: "enforcer" }, { type: "bytes", name: "terms" }, { type: "bytes", name: "args" },
] } as const;
const delegationTuple = { type: "tuple", components: [
  { type: "address", name: "delegate" },
  { type: "address", name: "delegator" },
  { type: "bytes32", name: "authority" },
  caveatTuple,
  { type: "uint256", name: "salt" },
  { type: "bytes", name: "signature" },
] } as const;

export interface DelegatedCall {
  delegation: Delegation;
  /** Contract the staker's wallet calls. */
  to: Address;
  data: Hex;
}

/** A permission context: abi.encode(Delegation[]), here a chain of one delegation. */
export function encodePermissionContext(d: Delegation): Hex {
  return encodeAbiParameters([{ type: "tuple[]", components: delegationTuple.components }], [[d]]);
}

/** Calldata for DelegationManager.redeemDelegations: each call runs as the staker's wallet. */
export function encodeRedeem(calls: DelegatedCall[]): Hex {
  if (calls.length === 0) throw new Error("nothing to redeem");
  const contexts = calls.map((c) => encodePermissionContext(c.delegation));
  const executions = calls.map((c) => encodePacked(["address", "uint256", "bytes"], [c.to, 0n, c.data]));
  return encodeFunctionData({
    abi: delegationManagerAbi,
    functionName: "redeemDelegations",
    args: [contexts, calls.map(() => SINGLE_CALL_MODE), executions],
  });
}

/** Calldata the staker sends from their own wallet to revoke one delegation. */
export function encodeDisable(d: Delegation): Hex {
  return encodeFunctionData({ abi: delegationManagerAbi, functionName: "disableDelegation", args: [d] });
}
