/**
 * MetaMask Delegation Framework contracts on Base, used by Auto mode (see docs/safety-model.md).
 *
 * These are not ICN contracts, so they are kept apart from addresses.ts. Every address is copied
 * from MetaMask's own deployment list for release v1.3.0 (the latest release, re-checked
 * 2026-12-10) and checked to have Sourcify-verified code on Base under the expected name.
 *
 *   Deployment list: https://github.com/MetaMask/delegation-framework/blob/main/documents/Deployments.md
 *
 * How Auto mode uses them
 * -----------------------
 * - The staker's wallet attaches EIP7702StatelessDeleGator code to itself with EIP-7702 (MetaMask
 *   calls this "switch to smart account"). The address and the positions stay where they are.
 * - The staker signs delegations to the toolkit's helper key. Each delegation lists caveats: rules
 *   that enforcer contracts check on every use.
 * - The helper key calls DelegationManager.redeemDelegations. The manager checks the signature and
 *   every caveat, then has the staker's wallet make the call, so ICN sees the staker as msg.sender.
 * - The staker revokes a delegation with DelegationManager.disableDelegation, one transaction.
 */
import type { Address } from "viem";
import type { ContractEntry } from "./addresses.ts";

export const METAMASK_DELEGATION_RELEASE = "v1.3.0";
export const METAMASK_DEPLOYMENTS_URL =
  "https://github.com/MetaMask/delegation-framework/blob/main/documents/Deployments.md";

const entry = (label: string, address: Address): ContractEntry => ({
  label,
  address,
  verification: { kind: "sourcify-match", contractName: label },
});

export const delegationManager = entry("DelegationManager", "0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3");
export const statelessDeleGator = entry("EIP7702StatelessDeleGator", "0x63c0c19a282a1B52b07dD5a65b58948A07DAE32B");

/** Caveat enforcers. Each one checks one rule every time a delegation is used. */
export const enforcers = {
  /** Only these contract addresses may be called. */
  allowedTargets: entry("AllowedTargetsEnforcer", "0x7F20f61b1f09b08D970938F6fa563634d65c4EeB"),
  /** Only these function selectors may be called. */
  allowedMethods: entry("AllowedMethodsEnforcer", "0x2c21fD0Cb9DC8445CB3fb0DC5E7Bb0Aca01842B5"),
  /** A byte range of the calldata must equal a fixed value (pins a node id or a lock length). */
  allowedCalldata: entry("AllowedCalldataEnforcer", "0xc2b0d624c1c4319760C96503BA27C347F3260f55"),
  /** The delegation only works before (and optionally after) a timestamp. */
  timestamp: entry("TimestampEnforcer", "0x1046bb45C8d673d4ea75321280DB34899413c069"),
  /** The call may carry at most this much ETH. Set to 0. */
  valueLte: entry("ValueLteEnforcer", "0x92Bf12322527cAA612fd31a0e810472BBB106A8F"),
  /**
   * Lets one delegation hold several complete rule sets ("groups"); each use picks one group and
   * all of that group's rules must pass. Not Sourcify-verified on Base itself, but verified (exact
   * match) on Base Sepolia, Optimism, Arbitrum, Polygon and Linea at this same address, and the
   * runtime code on Base is byte-for-byte identical (sha256 of eth_getCode, checked 2026-12-10).
   */
  logicalOr: {
    label: "LogicalOrWrapperEnforcer",
    address: "0xE1302607a3251AF54c3a6e69318d6aa07F5eB46c",
    verification: {
      kind: "sourcify-match-elsewhere",
      contractName: "LogicalOrWrapperEnforcer",
      verifiedOnChainIds: [84532, 10, 42161, 137, 59144],
      runtimeCodeSha256: "e69752576f6f54dc",
    },
  } satisfies ContractEntry,
} as const;

/**
 * Code a wallet has after an EIP-7702 delegation to the stateless DeleGator: the 0xef0100 prefix
 * followed by the DeleGator address. Used to check that a staker has switched to a smart account.
 */
export const DELEGATED_CODE_PREFIX = "0xef0100";
export const statelessDeleGatorCode = `${DELEGATED_CODE_PREFIX}${statelessDeleGator.address.slice(2).toLowerCase()}` as const;
