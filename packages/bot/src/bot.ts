/** Connects the command handlers to Telegram through grammY. */
import { Bot, InlineKeyboard, type Context } from "grammy";
import { parseIcnt, percent, type IcnClient } from "@icn-agent-toolkit/core";
import { getAddress, type Address } from "viem";
import { MAX_RESTAKE_NODES } from "@icn-agent-toolkit/restaker";
import type { AutoReply, AutoService } from "./auto-service.ts";
import { HELPER_KEY_EXPLAINED, escapeHtml } from "./messages.ts";
import { GRANT_DAY_CHOICES } from "./full-auto.ts";
import * as cmd from "./commands.ts";
import {
  LOCK_CHOICES,
  lockLabel,
  describeSplit,
  parseNodeList,
  renderLockPicker,
  renderNodePicker,
  renderFrequencyPicker,
  renderSchedule,
  renderScheduleSet,
  scheduleLabel,
  toggleTarget,
  type Proposal,
  type RestakeService,
} from "./restake.ts";
import { SCHEDULE_FREQUENCIES, type ScheduleFrequency } from "./store.ts";

const html = { parse_mode: "HTML" as const, link_preview_options: { is_disabled: true } };
/** /auto words for fully automatic restakes. */
const AUTO_WORDS = ["setup", "full", "revoke", "budget", "now"] as const;
const short = (address: string) => address.slice(2).toLowerCase();

/**
 * Sends a ready restake with its Review and sign button. Telegram may refuse a 127.0.0.1 link in
 * a button, so it falls back to the link as text.
 */
export async function sendSignProposal(
  bot: Bot,
  chatId: number,
  address: string,
  p: Extract<Proposal, { kind: "sign" }>,
  heading?: string,
): Promise<void> {
  const text = heading ? `${heading}\n\n${p.text}` : p.text;
  const change = new InlineKeyboard().text("Change nodes or lock", `rc:${short(address)}`);
  try {
    await bot.api.sendMessage(chatId, text, { ...html, reply_markup: new InlineKeyboard().url("Review and sign", p.url).row().text("Change nodes or lock", `rc:${short(address)}`) });
  } catch {
    await bot.api.sendMessage(chatId, `${text}\n\nReview and sign: ${p.url}`, { ...html, reply_markup: change });
  }
}

/** /restake and /auto, also as /restake@BotName. */
export const isRestakeCommand = (text: string) => /^\/(restake|auto)(@\w+)?(\s|$)/.test(text);
/** Callback data of the restake and Auto mode buttons (not the "Why a helper key?" explainer). */
export const isRestakeButton = (data: string) => /^(r[tpklfnc]|a[ugxpqbdlc]):/.test(data);
export const lockFirst = (chatId: number) =>
  "🔒 <b>Restaking and Auto mode are off</b> while this bot answers anyone, so that a stranger can't prepare signing links for your wallet.\n\n" +
  `Lock it to your chat: add <code>ALLOWED_CHAT_IDS=${chatId}</code> (this chat's id) to the bot's .env file, then restart the bot. Alerts and /status work meanwhile.`;

const grantLabel = (days: number) => (days === 365 ? "1 year" : days === 180 ? "6 months" : `${days} days`);

type AutoView = "main" | "grant" | "lock";

/**
 * Buttons under an Auto mode setup reply. "main": the link, one labelled button per period
 * (each opens its own list), the explainer. "grant" / "lock": the link and that list only.
 * Lock choices show today's base APY when known.
 */
function autoKeyboard(r: AutoReply, withUrl: boolean, view: AutoView = "main", apy?: Map<number, bigint>): InlineKeyboard | undefined {
  const kb = new InlineKeyboard();
  let rows = 0;
  const row = () => { if (rows++) kb.row(); };
  if (withUrl && r.url) { row(); kb.url(r.button ?? "Open", r.url); }
  if (r.choices) {
    const { address, grantDays, lockDays } = r.choices;
    const tail = `${address.slice(2).toLowerCase()}:${grantDays}:${lockDays}`;
    if (view === "main") {
      row(); kb.text(`📅 Permission lasts: ${grantLabel(grantDays)} · change`, `ap:${tail}`);
      row(); kb.text(`🔒 New stakes locked: ${lockLabel(lockDays)} · change`, `aq:${tail}`);
    } else if (view === "grant") {
      GRANT_DAY_CHOICES.forEach((d) => {
        row();
        kb.text(`${d === grantDays ? "✅ " : ""}Permission lasts ${grantLabel(d)}`, `ad:${address.slice(2).toLowerCase()}:${d}:${lockDays}`);
      });
      row(); kb.text("‹ Back", `ab:${tail}`);
    } else {
      for (const d of LOCK_CHOICES) {
        const rate = apy?.get(d);
        row(); kb.text(`${d === lockDays ? "✅ " : ""}Lock ${lockLabel(d)}${rate !== undefined ? ` · ${percent(rate)} APY` : ""}`, `al:${address.slice(2).toLowerCase()}:${d}:${grantDays}`);
      }
      row(); kb.text("‹ Back", `ab:${tail}`);
    }
  }
  if (r.check) { row(); kb.text("🔄 Check if it's ready", `ac:${r.check.slice(2).toLowerCase()}`); }
  if (r.explain && view === "main") { row(); kb.text("❓ Why a helper key, not my wallet?", "hk"); }
  return rows ? kb : undefined;
}

/** Sends an Auto mode reply, with its link as a button (or as text if Telegram refuses the button). */
async function sendAutoReply(bot: Bot, chatId: number, r: AutoReply): Promise<void> {
  const markup = (withUrl: boolean) => {
    const kb = autoKeyboard(r, withUrl);
    return kb ? { ...html, reply_markup: kb } : html;
  };
  if (!r.url) {
    await bot.api.sendMessage(chatId, r.text, markup(false));
    return;
  }
  try {
    await bot.api.sendMessage(chatId, r.text, markup(true));
  } catch {
    await bot.api.sendMessage(chatId, `${r.text}\n\n${r.button ?? "Open"}: ${r.url}`, markup(false));
  }
}

/**
 * Stops that still apply when sent while the bot was off: /pause, /auto … off, /auto … revoke and
 * their buttons (ax: turns Auto mode off, au:…:o turns the schedule off).
 */
export function isStop(text: string, callbackData: string): boolean {
  if (/^(ax:[0-9a-f]{40}|au:[0-9a-f]{40}:o)$/.test(callbackData)) return true;
  const m = /^\/(pause|auto)(?:@\w+)?(?:\s+(.*))?$/i.exec(text);
  if (!m) return false;
  if (m[1]!.toLowerCase() === "pause") return true;
  const last = (m[2] ?? "").trim().split(/\s+/).at(-1)?.toLowerCase();
  return last === "revoke" || last === "off";
}

export interface BotOptions extends cmd.CommandDeps {
  token: string;
  /** If set, only these chat ids may use the bot (private phase). */
  allowedChatIds?: Set<number>;
  log?: (message: string) => void;
  /**
   * Updates sent while the bot was off: messages dated before startedAt, and button taps with an
   * update id up to lastQueuedUpdate. Of those only stops run (see isStop); the rest are skipped.
   */
  queued?: { startedAt: number; lastQueuedUpdate?: number };
  /** Approve mode. Without it /restake explains that restaking isn't set up. */
  restake?: { service: RestakeService; client: IcnClient; auto?: AutoService };
}

const COMMANDS = [
  { command: "status", description: "Current positions and rewards" },
  { command: "restake", description: "Claim and restake rewards on one or more nodes (you approve in your wallet)" },
  { command: "auto", description: "Restake on a schedule: you approve each one, or Auto mode with Rabby" },
  { command: "add", description: "Watch an address: /add 0x… [name]" },
  { command: "remove", description: "Stop watching an address" },
  { command: "list", description: "Addresses you watch" },
  { command: "threshold", description: "Reward alert threshold in ICNT" },
  { command: "digest", description: "Daily or weekly summary" },
  { command: "settings", description: "Your settings" },
  { command: "pause", description: "Pause alerts and scheduled restakes" },
  { command: "resume", description: "Resume alerts and scheduled restakes" },
  { command: "help", description: "How this bot works" },
];

export function createBot(opts: BotOptions): Bot {
  const bot = new Bot(opts.token);
  const deps: cmd.CommandDeps = { store: opts.store, read: opts.read };
  const reply = (ctx: Context, text: string) => ctx.reply(text, html);

  if (opts.allowedChatIds?.size) {
    bot.use(async (ctx, next) => {
      if (ctx.chat && opts.allowedChatIds!.has(ctx.chat.id)) return next();
      if (ctx.chat) await ctx.reply("This bot is private for now.");
    });
  } else {
    // Fail closed: while the bot answers anyone, a stranger could create real sign links for your
    // address with their own node and lock. So restaking and Auto mode wait until it's locked.
    bot.use(async (ctx, next) => {
      // ctx.msg also covers channel posts, which grammY runs commands for too.
      const text = ctx.msg?.text ?? ctx.msg?.caption ?? "";
      const data = ctx.callbackQuery?.data ?? "";
      if (!isRestakeCommand(text) && !isRestakeButton(data)) return next();
      if (ctx.callbackQuery) await ctx.answerCallbackQuery();
      if (ctx.chat) await ctx.reply(lockFirst(ctx.chat.id), html);
    });
  }

  if (opts.queued) {
    const queued = opts.queued; // read live: main fills in lastQueuedUpdate after init
    bot.use(async (ctx, next) => {
      const { startedAt, lastQueuedUpdate } = queued;
      const date = ctx.msg?.date;
      const late = ctx.callbackQuery
        ? lastQueuedUpdate !== undefined && ctx.update.update_id <= lastQueuedUpdate
        : date !== undefined && date < startedAt;
      if (!late) return next();
      // Sent while the bot was off. A stop still applies; anything else may act on an old view.
      const text = (ctx.msg?.text ?? ctx.msg?.caption ?? "").trim();
      if (isStop(text, ctx.callbackQuery?.data ?? "")) return next();
      if (ctx.callbackQuery) return ctx.answerCallbackQuery({ text: "Tapped while the bot was off. Tap again if you still want it." }).catch(() => {});
      if (text.startsWith("/")) {
        await ctx.reply(`<code>${escapeHtml(text.slice(0, 60))}</code> came in while the bot was off, so it was skipped. Send it again if you still want it.`, html);
      }
    });
  }

  bot.command(["start", "help"], (ctx) => {
    if (!opts.store.getChat(ctx.chat.id)) opts.log?.(`new chat ${ctx.chat.id} (add it to ALLOWED_CHAT_IDS to keep the bot private)`);
    opts.store.ensureChat(ctx.chat.id);
    // /start greets with the first steps; /help lists every command.
    return reply(ctx, ctx.message?.text?.startsWith("/start") ? cmd.welcome() : cmd.help());
  });
  bot.command("add", async (ctx) => {
    await ctx.replyWithChatAction("typing");
    return reply(ctx, await cmd.add(deps, ctx.chat.id, ctx.match));
  });
  bot.command("remove", (ctx) => reply(ctx, cmd.remove(deps, ctx.chat.id, ctx.match)));
  bot.command("list", (ctx) => reply(ctx, cmd.list(deps, ctx.chat.id)));
  bot.command("status", async (ctx) => {
    await ctx.replyWithChatAction("typing");
    for (const message of await cmd.status(deps, ctx.chat.id, ctx.match)) await reply(ctx, message);
  });
  bot.command("threshold", (ctx) => reply(ctx, cmd.threshold(deps, ctx.chat.id, ctx.match)));
  bot.command("digest", (ctx) => reply(ctx, cmd.digest(deps, ctx.chat.id, ctx.match)));
  bot.command("settings", (ctx) => reply(ctx, cmd.settings(deps, ctx.chat.id)));
  bot.command("pause", (ctx) => reply(ctx, cmd.pause(deps, ctx.chat.id, true)));
  bot.command("resume", (ctx) => reply(ctx, cmd.pause(deps, ctx.chat.id, false)));

  // --- Approve mode: /restake -------------------------------------------------------------
  // Callback data (Telegram allows 64 bytes): rt:<address hex>:<node> toggles a node,
  // rk:<address> continues to the lock, rl:<address>:<days> picks the lock, rc:<address> starts
  // over with the nodes. Buttons from older versions (rt with a page, rp) still redraw the picker.
  const watchFor = (chatId: number, addressHex: string) =>
    opts.store.listWatches(chatId).find((w) => short(w.address) === addressHex.toLowerCase());
  const selectedFor = (chatId: number, address: string) => opts.store.getRestakeSettings(chatId, address)?.targets ?? [];

  async function nodePicker(chatId: number, address: string) {
    const service = opts.restake!.service;
    const [all, snapshot] = await Promise.all([service.nodes(), opts.read(address)]);
    // New settings take turns between nodes (the default), so say that unless the user chose /auto split.
    const view = renderNodePicker(all, snapshot, selectedFor(chatId, address), opts.store.getRestakeSettings(chatId, address)?.rotate ?? true);
    const kb = new InlineKeyboard();
    view.buttons.forEach((b, i) => {
      kb.text(b.label, `rt:${short(address)}:${b.nodeId}`);
      if (i % 2 === 1) kb.row();
    });
    kb.row().text("Continue ▸", `rk:${short(address)}`);
    return { text: view.text, kb };
  }

  async function sendNodePicker(ctx: Context, address: string) {
    const { text, kb } = await nodePicker(ctx.chat!.id, address);
    return ctx.reply(text, { ...html, reply_markup: kb });
  }

  async function editNodePicker(ctx: Context, address: string) {
    const { text, kb } = await nodePicker(ctx.chat!.id, address);
    await ctx.editMessageText(text, { ...html, reply_markup: kb }).catch(() => {}); // "not modified" is fine
  }

  async function askLock(ctx: Context, address: string) {
    const service = opts.restake!.service;
    const snapshot = await opts.read(address);
    const [locks, pace] = await Promise.all([service.lockChoices(snapshot), service.pace(snapshot)]);
    const frequency = opts.store.getSchedule(ctx.chat!.id, address)?.frequency;
    const view = renderLockPicker(service.restakeableTotal(snapshot), locks, { perDay: pace.perDay, frequency });
    const kb = new InlineKeyboard();
    for (const b of view.buttons) kb.text(b.label, `rl:${short(address)}:${b.days}`).row();
    return ctx.reply(view.text, { ...html, reply_markup: kb });
  }

  async function askFrequency(ctx: Context, address: string) {
    const service = opts.restake!.service;
    const snapshot = await opts.read(address);
    const pace = await service.pace(snapshot);
    const current = opts.store.getSchedule(ctx.chat!.id, address)?.frequency ?? "off";
    const view = renderFrequencyPicker(service.restakeableTotal(snapshot), pace.perDay, current);
    const kb = new InlineKeyboard();
    for (const b of view.buttons) kb.text(b.label, `rf:${short(address)}:${b.choice[0]}`).row();
    return ctx.reply(view.text, { ...html, reply_markup: kb });
  }

  async function propose(ctx: Context, address: string) {
    await ctx.replyWithChatAction("typing");
    const p = await opts.restake!.service.propose(ctx.chat!.id, address);
    if (p.kind === "message") return reply(ctx, p.text);
    await sendSignProposal(bot, ctx.chat!.id, address, p);
  }

  bot.command("restake", async (ctx) => {
    if (!opts.restake) return reply(ctx, "Restaking isn't set up on this bot.");
    await ctx.replyWithChatAction("typing");
    const m = /^(.*?)\s*\bnodes?\s+(.+)$/i.exec(ctx.match.trim());
    const key = (m ? m[1]! : ctx.match).trim();
    const watches = opts.store.listWatches(ctx.chat.id);
    const w = key ? opts.store.findWatch(ctx.chat.id, key) : watches.length === 1 ? watches[0] : undefined;
    if (!w) {
      return reply(ctx, watches.length === 0
        ? "Add your wallet first with /add <code>address</code>."
        : "Which address? Send /restake <code>name</code> (see /list).");
    }
    if (m) {
      const targets = parseNodeList(m[2]!);
      if (typeof targets === "string") return reply(ctx, targets);
      const problem = await opts.restake.service.checkTargets(targets);
      if (problem) return reply(ctx, problem);
      opts.store.setRestakeTargets(ctx.chat.id, w.address, targets);
      const rotate = opts.store.getRestakeSettings(ctx.chat.id, w.address)?.rotate ?? true;
      await reply(ctx, `Restaking on ${targets.map((t) => `#${t.nodeId}`).join(", ")}, ${describeSplit(targets, rotate)}.`);
      return askLock(ctx, w.address);
    }
    const st = opts.store.getRestakeSettings(ctx.chat.id, w.address);
    if (!st) return sendNodePicker(ctx, w.address);
    if (st.lockDays === 0) return askLock(ctx, w.address);
    return propose(ctx, w.address);
  });

  bot.callbackQuery(/^rt:([0-9a-f]{40}):(\d{1,6})(?::\d{1,3})?$/, async (ctx) => {
    const w = watchFor(ctx.chat!.id, ctx.match[1]!);
    if (!w || !opts.restake) return ctx.answerCallbackQuery();
    const next = toggleTarget(selectedFor(ctx.chat!.id, w.address), BigInt(ctx.match[2]!));
    if (!next) return ctx.answerCallbackQuery({ text: `You can choose up to ${MAX_RESTAKE_NODES} nodes. Untick one first.`, show_alert: true });
    opts.store.setRestakeTargets(ctx.chat!.id, w.address, next);
    await ctx.answerCallbackQuery();
    return editNodePicker(ctx, w.address);
  });
  bot.callbackQuery(/^rp:([0-9a-f]{40}):(\d{1,3})$/, async (ctx) => {
    const w = watchFor(ctx.chat!.id, ctx.match[1]!);
    await ctx.answerCallbackQuery();
    if (w && opts.restake) return editNodePicker(ctx, w.address);
  });
  bot.callbackQuery(/^rk:([0-9a-f]{40})$/, async (ctx) => {
    const w = watchFor(ctx.chat!.id, ctx.match[1]!);
    if (!w || !opts.restake) return ctx.answerCallbackQuery();
    if (selectedFor(ctx.chat!.id, w.address).length === 0) return ctx.answerCallbackQuery({ text: "Tap at least one node first.", show_alert: true });
    await ctx.answerCallbackQuery();
    return askLock(ctx, w.address);
  });
  bot.callbackQuery(/^rl:([0-9a-f]{40}):(\d{1,4})$/, async (ctx) => {
    const w = watchFor(ctx.chat!.id, ctx.match[1]!);
    const days = Number(ctx.match[2]);
    await ctx.answerCallbackQuery();
    if (!w || !opts.restake || !(LOCK_CHOICES as readonly number[]).includes(days)) return;
    if (selectedFor(ctx.chat!.id, w.address).length === 0) return sendNodePicker(ctx, w.address);
    opts.store.setRestakeLock(ctx.chat!.id, w.address, days);
    return askFrequency(ctx, w.address);
  });
  // rf:<address>:<o|d|w|m> — just once now, or on a schedule. rn:<address> restakes now.
  bot.callbackQuery(/^rf:([0-9a-f]{40}):([odwm])$/, async (ctx) => {
    const w = watchFor(ctx.chat!.id, ctx.match[1]!);
    await ctx.answerCallbackQuery();
    if (!w || !opts.restake) return;
    const st = opts.store.getRestakeSettings(ctx.chat!.id, w.address);
    if (!st) return sendNodePicker(ctx, w.address);
    if (st.lockDays === 0) return askLock(ctx, w.address);
    if (ctx.match[2] === "o") return propose(ctx, w.address);
    const frequency = ({ d: "daily", w: "weekly", m: "monthly" } as const)[ctx.match[2] as "d" | "w" | "m"];
    opts.store.setSchedule(ctx.chat!.id, w.address, frequency);
    opts.log?.(`chat ${ctx.chat!.id}: scheduled restakes for ${w.address} ${frequency}`);
    const service = opts.restake.service;
    const snapshot = await opts.read(w.address);
    const pace = await service.pace(snapshot);
    const schedule = opts.store.getSchedule(ctx.chat!.id, w.address)!;
    const text = renderScheduleSet(schedule, pace.perDay, service.restakeableTotal(snapshot), Math.floor(Date.now() / 1000));
    return ctx.reply(text, { ...html, reply_markup: new InlineKeyboard().text("Restake it now too", `rn:${short(w.address)}`) });
  });
  bot.callbackQuery(/^rn:([0-9a-f]{40})$/, async (ctx) => {
    const w = watchFor(ctx.chat!.id, ctx.match[1]!);
    await ctx.answerCallbackQuery();
    if (w && opts.restake) return propose(ctx, w.address);
  });
  bot.callbackQuery(/^rc:([0-9a-f]{40})$/, async (ctx) => {
    const w = watchFor(ctx.chat!.id, ctx.match[1]!);
    await ctx.answerCallbackQuery();
    if (w && opts.restake) return sendNodePicker(ctx, w.address);
  });

  // --- Scheduled restakes: /auto -----------------------------------------------------------
  // /auto [name] [daily|weekly|monthly|off] [hour], /auto [name] min <ICNT>.
  // Buttons: au:<address>:<d|w|m|o>.
  async function scheduleView(chatId: number, address: string, label: string) {
    const service = opts.restake!.service;
    const settings = opts.store.getRestakeSettings(chatId, address);
    const schedule = opts.store.getSchedule(chatId, address)!;
    const [nodes, pace] = await Promise.all([
      service.nodes().catch(() => []),
      opts.read(address).then((s) => service.pace(s)).catch(() => ({ perDay: 0n })),
    ]);
    const auto = opts.restake!.auto;
    const autoLines = auto && settings && settings.lockDays > 0 ? await auto.statusLines(chatId, address, settings).catch(() => []) : [];
    const text = [renderSchedule(label, settings, schedule, new Map(nodes.map((n) => [n.id.toString(), n])), pace.perDay), ...autoLines].join("\n");
    const kb = new InlineKeyboard();
    if (settings && settings.lockDays > 0) {
      for (const [f, name] of [["daily", "Daily"], ["weekly", "Weekly"], ["monthly", "Monthly"], ["off", "Off"]] as const) {
        kb.text(`${schedule.frequency === f ? "✓ " : ""}${name}`, `au:${short(address)}:${f[0]}`);
      }
      kb.row().text("Change nodes or lock", `rc:${short(address)}`);
      if (auto) {
        const on = !!opts.store.activeGrant(chatId, address);
        kb.row().text(on ? "Turn off Auto mode" : "🤖 Turn on Auto mode", `${on ? "ax" : "ag"}:${short(address)}`);
      }
    }
    return { text, kb };
  }

  bot.command("auto", async (ctx) => {
    if (!opts.restake) return reply(ctx, "Restaking isn't set up on this bot.");
    const words = ctx.match.trim().split(/\s+/).filter(Boolean);
    const watches = opts.store.listWatches(ctx.chat.id);
    const first = words[0]?.toLowerCase();
    const isKeyword = (x?: string) => !!x && [...SCHEDULE_FREQUENCIES, "on", "min", "rotate", "split", ...AUTO_WORDS].includes(x);
    const w = words.length > 0 && !isKeyword(first) ? opts.store.findWatch(ctx.chat.id, words.shift()!) : watches.length === 1 ? watches[0] : undefined;
    if (!w) {
      return reply(ctx, watches.length === 0
        ? "Add your wallet first with /add <code>address</code>."
        : "Which address? Send /auto <code>name</code> (see /list).");
    }
    const label = w.label ?? w.address;
    const [what, value] = [words[0]?.toLowerCase(), words[1]];
    const auto = opts.restake.auto;
    if (what && (AUTO_WORDS as readonly string[]).includes(what)) {
      if (!auto) return reply(ctx, "Auto mode isn't set up on this bot.");
      await ctx.replyWithChatAction("typing");
      if (what === "revoke") return sendAutoReply(bot, ctx.chat.id, await auto.revoke(ctx.chat.id, w.address));
      if (what === "now") {
        // Runs what the schedule would run, now, whatever the minimum.
        const attempt = await auto.run(ctx.chat.id, w.address, { ignoreMin: true });
        if (!attempt) return reply(ctx, "Auto mode isn't on for this address. Set it up with /auto setup.");
        if (attempt.kind === "done" || attempt.kind === "notice") return reply(ctx, attempt.text);
        if (attempt.kind === "quiet") return reply(ctx, "Nothing to restake right now.");
        await reply(ctx, `🤖 Auto mode couldn't restake on its own: ${attempt.reason}.`);
        return propose(ctx, w.address);
      }
      if (what === "budget") {
        let amount: bigint;
        try {
          amount = parseIcnt(value ?? "");
        } catch {
          return reply(ctx, "Send the budget in ICNT, for example /auto budget <code>500</code>.");
        }
        return sendAutoReply(bot, ctx.chat.id, auto.budget(ctx.chat.id, w.address, amount));
      }
      const days = value === undefined ? undefined : Number(value);
      return sendAutoReply(bot, ctx.chat.id, await auto.setup(ctx.chat.id, w.address, days));
    }
    if (what === "rotate" || what === "split") {
      opts.store.setRestakeRotate(ctx.chat.id, w.address, what === "rotate");
      await reply(ctx, what === "rotate"
        ? "Each restake now goes on one of your nodes, taking turns. Fewer new stakes, so claims stay cheap."
        : "Each restake is now split across all your nodes.");
    } else if (what === "min") {
      const amount = Number(value);
      if (!value || !Number.isFinite(amount) || amount < 0 || amount > 1_000_000) return reply(ctx, "Send the minimum in ICNT, for example /auto min 20 (0 for none).");
      opts.store.setRestakeMin(ctx.chat.id, w.address, BigInt(Math.round(amount * 1e6)) * 10n ** 12n);
    } else if (what) {
      const frequency = (what === "on" ? "weekly" : what) as ScheduleFrequency;
      if (!SCHEDULE_FREQUENCIES.includes(frequency)) return reply(ctx, "Use /auto daily, /auto weekly, /auto monthly or /auto off, optionally with a UTC hour: /auto weekly 9");
      const hour = value === undefined ? undefined : Number(value);
      if (hour !== undefined && (!Number.isInteger(hour) || hour < 0 || hour > 23)) return reply(ctx, "The hour is a whole number from 0 to 23 (UTC).");
      const settings = opts.store.getRestakeSettings(ctx.chat.id, w.address);
      if (frequency !== "off" && (!settings || settings.lockDays === 0)) return reply(ctx, "First choose your nodes and a lock with /restake.");
      opts.store.setSchedule(ctx.chat.id, w.address, frequency, hour);
      opts.log?.(`chat ${ctx.chat.id}: scheduled restakes for ${w.address} ${frequency}`);
    }
    const view = await scheduleView(ctx.chat.id, w.address, label);
    return ctx.reply(view.text, { ...html, reply_markup: view.kb });
  });

  bot.callbackQuery(/^au:([0-9a-f]{40}):([dwmo])$/, async (ctx) => {
    const w = watchFor(ctx.chat!.id, ctx.match[1]!);
    if (!w || !opts.restake) return ctx.answerCallbackQuery();
    const settings = opts.store.getRestakeSettings(ctx.chat!.id, w.address);
    if (!settings || settings.lockDays === 0) return ctx.answerCallbackQuery({ text: "First choose your nodes and a lock with /restake.", show_alert: true });
    const frequency = ({ d: "daily", w: "weekly", m: "monthly", o: "off" } as const)[ctx.match[2] as "d" | "w" | "m" | "o"];
    opts.store.setSchedule(ctx.chat!.id, w.address, frequency);
    opts.log?.(`chat ${ctx.chat!.id}: scheduled restakes for ${w.address} ${frequency}`);
    const schedule = opts.store.getSchedule(ctx.chat!.id, w.address)!;
    await ctx.answerCallbackQuery({ text: `Scheduled restakes: ${scheduleLabel(schedule)}` });
    const view = await scheduleView(ctx.chat!.id, w.address, w.label ?? w.address);
    await ctx.editMessageText(view.text, { ...html, reply_markup: view.kb }).catch(() => {});
  });

  // ag:<address> sets up fully automatic restakes, ax:<address> turns them off.
  bot.callbackQuery(/^(ag|ax):([0-9a-f]{40})$/, async (ctx) => {
    const w = watchFor(ctx.chat!.id, ctx.match[2]!);
    const auto = opts.restake?.auto;
    if (!w || !auto) return ctx.answerCallbackQuery();
    if (ctx.match[1] === "ax") {
      // Turning it off mustn't wait on (or fail with) Telegram's acknowledgement of the tap.
      void ctx.answerCallbackQuery().catch(() => {});
      return sendAutoReply(bot, ctx.chat!.id, await auto.revoke(ctx.chat!.id, w.address));
    }
    await ctx.answerCallbackQuery();
    await ctx.replyWithChatAction("typing");
    return sendAutoReply(bot, ctx.chat!.id, await auto.setup(ctx.chat!.id, w.address));
  });

  // ap:/aq:<address>:<days>:<lock> open the permission-length or lock list; ab: goes back.
  // They only swap the buttons; the link already in the message is kept.
  bot.callbackQuery(/^a([pqb]):([0-9a-f]{40}):(\d{1,4}):(\d{1,4})$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const w = watchFor(ctx.chat!.id, ctx.match[2]!);
    if (!w || !opts.restake?.auto) return;
    const grantDays = Number(ctx.match[3]), lockDays = Number(ctx.match[4]);
    const buttons = (ctx.callbackQuery.message?.reply_markup?.inline_keyboard ?? []).flat();
    const url = buttons.find((b): b is typeof b & { url: string } => "url" in b && typeof b.url === "string")?.url;
    const r: AutoReply = { text: "", url, button: "Set up in Rabby", explain: true, choices: { address: w.address, grantDays, lockDays } };
    const view: AutoView = ctx.match[1] === "p" ? "grant" : ctx.match[1] === "q" ? "lock" : "main";
    let apy: Map<number, bigint> | undefined;
    if (view === "lock") {
      const service = opts.restake.service;
      const snapshot = await service.read(getAddress(w.address) as Address).catch(() => undefined);
      const locks = snapshot ? await service.lockChoices(snapshot).catch(() => []) : [];
      apy = new Map(locks.map((l) => [l.days, l.baseApy]));
    }
    await ctx.editMessageReplyMarkup({ reply_markup: autoKeyboard(r, true, view, apy) }).catch(() => {});
  });

  // ad:<address>:<days>:<lock> sets how long the permission lasts; al:<address>:<lock>:<days>
  // sets the lock (saved for one-tap restakes too). Both redo the setup and update the message.
  bot.callbackQuery(/^a([dl]):([0-9a-f]{40}):(\d{1,4}):(\d{1,4})$/, async (ctx) => {
    const w = watchFor(ctx.chat!.id, ctx.match[2]!);
    const auto = opts.restake?.auto;
    if (!w || !auto) return ctx.answerCallbackQuery();
    const [first, second] = [Number(ctx.match[3]), Number(ctx.match[4])];
    const [grantDays, lockDays] = ctx.match[1] === "d" ? [first, second] : [second, first];
    if (!(GRANT_DAY_CHOICES as readonly number[]).includes(grantDays) || !(LOCK_CHOICES as readonly number[]).includes(lockDays)) {
      return ctx.answerCallbackQuery();
    }
    await ctx.answerCallbackQuery({ text: ctx.match[1] === "d" ? `Permission lasts ${grantLabel(grantDays)}` : `New stakes locked ${lockLabel(lockDays)}` });
    if (opts.store.getRestakeSettings(ctx.chat!.id, w.address)?.lockDays !== lockDays) {
      opts.store.setRestakeLock(ctx.chat!.id, w.address, lockDays);
      opts.log?.(`chat ${ctx.chat!.id}: restake lock for ${w.address} set to ${lockDays} days`);
    }
    const r = await auto.setup(ctx.chat!.id, w.address, grantDays);
    const edited = await ctx.editMessageText(r.text, { ...html, reply_markup: autoKeyboard(r, true) }).then(() => true, () => false);
    if (!edited) await sendAutoReply(bot, ctx.chat!.id, r);
  });

  // ac:<address>: what Auto mode still needs (budget, gas) before it can run.
  bot.callbackQuery(/^ac:([0-9a-f]{40})$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const w = watchFor(ctx.chat!.id, ctx.match[1]!);
    const auto = opts.restake?.auto;
    if (!w || !auto) return;
    await ctx.replyWithChatAction("typing");
    await sendAutoReply(bot, ctx.chat!.id, await auto.checklist(ctx.chat!.id, w.address));
  });

  // hk: explains why Auto mode uses a helper key and not the wallet itself.
  bot.callbackQuery("hk", async (ctx) => {
    await ctx.answerCallbackQuery();
    await ctx.reply(HELPER_KEY_EXPLAINED, html);
  });

  bot.catch((err) => opts.log?.(`bot error: ${err.message}`));
  return bot;
}

export async function registerCommands(bot: Bot): Promise<void> {
  await bot.api.setMyCommands(COMMANDS);
}
