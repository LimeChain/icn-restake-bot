/**
 * Read-only proof that a smart-contract wallet can stake, claim and restake on ICN.
 *
 * Uses eth_simulateV1 against Base mainnet state: nothing is signed or sent. A fresh address is
 * given contract code (so the protocol sees a contract, not an EOA) plus, via state overrides, one
 * ICN Link and some ICNT. Then, across simulated blocks:
 *   block 1: approve ICNT, delegateCollateral to a ScalerNode, batchStakeLink to a HyperNode
 *   block 2 (+2 days): claim Link rewards, restake that still-locked claim with
 *            batchDelegateRewards (90-day lock), start + finish an ICNT reward claim
 *   block 3 (+3 days): claim Link rewards again
 *   block 4 (+1 hour): restake that claim with a 30-day lock (must revert: the claim has
 *            90 days minus 1 hour left, which is not a whole number of days), then with 90 days
 *
 * Usage: npm run simulate-smart-wallet
 */
import { encodeFunctionData, formatUnits, maxUint256, type Address, type Hex } from "viem";
import * as abis from "../packages/core/src/abis/index.ts";
import { icnLink, icnToken } from "../packages/core/src/addresses.ts";
import {
  DAY, ERC721_OWNERS_SLOT, NodeType, P, addrKey, client, findActiveHyperNodes, findUnstakedLink,
  findValidatedScalerNodes, mapSlot, read, uintKey,
} from "./lib/sim.ts";

/** Stand-in smart wallet: any address with non-empty code looks like a contract to the protocol. */
const WALLET: Address = "0x5afe00000000000000000000000000000000c0de";
const WALLET_CODE: Hex = "0x5f5ff3"; // PUSH0 PUSH0 RETURN: accepts any call, returns nothing

function call(to: Address, abi: readonly unknown[], functionName: string, args: readonly unknown[]) {
  return { from: WALLET, to, data: encodeFunctionData({ abi, functionName, args } as never) };
}

async function main(): Promise<void> {
  const transfersDisabled = await read<boolean>(icnLink.address, abis.icnLinkAbi, "transfersDisabled");
  console.log(`ICN Link transfers disabled: ${transfersDisabled}`);

  const [[snId], hnIds, linkId] = await Promise.all([findValidatedScalerNodes(1), findActiveHyperNodes(5), findUnstakedLink()]);
  console.log(`Validated ScalerNode ${snId}, active HyperNodes ${hnIds.join(", ")}, unstaked Link #${linkId}`);

  const amount = 1_000n * 10n ** 18n;
  const head = await client.getBlock();
  const stateOverrides = [
    { address: WALLET, code: WALLET_CODE },
    {
      address: icnToken.address,
      stateDiff: [
        { slot: mapSlot(addrKey(WALLET), 0n), value: uintKey(amount) },
      ],
    },
    { address: icnLink.address, stateDiff: [{ slot: mapSlot(uintKey(linkId), ERC721_OWNERS_SLOT), value: addrKey(WALLET) }] },
  ];

  for (const hnId of hnIds) {
    const result = await client.simulateBlocks({
      validation: false,
      blocks: [
        {
          stateOverrides,
          calls: [
            call(icnToken.address, abis.icnTokenAbi, "approve", [P, maxUint256]),
            call(P, abis.hpDelegationAbi, "delegateCollateral", [snId, amount, 30n * DAY]),
            call(P, abis.linkStakingAbi, "batchStakeLink", [NodeType.HN, hnId, [linkId]]),
          ],
        },
        {
          blockOverrides: { time: head.timestamp + 2n * DAY },
          calls: [
            call(P, abis.linkRewardsAbi, "claimRewards", [0n, NodeType.HN]),
            call(P, abis.linkRewardsAbi, "batchDelegateRewards", [[0n], [NodeType.HN], [0n], snId, 90n * DAY]),
            call(P, abis.hpDelegationAbi, "initiateDelegationRewardsClaim", [0n, 0n]),
            call(P, abis.hpDelegationAbi, "claimDelegationRewards", [0n]),
          ],
        },
        {
          blockOverrides: { time: head.timestamp + 3n * DAY },
          calls: [call(P, abis.linkRewardsAbi, "claimRewards", [0n, NodeType.HN])],
        },
        {
          // one hour later the claim has 90 days minus 1 hour left
          blockOverrides: { time: head.timestamp + 3n * DAY + 3_600n },
          calls: [
            call(P, abis.linkRewardsAbi, "batchDelegateRewards", [[0n], [NodeType.HN], [0n], snId, 30n * DAY]),
            call(P, abis.linkRewardsAbi, "batchDelegateRewards", [[0n], [NodeType.HN], [0n], snId, 90n * DAY]),
          ],
        },
      ],
    });

    const labels = [
      ["approve ICNT to ICN Protocol", "delegateCollateral 1,000 ICNT, 30-day lock", `batchStakeLink Link #${linkId} -> HyperNode ${hnId}`],
      ["claimRewards (Link, +2 days)", "batchDelegateRewards locked claim, 90-day lock", "initiateDelegationRewardsClaim", "claimDelegationRewards"],
      ["claimRewards (Link, +3 days)"],
      ["batchDelegateRewards 1 h later, 30-day lock (expect revert)", "batchDelegateRewards 1 h later, 90-day lock (expect success)"],
    ];
    const stakeFailed = result[0]?.calls[2]?.status !== "success";
    if (stakeFailed && hnId !== hnIds.at(-1)) {
      console.log(`HyperNode ${hnId} rejected the stake (probably full); trying the next one`);
      continue;
    }
    result.forEach((block, b) =>
      block.calls.forEach((c, i) => {
        const label = labels[b]?.[i] ?? `call ${i}`;
        const detail = c.status === "success" ? "" : `  revert ${c.data?.slice(0, 10)}`;
        console.log(`  block ${b + 1}  ${c.status.padEnd(8)} ${label}${detail}`);
        if (c.status === "success") {
          for (const log of c.logs ?? []) {
            if (log.address.toLowerCase() === icnToken.address.toLowerCase() && log.topics[0] ===
              "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef") {
              const to = `0x${log.topics[2]?.slice(26)}`;
              if (to.toLowerCase() === WALLET.toLowerCase()) console.log(`             -> ${formatUnits(BigInt(log.data), 18)} ICNT paid to the wallet`);
            }
          }
        }
      }),
    );
    return;
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
