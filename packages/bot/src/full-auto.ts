/**
 * Fully automatic restakes: the helper key restakes through a permission the wallet signed once.
 *
 * How it works (details in docs/safety-model.md):
 * - The wallet must already be a MetaMask smart account (EIP-7702 code pointing to MetaMask's
 *   EIP7702StatelessDeleGator). MetaMask does that when the user turns on Smart account in the account's details.
 * - The wallet signs ONE delegation for this bot's helper key, in a wallet that allows it (Rabby or
 *   Brave Wallet, not tested yet; MetaMask refuses on purpose). Its caveats only allow the ICN proxy, no ETH, until
 *   an end date, and per call one of: claim rewards; restake ICN Link rewards on a chosen node with
 *   the chosen lock; stake ICNT on a chosen node with the chosen lock.
 * - On schedule the helper sends one transaction to MetaMask's DelegationManager, which checks the
 *   signature and every caveat on chain and then has the wallet make each call. ICN sees the wallet
 *   as the caller, so rewards and stakes stay with the wallet.
 * - ICNT staked from the wallet is limited by the ICNT allowance the user set (the "budget"): the
 *   helper can't call approve.
 *
 * Before sending, the bot checks every planned call against the permission (groupForCall), that the
 * wallet still has MetaMask's smart-account code, and simulates the exact transaction from the
 * helper's address. Anything unexpected means no transaction; the caller falls back to one tap.
 */
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { formatEther, getAddress, isHex, type Address, type Hex } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import {
  ONE_DAY,
  PIN_OFFSETS,
  delegationManager,
  encodeRedeem,
  groupForCall,
  icnProtocol,
  icnToken,
  icnTokenAbi,
  isSignedByDelegator,
  statelessDeleGatorCode,
  stakesFromLogs,
  withGroup,
  type DelegatedCall,
  type Delegation,
  type IcnClient,
  type NewStake,
} from "@icn-agent-toolkit/core";
import { simulateCalls, type RestakePlan } from "@icn-agent-toolkit/restaker";
import type { AutoGrant } from "./store.ts";

/** How long a new permission lasts unless the user asks otherwise. */
export const DEFAULT_GRANT_DAYS = 180;
export const MAX_GRANT_DAYS = 365;
/** Permission lengths offered as buttons under the setup message. */
export const GRANT_DAY_CHOICES = [30, 90, 180, 365] as const;
/** Gas to plan for when the simulation can't say: about one large restake. */
/**
 * Gas for one Auto mode restake before the bot has seen a real one. The first live run used 3.85M
 * (claiming many positions through the permission costs more than a plain restake), so 4M.
 */
export const GAS_PER_RUN = 4_000_000n;

/** Gas to plan for per restake: the largest real run so far plus a quarter (positions add up over time), never under GAS_PER_RUN. */
export function gasPerRun(maxUsed: bigint | undefined): bigint {
  const fromRuns = maxUsed === undefined ? 0n : (maxUsed * 5n) / 4n;
  return fromRuns > GAS_PER_RUN ? fromRuns : GAS_PER_RUN;
}
/** ETH to suggest sending the helper for gas on Base. Lasts many restakes. */
export const SUGGESTED_HELPER_ETH = "0.0005";

// ---------------------------------------------------------------------------------------------
// Helper key: one per bot, created on first setup, kept in a file only this user can read.

/** Loads the helper key, or undefined if Auto mode was never set up. */
export function loadHelper(file: string): PrivateKeyAccount | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8").trim();
  } catch {
    return undefined;
  }
  if (!isHex(text) || text.length !== 66) throw new Error(`${file} doesn't hold a helper key`);
  return privateKeyToAccount(text);
}

/** Loads the helper key, creating it (mode 600) if there is none yet. */
export function ensureHelper(file: string): PrivateKeyAccount {
  const existing = loadHelper(file);
  if (existing) return existing;
  mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const key = `0x${randomBytes(32).toString("hex")}` as Hex;
  writeFileSync(file, `${key}\n`, { mode: 0o600, flag: "wx" }); // never overwrite a key
  chmodSync(file, 0o600);
  return privateKeyToAccount(key);
}

// ---------------------------------------------------------------------------------------------
// Checks

/** Why a grant can't be used for these nodes and lock now, or undefined if it can. */
export function grantProblem(grant: AutoGrant, nodeIds: bigint[], lockDays: number, now: number): string | undefined {
  if (grant.status !== "active") return "the permission isn't active";
  if (grant.validUntil <= now) return "the permission has ended";
  if (grant.lockDays !== lockDays) return `the permission only allows a ${grant.lockDays}-day lock, and you now restake with ${lockDays} days`;
  const allowed = new Set(grant.nodeIds.map(String));
  const outside = nodeIds.filter((n) => !allowed.has(n.toString()));
  if (outside.length > 0) return `the permission doesn't include ScalerNode ${outside.map((n) => `#${n}`).join(", ")}`;
  return undefined;
}

export interface Readiness {
  /** The wallet has MetaMask's EIP7702StatelessDeleGator code. */
  smartAccount: boolean;
  /** What the wallet's code is, for messages: "none", "MetaMask smart account" or "other". */
  code: "none" | "metamask" | "other";
  /** ICNT the ICN proxy may take from the wallet (the Auto mode budget). */
  allowance: bigint;
  /** ETH the helper holds for gas. */
  helperBalance: bigint;
}

export async function readiness(client: IcnClient, wallet: Address, helper?: Address): Promise<Readiness> {
  const [code, allowance, helperBalance] = await Promise.all([
    client.getCode({ address: wallet }),
    client.readContract({ address: icnToken.address, abi: icnTokenAbi, functionName: "allowance", args: [wallet, icnProtocol.address] }),
    helper ? client.getBalance({ address: helper }) : Promise.resolve(0n),
  ]);
  const c = (code ?? "0x").toLowerCase();
  const kind = c === "0x" ? "none" : c === statelessDeleGatorCode ? "metamask" : "other";
  return { smartAccount: kind === "metamask", code: kind, allowance, helperBalance };
}

/** Plain-words reason the wallet can't use Auto mode, from its code. */
export function smartAccountProblem(code: Readiness["code"]): string | undefined {
  if (code === "metamask") return undefined;
  if (code === "none") {
    return "this wallet isn't a MetaMask smart account. In MetaMask, open the account selector, click the three dots next to the account, choose \"Account details\" > \"Smart account\" and turn it on for Base, then try again";
  }
  return "this wallet now uses smart-account code from another wallet app, not MetaMask's, so the permission no longer works. " +
    "Switch it back to a MetaMask smart account in MetaMask, then set up Auto mode again";
}

/**
 * Normalizes a wallet's signature: some wallets return v as 0/1, but the DeleGator's ECDSA check
 * needs 27/28. Returns undefined if it isn't a 65-byte signature.
 */
export function normalizeSignature(sig: string): Hex | undefined {
  if (!/^0x[0-9a-fA-F]{130}$/.test(sig)) return undefined;
  const v = parseInt(sig.slice(130), 16);
  if (v === 0 || v === 1) return `${sig.slice(0, 130)}${(v + 27).toString(16)}` as Hex;
  if (v === 27 || v === 28) return sig as Hex;
  return undefined;
}

/** True when `signature` is the wallet's signature of the grant's delegation. */
export async function verifyGrantSignature(delegation: Delegation, signature: Hex): Promise<boolean> {
  return isSignedByDelegator({ ...delegation, signature });
}

// ---------------------------------------------------------------------------------------------
// Running a restake through the permission

/** The lock a restake call asks for, in seconds, or undefined for calls without one (claims). */
function lockOfCall(data: Hex): bigint | undefined {
  const word = (offset: number) => BigInt(`0x${data.slice(2 + offset * 2, 2 + offset * 2 + 64) || "0"}`);
  const selector = data.slice(0, 10).toLowerCase();
  if (selector === "0x90bd45bd") return word(PIN_OFFSETS.batchDelegateRewards.lock); // batchDelegateRewards
  if (selector === "0xb7f16898") return word(PIN_OFFSETS.delegateCollateral.lock); // delegateCollateral
  return undefined;
}

/**
 * The redeem calldata for a plan, or why the permission doesn't cover one of its calls. Checks the
 * same rules the enforcers check on chain (target, function, node, lock), so a call outside the
 * permission is never sent.
 */
export function buildRedeem(grant: AutoGrant, plan: RestakePlan): { data: Hex } | { refused: string } {
  const helperGrant = { delegation: grant.delegation, groups: grant.groups };
  const calls: DelegatedCall[] = [];
  const lock = BigInt(grant.lockDays * ONE_DAY);
  for (const c of plan.calls) {
    const group = groupForCall(helperGrant, c.to, c.data);
    const callLock = lockOfCall(c.data);
    if (group === undefined || (callLock !== undefined && callLock !== lock)) return { refused: `"${c.label}" isn't allowed by the permission` };
    calls.push({ delegation: withGroup(grant.delegation, group), to: c.to, data: c.data });
  }
  return { data: encodeRedeem(calls) };
}

export interface AutoRunDeps {
  client: IcnClient;
  helper: PrivateKeyAccount;
  /** Sends the helper's transaction and returns its hash (a wallet client in production). */
  sendTransaction: (tx: { to: Address; data: Hex; gas: bigint }) => Promise<Hex>;
}

export function plannedNodes(plan: RestakePlan): bigint[] {
  return plan.allocations.filter((a) => a.linkAmount + a.icntAmount > 0n).map((a) => a.nodeId);
}

// A successful receipt alone does not establish that the planned stake happened.
export function confirmedStakes(receipt: Pick<Awaited<ReturnType<IcnClient["getTransactionReceipt"]>>, "logs">,
  owner: string, nodes: bigint[]): NewStake[] | undefined {
  const stakes = stakesFromLogs(receipt.logs ?? [], owner);
  if (!stakes.length || stakes.some((s) => s.amount <= 0n)) return undefined;
  if (nodes.length && (nodes.some((id) => !stakes.some((s) => s.nodeId === id)) ||
      stakes.some((s) => !nodes.includes(s.nodeId)))) return undefined;
  return stakes;
}

export type AutoRunResult =
  | { ok: true; txHash: Hex; stakes: NewStake[]; gasUsed?: bigint }
  /** A broadcast without a receipt is unresolved, never a confirmed failure. */
  | { ok: false; problem: string; sent?: Hex; pending?: boolean; review?: boolean };

/**
 * Checks, simulates and sends one restake through the permission. Sends nothing unless every check
 * and the simulation pass.
 */
export async function runAutoRestake(deps: AutoRunDeps, grant: AutoGrant, plan: RestakePlan): Promise<AutoRunResult> {
  const owner = getAddress(grant.address);
  if (getAddress(grant.helper) !== deps.helper.address) return { ok: false, problem: "the permission was given to a different helper key" };
  if (grant.delegation.signature === "0x" || !(await isSignedByDelegator(grant.delegation))) {
    return { ok: false, problem: "the stored permission isn't signed by this wallet" };
  }
  const built = buildRedeem(grant, plan);
  if ("refused" in built) return { ok: false, problem: built.refused };

  const ready = await readiness(deps.client, owner, deps.helper.address);
  const codeProblem = smartAccountProblem(ready.code);
  if (codeProblem) return { ok: false, problem: codeProblem };

  const tx = { to: delegationManager.address, data: built.data, label: "Restake through the Auto mode permission" };
  const sim = await simulateCalls(deps.client, deps.helper.address, [tx]);
  if (!sim.ok) return { ok: false, problem: `a test run on Base failed: ${sim.failure}` };

  const gas = ((sim.calls[0]?.gasUsed ?? GAS_PER_RUN) * 13n) / 10n + 50_000n;
  const gasPrice = await deps.client.getGasPrice();
  if (ready.helperBalance < gas * gasPrice * 2n) {
    return {
      ok: false,
      problem: `the helper key (${deps.helper.address}) has ${formatEther(ready.helperBalance)} ETH, not enough for gas. ` +
        `Send it about ${SUGGESTED_HELPER_ETH} ETH on Base`,
    };
  }
  const txHash = await deps.sendTransaction({ to: tx.to, data: tx.data, gas });
  let receipt;
  try {
    receipt = await deps.client.waitForTransactionReceipt({ hash: txHash, timeout: 180_000, checkReplacement: false });
  } catch {
    return { ok: false, problem: "waiting for a receipt on Base", sent: txHash, pending: true };
  }
  if (receipt.transactionHash !== txHash) {
    return { ok: false, problem: "the receipt is for another transaction", sent: txHash, pending: true };
  }
  if (receipt.status !== "success") return { ok: false, problem: "the transaction failed on chain", sent: txHash };
  const stakes = confirmedStakes(receipt, owner, plannedNodes(plan));
  if (!stakes) return { ok: false, problem: "expected stake events missing or inconsistent", sent: txHash, review: true };
  return { ok: true, txHash, stakes, gasUsed: receipt.gasUsed };
}

/**
 * Suggested ICNT budget for a permission: the ICNT staking rewards expected over its lifetime at
 * today's pace, plus half, rounded up to whole ICNT. 0 when the wallet earns no ICNT rewards
 * (ICN Link rewards restake without any allowance).
 */
export function suggestedBudget(icntPerDay: bigint, days: number): bigint {
  if (icntPerDay <= 0n) return 0n;
  const wad = 10n ** 18n;
  const raw = (icntPerDay * BigInt(days) * 3n) / 2n; // +50%: rewards grow as stakes compound
  return ((raw + wad - 1n) / wad) * wad;
}
