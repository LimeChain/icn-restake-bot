import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { TransactionNotFoundError, TransactionReceiptNotFoundError, encodeAbiParameters, encodeEventTopics, encodeFunctionData, hashTypedData, type Hex } from "viem";
import { makeSnapshot } from "../../core/test/fixtures.ts";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  ONE_DAY,
  buildHelperGrant,
  delegationManager,
  delegationTypedData,
  hpDelegationAbi,
  icnProtocol,
  statelessDeleGatorCode,
  type IcnClient,
} from "@icn-agent-toolkit/core";
import type { RestakePlan } from "@icn-agent-toolkit/restaker";
import { AutoService, allowanceProblem, type AutoServiceDeps } from "../src/auto-service.ts";
import { isRestakeButton, isRestakeCommand, lockFirst } from "../src/bot.ts";
import {
  buildRedeem,
  ensureHelper,
  grantProblem,
  loadHelper,
  normalizeSignature,
  runAutoRestake,
  smartAccountProblem,
  suggestedBudget,
  gasPerRun,
  GAS_PER_RUN,
} from "../src/full-auto.ts";
import type { RestakeService } from "../src/restake.ts";
import { runScheduledRestakes } from "../src/schedule.ts";
import { Store, type AutoGrant, type SignRequest } from "../src/store.ts";

const NOW = 1_800_000_000;
const LOCK = 1440;
const owner = privateKeyToAccount(generatePrivateKey());
const helper = privateKeyToAccount(generatePrivateKey());
const stranger = privateKeyToAccount(generatePrivateKey());

const stake = (node: bigint, lockDays = LOCK) => ({
  to: icnProtocol.address,
  data: encodeFunctionData({ abi: hpDelegationAbi, functionName: "delegateCollateral", args: [node, 10n ** 18n, BigInt(lockDays * ONE_DAY)] }),
  label: `Stake on #${node}`,
});
const HASH: Hex = `0x${"cd".repeat(32)}`;
/** A CollateralDelegated log for the owner on this node, as ICN emits it. */
function stakeEvent(nodeId = 8n) {
  return {
    address: icnProtocol.address,
    topics: encodeEventTopics({ abi: hpDelegationAbi, eventName: "CollateralDelegated", args: { nodeId, delegator: owner.address, amount: 10n ** 18n } }),
    data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [1n, 1_921_307_289n]),
  };
}
const plan = (...calls: ReturnType<typeof stake>[]) =>
  ({ calls, total: 10n ** 18n, allocations: [{ nodeId: 8n, linkAmount: 0n, icntAmount: 1n }], lockDays: LOCK } as unknown as RestakePlan);

/** A store with chat 1 watching the owner, restaking on #8 for 4 years, and a grant (pending or signed). */
async function storeWithGrant(sign: "owner" | "stranger" | "none" = "owner", nodes = [8n], validUntil = NOW + 180 * ONE_DAY, file = ":memory:") {
  const store = new Store(file);
  store.ensureChat(1);
  store.addWatch(1, owner.address, "main");
  store.setRestakeTargets(1, owner.address, [{ nodeId: 8n, weight: 1 }]);
  store.setRestakeLock(1, owner.address, LOCK);
  store.setSchedule(1, owner.address, "off");
  const g = buildHelperGrant({ owner: owner.address, helper: helper.address, nodeIds: nodes, lockDays: LOCK, validUntil, salt: 7n });
  const id = store.createGrant({
    chatId: 1, address: owner.address, helper: helper.address, nodeIds: nodes, lockDays: LOCK, validUntil, budget: 0n,
    delegation: g.delegation, groups: g.groups, createdAt: NOW,
  });
  if (sign !== "none") {
    const signer = sign === "owner" ? owner : stranger;
    store.activateGrant(id, await signer.signTypedData(delegationTypedData(g.delegation)), NOW);
  }
  return { store, grantId: id, grant: store.getGrant(id)! };
}

function fakeClient(o: { code?: string; simOk?: boolean; balance?: bigint; receipt?: "success" | "reverted" } = {}) {
  return {
    getCode: vi.fn(async () => o.code ?? statelessDeleGatorCode),
    readContract: vi.fn(async () => 0n),
    getBalance: vi.fn(async () => o.balance ?? 10n ** 16n),
    getGasPrice: vi.fn(async () => 10_000_000n),
    getBlockNumber: vi.fn(async () => 100n),
    simulateBlocks: vi.fn(async () => [{ calls: [{ status: o.simOk === false ? "failure" : "success", data: "0x", gasUsed: 400_000n }] }]),
    waitForTransactionReceipt: vi.fn(async () => ({ status: o.receipt ?? "success", transactionHash: HASH, logs: [stakeEvent()] })),
  } as unknown as IcnClient;
}

describe("helper key", () => {
  it("is created once, readable only by the user, and never overwritten", () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), "icn-helper-")), "data", "helper.key");
    expect(loadHelper(file)).toBeUndefined();
    const a = ensureHelper(file);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const key = readFileSync(file, "utf8");
    expect(ensureHelper(file).address).toBe(a.address);
    expect(readFileSync(file, "utf8")).toBe(key);
    expect(loadHelper(file)!.address).toBe(a.address);
  });
});

describe("checks", () => {
  it("normalizes v = 0/1 signatures and rejects anything else", () => {
    const body = "ab".repeat(64);
    expect(normalizeSignature(`0x${body}00`)).toBe(`0x${body}1b`);
    expect(normalizeSignature(`0x${body}1c`)).toBe(`0x${body}1c`);
    expect(normalizeSignature(`0x${body}05`)).toBeUndefined();
    expect(normalizeSignature("0x1234")).toBeUndefined();
  });

  it("explains a wallet that isn't (or is no longer) a MetaMask smart account", () => {
    expect(smartAccountProblem("metamask")).toBeUndefined();
    expect(smartAccountProblem("none")).toMatch(/"Smart account" and turn it on for Base/);
    expect(smartAccountProblem("other")).toMatch(/another wallet app/);
  });

  it("only uses a grant for its own nodes, lock and dates", async () => {
    const { grant } = await storeWithGrant();
    expect(grantProblem(grant, [8n], LOCK, NOW)).toBeUndefined();
    expect(grantProblem(grant, [8n, 9n], LOCK, NOW)).toMatch(/#9/);
    expect(grantProblem(grant, [8n], 360, NOW)).toMatch(/1440-day lock/);
    expect(grantProblem(grant, [8n], LOCK, grant.validUntil)).toMatch(/ended/);
  });

  it("suggests a budget of the expected ICNT rewards plus half, in whole ICNT", () => {
    expect(suggestedBudget(0n, 180)).toBe(0n);
    expect(suggestedBudget(2n * 10n ** 18n, 180)).toBe(540n * 10n ** 18n);
    expect(suggestedBudget(10n ** 15n, 10)).toBe(10n ** 18n); // 0.015 rounds up to 1
  });

  it("refuses to build a redeem for a call the permission doesn't allow", async () => {
    const { grant } = await storeWithGrant();
    expect("data" in buildRedeem(grant, plan(stake(8n)))).toBe(true);
    expect(buildRedeem(grant, plan(stake(9n)))).toEqual({ refused: expect.stringContaining("isn't allowed") });
    expect(buildRedeem(grant, plan(stake(8n, 360)))).toEqual({ refused: expect.stringContaining("isn't allowed") }); // wrong lock
  });
});

describe("runAutoRestake", () => {
  const run = async (grant: AutoGrant, client: IcnClient, p = plan(stake(8n))) => {
    const send = vi.fn(async (_tx: { to: string; data: Hex; gas: bigint }): Promise<Hex> => `0x${"cd".repeat(32)}`);
    const result = await runAutoRestake({ client, helper, sendTransaction: send }, grant, p);
    return { result, send };
  };

  it("simulates from the helper, then sends one transaction to the DelegationManager", async () => {
    const { grant } = await storeWithGrant();
    const client = fakeClient();
    const { result, send } = await run(grant, client);
    expect(result.ok).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0]).toMatchObject({ to: delegationManager.address });
    const sim = (vi.mocked(client.simulateBlocks).mock.calls[0] as unknown as [{ blocks: { calls: { from: string }[] }[] }])[0].blocks[0]!.calls[0]!;
    expect(sim.from).toBe(helper.address);
  });

  it("sends nothing when the stored permission isn't signed by the wallet", async () => {
    const { grant } = await storeWithGrant("stranger");
    const { result, send } = await run(grant, fakeClient());
    expect(result).toEqual({ ok: false, problem: expect.stringMatching(/isn't signed by this wallet/) });
    expect(send).not.toHaveBeenCalled();
  });

  it("sends nothing when the wallet isn't a MetaMask smart account any more", async () => {
    const { grant } = await storeWithGrant();
    const { result, send } = await run(grant, fakeClient({ code: "0xef0100" + "12".repeat(20) }));
    expect(result).toEqual({ ok: false, problem: expect.stringMatching(/another wallet app/) });
    expect(send).not.toHaveBeenCalled();
  });

  it("sends nothing when the test run fails or the helper can't pay gas", async () => {
    const { grant } = await storeWithGrant();
    const failed = await run(grant, fakeClient({ simOk: false }));
    expect(failed.result).toEqual({ ok: false, problem: expect.stringMatching(/test run/) });
    expect(failed.send).not.toHaveBeenCalled();
    const broke = await run(grant, fakeClient({ balance: 0n }));
    expect(broke.result).toEqual({ ok: false, problem: expect.stringMatching(/not enough for gas/) });
    expect(broke.send).not.toHaveBeenCalled();
  });

  it("sends nothing for a call outside the permission", async () => {
    const { grant } = await storeWithGrant();
    const { result, send } = await run(grant, fakeClient(), plan(stake(8n), stake(9n)));
    expect(result.ok).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it("only counts the reported transaction itself, never a replacement", async () => {
    const { grant } = await storeWithGrant();
    const client = fakeClient();
    vi.mocked(client.waitForTransactionReceipt).mockResolvedValue({ status: "success", transactionHash: "0x34", logs: [stakeEvent()] } as never);
    expect((await run(grant, client)).result).toMatchObject({ ok: false, pending: true });
    expect(client.waitForTransactionReceipt).toHaveBeenCalledWith(expect.objectContaining({ checkReplacement: false }));
  });

  it.each([[], [stakeEvent(9n)]].map((logs) => ({ logs })))("needs the planned stake events in the receipt ($logs.length logs)", async ({ logs }) => {
    const { grant } = await storeWithGrant();
    const client = fakeClient();
    vi.mocked(client.waitForTransactionReceipt).mockResolvedValue({ transactionHash: HASH, status: "success", logs } as never);
    expect((await run(grant, client)).result).toMatchObject({ ok: false, review: true });
  });

  it("treats a receipt that doesn't come in time as unresolved, not failed", async () => {
    const { grant } = await storeWithGrant();
    const client = fakeClient();
    vi.mocked(client.waitForTransactionReceipt).mockRejectedValue(new Error("timeout"));
    expect((await run(grant, client)).result).toMatchObject({ ok: false, pending: true, sent: HASH });
  });

  it("reports a transaction that failed on chain", async () => {
    const { grant } = await storeWithGrant();
    const { result } = await run(grant, fakeClient({ receipt: "reverted" }));
    expect(result).toMatchObject({ ok: false, problem: "the transaction failed on chain", sent: expect.any(String) });
  });
});

describe("store grants", () => {
  it("activates a grant once, replaces the previous one and revokes all", async () => {
    const { store, grantId } = await storeWithGrant();
    expect(store.activeGrant(1, owner.address, NOW)!.id).toBe(grantId);
    expect(store.activeGrant(2, owner.address, NOW)).toBeUndefined(); // other chats can't use it
    expect(store.activateGrant(grantId, "0x", NOW)).toBe(false);
    const g = buildHelperGrant({ owner: owner.address, helper: helper.address, nodeIds: [8n], lockDays: LOCK, validUntil: NOW + ONE_DAY, salt: 8n });
    const second = store.createGrant({ chatId: 1, address: owner.address, helper: helper.address, nodeIds: [8n], lockDays: LOCK, validUntil: NOW + ONE_DAY, budget: 5n, delegation: g.delegation, groups: g.groups, createdAt: NOW });
    expect(store.activateGrant(second, await owner.signTypedData(delegationTypedData(g.delegation)), NOW)).toBe(true);
    expect(store.getGrant(grantId)!.status).toBe("revoked");
    expect(store.activeGrant(1, owner.address, NOW)!.id).toBe(second);
    expect(store.activeGrant(1, owner.address, NOW + ONE_DAY)).toBeUndefined(); // ended
    expect(store.signedGrants(1, owner.address).map((x) => x.id)).toEqual([second, grantId]);
    expect(store.revokeGrants(1, owner.address).map((x) => x.id)).toEqual([second]);
    expect(store.activeGrant(1, owner.address, NOW)).toBeUndefined();
  });

  it("keeps the kind and grant of a sign request", () => {
    const store = new Store(":memory:");
    store.ensureChat(1);
    store.createSignRequest({ id: "a".repeat(32), chatId: 1, address: owner.address, summary: "s", calls: [], createdAt: 0, expiresAt: 1, kind: "grant", grantId: 3 });
    store.createSignRequest({ id: "b".repeat(32), chatId: 1, address: owner.address, summary: "s", calls: [], createdAt: 0, expiresAt: 1 });
    expect(store.getSignRequest("a".repeat(32))).toMatchObject({ kind: "grant", grantId: 3 });
    expect(store.getSignRequest("b".repeat(32))).toMatchObject({ kind: "restake", grantId: null });
    // An open setup link doesn't hold back scheduled restakes; an open restake link does.
    expect(store.hasOpenSignRequest(1, owner.address, 0)).toBe(true);
    store.updateSignRequest("b".repeat(32), "sent");
    store.updateSignRequest("b".repeat(32), "done");
    expect(store.hasOpenSignRequest(1, owner.address, 0)).toBe(false);
  });
});

describe("AutoService", () => {
  function service(store: Store, client: IcnClient, extra: Partial<AutoServiceDeps> = {}) {
    const notify = vi.fn(async () => {});
    const restake = {
      read: vi.fn(async () => ({})),
      nodes: vi.fn(async () => []),
      pace: vi.fn(async () => ({ linkPerDay: 0n, icntPerDay: 10n ** 18n, perDay: 10n ** 18n })),
      checkTargets: vi.fn(async () => undefined),
    } as unknown as RestakeService;
    const auto = new AutoService({
      store, client, restake, signPort: 8787, notify, now: () => NOW,
      helper: () => helper, ensureHelper: () => helper,
      prepareTransaction: vi.fn(async () => ({ nonce: 7, hash: HASH, raw: "0x02" as Hex, broadcast: async () => HASH })),
      sendRaw: vi.fn(async (): Promise<Hex> => HASH),
      ...extra,
    });
    return { auto, notify, restake };
  }

  /** A client that also answers the receipt checks on later polls. */
  function pendingClient(o: { receipt?: "success" | "empty" | "missing" | "error"; known?: boolean; nonceUsed?: boolean; blockTime?: number; disabled?: boolean } = {}) {
    return Object.assign(fakeClient(), {
      getTransactionReceipt: vi.fn(async () => {
        if (o.receipt === "error") throw new Error("offline");
        if (!o.receipt || o.receipt === "missing") throw new TransactionReceiptNotFoundError({ hash: HASH });
        return { status: "success", transactionHash: HASH, logs: o.receipt === "empty" ? [] : [stakeEvent()], gasUsed: 123n };
      }),
      getBlock: vi.fn(async () => ({ number: 123n, timestamp: BigInt(o.blockTime ?? NOW) })),
      getTransactionCount: vi.fn(async () => (o.nonceUsed ? 8 : 7)),
      getTransaction: vi.fn(async () => {
        if (o.known) return { hash: HASH };
        throw new TransactionNotFoundError({ hash: HASH });
      }),
      readContract: vi.fn(async () => (o.disabled ? true : 0n)),
    }) as unknown as IcnClient;
  }
  const record = (store: Store, grantId: number, createdAt = NOW) =>
    store.recordAutoSend({ address: owner.address, chatId: 1, hash: HASH, raw: "0x02", helper: helper.address, nonce: 7, grantId, nodes: [8n] }, createdAt);

  it("says when the permission has ended, for 30 days, and not after a revoke", async () => {
    const end = NOW + 10 * ONE_DAY;
    const { store } = await storeWithGrant("owner", [8n], end);
    const at = (t: number) => service(store, fakeClient(), { now: () => t }).auto.run(1, owner.address);
    expect(await at(end + ONE_DAY)).toMatchObject({ kind: "fallback", reason: expect.stringContaining("permission ended on") });
    expect(store.endedGrant(1, owner.address, end + ONE_DAY)).toBeDefined();
    expect(await at(end + 31 * ONE_DAY)).toBeUndefined(); // long ago: no more reminders
    store.revokeGrants(1, owner.address);
    expect(await at(end + ONE_DAY)).toBeUndefined(); // turned off on purpose: nothing to explain
  });

  it.each(["pause", "revoke"])("stops a signed transaction before sending on %s", async (change) => {
    const { store } = await storeWithGrant();
    const broadcast = vi.fn(async (): Promise<Hex> => HASH);
    const { auto, restake } = service(store, fakeClient(), {
      prepareTransaction: async () => {
        if (change === "pause") store.setPaused(1, true);
        else store.revokeGrants(1, owner.address);
        return { nonce: 7, hash: HASH, raw: "0x02", broadcast };
      },
    });
    vi.mocked(restake.read).mockResolvedValue(makeSnapshot({ address: owner.address }));
    expect(await auto.run(1, owner.address)).toMatchObject({ kind: "notice", text: expect.stringContaining("stopped before sending") });
    expect(broadcast).not.toHaveBeenCalled();
    expect(store.pendingAuto()).toHaveLength(0);
  });

  it("saves the send before it goes out, waits on it, and settles a late receipt once, also after a restart", async () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), "icn-pending-")), "db.sqlite");
    const { store } = await storeWithGrant("owner", [8n], NOW + 180 * ONE_DAY, file);
    const client = fakeClient();
    vi.mocked(client.waitForTransactionReceipt).mockRejectedValue(new Error("timeout"));
    const broadcast = vi.fn(async (): Promise<Hex> => {
      expect(store.pendingAutoFor(owner.address)?.hash).toBe(HASH); // saved first
      return HASH;
    });
    const { auto, restake } = service(store, client, { prepareTransaction: async () => ({ nonce: 7, hash: HASH, raw: "0x02", broadcast }) });
    vi.mocked(restake.read).mockResolvedValue(makeSnapshot({ address: owner.address }));
    expect(await auto.run(1, owner.address)).toMatchObject({ kind: "notice", text: expect.stringContaining("not confirmed yet") });
    expect(await auto.run(1, owner.address)).toMatchObject({ kind: "notice", text: expect.stringContaining("still waiting") });
    expect(broadcast).toHaveBeenCalledOnce();
    store.close();

    const reopened = new Store(file);
    expect(reopened.pendingAutoFor(owner.address)).toMatchObject({ hash: HASH, raw: "0x02", nonce: 7, nodes: [8n] });
    const after = service(reopened, pendingClient({ receipt: "success" }));
    await after.auto.reconcile();
    await after.auto.reconcile();
    expect(after.notify).toHaveBeenCalledOnce();
    expect(after.notify).toHaveBeenCalledWith(1, expect.stringContaining("confirmed on Base"));
    expect(reopened.pendingAuto()).toHaveLength(0);
    expect(reopened.getRestakeSettings(1, owner.address)?.run).toBe(1); // next turn
    reopened.close();
  });

  it("forgets a send the network refused outright, and offers the link instead", async () => {
    const { store } = await storeWithGrant();
    const client = pendingClient({ known: false });
    const { auto, restake } = service(store, client, {
      prepareTransaction: async () => ({ nonce: 7, hash: HASH, raw: "0x02", broadcast: async () => { throw new Error("insufficient funds"); } }),
    });
    vi.mocked(restake.read).mockResolvedValue(makeSnapshot({ address: owner.address }));
    expect(await auto.run(1, owner.address)).toMatchObject({ kind: "fallback", reason: expect.stringContaining("insufficient funds") });
    expect(store.pendingAuto()).toHaveLength(0);
  });

  it("keeps a send when the lookup after a failed broadcast fails too", async () => {
    const { store } = await storeWithGrant();
    const client = Object.assign(pendingClient(), { getTransaction: vi.fn(async () => { throw new Error("timeout"); }) });
    const { auto, restake } = service(store, client, {
      prepareTransaction: async () => ({ nonce: 7, hash: HASH, raw: "0x02", broadcast: async () => { throw new Error("timeout"); } }),
    });
    vi.mocked(restake.read).mockResolvedValue(makeSnapshot({ address: owner.address }));
    expect(await auto.run(1, owner.address)).toMatchObject({ kind: "notice" });
    expect(store.pendingAutoFor(owner.address)?.hash).toBe(HASH);
  });

  it("holds every wallet's Auto run while a send from the gas account is open", async () => {
    const { store, grantId } = await storeWithGrant();
    const other = privateKeyToAccount(generatePrivateKey());
    store.recordAutoSend({ address: other.address, chatId: 1, hash: HASH, raw: "0x02", helper: helper.address, nonce: 7, grantId, nodes: [8n] });
    const prepareTransaction = vi.fn();
    const { auto } = service(store, fakeClient(), { prepareTransaction });
    expect(await auto.run(1, owner.address)).toMatchObject({ kind: "notice", text: expect.stringContaining("another wallet") });
    expect(prepareTransaction).not.toHaveBeenCalled();
  });

  it("keeps waiting on a send the network may have, even if sending reported an error", async () => {
    const { store } = await storeWithGrant();
    const { auto, restake } = service(store, pendingClient({ known: true }), {
      prepareTransaction: async () => ({ nonce: 7, hash: HASH, raw: "0x02", broadcast: async () => { throw new Error("timeout"); } }),
    });
    vi.mocked(restake.read).mockResolvedValue(makeSnapshot({ address: owner.address }));
    expect(await auto.run(1, owner.address)).toMatchObject({ kind: "notice" });
    expect(store.pendingAutoFor(owner.address)?.hash).toBe(HASH);
  });

  it.each([
    { name: "still in the network", o: { known: true }, settled: false, paused: false, resent: false },
    { name: "an RPC error", o: { receipt: "error" as const }, settled: false, paused: false, resent: false },
    { name: "dropped: sent again", o: {}, settled: false, paused: false, resent: true },
    { name: "dropped for over a day", o: {}, age: ONE_DAY + 1, settled: true, paused: false, resent: false },
    { name: "its place taken by another transaction", o: { nonceUsed: true }, settled: true, paused: true, resent: false },
    { name: "the permission cancelled", o: { disabled: true }, settled: true, paused: false, resent: false },
    { name: "the permission ended", o: { blockTime: NOW + 200 * ONE_DAY }, settled: true, paused: false, resent: false },
  ])("a missing receipt: $name", async ({ o, age, settled, paused, resent }) => {
    const { store, grantId } = await storeWithGrant();
    record(store, grantId, NOW - (age ?? 60));
    const { auto, notify } = service(store, pendingClient(o));
    const sendRaw = vi.fn(async (): Promise<Hex> => HASH);
    (auto as unknown as { d: AutoServiceDeps }).d.sendRaw = sendRaw;
    await auto.reconcile();
    expect(store.pendingAutoFor(owner.address) === undefined).toBe(settled);
    expect(store.getChat(1)?.paused).toBe(paused);
    expect(store.getRestakeSettings(1, owner.address)?.run).toBe(0); // never counted as a restake
    expect(sendRaw).toHaveBeenCalledTimes(resent ? 1 : 0);
    if (resent) expect(sendRaw).toHaveBeenCalledWith("0x02");
    expect(notify).toHaveBeenCalledTimes(settled ? 1 : 0);
  });

  it("pauses, without counting, when a late receipt has no matching stake events", async () => {
    const { store, grantId } = await storeWithGrant();
    record(store, grantId);
    await service(store, pendingClient({ receipt: "empty" })).auto.reconcile();
    expect(store.pendingAuto()).toHaveLength(0);
    expect(store.getChat(1)?.paused).toBe(true);
    expect(store.getRestakeSettings(1, owner.address)?.run).toBe(0);
  });

  it("counts a budget-only skip as skipped, and still sends its notice", async () => {
    const { store } = await storeWithGrant();
    store.setSchedule(1, owner.address, "daily", 0, NOW - ONE_DAY);
    const { auto, restake } = service(store, fakeClient());
    vi.mocked(restake.read).mockResolvedValue(makeSnapshot({ address: owner.address, linkStakes: [] }));
    const send = vi.fn(async () => {});
    const result = await runScheduledRestakes({ store, auto: auto.run.bind(auto), now: () => NOW, send, propose: vi.fn(), sendProposal: vi.fn() });
    expect(result).toMatchObject({ skipped: 1, automatic: 0 });
    expect(send).toHaveBeenCalledWith(1, expect.stringContaining("budget"));
  });

  it("runs Auto mode one at a time, so /auto now can't overlap a scheduled run", async () => {
    const { store } = await storeWithGrant();
    const { auto, restake } = service(store, fakeClient());
    let active = 0, most = 0;
    vi.mocked(restake.read).mockImplementation((async () => {
      active++; most = Math.max(most, active);
      await new Promise((r) => setTimeout(r, 20));
      active--;
      throw new Error("read failed"); // a failed run must still let the next one go
    }) as never);
    const results = await Promise.allSettled([auto.run(1, owner.address), auto.run(1, owner.address, { ignoreMin: true }), auto.run(1, owner.address)]);
    expect(results.map((r) => r.status)).toEqual(["rejected", "rejected", "rejected"]);
    expect(restake.read).toHaveBeenCalledTimes(3);
    expect(most).toBe(1);
  });

  it("won't set up a wallet that isn't a MetaMask smart account", async () => {
    const { store } = await storeWithGrant("none");
    const { auto } = service(store, fakeClient({ code: "0x" }));
    expect((await auto.setup(1, owner.address)).text).toMatch(/"Smart account" and turn it on for Base/);
  });

  it("sets up a permission for the chosen nodes and lock, with a budget step and a setup link", async () => {
    const store = new Store(":memory:");
    store.ensureChat(1);
    store.addWatch(1, owner.address, "main");
    store.setRestakeTargets(1, owner.address, [{ nodeId: 8n, weight: 1 }, { nodeId: 1n, weight: 1 }]);
    store.setRestakeLock(1, owner.address, LOCK);
    const { auto } = service(store, fakeClient());
    const r = await auto.setup(1, owner.address, 30);
    expect(r.explain).toBe(true);
    expect(r.text).toMatch(/not your wallet/);
    expect(r.choices).toEqual({ address: owner.address, grantDays: 30, lockDays: LOCK });
    expect(r.text).not.toMatch(/unlimited/);
    expect(r.url).toMatch(/^http:\/\/127\.0\.0\.1:8787\/auto\/[0-9a-f]{32}$/);
    expect(r.text).toMatch(/Sign in Rabby/);
    const request = store.getSignRequest(r.url!.split("/").pop()!)!;
    expect(request).toMatchObject({ kind: "grant", status: "open" });
    expect(request.calls).toHaveLength(1); // the ICNT budget
    const grant = store.getGrant(request.grantId!)!;
    expect(grant).toMatchObject({ status: "pending", lockDays: LOCK, validUntil: NOW + 30 * ONE_DAY, budget: 45n * 10n ** 18n });
    expect(grant.nodeIds).toEqual([8n, 1n]);
    const setup = auto.describeSetup(request)!;
    expect(setup).toMatchObject({ kind: "grant", grantStatus: "pending", nodes: [8, 1] });
    expect((setup.typedData as { message: { delegator: string } }).message.delegator).toBe(owner.address);
    // What the page hands the wallet (JSON, salt as a decimal string) hashes to what the contract checks.
    const sent = JSON.parse(JSON.stringify(setup.typedData)) as { domain: never; types: Record<string, unknown>; message: { salt: string } & Record<string, unknown> };
    const { EIP712Domain: _domainType, ...types } = sent.types;
    const walletView = { domain: sent.domain, types, primaryType: "Delegation", message: { ...sent.message, salt: BigInt(sent.message.salt) } };
    const asWalletSees = hashTypedData(walletView as unknown as Parameters<typeof hashTypedData>[0]);
    expect(asWalletSees).toBe(hashTypedData(delegationTypedData(grant.delegation)));
  });

  it("accepts only the wallet's own signature, then turns Auto mode on weekly and tells the chat", async () => {
    const { store, grantId, grant } = await storeWithGrant("none");
    const { auto, notify } = service(store, fakeClient());
    const id = "c".repeat(32);
    store.createSignRequest({ id, chatId: 1, address: owner.address, summary: "s", calls: [], createdAt: NOW, expiresAt: NOW + 600, kind: "grant", grantId });
    const request = store.getSignRequest(id) as SignRequest;
    const typed = delegationTypedData(grant.delegation);
    expect(await auto.acceptSignature(request, await stranger.signTypedData(typed))).toEqual({ ok: false, error: expect.stringMatching(/isn't from/) });
    expect(store.activeGrant(1, owner.address, NOW)).toBeUndefined();
    expect(await auto.acceptSignature(request, await owner.signTypedData(typed))).toEqual({ ok: true });
    expect(store.activeGrant(1, owner.address, NOW)!.id).toBe(grantId);
    expect(store.getSchedule(1, owner.address)!.frequency).toBe("weekly");
    expect(notify).toHaveBeenCalledWith(1, expect.stringContaining("Permission signed"), { check: owner.address });
    expect((await auto.acceptSignature(request, await owner.signTypedData(typed))).ok).toBe(false); // once
  });

  it("keeps an activated permission and says so when the Telegram message fails", async () => {
    const { store, grantId, grant } = await storeWithGrant("none");
    const { auto, notify } = service(store, fakeClient());
    notify.mockRejectedValueOnce(new Error("offline"));
    const id = "f".repeat(32);
    store.createSignRequest({ id, chatId: 1, address: owner.address, summary: "setup", calls: [], createdAt: NOW, expiresAt: NOW + 600, kind: "grant", grantId });
    const signature = await owner.signTypedData(delegationTypedData(grant.delegation));
    expect(await auto.acceptSignature(store.getSignRequest(id)!, signature)).toEqual({ ok: true, notificationFailed: true });
    expect(store.activeGrant(1, owner.address, NOW)?.id).toBe(grantId);
  });

  it("won't take a signature while the allowance is above the budget, and takes it after the budget step", async () => {
    const { store, grantId, grant } = await storeWithGrant("none"); // budget 0
    const client = fakeClient();
    let allowance = 5n * 10n ** 18n;
    const original = client.readContract;
    vi.mocked(client.readContract).mockImplementation((async (a: { functionName: string }) =>
      (a.functionName === "allowance" ? allowance : (original as (x: unknown) => Promise<unknown>)(a))) as never);
    const { auto } = service(store, client);
    const id = "d".repeat(32);
    store.createSignRequest({ id, chatId: 1, address: owner.address, summary: "s", calls: [{ to: "0x1", data: "0x095ea7b3", label: "budget" }], createdAt: NOW, expiresAt: NOW + 600, kind: "grant", grantId });
    const signature = await owner.signTypedData(delegationTypedData(grant.delegation));
    const before = await auto.acceptSignature(store.getSignRequest(id) as SignRequest, signature);
    expect(before).toEqual({ ok: false, error: expect.stringMatching(/won't take the permission[^]*\/auto setup/) });
    expect(store.activeGrant(1, owner.address, NOW)).toBeUndefined();
    allowance = 0n; // the budget step went through and the page reported it
    store.updateSignRequest(id, "sent", ["0xab"]);
    expect(await auto.acceptSignature(store.getSignRequest(id) as SignRequest, signature)).toEqual({ ok: true });
    expect(store.activeGrant(1, owner.address, NOW)!.id).toBe(grantId);
  });

  it("warns once when the allowance is raised above the budget outside the bot, and again after it was fixed", async () => {
    const { store } = await storeWithGrant(); // active, budget 0
    const client = fakeClient();
    let allowance = 0n;
    vi.mocked(client.readContract).mockImplementation((async (a: { functionName: string }) => (a.functionName === "allowance" ? allowance : 0n)) as never);
    const { auto, notify } = service(store, client);
    await auto.checkAllowances();
    expect(notify).not.toHaveBeenCalled();
    allowance = 2n ** 256n - 1n;
    await auto.checkAllowances();
    await auto.checkAllowances();
    expect(notify).toHaveBeenCalledOnce();
    expect(notify).toHaveBeenCalledWith(1, expect.stringMatching(/raised outside this bot[^]*unlimited[^]*\/auto revoke/));
    allowance = 0n;
    await auto.checkAllowances();
    allowance = 9n;
    await auto.checkAllowances();
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it("changes the budget only once Base shows it, and retries an alert Telegram didn't deliver", async () => {
    const { store } = await storeWithGrant(); // active, budget 0
    const client = fakeClient();
    let allowance = 0n;
    vi.mocked(client.readContract).mockImplementation((async (a: { functionName: string }) => (a.functionName === "allowance" ? allowance : 0n)) as never);
    const notify = vi.fn(async (_c: number, _t: string): Promise<void> => { throw new Error("telegram down"); });
    const { auto } = service(store, client, { notify });
    auto.budget(1, owner.address, 20n * 10n ** 18n); // link made, not sent yet
    expect(store.activeGrant(1, owner.address, NOW)!.budget).toBe(0n);
    allowance = 20n * 10n ** 18n; // the user sent it while the bot couldn't confirm
    await auto.checkAllowances();
    expect(store.activeGrant(1, owner.address, NOW)!.budget).toBe(20n * 10n ** 18n);
    expect(notify).not.toHaveBeenCalled();
    auto.budget(1, owner.address, 5n * 10n ** 18n); // and a lower one, also sent unconfirmed
    allowance = 5n * 10n ** 18n;
    await auto.checkAllowances();
    expect(store.activeGrant(1, owner.address, NOW)!.budget).toBe(5n * 10n ** 18n);
    allowance = 2n ** 256n - 1n; // then an "approve max" elsewhere, while Telegram fails
    await expect(auto.checkAllowances()).rejects.toThrow("telegram down");
    notify.mockImplementation(async () => {});
    await auto.checkAllowances();
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it("confirms a budget change and a revoke by reading Base, not from the transaction", async () => {
    const { store } = await storeWithGrant(); // one signed permission
    const client = fakeClient();
    let allowance = 7n * 10n ** 18n;
    let disabled = false;
    vi.mocked(client.readContract).mockImplementation((async (a: { functionName: string }) =>
      (a.functionName === "allowance" ? allowance : a.functionName === "disabledDelegations" ? disabled : 0n)) as never);
    const { auto } = service(store, client);
    const budgetReq = { id: "e".repeat(32), chatId: 1, address: owner.address, summary: "s", createdAt: NOW, expiresAt: NOW + 600, status: "done", txHashes: [], kind: "budget", grantId: null,
      calls: [{ to: "0x1", data: `0x095ea7b3${"0".repeat(64)}${(7n * 10n ** 18n).toString(16).padStart(64, "0")}`, label: "budget" }] } as SignRequest;
    expect(await auto.confirmBudget(budgetReq)).toMatch(/^✅[^]*7(\.00)? ICNT/);
    expect(store.activeGrant(1, owner.address, NOW)!.budget).toBe(7n * 10n ** 18n);
    allowance = 3n;
    expect(await auto.confirmBudget(budgetReq)).toMatch(/^⚠️/);
    const revokeReq = { ...budgetReq, kind: "revoke", calls: [] } as SignRequest;
    allowance = 0n;
    expect(await auto.confirmRevoke(revokeReq)).toMatch(/^⚠️ [^]*1 permission is still valid on Base/);
    disabled = true;
    expect(await auto.confirmRevoke(revokeReq)).toMatch(/^✅ [^]*Checked on Base/);
  });

  it("cancels every signed permission still valid on Base, including one a newer setup replaced", async () => {
    const { store } = await storeWithGrant(); // the first permission, signed
    const g2 = buildHelperGrant({ owner: owner.address, helper: helper.address, nodeIds: [8n], lockDays: LOCK, validUntil: NOW + 30 * ONE_DAY, salt: 9n });
    const id2 = store.createGrant({
      chatId: 1, address: owner.address, helper: helper.address, nodeIds: [8n], lockDays: LOCK, validUntil: NOW + 30 * ONE_DAY, budget: 0n,
      delegation: g2.delegation, groups: g2.groups, createdAt: NOW,
    });
    store.activateGrant(id2, await owner.signTypedData(delegationTypedData(g2.delegation)), NOW); // replaces the first
    expect(store.activeGrant(1, owner.address, NOW)!.id).toBe(id2);
    const client = fakeClient();
    vi.mocked(client.readContract).mockImplementation((async (a: { functionName: string }) => (a.functionName === "allowance" ? 146n * 10n ** 18n : false)) as never);
    const r = await service(store, client).auto.revoke(1, owner.address);
    const request = store.getSignRequest(r.url!.split("/").pop()!)!;
    const disables = request.calls.filter((c) => c.data.startsWith("0x49934047"));
    expect(disables).toHaveLength(2); // both permissions, so neither can be used on Base
    expect(request.calls).toHaveLength(3); // plus the ICNT budget back to 0
  });

  it("revokes locally at once and offers to cancel on Base", async () => {
    const { store } = await storeWithGrant();
    const client = fakeClient();
    vi.mocked(client.readContract).mockImplementation((async (a: { functionName: string }) => (a.functionName === "allowance" ? 5n * 10n ** 18n : false)) as never);
    const { auto } = service(store, client);
    const r = await auto.revoke(1, owner.address);
    expect(store.activeGrant(1, owner.address, NOW)).toBeUndefined();
    expect(r.url).toMatch(/\/sign\//);
    const request = store.getSignRequest(r.url!.split("/").pop()!)!;
    expect(request.kind).toBe("revoke");
    expect(request.calls.map((c) => c.to.toLowerCase())).toEqual([delegationManager.address.toLowerCase(), expect.any(String)]);
    expect(request.calls[0]!.data.slice(0, 10)).toBe("0x49934047"); // disableDelegation, as sign.js allows
  });

  it("falls back to one tap when the permission no longer covers the chosen nodes", async () => {
    const { store } = await storeWithGrant("owner", [9n]);
    const { auto } = service(store, fakeClient());
    expect(await auto.run(1, owner.address)).toEqual({ kind: "fallback", reason: expect.stringMatching(/#8/) });
    expect(await auto.run(2, owner.address)).toBeUndefined(); // no Auto mode for that chat
  });
  it("with an unlimited ICNT allowance, lowers it to the budget in the same setup", async () => {
    const store = new Store(":memory:");
    store.ensureChat(1);
    store.addWatch(1, owner.address, "main");
    store.setRestakeTargets(1, owner.address, [{ nodeId: 8n, weight: 1 }]);
    store.setRestakeLock(1, owner.address, LOCK);
    const client = fakeClient();
    const original = client.readContract;
    vi.mocked(client.readContract).mockImplementation((async (a: { functionName: string }) =>
      (a.functionName === "allowance" ? 2n ** 256n - 1n : (original as (x: unknown) => Promise<unknown>)(a))) as never);
    const { auto } = service(store, client);
    const r = await auto.setup(1, owner.address, 90);
    expect(r.text).toMatch(/unlimited/);
    expect(r.text).toMatch(/lowers what ICN staking may take from your wallet from <b>unlimited<\/b>/);
    expect(r.text).toMatch(/<b>Steps<\/b>\n① [^]*\n\n② Confirm the transaction[^]*only after this/);
    expect(r.text).not.toMatch(/\n\n\n/);
    const request = store.getSignRequest(r.url!.split("/").pop()!)!;
    expect(request.calls).toHaveLength(1);
    expect(request.calls[0]!.label).toMatch(/^Lower what ICN staking may take from the wallet from unlimited/);
    const grant = store.getGrant(request.grantId!)!;
    expect(grant.budget < 2n ** 255n).toBe(true); // the suggestion, never the old "approve max"
    expect(request.calls[0]!.data.endsWith(grant.budget.toString(16).padStart(64, "0"))).toBe(true);
  });

  it("refuses to run while the wallet's ICNT allowance is above the budget", async () => {
    const { store } = await storeWithGrant(); // budget 0
    const client = fakeClient();
    vi.mocked(client.readContract).mockImplementation((async (a: { functionName: string }) => (a.functionName === "allowance" ? 5n * 10n ** 18n : 0n)) as never);
    const { auto } = service(store, client);
    expect(await auto.run(1, owner.address)).toEqual({ kind: "fallback", reason: expect.stringMatching(/more than your Auto mode ICNT budget/) });
    expect(allowanceProblem(2n ** 256n - 1n, 2n ** 256n - 1n)).toMatch(/unlimited/); // old grants: unlimited never passes
    expect(allowanceProblem(10n, 10n)).toBeUndefined();
  });

  it("says once in Telegram when ETH reaches an empty gas account", async () => {
    const { store } = await storeWithGrant();
    const client = fakeClient({ balance: 0n });
    const { auto, notify } = service(store, client);
    await auto.announceGas(); // empty: remembered, nothing said
    expect(notify).not.toHaveBeenCalled();
    vi.mocked(client.getBalance).mockResolvedValue(5n * 10n ** 14n); // 0.0005 ETH arrives
    await auto.announceGas();
    expect(notify).toHaveBeenCalledWith(1, expect.stringMatching(/Gas received[^]*✅ Gas account: 0.0005 ETH/), undefined);
    await auto.announceGas(); // only once
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("lists what's left before Auto mode can run, with a button to check again", async () => {
    const { store } = await storeWithGrant();
    const empty = service(store, fakeClient({ balance: 0n })).auto;
    const notReady = await empty.checklist(1, owner.address);
    expect(notReady.text).toMatch(/⬜ Gas account: 0 ETH/);
    expect(notReady.check).toBe(owner.address);
    const ready = await service(store, fakeClient()).auto.checklist(1, owner.address);
    expect(ready.text).toMatch(/✅ ICNT budget/);
    expect(ready.text).toMatch(/All set/);
    expect(ready.check).toBeUndefined();
  });
});

describe("scheduled runs with Auto mode", () => {
  const MON_9 = Date.UTC(2026, 11, 7, 9) / 1000;
  function setup() {
    const store = new Store(":memory:");
    store.ensureChat(1);
    store.addWatch(1, owner.address, "main");
    store.setRestakeTargets(1, owner.address, [{ nodeId: 8n, weight: 1 }]);
    store.setRestakeLock(1, owner.address, LOCK);
    store.setSchedule(1, owner.address, "weekly", 8, MON_9 - 2 * ONE_DAY);
    return store;
  }
  const sign = { kind: "sign" as const, text: "Restake 22 ICNT", url: "http://127.0.0.1:8787/sign/x", requestId: "x" };

  it("restakes on its own and doesn't send a sign link", async () => {
    const store = setup();
    const d = { store, now: () => MON_9, propose: vi.fn(async () => sign), sendProposal: vi.fn(async () => {}), send: vi.fn(async () => {}),
      auto: vi.fn(async () => ({ kind: "done" as const, text: "🤖 Restaked automatically" })) };
    expect(await runScheduledRestakes(d)).toEqual({ due: 1, automatic: 1, prepared: 0, skipped: 0, failed: 0 });
    expect(d.propose).not.toHaveBeenCalled();
    expect(d.send).toHaveBeenCalledWith(1, "🤖 Restaked automatically");
  });

  it("falls back to the one-tap link, saying why", async () => {
    const store = setup();
    const d = { store, now: () => MON_9, propose: vi.fn(async () => sign), sendProposal: vi.fn(async () => {}), send: vi.fn(async () => {}),
      auto: vi.fn(async () => ({ kind: "fallback" as const, reason: "the permission has ended" })) };
    expect(await runScheduledRestakes(d)).toMatchObject({ automatic: 0, prepared: 1 });
    expect(d.sendProposal).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ text: expect.stringMatching(/couldn't restake on its own: the permission has ended/) }));
  });

  it("skips quietly when there is nothing to restake", async () => {
    const store = setup();
    const d = { store, now: () => MON_9, propose: vi.fn(async () => sign), sendProposal: vi.fn(async () => {}), send: vi.fn(async () => {}),
      auto: vi.fn(async () => ({ kind: "quiet" as const })) };
    expect(await runScheduledRestakes(d)).toMatchObject({ skipped: 1, prepared: 0 });
    expect(d.send).not.toHaveBeenCalled();
    expect(d.propose).not.toHaveBeenCalled();
  });
});

describe("an open bot (no ALLOWED_CHAT_IDS)", () => {
  it("recognises the restake and Auto mode commands and buttons it must refuse", () => {
    for (const t of ["/restake", "/auto setup 30", "/auto@MyIcnBot now"]) expect(isRestakeCommand(t)).toBe(true);
    for (const t of ["/status", "/autox", "/add 0x1"]) expect(isRestakeCommand(t)).toBe(false);
    for (const d of ["rt:ab:1", "rf:ab:w", "au:ab:w", "ag:ab", "ad:ab:30:90", "ac:ab"]) expect(isRestakeButton(d)).toBe(true);
    expect(isRestakeButton("hk")).toBe(false);
    expect(lockFirst(42)).toMatch(/ALLOWED_CHAT_IDS=42/);
  });
});

describe("gasPerRun", () => {
  it("plans 4M gas before any real run, and never less", () => {
    expect(GAS_PER_RUN).toBe(4_000_000n);
    expect(gasPerRun(undefined)).toBe(4_000_000n);
    expect(gasPerRun(1_000_000n)).toBe(4_000_000n);
  });
  it("follows the largest real run plus a quarter", () => {
    expect(gasPerRun(3_850_921n)).toBe(4_813_651n);
    expect(gasPerRun(8_000_000n)).toBe(10_000_000n);
  });
});
