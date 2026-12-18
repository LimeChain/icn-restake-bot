/**
 * Auto mode in the bot: set up the permission, restake through it on schedule, and turn it off.
 * The rules it keeps are in full-auto.ts and docs/safety-model.md.
 */
import { randomBytes } from "node:crypto";
import { TransactionNotFoundError, TransactionReceiptNotFoundError, encodeFunctionData, formatEther, formatUnits, getAddress, type Address, type Hex } from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import {
  BASE_CHAIN_ID,
  ONE_DAY,
  buildHelperGrant,
  date,
  delegationDomain,
  delegationHash,
  delegationManager,
  delegationManagerAbi,
  encodeDisable,
  icnProtocol,
  icnToken,
  icnTokenAbi,
  icnt,
  type IcnClient,
  type ScalerNodeSummary,
} from "@icn-agent-toolkit/core";
import { planRestake } from "@icn-agent-toolkit/restaker";
import {
  DEFAULT_GRANT_DAYS,
  MAX_GRANT_DAYS,
  SUGGESTED_HELPER_ETH,
  grantProblem,
  confirmedStakes,
  normalizeSignature,
  plannedNodes,
  readiness,
  runAutoRestake,
  smartAccountProblem,
  suggestedBudget,
  gasPerRun,
  verifyGrantSignature,
} from "./full-auto.ts";
import { escapeHtml } from "./messages.ts";
import { lockLabel, planOptionsFor, renderDone, rotationLines, type RestakeService } from "./restake.ts";
import { autoSetupUrl, signUrl } from "./sign-server.ts";
import type { PendingAuto, SignRequest, Store } from "./store.ts";

/** The setup link is used right away, so it doesn't need to live long. */
export const SETUP_TTL_SECONDS = 30 * 60;
/** An allowance this large is an "approve max" from earlier: shown as unlimited, not as a number. */
const UNLIMITED_ALLOWANCE = 2n ** 255n;
const isUnlimited = (allowance: bigint) => allowance >= UNLIMITED_ALLOWANCE;

/**
 * Why Auto mode must not run with this ICNT allowance, or undefined. The allowance is the only
 * cap on how much wallet ICNT the helper key could stake, so it must be finite and at most the
 * budget the user set (an "approve max" from ICN's console or another app removes the cap).
 */
export function allowanceProblem(allowance: bigint, budget: bigint): string | undefined {
  if (!isUnlimited(allowance) && allowance <= budget) return undefined;
  const now = isUnlimited(allowance) ? "unlimited" : icnt(allowance);
  const cap = isUnlimited(budget) ? "a limit" : icnt(budget);
  return `your wallet lets ICN staking take ${now} ICNT, more than your Auto mode ICNT budget, so the helper key isn't capped. ` +
    `Set the budget again with /auto budget <code>${isUnlimited(budget) ? "ICNT" : formatUnits(budget, 18)}</code> to lower it to ${cap}`;
}

export interface AutoServiceDeps {
  store: Store;
  client: IcnClient;
  restake: RestakeService;
  signPort: number;
  /** The helper key, or undefined before the first setup. */
  helper: () => PrivateKeyAccount | undefined;
  /** Creates the helper key if needed. */
  ensureHelper: () => PrivateKeyAccount;
  /**
   * Signs a helper-key transaction without sending it: the hash and signed bytes are saved first,
   * then broadcast() sends exactly those bytes.
   */
  prepareTransaction: (helper: PrivateKeyAccount, tx: { to: Address; data: Hex; gas: bigint }) =>
    Promise<{ nonce: number; hash: Hex; raw: Hex; broadcast: () => Promise<Hex> }>;
  /** Sends signed bytes again, for a send the network dropped. */
  sendRaw: (raw: Hex) => Promise<Hex>;
  /** Tells a chat something (used once the wallet has signed the permission). */
  /** check: add a "Check if it's ready" button for this address. */
  notify: (chatId: number, html: string, opts?: { check?: string }) => Promise<void>;
  now?: () => number;
  log?: (message: string) => void;
}

/** What a scheduled run with Auto mode did. */
export type AutoAttempt =
  /** Restaked on chain. */
  | { kind: "done"; text: string }
  /** Nothing restaked, but there's something to tell the chat (budget too low, still waiting, stopped). */
  | { kind: "notice"; text: string }
  /** Nothing to restake, or less than the minimum: skip quietly. */
  | { kind: "quiet" }
  /**
   * Couldn't restake on its own; the caller offers the one-tap version with this reason. With
   * `soft`, the reason is only worth saying alongside a restake: a quiet skip stays quiet.
   */
  | { kind: "fallback"; reason: string; soft?: boolean };

/**
 * explain: add a "Why a helper key?" button that sends HELPER_KEY_EXPLAINED.
 * choices: add buttons to change the permission length and the lock, which redo the setup.
 */
export type AutoReply = {
  text: string; url?: string; button?: string; explain?: boolean;
  choices?: { address: string; grantDays: number; lockDays: number };
  /** Add a button that runs the readiness checklist for this address. */
  check?: string;
};

const approveData = (amount: bigint): Hex =>
  encodeFunctionData({ abi: icnTokenAbi, functionName: "approve", args: [icnProtocol.address, amount] });

const nodeList = (ids: bigint[]) => ids.map((n) => `#${n}`).join(", ");
const txLink = (h: string) => `<a href="https://basescan.org/tx/${h}">${h.slice(0, 10)}…</a>`;

export class AutoService {
  constructor(private readonly d: AutoServiceDeps) {}

  private now(): number {
    return this.d.now?.() ?? Math.floor(Date.now() / 1000);
  }

  /**
   * One scheduled run. Undefined when Auto mode isn't on for this chat and address (then the
   * caller sends the one-tap restake as before).
   */
  async run(chatId: number, address: string, opts: { ignoreMin?: boolean } = {}): Promise<AutoAttempt | undefined> {
    // One run at a time: all wallets share the helper key, and an /auto now during a scheduled
    // run would otherwise send a second transaction on the same state (and the same nonce).
    // The later run reads Base afresh, so it finds what the first one left.
    const before = this.running;
    let release!: () => void;
    this.running = new Promise<void>((r) => (release = r));
    await before;
    try {
      return await this.runOnce(chatId, address, opts);
    } finally {
      release();
    }
  }

  /**
   * Checks Auto sends still waiting for a receipt: one that confirmed slowly, or one from before a
   * restart. Runs on every poll. A missing receipt never counts as a failure on its own: a send is
   * only closed without a receipt once finalized Base state shows it can no longer go through, or
   * once the network has dropped it for a day. A dropped one is sent again, byte for byte, until then.
   */
  async reconcile(): Promise<void> {
    for (const p of this.d.store.pendingAuto()) {
      if (this.waiting.has(p.hash)) continue; // a run is still waiting on it
      try {
        await this.reconcileOne(p);
      } catch (err) {
        this.d.log?.(`pending Auto restake ${p.hash}: ${(err instanceof Error ? err.message : String(err)).split("\n")[0]}`);
      }
    }
  }

  private async receiptOf(hash: Hex) {
    return this.d.client.getTransactionReceipt({ hash }).catch((err: unknown) => {
      if (err instanceof TransactionReceiptNotFoundError) return undefined;
      throw err;
    });
  }

  private async reconcileOne(p: PendingAuto): Promise<void> {
    let receipt = await this.receiptOf(p.hash);
    let gone: { reason: string; pause: boolean } | undefined;
    if (!receipt) {
      gone = await this.whyItCantConfirm(p);
      if (!gone) return; // still possible: check again on the next poll
      receipt = await this.receiptOf(p.hash); // it may have confirmed meanwhile
    }
    let o: { success: boolean; detail: string; pause?: boolean; text: string };
    if (receipt && receipt.transactionHash.toLowerCase() === p.hash.toLowerCase()) {
      const stakes = receipt.status === "success" ? confirmedStakes(receipt, p.address, p.nodes) : undefined;
      o = receipt.status !== "success"
        ? { success: false, detail: "the transaction failed on chain", text: "❌ An earlier Auto restake failed on Base. Nothing was restaked." }
        : stakes
          ? { success: true, detail: `confirmed later on ${nodeList(p.nodes)}`, text: "🤖 An earlier Auto restake confirmed on Base." }
          : { success: false, detail: "stake events don't match the plan", pause: true,
              text: "⚠️ An earlier Auto restake went through on Base, but its stake events don't match the plan, so this chat is paused. Check the transaction, then /resume." };
    } else if (gone) {
      o = { success: false, detail: `not confirmed: ${gone.reason}`, pause: gone.pause,
        text: `${gone.pause ? "⚠️" : "ℹ️"} An earlier Auto restake didn't go through: ${gone.reason}. Nothing was restaked.${gone.pause
          ? " This chat is paused to be safe: check the gas account's history on Basescan, then /resume." : " The next run tries again."}` };
    } else {
      return;
    }
    if (this.d.store.settleAutoSend(p.hash, { success: o.success, detail: o.detail, gasUsed: receipt?.gasUsed, pause: o.pause })) {
      await this.d.notify(p.chatId, `${o.text} ${txLink(p.hash)}`).catch(() => this.d.log?.("couldn't send the pending restake result"));
    }
  }

  /** Why this send can no longer confirm, read from finalized Base state, or undefined if it still can. */
  private async whyItCantConfirm(p: PendingAuto): Promise<{ reason: string; pause: boolean } | undefined> {
    const client = this.d.client;
    const block = await client.getBlock({ blockTag: "finalized" });
    const used = await client.getTransactionCount({ address: p.helper, blockNumber: block.number });
    // Only this bot sends from the gas account, and it holds every Auto run while a send is open,
    // so another transaction in this place is unexpected.
    if (used > p.nonce) return { reason: "another transaction from the bot's gas account took its place", pause: true };
    const grant = this.d.store.getGrant(p.grantId);
    if (grant && block.timestamp > BigInt(grant.validUntil)) return { reason: "the permission ended before it confirmed", pause: false };
    if (grant) {
      const disabled = await client.readContract({ address: delegationManager.address, abi: delegationManagerAbi,
        functionName: "disabledDelegations", args: [delegationHash(grant.delegation)], blockNumber: block.number });
      if (disabled === true) return { reason: "the permission was cancelled on Base before it confirmed", pause: false };
    }
    const known = await client.getTransaction({ hash: p.hash }).then(() => true, (err: unknown) => {
      if (err instanceof TransactionNotFoundError) return false;
      throw err;
    });
    if (known) return undefined; // still waiting in the network
    if (this.now() - p.createdAt > ONE_DAY) return { reason: "the network dropped it and it didn't confirm within a day", pause: false };
    await this.d.sendRaw(p.raw).catch((err: unknown) =>
      this.d.log?.(`sending ${p.hash} again failed: ${(err instanceof Error ? err.message : String(err)).split("\n")[0]}`));
    return undefined;
  }

  /** An open Auto send that blocks a new one: this wallet's, or any from the same gas account. */
  private openSend(address: string): PendingAuto | undefined {
    const helper = this.d.helper()?.address.toLowerCase();
    return this.d.store.pendingAutoFor(address)
      ?? this.d.store.pendingAuto().find((p) => helper === undefined || p.helper.toLowerCase() === helper);
  }

  private running: Promise<void> = Promise.resolve();
  /** Sends a run is still waiting on, so reconcile() leaves them to it. */
  private readonly waiting = new Set<Hex>();

  private async runOnce(chatId: number, address: string, opts: { ignoreMin?: boolean }): Promise<AutoAttempt | undefined> {
    const now = this.now();
    const store = this.d.store;
    const grant = store.activeGrant(chatId, address, now);
    if (!grant) {
      // Say so when the permission ran out in the last 30 days, so the user knows why they get a link again.
      const ended = store.endedGrant(chatId, address, now);
      return ended && now - ended.validUntil < 30 * ONE_DAY ? { kind: "fallback", reason: `your Auto mode permission ended on ${date(ended.validUntil)}; send /auto setup to sign a new one`, soft: true } : undefined;
    }
    // One open Auto send at a time for the whole gas account. Every wallet's Auto restake uses the
    // same helper key, so a second send would take the next nonce and could stall behind, or take
    // the place of, the open one. One-tap restakes aren't held back: the wallet signs those.
    const pending = this.openSend(address);
    if (pending) {
      const whose = pending.address.toLowerCase() === address.toLowerCase() ? "its last restake" : "an earlier restake for another wallet";
      return { kind: "notice", text: `⏳ Auto mode is still waiting for ${whose} to confirm on Base (${txLink(pending.hash)}), so it didn't start another. It checks again on every poll.` };
    }
    const fallback = (reason: string): AutoAttempt => ({ kind: "fallback", reason });
    const helper = this.d.helper();
    if (!helper) return fallback("this bot's helper key file is missing");
    const stored = this.d.store.getRestakeSettings(chatId, address);
    if (!stored || stored.lockDays === 0) return fallback("there are no nodes or lock chosen");
    const settings = opts.ignoreMin ? { ...stored, minAmount: 0n } : stored;
    const problem = grantProblem(grant, settings.targets.map((t) => t.nodeId), settings.lockDays, now);
    if (problem) return fallback(`${escapeHtml(problem)}. Run /auto setup to give a new permission`);

    const owner = getAddress(address) as Address;
    const [snapshot, allowance, all] = await Promise.all([
      this.d.restake.read(owner),
      this.d.client.readContract({ address: icnToken.address, abi: icnTokenAbi, functionName: "allowance", args: [owner, icnProtocol.address] }),
      this.d.restake.nodes(),
    ]);
    const targetProblem = await this.d.restake.checkTargets(settings.targets);
    if (targetProblem) return fallback(targetProblem);
    const over = allowanceProblem(allowance, grant.budget);
    if (over) return fallback(over);
    const names = Object.fromEntries(all.map((n) => [n.id.toString(), n.name]));
    // "none": the helper can't approve, so ICNT rewards above the budget wait for the next run.
    const plan = planRestake(snapshot, settings, allowance, { nodeNames: names, approvals: "none", ...planOptionsFor(stored) });
    const budgetNote = plan.icntSkipped
      ? `\n${icnt(plan.icntSkipped.amount)} of ICNT staking rewards waited, because your Auto mode ICNT budget has ${icnt(plan.icntSkipped.budget)} left. Raise it with /auto budget <code>ICNT</code>.`
      : "";
    if (plan.calls.length === 0) {
      if (plan.icntSkipped) return { kind: "notice", text: `⏰ Nothing restaked this time.${budgetNote}` };
      return { kind: "quiet" };
    }
    const used = plannedNodes(plan);
    let stopped = false;
    let unsent: string | undefined;
    let sent: Hex | undefined;
    let result;
    try {
      result = await runAutoRestake({
        client: this.d.client, helper,
        sendTransaction: async (tx) => {
          const prepared = await this.d.prepareTransaction(helper, tx);
          // Last look before sending: a /pause or /auto revoke may have come in during the checks.
          // Nothing is awaited between here and the journal entry.
          if (store.getChat(chatId)?.paused || store.activeGrant(chatId, address, this.now())?.id !== grant.id || this.openSend(address)) {
            stopped = true;
            throw new Error("stopped before sending");
          }
          store.recordAutoSend({ address: owner, chatId, hash: prepared.hash, raw: prepared.raw, helper: helper.address, nonce: prepared.nonce, grantId: grant.id, nodes: used });
          sent = prepared.hash;
          this.waiting.add(sent);
          try {
            await prepared.broadcast();
          } catch (err) {
            // The RPC may have passed it on and then failed. Only forget it if no node knows it.
            // Only a definite "not found" counts as unknown; a failed lookup keeps the entry for reconcile().
            const known = await this.d.client.getTransaction({ hash: prepared.hash }).then(() => true,
              (lookup: unknown) => !(lookup instanceof TransactionNotFoundError));
            if (!known) {
              store.dropAutoSend(prepared.hash);
              sent = undefined;
              unsent = err instanceof Error ? err.message.split("\n")[0] : String(err);
            }
            throw err;
          }
          return prepared.hash;
        },
      }, grant, plan);
    } catch (err) {
      if (stopped) return { kind: "notice", text: "🛑 Auto restake stopped before sending: Auto mode was paused or turned off meanwhile." };
      if (unsent !== undefined) {
        store.logAction({ chatId, address: owner, kind: "auto-restake-failed", detail: `not sent: ${unsent}` });
        return fallback(`Base didn't accept the transaction (${escapeHtml(unsent)})`);
      }
      if (!sent) throw err;
      return { kind: "notice", text: `⏳ Auto restake sent, but the network didn't confirm it got it. The bot keeps checking. ${txLink(sent)}` };
    } finally {
      if (sent) this.waiting.delete(sent);
    }
    if (!result.ok) {
      if (result.pending && result.sent) {
        return { kind: "notice", text: `⏳ Auto restake sent, not confirmed yet. The bot checks again on every poll and tells you the result. ${txLink(result.sent)}` };
      }
      if (result.review && result.sent) {
        store.settleAutoSend(result.sent, { success: false, detail: result.problem, pause: true });
        return { kind: "notice", text: `⚠️ The Auto restake went through on Base, but its stake events don't match the plan, so this chat is paused. Check the transaction, then /resume. ${txLink(result.sent)}` };
      }
      if (result.sent) store.settleAutoSend(result.sent, { success: false, detail: result.problem });
      else store.logAction({ chatId, address: owner, kind: "auto-restake-failed", detail: result.problem });
      return fallback(result.sent ? `${escapeHtml(result.problem)} (${txLink(result.sent)})` : escapeHtml(result.problem));
    }
    store.settleAutoSend(result.txHash, { success: true, detail: `${icnt(plan.total)} on ${nodeList(used)}`, gasUsed: result.gasUsed }); // also moves to the next node
    const byId = new Map<string, ScalerNodeSummary>(all.map((n) => [n.id.toString(), n]));
    const done = renderDone(`Restake ${icnt(plan.total)}`, [result.txHash], result.stakes, byId).replace("✅ <b>Restake done:</b>", "🤖 <b>Restaked automatically:</b>");
    const gasNote = await this.lowGasNote(helper.address);
    const turns = rotationLines(plan).map((l) => `\n${l}`).join("");
    return { kind: "done", text: `${done}${turns}${budgetNote}${gasNote}` };
  }

  private async lowGasNote(helper: Address): Promise<string> {
    const [balance, gasPrice] = await Promise.all([this.d.client.getBalance({ address: helper }), this.d.client.getGasPrice()]).catch(() => [0n, 0n]);
    // Warn while about five restakes are left, sized from real runs.
    const perRun = gasPrice * gasPerRun(this.d.store.maxAutoGasUsed());
    if (gasPrice === 0n || balance >= perRun * 5n) return "";
    const left = balance / perRun;
    return `\n⛽ The bot's gas account (its helper key) has ${formatEther(balance)} ETH left, enough for about ${left} more restake${left === 1n ? "" : "s"}. Send it about ${SUGGESTED_HELPER_ETH} ETH on Base: <code>${helper}</code>`;
  }

  /** /auto setup: builds the permission and a link to sign it in Rabby. */
  async setup(chatId: number, address: string, days = DEFAULT_GRANT_DAYS): Promise<AutoReply> {
    if (!Number.isInteger(days) || days < 1 || days > MAX_GRANT_DAYS) return { text: `Choose how many days the permission lasts, from 1 to ${MAX_GRANT_DAYS}, for example /auto setup <code>180</code>.` };
    const settings = this.d.store.getRestakeSettings(chatId, address);
    if (!settings || settings.lockDays === 0) return { text: "First choose your nodes and a lock with /restake. Auto mode restakes there." };
    const problem = await this.d.restake.checkTargets(settings.targets);
    if (problem) return { text: `${problem} Choose again with /restake.` };
    const owner = getAddress(address) as Address;
    const before = await readiness(this.d.client, owner);
    const codeProblem = smartAccountProblem(before.code);
    if (codeProblem) return { text: `Auto mode needs one more step first: ${codeProblem}.` };

    const helper = this.d.ensureHelper();
    const ready = await readiness(this.d.client, owner, helper.address);
    const snapshot = await this.d.restake.read(owner);
    const pace = await this.d.restake.pace(snapshot);
    const wanted = suggestedBudget(pace.icntPerDay, days);
    // The budget is always the suggestion. A larger allowance (often an old "approve max") is
    // lowered to it in the same setup, because the allowance is the only thing that caps how much
    // wallet ICNT the helper key could stake. run() refuses while the allowance is above it.
    const budget = wanted;
    const unlimited = isUnlimited(ready.allowance);
    const lowering = ready.allowance > budget;
    const now = this.now();
    const validUntil = now + days * ONE_DAY;
    const nodeIds = settings.targets.map((t) => t.nodeId);
    const g = buildHelperGrant({
      owner, helper: helper.address, nodeIds, lockDays: settings.lockDays, validUntil,
      salt: BigInt(`0x${randomBytes(8).toString("hex")}`),
    });
    const grantId = this.d.store.createGrant({
      chatId, address: owner, helper: helper.address, nodeIds, lockDays: settings.lockDays, validUntil, budget,
      delegation: g.delegation, groups: g.groups, createdAt: now,
    });
    const calls = ready.allowance === budget ? [] : [{
      to: icnToken.address, data: approveData(budget),
      label: lowering
        ? `Lower what ICN staking may take from the wallet from ${unlimited ? "unlimited" : icnt(ready.allowance)} to ${icnt(budget)} (the Auto mode budget)`
        : `Set the Auto mode ICNT budget: ICN staking may take up to ${icnt(budget)} from the wallet`,
    }];
    const id = randomBytes(16).toString("hex");
    const summary = `Let this bot's helper key claim your ICN rewards and restake them on ScalerNode ${nodeList(nodeIds)}, locked ${lockLabel(settings.lockDays)}, until ${date(validUntil)}`;
    this.d.store.createSignRequest({ id, chatId, address: owner, summary, calls, createdAt: now, expiresAt: now + SETUP_TTL_SECONDS, kind: "grant", grantId });
    this.d.log?.(`chat ${chatId}: Auto mode setup prepared for ${owner} (grant ${grantId})`);

    const needsGas = !(await this.hasGas(helper.address).catch(() => false));
    const ttl = SETUP_TTL_SECONDS / 60;
    const steps = [
      `Tap <b>Set up in Rabby</b> below and sign. Open it on the computer that runs this bot, not your phone; the link works for ${ttl} minutes.`,
      calls.length === 0 ? undefined : lowering
        ? `Confirm the transaction on the same page. It lowers what ICN staking may take from your wallet from ${unlimited ? "<b>unlimited</b>" : icnt(ready.allowance)} to <b>${icnt(budget)}</b>, your ICNT budget. The page hands your signature to the bot only after this, so the permission never exists without its budget.`
        : `Confirm the transaction on the same page. It lets ICN staking take up to <b>${icnt(budget)}</b> from your wallet, your ICNT budget. The page hands your signature to the bot only after this.`,
      needsGas ? `Send about ${SUGGESTED_HELPER_ETH} ETH on Base to the bot's gas account (not your wallet; it only pays network fees, never send it ICNT):\n<code>${helper.address}</code>` : undefined,
    ].filter((x): x is string => x !== undefined);
    const sections = [
      `🤖 <b>Auto mode</b>\nThe bot's helper key (a separate key that only pays gas, not your wallet) restakes your rewards on ScalerNode ${nodeList(nodeIds)}, locked <b>${lockLabel(settings.lockDays)}</b>, on your schedule, without asking each time. Until ${date(validUntil)}.`,
      `<b>Steps</b>\n${steps.map((t, i) => `${["①", "②", "③"][i]} ${t}`).join("\n\n")}\n\nThe bot tells you when it's ready.`,
      `<b>What the helper key can't do</b>\nMove tokens out, call anything but ICN's claim and stake, use other nodes or another lock, or stake more of your wallet's ICNT than the ICNT budget. Base checks this on every transaction. Turn it off any time: /auto revoke.`,
      `<b>Good to know</b>\n• Sign in Rabby with the same account (Brave Wallet should work too, but isn't tested yet). MetaMask refuses this permission on purpose; hardware wallets (Ledger, Trezor) can't use Auto mode.\n• Never give your seed phrase to this bot or an AI agent.` +
        (calls.length > 0 ? `\n• The budget is about ${days} days of ICNT staking rewards, plus half as headroom. Change it with /auto budget <code>ICNT</code>.` : ""),
      "The buttons below change how long the permission lasts and the lock of each new stake (your own approved restakes use that lock too).",
    ];
    return { text: sections.join("\n\n"), url: autoSetupUrl(this.d.signPort, id), button: "Set up in Rabby", explain: true,
      choices: { address: owner, grantDays: days, lockDays: settings.lockDays } };
  }

  /** What the setup page shows and asks the wallet to sign. Undefined if the request isn't a setup. */
  describeSetup(request: SignRequest): Record<string, unknown> | undefined {
    if (request.kind !== "grant" || request.grantId === null) return undefined;
    const grant = this.d.store.getGrant(request.grantId);
    if (!grant) return undefined;
    const d = grant.delegation;
    return {
      kind: "grant",
      grantStatus: grant.status,
      helper: getAddress(grant.helper),
      nodes: grant.nodeIds.map(Number),
      lockDays: grant.lockDays,
      validUntil: grant.validUntil,
      budget: isUnlimited(grant.budget) ? "unlimited" : icnt(grant.budget),
      /** True when the wallet's ICNT allowance is an old "approve max", so no budget limits Auto mode yet. */
      unlimitedBudget: isUnlimited(grant.budget),
      typedData: {
        domain: { ...delegationDomain, chainId: BASE_CHAIN_ID },
        types: {
          EIP712Domain: [
            { name: "name", type: "string" },
            { name: "version", type: "string" },
            { name: "chainId", type: "uint256" },
            { name: "verifyingContract", type: "address" },
          ],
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
        },
        primaryType: "Delegation",
        message: {
          delegate: d.delegate,
          delegator: d.delegator,
          authority: d.authority,
          caveats: d.caveats.map((c) => ({ enforcer: c.enforcer, terms: c.terms })),
          salt: d.salt.toString(),
        },
      },
    };
  }

  /**
   * The setup page sends the wallet's signature here. Checks it, then turns Auto mode on and tells
   * the chat. Returns an error in plain words, or ok.
   */
  async acceptSignature(request: SignRequest, rawSignature: string): Promise<{ ok: true; notificationFailed?: boolean } | { ok: false; error: string }> {
    if (request.kind !== "grant" || request.grantId === null) return { ok: false, error: "This link isn't an Auto mode setup." };
    // "sent"/"done": the budget step went through first, which is the normal order.
    if (request.status === "failed" || this.now() > request.expiresAt) return { ok: false, error: "This link has expired. Send /auto setup for a new one." };
    const grant = this.d.store.getGrant(request.grantId);
    if (!grant || grant.status !== "pending") return { ok: false, error: "This permission was already signed. Send /auto to see where things stand." };
    const signature = normalizeSignature(rawSignature);
    if (!signature) return { ok: false, error: "The wallet returned something that isn't a signature." };
    if (!(await verifyGrantSignature(grant.delegation, signature))) {
      return { ok: false, error: `That signature isn't from ${getAddress(grant.address)}. Switch the wallet to that address and sign again.` };
    }
    const ready = await readiness(this.d.client, getAddress(grant.address));
    const codeProblem = smartAccountProblem(ready.code);
    if (codeProblem) return { ok: false, error: `Signed, but ${codeProblem}.` };
    // Never hold a signed permission while the allowance is above the budget: the allowance is
    // the only cap on how much wallet ICNT the helper key could stake.
    const over = allowanceProblem(ready.allowance, grant.budget);
    if (over) {
      const now = isUnlimited(ready.allowance) ? "an unlimited amount" : icnt(ready.allowance);
      return { ok: false, error: `Your wallet still lets ICN staking take ${now}, more than the ${icnt(grant.budget)} budget, so the bot won't take the permission. If the budget transaction didn't go through or its amount was changed in the wallet, send /auto setup in Telegram for a new link.` };
    }
    if (!this.d.store.activateGrant(grant.id, signature, this.now())) return { ok: false, error: "This permission was already signed." };
    this.d.store.logAction({ chatId: request.chatId, address: getAddress(grant.address), kind: "auto-grant", detail: request.summary });

    // Watched addresses are stored checksummed; grants in lower case.
    const owner = getAddress(grant.address);
    const schedule = this.d.store.getSchedule(request.chatId, owner);
    let when = "";
    if (schedule && schedule.frequency === "off") {
      this.d.store.setSchedule(request.chatId, owner, "weekly", undefined, this.now());
      when = "Restakes now run weekly, on Mondays (change with /auto daily or /auto monthly).";
    } else if (schedule) {
      when = `Restakes run on your schedule (${schedule.frequency}).`;
    }
    const helper = getAddress(grant.helper);
    const needsGas = !(await this.hasGas(helper).catch(() => false));
    if (needsGas) this.waitingForGas.add(grant.id);
    const left = [
      needsGas ? `Send the bot's gas account about ${SUGGESTED_HELPER_ETH} ETH on Base: <code>${helper}</code>` : "",
    ].filter((l) => l !== "");
    const message = [
      `🤖 <b>Permission signed</b> for <code>${owner}</code>, until ${date(grant.validUntil)}.`,
      when,
      left.length ? `\n<b>Left before it can run:</b>\n${left.map((l, i) => `${i + 2}. ${l}`).join("\n")}\nThen tap the button below to check.` : "\nAll set: Auto mode runs on your schedule.",
      "",
      "Turn it off any time with /auto revoke.",
    ].filter((l) => l !== "").join("\n");
    // The permission is already on. A failed message mustn't make the page ask for a new signature.
    try {
      await this.d.notify(request.chatId, message, { check: owner });
      return { ok: true };
    } catch {
      this.d.log?.("permission activated, but the Telegram message failed");
      return { ok: true, notificationFailed: true };
    }
  }

  /** For the setup page's last step: the gas account's balance. */
  async gasStatus(request: SignRequest): Promise<{ helper: string; balance: string; enough: boolean; suggested: string } | undefined> {
    if (request.kind !== "grant" || request.grantId === null) return undefined;
    const grant = this.d.store.getGrant(request.grantId);
    if (!grant) return undefined;
    const helper = getAddress(grant.helper) as Address;
    const [balance, enough] = await Promise.all([this.d.client.getBalance({ address: helper }), this.hasGas(helper)]);
    return { helper, balance: formatEther(balance), enough, suggested: SUGGESTED_HELPER_ETH };
  }

  /**
   * After a /auto budget link's transaction: says what the allowance really is now, read from Base,
   * rather than trusting that the transaction did it.
   */
  async confirmBudget(request: SignRequest): Promise<string> {
    const owner = getAddress(request.address) as Address;
    const wanted = BigInt(`0x${String(request.calls[0]?.data ?? "").slice(-64) || "0"}`);
    const allowance = await this.d.client.readContract({ address: icnToken.address, abi: icnTokenAbi, functionName: "allowance", args: [owner, icnProtocol.address] });
    if (allowance === wanted) {
      const grant = this.d.store.activeGrant(request.chatId, owner, this.now());
      if (grant) this.d.store.setGrantBudget(grant.id, wanted);
      return `✅ The Auto mode ICNT budget is set: ICN staking may take up to ${icnt(allowance)} from the wallet.`;
    }
    const now = isUnlimited(allowance) ? "an unlimited amount" : icnt(allowance);
    return `⚠️ The transaction went through, but Base says ICN staking may now take ${now} from the wallet, not ${icnt(wanted)}. Send /auto budget <code>${formatUnits(wanted, 18)}</code> again.`;
  }

  /**
   * After a /auto revoke link's transactions: checks on Base that every signed permission of this
   * chat for the address is disabled (or expired) and the allowance is 0, rather than trusting the
   * transaction hashes.
   */
  async confirmRevoke(request: SignRequest): Promise<string> {
    const owner = getAddress(request.address) as Address;
    const now = this.now();
    const live = this.d.store.signedGrants(request.chatId, owner).filter((g) => g.validUntil > now);
    const disabled = await Promise.all(live.map((g) =>
      this.d.client.readContract({ address: delegationManager.address, abi: delegationManagerAbi, functionName: "disabledDelegations", args: [delegationHash(g.delegation)] })
        .then((x) => x as boolean)));
    const stillValid = live.filter((_, i) => !disabled[i]).length;
    const allowance = await this.d.client.readContract({ address: icnToken.address, abi: icnTokenAbi, functionName: "allowance", args: [owner, icnProtocol.address] });
    if (stillValid === 0 && allowance === 0n) return "✅ The Auto mode permission is cancelled on Base too, and the ICNT budget is 0. Checked on Base.";
    const left = [
      stillValid > 0 ? `${stillValid} permission${stillValid === 1 ? " is" : "s are"} still valid on Base` : "",
      allowance > 0n ? `ICN staking may still take ${isUnlimited(allowance) ? "an unlimited amount" : icnt(allowance)} from the wallet` : "",
    ].filter(Boolean).join(", and ");
    return `⚠️ The transactions went through, but ${left}. Send /auto revoke again for a new link.`;
  }

  /** Grants whose allowance was found above the budget, so the chat hears once per rise. */
  private readonly overBudget = new Set<number>();

  /**
   * Each cycle: for active grants, warns once when the wallet's ICNT allowance has gone above the
   * budget (for example an "approve max" in another app). Auto mode doesn't run while it is, but
   * the helper key would no longer be capped by the budget, so the user should know now rather
   * than at the next scheduled run.
   */
  async checkAllowances(): Promise<void> {
    for (const grant of this.d.store.activeGrants(this.now())) {
      const owner = getAddress(grant.address) as Address;
      const allowance = await this.d.client.readContract({ address: icnToken.address, abi: icnTokenAbi, functionName: "allowance", args: [owner, icnProtocol.address] })
        .catch(() => undefined);
      if (allowance === undefined) continue;
      // A /auto budget link sent while the bot couldn't confirm it (stopped, or the page closed),
      // raising or lowering: the allowance is exactly what the user asked for, so it becomes the budget.
      if (allowance !== grant.budget && !isUnlimited(allowance) && this.d.store.latestBudgetAmount(grant.chatId, owner) === allowance) {
        this.d.store.setGrantBudget(grant.id, allowance);
        this.overBudget.delete(grant.id);
        continue;
      }
      if (!allowanceProblem(allowance, grant.budget)) { this.overBudget.delete(grant.id); continue; }
      if (this.overBudget.has(grant.id)) continue;
      const now = isUnlimited(allowance) ? "an <b>unlimited</b> amount" : `<b>${icnt(allowance)}</b>`;
      await this.d.notify(grant.chatId, [
        `⚠️ <b>Your ICNT budget was raised outside this bot.</b> Your wallet <code>${owner}</code> now lets ICN staking take ${now}, more than your Auto mode budget of ${icnt(grant.budget)}.`,
        "Auto mode won't run until it's lowered, because the budget is what caps the helper key.",
        `Lower it with /auto budget <code>${formatUnits(grant.budget, 18)}</code>, or turn Auto mode off with /auto revoke.`,
      ].join("\n"));
      this.overBudget.add(grant.id); // only once the message went out
    }
  }

  /** Grants whose gas account was empty when last checked, so the chat hears once when ETH arrives. */
  private readonly waitingForGas = new Set<number>();

  /**
   * Each cycle: for active grants whose gas account was empty, says once in Telegram when the ETH
   * has arrived, with the checklist. Grants first seen empty are remembered, not announced.
   */
  async announceGas(): Promise<void> {
    for (const grant of this.d.store.activeGrants(this.now())) {
      const helper = getAddress(grant.helper) as Address;
      const gas = await this.hasGas(helper).catch(() => undefined);
      if (gas === undefined) continue;
      if (!gas) { this.waitingForGas.add(grant.id); continue; }
      if (!this.waitingForGas.delete(grant.id)) continue;
      const c = await this.checklist(grant.chatId, grant.address).catch(() => undefined);
      if (c) await this.d.notify(grant.chatId, `⛽ <b>Gas received.</b>\n\n${c.text}`, c.check ? { check: c.check } : undefined);
    }
  }

  /** Enough ETH for a couple of restakes at today's gas price, sized from real runs. */
  private async hasGas(helper: Address): Promise<boolean> {
    const [balance, gasPrice] = await Promise.all([this.d.client.getBalance({ address: helper }), this.d.client.getGasPrice()]);
    return balance > 0n && balance >= gasPrice * gasPerRun(this.d.store.maxAutoGasUsed()) * 2n;
  }

  /** The "Check if it's ready" button: what Auto mode still needs before it can run. */
  async checklist(chatId: number, address: string): Promise<AutoReply> {
    const grant = this.d.store.activeGrant(chatId, address, this.now());
    if (!grant) return { text: "Auto mode isn't on for this address. Send /auto setup to start." };
    const owner = getAddress(address) as Address;
    const helper = getAddress(grant.helper) as Address;
    const [ready, gas] = await Promise.all([readiness(this.d.client, owner, helper), this.hasGas(helper)]);
    const over = allowanceProblem(ready.allowance, grant.budget);
    const schedule = this.d.store.getSchedule(chatId, owner);
    const lines = [
      "🤖 <b>Auto mode checklist</b>",
      `✅ Permission signed, until ${date(grant.validUntil)}`,
      over ? `⬜ ICNT budget: ${over}.` : `✅ ICNT budget: ${icnt(ready.allowance)} left`,
      gas
        ? `✅ Gas account: ${formatEther(ready.helperBalance)} ETH`
        : `⬜ Gas account: ${formatEther(ready.helperBalance)} ETH. Send about ${SUGGESTED_HELPER_ETH} ETH on Base to <code>${helper}</code>`,
      "",
      !over && gas
        ? `All set. ${schedule && schedule.frequency !== "off" ? `The next restake runs on your ${schedule.frequency} schedule` : "Choose a schedule with /auto weekly"}, or send /auto now to restake right away.`
        : "Until then, scheduled restakes come as links you approve yourself.",
    ];
    return { text: lines.join("\n"), check: !over && gas ? undefined : owner };
  }

  /** /auto revoke: stops using the permission now, and offers to cancel it on Base. */
  async revoke(chatId: number, address: string): Promise<AutoReply> {
    const owner = getAddress(address) as Address;
    const now = this.now();
    const active = this.d.store.revokeGrants(chatId, owner);
    const live = this.d.store.signedGrants(chatId, owner).filter((g) => g.validUntil > now);
    const disabled = await Promise.all(live.map((g) =>
      this.d.client.readContract({ address: delegationManager.address, abi: delegationManagerAbi, functionName: "disabledDelegations", args: [delegationHash(g.delegation)] })
        .then((x) => x as boolean).catch(() => false)));
    const toDisable = live.filter((_, i) => !disabled[i]);
    const allowance = await this.d.client.readContract({ address: icnToken.address, abi: icnTokenAbi, functionName: "allowance", args: [owner, icnProtocol.address] });
    if (active.length === 0 && toDisable.length === 0) return { text: "Auto mode isn't on for this address." };
    if (active.length > 0) this.d.store.logAction({ chatId, address: owner, kind: "auto-revoke", detail: `grants ${active.map((g) => g.id).join(", ")}` });

    const calls = toDisable.map((g) => ({
      to: delegationManager.address as string, data: encodeDisable(g.delegation) as string,
      label: `Cancel the Auto mode permission until ${date(g.validUntil)} on Base`,
    }));
    if (allowance > 0n) {
      const left = isUnlimited(allowance) ? "unlimited" : `${icnt(allowance)} left`;
      calls.push({ to: icnToken.address, data: approveData(0n), label: `Set the ICNT budget (${left}) back to 0` });
    }
    const pending = this.d.store.pendingAutoFor(owner);
    const lines = ["🛑 <b>Auto mode is off in this bot.</b> It won't use the permission any more."];
    if (pending) lines.push(`A restake it sent earlier may still confirm: ${txLink(pending.hash)}`);
    if (calls.length === 0) return { text: lines.join("\n") };
    const id = randomBytes(16).toString("hex");
    this.d.store.createSignRequest({
      id, chatId, address: owner, kind: "revoke", createdAt: now, expiresAt: now + SETUP_TTL_SECONDS,
      summary: "Cancel the Auto mode permission on Base", calls,
    });
    lines.push(
      "",
      "<b>One step is left:</b> cancel the permission on Base as well, so nobody could use it even with this computer's helper key. Send the steps on the link, on the computer that runs this bot. Any wallet with this address works, MetaMask included.",
      ...calls.map((c) => `• ${escapeHtml(c.label)}`),
    );
    return { text: lines.join("\n"), url: signUrl(this.d.signPort, id), button: "Review and sign" };
  }

  /** /auto budget <ICNT>: a sign link that sets the ICNT allowance Auto mode may stake from. */
  budget(chatId: number, address: string, amount: bigint): AutoReply {
    const owner = getAddress(address) as Address;
    const grant = this.d.store.activeGrant(chatId, owner, this.now());
    if (!grant) return { text: "Auto mode isn't on for this address. Set it up with /auto setup." };
    const now = this.now();
    const id = randomBytes(16).toString("hex");
    this.d.store.createSignRequest({
      id, chatId, address: owner, createdAt: now, expiresAt: now + SETUP_TTL_SECONDS, kind: "budget",
      summary: `Set the Auto mode ICNT budget to ${icnt(amount)}`,
      calls: [{ to: icnToken.address, data: approveData(amount), label: `Let ICN staking take up to ${icnt(amount)} from the wallet` }],
    });
    // The grant's budget changes once Base shows the new allowance (confirmBudget, or the next
    // allowance check), so an unsigned link changes nothing.
    return {
      text: `Setting the ICNT budget to <b>${icnt(amount)}</b>. That's how much of your wallet's ICNT Auto mode may stake in total, on your nodes and lock only. ICN Link rewards don't use it. Any wallet with this address can send it, MetaMask included.`,
      url: signUrl(this.d.signPort, id), button: "Review and sign",
    };
  }

  /** Lines for the /auto screen. */
  async statusLines(chatId: number, address: string, settings?: { targets: { nodeId: bigint }[]; lockDays: number }): Promise<string[]> {
    const now = this.now();
    const grant = this.d.store.activeGrant(chatId, address, now);
    if (!grant) {
      return [
        "",
        "🤖 <b>Auto mode:</b> off. If you have Rabby, you can sign one permission and this bot restakes without asking you each time: /auto setup",
      ];
    }
    const helper = getAddress(grant.helper) as Address;
    const ready = await readiness(this.d.client, getAddress(address), helper).catch(() => undefined);
    const lines = [
      "",
      `🤖 <b>Auto mode:</b> on until ${date(grant.validUntil)}, ScalerNode ${nodeList(grant.nodeIds)}, locked ${lockLabel(grant.lockDays)}. Turn off: /auto revoke`,
    ];
    if (ready) {
      lines.push(isUnlimited(ready.allowance)
        ? "⚠️ ICNT budget: unlimited (an earlier approval). Auto mode won't run until you lower it with /auto budget <code>ICNT</code>."
        : `ICNT budget left: ${icnt(ready.allowance)} (change with /auto budget <code>ICNT</code>).`);
      lines.push(`Bot's gas account: ${formatEther(ready.helperBalance)} ETH, <code>${helper}</code>`);
      const codeProblem = smartAccountProblem(ready.code);
      if (codeProblem) lines.push(`⚠️ It can't run: ${codeProblem}.`);
    }
    if (settings && settings.lockDays > 0) {
      const p = grantProblem(grant, settings.targets.map((t) => t.nodeId), settings.lockDays, now);
      if (p) lines.push(`⚠️ Your nodes or lock changed since you signed: ${p}. Restakes come as links to approve yourself until you run /auto setup again.`);
    }
    if (grant.validUntil - now < 14 * ONE_DAY) lines.push(`⚠️ The permission ends on ${date(grant.validUntil)}. Renew it with /auto setup.`);
    return lines;
  }
}
