import { describe, expect, it, vi } from "vitest";
import * as cmd from "../src/commands.ts";
import { Store } from "../src/store.ts";
import { ICNT, makeSnapshot } from "../../core/test/fixtures.ts";

const ADDR = "0x1111111111111111111111111111111111111111";

function deps(read = vi.fn(async (a: string) => makeSnapshot({ address: a as `0x${string}` }))) {
  return { store: new Store(":memory:"), read };
}

describe("commands", () => {
  it("/add validates, stores, shows status and seeds alert state so nothing repeats", async () => {
    const d = deps(vi.fn(async (a: string) => {
      const s = makeSnapshot({ address: a as `0x${string}` });
      s.totals.claimableNow = 150n * ICNT; // over the default 100 ICNT threshold
      return s;
    }));
    expect(await cmd.add(d, 1, "not-an-address")).toContain("Send an address");
    const reply = await cmd.add(d, 1, `${ADDR.toLowerCase()} main wallet`);
    expect(reply).toContain("Now watching");
    expect(reply).toContain("<b>main wallet</b>");
    expect(d.store.listWatches(1)).toEqual([{ chatId: 1, address: ADDR, label: "main wallet" }]);
    expect([...d.store.getNotified(1, ADDR)]).toEqual(["claimable-over-threshold"]);
    expect(d.store.getSnapshot(ADDR)).toBeDefined();
  });

  it("/add still watches the address when the chain read fails", async () => {
    const d = deps(vi.fn(async () => { throw new Error("rpc down"); }));
    expect(await cmd.add(d, 1, ADDR)).toContain("couldn't read it");
    expect(d.store.listWatches(1)).toHaveLength(1);
  });

  it("/remove, /list", async () => {
    const d = deps();
    await cmd.add(d, 1, `${ADDR} cold`);
    expect(cmd.list(d, 1)).toContain(ADDR);
    expect(cmd.remove(d, 1, "nope")).toContain("aren't watching");
    expect(cmd.remove(d, 1, "COLD")).toContain("Stopped watching");
    expect(cmd.list(d, 1)).toContain("aren't watching any");
  });

  it("/status works by label, by any address, and for everything watched", async () => {
    const d = deps();
    await cmd.add(d, 1, `${ADDR} main`);
    expect(await cmd.status(d, 1, "main")).toHaveLength(1);
    expect((await cmd.status(d, 1, "0x2222222222222222222222222222222222222222"))[0]).toContain("0x2222");
    expect((await cmd.status(d, 1, "unknown"))[0]).toContain("isn't an address you watch");
    expect(await cmd.status(d, 1, "")).toHaveLength(1);
  });

  it("/threshold accepts amounts and off, rejects junk", () => {
    const d = deps();
    expect(cmd.threshold(d, 1, "250")).toContain("250 ICNT");
    expect(d.store.getChat(1)!.claimableThreshold).toBe(250n * ICNT);
    expect(cmd.threshold(d, 1, "off")).toContain("off");
    expect(d.store.getChat(1)!.claimableThreshold).toBe(0n);
    expect(cmd.threshold(d, 1, "lots")).toContain("isn't an amount");
  });

  it("/digest sets frequency and hour, rejects bad input", () => {
    const d = deps();
    expect(cmd.digest(d, 1, "daily 6")).toContain("daily at 06:00 UTC");
    expect(cmd.digest(d, 1, "daily 25")).toContain("0 to 23");
    expect(cmd.digest(d, 1, "hourly")).toContain("Choose");
  });

  it("/pause and /resume", () => {
    const d = deps();
    cmd.pause(d, 1, true);
    expect(d.store.getChat(1)!.paused).toBe(true);
    cmd.pause(d, 1, false);
    expect(d.store.getChat(1)!.paused).toBe(false);
  });
});
