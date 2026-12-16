import { describe, expect, it } from "vitest";
import { renderStatus } from "../src/messages.ts";
import { makeSnapshot } from "../../core/test/fixtures.ts";

describe("renderStatus", () => {
  it("shows the key figures in plain language", () => {
    const html = renderStatus(makeSnapshot(), "main");
    expect(html).toContain("Ready to claim: <b>60.00 ICNT</b>");
    expect(html).toContain("In the 90-day wait: 120.00 ICNT");
    expect(html).toContain("2 on HyperNode #4 (active)");
    expect(html).toContain("1,000.00 ICNT on ScalerNode FRA2 (#7, booked)");
    expect(html).toContain("base APY 83.5%");
  });

  it("escapes node names and labels that contain HTML", () => {
    const s = makeSnapshot();
    s.scalerNodes["7"]!.name = "<b>evil</b>";
    const html = renderStatus(s, "<i>x</i>");
    expect(html).not.toContain("<b>evil</b>");
    expect(html).toContain("&lt;b&gt;evil&lt;/b&gt;");
    expect(html).toContain("&lt;i&gt;x&lt;/i&gt;");
  });

  it("handles an address with no stakes", () => {
    const s = makeSnapshot({ linkStakes: [], icnt: [], linksOwned: 0, linksStaked: 0, scalerNodes: {}, hyperNodes: {} });
    expect(renderStatus(s, null)).toContain("No ICN stakes found");
  });
});
