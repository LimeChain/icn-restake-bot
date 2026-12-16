/**
 * Fork test of Auto mode (option A in docs/safety-model.md), run against live Base state with
 * eth_simulateV1. Nothing is signed with a real key and nothing is sent.
 *
 * A throwaway "staker" key gets, through state overrides: EIP-7702 code pointing at MetaMask's
 * EIP7702StatelessDeleGator, some ICNT and one ICN Link. It signs the toolkit's one helper
 * delegation (built by packages/core/src/delegation.ts: one OR group per action and node). Then:
 *
 *   block 1  staker: approve ICNT (the helper's spend cap), stake ICNT, stake the Link
 *   block 2  +2 days. Helper: claim Link rewards and restake them (one transaction), then claim
 *            ICNT rewards and stake ICNT. Then every forbidden thing we can think of, each of
 *            which must be refused for the expected reason.
 *   block 3  after the expiry date, helper tries again (refused)
 *   block 4  staker revokes the delegation
 *   block 5  helper tries the revoked delegation (refused)
 *
 * Note (10 Dec 2026): the MetaMask extension refuses to sign delegations for its own accounts
 * when a site asks, so this flow can't be set up from MetaMask today. It is kept for wallets
 * that allow it (see docs/safety-model.md).
 *
 * Exits non-zero if any step doesn't end the way it should.
 * Usage: npm run simulate-auto-mode
 */
import {
  decodeErrorResult,
  decodeFunctionResult,
  encodeAbiParameters,
  encodeFunctionData,
  encodePacked,
  formatUnits,
  hashDomain,
  numberToHex,
  parseAbi,
  type Address,
  type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import * as abis from "../packages/core/src/abis/index.ts";
import { icnLink, icnToken } from "../packages/core/src/addresses.ts";
import {
  buildHelperGrant,
  groupForCall,
  withGroup,
  delegationDomain,
  delegationHash,
  delegationTypedData,
  encodeDisable,
  encodePermissionContext,
  encodeRedeem,
  SINGLE_CALL_MODE,
  type DelegatedCall,
  type Delegation,
} from "../packages/core/src/delegation.ts";
import { delegationManager, statelessDeleGatorCode } from "../packages/core/src/metamask.ts";
import {
  DAY, ERC721_OWNERS_SLOT, ICNT, ICNT_BALANCES_SLOT, NodeType, P, addrKey, client, findActiveHyperNodes,
  findUnstakedLink, findValidatedScalerNodes, mapSlot, read, uintKey,
} from "./lib/sim.ts";

const LOCK_DAYS = 365;
const DM = delegationManager.address;

interface Step {
  label: string;
  from: Address;
  to: Address;
  data: Hex;
  /** "success", or a piece of text the revert reason must contain. */
  expect: string;
}

const enc = (abi: readonly unknown[], functionName: string, args: readonly unknown[]): Hex =>
  encodeFunctionData({ abi, functionName, args } as never);

const errorAbi = [...abis.delegationManagerAbi, ...parseAbi(["error LockupDurationNotAllowed()"])];
function reason(data: Hex | undefined): string {
  if (!data || data === "0x") return "(empty revert)";
  try {
    const e = decodeErrorResult({ abi: errorAbi, data }) as { errorName: string; args?: readonly unknown[] };
    return e.errorName === "Error" ? String(e.args?.[0]) : e.errorName;
  } catch {
    return data.slice(0, 10);
  }
}

async function sign(account: PrivateKeyAccount, d: Delegation): Promise<Delegation> {
  return { ...d, signature: await account.signTypedData(delegationTypedData(d)) };
}

async function main(): Promise<void> {
  const staker = privateKeyToAccount(generatePrivateKey());
  const helper = privateKeyToAccount(generatePrivateKey());
  const stranger = privateKeyToAccount(generatePrivateKey());

  // 1. Our EIP-712 encoding must match the deployed DelegationManager exactly.
  const onchainDomain = await read<Hex>(DM, abis.delegationManagerAbi, "getDomainHash");
  if (onchainDomain !== hashDomain({ domain: { ...delegationDomain, chainId: BigInt(delegationDomain.chainId) }, types: { EIP712Domain: [
    { name: "name", type: "string" }, { name: "version", type: "string" },
    { name: "chainId", type: "uint256" }, { name: "verifyingContract", type: "address" },
  ] } })) throw new Error("EIP-712 domain does not match DelegationManager.getDomainHash()");

  const [[nodeId, otherNodeId], hnIds, linkId, paused] = await Promise.all([
    findValidatedScalerNodes(2), findActiveHyperNodes(5), findUnstakedLink(),
    read<boolean>(DM, abis.delegationManagerAbi, "paused"),
  ]);
  if (paused) throw new Error("DelegationManager is paused");
  if (nodeId === undefined || otherNodeId === undefined) throw new Error("need two ScalerNodes");
  const head = await client.getBlock();
  const now = Number(head.timestamp);
  const validUntil = now + 30 * 86_400;

  const grant = buildHelperGrant({ owner: staker.address, helper: helper.address, nodeIds: [nodeId], lockDays: LOCK_DAYS, validUntil });
  const unsigned = grant.delegation;
  const onchainHash = await read<Hex>(DM, abis.delegationManagerAbi, "getDelegationHash", [unsigned]);
  if (onchainHash !== delegationHash(unsigned)) throw new Error("delegation hash does not match DelegationManager.getDelegationHash()");
  const signed = await sign(staker, unsigned);
  /** The signed delegation with the OR group picked; by default the one the toolkit would pick. */
  const as = (group: number) => withGroup(signed, group);
  const G = { claim: grant.groups.claim, restake: grant.groups.restakeLinkRewards[nodeId.toString()]!, stake: grant.groups.stakeIcnt[nodeId.toString()]! };
  console.log(`EIP-712 domain and delegation hashes match the deployed DelegationManager.`);
  console.log(`Staker ${staker.address} (throwaway key), helper ${helper.address}`);
  console.log(`ScalerNode ${nodeId} (allowed), ScalerNode ${otherNodeId} (not allowed), Link #${linkId}, lock ${LOCK_DAYS} days\n`);

  const lock = BigInt(LOCK_DAYS) * DAY;
  const setupStake = 1_000n * ICNT;
  const cap = 500n * ICNT; // what the helper may stake from the wallet in total
  const helperStake = 400n * ICNT;

  const redeem = (calls: DelegatedCall[], from: Address = helper.address) => ({ from, to: DM, data: encodeRedeem(calls) });
  /** A call on the ICN proxy. Without a group, uses the group the toolkit would pick (or claim's, for calls no group allows). */
  const onProxy = (abi: readonly unknown[], fn: string, args: readonly unknown[], group?: number, d: Delegation = signed): DelegatedCall => {
    const data = enc(abi, fn, args);
    return { delegation: withGroup(d, group ?? groupForCall(grant, P, data) ?? G.claim), to: P, data };
  };
  /** A redeem with a hand-built mode or value, to test what encodeRedeem never produces. */
  const rawRedeem = (d: Delegation, mode: Hex, execution: Hex) => ({
    from: helper.address, to: DM,
    data: enc(abis.delegationManagerAbi, "redeemDelegations", [[encodePermissionContext(d)], [mode], [execution]]),
  });

  const linkClaim = onProxy(abis.linkRewardsAbi, "claimRewards", [0n, NodeType.HN]);
  const linkRestake = (node: bigint, lockSeconds: bigint, group?: number, d?: Delegation) =>
    onProxy(abis.linkRewardsAbi, "batchDelegateRewards", [[0n], [NodeType.HN], [0n], node, lockSeconds], group ?? G.restake, d);
  const stakeIcnt = (node: bigint, amount: bigint, lockSeconds: bigint, group?: number) =>
    onProxy(abis.hpDelegationAbi, "delegateCollateral", [node, amount, lockSeconds], group ?? G.stake);
  /** The OR caveat's args with a hand-picked group index and arg count, to test bad selections. */
  const badSelection = (groupIndex: bigint, argCount: number): Delegation => ({
    ...signed,
    caveats: signed.caveats.map((c, i) => i === signed.caveats.length - 1
      ? { ...c, args: encodeAbiParameters([{ type: "tuple", components: [{ type: "uint256", name: "groupIndex" }, { type: "bytes[]", name: "caveatArgs" }] }],
          [{ groupIndex, caveatArgs: Array.from({ length: argCount }, () => "0x" as Hex) }]) }
      : c),
  });

  for (const hnId of hnIds) {
    const block1: Step[] = [
      { label: "staker: approve ICNT for the proxy (setup stake + helper cap)", from: staker.address, to: icnToken.address,
        data: enc(abis.icnTokenAbi, "approve", [P, setupStake + cap]), expect: "success" },
      { label: "staker: stake 1,000 ICNT", from: staker.address, to: P,
        data: enc(abis.hpDelegationAbi, "delegateCollateral", [nodeId, setupStake, 30n * DAY]), expect: "success" },
      { label: `staker: stake Link #${linkId} on HyperNode ${hnId}`, from: staker.address, to: P,
        data: enc(abis.linkStakingAbi, "batchStakeLink", [NodeType.HN, hnId, [linkId]]), expect: "success" },
    ];
    const tampered: Delegation = { ...signed, caveats: signed.caveats.slice(0, 3) }; // OR caveat (and its pins) removed
    const forged = await sign(stranger, unsigned); // delegator says staker, signed by stranger
    const block2: Step[] = [
      { label: "helper: claim Link rewards + restake them on the allowed node (1 tx)",
        ...redeem([linkClaim, linkRestake(nodeId, lock)]), expect: "success" },
      { label: "helper: start + finish an ICNT reward claim, stake 400 ICNT (1 tx)", ...redeem([
        onProxy(abis.hpDelegationAbi, "initiateDelegationRewardsClaim", [0n, 0n]),
        onProxy(abis.hpDelegationAbi, "claimDelegationRewards", [0n]),
        stakeIcnt(nodeId, helperStake, lock),
      ]), expect: "success" },
      { label: "read: staker's ICNT positions", from: stranger.address, to: P,
        data: enc(abis.hpDelegationAbi, "getDelegations", [staker.address]), expect: "success" },
      // Forbidden: other contracts
      { label: "helper: transfer ICNT out (refused)", expect: "target-address-not-allowed",
        ...redeem([{ delegation: as(G.claim), to: icnToken.address, data: enc(abis.icnTokenAbi, "transfer", [helper.address, 1n]) }]) },
      { label: "helper: approve ICNT to itself (refused)", expect: "target-address-not-allowed",
        ...redeem([{ delegation: as(G.claim), to: icnToken.address, data: enc(abis.icnTokenAbi, "approve", [helper.address, 1n]) }]) },
      { label: "helper: call the DelegationManager as the staker (refused)", expect: "target-address-not-allowed",
        ...redeem([{ delegation: as(G.claim), to: DM, data: encodeDisable(signed) }]) },
      // Forbidden: other functions on the allowed contract
      { label: "helper: unstake ICNT (refused)", expect: "method-not-allowed",
        ...redeem([onProxy(abis.hpDelegationAbi, "undelegateCollateral", [0n, 0n])]) },
      { label: "helper: unstake the Link (refused)", expect: "method-not-allowed",
        ...redeem([onProxy(abis.linkStakingAbi, "batchUnstakeLink", [NodeType.HN, 0n])]) },
      { label: "helper: unstake ICNT, picking the stake group (refused)", expect: "method-not-allowed",
        ...redeem([onProxy(abis.hpDelegationAbi, "undelegateCollateral", [0n, 0n], G.stake)]) },
      { label: "helper: stake from the wallet, picking the restake group (refused)", expect: "method-not-allowed",
        ...redeem([stakeIcnt(nodeId, 1n, lock, G.restake)]) },
      { label: "helper: stake from the wallet, picking the claim group (refused)", expect: "method-not-allowed",
        ...redeem([stakeIcnt(nodeId, 1n, lock, G.claim)]) },
      { label: "helper: pick a group that doesn't exist (refused)", expect: "invalid-group-index",
        ...redeem([{ ...linkClaim, delegation: badSelection(99n, 1) }]) },
      { label: "helper: wrong number of args for the group (refused)", expect: "invalid-caveat-args-length",
        ...redeem([{ ...linkClaim, delegation: badSelection(BigInt(G.claim), 0) }]) },
      // Forbidden: other node or other lock
      { label: "helper: restake Link rewards on another node (refused)", expect: "invalid-calldata",
        ...redeem([linkRestake(otherNodeId, lock)]) },
      { label: "helper: restake Link rewards with a shorter lock (refused)", expect: "invalid-calldata",
        ...redeem([linkRestake(nodeId, 90n * DAY)]) },
      { label: "helper: stake ICNT on another node (refused)", expect: "invalid-calldata",
        ...redeem([stakeIcnt(otherNodeId, 1n, lock)]) },
      { label: "helper: stake ICNT with a shorter lock (refused)", expect: "invalid-calldata",
        ...redeem([stakeIcnt(nodeId, 1n, 90n * DAY)]) },
      // Forbidden: above the allowance the staker set (cap 500, 400 used)
      { label: "helper: stake 200 ICNT, more than the 100 left of the cap (refused)", expect: "insufficient allowance",
        ...redeem([stakeIcnt(nodeId, 200n * ICNT, lock)]) },
      // Forbidden: wrong caller, tampered or forged delegations, other call modes, ETH
      { label: "stranger: use the helper's delegation (refused)", expect: "InvalidDelegate",
        ...redeem([linkClaim], stranger.address) },
      { label: "helper: drop the lock pin from a signed delegation (refused)", expect: "InvalidERC1271Signature",
        ...redeem([{ ...linkRestake(nodeId, 30n * DAY), delegation: tampered }]) },
      { label: "helper: delegation signed by someone else (refused)", expect: "InvalidERC1271Signature",
        ...redeem([linkRestake(nodeId, lock, G.restake, forged)]) },
      { label: "helper: batch call mode (refused)", expect: "invalid-call-type",
        ...rawRedeem(as(G.claim), numberToHex(1n << 248n, { size: 32 }), encodeBatch([[P, 0n, linkClaim.data]])) },
      { label: "helper: send 1 wei of the staker's ETH (refused)", expect: "value-too-high",
        ...rawRedeem(as(G.claim), SINGLE_CALL_MODE, encodePacked(["address", "uint256", "bytes"], [P, 1n, linkClaim.data])) },
    ];
    const block3: Step[] = [
      { label: "staker: revoke the helper's permission", from: staker.address, to: DM, data: encodeDisable(signed), expect: "success" },
    ];
    const block4: Step[] = [
      { label: "helper: use the revoked permission (refused)", ...redeem([linkClaim]), expect: "CannotUseADisabledDelegation" },
    ];
    const block5: Step[] = [
      { label: "helper: use a permission after its end date (refused)", expect: "expired-delegation",
        ...redeem([stakeIcnt(nodeId, 1n, lock)]) },
    ];

    const blocks = [block1, block2, block5, block3, block4];
    const result = await client.simulateBlocks({
      validation: false,
      blocks: [
        {
          stateOverrides: [
            { address: staker.address, code: statelessDeleGatorCode, balance: 10n ** 18n },
            { address: helper.address, balance: 10n ** 18n },
            { address: stranger.address, balance: 10n ** 18n },
            { address: icnToken.address, stateDiff: [{ slot: mapSlot(addrKey(staker.address), ICNT_BALANCES_SLOT), value: uintKey(2_000n * ICNT) }] },
            { address: icnLink.address, stateDiff: [{ slot: mapSlot(uintKey(linkId), ERC721_OWNERS_SLOT), value: addrKey(staker.address) }] },
          ],
          calls: block1,
        },
        { blockOverrides: { time: head.timestamp + 2n * DAY }, calls: block2 },
        { blockOverrides: { time: BigInt(validUntil) + 1n }, calls: block5 },
        { blockOverrides: { time: BigInt(validUntil) + 60n }, calls: block3 },
        { blockOverrides: { time: BigInt(validUntil) + 120n }, calls: block4 },
      ],
    });

    if (result[0]?.calls[2]?.status !== "success" && hnId !== hnIds.at(-1)) {
      console.log(`HyperNode ${hnId} rejected the Link stake (probably full); trying the next one`);
      continue;
    }

    let failures = 0;
    result.forEach((block, b) => block.calls.forEach((c, i) => {
      const step = blocks[b]![i]!;
      const got = c.status === "success" ? "success" : reason(c.data);
      const ok = step.expect === "success" ? c.status === "success" : c.status !== "success" && got.includes(step.expect);
      if (!ok) failures++;
      console.log(`${ok ? "PASS" : "FAIL"}  block ${b + 1}  ${step.label}${c.status === "success" ? "" : `  [${got}]`}`);
      if (step.label.startsWith("read:") && c.status === "success") {
        const positions = decodeFunctionResult({ abi: abis.hpDelegationAbi, functionName: "getDelegations", data: c.data }) as unknown as
          { lockupDuration?: bigint; nodeDelegations?: { nodeId: bigint; amount: bigint }[] }[];
        positions.forEach((p, k) => console.log(`        position ${k}: ${(p.nodeDelegations ?? []).map((n) => `${formatUnits(n.amount, 18)} ICNT on node ${n.nodeId}`).join(", ")}`));
      }
      for (const log of c.status === "success" ? c.logs ?? [] : []) {
        if (log.address.toLowerCase() === icnToken.address.toLowerCase() && log.topics[0] === TRANSFER_TOPIC) {
          const to = `0x${log.topics[2]?.slice(26)}`;
          if (to.toLowerCase() === staker.address.toLowerCase()) console.log(`        ${formatUnits(BigInt(log.data), 18)} ICNT paid to the staker`);
          if (to.toLowerCase() === helper.address.toLowerCase()) { failures++; console.log("        FAIL: ICNT paid to the helper"); }
        }
      }
    }));
    console.log(failures === 0 ? "\nAll steps ended as expected." : `\n${failures} step(s) did not end as expected.`);
    process.exit(failures === 0 ? 0 : 1);
  }
}

const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

/** ERC-7579 batch execution data: abi.encode(Execution[]). Only used to test that it is refused. */
function encodeBatch(execs: [Address, bigint, Hex][]): Hex {
  return encodeAbiParameters(
    [{ type: "tuple[]", components: [{ type: "address", name: "target" }, { type: "uint256", name: "value" }, { type: "bytes", name: "callData" }] }],
    [execs.map(([target, value, callData]) => ({ target, value, callData }))],
  );
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
