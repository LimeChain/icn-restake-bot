/**
 * Read-only on-chain check of the address registry against Base mainnet. Sends no transactions.
 *
 * Checks:
 *  1. The RPC really is Base mainnet.
 *  2. Every registry address has contract code.
 *  3. Each ERC-1967 proxy points to the implementation recorded in the registry.
 *  4. The ICN Protocol proxy routes each module's function selectors to that module's address.
 *     (The proxy keeps `mapping(bytes4 => address) implementations` at a fixed ERC-7201 slot;
 *     see src/Proxy/ProxyStorage.sol in the verified source.)
 *  5. A few sanity reads through the proxy (token symbol, current era, era length).
 *
 * Exits non-zero if any check fails, so it can run in CI or before any release.
 * Usage: npm run verify-addresses   (uses BASE_RPC_URL if set, else the public Base RPC)
 */
import {
  createPublicClient,
  encodeAbiParameters,
  getAddress,
  hexToBigInt,
  http,
  keccak256,
  toFunctionSelector,
  type Abi,
  type AbiFunction,
  type Address,
  type Hex,
} from "viem";
import { base } from "viem/chains";
import * as abis from "../packages/core/src/abis/index.ts";
import {
  BASE_CHAIN_ID,
  icnLink,
  icnProtocol,
  icnProtocolModules,
  icnToken,
  reservePool,
  treasury,
  unrelated,
  type IcnProtocolModule,
} from "../packages/core/src/addresses.ts";

const ERC1967_IMPLEMENTATION_SLOT: Hex = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
/** keccak256(abi.encode(uint256(keccak256("proxy.storage")) - 1)) & ~0xff, from ProxyStorage.sol. */
const PROXY_STORAGE_SLOT = 0x483b6f3230673ed990fbd95ef5bf97ec3a234587b7edec42bfbf5f9a0adcf500n;
/** `implementations` is the 3rd field of ProxyStorageData (after proxyAdmin, nextAdmin). */
const IMPLEMENTATIONS_MAPPING_SLOT = PROXY_STORAGE_SLOT + 2n;

const moduleAbis: Record<IcnProtocolModule, Abi> = {
  linkStaking: abis.linkStakingAbi,
  linkRewards: abis.linkRewardsAbi,
  hpDelegation: abis.hpDelegationAbi,
  hpRewards: abis.hpRewardsAbi,
  eraManager: abis.eraManagerAbi,
  icnRegistry: abis.icnRegistryAbi,
  icnRegistryGetters: abis.icnRegistryGettersAbi,
  slashing: abis.slashingAbi,
  bookingManager: abis.bookingManagerAbi,
  accessControl: abis.accessControlAbi,
  externalContractManager: abis.externalContractManagerAbi,
};

const client = createPublicClient({ chain: base, transport: http(process.env.BASE_RPC_URL || undefined) });

let failures = 0;
const pass = (msg: string) => console.log(`  PASS  ${msg}`);
const fail = (msg: string) => {
  failures++;
  console.log(`  FAIL  ${msg}`);
};
const info = (msg: string) => console.log(`  info  ${msg}`);

const slotToAddress = (word: Hex | undefined): Address =>
  getAddress(`0x${(word ?? "0x0").slice(2).padStart(64, "0").slice(24)}`);

async function routedModule(selector: Hex): Promise<Address> {
  const slot = keccak256(
    encodeAbiParameters([{ type: "bytes4" }, { type: "uint256" }], [selector, IMPLEMENTATIONS_MAPPING_SLOT]),
  );
  return slotToAddress(await client.getStorageAt({ address: icnProtocol.address, slot }));
}

async function main(): Promise<void> {
  console.log("1. Network");
  const chainId = await client.getChainId();
  chainId === BASE_CHAIN_ID ? pass(`chain id ${chainId} (Base mainnet)`) : fail(`chain id ${chainId}, expected ${BASE_CHAIN_ID}`);
  console.log(`  info  block ${await client.getBlockNumber()}`);

  console.log("\n2. Contract code present");
  const all = [
    icnToken, icnLink, icnLink.implementation, icnProtocol, reservePool, reservePool.implementation,
    treasury, treasury.implementation, ...Object.values(icnProtocolModules), ...Object.values(unrelated),
  ];
  for (const entry of all) {
    const code = await client.getCode({ address: entry.address });
    code && code !== "0x" ? pass(`${entry.label} ${entry.address}`) : fail(`${entry.label} ${entry.address} has no code`);
  }

  console.log("\n3. ERC-1967 proxies point to the recorded implementation");
  for (const proxy of [icnLink, reservePool, treasury]) {
    const impl = slotToAddress(await client.getStorageAt({ address: proxy.address, slot: ERC1967_IMPLEMENTATION_SLOT }));
    impl === getAddress(proxy.implementation.address)
      ? pass(`${proxy.label} -> ${impl}`)
      : fail(`${proxy.label} -> ${impl}, registry says ${proxy.implementation.address}`);
  }

  console.log("\n4. ICN Protocol proxy routes each module's selectors to that module");
  for (const [key, entry] of Object.entries(icnProtocolModules) as [IcnProtocolModule, (typeof icnProtocolModules)[IcnProtocolModule]][]) {
    const fns = moduleAbis[key].filter((i): i is AbiFunction => i.type === "function");
    let routedHere = 0;
    const unrouted: string[] = [];
    const elsewhere: string[] = [];
    for (const fn of fns) {
      const target = await routedModule(toFunctionSelector(fn));
      if (target === getAddress(entry.address)) routedHere++;
      else if (target === "0x0000000000000000000000000000000000000000") unrouted.push(fn.name);
      else elsewhere.push(`${fn.name} -> ${target}`);
    }
    if (routedHere > 0 && elsewhere.length === 0) pass(`${key}: ${routedHere}/${fns.length} functions routed to ${entry.address}`);
    else fail(`${key}: ${routedHere}/${fns.length} routed to ${entry.address}; elsewhere: ${elsewhere.join(", ") || "none"}`);
    if (unrouted.length) info(`${key}: not routed (not callable via proxy): ${unrouted.join(", ")}`);
    if (getAddress(entry.officialListAddress) !== getAddress(entry.address)) {
      info(`${key}: official list still shows ${entry.officialListAddress} (upgraded since)`);
    }
  }

  console.log("\n5. Sanity reads");
  const [symbol, decimals] = await Promise.all([
    client.readContract({ address: icnToken.address, abi: abis.icnTokenAbi, functionName: "symbol" }),
    client.readContract({ address: icnToken.address, abi: abis.icnTokenAbi, functionName: "decimals" }),
  ]);
  symbol === "ICNT" ? pass(`ICN Token symbol ${symbol}, decimals ${decimals}`) : fail(`ICN Token symbol is ${symbol}`);
  const linkName = await client.readContract({ address: icnLink.address, abi: abis.icnLinkAbi, functionName: "name" });
  info(`ICN Link name "${linkName}"`);
  const [era, eraBlocks] = await Promise.all([
    client.readContract({ address: icnProtocol.address, abi: abis.eraManagerAbi, functionName: "getEraManagerCurrentEra" }),
    client.readContract({ address: icnProtocol.address, abi: abis.eraManagerAbi, functionName: "getEraManagerDuration" }),
  ]);
  // Measure the block time instead of assuming it: Base went from 2 s to 0.2 s blocks in Nov 2026.
  const latest = await client.getBlock();
  const earlier = await client.getBlock({ blockNumber: latest.number - 10_000n });
  const secondsPerBlock = Number(latest.timestamp - earlier.timestamp) / 10_000;
  pass(`current era ${era}, era length ${eraBlocks} blocks (~${((Number(eraBlocks) * secondsPerBlock) / 60).toFixed(1)} min at ${secondsPerBlock.toFixed(2)} s/block)`);
  const admin = await client.readContract({ address: icnProtocol.address, abi: abis.icnProtocolProxyAbi, functionName: "getAdmin" });
  info(`ICN Protocol proxy admin ${admin}`);

  console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) FAILED.`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
