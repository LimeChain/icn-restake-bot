/**
 * Prints the live staking and reward parameters that govern claim, restake and unstake timing.
 * Read-only: sends no transactions. Used to keep docs/reward-flow.md honest.
 *
 * Usage: npm run reward-params   (uses BASE_RPC_URL if set, else the public Base RPC)
 */
import { createPublicClient, formatUnits, http } from "viem";
import { base } from "viem/chains";
import * as abis from "../packages/core/src/abis/index.ts";
import { icnLink, icnProtocol } from "../packages/core/src/addresses.ts";

const client = createPublicClient({ chain: base, transport: http(process.env.BASE_RPC_URL || undefined) });
const P = icnProtocol.address;
const DAY = 86_400n;
const MONTH = 30n * DAY; // the contracts define one month as 30 days
const pct = (x: bigint) => `${(Number(formatUnits(x, 18)) * 100).toFixed(2)}%`;
const days = (s: bigint) => `${s} s (${(Number(s) / 86_400).toFixed(2)} days)`;

/** Matches NodeType in ILinkStakingStorage.sol: SN = 0, HN = 1. */
const NodeType = { SN: 0, HN: 1 } as const;

async function main(): Promise<void> {
  const r = <T>(abi: readonly unknown[], functionName: string, args: readonly unknown[] = [], address = P) =>
    client.readContract({ address, abi: abi as never, functionName: functionName as never, args: args as never }) as Promise<T>;

  const [block, paused, era, eraBlocks] = await Promise.all([
    client.getBlock(),
    r<boolean>(abis.accessControlAbi, "paused"),
    r<bigint>(abis.eraManagerAbi, "getEraManagerCurrentEra"),
    r<bigint>(abis.eraManagerAbi, "getEraManagerDuration"),
  ]);
  console.log(`Base block ${block.number}, ${new Date(Number(block.timestamp) * 1000).toISOString()}`);
  console.log(`Protocol paused: ${paused}`);
  console.log(`Era: ${era}, length ${eraBlocks} blocks`);

  console.log("\nICN Link staking");
  const [linkActivation, linkDuration, minStake, unstakeEras, maxHN, maxSN, claimWait] = await Promise.all([
    r<bigint>(abis.icnLinkAbi, "activationTime", [], icnLink.address),
    r<bigint>(abis.icnLinkAbi, "durationTime", [], icnLink.address),
    r<bigint>(abis.linkStakingAbi, "getMinLinkStakingPeriod"),
    r<bigint>(abis.linkStakingAbi, "getLinkUnstakingPeriod"),
    r<bigint>(abis.linkStakingAbi, "getMaxLinksPerNode", [NodeType.HN]),
    r<bigint>(abis.linkStakingAbi, "getMaxLinksPerNode", [NodeType.SN]),
    r<bigint>(abis.linkRewardsAbi, "getMinWaitPeriodForClaimsWithdrawal"),
  ]);
  const linkEnd = linkActivation + linkDuration;
  const monthsIn = (block.timestamp - linkActivation) / MONTH;
  console.log(`  Link rewards started: ${new Date(Number(linkActivation) * 1000).toISOString()} (month ${monthsIn} of 48)`);
  console.log(`  Default Link term: ${days(linkDuration)}, ends ${new Date(Number(linkEnd) * 1000).toISOString()}`);
  console.log(`  Min staking period before unstake: ${days(minStake)}`);
  console.log(`  Unstaking wait: ${unstakeEras} eras`);
  console.log(`  Max Links per HyperNode / ScalerNode: ${maxHN} / ${maxSN}`);
  console.log(`  Claim -> withdrawable wait: ${days(claimWait)}`);

  console.log("\nICNT delegation to ScalerNodes");
  const [unstakeDelay, reclaimEras, rewardClaimDelay, total, curve, factors, hpClaimDelay] = await Promise.all([
    r<bigint>(abis.hpDelegationAbi, "getAllowUnstakeDelayAfterStakingInSeconds"),
    r<bigint>(abis.hpDelegationAbi, "getAllowReclaimDelayAfterUnstakeInEras"),
    r<bigint>(abis.hpDelegationAbi, "getAllowRewardClaimDelayAfterStakingInSeconds"),
    r<bigint>(abis.hpDelegationAbi, "getTotalDelegatedICNT"),
    r<bigint[]>(abis.hpDelegationAbi, "getMaxApyCurve"),
    r<readonly [bigint, bigint, bigint]>(abis.hpDelegationAbi, "getScalingFactors"),
    r<bigint>(abis.hpRewardsAbi, "getHpRewardClaimDelay"),
  ]);
  const collateralizationRate = (total * 10n ** 18n) / (700_000_000n * 10n ** 18n);
  console.log(`  Min time before undelegate: ${days(unstakeDelay)}`);
  console.log(`  Undelegate -> reclaim wait: ${reclaimEras} eras`);
  console.log(`  Rewards claim -> withdrawable wait: ${days(rewardClaimDelay)}`);
  console.log(`  (Node operator reward claim delay: ${days(hpClaimDelay)})`);
  console.log(`  Total ICNT delegated: ${Number(formatUnits(total, 18)).toLocaleString("en-US")} (${pct(collateralizationRate)} of 700M supply)`);
  console.log(`  Max APY curve (by collateralization 0..100%): ${curve.map(pct).join(", ")}`);
  console.log(`  Scaling factors c1, c2, c3: ${factors.join(", ")}`);
  const maxApy = await r<bigint>(abis.hpDelegationAbi, "calculateMaxApy", [collateralizationRate]);
  console.log(`  Max base APY now: ${pct(maxApy)}`);
  for (const [label, secs] of [
    ["1 day", DAY], ["30 days", MONTH], ["90 days", 3n * MONTH], ["6 months", 6n * MONTH],
    ["12 months", 12n * MONTH], ["24 months", 24n * MONTH], ["48 months", 48n * MONTH],
  ] as const) {
    const apy = await r<bigint>(abis.hpDelegationAbi, "calculateScaledApy", [collateralizationRate, secs]);
    console.log(`    base APY with ${label.padEnd(9)} lock: ${pct(apy)}`);
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
