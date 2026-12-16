/**
 * One monitoring pass: refresh every watched address, send alerts to each chat watching it, then
 * send any digests that are due. Called on a timer by main.ts.
 */
import { evaluateAlerts, type WalletSnapshot } from "@icn-agent-toolkit/core";
import { renderAlerts, renderDigest } from "./messages.ts";
import { isDigestDue, type Store } from "./store.ts";

export interface MonitorDeps {
  store: Store;
  read: (address: string) => Promise<WalletSnapshot>;
  send: (chatId: number, html: string) => Promise<void>;
  now?: () => number;
  log?: (message: string) => void;
}

export interface CycleResult {
  addressesRead: number;
  readFailures: number;
  alertsSent: number;
  digestsSent: number;
}

export async function runCycle(deps: MonitorDeps): Promise<CycleResult> {
  const log = deps.log ?? (() => {});
  const result: CycleResult = { addressesRead: 0, readFailures: 0, alertsSent: 0, digestsSent: 0 };

  for (const address of deps.store.watchedAddresses()) {
    let snapshot: WalletSnapshot;
    try {
      snapshot = await deps.read(address);
      result.addressesRead++;
    } catch (err) {
      result.readFailures++;
      log(`read failed for ${address}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    const prev = deps.store.getSnapshot(address);
    for (const w of deps.store.watchersOf(address)) {
      const { alerts, notified } = evaluateAlerts(prev, snapshot, { claimableThreshold: w.settings.claimableThreshold }, deps.store.getNotified(w.chatId, address));
      if (alerts.length > 0 && !w.settings.paused) {
        try {
          await deps.send(w.chatId, renderAlerts(address, w.label, alerts));
          result.alertsSent += alerts.length;
        } catch (err) {
          log(`send failed to chat ${w.chatId}: ${err instanceof Error ? err.message : String(err)}`);
          continue; // keep the old state so the alert is retried next cycle
        }
      }
      // While paused, alerts are recorded as seen so resuming doesn't flood the chat.
      deps.store.setNotified(w.chatId, address, notified);
    }
    deps.store.putSnapshot(snapshot);
  }
  deps.store.pruneSnapshots();

  const now = deps.now?.() ?? Math.floor(Date.now() / 1000);
  for (const chat of deps.store.listChats()) {
    if (chat.paused || chat.digest === "off" || !isDigestDue(chat, now)) continue;
    const entries = deps.store.listWatches(chat.chatId).flatMap((w) => {
      const snapshot = deps.store.getSnapshot(w.address);
      return snapshot ? [{ address: w.address, label: w.label, snapshot }] : [];
    });
    try {
      await deps.send(chat.chatId, renderDigest(entries, chat.digest));
      deps.store.markDigestSent(chat.chatId, now);
      result.digestsSent++;
    } catch (err) {
      log(`digest failed for chat ${chat.chatId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return result;
}
