/**
 * Approve mode in the bot: choose nodes and a lock, then propose a restake that the user signs in
 * MetaMask on the local signing page. The bot never holds a key and never sends a transaction.
 */
import { randomBytes } from "node:crypto";
import { getAddress, type Address } from "viem";
import {
  ICNT_TOTAL_SUPPLY,
  ONE_DAY,
  WAD,
  date,
  hpDelegationAbi,
  icnProtocol,
  icnToken,
  icnTokenAbi,
  icnt,
  measureRewardPace,
  nodeShareApy,
  nodeStakerRewardsPerYear,
  nodeStatusText,
  percent,
  readScalerNodes,
  type IcnClient,
  type NewStake,
  type RewardPace,
  type ScalerNodeSummary,
  type WalletSnapshot,
} from "@icn-agent-toolkit/core";
import { MAX_RESTAKE_NODES, planRestake, rotationTarget, simulateCalls, type PlanOptions, type RestakePlan, type RestakeTarget } from "@icn-agent-toolkit/restaker";

/**
 * A position's ICNT staking rewards wait for a later run while below this: 0.01 ICNT. Each position
 * adds about 50,000 gas to the claim; this is small enough that waiting costs less than claiming.
 */
export const MIN_POSITION_REWARD = 10n ** 16n;

/** Planner options from the saved settings: taking turns (if on) and skipping dust positions. */
export function planOptionsFor(settings: { rotate: boolean; run: number }): Pick<PlanOptions, "rotation" | "minPositionReward"> {
  return { rotation: settings.rotate ? { run: settings.run } : undefined, minPositionReward: MIN_POSITION_REWARD };
}
import { escapeHtml } from "./messages.ts";
import { signUrl } from "./sign-server.ts";
import { nextScheduledRun, scheduleDays, type RestakeSchedule, type ScheduleFrequency, type Store } from "./store.ts";

/** Lock choices offered in Telegram, in days (ICN counts a month as 30 days). */
export const LOCK_CHOICES = [90, 180, 360, 720, 1_440] as const;
export const REQUEST_TTL_SECONDS = 30 * 60;
/**
 * A scheduled restake may arrive while you're away, so its link stays valid longer. The signing
 * page re-runs the simulation when opened, so a stale plan is refused rather than sent.
 */
export const SCHEDULED_REQUEST_TTL_SECONDS = 12 * 60 * 60;
/** Other nodes shown as buttons; the full list is in the ICN Console. */
export const OTHER_NODES_SHOWN = 6;
/** ICN's own staking guide (console.impossiblecloud.com/static/icn/1-How-to-Stake-ICNT.pdf) sends stakers here to pick a ScalerNode. */
export const ICN_CONSOLE_URL = "https://console.icn.global/";
const NODE_CACHE_SECONDS = 10 * 60;
const MAX_UINT = 2n ** 256n - 1n;

export interface LockChoice {
  days: number;
  baseApy: bigint;
}

export type Proposal =
  /** quiet: nothing to do (no rewards, or below the minimum); scheduled runs skip it silently. */
  | { kind: "message"; text: string; quiet?: boolean }
  | { kind: "sign"; text: string; url: string; requestId: string };

export function lockLabel(days: number): string {
  if (days % 360 === 0) return `${days / 360} year${days === 360 ? "" : "s"}`;
  if (days % 30 === 0 && days >= 60) return `${days / 30} months`;
  return `${days} days`;
}

/** Nodes worth offering: they accept stake and are working (rented, or online and fully backed). */
export function stakeableNodes(all: ScalerNodeSummary[]): ScalerNodeSummary[] {
  return all.filter((n) => n.acceptsStake && (n.status === "Booked" || n.status === "Active"));
}

/** ICNT the wallet has staked on each node now, by node id. */
export function yourStakeByNode(s: WalletSnapshot): Map<string, bigint> {
  const out = new Map<string, bigint>();
  for (const p of s.icnt) for (const nd of p.nodes) {
    if (nd.reclaimReadyEra !== 0n) continue;
    out.set(nd.nodeId.toString(), (out.get(nd.nodeId.toString()) ?? 0n) + nd.amount);
  }
  return out;
}

export interface NodePickerView {
  text: string;
  /** One button per node shown, in order. */
  buttons: { nodeId: bigint; label: string; selected: boolean }[];
}

const nodeName = (n: ScalerNodeSummary) => n.name || `ScalerNode #${n.id}`;
const thousands = (wei: bigint) => (wei / WAD).toLocaleString("en-US");

/**
 * The node picker: the user's own nodes and any chosen by number, then a few others (those that
 * share income with stakers first, then rented ones, then by ICNT staked), and a link to the
 * ICN Console for the full list.
 */
export function renderNodePicker(all: ScalerNodeSummary[], s: WalletSnapshot, selected: RestakeTarget[], rotate = true): NodePickerView {
  const nodes = stakeableNodes(all);
  const yours = yourStakeByNode(s);
  const chosen = new Set(selected.map((t) => t.nodeId));
  const mine = nodes.filter((n) => yours.has(n.id.toString())).sort((a, b) => (yours.get(b.id.toString())! > yours.get(a.id.toString())! ? 1 : -1));
  const typed = nodes.filter((n) => chosen.has(n.id) && !yours.has(n.id.toString()));
  const others = nodes
    .filter((n) => !yours.has(n.id.toString()) && !chosen.has(n.id))
    .sort((a, b) =>
      cmp(b.stakerShare, a.stakerShare) || Number(b.status === "Booked") - Number(a.status === "Booked") || cmp(b.totalStaked, a.totalStaked) || cmp(a.id, b.id));
  const shown = [...typed, ...others.slice(0, OTHER_NODES_SHOWN)];
  const sharing = nodes.filter((n) => n.stakerShare > 0n).length;

  const line = (n: ScalerNodeSummary) => {
    const you = yours.get(n.id.toString());
    const parts = [nodeStatusText(n.status), you ? `you ${icnt(you, 0)} of ${thousands(n.totalStaked)} ICNT` : `${thousands(n.totalStaked)} ICNT staked`];
    if (n.stakerShare > 0n) parts.push(`shares ${percent(n.stakerShare)} of its income`);
    return `${chosen.has(n.id) ? "✅" : "▫️"} ${escapeHtml(nodeName(n))} (#${n.id}) · ${parts.join(" · ")}`;
  };
  const text = [
    "<b>Where should your rewards be staked?</b>",
    sharing === 0
      ? "Your return depends only on the lock you choose next. Nodes don't share income from customers with stakers today, so rented and not rented nodes pay the same."
      : `Your return depends on the lock you choose next. ${sharing} node${sharing === 1 ? " shares" : "s share"} income with stakers on top; listed first.`,
    "",
    ...(mine.length ? ["<b>Nodes you already stake on</b>", ...mine.map(line), ""] : []),
    "<b>Other nodes</b>",
    ...shown.map(line),
    `All ${nodes.length} nodes: <a href="${ICN_CONSOLE_URL}">ICN Console</a>. To pick one by number: /restake <code>nodes 12</code>`,
    "",
    selected.length
      ? `Chosen: ${selected.map((t) => `#${t.nodeId}`).join(", ")}, ${describeSplit(selected, rotate)}. Tap Continue.`
      : `Tap up to ${MAX_RESTAKE_NODES} nodes, then Continue.`,
  ].join("\n");
  return {
    text,
    buttons: [...mine, ...shown].map((n) => ({ nodeId: n.id, selected: chosen.has(n.id), label: `${chosen.has(n.id) ? "✅ " : ""}${nodeName(n)} (#${n.id})` })),
  };
}

export function describeSplit(targets: RestakeTarget[], rotate = false): string {
  if (targets.length === 1) return "all rewards";
  if (rotate) {
    if (targets.every((t) => t.weight === targets[0]!.weight)) return "taking turns, one node per restake";
    const sum = targets.reduce((a, t) => a + t.weight, 0);
    return `taking turns, one node per restake (${targets.map((t) => `${Math.round((t.weight * 100) / sum)}%`).join(" / ")} of the turns)`;
  }
  if (targets.every((t) => t.weight === targets[0]!.weight)) return "split equally";
  const sum = targets.reduce((a, t) => a + t.weight, 0);
  return `split ${targets.map((t) => `${Math.round((t.weight * 100) / sum)}%`).join(" / ")}`;
}

/** Adds or removes a node from the selection, keeping equal weights. Undefined when already full. */
export function toggleTarget(selected: RestakeTarget[], nodeId: bigint): RestakeTarget[] | undefined {
  if (selected.some((t) => t.nodeId === nodeId)) return selected.filter((t) => t.nodeId !== nodeId).map((t) => ({ ...t, weight: 1 }));
  if (selected.length >= MAX_RESTAKE_NODES) return undefined;
  return [...selected.map((t) => ({ ...t, weight: 1 })), { nodeId, weight: 1 }];
}

/** Parses "1 8 9" or "1:50 8:30 9:20" (also with commas). */
export function parseNodeList(text: string): RestakeTarget[] | string {
  const parts = text.trim().split(/[\s,]+/).filter(Boolean);
  if (parts.length === 0) return "List the node numbers, for example <code>nodes 1 8 9</code>.";
  if (parts.length > MAX_RESTAKE_NODES) return `Choose at most ${MAX_RESTAKE_NODES} nodes.`;
  const out: RestakeTarget[] = [];
  for (const part of parts) {
    const m = /^(\d{1,6})(?::(\d{1,4}))?$/.exec(part);
    if (!m) return `I don't understand "${escapeHtml(part)}". Use node numbers, optionally with a share: <code>1:50 8:30 9:20</code>.`;
    const weight = m[2] === undefined ? 1 : Number(m[2]);
    if (weight < 1 || weight > 1_000) return "Shares must be whole numbers from 1 to 1000.";
    if (out.some((t) => t.nodeId === BigInt(m[1]!))) return `Node #${m[1]} is listed twice.`;
    out.push({ nodeId: BigInt(m[1]!), weight });
  }
  return out;
}

/** Whole ICNT for button labels: "1,240", "under 1". */
const wholeIcnt = (wei: bigint) => icnt(wei, 0).replace(" ICNT", "");

/**
 * The lock question. With a measured reward pace, the estimates are for a year of restaked
 * rewards (they keep coming, so today's balance alone would understate it); without one, for
 * what there is to restake now.
 */
export function renderLockPicker(
  total: bigint,
  locks: LockChoice[],
  pace?: { perDay: bigint; frequency?: ScheduleFrequency },
): { text: string; buttons: { days: number; label: string }[] } {
  const perYear = (pace?.perDay ?? 0n) * 365n;
  const basis = perYear > 0n ? perYear : total;
  const lines = ["<b>How long should the new stake be locked?</b>", ""];
  if (perYear > 0n) {
    const days = scheduleDays(pace?.frequency ?? "off");
    lines.push(
      `You have <b>${icnt(total)}</b> to restake now, and at today's pace about <b>${icnt(pace!.perDay * 7n, 0)} more a week</b> (${icnt(perYear, 0)} a year).` +
        (days > 0 ? ` With ${pace!.frequency} scheduled restakes, each one is about ${icnt(pace!.perDay * BigInt(days))}.` : ""),
      "Longer locks earn a higher base APY. Each button shows today's rate and what a year of restaked rewards then earns per year.",
    );
  } else {
    lines.push(`You have about <b>${icnt(total)}</b> to restake. Longer locks earn a higher base APY. Each button shows today's rate and about how much ICNT that earns in the first year.`);
  }
  lines.push(
    "Each restake starts its own lock from that day, so later restakes unlock later. Staked ICNT can't be withdrawn until its lock ends, for any reason.",
    "The rate moves a little as the total ICNT staked on ICN changes, so these are estimates, not a promise. The shortest lock is 3 months, because ICN requires at least 90 days for ICN Link rewards.",
  );
  return {
    text: lines.join("\n"),
    buttons: locks.map((l) => ({ days: l.days, label: `${lockLabel(l.days)} · ${percent(l.baseApy)} · ≈${wholeIcnt((basis * l.baseApy) / WAD)} ICNT/yr` })),
  };
}

export function renderProposal(
  plan: RestakePlan,
  nodes: Map<string, ScalerNodeSummary>,
  now: number,
  baseApy: bigint | undefined,
  /** Extra APY from node reward shares, per node id, when any node shares. */
  shareApy: Map<bigint, bigint>,
  /** How long the sign link stays valid. */
  ttlSeconds = REQUEST_TTL_SECONDS,
  /** True when Auto mode is on, so the approval adds to its ICNT budget instead of replacing it. */
  keepBudget = false,
): string {
  const label = (id: bigint) => {
    const n = nodes.get(id.toString());
    return n ? `${escapeHtml(nodeName(n))} (#${id}, ${nodeStatusText(n.status)})` : `ScalerNode #${id}`;
  };
  const parts = plan.allocations.filter((a) => a.linkAmount + a.icntAmount > 0n);
  const source = (a: { linkAmount: bigint; icntAmount: bigint }) =>
    a.icntAmount === 0n ? "(ICN Link rewards)"
      : a.linkAmount === 0n ? "(ICNT staking rewards)"
      : `(${icnt(a.linkAmount)} ICN Link + ${icnt(a.icntAmount)} ICNT staking rewards)`;
  const weightSum = plan.allocations.reduce((a, t) => a + t.weight, 0);
  const uneven = plan.allocations.some((a) => {
    const want = (plan.total * BigInt(a.weight)) / BigInt(weightSum);
    const got = a.linkAmount + a.icntAmount;
    return (got > want ? got - want : want - got) * 100n > plan.total;
  });
  const lines = [
    `You have <b>${icnt(plan.total)}</b> to restake, locked for ${lockLabel(plan.lockDays)} (until ${date(now + plan.lockDays * ONE_DAY)}). Approve?`,
    "",
    ...parts.map((a) => `• ${label(a.nodeId)}: <b>${icnt(a.linkAmount + a.icntAmount)}</b> ${source(a)}`),
  ];
  if (uneven && parts.length > 1) {
    lines.push(`All ${parts.length} nodes get a stake. The amounts differ because ICN can't split one ICN Link's rewards across nodes.`);
  }
  lines.push(...rotationLines(plan));
  lines.push("");
  if (baseApy !== undefined) {
    lines.push(`<b>Expected return:</b> base APY ${percent(baseApy)} today, about ${icnt((plan.total * baseApy) / WAD)} in the first year.`);
    const sharing = parts.filter((a) => (shareApy.get(a.nodeId) ?? 0n) > 0n);
    lines.push(sharing.length === 0
      ? "Nodes don't share income from customers with stakers today, so that's all of it."
      : `Plus node rewards at today's rate: ${sharing.map((a) => `${percent(shareApy.get(a.nodeId)!)} on #${a.nodeId}`).join(", ")}. This changes with the node's customers.`);
  }
  if (plan.approval > 0n) {
    lines.push(keepBudget
      ? `Includes allowing ICN staking to take ${icnt(plan.icntAmount)} more from your wallet, so your Auto mode ICNT budget stays as it is.`
      : `Includes allowing ICN staking to take exactly ${icnt(plan.approval)} from your wallet.`);
  }
  lines.push(
    "",
    "You don't lose any reward days by restaking. A test run on current Base state passed.",
    "You pay the network fee from your wallet, so keep a little ETH on Base.",
    `Open the link on the computer that runs this bot, in the browser with your wallet. It won't open on your phone. It works for ${ttlSeconds >= 3600 ? `${ttlSeconds / 3600} hours` : `${ttlSeconds / 60} minutes`}.`,
  );
  return lines.join("\n");
}

/**
 * The message after a restake is confirmed, from what the transaction actually staked (its
 * receipt), with node names. Falls back to the request summary if no stake was found.
 */
export function renderDone(summary: string, txHashes: string[], stakes: NewStake[], nodes: Map<string, ScalerNodeSummary>): string {
  const links = txHashes.map((h) => `<a href="https://basescan.org/tx/${h}">${h.slice(0, 10)}…</a>`).join(", ");
  if (stakes.length === 0) return `✅ Done: ${escapeHtml(summary)}.\nTransaction: ${links}`;
  const perNode = new Map<string, bigint>();
  for (const st of stakes) perNode.set(st.nodeId.toString(), (perNode.get(st.nodeId.toString()) ?? 0n) + st.amount);
  const total = stakes.reduce((a, st) => a + st.amount, 0n);
  const unlocks = [...new Set(stakes.map((st) => st.unlockAt))];
  const until = unlocks.length === 1 ? `, locked until ${date(unlocks[0]!)}` : "";
  return [
    `✅ <b>Restake done:</b> ${icnt(total)} staked${until}.`,
    ...[...perNode].map(([id, amount]) => {
      const n = nodes.get(id);
      return `• ${n ? escapeHtml(nodeName(n)) : "ScalerNode"} (#${id}): ${icnt(amount)}`;
    }),
    `Transaction: ${links}`,
  ].join("\n");
}

// ---------------------------------------------------------------------------------------------
// Scheduled restakes (/auto)

const WEEKDAY_NOTE = "on Mondays";
const hourLabel = (h: number) => `${String(h).padStart(2, "0")}:00 UTC`;

export function scheduleLabel(s: Pick<RestakeSchedule, "frequency" | "hour">): string {
  switch (s.frequency) {
    case "off": return "off";
    case "daily": return `every day at ${hourLabel(s.hour)}`;
    case "weekly": return `every week, ${WEEKDAY_NOTE} at ${hourLabel(s.hour)}`;
    case "monthly": return `every month, on the 1st at ${hourLabel(s.hour)}`;
  }
}

/** The /auto screen: what scheduled restakes do, and the current settings. */
export function renderSchedule(
  label: string,
  settings: { targets: RestakeTarget[]; lockDays: number; minAmount: bigint; rotate?: boolean; run?: number } | undefined,
  schedule: RestakeSchedule,
  nodes: Map<string, ScalerNodeSummary>,
  /** Measured reward pace, ICNT wei per day. */
  perDay = 0n,
): string {
  const lines = [`⏰ <b>Scheduled restakes</b> for ${escapeHtml(label)}`, ""];
  if (!settings || settings.lockDays === 0) {
    lines.push("First choose your nodes and a lock with /restake. You don't have to sign anything there; come back here afterwards.");
    return lines.join("\n");
  }
  const where = settings.targets.map((t) => {
    const n = nodes.get(t.nodeId.toString());
    return `${n ? escapeHtml(nodeName(n)) : "ScalerNode"} (#${t.nodeId})`;
  }).join(", ");
  lines.push(
    `On schedule I check your rewards, prepare the restake on ${where}, locked ${lockLabel(settings.lockDays)}, and test it on Base. ` +
      "If the test passes, you get a message with a Review and sign link. You open it on the computer that runs this bot and approve it in your wallet. I never sign anything myself.",
    "",
    `Now: <b>${scheduleLabel(schedule)}</b>`,
    ...(perDay > 0n
      ? [`At today's pace that's about ${icnt(perDay)} a day: ${(["daily", "weekly", "monthly"] as const).map((f) => `${icnt(perDay * BigInt(scheduleDays(f)), 0)} ${f}`).join(", ")}.`]
      : []),
    settings.minAmount > 0n ? `Skipped when there's less than ${icnt(settings.minAmount)} to restake.` : "Runs whatever the amount. Set a minimum with /auto min 20",
    ...(settings.targets.length > 1
      ? [settings.rotate === false
          ? "Each restake is split across your nodes. /auto rotate takes turns instead: fewer new stakes, less gas."
          : `Each restake goes on one node, taking turns (next: #${rotationTarget(settings.targets, settings.run ?? 0).nodeId}). /auto split spreads each one instead.`]
      : []),
    "Change the time with /auto weekly 9 (UTC hour; weekly is on Mondays, monthly on the 1st). /pause stops it.",
  );
  return lines.join("\n");
}

/** "Mon 14 Dec, 08:00 UTC". */
const whenLabel = (t: number) =>
  `${new Date(t * 1000).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" })}, ${hourLabel(new Date(t * 1000).getUTCHours())}`;

export type FrequencyChoice = "once" | Exclude<ScheduleFrequency, "off">;

/** Third step of /restake, after nodes and lock: just now, or on a schedule. */
export function renderFrequencyPicker(
  totalNow: bigint,
  perDay: bigint,
  current: ScheduleFrequency,
): { text: string; buttons: { choice: FrequencyChoice; label: string }[] } {
  const each = (f: Exclude<ScheduleFrequency, "off">) => (perDay > 0n ? ` · ≈${wholeIcnt(perDay * BigInt(scheduleDays(f)))} ICNT each` : "");
  const tick = (f: ScheduleFrequency) => (current === f ? "✓ " : "");
  return {
    text: [
      "<b>How often should I prepare this restake?</b>",
      "",
      "On a schedule, I check your rewards, test the restake on Base and send you a Review and sign link. You approve each one in your wallet, on the computer that runs this bot; I never sign anything myself.",
      "Each restake adds new stake positions, and every later claim pays gas for each one. Weekly is a good balance. Daily compounds slightly faster but adds positions every day.",
      perDay > 0n ? "The amounts assume rewards keep coming at today's pace." : "",
    ].filter(Boolean).join("\n"),
    buttons: [
      { choice: "once", label: `Just once, now (${icnt(totalNow)})` },
      { choice: "weekly", label: `${tick("weekly")}Weekly, Mondays${each("weekly")}` },
      { choice: "monthly", label: `${tick("monthly")}Monthly, on the 1st${each("monthly")}` },
      { choice: "daily", label: `${tick("daily")}Daily${each("daily")}` },
    ],
  };
}

/** Confirmation after choosing a schedule in /restake. */
export function renderScheduleSet(schedule: Pick<RestakeSchedule, "frequency" | "hour">, perDay: bigint, totalNow: bigint, now: number): string {
  const next = nextScheduledRun(schedule, now);
  // What there is now plus what comes in until then.
  const amount = perDay > 0n && next ? `, about ${icnt(totalNow + (perDay * BigInt(next - now)) / 86_400n, 0)}` : "";
  const name = schedule.frequency.charAt(0).toUpperCase() + schedule.frequency.slice(1);
  return [
    `✅ <b>${name} restakes are on.</b> The first one comes ${next ? `on ${whenLabel(next)}` : "soon"}${amount}. You'll get a Review and sign link then, to open on the computer that runs this bot.`,
    "Change the time or set a minimum with /auto. /pause stops it.",
    "",
    `You have ${icnt(totalNow)} to restake right now. It will be included in the first one, or you can restake it now.`,
  ].join("\n");
}

/** Heading of a scheduled restake message. */
export function scheduledHeading(label: string, frequency: RestakeSchedule["frequency"]): string {
  return `⏰ <b>Your ${frequency === "off" ? "scheduled" : frequency} restake for ${escapeHtml(label)} is ready.</b>`;
}

function cmp(a: bigint, b: bigint): number {
  return a > b ? 1 : a < b ? -1 : 0;
}

export class RestakeService {
  private cache?: { at: number; nodes: ScalerNodeSummary[] };

  constructor(
    private readonly o: {
      store: Store;
      client: IcnClient;
      read: (address: string) => Promise<WalletSnapshot>;
      signPort: number;
      now?: () => number;
      /** For tests: replaces reading every node from the chain. */
      readNodes?: () => Promise<ScalerNodeSummary[]>;
    },
  ) {}

  private now(): number {
    return this.o.now?.() ?? Math.floor(Date.now() / 1000);
  }

  /** A fresh snapshot of an address. */
  read(address: string): Promise<WalletSnapshot> {
    return this.o.read(address);
  }

  /** Every ScalerNode, cached for 10 minutes (it's ~3 calls per node). */
  async nodes(): Promise<ScalerNodeSummary[]> {
    if (!this.cache || this.now() - this.cache.at > NODE_CACHE_SECONDS) {
      const nodes = await (this.o.readNodes?.() ?? readScalerNodes(this.o.client));
      this.cache = { at: this.now(), nodes };
    }
    return this.cache.nodes;
  }

  /** Checks typed node numbers against the chain. Returns an error message, or undefined if fine. */
  async checkTargets(targets: RestakeTarget[]): Promise<string | undefined> {
    const byId = new Map((await this.nodes()).map((n) => [n.id, n]));
    for (const t of targets) {
      const n = byId.get(t.nodeId);
      if (!n) return `There is no ScalerNode #${t.nodeId}.`;
      if (!stakeableNodes([n]).length) return `${escapeHtml(nodeName(n))} (#${n.id}) is ${nodeStatusText(n.status)}, so I won't restake on it.`;
    }
    return undefined;
  }

  /** Today's base APY for each lock choice, read from the contract. */
  async lockChoices(s: WalletSnapshot): Promise<LockChoice[]> {
    const rate = (s.protocol.totalDelegatedIcnt * WAD) / ICNT_TOTAL_SUPPLY;
    const apys = await this.o.client.multicall({
      allowFailure: false,
      contracts: LOCK_CHOICES.map((days) => ({
        address: icnProtocol.address, abi: hpDelegationAbi, functionName: "calculateScaledApy", args: [rate, BigInt(days * ONE_DAY)],
      }) as const),
    });
    return LOCK_CHOICES.map((days, i) => ({ days, baseApy: apys[i] as bigint }));
  }

  private paces = new Map<string, { at: number; pace: RewardPace }>();

  /** How fast this wallet's rewards come in (cached for an hour). 0 if it can't be measured. */
  async pace(s: WalletSnapshot): Promise<RewardPace> {
    const hit = this.paces.get(s.address.toLowerCase());
    if (hit && this.now() - hit.at < 3600) return hit.pace;
    const pace = await measureRewardPace(this.o.client, s).catch(() => ({ linkPerDay: 0n, icntPerDay: 0n, perDay: 0n }));
    this.paces.set(s.address.toLowerCase(), { at: this.now(), pace });
    return pace;
  }

  /** What there is to restake now, whatever the nodes. */
  restakeableTotal(s: WalletSnapshot): bigint {
    return planRestake(s, { targets: [{ nodeId: 1n, weight: 1 }], lockDays: LOCK_CHOICES[0], minAmount: 0n }, MAX_UINT).total;
  }

  /** Reads, plans and simulates a restake; on success stores a sign request and returns its link. */
  /**
   * @param scheduled true for a scheduled run: the minimum applies and the link lives longer. When
   *   you ask with /restake yourself, any amount is offered.
   */
  async propose(chatId: number, address: string, scheduled = false): Promise<Proposal> {
    const stored = this.o.store.getRestakeSettings(chatId, address);
    if (!stored || stored.lockDays === 0) return { kind: "message", text: "Choose the nodes and a lock first with /restake." };
    const settings = scheduled ? stored : { ...stored, minAmount: 0n };
    const owner = getAddress(address) as Address;
    const [snapshot, allowance, all] = await Promise.all([
      this.o.read(owner),
      this.o.client.readContract({ address: icnToken.address, abi: icnTokenAbi, functionName: "allowance", args: [owner, icnProtocol.address] }),
      this.nodes(),
    ]);
    const problem = await this.checkTargets(settings.targets);
    if (problem) return { kind: "message", text: `${problem} Choose again with /restake.` };
    const byId = new Map(all.map((n) => [n.id.toString(), n]));
    const names = Object.fromEntries(all.map((n) => [n.id.toString(), n.name]));
    // With Auto mode on, the allowance is its ICNT budget: add to it rather than replace it.
    const keepBudget = !!this.o.store.activeGrant(chatId, owner, this.now());
    const plan = planRestake(snapshot, settings, allowance, { nodeNames: names, approvals: keepBudget ? "keep-budget" : "exact", ...planOptionsFor(stored) });
    if (plan.calls.length === 0) {
      const below = plan.nothingToDo === "Rewards are below your minimum.";
      const quiet = below || plan.nothingToDo === "There are no rewards to restake right now.";
      return { kind: "message", quiet, text: below
        ? `You have ${icnt(plan.total)} to restake, below your minimum of ${icnt(settings.minAmount)}.`
        : plan.nothingToDo ?? "Nothing to restake right now." };
    }
    const sim = await simulateCalls(this.o.client, owner, plan.calls);
    if (!sim.ok) {
      return { kind: "message", text: `I prepared the restake, but a test run on Base failed, so I won't offer it.\n${escapeHtml(sim.failure ?? "")}` };
    }
    const apy = (await this.lockChoices(snapshot).catch(() => [])).find((l) => l.days === plan.lockDays)?.baseApy;
    const shareApy = new Map<bigint, bigint>();
    const chosen = plan.allocations.map((a) => byId.get(a.nodeId.toString())).filter((n): n is ScalerNodeSummary => !!n);
    if (chosen.some((n) => n.stakerShare > 0n)) {
      const perYear = await nodeStakerRewardsPerYear(this.o.client, chosen).catch(() => new Map<bigint, bigint>());
      for (const a of plan.allocations) {
        const n = byId.get(a.nodeId.toString());
        if (n) shareApy.set(a.nodeId, nodeShareApy(perYear.get(a.nodeId) ?? 0n, n.totalStaked, a.linkAmount + a.icntAmount));
      }
    }
    const ttl = scheduled ? SCHEDULED_REQUEST_TTL_SECONDS : REQUEST_TTL_SECONDS;
    const text = renderProposal(plan, byId, snapshot.protocol.timestamp, apy, shareApy, ttl, keepBudget);
    const id = randomBytes(16).toString("hex");
    const createdAt = this.now();
    const where = plan.allocations.filter((a) => a.linkAmount + a.icntAmount > 0n).map((a) => `#${a.nodeId}`).join(", ");
    this.o.store.createSignRequest({
      id, chatId, address: owner, createdAt, expiresAt: createdAt + ttl,
      summary: `Restake ${icnt(plan.total)} on ScalerNode ${where}, locked ${lockLabel(plan.lockDays)}`,
      calls: plan.calls,
    });
    return { kind: "sign", text, url: signUrl(this.o.signPort, id), requestId: id };
  }
}

/** Proposal and Auto mode lines about taking turns and rewards left on small positions. */
export function rotationLines(plan: RestakePlan): string[] {
  const out: string[] = [];
  if (plan.rotatedTo !== undefined && plan.allocations.length > 1) {
    const others = plan.allocations.filter((a) => a.nodeId !== plan.rotatedTo).map((a) => `#${a.nodeId}`);
    out.push(`This time it all goes on #${plan.rotatedTo}; ${others.join(" and ")} get the next turns. Taking turns adds fewer new stakes, so later claims cost less gas.`);
  }
  if (plan.dustLeft && plan.dustLeft.amount > 0n) {
    out.push(`${icnt(plan.dustLeft.amount, 4)} of small rewards on ${plan.dustLeft.positions} position${plan.dustLeft.positions === 1 ? "" : "s"} wait for a later restake, to save gas.`);
  }
  return out;
}
