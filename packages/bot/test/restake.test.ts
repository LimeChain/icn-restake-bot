import { describe, expect, it } from "vitest";
import type { ScalerNodeSummary } from "@icn-agent-toolkit/core";
import { planRestake } from "@icn-agent-toolkit/restaker";
import { OTHER_NODES_SHOWN, describeSplit, parseNodeList, renderDone, renderLockPicker, renderNodePicker, renderProposal, toggleTarget } from "../src/restake.ts";
import { ICNT, NOW, makeSnapshot } from "../../core/test/fixtures.ts";

const node = (id: number, over: Partial<ScalerNodeSummary> = {}): ScalerNodeSummary => ({
  id: BigInt(id), name: `Node ${id}`, status: "Active", acceptsStake: true, stakerShare: 0n,
  totalStaked: BigInt(id) * 1_000n * ICNT, totalCapacity: 100n, utilizedCapacity: 0n, ...over,
});
// Fixture wallet stakes on node 7.
const all = [
  node(7, { status: "Booked", name: "FRA2" }),
  ...Array.from({ length: 10 }, (_, i) => node(20 + i)),
  node(40, { status: "Booked" }),
  node(41, { stakerShare: 10n ** 17n }),
  node(42, { status: "Registered" }),
  node(43, { acceptsStake: false, status: "Offboarded" }),
];

describe("node picker", () => {
  it("explains statuses and returns in plain words, lists your nodes first", () => {
    const v = renderNodePicker(all, makeSnapshot(), [{ nodeId: 7n, weight: 1 }]);
    expect(v.text).toContain("depends on the lock");
    expect(v.text).not.toContain("don't share income"); // node 41 shares in this fixture
    expect(renderNodePicker(all.filter((n) => n.stakerShare === 0n), makeSnapshot(), []).text).toContain("don't share income from customers");
    expect(v.text).toMatch(/Nodes you already stake on<\/b>\n✅ FRA2 \(#7\) · rented · you 1,000 ICNT of 7,000 ICNT/);
    expect(v.buttons[0]).toMatchObject({ nodeId: 7n, selected: true });
  });

  it("describes the split the restake will really use", () => {
    const two = [{ nodeId: 7n, weight: 1 }, { nodeId: 41n, weight: 1 }];
    expect(renderNodePicker(all, makeSnapshot(), two).text).toContain("taking turns, one node per restake"); // the default
    expect(renderNodePicker(all, makeSnapshot(), two, false).text).toContain("split equally");
  });

  it("shows a few other nodes (sharing first, then rented, then by stake) and links to the full list", () => {
    const v = renderNodePicker(all, makeSnapshot(), []);
    const others = v.buttons.slice(1).map((b) => b.nodeId);
    expect(others).toEqual([41n, 40n, 29n, 28n, 27n, 26n]);
    expect(others).toHaveLength(OTHER_NODES_SHOWN);
    expect(v.text).toContain("1 node shares income");
    expect(v.text).toContain('All 13 nodes: <a href="https://console.icn.global/">ICN Console</a>');
  });

  it("keeps a node chosen by number on screen, and never offers nodes that aren't ready", () => {
    const v = renderNodePicker(all, makeSnapshot(), [{ nodeId: 20n, weight: 1 }]);
    expect(v.buttons.find((b) => b.nodeId === 20n)).toMatchObject({ selected: true });
    const ids = v.buttons.map((b) => b.nodeId);
    expect(ids).not.toContain(42n);
    expect(ids).not.toContain(43n);
  });

  it("toggles nodes up to the limit", () => {
    let sel = toggleTarget([], 1n)!;
    for (const id of [2n, 3n, 4n, 5n]) sel = toggleTarget(sel, id)!;
    expect(toggleTarget(sel, 6n)).toBeUndefined();
    expect(toggleTarget(sel, 3n)!.map((t) => t.nodeId)).toEqual([1n, 2n, 4n, 5n]);
  });

  it("parses typed node lists", () => {
    expect(parseNodeList("1 8 9")).toEqual([{ nodeId: 1n, weight: 1 }, { nodeId: 8n, weight: 1 }, { nodeId: 9n, weight: 1 }]);
    expect(parseNodeList("1:50, 8:30 9:20")).toEqual([{ nodeId: 1n, weight: 50 }, { nodeId: 8n, weight: 30 }, { nodeId: 9n, weight: 20 }]);
    expect(typeof parseNodeList("1 1")).toBe("string");
    expect(typeof parseNodeList("x")).toBe("string");
    expect(typeof parseNodeList("1 2 3 4 5 6")).toBe("string");
    expect(describeSplit([{ nodeId: 1n, weight: 50 }, { nodeId: 8n, weight: 30 }, { nodeId: 9n, weight: 20 }])).toBe("split 50% / 30% / 20%");
  });
});

describe("lock picker and proposal", () => {
  it("shows APY and ICNT a year per lock", () => {
    const v = renderLockPicker(1_000n * ICNT, [{ days: 360, baseApy: 2n * 10n ** 17n }]);
    expect(v.buttons[0]!.label).toBe("1 year · 20.0% · ≈200 ICNT/yr");
  });

  it("shows each node's amount, the expected return, and why a split isn't exact", () => {
    const targets = [{ nodeId: 7n, weight: 1 }, { nodeId: 20n, weight: 1 }, { nodeId: 21n, weight: 1 }];
    const plan = planRestake(makeSnapshot(), { targets, lockDays: 360, minAmount: 0n }, 2n ** 256n - 1n);
    const text = renderProposal(plan, new Map(all.map((n) => [n.id.toString(), n])), NOW, 2n * 10n ** 17n, new Map());
    expect(text).toContain("FRA2 (#7, rented): <b>160.00 ICNT</b> (ICN Link rewards)");
    expect(text).toContain("Node 20 (#20, not rented): <b>10.00 ICNT</b> (ICNT staking rewards)");
    expect(text).toContain("All 3 nodes get a stake. The amounts differ because ICN can't split one ICN Link's rewards across nodes.");
    expect(text).toContain("about 36.00 ICNT in the first year");
    expect(text).toContain("don't share income from customers");
  });

  it("confirms with node names and amounts from the receipt", () => {
    const nodes = new Map(all.map((n) => [n.id.toString(), n]));
    const text = renderDone("summary", ["0xab"], [
      { nodeId: 7n, amount: 160n * ICNT, unlockAt: NOW },
      { nodeId: 20n, amount: 10n * ICNT, unlockAt: NOW },
    ], nodes);
    expect(text).toContain("<b>Restake done:</b> 170.00 ICNT staked, locked until");
    expect(text).toContain("• FRA2 (#7): 160.00 ICNT\n• Node 20 (#20): 10.00 ICNT");
    expect(renderDone("Restake 1 ICNT", ["0xab"], [], nodes)).toContain("Done: Restake 1 ICNT.");
  });
});
