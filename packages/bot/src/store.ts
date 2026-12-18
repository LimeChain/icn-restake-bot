/**
 * SQLite store: chats (users and their settings), watched addresses, the last snapshot per
 * address, alert state, and an action log (used from Phase 2 on).
 *
 * Uses Node's built-in `node:sqlite`, so there is no native module to build.
 */
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { fromJson, toJson, type Delegation, type HelperGroups, type WalletSnapshot } from "@icn-agent-toolkit/core";

export type DigestFrequency = "daily" | "weekly" | "off";
export type ScheduleFrequency = DigestFrequency | "monthly";
export const SCHEDULE_FREQUENCIES: readonly ScheduleFrequency[] = ["off", "daily", "weekly", "monthly"];

export interface ChatSettings {
  chatId: number;
  claimableThreshold: bigint;
  digest: DigestFrequency;
  /** UTC hour (0–23) when the digest is sent. Weekly digests go out on Mondays. */
  digestHour: number;
  lastDigestAt: number;
  paused: boolean;
}

export interface Watch {
  chatId: number;
  address: string;
  label: string | null;
}

/** Default alert threshold: 100 ICNT. */
export const DEFAULT_THRESHOLD = 100n * 10n ** 18n;
export const MAX_WATCHES_PER_CHAT = 20;

const MIGRATIONS = [
  `CREATE TABLE chats (
     chat_id INTEGER PRIMARY KEY,
     created_at INTEGER NOT NULL,
     claimable_threshold TEXT NOT NULL,
     digest TEXT NOT NULL DEFAULT 'weekly' CHECK (digest IN ('daily', 'weekly', 'off')),
     digest_hour INTEGER NOT NULL DEFAULT 8 CHECK (digest_hour BETWEEN 0 AND 23),
     last_digest_at INTEGER NOT NULL DEFAULT 0,
     paused INTEGER NOT NULL DEFAULT 0,
     restake_mode TEXT NOT NULL DEFAULT 'approve' CHECK (restake_mode IN ('approve', 'auto'))
   );
   CREATE TABLE watched (
     chat_id INTEGER NOT NULL REFERENCES chats (chat_id) ON DELETE CASCADE,
     address TEXT NOT NULL,
     label TEXT,
     added_at INTEGER NOT NULL,
     notified TEXT NOT NULL DEFAULT '[]',
     PRIMARY KEY (chat_id, address)
   );
   CREATE TABLE snapshots (
     address TEXT PRIMARY KEY,
     block_number INTEGER NOT NULL,
     taken_at INTEGER NOT NULL,
     data TEXT NOT NULL
   );
   CREATE TABLE action_log (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     chat_id INTEGER,
     address TEXT,
     kind TEXT NOT NULL,
     detail TEXT,
     tx_hash TEXT,
     created_at INTEGER NOT NULL
   );`,
  // 2: Phase 2, Approve mode. Restake settings per watched address, and requests to sign.
  `ALTER TABLE watched ADD COLUMN restake_node TEXT;
   ALTER TABLE watched ADD COLUMN restake_lock_days INTEGER;
   ALTER TABLE watched ADD COLUMN restake_min TEXT NOT NULL DEFAULT '0';
   CREATE TABLE sign_requests (
     id TEXT PRIMARY KEY,
     chat_id INTEGER NOT NULL,
     address TEXT NOT NULL,
     summary TEXT NOT NULL,
     calls TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     expires_at INTEGER NOT NULL,
     status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'sent', 'done', 'failed')),
     tx_hashes TEXT
   );`,
  // 3: Scheduled restakes (MetaMask-compatible Auto mode): the bot prepares a restake on a
  // schedule and the user signs it with one tap.
  `ALTER TABLE watched ADD COLUMN auto_frequency TEXT NOT NULL DEFAULT 'off' CHECK (auto_frequency IN ('off', 'daily', 'weekly'));
   ALTER TABLE watched ADD COLUMN auto_hour INTEGER NOT NULL DEFAULT 8 CHECK (auto_hour BETWEEN 0 AND 23);
   ALTER TABLE watched ADD COLUMN auto_last_at INTEGER NOT NULL DEFAULT 0;`,
  // 4: Monthly scheduled restakes. SQLite can't change a CHECK, so the column is replaced.
  `ALTER TABLE watched ADD COLUMN auto_schedule TEXT NOT NULL DEFAULT 'off' CHECK (auto_schedule IN ('off', 'daily', 'weekly', 'monthly'));
   UPDATE watched SET auto_schedule = auto_frequency;
   ALTER TABLE watched DROP COLUMN auto_frequency;`,
  // 5: Fully automatic restakes. A grant is the permission (delegation) the wallet signs once for
  // this bot's helper key. Sign requests now also carry the setup and revoke steps.
  `CREATE TABLE auto_grants (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     chat_id INTEGER NOT NULL,
     address TEXT NOT NULL,
     helper TEXT NOT NULL,
     node_ids TEXT NOT NULL,
     lock_days INTEGER NOT NULL,
     valid_until INTEGER NOT NULL,
     budget TEXT NOT NULL,
     delegation TEXT NOT NULL,
     groups_json TEXT NOT NULL,
     status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'revoked')),
     created_at INTEGER NOT NULL,
     signed_at INTEGER
   );
   ALTER TABLE sign_requests ADD COLUMN kind TEXT NOT NULL DEFAULT 'restake' CHECK (kind IN ('restake', 'grant', 'revoke'));
   ALTER TABLE sign_requests ADD COLUMN grant_id INTEGER;`,
  // Restakes take turns between the chosen nodes (one node per run) unless set to split.
  `ALTER TABLE watched ADD COLUMN restake_rotate INTEGER NOT NULL DEFAULT 1;
   ALTER TABLE watched ADD COLUMN restake_run INTEGER NOT NULL DEFAULT 0;`,
  // Gas each Auto mode restake really used, so the gas checks follow real runs.
  `ALTER TABLE action_log ADD COLUMN gas_used INTEGER;`,
  // /auto budget links get their own kind, so a budget change isn't counted as a restake. SQLite
  // can't change a CHECK, so the table is rebuilt.
  `CREATE TABLE sign_requests_new (
     id TEXT PRIMARY KEY,
     chat_id INTEGER NOT NULL,
     address TEXT NOT NULL,
     summary TEXT NOT NULL,
     calls TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     expires_at INTEGER NOT NULL,
     status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'sent', 'done', 'failed')),
     tx_hashes TEXT,
     kind TEXT NOT NULL DEFAULT 'restake' CHECK (kind IN ('restake', 'grant', 'revoke', 'budget')),
     grant_id INTEGER
   );
   INSERT INTO sign_requests_new (id, chat_id, address, summary, calls, created_at, expires_at, status, tx_hashes, kind, grant_id)
     SELECT id, chat_id, address, summary, calls, created_at, expires_at, status, tx_hashes,
       CASE WHEN kind = 'restake' AND summary LIKE 'Set the Auto mode ICNT budget%' THEN 'budget' ELSE kind END, grant_id
     FROM sign_requests;
   DROP TABLE sign_requests;
   ALTER TABLE sign_requests_new RENAME TO sign_requests;`,
  // 9: Auto mode sends, written before they go out, so a restart or a slow receipt can't lose one.
  // raw is the signed transaction, kept so a dropped one can be sent again unchanged.
  `CREATE TABLE pending_auto (
     address TEXT PRIMARY KEY COLLATE NOCASE,
     chat_id INTEGER NOT NULL,
     hash TEXT NOT NULL UNIQUE,
     raw TEXT NOT NULL,
     helper TEXT NOT NULL,
     nonce INTEGER NOT NULL,
     grant_id INTEGER NOT NULL,
     nodes TEXT NOT NULL,
     created_at INTEGER NOT NULL
   );`,
];

export interface PendingAuto {
  address: string;
  chatId: number;
  hash: `0x${string}`;
  raw: `0x${string}`;
  helper: `0x${string}`;
  nonce: number;
  grantId: number;
  nodes: bigint[];
  createdAt: number;
}

interface ChatRow {
  chat_id: number;
  claimable_threshold: string;
  digest: DigestFrequency;
  digest_hour: number;
  last_digest_at: number;
  paused: number;
}

const toChat = (r: ChatRow): ChatSettings => ({
  chatId: Number(r.chat_id),
  claimableThreshold: BigInt(r.claimable_threshold),
  digest: r.digest,
  digestHour: Number(r.digest_hour),
  lastDigestAt: Number(r.last_digest_at),
  paused: r.paused === 1,
});

const nowSeconds = () => Math.floor(Date.now() / 1000);

export class Store {
  private readonly db: DatabaseSync;

  /** Opens (and if needed creates and migrates) the database. Use ":memory:" in tests. */
  constructor(file: string) {
    if (file !== ":memory:") mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;");
    const { user_version: version } = this.db.prepare("PRAGMA user_version").get() as { user_version: number };
    for (let v = version; v < MIGRATIONS.length; v++) {
      this.db.exec("BEGIN");
      this.db.exec(MIGRATIONS[v]!);
      this.db.exec(`PRAGMA user_version = ${v + 1}`);
      this.db.exec("COMMIT");
    }
  }

  close(): void {
    this.db.close();
  }

  ensureChat(chatId: number): ChatSettings {
    this.db
      .prepare("INSERT OR IGNORE INTO chats (chat_id, created_at, claimable_threshold, last_digest_at) VALUES (?, ?, ?, ?)")
      .run(chatId, nowSeconds(), DEFAULT_THRESHOLD.toString(), nowSeconds()); // first digest at the next slot
    return this.getChat(chatId)!;
  }

  getChat(chatId: number): ChatSettings | undefined {
    const row = this.db.prepare("SELECT * FROM chats WHERE chat_id = ?").get(chatId) as ChatRow | undefined;
    return row && toChat(row);
  }

  listChats(): ChatSettings[] {
    return (this.db.prepare("SELECT * FROM chats").all() as unknown as ChatRow[]).map(toChat);
  }

  setThreshold(chatId: number, wei: bigint): void {
    this.db.prepare("UPDATE chats SET claimable_threshold = ? WHERE chat_id = ?").run(wei.toString(), chatId);
  }

  setDigest(chatId: number, digest: DigestFrequency, hour?: number): void {
    if (hour === undefined) this.db.prepare("UPDATE chats SET digest = ? WHERE chat_id = ?").run(digest, chatId);
    else this.db.prepare("UPDATE chats SET digest = ?, digest_hour = ? WHERE chat_id = ?").run(digest, hour, chatId);
  }

  markDigestSent(chatId: number, at: number): void {
    this.db.prepare("UPDATE chats SET last_digest_at = ? WHERE chat_id = ?").run(at, chatId);
  }

  setPaused(chatId: number, paused: boolean): void {
    this.db.prepare("UPDATE chats SET paused = ? WHERE chat_id = ?").run(paused ? 1 : 0, chatId);
  }

  /** Adds or relabels a watched address. Returns false when the chat is at its limit. */
  addWatch(chatId: number, address: string, label: string | null): boolean {
    const exists = this.db.prepare("SELECT 1 FROM watched WHERE chat_id = ? AND address = ?").get(chatId, address);
    if (exists) {
      this.db.prepare("UPDATE watched SET label = ? WHERE chat_id = ? AND address = ?").run(label, chatId, address);
      return true;
    }
    const { count } = this.db.prepare("SELECT COUNT(*) AS count FROM watched WHERE chat_id = ?").get(chatId) as { count: number };
    if (count >= MAX_WATCHES_PER_CHAT) return false;
    this.db.prepare("INSERT INTO watched (chat_id, address, label, added_at) VALUES (?, ?, ?, ?)").run(chatId, address, label, nowSeconds());
    return true;
  }

  /** Removes by address or label (case-insensitive). Returns the removed row, if any. */
  removeWatch(chatId: number, addressOrLabel: string): Watch | undefined {
    const match = this.findWatch(chatId, addressOrLabel);
    if (match) this.db.prepare("DELETE FROM watched WHERE chat_id = ? AND address = ?").run(chatId, match.address);
    return match;
  }

  findWatch(chatId: number, addressOrLabel: string): Watch | undefined {
    return this.listWatches(chatId).find(
      (w) => w.address.toLowerCase() === addressOrLabel.toLowerCase() || w.label?.toLowerCase() === addressOrLabel.toLowerCase(),
    );
  }

  listWatches(chatId: number): Watch[] {
    return (this.db.prepare("SELECT chat_id, address, label FROM watched WHERE chat_id = ? ORDER BY added_at").all(chatId) as unknown as {
      chat_id: number; address: string; label: string | null;
    }[]).map((r) => ({ chatId: Number(r.chat_id), address: r.address, label: r.label }));
  }

  /** Every address any chat watches, once. */
  watchedAddresses(): string[] {
    return (this.db.prepare("SELECT DISTINCT address FROM watched").all() as unknown as { address: string }[]).map((r) => r.address);
  }

  watchersOf(address: string): (Watch & { settings: ChatSettings })[] {
    const rows = this.db
      .prepare("SELECT w.chat_id, w.address, w.label, c.* FROM watched w JOIN chats c ON c.chat_id = w.chat_id WHERE w.address = ?")
      .all(address) as unknown as (ChatRow & { address: string; label: string | null })[];
    return rows.map((r) => ({ chatId: Number(r.chat_id), address: r.address, label: r.label, settings: toChat(r) }));
  }

  getNotified(chatId: number, address: string): Set<string> {
    const row = this.db.prepare("SELECT notified FROM watched WHERE chat_id = ? AND address = ?").get(chatId, address) as { notified: string } | undefined;
    return new Set(row ? (JSON.parse(row.notified) as string[]) : []);
  }

  setNotified(chatId: number, address: string, keys: Set<string>): void {
    this.db.prepare("UPDATE watched SET notified = ? WHERE chat_id = ? AND address = ?").run(JSON.stringify([...keys]), chatId, address);
  }

  getSnapshot(address: string): WalletSnapshot | undefined {
    const row = this.db.prepare("SELECT data FROM snapshots WHERE address = ?").get(address) as { data: string } | undefined;
    return row && fromJson<WalletSnapshot>(row.data);
  }

  putSnapshot(s: WalletSnapshot): void {
    this.db
      .prepare("INSERT INTO snapshots (address, block_number, taken_at, data) VALUES (?, ?, ?, ?) ON CONFLICT (address) DO UPDATE SET block_number = excluded.block_number, taken_at = excluded.taken_at, data = excluded.data")
      .run(s.address, Number(s.protocol.blockNumber), s.protocol.timestamp, toJson(s));
  }

  /** Drops snapshots of addresses nobody watches any more. */
  pruneSnapshots(): void {
    this.db.exec("DELETE FROM snapshots WHERE address NOT IN (SELECT DISTINCT address FROM watched)");
  }

  getRestakeSettings(chatId: number, address: string): RestakeSettingsRow | undefined {
    const row = this.db
      .prepare("SELECT restake_node, restake_lock_days, restake_min, restake_rotate, restake_run FROM watched WHERE chat_id = ? AND address = ?")
      .get(chatId, address) as { restake_node: string | null; restake_lock_days: number | null; restake_min: string; restake_rotate: number; restake_run: number } | undefined;
    const targets = parseTargets(row?.restake_node ?? "");
    if (!row || targets.length === 0) return undefined;
    return {
      targets, lockDays: Number(row.restake_lock_days ?? 0), minAmount: BigInt(row.restake_min),
      rotate: row.restake_rotate === 1, run: Number(row.restake_run),
    };
  }

  /** Take turns between the nodes (one node per restake) or split every restake across them. */
  setRestakeRotate(chatId: number, address: string, rotate: boolean): void {
    this.db.prepare("UPDATE watched SET restake_rotate = ? WHERE chat_id = ? AND lower(address) = lower(?)").run(rotate ? 1 : 0, chatId, address);
  }

  /** Counts a finished restake, so the next one goes to the next node in turn. */
  countRestake(chatId: number, address: string): void {
    this.db.prepare("UPDATE watched SET restake_run = restake_run + 1 WHERE chat_id = ? AND lower(address) = lower(?)").run(chatId, address);
  }

  /**
   * Saves the nodes to restake on, as "id:weight,id:weight". Changing them clears the lock, so the
   * user picks the lock again. An empty list clears the restake settings.
   */
  setRestakeTargets(chatId: number, address: string, targets: { nodeId: bigint; weight: number }[]): void {
    const text = targets.map((t) => `${t.nodeId}:${t.weight}`).join(",") || null;
    this.db.prepare("UPDATE watched SET restake_node = ?, restake_lock_days = NULL WHERE chat_id = ? AND address = ?").run(text, chatId, address);
  }

  setRestakeLock(chatId: number, address: string, lockDays: number): void {
    this.db.prepare("UPDATE watched SET restake_lock_days = ? WHERE chat_id = ? AND address = ?").run(lockDays, chatId, address);
  }

  setRestakeMin(chatId: number, address: string, minAmount: bigint): void {
    this.db.prepare("UPDATE watched SET restake_min = ? WHERE chat_id = ? AND address = ?").run(minAmount.toString(), chatId, address);
  }

  getSchedule(chatId: number, address: string): RestakeSchedule | undefined {
    const row = this.db
      .prepare("SELECT auto_schedule, auto_hour, auto_last_at FROM watched WHERE chat_id = ? AND address = ?")
      .get(chatId, address) as { auto_schedule: ScheduleFrequency; auto_hour: number; auto_last_at: number } | undefined;
    return row && { frequency: row.auto_schedule, hour: Number(row.auto_hour), lastRunAt: Number(row.auto_last_at) };
  }

  /**
   * Turns scheduled restakes on or off for one address. Turning them on counts the current slot as
   * done, so the first one comes at the next slot instead of right away.
   */
  setSchedule(chatId: number, address: string, frequency: ScheduleFrequency, hour?: number, now = nowSeconds()): void {
    this.db
      .prepare("UPDATE watched SET auto_schedule = ?, auto_hour = COALESCE(?, auto_hour), auto_last_at = ? WHERE chat_id = ? AND address = ?")
      .run(frequency, hour ?? null, now, chatId, address);
  }

  markScheduledRun(chatId: number, address: string, at: number): void {
    this.db.prepare("UPDATE watched SET auto_last_at = ? WHERE chat_id = ? AND address = ?").run(at, chatId, address);
  }

  /** Every address with scheduled restakes on, with its chat's pause switch. */
  scheduledRestakes(): (Watch & RestakeSchedule & { paused: boolean })[] {
    const rows = this.db
      .prepare(`SELECT w.chat_id, w.address, w.label, w.auto_schedule, w.auto_hour, w.auto_last_at, c.paused
                FROM watched w JOIN chats c ON c.chat_id = w.chat_id WHERE w.auto_schedule != 'off'`)
      .all() as unknown as { chat_id: number; address: string; label: string | null; auto_schedule: ScheduleFrequency; auto_hour: number; auto_last_at: number; paused: number }[];
    return rows.map((r) => ({
      chatId: Number(r.chat_id), address: r.address, label: r.label,
      frequency: r.auto_schedule, hour: Number(r.auto_hour), lastRunAt: Number(r.auto_last_at), paused: r.paused === 1,
    }));
  }

  /** True while a restake for this address is still waiting for the user's signature. */
  hasOpenSignRequest(chatId: number, address: string, now = nowSeconds()): boolean {
    return !!this.db
      .prepare("SELECT 1 FROM sign_requests WHERE chat_id = ? AND lower(address) = lower(?) AND kind = 'restake' AND status IN ('open', 'sent') AND expires_at > ? LIMIT 1")
      .get(chatId, address, now);
  }

  createSignRequest(r: Omit<SignRequest, "status" | "txHashes" | "kind" | "grantId"> & { kind?: SignRequestKind; grantId?: number | null }): void {
    this.db
      .prepare("INSERT INTO sign_requests (id, chat_id, address, summary, calls, created_at, expires_at, kind, grant_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(r.id, r.chatId, r.address, r.summary, JSON.stringify(r.calls), r.createdAt, r.expiresAt, r.kind ?? "restake", r.grantId ?? null);
  }

  getSignRequest(id: string): SignRequest | undefined {
    const row = this.db.prepare("SELECT * FROM sign_requests WHERE id = ?").get(id) as {
      id: string; chat_id: number; address: string; summary: string; calls: string; created_at: number; expires_at: number;
      status: SignRequestStatus; tx_hashes: string | null; kind: SignRequestKind; grant_id: number | null;
    } | undefined;
    if (!row) return undefined;
    return {
      id: row.id, chatId: Number(row.chat_id), address: row.address, summary: row.summary,
      calls: JSON.parse(row.calls) as StoredCall[], createdAt: Number(row.created_at), expiresAt: Number(row.expires_at),
      status: row.status, txHashes: row.tx_hashes ? (JSON.parse(row.tx_hashes) as string[]) : [],
      kind: row.kind, grantId: row.grant_id === null ? null : Number(row.grant_id),
    };
  }

  /** Moves a request on. Only open → sent → done|failed is allowed; returns false otherwise. */
  /** Whether another sign request already reported this transaction hash. */
  txHashUsedElsewhere(hash: string, requestId: string): boolean {
    const row = this.db
      .prepare("SELECT 1 FROM sign_requests WHERE id <> ? AND tx_hashes IS NOT NULL AND instr(lower(tx_hashes), lower(?)) > 0 LIMIT 1")
      .get(requestId, hash);
    return row !== undefined;
  }

  /** Withdraws a link nobody received (the message to Telegram failed), so the next poll can retry. */
  withdrawSignRequest(id: string): void {
    this.db.prepare("UPDATE sign_requests SET status = 'failed' WHERE id = ? AND status = 'open'").run(id);
  }

  // --- Auto mode sends waiting for a receipt ----------------------------------------------------

  pendingAuto(): PendingAuto[] {
    const rows = this.db.prepare("SELECT * FROM pending_auto ORDER BY created_at").all() as unknown as {
      address: string; chat_id: number; hash: `0x${string}`; raw: `0x${string}`; helper: `0x${string}`;
      nonce: number; grant_id: number; nodes: string; created_at: number }[];
    return rows.map((r) => ({
      address: r.address, chatId: Number(r.chat_id), hash: r.hash, raw: r.raw, helper: r.helper, nonce: Number(r.nonce),
      grantId: Number(r.grant_id), nodes: r.nodes ? r.nodes.split(",").map(BigInt) : [], createdAt: Number(r.created_at),
    }));
  }

  pendingAutoFor(address: string): PendingAuto | undefined {
    return this.pendingAuto().find((p) => p.address.toLowerCase() === address.toLowerCase());
  }

  /** Written before the transaction goes out. Fails if this wallet already has one waiting. */
  recordAutoSend(p: Omit<PendingAuto, "createdAt">, now = nowSeconds()): void {
    this.db
      .prepare("INSERT INTO pending_auto (address, chat_id, hash, raw, helper, nonce, grant_id, nodes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(p.address, p.chatId, p.hash, p.raw, p.helper, p.nonce, p.grantId, p.nodes.join(","), now);
  }

  /** Drops a send that never left (the network refused it before it went anywhere). */
  dropAutoSend(hash: string): void {
    this.db.prepare("DELETE FROM pending_auto WHERE hash = ?").run(hash);
  }

  /**
   * Closes a send once its outcome is known: the log entry, the node turn (only on success) and an
   * optional pause go in together. Returns false if it was already closed (by another check).
   */
  settleAutoSend(hash: string, o: { success: boolean; detail: string; gasUsed?: bigint; pause?: boolean }): boolean {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db.prepare("DELETE FROM pending_auto WHERE hash = ? RETURNING chat_id, address").get(hash) as
        { chat_id: number; address: string } | undefined;
      if (row) {
        const chatId = Number(row.chat_id);
        if (o.pause) this.setPaused(chatId, true);
        if (o.success) this.countRestake(chatId, row.address);
        this.logAction({ chatId, address: row.address, kind: o.success ? "auto-restake" : "auto-restake-failed", detail: o.detail, txHash: hash, gasUsed: o.gasUsed });
      }
      this.db.exec("COMMIT");
      return row !== undefined;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  updateSignRequest(id: string, status: Exclude<SignRequestStatus, "open">, txHashes?: string[]): boolean {
    const from = status === "sent" ? "open" : "sent";
    const res = this.db
      .prepare("UPDATE sign_requests SET status = ?, tx_hashes = COALESCE(?, tx_hashes) WHERE id = ? AND status = ?")
      .run(status, txHashes ? JSON.stringify(txHashes) : null, id, from);
    return Number(res.changes) === 1;
  }

  // --- Fully automatic restakes: grants --------------------------------------------------------

  /** Stores a grant waiting for the wallet's signature. Returns its id. */
  createGrant(g: Omit<AutoGrant, "id" | "status" | "signedAt">): number {
    const res = this.db
      .prepare(`INSERT INTO auto_grants (chat_id, address, helper, node_ids, lock_days, valid_until, budget, delegation, groups_json, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(g.chatId, g.address.toLowerCase(), g.helper.toLowerCase(), g.nodeIds.join(","), g.lockDays, g.validUntil,
        g.budget.toString(), toJson(g.delegation), JSON.stringify(g.groups), g.createdAt);
    return Number(res.lastInsertRowid);
  }

  getGrant(id: number): AutoGrant | undefined {
    const row = this.db.prepare("SELECT * FROM auto_grants WHERE id = ?").get(id) as GrantRow | undefined;
    return row && toGrant(row);
  }

  /** The newest signed grant for this chat and address that hasn't ended or been revoked. */
  /** Every active, unexpired grant, across chats. */
  activeGrants(now = nowSeconds()): AutoGrant[] {
    return (this.db
      .prepare("SELECT * FROM auto_grants WHERE status = 'active' AND valid_until > ? ORDER BY id")
      .all(now) as unknown as GrantRow[]).map(toGrant);
  }

  /** The newest grant that was in use until its end date passed (not revoked or replaced), if any. */
  endedGrant(chatId: number, address: string, now = nowSeconds()): AutoGrant | undefined {
    const row = this.db
      .prepare("SELECT * FROM auto_grants WHERE chat_id = ? AND address = ? AND status = 'active' AND valid_until <= ? ORDER BY id DESC LIMIT 1")
      .get(chatId, address.toLowerCase(), now) as GrantRow | undefined;
    return row && toGrant(row);
  }

  activeGrant(chatId: number, address: string, now = nowSeconds()): AutoGrant | undefined {
    const row = this.db
      .prepare("SELECT * FROM auto_grants WHERE chat_id = ? AND address = ? AND status = 'active' AND valid_until > ? ORDER BY id DESC LIMIT 1")
      .get(chatId, address.toLowerCase(), now) as GrantRow | undefined;
    return row && toGrant(row);
  }

  /**
   * Stores the wallet's signature and makes a pending grant active. Earlier grants for the same
   * chat and address stop being used. Returns false if the grant wasn't pending.
   */
  activateGrant(id: number, signature: string, at = nowSeconds()): boolean {
    const g = this.getGrant(id);
    if (!g || g.status !== "pending") return false;
    this.db.exec("BEGIN");
    try {
      this.db.prepare("UPDATE auto_grants SET status = 'revoked' WHERE chat_id = ? AND address = ? AND status = 'active'").run(g.chatId, g.address);
      this.db
        .prepare("UPDATE auto_grants SET status = 'active', signed_at = ?, delegation = ? WHERE id = ?")
        .run(at, toJson({ ...g.delegation, signature }), id);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return true;
  }

  /** Stops using every signed grant for this chat and address. Returns the ones that were active. */
  revokeGrants(chatId: number, address: string): AutoGrant[] {
    const rows = this.db
      .prepare("SELECT * FROM auto_grants WHERE chat_id = ? AND address = ? AND status = 'active'")
      .all(chatId, address.toLowerCase()) as unknown as GrantRow[];
    this.db.prepare("UPDATE auto_grants SET status = 'revoked' WHERE chat_id = ? AND address = ? AND status = 'active'").run(chatId, address.toLowerCase());
    return rows.map(toGrant);
  }

  /** Every grant the wallet signed for this chat (active or since stopped), newest first. */
  signedGrants(chatId: number, address: string): AutoGrant[] {
    return (this.db
      .prepare("SELECT * FROM auto_grants WHERE chat_id = ? AND address = ? AND signed_at IS NOT NULL ORDER BY id DESC")
      .all(chatId, address.toLowerCase()) as unknown as GrantRow[]).map(toGrant);
  }

  /** The amount of this chat's newest /auto budget link for an address, or undefined. */
  latestBudgetAmount(chatId: number, address: string): bigint | undefined {
    const row = this.db
      .prepare("SELECT calls FROM sign_requests WHERE chat_id = ? AND lower(address) = lower(?) AND kind = 'budget' ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get(chatId, address) as { calls: string } | undefined;
    const data = row ? (JSON.parse(row.calls) as { data?: string }[])[0]?.data : undefined;
    return data && /^0x095ea7b3[0-9a-fA-F]{128}$/.test(data) ? BigInt(`0x${data.slice(-64)}`) : undefined;
  }

  setGrantBudget(id: number, budget: bigint): void {
    this.db.prepare("UPDATE auto_grants SET budget = ? WHERE id = ?").run(budget.toString(), id);
  }

  logAction(entry: { chatId?: number; address?: string; kind: string; detail?: string; txHash?: string; gasUsed?: bigint }): void {
    this.db
      .prepare("INSERT INTO action_log (chat_id, address, kind, detail, tx_hash, created_at, gas_used) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(entry.chatId ?? null, entry.address ?? null, entry.kind, entry.detail ?? null, entry.txHash ?? null, nowSeconds(),
        entry.gasUsed === undefined ? null : Number(entry.gasUsed));
  }

  /** The most gas any Auto mode restake has used (all share the one gas account), or undefined before the first. */
  maxAutoGasUsed(): bigint | undefined {
    const row = this.db.prepare("SELECT MAX(gas_used) AS g FROM action_log WHERE kind = 'auto-restake'").get() as { g: number | null };
    return row.g === null ? undefined : BigInt(row.g);
  }
}

/** Reads "id:weight,id:weight"; a bare "id" (the first format) has weight 1. */
export function parseTargets(text: string): { nodeId: bigint; weight: number }[] {
  if (!text) return [];
  return text.split(",").map((part) => {
    const [id, weight] = part.split(":");
    return { nodeId: BigInt(id!), weight: weight === undefined ? 1 : Number(weight) };
  });
}

export interface RestakeSchedule {
  frequency: ScheduleFrequency;
  /** UTC hour of the run. Weekly runs are on Mondays, like the digest; monthly on the 1st. */
  hour: number;
  lastRunAt: number;
}

/** Days between scheduled runs (a month counts as 30), or 0 when off. */
export function scheduleDays(f: ScheduleFrequency): number {
  return { off: 0, daily: 1, weekly: 7, monthly: 30 }[f];
}

/** Unix time of the next scheduled run after `now`, or undefined when off. */
export function nextScheduledRun(s: Pick<RestakeSchedule, "frequency" | "hour">, now: number): number | undefined {
  const d = new Date(now * 1000);
  const at = (y: number, m: number, day: number) => Date.UTC(y, m, day, s.hour) / 1000;
  const [y, m, day] = [d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()];
  switch (s.frequency) {
    case "off": return undefined;
    case "daily": return now < at(y, m, day) ? at(y, m, day) : at(y, m, day + 1);
    case "weekly": {
      const monday = at(y, m, day - ((d.getUTCDay() + 6) % 7));
      return now < monday ? monday : monday + 7 * 86_400;
    }
    case "monthly": return now < at(y, m, 1) ? at(y, m, 1) : at(y, m + 1, 1);
  }
}

/** True when a scheduled restake is due at `now`. Same slots as the digest (see isDigestDue); monthly on the 1st. */
export function isScheduledRestakeDue(s: RestakeSchedule, now: number): boolean {
  if (s.frequency === "monthly") {
    const d = new Date(now * 1000);
    const slot = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1, s.hour) / 1000;
    return now >= slot && s.lastRunAt < slot;
  }
  return isDigestDue({ chatId: 0, claimableThreshold: 0n, paused: false, digest: s.frequency, digestHour: s.hour, lastDigestAt: s.lastRunAt }, now);
}

export interface RestakeSettingsRow {
  targets: { nodeId: bigint; weight: number }[];
  /** 0 while the user has chosen a node but not yet a lock. */
  lockDays: number;
  minAmount: bigint;
  /** True: each restake goes on one node, taking turns. False: each restake is split across them. */
  rotate: boolean;
  /** Restakes finished so far; picks whose turn it is. */
  run: number;
}

export interface StoredCall {
  to: string;
  data: string;
  label: string;
}

export type SignRequestStatus = "open" | "sent" | "done" | "failed";
/** restake: a restake to sign; grant: Auto mode setup; revoke: turning Auto mode off on chain. */
export type SignRequestKind = "restake" | "grant" | "revoke" | "budget";

/** The permission a wallet signs once so this bot's helper key can restake for it. */
export interface AutoGrant {
  id: number;
  chatId: number;
  /** The staker's wallet, lower case. */
  address: string;
  /** The helper key's address, lower case. */
  helper: string;
  nodeIds: bigint[];
  lockDays: number;
  validUntil: number;
  /** ICNT allowance the user was asked to set for Auto mode (what the helper may stake from the wallet). */
  budget: bigint;
  /** Signature is "0x" until the wallet signs. */
  delegation: Delegation;
  groups: HelperGroups;
  status: "pending" | "active" | "revoked";
  createdAt: number;
  signedAt: number | null;
}

interface GrantRow {
  id: number; chat_id: number; address: string; helper: string; node_ids: string; lock_days: number; valid_until: number;
  budget: string; delegation: string; groups_json: string; status: AutoGrant["status"]; created_at: number; signed_at: number | null;
}

const toGrant = (r: GrantRow): AutoGrant => ({
  id: Number(r.id), chatId: Number(r.chat_id), address: r.address, helper: r.helper,
  nodeIds: r.node_ids.split(",").map((x) => BigInt(x)), lockDays: Number(r.lock_days), validUntil: Number(r.valid_until),
  budget: BigInt(r.budget), delegation: fromJson<Delegation>(r.delegation), groups: JSON.parse(r.groups_json) as HelperGroups,
  status: r.status, createdAt: Number(r.created_at), signedAt: r.signed_at === null ? null : Number(r.signed_at),
});

export interface SignRequest {
  id: string;
  chatId: number;
  address: string;
  summary: string;
  calls: StoredCall[];
  createdAt: number;
  expiresAt: number;
  status: SignRequestStatus;
  txHashes: string[];
  kind: SignRequestKind;
  /** For kind "grant": the grant the wallet signs. */
  grantId: number | null;
}

/**
 * True when this chat's digest should go out at `now` (unix seconds) and hasn't yet. A digest
 * missed for a whole day (bot down) is skipped rather than sent late the next day.
 */
export function isDigestDue(chat: ChatSettings, now: number): boolean {
  if (chat.digest === "off") return false;
  const d = new Date(now * 1000);
  const slot = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), chat.digestHour) / 1000;
  if (chat.digest === "weekly") {
    const daysSinceMonday = (d.getUTCDay() + 6) % 7;
    const mondaySlot = slot - daysSinceMonday * 86_400;
    return now >= mondaySlot && chat.lastDigestAt < mondaySlot;
  }
  return now >= slot && chat.lastDigestAt < slot;
}
