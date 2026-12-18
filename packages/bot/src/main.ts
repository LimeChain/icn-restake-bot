/**
 * Starts the Telegram bot and the monitor loop. Read-only: needs a bot token and (ideally) an RPC
 * URL, never a wallet key.
 *
 * Environment (see .env.example):
 *   TELEGRAM_BOT_TOKEN      required
 *   BASE_RPC_URL            recommended; falls back to the public Base RPC
 *   DATABASE_PATH           default ./data/icn-toolkit.sqlite
 *   POLL_INTERVAL_MINUTES   default 15
 *   ALLOWED_CHAT_IDS        comma-separated chat ids; empty = anyone can talk to the bot, so restaking, Auto
 *                           mode and the signing page stay off until it is set
 *   SIGN_PORT               default 8787; the signing page on http://127.0.0.1:<port>
 *   HELPER_KEY_PATH         default ./data/helper.key; Auto mode's helper key, created on the first
 *                           /auto setup (file mode 600). It can only claim and restake within the
 *                           permission a wallet signs; it never holds the wallet's key.
 */
import { GrammyError } from "grammy";
import { createIcnClient, readWalletSnapshot } from "@icn-agent-toolkit/core";
import { AutoService } from "./auto-service.ts";
import { ensureHelper, loadHelper } from "./full-auto.ts";
import { createBot, registerCommands, sendSignProposal } from "./bot.ts";
import { escapeHtml } from "./messages.ts";
import { runCycle } from "./monitor.ts";
import { RestakeService, renderDone, scheduledHeading } from "./restake.ts";
import { inspect } from "node:util";
import { chmodSync, existsSync, fchmodSync, fstatSync, statSync } from "node:fs";
import path from "node:path";
import { runScheduledRestakes, type LinkRetry } from "./schedule.ts";
import { startSignServer } from "./sign-server.ts";
import { helperTransactions, rawSender } from "./helper-transaction.ts";
import { Store } from "./store.ts";

// Error messages can carry the bot token (in Telegram API URLs) or an RPC key; never log them.
const secrets = [process.env.TELEGRAM_BOT_TOKEN, process.env.BASE_RPC_URL]
  .map((s) => s?.trim() ?? "").filter((s) => s.length >= 8);
const redact = (text: string) => secrets.reduce((t, s) => t.split(s).join("<redacted>"), text);
const errorText = (err: unknown) => redact(err instanceof Error ? (err.stack ?? err.message) : inspect(err, { depth: 4 }));
const log = (message: string) => console.log(`${new Date().toISOString()} ${redact(message)}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function config() {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  if (!token) {
    console.error("TELEGRAM_BOT_TOKEN is not set. Create a bot with @BotFather and put the token in .env (never in the repo).");
    process.exit(1);
  }
  const minutes = Number(process.env.POLL_INTERVAL_MINUTES || 15);
  if (!Number.isFinite(minutes) || minutes < 1) {
    console.error("POLL_INTERVAL_MINUTES must be a number of minutes, 1 or more.");
    process.exit(1);
  }
  const allowed = (process.env.ALLOWED_CHAT_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean).map(Number);
  if (allowed.some((id) => !Number.isSafeInteger(id))) {
    console.error("ALLOWED_CHAT_IDS must be a comma-separated list of numeric chat ids.");
    process.exit(1);
  }
  const signPort = Number(process.env.SIGN_PORT || 8787);
  if (!Number.isInteger(signPort) || signPort < 1024 || signPort > 65535) {
    console.error("SIGN_PORT must be a port number from 1024 to 65535.");
    process.exit(1);
  }
  if (!process.env.BASE_RPC_URL) log("BASE_RPC_URL is not set; using the public Base RPC, which is rate-limited.");
  return {
    token,
    rpcUrl: process.env.BASE_RPC_URL,
    databasePath: process.env.DATABASE_PATH || "./data/icn-toolkit.sqlite",
    pollMs: minutes * 60_000,
    allowedChatIds: new Set(allowed),
    signPort,
    helperKeyPath: process.env.HELPER_KEY_PATH || "./data/helper.key",
  };
}

/**
 * Files the bot creates are readable only by this account (the database holds open sign links and
 * signed permissions; the helper key file is mode 600 anyway). Older files, and .env with the bot
 * token, are tightened if other accounts on this computer could read them.
 */
function protectFiles(cfg: { databasePath: string; helperKeyPath: string }): void {
  process.umask(0o077);
  // The log, whatever it is called, when the output goes to a file.
  try {
    if (fstatSync(1).isFile() && (fstatSync(1).mode & 0o077) !== 0) fchmodSync(1, 0o600);
  } catch { /* not a file, or not ours */ }
  const db = cfg.databasePath;
  const files = [".env", db, `${db}-wal`, `${db}-shm`, cfg.helperKeyPath, "bot.log"];
  // Only folders inside this project (the default ./data): a path like ~/icn.sqlite must not
  // make the bot change the home folder. Others are only reported.
  const inside = (d: string) => { const r = path.relative(process.cwd(), path.resolve(d)); return r !== "" && !r.startsWith("..") && !path.isAbsolute(r); };
  const allDirs = [...new Set([path.dirname(db), path.dirname(cfg.helperKeyPath)])];
  for (const d of allDirs.filter((x) => !inside(x))) {
    if (existsSync(d) && (statSync(d).mode & 0o077) !== 0) log(`${d} can be listed by other accounts on this computer; the bot's files in it are private, but consider a private folder`);
  }
  const dirs = allDirs.filter(inside);
  for (const [p, mode] of [...dirs.map((d) => [d, 0o700] as const), ...files.map((f) => [f, 0o600] as const)]) {
    try {
      if (!existsSync(p) || (statSync(p).mode & 0o077) === 0) continue;
      chmodSync(p, mode);
      log(`${p} could be read by other accounts on this computer; it is now readable only by you`);
    } catch (err) {
      log(`couldn't restrict ${p}: ${errorText(err).split("\n")[0]}. Run chmod ${mode.toString(8)} ${p}`);
    }
  }
}

async function main(): Promise<void> {
  const cfg = config();
  protectFiles(cfg);
  const store = new Store(cfg.databasePath);
  const client = createIcnClient(cfg.rpcUrl);
  const read = (address: string) => readWalletSnapshot(client, address);

  const service = new RestakeService({ store, client, read, signPort: cfg.signPort });
  // Late-bound so AutoService can message chats once the bot exists.
  let send = async (_chatId: number, _html: string, _o?: { check?: string }): Promise<void> => {};
  const auto = new AutoService({
    store, client, restake: service, signPort: cfg.signPort, log,
    helper: () => loadHelper(cfg.helperKeyPath),
    ensureHelper: () => ensureHelper(cfg.helperKeyPath),
    prepareTransaction: helperTransactions(cfg.rpcUrl),
    sendRaw: rawSender(cfg.rpcUrl),
    notify: (chatId, html, o) => send(chatId, html, o),
  });
  // Telegram keeps what was sent while the bot was off (for up to 24 hours). createBot lets only the
  // stops among it run; scheduled restakes wait until those are handled (caughtUp).
  const queued: { startedAt: number; lastQueuedUpdate?: number } = { startedAt: Math.floor(Date.now() / 1000) };
  let caughtUp = false;
  const bot = createBot({ token: cfg.token, store, read, allowedChatIds: cfg.allowedChatIds, log, queued, restake: { service, client, auto } });
  send = async (chatId: number, html: string, o?: { check?: string }) => {
    const reply_markup = o?.check
      ? { inline_keyboard: [[{ text: "🔄 Check if it's ready", callback_data: `ac:${o.check.slice(2).toLowerCase()}` }]] }
      : undefined;
    await bot.api.sendMessage(chatId, html, { parse_mode: "HTML", link_preview_options: { is_disabled: true }, reply_markup });
  };
  // Fail closed (see createBot): an open bot gets no signing page and no scheduled restakes.
  const locked = cfg.allowedChatIds.size > 0;
  if (!locked) log("ALLOWED_CHAT_IDS is empty: restaking, Auto mode and the signing page are off until you set it");
  const signServer = !locked ? undefined : startSignServer({
    store, client, port: cfg.signPort, log,
    describeSetup: (request) => auto.describeSetup(request),
    gasStatus: (request) => auto.gasStatus(request),
    onSignature: (request, signature) => auto.acceptSignature(request, signature),
    onListenError: (message) => {
      const text = [
        `⚠️ <b>The signing page couldn't start:</b> ${escapeHtml(message)}.`,
        `Don't open signing links from this bot until it's fixed: another program may answer at that address.`,
        `Stop the other program, or set a different <code>SIGN_PORT</code> in <code>.env</code>, then restart the bot. Alerts keep working meanwhile.`,
      ].join("\n");
      for (const chatId of cfg.allowedChatIds) send(chatId, text).catch((err: unknown) => log(`couldn't warn chat ${chatId}: ${err instanceof Error ? err.message : String(err)}`));
    },
    onFinished: async (request, outcome) => {
      const links = outcome.txHashes.map((h) => `<a href="https://basescan.org/tx/${h}">${h.slice(0, 10)}…</a>`).join(", ");
      if (outcome.ok && request.kind === "grant") {
        // The setup's budget step. The page hands the signature over right after it, and the
        // "Permission signed" message says what's left, so this stays quiet.
        log(`chat ${request.chatId}: Auto mode budget step confirmed for ${request.address}`);
        return;
      }
      if (outcome.ok && (request.kind === "revoke" || request.kind === "budget")) {
        // Confirm by effect: read Base, don't trust that the transaction did it.
        const text = await (request.kind === "revoke" ? auto.confirmRevoke(request) : auto.confirmBudget(request))
          .catch(() => "The transactions went through, but I couldn't read Base to confirm. Send /auto to check.");
        await send(request.chatId, `${text}\nTransaction: ${links}`);
        return;
      }
      if (outcome.ok) {
        store.countRestake(request.chatId, request.address); // next turn goes to the next node
        const nodes = await service.nodes().catch(() => []);
        await send(request.chatId, renderDone(request.summary, outcome.txHashes, outcome.stakes, new Map(nodes.map((n) => [n.id.toString(), n]))));
        return;
      }
      await send(request.chatId, `${request.kind === "restake" ? "The restake" : "That step"} didn't go through: ${escapeHtml(outcome.problem ?? "unknown problem")}.\nTransaction: ${links}`);
    },
  });

  const linkRetries = new Map<string, LinkRetry>();
  let running = false;
  const tick = async () => {
    if (running) return; // never overlap cycles
    running = true;
    try {
      if (locked) await auto.reconcile();
      const r = await runCycle({ store, read, send, log });
      if (locked) await auto.announceGas().catch((err: unknown) => log(`gas check: ${errorText(err).split("\n")[0]}`));
      if (locked) await auto.checkAllowances().catch((err: unknown) => log(`allowance check: ${errorText(err).split("\n")[0]}`));
      log(`cycle: ${r.addressesRead} read, ${r.readFailures} failed, ${r.alertsSent} alerts, ${r.digestsSent} digests`);
      const s = !locked || !caughtUp ? { due: 0, automatic: 0, prepared: 0, skipped: 0, failed: 0 } : await runScheduledRestakes({
        store, send, log, retries: linkRetries,
        propose: (chatId, address) => service.propose(chatId, address, true),
        auto: (chatId, address) => auto.run(chatId, address),
        sendProposal: (w, p) => sendSignProposal(bot, w.chatId, w.address, p, scheduledHeading(w.label ?? w.address, w.frequency)),
      });
      if (s.due > 0) log(`scheduled restakes: ${s.due} due, ${s.automatic} automatic, ${s.prepared} prepared, ${s.skipped} skipped, ${s.failed} failed`);
    } catch (err) {
      log(`cycle error: ${err instanceof Error ? err.stack : String(err)}`);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, cfg.pollMs);

  const shutdown = async () => {
    log("shutting down");
    clearInterval(timer);
    signServer?.close();
    await bot.stop();
    store.close();
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  // Telegram can be briefly unreachable; wait for it instead of crashing at start.
  for (let attempt = 1; ; attempt++) {
    try {
      await bot.init();
      break;
    } catch (err) {
      // 401 (bad or revoked token) and 404 (malformed token) won't fix themselves: stop and say so.
      if (err instanceof GrammyError && (err.error_code === 401 || err.error_code === 404)) {
        console.error(`Telegram rejected the bot token (${err.error_code}: ${err.description}). Check TELEGRAM_BOT_TOKEN in .env: get the current token from @BotFather.`);
        process.exit(1);
      }
      if (attempt >= 6) throw err;
      log(`Telegram isn't reachable yet (${errorText(err).split("\n")[0]}); trying again in 20 s`);
      await sleep(20_000);
    }
  }
  await registerCommands(bot).catch((err: unknown) => log(`couldn't update the command menu: ${errorText(err).split("\n")[0]}`));
  // What came in while the bot was off. Like bot.init above, wait for Telegram rather than skip it.
  let dropQueue = false;
  for (let attempt = 1; ; attempt++) {
    try {
      // No offset: this reads without marking anything as handled, so polling still gets it all.
      // Of a longer queue only the first 100 come back; later messages are still caught by their date.
      queued.lastQueuedUpdate = (await bot.api.getUpdates({ timeout: 0, limit: 100 })).at(-1)?.update_id;
      break;
    } catch (err) {
      if (attempt >= 6) {
        // Telegram answered bot.init but not this. Polling drops the queue; scheduled restakes still
        // wait for polling to start (below), and the log says a stop may need sending again.
        dropQueue = true;
        log(`couldn't read messages sent while the bot was off (${errorText(err).split("\n")[0]}); they're dropped, so a stop sent meanwhile must be sent again`);
        break;
      }
      await sleep(20_000);
    }
  }
  caughtUp = queued.lastQueuedUpdate === undefined && !dropQueue;
  // Scheduled restakes wait until the whole queue is handled: polling returned a batch smaller than
  // its limit (so nothing older is left), and grammY asks again only after handling that batch.
  let drained = false;
  bot.api.config.use(async (prev, method, payload, signal) => {
    if (method !== "getUpdates") return prev(method, payload, signal);
    if (!caughtUp && drained) {
      caughtUp = true;
      void tick();
    }
    const response = await prev(method, payload, signal);
    const limit = (payload as { limit?: number }).limit ?? 100;
    if (response.ok && (response.result as unknown[]).length < limit) drained = true;
    return response;
  });
  void tick();
  log(`bot starting; checking every ${cfg.pollMs / 60_000} min${cfg.allowedChatIds.size ? `, limited to ${cfg.allowedChatIds.size} chat(s)` : ""}`);
  await bot.start({ drop_pending_updates: dropQueue });
}

main().catch((err: unknown) => {
  console.error(errorText(err));
  process.exit(1);
});
