import { describe, expect, it } from "vitest";
import { DEFAULT_THRESHOLD, MAX_WATCHES_PER_CHAT, Store, isDigestDue, parseTargets, type ChatSettings } from "../src/store.ts";
import { makeSnapshot } from "../../core/test/fixtures.ts";

const A = "0x1111111111111111111111111111111111111111";
const B = "0x2222222222222222222222222222222222222222";

describe("Store", () => {
  it("creates chats with defaults and saves settings", () => {
    const s = new Store(":memory:");
    const chat = s.ensureChat(42);
    expect(chat.claimableThreshold).toBe(DEFAULT_THRESHOLD);
    expect(chat.digest).toBe("weekly");
    s.setThreshold(42, 5n);
    s.setDigest(42, "daily", 6);
    s.setPaused(42, true);
    expect(s.getChat(42)).toMatchObject({ claimableThreshold: 5n, digest: "daily", digestHour: 6, paused: true });
  });

  it("watches, relabels, finds by label and removes addresses", () => {
    const s = new Store(":memory:");
    s.ensureChat(1);
    s.ensureChat(2);
    expect(s.addWatch(1, A, "main")).toBe(true);
    expect(s.addWatch(1, A, "Main wallet")).toBe(true); // relabel, not a duplicate
    s.addWatch(2, A, null);
    s.addWatch(2, B, null);
    expect(s.listWatches(1)).toEqual([{ chatId: 1, address: A, label: "Main wallet" }]);
    expect(s.watchedAddresses().sort()).toEqual([A, B]);
    expect(s.watchersOf(A).map((w) => w.chatId).sort()).toEqual([1, 2]);
    expect(s.removeWatch(1, "main WALLET")?.address).toBe(A);
    expect(s.listWatches(1)).toEqual([]);
  });

  it("limits how many addresses one chat can watch", () => {
    const s = new Store(":memory:");
    s.ensureChat(1);
    for (let i = 0; i < MAX_WATCHES_PER_CHAT; i++) expect(s.addWatch(1, `0x${String(i).padStart(40, "0")}`, null)).toBe(true);
    expect(s.addWatch(1, B, null)).toBe(false);
  });

  it("stores snapshots and alert state, and prunes unwatched snapshots", () => {
    const s = new Store(":memory:");
    s.ensureChat(1);
    s.addWatch(1, A, null);
    const snap = makeSnapshot({ address: A });
    s.putSnapshot(snap);
    expect(s.getSnapshot(A)).toEqual(snap);
    s.setNotified(1, A, new Set(["x", "y"]));
    expect([...s.getNotified(1, A)].sort()).toEqual(["x", "y"]);
    s.removeWatch(1, A);
    s.pruneSnapshots();
    expect(s.getSnapshot(A)).toBeUndefined();
  });

  it("logs actions", () => {
    const s = new Store(":memory:");
    expect(() => s.logAction({ chatId: 1, address: A, kind: "test", detail: "hello" })).not.toThrow();
  });
});

describe("Store sign request kinds", () => {
  it("keeps budget links apart from restakes, including ones made before the kind existed", async () => {
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { DatabaseSync } = await import("node:sqlite");
    const file = `${mkdtempSync(`${tmpdir()}/icn-store-`)}/db.sqlite`;
    const store = new Store(file);
    store.ensureChat(1);
    store.createSignRequest({ id: "a".repeat(32), chatId: 1, address: "0x1", summary: "x", calls: [], createdAt: 0, expiresAt: 1, kind: "budget" });
    expect(store.getSignRequest("a".repeat(32))!.kind).toBe("budget");
    store.close();
    // An old database: a budget link stored as a restake is converted by the migration.
    const db = new DatabaseSync(file);
    db.exec("PRAGMA user_version = 7"); // before the kind migration
    db.exec("DROP TABLE pending_auto"); // which came later
    db.prepare("INSERT INTO sign_requests (id, chat_id, address, summary, calls, created_at, expires_at, kind) VALUES (?, 1, '0x1', ?, '[]', 0, 1, 'restake')")
      .run("b".repeat(32), "Set the Auto mode ICNT budget to 5 ICNT");
    db.prepare("INSERT INTO sign_requests (id, chat_id, address, summary, calls, created_at, expires_at, kind) VALUES (?, 1, '0x1', 'Restake 1 ICNT', '[]', 0, 1, 'restake')").run("c".repeat(32));
    db.close();
    const again = new Store(file);
    expect(again.getSignRequest("b".repeat(32))!.kind).toBe("budget");
    expect(again.getSignRequest("c".repeat(32))!.kind).toBe("restake");
    expect(again.getSignRequest("a".repeat(32))!.kind).toBe("budget");
    again.close();
  });
});

describe("Store gas used", () => {
  it("remembers the most gas an Auto mode restake used", () => {
    const store = new Store(":memory:");
    expect(store.maxAutoGasUsed()).toBeUndefined();
    store.logAction({ kind: "auto-restake", gasUsed: 3_850_921n });
    store.logAction({ kind: "auto-restake", gasUsed: 2_000_000n });
    store.logAction({ kind: "auto-restake-failed", gasUsed: 9_000_000n });
    store.logAction({ kind: "auto-restake" });
    expect(store.maxAutoGasUsed()).toBe(3_850_921n);
  });
});

describe("isDigestDue", () => {
  const at = (iso: string) => Date.parse(iso) / 1000;
  const chat = (over: Partial<ChatSettings>): ChatSettings => ({
    chatId: 1, claimableThreshold: 0n, digest: "daily", digestHour: 8, lastDigestAt: at("2027-01-01T00:00:00Z"), paused: false, ...over,
  });

  it("daily: due once after the hour, not before, not twice", () => {
    expect(isDigestDue(chat({}), at("2027-01-04T07:59:00Z"))).toBe(false);
    expect(isDigestDue(chat({}), at("2027-01-04T08:05:00Z"))).toBe(true);
    expect(isDigestDue(chat({ lastDigestAt: at("2027-01-04T08:05:00Z") }), at("2027-01-04T20:00:00Z"))).toBe(false);
  });

  it("weekly: Mondays only, once", () => {
    const weekly = (last: string) => chat({ digest: "weekly", lastDigestAt: at(last) });
    expect(isDigestDue(weekly("2027-01-03T00:00:00Z"), at("2027-01-04T09:00:00Z"))).toBe(true); // Mon 4 Jan
    expect(isDigestDue(weekly("2027-01-04T09:00:00Z"), at("2027-01-06T09:00:00Z"))).toBe(false); // already sent
    expect(isDigestDue(weekly("2027-01-03T00:00:00Z"), at("2027-01-04T07:00:00Z"))).toBe(false); // before the hour
  });

  it("off: never", () => {
    expect(isDigestDue(chat({ digest: "off" }), at("2027-01-04T09:00:00Z"))).toBe(false);
  });

  it("keeps restake nodes with weights, and reads the old single-node format", () => {
    const store = new Store(":memory:");
    store.ensureChat(1);
    store.addWatch(1, "0x1111111111111111111111111111111111111111", "main");
    const a = "0x1111111111111111111111111111111111111111";
    expect(store.getRestakeSettings(1, a)).toBeUndefined();
    store.setRestakeTargets(1, a, [{ nodeId: 1n, weight: 50 }, { nodeId: 8n, weight: 50 }]);
    store.setRestakeLock(1, a, 360);
    expect(store.getRestakeSettings(1, a)).toEqual({ targets: [{ nodeId: 1n, weight: 50 }, { nodeId: 8n, weight: 50 }], lockDays: 360, minAmount: 0n, rotate: true, run: 0 });
    // Taking turns is on by default; each finished restake moves to the next node.
    store.countRestake(1, a.toUpperCase().replace("0X", "0x"));
    store.countRestake(1, a);
    store.setRestakeRotate(1, a, false);
    expect(store.getRestakeSettings(1, a)).toMatchObject({ rotate: false, run: 2 });
    store.setRestakeTargets(1, a, [{ nodeId: 9n, weight: 1 }]);
    expect(store.getRestakeSettings(1, a)?.lockDays).toBe(0); // new nodes: choose the lock again
    store.setRestakeTargets(1, a, []);
    expect(store.getRestakeSettings(1, a)).toBeUndefined();
    expect(parseTargets("7")).toEqual([{ nodeId: 7n, weight: 1 }]);
  });
});
