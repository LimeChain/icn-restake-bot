/**
 * Helpers shared by the simulation scripts. Everything here is read-only: it reads Base mainnet
 * state and builds eth_simulateV1 state overrides. Nothing is signed or sent.
 */
import { createPublicClient, encodeAbiParameters, http, keccak256, numberToHex, type Address, type Hex } from "viem";
import { base } from "viem/chains";
import * as abis from "../../packages/core/src/abis/index.ts";
import { icnProtocol } from "../../packages/core/src/addresses.ts";

export const client = createPublicClient({ chain: base, transport: http(process.env.BASE_RPC_URL || undefined, { retryCount: 3 }) });
export const P = icnProtocol.address;
export const DAY = 86_400n;
export const ICNT = 10n ** 18n;
export const NodeType = { SN: 0, HN: 1 } as const;

/** Storage slot of mapping[key] for a mapping declared at `slot`. */
export const mapSlot = (key: Hex, slot: bigint): Hex =>
  keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [key, slot]));
export const addrKey = (a: Address): Hex => (`0x${a.slice(2).toLowerCase().padStart(64, "0")}`) as Hex;
export const uintKey = (n: bigint): Hex => numberToHex(n, { size: 32 });

/** ICNT (OZ 4.x ERC20 inside OptimismMintableERC20): _balances is at slot 0. */
export const ICNT_BALANCES_SLOT = 0n;
/** ICN Link (OZ ERC721Upgradeable, ERC-7201 storage): `_owners` is the 3rd field (index 2). */
export const ERC721_OWNERS_SLOT = 0x80bb2b638cc20bc4d0a60d66940f3ab4a00c1d7b313497ca82fb0b4ab0079302n;

export const read = <T>(address: Address, abi: readonly unknown[], functionName: string, args: readonly unknown[] = []) =>
  client.readContract({ address, abi: abi as never, functionName: functionName as never, args: args as never }) as Promise<T>;

/** Validated ScalerNodes (registry status 2), lowest ids first. */
export async function findValidatedScalerNodes(limit: number): Promise<bigint[]> {
  const out: bigint[] = [];
  for (let id = 1n; id <= 300n && out.length < limit; id++) {
    try {
      const sn = await read<{ status: number }>(P, abis.icnRegistryGettersAbi, "getScalerNode", [id]);
      if (sn.status === 2) out.push(id);
    } catch { /* unregistered id */ }
  }
  if (out.length < limit) throw new Error(`found only ${out.length} validated ScalerNodes in ids 1..300`);
  return out;
}

export async function findActiveHyperNodes(limit: number): Promise<bigint[]> {
  const out: bigint[] = [];
  for (let id = 1n; id <= 300n && out.length < limit; id++) {
    try {
      const [hn, registered] = await read<readonly [{ status: boolean }, boolean]>(P, abis.icnRegistryGettersAbi, "getHyperNode", [id]);
      if (registered && hn.status) out.push(id);
    } catch { /* unregistered id */ }
  }
  return out;
}

export async function findUnstakedLink(): Promise<bigint> {
  for (let id = 1n; id <= 2000n; id++) {
    if (!(await read<boolean>(P, abis.linkStakingAbi, "isLinkStaked", [id]))) return id;
  }
  throw new Error("no unstaked Link found in ids 1..2000");
}
