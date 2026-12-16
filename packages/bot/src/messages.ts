/** Telegram messages (HTML parse mode), written in plain language. */
import { date, icnt, percent, relative, shortAddress, type Alert, type WalletSnapshot } from "@icn-agent-toolkit/core";
import type { ChatSettings } from "./store.ts";

export const escapeHtml = (text: string): string =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const heading = (address: string, label: string | null) =>
  label ? `<b>${escapeHtml(label)}</b> · <code>${shortAddress(address)}</code>` : `<code>${shortAddress(address)}</code>`;

const MAX_NODE_LINES = 6;

/** Full picture for /status. */
export function renderStatus(s: WalletSnapshot, label: string | null): string {
  const now = s.protocol.timestamp;
  const t = s.totals;
  const lines: string[] = [heading(s.address, label), ""];

  lines.push(`Ready to claim: <b>${icnt(t.claimableNow)}</b>`);
  if (t.claimableNow > 0n) lines.push(`  ICN Links ${icnt(t.linkClaimable)} · ICNT staking ${icnt(t.icntClaimable)}`);
  if (t.waitingInClaims > 0n) {
    lines.push(`In the 90-day wait: ${icnt(t.waitingInClaims)}, next part on ${date(t.nextClaimUnlockAt)} (${relative(t.nextClaimUnlockAt, now)})`);
  }
  if (t.withdrawableNow > 0n) lines.push(`Ready to withdraw: <b>${icnt(t.withdrawableNow)}</b>`);
  if (t.fixedRewardsAvailable > 0n) lines.push(`One-time Link rewards not yet claimed: ${icnt(t.fixedRewardsAvailable)}`);
  if (t.lastLinkClaimAt > 0) lines.push(`Last Link reward claim: about ${date(t.lastLinkClaimAt)}`);

  // ICN Links, grouped by node
  const activeStakes = s.linkStakes.filter((x) => !x.unstaked);
  if (s.linksOwned > 0 || activeStakes.length > 0) {
    const idle = s.linksOwned - s.linksStaked;
    lines.push("", `<b>ICN Links:</b> ${s.linksStaked} staked${idle > 0 ? `, ${idle} not staked (not earning)` : ""}`);
    const byNode = new Map<string, { count: number; since: number; node: string; unstaking: boolean }>();
    for (const x of activeStakes) {
      const key = `${x.nodeType}:${x.nodeId}`;
      const nodeText = x.nodeType === "HyperNode"
        ? `HyperNode #${x.nodeId} (${s.hyperNodes[x.nodeId.toString()]?.active ? "active" : "inactive"})`
        : scalerNodeText(s, x.nodeId);
      const prev = byNode.get(key);
      byNode.set(key, {
        count: (prev?.count ?? 0) + x.linkIds.length,
        since: Math.min(prev?.since ?? Infinity, x.startedAt),
        node: nodeText,
        unstaking: (prev?.unstaking ?? false) || x.unstakeReadyEra > 0n,
      });
    }
    const entries = [...byNode.values()];
    for (const e of entries.slice(0, MAX_NODE_LINES)) {
      lines.push(`  • ${e.count} on ${e.node}, since ${date(e.since)}${e.unstaking ? " (unstaking)" : ""}`);
    }
    if (entries.length > MAX_NODE_LINES) lines.push(`  • …and ${entries.length - MAX_NODE_LINES} more nodes`);
  }

  // ICNT staking, grouped by node
  if (s.icnt.length > 0) {
    lines.push("", `<b>ICNT staked:</b> ${icnt(t.icntStaked)} in ${s.icnt.length} position${s.icnt.length === 1 ? "" : "s"}`);
    const byNode = new Map<string, { amount: bigint; minApy: bigint; maxApy: bigint; nextUnlock: number; positions: number }>();
    for (const p of s.icnt) {
      for (const nd of p.nodes.filter((x) => x.reclaimReadyEra === 0n)) {
        const key = nd.nodeId.toString();
        const prev = byNode.get(key);
        byNode.set(key, {
          amount: (prev?.amount ?? 0n) + nd.amount,
          minApy: prev && prev.minApy < p.baseApy ? prev.minApy : p.baseApy,
          maxApy: prev && prev.maxApy > p.baseApy ? prev.maxApy : p.baseApy,
          nextUnlock: Math.min(prev?.nextUnlock ?? Infinity, p.unlockAt),
          positions: (prev?.positions ?? 0) + 1,
        });
      }
    }
    const entries = [...byNode.entries()].sort((a, b) => (b[1].amount > a[1].amount ? 1 : -1));
    for (const [nodeId, e] of entries.slice(0, MAX_NODE_LINES)) {
      const apy = e.minApy === e.maxApy ? percent(e.minApy) : `${percent(e.minApy)}–${percent(e.maxApy)}`;
      const unlock = e.nextUnlock <= now ? "lock ended" : `${e.positions > 1 ? "first unlock" : "unlocks"} ${date(e.nextUnlock)}`;
      lines.push(`  • ${icnt(e.amount)} on ${scalerNodeText(s, BigInt(nodeId))} · base APY ${apy} · ${unlock}`);
    }
    if (entries.length > MAX_NODE_LINES) lines.push(`  • …and ${entries.length - MAX_NODE_LINES} more nodes`);
    lines.push("  <i>Base APY excludes the node's own reward share.</i>");
  }

  if (s.linkStakes.length === 0 && s.icnt.length === 0 && s.linksOwned === 0) {
    lines.push("", "No ICN stakes found for this address.");
  }
  lines.push("", `Wallet balance: ${icnt(s.icntBalance)}`);
  if (s.protocol.paused) lines.push("<b>ICN's staking contracts are paused right now.</b>");
  lines.push(`<i>Base block ${s.protocol.blockNumber.toLocaleString("en-US")}, ${new Date(now * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC</i>`);
  return lines.join("\n");
}

function scalerNodeText(s: WalletSnapshot, nodeId: bigint): string {
  const node = s.scalerNodes[nodeId.toString()];
  if (!node) return `ScalerNode #${nodeId}`;
  const name = node.name ? `${escapeHtml(node.name)} ` : "";
  return `ScalerNode ${name}(#${nodeId}, ${node.status.toLowerCase()})`;
}

export function renderAlerts(address: string, label: string | null, alerts: Alert[]): string {
  return [heading(address, label), ...alerts.map((a) => `• ${escapeHtml(a.message)}`)].join("\n");
}

export function renderDigest(entries: { address: string; label: string | null; snapshot: WalletSnapshot }[], frequency: "daily" | "weekly"): string {
  const lines = [`<b>Your ${frequency} ICN summary</b>`];
  let total = 0n;
  for (const { address, label, snapshot: s } of entries) {
    const t = s.totals;
    total += t.claimableNow;
    lines.push("", heading(address, label));
    lines.push(`  Ready to claim ${icnt(t.claimableNow)} · ICNT staked ${icnt(t.icntStaked)} · Links staked ${s.linksStaked}`);
    if (t.withdrawableNow > 0n) lines.push(`  Ready to withdraw ${icnt(t.withdrawableNow)}`);
    if (t.nextClaimUnlockAt) lines.push(`  ${icnt(t.waitingInClaims)} waiting, next part ${date(t.nextClaimUnlockAt)}`);
  }
  if (entries.length > 1) lines.push("", `Total ready to claim: <b>${icnt(total)}</b>`);
  if (entries.length === 0) lines.push("", "You aren't watching any addresses. Add one with /add.");
  return lines.join("\n");
}

export function renderSettings(chat: ChatSettings): string {
  const digest = chat.digest === "off" ? "off" : `${chat.digest} at ${String(chat.digestHour).padStart(2, "0")}:00 UTC${chat.digest === "weekly" ? " on Mondays" : ""}`;
  return [
    "<b>Settings</b>",
    `Alert when rewards ready to claim reach: ${chat.claimableThreshold === 0n ? "off" : icnt(chat.claimableThreshold, 0)}`,
    `Summary: ${digest}`,
    `Alerts and scheduled restakes: ${chat.paused ? "paused" : "on"}`,
  ].join("\n");
}

/** Sent on /start: what the bot does and the first three steps. /help has every command. */
export const WELCOME = [
  "👋 I watch your ICN stakes on Base and tell you when rewards are ready, a lock has ended or a node changes. I never ask for a key or seed phrase.",
  "",
  "1. Send me the address you stake from: /add <code>0x…</code>",
  "2. I show your positions and rewards, and start watching.",
  "3. When there's something to restake, send /restake. I plan it and test it; you approve it in your wallet, on the computer that runs me.",
  "",
  "/help lists every command.",
].join("\n");

export const HELP = [
  "<b>ICN Restake Bot</b> watches ICN staking positions and tells you when rewards are ready. It never asks for your keys. To restake, it prepares the transactions and you approve them in your wallet, or, with Auto mode, a limited helper key restakes for you.",
  "",
  "<b>Watch</b>",
  "/add <code>address</code> <code>[name]</code> — watch an address",
  "/remove <code>address|name</code> — stop watching",
  "/list — addresses you watch",
  "/status <code>[address|name]</code> — current positions and rewards",
  "/threshold <code>amount|off</code> — alert when ready-to-claim rewards reach this many ICNT",
  "/digest <code>daily|weekly|off</code> <code>[hour UTC]</code> — regular summary",
  "/settings — your settings",
  "/pause, /resume — stop or restart alerts and scheduled restakes",
  "",
  "<b>Restake</b>",
  "/restake <code>[address|name]</code> — claim and restake rewards now. You approve in your wallet, on the computer that runs this bot",
  "/auto <code>[name] daily|weekly|monthly|off [UTC hour]</code> — scheduled: I prepare the restake on a schedule and you approve each one",
  "/auto min <code>ICNT</code> — skip a scheduled restake below this amount",
  "",
  "<b>Auto mode</b>",
  "/auto setup <code>[days]</code> — sign one permission in Rabby or Brave Wallet, then the bot restakes on schedule by itself",
  "/auto now — restake that way right away",
  "/auto budget <code>ICNT</code> — how much of your wallet's ICNT it may stake",
  "/auto revoke — turn it off",
  "",
  "<b>Fine-tuning</b>",
  "/auto rotate or /auto split — each restake on one node, taking turns (default, cheaper), or split across all your nodes",
  "/restake <code>nodes 1:50 8:30 9:20</code> — choose nodes by number, with your own split",
].join("\n");

/** Sent when someone taps "Why a helper key?" under an Auto mode setup message. */
export const HELPER_KEY_EXPLAINED = [
  "❓ <b>Why a helper key, and not your wallet?</b>",
  "",
  "Every transaction on Base must be signed by the key of the account that sends it. To send from your wallet on its own, the bot would need your wallet's private key (your seed phrase). It never asks for that: whoever holds it controls everything, with no limits.",
  "",
  "Your wallet is a MetaMask smart account, so it can accept actions started by someone else, as long as they carry a permission you signed. So the work is split:",
  "• <b>You sign one permission, once.</b> It's a message, not a transaction: \"this helper key may claim and restake my rewards, on these nodes and this lock, until this date\".",
  "• <b>The helper key starts each restake</b> and pays its gas. Base checks your permission and every rule, then <b>your wallet</b> does the claim and the stake.",
  "",
  "So your rewards and new stakes stay in your wallet. Nothing goes to the helper address except a little ETH for gas. On Basescan the transaction is <i>from</i> the helper, and the stakes belong to your address.",
  "",
  "It works like a direct debit: you sign the mandate once, the bank carries out each payment from your account, and it can't change the payee.",
  "",
  "<b>If the helper key leaked</b>, then for as long as the permission lasts someone could restake your rewards, and stake ICNT in your wallet (up to your ICNT budget), on your own nodes and lock. Nothing could leave your wallet, but what they stake stays locked until its lock ends. /auto revoke and its cancel step on Base end it. The README's Auto mode section has the full list.",
].join("\n");
