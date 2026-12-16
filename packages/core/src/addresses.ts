/**
 * ICN contract address registry, Base mainnet (chain id 8453).
 *
 * Every address here is copied from ICN's official contract list and was then checked
 * on-chain and against verified source code. Do not add an address from any other place.
 *
 *   Official list:  https://docs.icn.global/icn-protocol-smart-contracts  (read 2026-12-10)
 *   Verified code:  Sourcify "match" (source recompiles to the deployed bytecode) for every
 *                   entry except the Treasury proxy; see `verification` on each entry.
 *   On-chain check: `npm run verify-addresses` re-checks code, proxy targets and module routing.
 *
 * How the contracts fit together
 * ------------------------------
 * - ICNT and ICN Link are standalone contracts.
 * - Staking, rewards, eras and the node registry all live behind ONE address: the ICN Protocol
 *   proxy. It is a selector router: each function selector maps to a module, and the proxy
 *   delegatecalls that module. So to call `LinkStaking.batchStakeLink` you send the call to
 *   `icnProtocol.address` with the LinkStaking ABI. The module addresses below are only where
 *   the code lives; never send transactions to them directly.
 *
 * Gaps in the official list (as of 2026-12-10):
 * - It marks the modules as "(Implementation)" but does not say they are routed through the
 *   ICN Protocol proxy. That comes from the verified Proxy source (its fallback looks up
 *   `implementations[msg.sig]`) and is checked on-chain by verify-addresses.
 * - Six module addresses on it are out of date: ICN has upgraded them. See icnProtocolModules.
 *   The proxy address itself, which is the one we call, is current.
 */
import type { Address } from "viem";

export const BASE_CHAIN_ID = 8453 as const;

export const OFFICIAL_ADDRESS_LIST_URL = "https://docs.icn.global/icn-protocol-smart-contracts";

export type Verification =
  | { kind: "sourcify-match"; contractName: string }
  /** Verified on another chain, and the code on Base is byte-for-byte the same (checked by hash). */
  | { kind: "sourcify-match-elsewhere"; contractName: string; verifiedOnChainIds: number[]; runtimeCodeSha256: string }
  | { kind: "not-verified"; note: string };

export interface ContractEntry {
  /** Name as written on the official ICN list. */
  label: string;
  address: Address;
  verification: Verification;
}

export interface ProxiedContractEntry extends ContractEntry {
  /** ERC-1967 implementation the proxy pointed to when checked. Can change on upgrade. */
  implementation: ContractEntry;
}

const sourcify = (contractName: string): Verification => ({ kind: "sourcify-match", contractName });

export const basescanUrl = (address: Address): string => `https://basescan.org/address/${address}`;
export const sourcifyUrl = (address: Address): string =>
  `https://repo.sourcify.dev/${BASE_CHAIN_ID}/${address}`;

/** ICNT, the ICN token (an OP-stack bridged ERC-20 on Base). */
export const icnToken: ContractEntry = {
  label: "ICN Token",
  address: "0xE0Cd4cAcDdcBF4f36e845407CE53E87717b6601d",
  verification: sourcify("OptimismMintableERC20"),
};

/** ICN Link NFT (ERC-1967 proxy). Call it at `address` with the implementation's ABI. */
export const icnLink: ProxiedContractEntry = {
  label: "ICN Link (Proxy)",
  address: "0xDa24c1F7669bf9b12EAfE5A3967BC9358eE48A12",
  verification: sourcify("ERC1967Proxy"),
  implementation: {
    label: "ICN Link (Implementation)",
    address: "0xA77168C879f7EBaA8CA3C981e389D4578b12C9d8",
    verification: sourcify("ICNLinkV3"),
  },
};

/** The ICN Protocol selector-router proxy. All staking and reward calls go here. */
export const icnProtocol: ContractEntry = {
  label: "ICN Protocol (Proxy)",
  address: "0x9131f272d9eAA4BeC30eb4254C78B50Df7bc8791",
  verification: sourcify("Proxy"),
};

/**
 * A module behind the ICN Protocol proxy.
 * `address` is the module the proxy routes to TODAY (read from the proxy's routing table).
 * `officialListAddress` is the address on ICN's official list. They differ when ICN has upgraded
 * the module and not yet updated the list. Use the module's ABI, but send calls to
 * `icnProtocol.address`, never to either module address.
 */
export interface ModuleEntry extends ContractEntry {
  officialListAddress: Address;
}

const module_ = (label: string, contractName: string, address: Address, officialListAddress: Address = address): ModuleEntry => ({
  label,
  address,
  officialListAddress,
  verification: sourcify(contractName),
});

/**
 * Checked 2026-12-10 at Base block ~68,338,000. Six modules had been upgraded since the official
 * list was written; their live addresses below were read from the official proxy's routing table
 * (not taken from any third-party source) and are Sourcify-verified under the same contract names.
 */
export const icnProtocolModules = {
  linkStaking: module_("Link Staking", "LinkStaking", "0xbA8d6AC691D0946d03e5A4c93bA9e711E82F4D27"),
  linkRewards: module_("Link Rewards", "LinkRewards", "0xe64Fab0952125a5A9968AD41D8a202014869a8cc"),
  eraManager: module_("Era Manager", "EraManager", "0xa3A5C7a4aF29F5bA0d8D77EB6B6b2f25536fBc34"),
  accessControl: module_("Access Control", "AccessControl", "0xf97492a5B53eeF9AA10295dDAe6D6A58c7988D21"),
  externalContractManager: module_("External Contract Manager", "ExternalContractManager", "0x9Ed9A87e3237cE29fB1aCd30649dA9d2847987c3"),
  // Upgraded after the official list was written:
  hpDelegation: module_("HP Delegation", "HPDelegationICNT", "0xB81ea0EeceaF09166b559eeaCFA20F9379cB2372", "0xeD788eF1236E71b1ae503B39b264907Ac97B66c1"),
  hpRewards: module_("HP Rewards", "HPRewards", "0xC4377f130Ccd3D6AA15a9E5630312E884A4a2A95", "0x6EC92B42a53F07b4C061F597CF6B3776B4542093"),
  icnRegistry: module_("ICN Registry", "ICNRegistry", "0xd6d19E119246FeBc1FaED8B9bc65209D7Bee0063", "0x05C5ab6E0ccdFeEDf44a685EfF51E45a982B1563"),
  icnRegistryGetters: module_("ICN Registry Getters", "ICNRegistryGetters", "0xB64377C16DeE50705Bb15649eB51a1465376FA75", "0x9232ede9e52E75af165E73E7a9d8cd740CEeE6a0"),
  slashing: module_("Slashing", "Slashing", "0x9d42725107ec344Bc9d5BB6d1A8738458BD725b5", "0x2f9D478da5DC5304d3C8b3094c70411828C671EB"),
  bookingManager: module_("Booking Manager", "BookingManager", "0x6dBAE222d57A701038DA47043b7D7A9e4bdB677A", "0x2e38083d45A72bC12019C54DCC40109d088f7EB5"),
} as const satisfies Record<string, ModuleEntry>;

export type IcnProtocolModule = keyof typeof icnProtocolModules;

/** Protocol funds contracts (ERC-1967 proxies). Read-only for this toolkit. */
export const reservePool: ProxiedContractEntry = {
  label: "ReservePool (Proxy)",
  address: "0x5AcBfF1f97CB82E69910a825d7d724880C62Eec8",
  verification: sourcify("ERC1967Proxy"),
  implementation: {
    label: "ReservePool (Implementation)",
    address: "0x5c86CC0b585295151966EC8fc2b590FB1dC737f7",
    verification: sourcify("ReservePoolV2"),
  },
};

export const treasury: ProxiedContractEntry = {
  label: "Treasury (Proxy)",
  address: "0xFb2d8aDac4f3D5e7A834C28F6376E439c0171C31",
  verification: {
    kind: "not-verified",
    note: "Not on Sourcify. Its bytecode is identical to the verified ReservePool proxy (minimal ERC-1967 proxy).",
  },
  implementation: {
    label: "Treasury (Implementation)",
    address: "0x31fb85fD348F2F14AB70E7e41e7C3Df30A8C417d",
    verification: sourcify("TreasuryV2"),
  },
};

/** On the official list but not used by the toolkit. Kept so the registry mirrors the list. */
export const unrelated = {
  nodeyPfp: { label: "ICN Nodey PFP", address: "0xC6D855efF2f6d232a83Adcc7C5A185EDe9a890F1", verification: sourcify("ERC1967Proxy") },
  fairdrop: { label: "ICN Fairdrop", address: "0x3E10685609C34eFf6DC2c0F85d2A3122294AC5ae", verification: sourcify("ParkERC1967Proxy") },
} as const satisfies Record<string, ContractEntry>;

/** ICNT on Ethereum mainnet (chain id 1), from the same official list. Not used on Base. */
export const icnTokenEthereum = {
  chainId: 1,
  address: "0xe5e0b73380181273abCfD88695F52C4D0C825661",
} as const;
