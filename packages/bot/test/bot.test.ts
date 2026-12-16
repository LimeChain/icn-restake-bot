import { describe, expect, it } from "vitest";
import type { Update } from "grammy/types";
import { createBot, isStop } from "../src/bot.ts";
import { Store } from "../src/store.ts";

const A = "0x1111111111111111111111111111111111111111";

describe("isStop", () => {
  it("knows the stops that still apply when sent while the bot was off", () => {
    for (const text of ["/pause", "/pause@IcnBot", "/auto revoke", "/auto main revoke", `/auto ${A} off`, "/AUTO Off"]) expect(isStop(text, "")).toBe(true);
    for (const text of ["/resume", "/auto now", "/auto setup", "/restake", "/automatic off", "revoke", ""]) expect(isStop(text, "")).toBe(false);
    expect(isStop("", `ax:${A.slice(2)}`)).toBe(true);
    expect(isStop("", `au:${A.slice(2)}:o`)).toBe(true);
    expect(isStop("", `au:${A.slice(2)}:w`)).toBe(false);
    expect(isStop("", `ag:${A.slice(2)}`)).toBe(false);
  });
});

describe("updates sent while the bot was off", () => {
  function setup() {
    const store = new Store(":memory:");
    store.ensureChat(1);
    store.addWatch(1, A, "main");
    const bot = createBot({ token: "1:test", store, allowedChatIds: new Set([1]), read: async () => { throw new Error("no reads"); }, queued: { startedAt: 1000, lastQueuedUpdate: 5 } });
    bot.botInfo = { id: 1, is_bot: true, first_name: "ICN", username: "IcnBot", can_join_groups: false, can_read_all_group_messages: false,
      supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false } as never;
    const calls: { method: string; payload: Record<string, unknown> }[] = [];
    bot.api.config.use(async (_prev, method, payload) => {
      calls.push({ method, payload: payload as Record<string, unknown> });
      return { ok: true, result: method === "sendMessage" ? { message_id: 1, date: 0, chat: { id: 1, type: "private" } } : true } as never;
    });
    let id = 0;
    const message = (text: string, date: number): Update => ({
      update_id: ++id,
      message: { message_id: id, date, text, chat: { id: 1, type: "private", first_name: "x" }, from: { id: 1, is_bot: false, first_name: "x" },
        entities: text.startsWith("/") ? [{ type: "bot_command", offset: 0, length: text.split(" ")[0]!.length }] : [] },
    } as Update);
    const tap = (data: string, update_id: number): Update => ({
      update_id,
      callback_query: { id: String(update_id), data, chat_instance: "c", from: { id: 1, is_bot: false, first_name: "x" },
        message: { message_id: 1, date: 0, chat: { id: 1, type: "private", first_name: "x" } } },
    } as Update);
    return { store, bot, calls, message, tap };
  }

  it("runs a stop, skips the rest with a note, and handles new messages normally", async () => {
    const { store, bot, calls, message } = setup();
    await bot.handleUpdate(message("/pause", 900));
    expect(store.getChat(1)!.paused).toBe(true);
    calls.length = 0;
    await bot.handleUpdate(message("/resume", 950)); // also sent while off: skipped
    expect(store.getChat(1)!.paused).toBe(true);
    expect(String(calls[0]!.payload.text)).toMatch(/came in while the bot was off/);
    await bot.handleUpdate(message("/resume", 1001)); // sent now
    expect(store.getChat(1)!.paused).toBe(false);
  });

  it("skips button taps from the queue, except stops", async () => {
    const { bot, calls, tap } = setup();
    await bot.handleUpdate(tap(`ag:${A.slice(2)}`, 3));
    expect(calls).toEqual([{ method: "answerCallbackQuery", payload: expect.objectContaining({ text: expect.stringMatching(/while the bot was off/) }) }]);
    calls.length = 0;
    await bot.handleUpdate(tap(`au:${A.slice(2)}:o`, 4)); // a stop: handled (here: no restake set up, so a plain answer)
    expect(calls.some((c) => String(c.payload.text ?? "").match(/while the bot was off/))).toBe(false);
  });
});
