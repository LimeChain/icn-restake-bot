/**
 * Command logic, independent of Telegram: each handler takes the chat, its arguments and the
 * dependencies, and returns the HTML reply. bot.ts wires these to grammY.
 */
import { getAddress, isAddress } from "viem";
import { evaluateAlerts, icnt, parseIcnt, type WalletSnapshot } from "@icn-agent-toolkit/core";
import { HELP, WELCOME, escapeHtml, renderSettings, renderStatus } from "./messages.ts";
import { MAX_WATCHES_PER_CHAT, type DigestFrequency, type Store } from "./store.ts";

export interface CommandDeps {
  store: Store;
  /** Reads a fresh snapshot of an address from chain. */
  read: (address: string) => Promise<WalletSnapshot>;
}

const words = (text: string) => text.trim().split(/\s+/).filter(Boolean);

export function help(): string {
  return HELP;
}

/** The /start message: what the bot does and the first steps. */
export function welcome(): string {
  return WELCOME;
}

export async function add(deps: CommandDeps, chatId: number, args: string): Promise<string> {
  const [raw, ...rest] = words(args);
  if (!raw || !isAddress(raw, { strict: false })) {
    return "Send an address to watch, for example:\n/add <code>0x1234…5678</code> main wallet";
  }
  const address = getAddress(raw);
  const label = rest.join(" ").slice(0, 40) || null;
  const settings = deps.store.ensureChat(chatId);
  if (!deps.store.addWatch(chatId, address, label)) {
    return `You can watch up to ${MAX_WATCHES_PER_CHAT} addresses. Remove one with /remove first.`;
  }
  let snapshot: WalletSnapshot;
  try {
    snapshot = await deps.read(address);
  } catch {
    return `Watching <code>${address}</code>. I couldn't read it from Base just now; I'll try again on the next check.`;
  }
  // Mark what is already true as known, so the first check doesn't repeat what /status shows.
  const { notified } = evaluateAlerts(undefined, snapshot, { claimableThreshold: settings.claimableThreshold }, new Set());
  deps.store.setNotified(chatId, address, notified);
  deps.store.putSnapshot(snapshot);
  return `Now watching this address. I'll message you when something needs attention.\n\n${renderStatus(snapshot, label)}\n\nNext: /restake plans your first restake. Nothing is signed until you approve it in your wallet.`;
}

export function remove(deps: CommandDeps, chatId: number, args: string): string {
  const key = args.trim();
  if (!key) return "Tell me which address or name to stop watching, for example /remove <code>main wallet</code>.";
  const removed = deps.store.removeWatch(chatId, key);
  if (!removed) return `You aren't watching "${escapeHtml(key)}". See /list.`;
  deps.store.pruneSnapshots();
  return `Stopped watching <code>${removed.address}</code>${removed.label ? ` (${escapeHtml(removed.label)})` : ""}.`;
}

export function list(deps: CommandDeps, chatId: number): string {
  const watches = deps.store.listWatches(chatId);
  if (watches.length === 0) return "You aren't watching any addresses yet. Add one with /add.";
  return ["<b>Watching</b>", ...watches.map((w) => `• <code>${w.address}</code>${w.label ? ` ${escapeHtml(w.label)}` : ""}`)].join("\n");
}

/** Returns one message per address (Telegram limits message length). */
export async function status(deps: CommandDeps, chatId: number, args: string): Promise<string[]> {
  const key = args.trim();
  let targets = deps.store.listWatches(chatId);
  if (key) {
    const match = deps.store.findWatch(chatId, key);
    if (match) targets = [match];
    else if (isAddress(key, { strict: false })) targets = [{ chatId, address: getAddress(key), label: null }];
    else return [`"${escapeHtml(key)}" isn't an address you watch. See /list.`];
  }
  if (targets.length === 0) return ["You aren't watching any addresses yet. Add one with /add, or send /status <code>address</code>."];
  const out: string[] = [];
  for (const w of targets) {
    try {
      out.push(renderStatus(await deps.read(w.address), w.label));
    } catch {
      out.push(`I couldn't read <code>${w.address}</code> from Base just now. Try again in a minute.`);
    }
  }
  return out;
}

export function threshold(deps: CommandDeps, chatId: number, args: string): string {
  deps.store.ensureChat(chatId);
  const arg = args.trim().toLowerCase();
  if (!arg) return "Send an amount in ICNT, for example /threshold <code>250</code>, or /threshold <code>off</code>.";
  if (arg === "off" || arg === "0") {
    deps.store.setThreshold(chatId, 0n);
    return "Reward alerts are off. Other alerts stay on.";
  }
  let wei: bigint;
  try {
    wei = parseIcnt(arg);
  } catch {
    return `"${escapeHtml(arg)}" isn't an amount. Send a number of ICNT, for example /threshold <code>250</code>.`;
  }
  deps.store.setThreshold(chatId, wei);
  return `I'll alert you when rewards ready to claim reach ${icnt(wei, 0)}.`;
}

export function digest(deps: CommandDeps, chatId: number, args: string): string {
  deps.store.ensureChat(chatId);
  const [freq, hourText] = words(args.toLowerCase());
  if (freq !== "daily" && freq !== "weekly" && freq !== "off") {
    return "Choose /digest <code>daily</code>, <code>weekly</code> or <code>off</code>, optionally with an hour in UTC, for example /digest <code>daily 8</code>.";
  }
  let hour: number | undefined;
  if (hourText !== undefined) {
    hour = Number(hourText);
    if (!Number.isInteger(hour) || hour < 0 || hour > 23) return "The hour must be a whole number from 0 to 23 (UTC).";
  }
  deps.store.setDigest(chatId, freq as DigestFrequency, hour);
  return renderSettings(deps.store.getChat(chatId)!);
}

export function settings(deps: CommandDeps, chatId: number): string {
  return renderSettings(deps.store.ensureChat(chatId));
}

export function pause(deps: CommandDeps, chatId: number, paused: boolean): string {
  deps.store.ensureChat(chatId);
  deps.store.setPaused(chatId, paused);
  return paused
    ? "Alerts and scheduled restakes paused. Nothing automatic happens until you send /resume. A restake already sent can still confirm."
    : "Alerts and scheduled restakes are back on.";
}
