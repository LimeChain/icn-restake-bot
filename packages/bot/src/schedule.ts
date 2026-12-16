/**
 * Scheduled restakes: the MetaMask-compatible form of Auto mode.
 *
 * At each address's slot the bot reads the wallet, plans and simulates the restake, and sends a
 * message with a "Review and sign" link. The user signs in MetaMask, as in Approve mode. The bot
 * holds no key and sends nothing on chain itself.
 *
 * With Auto mode on (the wallet signed a permission for the bot's helper key, see full-auto.ts),
 * the run restakes on its own instead. If it can't (permission ended, nodes changed, helper out of
 * gas, a test run fails…), it sends the one-tap link as before, saying why.
 *
 * Smart skips: nothing happens while the chat is paused (/pause), when an earlier request is still
 * waiting to be signed, or when there is nothing (or less than the minimum) to restake. A run that
 * fails to read the chain is retried at the next poll.
 */
import type { AutoAttempt } from "./auto-service.ts";
import { escapeHtml } from "./messages.ts";
import type { Proposal } from "./restake.ts";
import { isScheduledRestakeDue, type RestakeSchedule, type Store, type Watch } from "./store.ts";

export interface ScheduleDeps {
  store: Store;
  /** RestakeService.propose with scheduled = true. */
  propose: (chatId: number, address: string) => Promise<Proposal>;
  /** Sends a ready restake with its Review and sign button. */
  sendProposal: (w: Watch & RestakeSchedule, p: Extract<Proposal, { kind: "sign" }>) => Promise<void>;
  send: (chatId: number, html: string) => Promise<void>;
  /** AutoService.run: restakes through the permission. Undefined result when Auto mode is off. */
  auto?: (chatId: number, address: string) => Promise<AutoAttempt | undefined>;
  now?: () => number;
  log?: (message: string) => void;
}

export interface ScheduleResult {
  due: number;
  /** Restaked on chain by Auto mode. */
  automatic: number;
  prepared: number;
  skipped: number;
  failed: number;
}

export async function runScheduledRestakes(deps: ScheduleDeps): Promise<ScheduleResult> {
  const log = deps.log ?? (() => {});
  const now = deps.now?.() ?? Math.floor(Date.now() / 1000);
  const result: ScheduleResult = { due: 0, automatic: 0, prepared: 0, skipped: 0, failed: 0 };

  for (const w of deps.store.scheduledRestakes()) {
    if (!isScheduledRestakeDue(w, now)) continue;
    result.due++;
    const done = () => deps.store.markScheduledRun(w.chatId, w.address, now);
    if (w.paused || deps.store.hasOpenSignRequest(w.chatId, w.address, now)) {
      done(); // paused, or the last one is still waiting: skip this slot
      result.skipped++;
      continue;
    }
    let attempt: AutoAttempt | undefined;
    try {
      attempt = await deps.auto?.(w.chatId, w.address);
    } catch (err) {
      result.failed++; // retried at the next poll
      log(`automatic restake for ${w.address} failed: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    if (attempt && attempt.kind !== "fallback") {
      done();
      if (attempt.kind === "quiet") {
        result.skipped++;
        continue;
      }
      // A notice (budget too low, still waiting, stopped) isn't a restake.
      if (attempt.kind === "done") result.automatic++;
      else result.skipped++;
      await deps.send(w.chatId, attempt.text).catch((err: unknown) => log(`message to chat ${w.chatId} failed: ${String(err)}`));
      continue;
    }
    const why = attempt?.kind === "fallback" ? `🤖 Auto mode couldn't restake on its own: ${attempt.reason}.` : undefined;

    let p: Proposal;
    try {
      p = await deps.propose(w.chatId, w.address);
    } catch (err) {
      result.failed++; // retried at the next poll
      log(`scheduled restake for ${w.address} failed: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    if (p.kind === "sign") {
      try {
        await deps.sendProposal(w, why ? { ...p, text: `${why} Here it is to approve in your wallet instead.\n\n${p.text}` } : p);
        done();
        result.prepared++;
      } catch (err) {
        // Nobody got the link: withdraw it and leave the slot due, so the next poll tries again.
        deps.store.withdrawSignRequest(p.requestId);
        result.failed++;
        log(`scheduled restake message to chat ${w.chatId} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      continue;
    }
    done();
    try {
      if (p.quiet && !why) {
        result.skipped++;
      } else {
        await deps.send(w.chatId, [why, `⏰ Scheduled restake for ${escapeHtml(w.label ?? w.address)} skipped: ${p.text}`].filter(Boolean).join("\n"));
        result.skipped++;
      }
    } catch (err) {
      result.failed++;
      log(`scheduled restake message to chat ${w.chatId} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return result;
}
