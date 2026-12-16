import { describe, expect, it, vi } from "vitest";
import { runCycle } from "../src/monitor.ts";
import { Store } from "../src/store.ts";
import { ICNT, clone, makeSnapshot } from "../../core/test/fixtures.ts";
import type { WalletSnapshot } from "@icn-agent-toolkit/core";

const ADDR = "0x1111111111111111111111111111111111111111";

function setup(snapshot: WalletSnapshot) {
  const store = new Store(":memory:");
  store.ensureChat(1);
  store.setDigest(1, "off");
  store.addWatch(1, ADDR, "main");
  let current = snapshot;
  const read = vi.fn(async () => current);
  const sent: { chatId: number; html: string }[] = [];
  const send = vi.fn(async (chatId: number, html: string) => { sent.push({ chatId, html }); });
  return { store, read, send, sent, setSnapshot: (s: WalletSnapshot) => { current = s; } };
}

describe("runCycle", () => {
  it("sends an alert once, not again next cycle", async () => {
    const t = setup(makeSnapshot({ address: ADDR }));
    await runCycle(t);
    expect(t.sent).toHaveLength(0); // 60 ICNT claimable is under the default 100 ICNT threshold
    const rich = makeSnapshot({ address: ADDR });
    rich.totals.claimableNow = 150n * ICNT;
    t.setSnapshot(rich);
    await runCycle(t);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]!.html).toContain("150.00 ICNT");
    await runCycle(t);
    expect(t.sent).toHaveLength(1);
  });

  it("reports a node change between cycles", async () => {
    const before = makeSnapshot({ address: ADDR });
    const t = setup(before);
    await runCycle(t);
    const after = clone(before);
    after.hyperNodes["4"]!.active = false;
    t.setSnapshot(after);
    await runCycle(t);
    expect(t.sent.map((m) => m.html).join()).toContain("HyperNode #4 is no longer active.");
  });

  it("stays silent while paused and doesn't flood on resume", async () => {
    const rich = makeSnapshot({ address: ADDR });
    rich.totals.claimableNow = 150n * ICNT;
    const t = setup(rich);
    t.store.setPaused(1, true);
    await runCycle(t);
    t.store.setPaused(1, false);
    await runCycle(t);
    expect(t.sent).toHaveLength(0);
  });

  it("retries an alert whose delivery failed", async () => {
    const rich = makeSnapshot({ address: ADDR });
    rich.totals.claimableNow = 150n * ICNT;
    const t = setup(rich);
    t.send.mockRejectedValueOnce(new Error("telegram down"));
    await runCycle(t);
    expect(t.sent).toHaveLength(0);
    await runCycle(t);
    expect(t.sent).toHaveLength(1);
  });

  it("skips an address whose read fails and carries on", async () => {
    const t = setup(makeSnapshot({ address: ADDR }));
    t.read.mockRejectedValueOnce(new Error("rpc down"));
    const r = await runCycle(t);
    expect(r.readFailures).toBe(1);
  });

  it("sends a due digest once", async () => {
    const t = setup(makeSnapshot({ address: ADDR }));
    t.store.setDigest(1, "daily", 8);
    t.store.markDigestSent(1, Date.parse("2027-01-03T08:00:00Z") / 1000);
    const now = () => Date.parse("2027-01-04T09:00:00Z") / 1000;
    await runCycle({ ...t, now });
    await runCycle({ ...t, now });
    const digests = t.sent.filter((m) => m.html.includes("daily ICN summary"));
    expect(digests).toHaveLength(1);
    expect(digests[0]!.html).toContain("Ready to claim 60.00 ICNT");
  });
});
