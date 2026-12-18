import { describe, expect, it, vi } from "vitest";
import { renderFrequencyPicker, renderLockPicker, renderSchedule, renderScheduleSet, scheduleLabel, scheduledHeading, type Proposal } from "../src/restake.ts";
import { MAX_LINK_TRIES, runScheduledRestakes } from "../src/schedule.ts";
import { Store, isScheduledRestakeDue, nextScheduledRun } from "../src/store.ts";

const A = "0x1111111111111111111111111111111111111111";
// Monday 7 Dec 2026, 09:00 UTC.
const MON_9 = Date.UTC(2026, 11, 7, 9) / 1000;
const HOUR = 3600;
const DAY = 86_400;

function setup(frequency: "weekly" | "daily" = "weekly") {
  const store = new Store(":memory:");
  store.ensureChat(1);
  store.addWatch(1, A, "main");
  store.setRestakeTargets(1, A, [{ nodeId: 8n, weight: 1 }]);
  store.setRestakeLock(1, A, 1440);
  store.setSchedule(1, A, frequency, 8, MON_9 - 2 * DAY); // turned on last Saturday
  return store;
}

const sign: Proposal = { kind: "sign", text: "Restake 22 ICNT", url: "http://127.0.0.1:8787/sign/x", requestId: "x" };

function deps(store: Store, propose: () => Promise<Proposal>, now = MON_9) {
  return {
    store, now: () => now,
    propose: vi.fn(propose),
    sendProposal: vi.fn(async () => {}),
    send: vi.fn(async () => {}),
  };
}

describe("isScheduledRestakeDue", () => {
  it("uses the digest slots: weekly on Mondays, daily every day, never when off", () => {
    expect(isScheduledRestakeDue({ frequency: "weekly", hour: 8, lastRunAt: MON_9 - 2 * DAY }, MON_9)).toBe(true);
    expect(isScheduledRestakeDue({ frequency: "weekly", hour: 8, lastRunAt: MON_9 - HOUR / 2 }, MON_9)).toBe(false);
    expect(isScheduledRestakeDue({ frequency: "weekly", hour: 10, lastRunAt: MON_9 - 2 * DAY }, MON_9)).toBe(false);
    expect(isScheduledRestakeDue({ frequency: "daily", hour: 8, lastRunAt: MON_9 - DAY }, MON_9)).toBe(true);
    expect(isScheduledRestakeDue({ frequency: "off", hour: 8, lastRunAt: 0 }, MON_9)).toBe(false);
  });
  it("runs monthly ones on the 1st", () => {
    const dec1 = Date.UTC(2026, 11, 1, 8) / 1000;
    expect(isScheduledRestakeDue({ frequency: "monthly", hour: 8, lastRunAt: dec1 - DAY }, dec1 + HOUR)).toBe(true);
    expect(isScheduledRestakeDue({ frequency: "monthly", hour: 8, lastRunAt: dec1 + 60 }, MON_9)).toBe(false);
    expect(isScheduledRestakeDue({ frequency: "monthly", hour: 8, lastRunAt: dec1 + 60 }, Date.UTC(2027, 0, 1, 8) / 1000)).toBe(true);
  });
});

describe("Store schedule", () => {
  it("is off by default, and turning it on waits for the next slot", () => {
    const store = new Store(":memory:");
    store.ensureChat(1);
    store.addWatch(1, A, null);
    expect(store.getSchedule(1, A)).toEqual({ frequency: "off", hour: 8, lastRunAt: 0 });
    expect(store.scheduledRestakes()).toEqual([]);
    store.setSchedule(1, A, "weekly", undefined, MON_9);
    expect(isScheduledRestakeDue(store.getSchedule(1, A)!, MON_9 + HOUR)).toBe(false);
    expect(isScheduledRestakeDue(store.getSchedule(1, A)!, MON_9 + 7 * DAY)).toBe(true);
    store.setSchedule(1, A, "daily", 6, MON_9);
    expect(store.scheduledRestakes()).toMatchObject([{ chatId: 1, address: A, frequency: "daily", hour: 6, paused: false }]);
    store.setSchedule(1, A, "monthly", undefined, MON_9);
    expect(store.getSchedule(1, A)).toMatchObject({ frequency: "monthly", hour: 6 });
  });

  it("knows when a sign request is still waiting", () => {
    const store = setup();
    expect(store.hasOpenSignRequest(1, A, MON_9)).toBe(false);
    store.createSignRequest({ id: "a".repeat(32), chatId: 1, address: A.toUpperCase().replace("0X", "0x"), summary: "s", calls: [], createdAt: MON_9, expiresAt: MON_9 + HOUR });
    expect(store.hasOpenSignRequest(1, A, MON_9)).toBe(true);
    expect(store.hasOpenSignRequest(1, A, MON_9 + 2 * HOUR)).toBe(false); // expired
  });
});

describe("runScheduledRestakes", () => {
  it("sends a ready restake once per slot", async () => {
    const store = setup();
    const d = deps(store, async () => sign);
    expect(await runScheduledRestakes(d)).toEqual({ due: 1, automatic: 0, prepared: 1, skipped: 0, failed: 0 });
    expect(d.sendProposal).toHaveBeenCalledWith(expect.objectContaining({ chatId: 1, address: A, frequency: "weekly" }), sign);
    expect(await runScheduledRestakes(d)).toEqual({ due: 0, automatic: 0, prepared: 0, skipped: 0, failed: 0 });
    expect(d.propose).toHaveBeenCalledTimes(1);
  });

  it("does nothing automatic while paused, and doesn't catch up after /resume", async () => {
    const store = setup();
    store.setPaused(1, true);
    const d = deps(store, async () => sign);
    expect(await runScheduledRestakes(d)).toMatchObject({ due: 1, skipped: 1 });
    expect(d.propose).not.toHaveBeenCalled();
    store.setPaused(1, false);
    expect(await runScheduledRestakes(d)).toMatchObject({ due: 0 });
  });

  it("skips while the last request is still waiting to be signed", async () => {
    const store = setup();
    store.createSignRequest({ id: "b".repeat(32), chatId: 1, address: A, summary: "s", calls: [], createdAt: MON_9 - HOUR, expiresAt: MON_9 + HOUR });
    const d = deps(store, async () => sign);
    expect(await runScheduledRestakes(d)).toMatchObject({ due: 1, skipped: 1, prepared: 0 });
    expect(d.propose).not.toHaveBeenCalled();
  });

  it("stays quiet when there's nothing (or too little) to restake, but reports real problems", async () => {
    const quiet = setup();
    const dq = deps(quiet, async () => ({ kind: "message", text: "below", quiet: true }));
    expect(await runScheduledRestakes(dq)).toMatchObject({ skipped: 1 });
    expect(dq.send).not.toHaveBeenCalled();

    const loud = setup();
    const dl = deps(loud, async () => ({ kind: "message", text: "A test run on Base failed." }));
    await runScheduledRestakes(dl);
    expect(dl.send).toHaveBeenCalledWith(1, "⏰ Scheduled restake for main skipped: A test run on Base failed.");
  });

  it("says a permission ended only alongside a restake, not on a quiet skip", async () => {
    const ended = { kind: "fallback" as const, reason: "your Auto mode permission ended on 1 Dec 2026", soft: true };
    const quiet = setup();
    const dq = { ...deps(quiet, async () => ({ kind: "message", text: "below", quiet: true })), auto: vi.fn(async () => ended) };
    expect(await runScheduledRestakes(dq)).toMatchObject({ skipped: 1 });
    expect(dq.send).not.toHaveBeenCalled();

    const due = setup();
    const ds = { ...deps(due, async () => sign), auto: vi.fn(async () => ended) };
    expect(await runScheduledRestakes(ds)).toMatchObject({ prepared: 1 });
    expect(ds.sendProposal).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ text: expect.stringContaining("permission ended on 1 Dec 2026") }));
  });

  it("retries at the next poll when reading the chain fails", async () => {
    const store = setup();
    let calls = 0;
    const d = deps(store, async () => {
      if (calls++ === 0) throw new Error("rpc down");
      return sign;
    });
    expect(await runScheduledRestakes(d)).toMatchObject({ due: 1, failed: 1 });
    expect(await runScheduledRestakes(d)).toMatchObject({ due: 1, prepared: 1 });
  });
});

describe("schedule texts", () => {
  it("labels the schedule and explains it, or asks for nodes first", () => {
    expect(scheduleLabel({ frequency: "weekly", hour: 8 })).toBe("every week, on Mondays at 08:00 UTC");
    expect(scheduleLabel({ frequency: "daily", hour: 17 })).toBe("every day at 17:00 UTC");
    expect(scheduleLabel({ frequency: "off", hour: 8 })).toBe("off");
    expect(scheduleLabel({ frequency: "monthly", hour: 8 })).toBe("every month, on the 1st at 08:00 UTC");
    const off = { frequency: "off" as const, hour: 8, lastRunAt: 0 };
    expect(renderSchedule("main", undefined, off, new Map())).toContain("First choose your nodes");
    const text = renderSchedule("main", { targets: [{ nodeId: 8n, weight: 1 }], lockDays: 1440, minAmount: 0n }, off, new Map());
    expect(text).toContain("(#8)");
    expect(text).toContain("I never sign anything myself");
    expect(text).toContain("Now: <b>off</b>");
    expect(scheduledHeading("<x>", "weekly")).toContain("weekly restake for &lt;x&gt;");
  });

  it("states the scheduled link lifetime in the proposal", async () => {
    const { renderProposal } = await import("../src/restake.ts");
    const plan = { owner: A, allocations: [{ nodeId: 8n, weight: 1, linkAmount: 10n ** 18n, icntAmount: 0n }], lockDays: 1440,
      linkAmount: 10n ** 18n, icntAmount: 0n, total: 10n ** 18n, approval: 0n, calls: [] } as never;
    expect(renderProposal(plan, new Map(), MON_9, undefined, new Map(), 12 * HOUR)).toContain("It works for 12 hours.");
    expect(renderProposal(plan, new Map(), MON_9, undefined, new Map())).toContain("It works for 30 minutes.");
  });

  it("estimates lock earnings from the reward pace, not today's small balance", () => {
    const ICNT = 10n ** 18n;
    const locks = [{ days: 1440, baseApy: 475n * 10n ** 15n }];
    const v = renderLockPicker(ICNT / 10n, locks, { perDay: 5n * ICNT, frequency: "weekly" });
    expect(v.text).toContain("about <b>35 ICNT more a week</b> (1,825 ICNT a year)");
    expect(v.text).toContain("With weekly scheduled restakes, each one is about 35.00 ICNT.");
    expect(v.buttons[0]!.label).toBe("4 years · 47.5% · ≈867 ICNT/yr"); // 1,825 × 47.5%
    const plain = renderLockPicker(ICNT / 10n, locks);
    expect(plain.buttons[0]!.label).toBe("4 years · 47.5% · ≈under 1 ICNT/yr");
    expect(plain.text).not.toContain("<0");
    expect(renderSchedule("main", { targets: [{ nodeId: 8n, weight: 1 }], lockDays: 1440, minAmount: 0n }, { frequency: "weekly", hour: 8, lastRunAt: 0 }, new Map(), 5n * ICNT))
      .toContain("35 ICNT weekly, 150 ICNT monthly");
  });

  it("asks how often after the lock, with the expected amount per run", () => {
    const ICNT = 10n ** 18n;
    const v = renderFrequencyPicker(ICNT / 5n, 5n * ICNT, "weekly");
    expect(v.text).toContain("How often should I prepare this restake?");
    expect(v.buttons.map((b) => b.label)).toEqual([
      "Just once, now (0.20 ICNT)", "✓ Weekly, Mondays · ≈35 ICNT each", "Monthly, on the 1st · ≈150 ICNT each", "Daily · ≈5 ICNT each",
    ]);
    // Thursday 10 Dec 2026 09:00 UTC → next Monday 08:00 is 3 days 23 hours away.
    const thu = MON_9 + 3 * DAY;
    const text = renderScheduleSet({ frequency: "weekly", hour: 8 }, 5n * ICNT, ICNT / 5n, thu);
    expect(text).toContain("Weekly restakes are on.</b> The first one comes on Mon 14 Dec, 08:00 UTC, about 20 ICNT.");
    expect(text).toContain("You have 0.20 ICNT to restake right now.");
  });
});

describe("nextScheduledRun", () => {
  it("finds the next slot", () => {
    expect(nextScheduledRun({ frequency: "daily", hour: 8 }, MON_9)).toBe(MON_9 + DAY - HOUR);
    expect(nextScheduledRun({ frequency: "daily", hour: 10 }, MON_9)).toBe(MON_9 + HOUR);
    expect(nextScheduledRun({ frequency: "weekly", hour: 8 }, MON_9)).toBe(MON_9 + 7 * DAY - HOUR);
    expect(nextScheduledRun({ frequency: "weekly", hour: 10 }, MON_9)).toBe(MON_9 + HOUR);
    expect(nextScheduledRun({ frequency: "monthly", hour: 8 }, MON_9)).toBe(Date.UTC(2027, 0, 1, 8) / 1000);
    expect(nextScheduledRun({ frequency: "off", hour: 8 }, MON_9)).toBeUndefined();
  });
});

describe("a scheduled link that doesn't reach Telegram", () => {
  function linkSetup() {
    const store = setup();
    let n = 0;
    const retries = new Map();
    const auto = vi.fn(async () => ({ kind: "fallback" as const, reason: "the test run failed" }));
    const d = { ...deps(store, async () => {
      const id = `${(++n) % 10}`.repeat(32);
      store.createSignRequest({ id, chatId: 1, address: A, summary: "Restake 22 ICNT", calls: [], createdAt: MON_9, expiresAt: MON_9 + DAY });
      return { ...sign, requestId: id };
    }), retries, auto };
    return { store, d, auto, retries };
  }

  it("is withdrawn and tried again later, without running Auto mode again", async () => {
    const { store, d, auto } = linkSetup();
    d.sendProposal.mockRejectedValueOnce(new Error("Telegram is down"));
    expect(await runScheduledRestakes(d)).toMatchObject({ due: 1, failed: 1, prepared: 0 });
    expect(store.getSignRequest("1".repeat(32))!.status).toBe("failed");
    expect(await runScheduledRestakes({ ...d, now: () => MON_9 + 60 })).toMatchObject({ due: 0 }); // waits 5 minutes
    expect(await runScheduledRestakes({ ...d, now: () => MON_9 + 300 })).toMatchObject({ due: 1, prepared: 1 });
    expect(auto).toHaveBeenCalledOnce(); // the retry only resends the link
    expect((d.sendProposal.mock.calls as unknown as [unknown, { text: string }][])[1]![1].text).toMatch(/couldn't restake on its own: the test run failed/);
    expect(await runScheduledRestakes({ ...d, now: () => MON_9 + 400 })).toMatchObject({ due: 0 }); // that slot is done
  });

  it("gives the slot up when Telegram refuses for good, or after a few tries", async () => {
    const blocked = linkSetup();
    blocked.d.sendProposal.mockRejectedValueOnce(Object.assign(new Error("Forbidden: bot was blocked by the user"), { error_code: 403 }));
    expect(await runScheduledRestakes(blocked.d)).toMatchObject({ failed: 1 });
    expect(await runScheduledRestakes({ ...blocked.d, now: () => MON_9 + 3600 })).toMatchObject({ due: 0 });

    const down = linkSetup();
    down.d.sendProposal.mockRejectedValue(new Error("Telegram is down"));
    let t = MON_9;
    for (let i = 0; i < MAX_LINK_TRIES; i++, t += 3600) expect(await runScheduledRestakes({ ...down.d, now: () => t })).toMatchObject({ due: 1, failed: 1 });
    expect(await runScheduledRestakes({ ...down.d, now: () => t })).toMatchObject({ due: 0 });
    expect(down.retries.size).toBe(0);
  });
});
