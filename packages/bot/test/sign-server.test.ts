import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { request as httpRequest } from "node:http";
import { toFunctionSelector } from "viem";
import { HELPER_FUNCTIONS, hpDelegationAbi, linkRewardsAbi, type IcnClient } from "@icn-agent-toolkit/core";
import { startSignServer } from "../src/sign-server.ts";
import { Store } from "../src/store.ts";

const ADDR = "0x1111111111111111111111111111111111111111";
const ID = "0123456789abcdef0123456789abcdef";
/** When the fake receipts' block was mined; requests in these tests are made at 0. */
let blockTime = 500n;
/** When set, every fake receipt names this transaction instead of the one asked for. */
let receiptHash: string | undefined;
const HASH = `0x${"ab".repeat(32)}`;
const call = { to: "0x9131f272d9eAA4BeC30eb4254C78B50Df7bc8791", data: "0x49478ccd", label: "Claim" };

let server: Server | undefined;
afterEach(() => { server?.close(); blockTime = 500n; receiptHash = undefined; });

function fakeClient(simOk = true, receiptFrom = ADDR): IcnClient {
  return {
    getBlockNumber: async () => 100n,
    simulateBlocks: async () => [{ calls: [{ status: simOk ? "success" : "failure", data: "0x", gasUsed: 1n }] }],
    waitForTransactionReceipt: async ({ hash }: { hash: string }) => ({ transactionHash: receiptHash ?? hash, from: receiptFrom, status: "success", blockNumber: 99n }),
    getBlock: async () => ({ timestamp: blockTime }),
  } as unknown as IcnClient;
}

async function setup(opts: { simOk?: boolean; receiptFrom?: string; expiresIn?: number } = {}) {
  const store = new Store(":memory:");
  store.ensureChat(1);
  store.createSignRequest({ id: ID, chatId: 1, address: ADDR, summary: "Restake 1 ICNT", calls: [call], createdAt: 0, expiresAt: 1000 + (opts.expiresIn ?? 600) });
  const onFinished = vi.fn(async (_request: unknown, _outcome: unknown) => {});
  server = startSignServer({ store, client: fakeClient(opts.simOk, opts.receiptFrom), port: 0, onFinished, now: () => 1000 });
  await new Promise((r) => server!.once("listening", r));
  const port = (server!.address() as AddressInfo).port;
  return { store, onFinished, port };
}

/** fetch() won't let us set Host, so use node:http directly. */
function req(port: number, method: string, pathName: string, headers: Record<string, string> = {}, body?: string) {
  return new Promise<{ status: number; body: string; headers: Record<string, unknown> }>((resolve, reject) => {
    const r = httpRequest({ host: "127.0.0.1", port, method, path: pathName, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data, headers: res.headers }));
    });
    r.on("error", reject);
    if (body) r.write(body);
    r.end();
  });
}

describe("sign server", () => {
  it("serves the page with a strict content security policy", async () => {
    const { port } = await setup();
    const res = await req(port, "GET", `/sign/${ID}`);
    expect(res.status).toBe(200);
    expect(res.body).toContain("Review and approve");
    expect(String(res.headers["content-security-policy"])).toContain("default-src 'none'");
  });

  it("refuses other Host headers (DNS rebinding)", async () => {
    const { port } = await setup();
    expect((await req(port, "GET", `/api/requests/${ID}`, { host: `evil.example:${port}` })).status).toBe(421);
  });

  it("returns the request with a fresh simulation, and refuses failed, expired or unknown ones", async () => {
    let { port } = await setup();
    const ok = JSON.parse((await req(port, "GET", `/api/requests/${ID}`)).body);
    expect(ok).toMatchObject({ address: ADDR, chainId: 8453, simulation: { ok: true } });
    expect((await req(port, "GET", `/api/requests/${"f".repeat(32)}`)).status).toBe(404);
    server!.close();
    ({ port } = await setup({ simOk: false }));
    expect(JSON.parse((await req(port, "GET", `/api/requests/${ID}`)).body).simulation.ok).toBe(false);
    server!.close();
    ({ port } = await setup({ expiresIn: -1 }));
    expect((await req(port, "GET", `/api/requests/${ID}`)).status).toBe(410);
  });

  it("accepts reported hashes once, from its own origin only, and checks them on chain", async () => {
    const { port, store, onFinished } = await setup();
    const post = (origin: string, body: unknown) =>
      req(port, "POST", `/api/requests/${ID}/sent`, { origin, "content-type": "application/json" }, JSON.stringify(body));
    expect((await post("http://evil.example", { txHashes: [HASH] })).status).toBe(403);
    expect((await post(`http://127.0.0.1:${port}`, { txHashes: ["0x12"] })).status).toBe(400);
    expect((await post(`http://127.0.0.1:${port}`, { txHashes: [HASH] })).status).toBe(202);
    expect((await post(`http://127.0.0.1:${port}`, { txHashes: [HASH] })).status).toBe(409);
    await vi.waitFor(() => expect(onFinished).toHaveBeenCalledOnce());
    // The receipt went through but staked nothing: a restake is confirmed by its effect.
    expect(onFinished.mock.calls[0]![1]).toMatchObject({ ok: false, txHashes: [HASH], problem: expect.stringMatching(/none of them staked anything/) });
    expect(store.getSignRequest(ID)!.status).toBe("failed");
  });

  it("confirms a budget link's transaction without stakes, and refuses hashes after a link expired", async () => {
    let { port, store, onFinished } = await setup();
    store.createSignRequest({ id: "b".repeat(32), chatId: 1, address: ADDR, summary: "Set the Auto mode ICNT budget to 5 ICNT", calls: [], createdAt: 0, expiresAt: 2000, kind: "budget" });
    const post = (id: string) => req(port, "POST", `/api/requests/${id}/sent`, { origin: `http://127.0.0.1:${port}`, "content-type": "application/json" }, JSON.stringify({ txHashes: [HASH] }));
    expect((await post("b".repeat(32))).status).toBe(202);
    await vi.waitFor(() => expect(onFinished).toHaveBeenCalledOnce());
    expect(onFinished.mock.calls[0]![1]).toMatchObject({ ok: true });
    server!.close();
    ({ port, store, onFinished } = await setup({ expiresIn: -1 }));
    expect((await post(ID)).status).toBe(410);
    expect(store.getSignRequest(ID)!.status).toBe("open");
  });

  it("reports a transaction that didn't come from the watched wallet as a failure", async () => {
    const { port, onFinished } = await setup({ receiptFrom: "0x2222222222222222222222222222222222222222" });
    await req(port, "POST", `/api/requests/${ID}/sent`, { origin: `http://127.0.0.1:${port}`, "content-type": "application/json" }, JSON.stringify({ txHashes: [HASH] }));
    await vi.waitFor(() => expect(onFinished).toHaveBeenCalledOnce());
    expect(onFinished.mock.calls[0]![1]).toMatchObject({ ok: false });
  });

  it("warns instead of crashing when the port is taken", async () => {
    const { port } = await setup();
    const onListenError = vi.fn();
    const second = startSignServer({ store: new Store(":memory:"), client: fakeClient(), port, onFinished: async () => {}, onListenError });
    await vi.waitFor(() => expect(onListenError).toHaveBeenCalledWith(expect.stringMatching(/already used by another program/)));
    second.close();
  });

  it("refuses a transaction older than the request, reported twice, or reported for another request", async () => {
    const { port, store, onFinished } = await setup();
    const post = (id: string, txHashes: string[]) => req(port, "POST", `/api/requests/${id}/sent`, { origin: `http://127.0.0.1:${port}`, "content-type": "application/json" }, JSON.stringify({ txHashes }));
    const other = "c".repeat(32);
    const newer = "d".repeat(32);
    store.createSignRequest({ id: other, chatId: 1, address: ADDR, summary: "Restake 1 ICNT", calls: [call], createdAt: 0, expiresAt: 2000 });
    store.createSignRequest({ id: newer, chatId: 1, address: ADDR, summary: "Restake 1 ICNT", calls: [call], createdAt: 900, expiresAt: 2000 });
    const HASH2 = `0x${"2".repeat(64)}`;
    expect((await post(ID, [HASH, HASH])).status).toBe(202);
    await vi.waitFor(() => expect(onFinished).toHaveBeenCalledTimes(1));
    expect(onFinished.mock.calls[0]![1]).toMatchObject({ ok: false, problem: expect.stringMatching(/reported twice/) });
    expect((await post(other, [HASH])).status).toBe(202);
    await vi.waitFor(() => expect(onFinished).toHaveBeenCalledTimes(2));
    expect(onFinished.mock.calls[1]![1]).toMatchObject({ ok: false, problem: expect.stringMatching(/another request/) });
    expect((await post(newer, [HASH2])).status).toBe(202); // mined at 500, request made at 900
    await vi.waitFor(() => expect(onFinished).toHaveBeenCalledTimes(3));
    expect(onFinished.mock.calls[2]![1]).toMatchObject({ ok: false, problem: expect.stringMatching(/older than this request/) });
  });

  it("refuses a receipt for a different transaction (a replacement)", async () => {
    const { port, onFinished } = await setup();
    receiptHash = `0x${"9".repeat(64)}`;
    const post = (txHashes: string[]) => req(port, "POST", `/api/requests/${ID}/sent`, { origin: `http://127.0.0.1:${port}`, "content-type": "application/json" }, JSON.stringify({ txHashes }));
    expect((await post([HASH])).status).toBe(202);
    await vi.waitFor(() => expect(onFinished).toHaveBeenCalledTimes(1));
    expect(onFinished.mock.calls[0]![1]).toMatchObject({ ok: false, problem: expect.stringMatching(/different transaction/) });
  });
});

describe("signing page allow-list", () => {
  it("allows exactly the ICN functions the toolkit uses", () => {
    const js = readFileSync(path.resolve(import.meta.dirname, "../public/sign.js"), "utf8");
    const listed = [...js.matchAll(/"(0x[0-9a-f]{8})", \/\//g)].map((m) => m[1]).sort();
    const abis = { linkRewards: linkRewardsAbi, hpDelegation: hpDelegationAbi } as const;
    const used = Object.values(HELPER_FUNCTIONS).flat().map(([mod, fn]) =>
      toFunctionSelector((abis[mod] as readonly { type: string; name?: string }[]).find((x) => x.type === "function" && x.name === fn) as never));
    expect(listed).toEqual([...new Set(used)].sort());
  });
});

describe("sign server: Auto mode setup", () => {
  const GID = "fedcba9876543210fedcba9876543210";
  async function setupGrant(onSignature = vi.fn(async () => ({ ok: true as const }))) {
    const store = new Store(":memory:");
    store.ensureChat(1);
    store.createSignRequest({ id: GID, chatId: 1, address: ADDR, summary: "Let the helper restake", calls: [], createdAt: 0, expiresAt: 2000, kind: "grant", grantId: 1 });
    const describeSetup = vi.fn(() => ({ kind: "grant", grantStatus: "pending", helper: "0x2222222222222222222222222222222222222222" }));
    const gasStatus = vi.fn(async () => ({ helper: "0x2222222222222222222222222222222222222222", balance: "0", enough: false, suggested: "0.0005" }));
    server = startSignServer({ store, client: fakeClient(), port: 0, onFinished: vi.fn(async () => {}), now: () => 1000, describeSetup, onSignature, gasStatus });
    await new Promise((r) => server!.once("listening", r));
    return { port: (server!.address() as AddressInfo).port, onSignature, store };
  }

  it("tells the setup page about the gas account, even after the link was used", async () => {
    const { port, store } = await setupGrant();
    const first = JSON.parse((await req(port, "GET", `/api/requests/${GID}/gas`)).body);
    expect(first).toEqual({ helper: "0x2222222222222222222222222222222222222222", balance: "0", enough: false, suggested: "0.0005" });
    store.updateSignRequest(GID, "sent", []); // the budget step was sent
    expect((await req(port, "GET", `/api/requests/${GID}/gas`)).status).toBe(200);
  });

  it("lets a signed setup link be reopened to see what's left, with nothing to sign or send", async () => {
    const store = new Store(":memory:");
    store.ensureChat(1);
    const approve = { to: "0x1111111111111111111111111111111111111111", data: "0x095ea7b3", label: "budget" };
    store.createSignRequest({ id: GID, chatId: 1, address: ADDR, summary: "s", calls: [approve], createdAt: 0, expiresAt: 2000, kind: "grant", grantId: 1 });
    let grantStatus = "pending";
    server = startSignServer({ store, client: fakeClient(), port: 0, onFinished: vi.fn(async () => {}), now: () => 1000, describeSetup: () => ({ kind: "grant", grantStatus }) });
    await new Promise((r) => server!.once("listening", r));
    const port = (server!.address() as AddressInfo).port;
    store.updateSignRequest(GID, "sent", []);
    // Budget sent, signature never reached the bot: it can be signed again, with nothing to send.
    const again = JSON.parse((await req(port, "GET", `/api/requests/${GID}`)).body);
    expect(again).toMatchObject({ budgetSent: true, calls: [], setup: { grantStatus: "pending" } });
    expect(again.used).toBeUndefined();
    grantStatus = "active";
    const body = JSON.parse((await req(port, "GET", `/api/requests/${GID}`)).body);
    expect(body).toMatchObject({ used: true, budgetSent: true, calls: [], setup: { grantStatus: "active" } });
  });

  it("serves the setup page and what the wallet should sign", async () => {
    const { port } = await setupGrant();
    const page = await req(port, "GET", `/auto/${GID}`);
    expect(page.status).toBe(200);
    expect(page.body).toContain("Set up Auto mode");
    expect((await req(port, "GET", "/auto.js")).status).toBe(200);
    const api = JSON.parse((await req(port, "GET", `/api/requests/${GID}`)).body);
    expect(api).toMatchObject({ kind: "grant", setup: { grantStatus: "pending" }, simulation: { ok: true } });
  });

  it("passes a signature on only from its own page", async () => {
    const { port, onSignature } = await setupGrant();
    const body = JSON.stringify({ signature: `0x${"ab".repeat(65)}` });
    const json = { "content-type": "application/json" };
    expect((await req(port, "POST", `/api/requests/${GID}/signature`, { ...json, origin: "http://evil.example" }, body)).status).toBe(403);
    expect(onSignature).not.toHaveBeenCalled();
    const ok = await req(port, "POST", `/api/requests/${GID}/signature`, { ...json, origin: `http://127.0.0.1:${port}` }, body);
    expect(ok.status).toBe(200);
    expect(onSignature).toHaveBeenCalledWith(expect.objectContaining({ id: GID, kind: "grant" }), `0x${"ab".repeat(65)}`);
  });

  it("refuses a signature for a request that isn't a setup", async () => {
    const { port } = await setup();
    const res = await req(port, "POST", `/api/requests/${ID}/signature`, { "content-type": "application/json", origin: `http://127.0.0.1:${port}` }, JSON.stringify({ signature: "0x" }));
    expect(res.status).toBe(404);
  });

  it("lets the signing page cancel a permission but nothing else on the DelegationManager", () => {
    const js = readFileSync(path.resolve(import.meta.dirname, "../public/sign.js"), "utf8");
    expect(js).toContain('const DISABLE_DELEGATION = "0x49934047"');
    expect(js).toMatch(/if \(to === DELEGATION_MANAGER\) return selector === DISABLE_DELEGATION;/);
  });
});
