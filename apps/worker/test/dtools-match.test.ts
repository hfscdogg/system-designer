import { describe, expect, it } from "vitest";
import type { DToolsRead, DToolsReader } from "@sd/dtools";
import { byClient, familiesNamed, familiesOf, listRecentOpportunities, matchClient, matchRun, nameTokens, type DToolsOpportunity } from "../src/dtools-match.ts";

let n = 3000;
const opp = (clientName: string, name: string, price: number, createdDate: string, stage = "New"): DToolsOpportunity => ({
  id: `o-${n}`,
  number: `P-${n++}`,
  name,
  clientName,
  price,
  stage,
  createdDate,
});

const run = (client: string | null, pattern: string | null, created_at: string, subtotal_usd: number | null = 10_000) => ({
  client,
  pattern,
  created_at,
  subtotal_usd,
  total_usd: subtotal_usd === null ? null : subtotal_usd * 1.04,
});

describe("client names", () => {
  it("tidies a run's client the way reps type it", () => {
    expect(nameTokens("Pat Rivera (Corner Bakery)")).toEqual(["pat", "rivera"]);
    expect(nameTokens("Sam & Alex Quinn")).toEqual(["sam", "alex", "quinn"]);
    expect(nameTokens("Quinn Family")).toEqual(["quinn"]);
  });

  it("matches exactly, or by surname with first name or nickname; never a lone name, never between two", () => {
    const clients = ["Pat Rivera", "Michael Ostrow", "Dana Vale", "Dana Vale & Jo", "Tom Quinn", "Ann Quinn", "Priya Natarajan", "Matt Ostrow"];
    expect(matchClient("Pat Rivera (Corner Bakery)", clients)).toBe("Pat Rivera");
    expect(matchClient("Mike Ostrow", clients)).toBe("Michael Ostrow");
    expect(matchClient("Dana Vale", clients)).toBe("Dana Vale");
    expect(matchClient("Dana Vale & Jo", clients)).toBe("Dana Vale & Jo");
    // A lone name is too loose: a rep testing with their own first name, or "Quinn Family" with two Quinns.
    expect(matchClient("Priya", clients)).toBeNull();
    expect(matchClient("Quinn Family", clients)).toBeNull();
    expect(matchClient("Tom & Ann Quinn", clients)).toBeNull();
    // Same surname, different person.
    expect(matchClient("Lee Rivera", clients)).toBeNull();
    expect(matchClient("Nobody Here", clients)).toBeNull();
  });
});

describe("matching a run to its D-Tools job", () => {
  it("reads an opportunity's name for the run's system families", () => {
    expect([...familiesNamed("AV & Network Upgrade")]).toEqual(["av", "network"]);
    expect([...familiesNamed("Network & Smart Switches Upgrade")]).toEqual(["network", "control"]);
    expect([...familiesNamed("Lot 12 Finish Out")]).toEqual(["prewire"]);
    expect([...familiesNamed("Spring Upgrades")]).toEqual([]);
    expect([...familiesOf("surveillance+tv_media+video_doorbell")]).toEqual(["security", "av"]);
  });

  const opps = [
    opp("Pat Rivera", "Design Retainer · Pat Rivera · SD-1", 0, "2026-11-04T10:00:00"),
    opp("Pat Rivera", "AV & Network Upgrade", 10_801.84, "2026-11-05T10:00:00", "Won"),
    opp("Pat Rivera", "Security Upgrade", 2_340.66, "2026-11-05T11:00:00", "Won"),
    opp("Pat Rivera", "Old TV Install", 1_500, "2025-01-05T10:00:00", "Won"),
    opp("Dana Vale", "Spring Upgrades", 8_000, "2026-10-01T10:00:00"),
    opp("Dana Vale", "Summer Upgrades", 4_000, "2026-08-01T10:00:00"),
    opp("Dana Vale", "Data Drops", 900, "2026-10-02T10:00:00"),
    opp("Lee Rivers", "TV Installation", 1_650, "2026-10-22T10:00:00"),
    opp("Lee Rivers", "Network + TV & Audio", 6_860, "2026-10-23T10:00:00"),
    opp("Ann Quinn", "Camera Upgrade", 4_000, "2026-10-27T10:00:00", "Won"),
    opp("Ann Quinn", "Shop - Camera Upgrade", 950, "2026-10-27T12:00:00", "Won"),
  ];
  const clients = byClient(opps);

  it("compares a security budget to the security quote only", () => {
    expect(matchRun(run("Pat Rivera", "surveillance+video_doorbell", "2026-11-05T14:00:00Z", 4_000), clients)).toEqual({
      dtools_client: "Pat Rivera",
      dtools_opportunities: [expect.stringMatching(/^P-\d+ Security Upgrade \(Won, \$2,340\.66, 2026-11-05\)$/)],
      dtools_price_usd: 2_340.66,
      dtools_diff_pct: 70.9,
    });
  });

  it("adds up one job quoted in parts when our budget covers both", () => {
    const m = matchRun(run("Pat Rivera", "security_modernization+tv_media", "2026-11-09T14:00:00Z", 15_771), clients);
    expect(m?.dtools_opportunities).toHaveLength(2);
    expect(m?.dtools_price_usd).toBe(13_142.5);
    expect(m?.dtools_diff_pct).toBe(20);
  });

  it("prefers the quote that prices only our systems, and the main quote of two for the same systems", () => {
    expect(matchRun(run("Lee Rivers", "tv_media", "2026-10-26T14:00:00Z", 1_650), clients)).toMatchObject({ dtools_price_usd: 1_650, dtools_diff_pct: 0 });
    expect(matchRun(run("Lee Rivers", "home_network+tv_media", "2026-10-26T14:00:00Z", 6_860), clients)).toMatchObject({ dtools_price_usd: 6_860 });
    expect(matchRun(run("Ann Quinn", "surveillance", "2026-10-30T14:00:00Z", 4_000), clients)).toMatchObject({ dtools_price_usd: 4_000, dtools_opportunities: [expect.stringContaining(" Camera Upgrade (Won")] });
  });

  it("falls back to the nearest opportunity whose name says no system, and skips retainers, other systems and old jobs", () => {
    expect(matchRun(run("Dana Vale", "tv_media", "2026-10-03T14:00:00Z", 6_000), clients)).toMatchObject({ dtools_price_usd: 8_000, dtools_diff_pct: -25 });
    // A network quote is not this camera budget's job.
    expect(matchRun(run("Dana Vale", "surveillance", "2026-10-03T14:00:00Z"), clients)?.dtools_price_usd).toBe(8_000);
    expect(matchRun(run("Pat Rivera", "home_network", "2026-11-05T14:00:00Z"), clients)?.dtools_opportunities).toEqual([expect.stringContaining("AV & Network Upgrade")]);
    // A year after the only TV job: too old to be this one.
    expect(matchRun(run("Pat Rivera", "tv_media", "2026-03-01T14:00:00Z"), clients)).toBeNull();
    expect(matchRun(run(null, "tv_media", "2026-11-05T14:00:00Z"), clients)).toBeNull();
  });

  it("keeps the D-Tools price when ours is unpriced", () => {
    expect(matchRun(run("Dana Vale", null, "2026-10-03T14:00:00Z", null), clients)).toMatchObject({ dtools_price_usd: 8_000, dtools_diff_pct: null });
  });
});

describe("listing D-Tools opportunities", () => {
  it("reads every page, read-only, and keeps each opportunity once", async () => {
    const all = Array.from({ length: 150 }, (_, i) => ({ id: `o-${i}`, number: `P-${i}`, name: "Job", clientName: "Pat Rivera", price: i, stage: "New", createdDate: "2026-10-01T00:00:00" }));
    const asked: Array<Record<string, string | number>> = [];
    const dtools: DToolsReader = {
      getProduct: async () => {
        throw new Error("unused");
      },
      async listOpportunities(q) {
        asked.push(q);
        // A record created mid-listing pushes o-99 onto page 2 as well.
        const page = q.page === 1 ? all.slice(0, 100) : all.slice(99, 150);
        const body = new TextEncoder().encode(JSON.stringify({ opportunities: page, totalCount: 150 }));
        return { endpoint: "Opportunities/GetOpportunities", query: {}, status: 200, body, sha256: "", fetchedAt: "" } satisfies DToolsRead;
      },
    };
    const got = await listRecentOpportunities(dtools, new Date("2026-04-01T00:00:00Z"));
    expect(got).toHaveLength(150);
    expect(asked).toEqual([
      { fromCreatedDate: "2026-04-01", page: 1, pageSize: 100 },
      { fromCreatedDate: "2026-04-01", page: 2, pageSize: 100 },
    ]);
  });
});
