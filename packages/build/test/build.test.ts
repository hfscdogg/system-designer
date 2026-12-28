import { describe, expect, it } from "vitest";
import { normalizeFunctionalSystems } from "@sd/core";
import { recordedDToolsReader } from "@sd/dtools";
import {
  admitProduct,
  bind,
  budgetReadyLines,
  catalogIndex,
  compile,
  customerView,
  findNamedProducts,
  forbiddenCustomerKeys,
  formatUsd,
  laborHoursFor,
  loadPatterns,
  materialize,
  patternRecordIds,
  selectPattern,
  validateProposal,
  withBrandTier,
  type AdmittedProduct,
  type PatternSpec,
  type PolicyRecord,
} from "../src/index.ts";
import { approvedScope, CATALOG, IDS, POLICY, product, testPattern } from "./fixtures.ts";

/** WattBox WB-200-2, one per wall-mounted TV (Henry, 2026-11-10). */
const WATTBOX_WB_200_2 = "7d27e620-e7dc-44ab-8ec7-ae7fe7805f03";

async function admitAll(pattern: PatternSpec, catalog = CATALOG) {
  const reader = recordedDToolsReader(catalog);
  const admitted = new Map<string, AdmittedProduct>();
  const rejected: string[] = [];
  for (const id of patternRecordIds(pattern)) {
    try {
      const a = admitProduct(id, await reader.getProduct(id), `runs/r/catalog/${id}.json`);
      if (a.ok) admitted.set(id, a.product);
      else rejected.push(`${id}: ${a.reason}`);
    } catch (err) {
      rejected.push(`${id}: ${(err as Error).message}`);
    }
  }
  return { admitted, rejected, reader };
}

async function pipeline(scopeOverrides = {}, pattern = testPattern(), policy: PolicyRecord | null = POLICY) {
  const { scope, scopeHash, receiptId } = approvedScope(scopeOverrides);
  const { admitted } = await admitAll(pattern);
  const selection = materialize(scope, pattern);
  const compiled = compile(selection, admitted, pattern);
  if (!compiled.ok) throw new Error(compiled.errors.join("\n"));
  const proposal = bind(compiled.draft, { runId: "run_test", receiptId, approvalId: "ap_1", scopeHash, scope, policy, releaseId: "rel" });
  return { scope, scopeHash, selection, proposal, admitted, validation: validateProposal(proposal, scope, scopeHash, admitted, policy) };
}

describe("catalog admission", () => {
  const read = async (body: unknown) => (await recordedDToolsReader({ [IDS.panel]: body }).getProduct(IDS.panel));

  it("admits an active priced product and keeps its evidence hash", async () => {
    const r = await read(CATALOG[IDS.panel]);
    const a = admitProduct(IDS.panel, r, "k");
    expect(a.ok && a.product).toMatchObject({ brand: "TestCo", model: "PANEL-1", unit_price_cents: 60000, unit_cost_cents: 36000, evidence: { sha256: r.sha256 } });
  });

  it("refuses inactive, discontinued, unpriced, unbranded or mismatched records", async () => {
    const cases = [
      [{ ...product(IDS.panel, "T", "M", 1, 1), isActive: false }, "inactive"],
      [{ ...product(IDS.panel, "T", "M", 1, 1), isDiscontinued: true }, "discontinued"],
      [{ ...product(IDS.panel, "T", "M", 1, 1), unitPrice: null }, "sell price"],
      [{ ...product(IDS.panel, "T", "M", 1, 1), brand: null }, "manufacturer"],
      [product(IDS.keypad, "T", "M", 1, 1), "not the requested record"],
    ] as const;
    for (const [body, reason] of cases) {
      const a = admitProduct(IDS.panel, await read(body), "k");
      expect(a.ok ? "admitted" : a.reason).toContain(reason);
    }
  });

  it("treats a missing record as an error, not an empty result", async () => {
    await expect(recordedDToolsReader({}).getProduct(IDS.panel)).rejects.toThrow(/404/);
  });
});

describe("patterns", () => {
  it("ships Livewire's standard D-Tools records for every role, and no invented service records", async () => {
    const patterns = await loadPatterns();
    expect(patterns.map((p) => p.pattern)).toEqual([
      "access_control", "home_automation", "home_network", "home_theater", "lighting_control", "linear_lighting", "motorized_shades", "power", "prewire",
      "security_modernization", "smart_locks", "surveillance", "tv_media", "video_doorbell", "whole_home_audio",
    ]);
    for (const p of patterns) {
      // A role without a standard (the TV cart) is only ever listed to verify, never left unresolved.
      expect(p.roles.every((r) => r.product_id !== null || r.unpriced === "verify"), p.pattern).toBe(true);
      expect(p.services.every((s) => s.product_id === null), p.pattern).toBe(true);
      // Linear lighting has no labor of its own: its electrician labor is an allowance (Henry, 2026-11-09).
      if (p.pattern !== "linear_lighting") expect(p.labor?.labor_type, p.pattern).toBe("07LABOR1MAN");
      // Each priced role, its size, market, brand, larger-TV, port and word variants (those that aren't the role's own standard) and the parts record.
      const words = (r: (typeof p.roles)[number]) => (r.word_variants ?? []).filter((v) => v.product_id && v.product_id !== r.product_id).length;
      const records =
        p.roles.filter((r) => r.product_id).length +
        p.roles.reduce((n, r) => n + (r.variants?.length ?? 0) + (r.market_variants?.length ?? 0) + (r.brand_variants?.length ?? 0) + (r.larger_tv_variants?.length ?? 0) + (r.port_variants?.length ?? 0) + words(r), 0) +
        // Brand tiers' records, each once (Araknis and Access Networks access points serve two roles).
        new Set(p.roles.flatMap((r) => (r.brand_tiers ?? []).map((t) => t.product_id)).filter((id) => !p.roles.some((r) => r.product_id === id))).size +
        1;
      expect(patternRecordIds(p), p.pattern).toHaveLength(records);
      // The allowance templates ride along with every pattern.
      expect(p.allowances?.map((a) => a.key), p.pattern).toEqual(["outdoor_outlet", "electrical_outlet", "conduit", "trenching", "wiring_run", "camera_troubleshooting", "speaker_relocation", "palladiom_keypads", "wired_shade_install", "remote_programming", "linear_lighting"]);
    }
    const network = patterns.find((p) => p.pattern === "home_network")!;
    expect(network.applies_when_any).toEqual(["networking"]);
    expect(network.roles.find((r) => r.role === "mesh_wifi")).toMatchObject({ critical: true, quantity: { kind: "minimum", qty: 3 } });
  });

  it("combines a security and a network pattern for a job that needs both", async () => {
    const patterns = await loadPatterns();
    const both = selectPattern(["intrusion_security", "networking"], patterns)!;
    expect(both.pattern).toBe("home_network+security_modernization");
    expect(both.roles.map((r) => r.role)).toEqual(expect.arrayContaining(["security_panel", "mesh_wifi", "network_switch"]));
    const byName = (n: string) => patterns.find((p) => p.pattern === n)!;
    expect(both.labor!.base_hours).toBe(byName("home_network").labor!.base_hours + byName("security_modernization").labor!.base_hours);
    expect(new Set(both.services.map((s) => s.category)).size).toBe(both.services.length);
    expect(selectPattern(["networking"], patterns)!.pattern).toBe("home_network");
  });

  it("routes each kind of request to its own pattern", async () => {
    const patterns = await loadPatterns();
    const route = (words: string[]) => selectPattern(normalizeFunctionalSystems(words), patterns)?.pattern ?? null;
    expect(route(["prewire", "data drops"])).toBe("prewire");
    expect(route(["network drops"])).toBe("prewire");
    expect(route(["cameras", "surveillance"])).toBe("surveillance");
    expect(route(["Control4", "universal remote"])).toBe("home_automation");
    expect(route(["Lutron lighting control", "dimmers"])).toBe("lighting_control");
    expect(route(["video doorbell"])).toBe("video_doorbell");
    expect(route(["access control"])).toBe("access_control");
    expect(route(["motorized shades"])).toBe("motorized_shades");
    // Security with a doorbell prices the doorbell once, from its own pattern.
    const both = selectPattern(normalizeFunctionalSystems(["alarm panel", "video doorbell"]), patterns)!;
    expect(both.roles.filter((r) => r.systems.includes("video_doorbell"))).toHaveLength(1);
    // Pool automation is not a home-automation platform.
    expect(normalizeFunctionalSystems(["pool automation"])).toEqual(["pool automation"]);
  });

  it("routes music requests to whole-home audio, not to TV and theater", async () => {
    const patterns = await loadPatterns();
    const systems = normalizeFunctionalSystems(["Sonos in the kitchen", "in-ceiling speakers", "outdoor speakers on the patio"]);
    expect(systems).toEqual(["whole_home_audio"]);
    expect(selectPattern(systems, patterns)!.pattern).toBe("whole_home_audio");
    expect(normalizeFunctionalSystems(["85 inch TV", "soundbar"])).toEqual(["audio_video"]);
    const tv = selectPattern(["audio_video"], patterns)!;
    expect(tv.pattern).toBe("tv_media");
    // A mounted, client-supplied TV with a soundbar (hours fitted to accepted quotes): 1.5 + 2.25 + 3 + 0.5 = 7.25 → 7.5 h.
    expect(laborHoursFor(tv, [{ role: "tv_mount", quantity: 1 }, { role: "soundbar", quantity: 1 }, { role: "soundbar_mount", quantity: 1 }])).toBe(7.5);
    // An add-on visit carries its own setup (1.5 h for TV work), not the full system setup: 1.5 + 2.25 → 4 h.
    expect(laborHoursFor(tv, [{ role: "tv_mount", quantity: 1 }], true)).toBe(4);
    const audio = patterns.find((p) => p.pattern === "whole_home_audio")!;
    expect(audio.roles.find((r) => r.role === "zone_amplifier")).toMatchObject({ critical: true, quantity: { kind: "minimum", qty: 2 } });
    expect(audio.roles.find((r) => r.role === "outdoor_speakers")!.mentions).toContain("patio");
    // Speaker pairs take longer than amps: 1 h setup + 2 amps × 1 + 2 pairs × 3 = 9 h.
    expect(laborHoursFor(audio, [{ role: "zone_amplifier", quantity: 2 }, { role: "in_ceiling_speakers", quantity: 2 }])).toBe(9);
    // Combined with networking, each role keeps its own rate and the setup hours add: (1 + 2.5) + 2 + 6 + 3 × 0.75 = 13.75 → 14.
    const both = selectPattern(["whole_home_audio", "networking"], patterns)!;
    expect(laborHoursFor(both, [{ role: "zone_amplifier", quantity: 2 }, { role: "in_ceiling_speakers", quantity: 2 }, { role: "mesh_wifi", quantity: 3 }])).toBe(14);
    // An add-on visit to both carries one visit's setup (the larger one), not each pattern's.
    const visit = Math.max(...["whole_home_audio", "home_network"].map((n) => patterns.find((p) => p.pattern === n)!.labor!.add_on_base_hours ?? 0));
    expect(laborHoursFor(both, [{ role: "mesh_wifi", quantity: 1 }], true)).toBe(Math.max(1, Math.ceil((visit + 0.75) * 2) / 2));
  });

  it("prices an add-on as only the devices named, with no setup hours", async () => {
    const patterns = await loadPatterns();
    const c4 = patterns.find((p) => p.pattern === "home_automation")!;
    const addOn = approvedScope({ functional_systems: ["Control4"], requested_changes: ["Add 3 Halo remotes"], requested_quantities: [{ item: "Control4 Halo remote", quantity: 3 }], existing_detectors: "not_provided" }).scope;
    const sel = materialize(addOn, c4);
    expect(sel.add_on).toBe(true);
    expect(sel.lines.map((l) => [l.role, l.quantity])).toEqual([["automation_remote", 3]]);
    // Remotes are sold without install time, and there is no controller setup: no labor at all.
    expect(sel.labor).toBeNull();
    // A single small device that does need install time still carries the one-hour visit minimum.
    const quick = { ...c4, roles: c4.roles.map((r) => (r.role === "automation_remote" ? { ...r, hours_each: 0.25 } : r)) };
    expect(laborHoursFor(quick, [{ role: "automation_remote", quantity: 1 }], true)).toBe(1);
  });

  it("gives each stated count to the one device it names", async () => {
    const patterns = await loadPatterns();
    const c4 = patterns.find((p) => p.pattern === "home_automation")!;
    const system = approvedScope({ functional_systems: ["Control4"], requested_changes: ["Install Control4"], requested_quantities: [{ item: "Control4 Halo remote", quantity: 3 }], existing_detectors: "not_provided" }).scope;
    const sel = materialize(system, c4);
    expect(sel.add_on).toBe(false);
    expect(sel.lines.map((l) => [l.role, l.quantity])).toEqual([["automation_controller", 1], ["automation_remote", 3]]);
  });

  it("reads short counts like \"3 doors, 2 motions\" as sensor counts", async () => {
    const patterns = await loadPatterns();
    const security = patterns.find((p) => p.pattern === "security_modernization")!;
    const scope = approvedScope({
      functional_systems: ["security system"],
      requested_changes: ["Security system"],
      requested_quantities: [{ item: "doors", quantity: 3 }, { item: "motions", quantity: 2 }],
      existing_equipment: { status: "none", retained: [], removed_or_replaced: [] },
      existing_detectors: "none",
    }).scope;
    const lines = new Map(materialize(scope, security).lines.map((l) => [l.role, l]));
    expect(lines.get("door_window_contact")).toMatchObject({ quantity: 3, quantity_basis: "fixed" });
    expect(lines.get("motion_detector")).toMatchObject({ quantity: 2, quantity_basis: "fixed" });
  });

  it("prices a new TV alongside a moved existing one, with the niche allowance (Green job)", async () => {
    const patterns = await loadPatterns();
    const scope = approvedScope({
      client: "Monica Green",
      functional_systems: ["75-inch OLED TV", "Sonos Arc Ultra soundbar", "eero network", "Halo remote"],
      room_types: ["Family room", "Fitness room"],
      requested_changes: [
        "Stud up and sheetrock a niche over the fireplace",
        "Sell a new Livewire-provided 75-inch OLED TV with a Sonos Arc Ultra soundbar",
        "Move the existing 65-inch TV and soundbar upstairs and wall-mount them in the fitness room",
        "Add an eero access point network",
        "Consolidate the family room remotes to one Halo remote",
      ],
      requested_quantities: [{ item: "eero access points", quantity: 3 }],
      existing_equipment: { status: "described", retained: ["65-inch TV", "soundbar"], removed_or_replaced: [] },
      existing_detectors: "not_provided",
    }).scope;
    const pattern = selectPattern(scope.functional_systems, patterns)!;
    const sel = materialize(scope, pattern);
    const lines = new Map(sel.lines.map((l) => [l.role, l]));
    expect(sel.unresolved).toEqual([]);
    // The new TV is the 77" BRAVIA 8 (closest OLED to 75"); the existing one moves, so it needs a second mount.
    expect(lines.get("television")).toMatchObject({ record_id: "b89ed236-fff6-4985-a526-31d12b9c796f", quantity: 1 });
    expect(lines.get("soundbar")!.quantity).toBe(1);
    expect(lines.get("tv_mount")!.quantity).toBe(2);
    expect(lines.get("soundbar_mount")!.quantity).toBe(2);
    expect(lines.get("mesh_wifi")).toMatchObject({ quantity: 3, quantity_basis: "fixed" });
    expect(lines.get("automation_remote")!.quantity).toBe(1);
    expect(sel.labor!.extras).toEqual(["niche_framing"]);
    // Without the niche allowance the hours are 8 lower.
    expect(sel.labor!.hours - laborHoursFor(pattern, sel.lines)).toBe(8);
  });

  it("applies a revision's removals and stated mount count (Green job, revised)", async () => {
    const patterns = await loadPatterns();
    const base = {
      client: "Monica Green",
      room_types: ["Family room", "Fitness room"],
      requested_quantities: [{ item: "eero access points", quantity: 3 }],
      existing_equipment: { status: "described" as const, retained: ["65-inch TV", "soundbar"], removed_or_replaced: [] },
      existing_detectors: "not_provided" as const,
    };
    const changes = [
      "Sell a new Livewire-provided 75-inch OLED TV with a Sonos Arc Ultra soundbar",
      "Move the existing 65-inch TV and soundbar to the fitness room; the existing TV has its own wall mount",
      "Add an eero access point network",
      "Apple TV remote controlling everything in the family room",
    ];
    // "Remove the Halo remote and Control4": the system is gone and so is the remote.
    const scope = approvedScope({
      ...base,
      functional_systems: ["75-inch OLED TV", "Sonos Arc Ultra soundbar", "eero network"],
      requested_changes: changes,
      excluded_scope: ["Halo remote", "Control4"],
    }).scope;
    const sel = materialize(scope, selectPattern(scope.functional_systems, patterns)!);
    const roles = new Map(sel.lines.map((l) => [l.role, l.quantity]));
    expect(sel.unresolved).toEqual([]);
    expect(roles.has("automation_remote")).toBe(false);
    expect(roles.has("automation_controller")).toBe(false);
    // Only the new TV needs a mount: the moved one has its own.
    expect(roles.get("tv_mount")).toBe(1);
    // The Apple TV 4K (2026) at $339 (Ben, 2026-10-14).
    expect(roles.get("streamer")).toBe(1);

    // If the interpreter leaves Control4 in the systems, the excluded remote is still removed.
    const kept = approvedScope({
      ...base,
      functional_systems: ["75-inch OLED TV", "Sonos Arc Ultra soundbar", "eero network", "Control4"],
      requested_changes: [...changes, "Consolidate the family room remotes"],
      requested_quantities: [...base.requested_quantities, { item: "tv mount", quantity: 1 }],
      excluded_scope: ["Halo remote", "TV wall reinforcement"],
    }).scope;
    const keptSel = materialize(kept, selectPattern(kept.functional_systems, patterns)!);
    const keptRoles = new Map(keptSel.lines.map((l) => [l.role, l.quantity]));
    expect(keptRoles.has("automation_remote")).toBe(false);
    // "TV wall reinforcement" mentions the TV in passing; it doesn't remove the TV.
    expect(keptRoles.get("television")).toBe(1);
    expect(keptRoles.get("tv_mount")).toBe(1);
  });

  it("reads \"new mount for existing soundbar\" as the moved soundbar keeping its own mount, not as no soundbar mount (staging smoke, 2026-10-23)", async () => {
    const patterns = await loadPatterns();
    // The receipt the interpreter produced for "Revise: the existing soundbar keeps its own mount".
    const scope = approvedScope({
      client: "Smoke Test",
      functional_systems: ["audio_video", "networking"],
      requested_changes: [
        "Sell a new 77-inch Sony BRAVIA 8 OLED TV with a Sonos Arc Ultra soundbar for the family room",
        "Move the existing TV and soundbar to the fitness room and wall-mount both there",
        "Add 3 eero access points",
      ],
      requested_quantities: [{ item: "eero access points", quantity: 3 }],
      existing_equipment: { status: "described", retained: ["existing TV", "existing soundbar"], removed_or_replaced: [] },
      excluded_scope: ["new mount for existing soundbar"],
      existing_detectors: "not_provided",
    }).scope;
    const roles = new Map(materialize(scope, selectPattern(scope.functional_systems, patterns)!).lines.map((l) => [l.role, l.quantity]));
    expect(roles.get("soundbar_mount")).toBe(1);
    expect(roles.get("tv_mount")).toBe(2);
  });

  it("removes a device however the removal is worded (Green: \"remove the eeros\")", async () => {
    const patterns = await loadPatterns();
    const net = patterns.find((p) => p.pattern === "home_network")!;
    const eeros = (excluded: string) =>
      materialize(
        approvedScope({
          functional_systems: ["eero network", "TV"],
          requested_changes: ["Add 3 eero access points"],
          requested_quantities: [{ item: "eero access points", quantity: 3 }],
          excluded_scope: [excluded],
          existing_detectors: "not_provided",
        }).scope,
        net,
      ).lines.some((l) => l.role === "mesh_wifi");
    for (const item of ["eeros", "the eero", "eero access points", "eero mesh network", "the eero system", "eero Wi-Fi access points"]) expect(eeros(item), item).toBe(false);
    // Naming something else, or the device plus unrelated words, removes nothing.
    expect(eeros("Control4")).toBe(true);
    expect(eeros("eero install in the garage attic")).toBe(true);
  });

  it("takes a count for a device named by the model number printed on the budget", async () => {
    const patterns = await loadPatterns();
    const tv = patterns.find((p) => p.pattern === "tv_media")!;
    const scope = approvedScope({
      functional_systems: ["TV", "soundbar"],
      requested_changes: ["Sell a new 75-inch OLED TV with a Sonos Arc Ultra soundbar", "Move the existing TV and soundbar to the fitness room"],
      requested_quantities: [{ item: "WSSATM1-B2", quantity: 1 }],
      existing_equipment: { status: "described", retained: ["TV", "soundbar"], removed_or_replaced: [] },
      existing_detectors: "not_provided",
    }).scope;
    const roles = new Map(materialize(scope, tv).lines.map((l) => [l.role, l.quantity]));
    // The stated count replaces the extra mount for the moved soundbar; the TV mount still gets one.
    expect(roles.get("soundbar_mount")).toBe(1);
    expect(roles.get("tv_mount")).toBe(2);
  });

  it("takes a mount count or an own-mount note in plain language", async () => {
    const patterns = await loadPatterns();
    const tv = patterns.find((p) => p.pattern === "tv_media")!;
    const base = {
      functional_systems: ["TV", "soundbar"],
      existing_equipment: { status: "described" as const, retained: ["TV", "soundbar"], removed_or_replaced: [] },
      existing_detectors: "not_provided" as const,
    };
    const changes = ["Sell a new 75-inch OLED TV with a Sonos Arc Ultra soundbar", "Move the existing TV and soundbar to the fitness room"];
    const roles = (extra: object) => new Map(materialize(approvedScope({ ...base, requested_changes: changes, ...extra }).scope, tv).lines.map((l) => [l.role, l.quantity]));

    // "Only need 1 mount for the soundbar": the words in any order name the soundbar mount, not the TV mount.
    const counted = roles({ requested_quantities: [{ item: "mount for the soundbar", quantity: 1 }] });
    expect(counted.get("soundbar_mount")).toBe(1);
    expect(counted.get("tv_mount")).toBe(2);

    // A stated TV mount count still goes to the TV mount.
    const tvCount = roles({ requested_quantities: [{ item: "tv mount", quantity: 1 }] });
    expect(tvCount.get("tv_mount")).toBe(1);
    expect(tvCount.get("soundbar_mount")).toBe(2);

    // "The existing soundbar has its own mount" as its own change: the moved soundbar needs no new mount.
    const own = roles({ requested_changes: [...changes, "The existing soundbar has its own mount"] });
    expect(own.get("soundbar_mount")).toBe(1);
    expect(own.get("tv_mount")).toBe(2);
  });

  it("still asks to field-test existing equipment that is only kept", async () => {
    const patterns = await loadPatterns();
    const tv = patterns.find((p) => p.pattern === "tv_media")!;
    const scope = approvedScope({
      functional_systems: ["TV", "soundbar"],
      requested_changes: ["Add a Sonos Arc Ultra soundbar to the existing 65-inch Sony TV"],
      existing_equipment: { status: "described", retained: ["65-inch Sony TV"], removed_or_replaced: [] },
      existing_detectors: "not_provided",
    }).scope;
    const sel = materialize(scope, tv);
    expect(sel.to_verify).toEqual(["Sony BRAVIA 7 65\" TV (retained: 65-inch Sony TV): existing equipment must be field-tested before it can be reused"]);
    expect(sel.unresolved).toEqual([]);
    expect(sel.lines.map((l) => l.role)).toEqual(["soundbar", "soundbar_mount"]);
  });

  it("prices only the camera type named, and drops a switch the request excludes (pilot: Kemp)", async () => {
    const patterns = await loadPatterns();
    const cams = patterns.find((p) => p.pattern === "surveillance")!;
    const base = { functional_systems: ["security cameras"], existing_detectors: "not_provided", existing_equipment: { status: "none", retained: [], removed_or_replaced: [] } };
    const roles = (o: object) => materialize(approvedScope({ ...base, ...o }).scope, cams).lines.map((l) => [l.role, l.quantity]);
    // Cameras in general: the standard turret package.
    expect(roles({ requested_changes: ["Install cameras"] })).toEqual([["outdoor_camera", 2], ["camera_storage", 2], ["camera_poe_switch", 1]]);
    // Floodlight cameras named: no turrets added on top.
    expect(roles({ requested_changes: ["Install 2 floodlight cameras"], requested_quantities: [{ item: "floodlight cameras", quantity: 2 }] })).toEqual([
      ["camera_storage", 2],
      ["floodlight_camera", 2],
      ["camera_poe_switch", 1],
    ]);
    // Both named: both priced.
    expect(roles({ requested_changes: ["2 turret cameras and a floodlight camera"] }).map(([r]) => r)).toEqual(["outdoor_camera", "camera_storage", "floodlight_camera", "camera_poe_switch"]);
    // "No switch" removes the PoE switch.
    const noSwitch = materialize(approvedScope({ ...base, requested_changes: ["Install cameras"], excluded_scope: ["no switch"] }).scope, cams);
    expect(noSwitch.lines.map((l) => l.role)).toEqual(["outdoor_camera", "camera_storage"]);
    expect(noSwitch.unresolved).toEqual([]);
  });

  it("prices one of a device the request names as one thing (pilot: Biscuit Belly)", async () => {
    const patterns = await loadPatterns();
    const audio = patterns.find((p) => p.pattern === "whole_home_audio")!;
    const amps = (o: object) =>
      materialize(approvedScope({ functional_systems: ["Sonos"], existing_detectors: "not_provided", existing_equipment: { status: "none", retained: [], removed_or_replaced: [] }, ...o }).scope, audio).lines.find((l) => l.role === "zone_amplifier")?.quantity;
    // "The amplifier" is one amp, still verified on site; without a count the pattern's minimum stands.
    expect(amps({ requested_changes: ["Replace the amplifier for the existing ceiling speakers"] })).toBe(1);
    expect(amps({ requested_changes: ["Install an amp in the rack"] })).toBe(1);
    // Three rooms of speakers are three amps, at least one per room (Henry, 2026-10-27).
    expect(amps({ requested_changes: ["Sonos in the kitchen, family room and back patio"] })).toBe(3);
    // Several, or a stated count, are never cut to one.
    expect(amps({ requested_changes: ["Replace the amps"] })).toBe(2);
    expect(amps({ requested_changes: ["Install 3 amplifiers"] })).toBe(2);
    expect(amps({ requested_changes: ["Install the amps"], requested_quantities: [{ item: "Sonos Amp", quantity: 3 }] })).toBe(3);
  });

  it("does not read \"a camera system\" as one camera", async () => {
    const patterns = await loadPatterns();
    const cams = patterns.find((p) => p.pattern === "surveillance")!;
    const sel = materialize(approvedScope({ functional_systems: ["security cameras"], requested_changes: ["Install a camera system"], existing_detectors: "not_provided", existing_equipment: { status: "none", retained: [], removed_or_replaced: [] } }).scope, cams);
    expect(sel.lines.find((l) => l.role === "outdoor_camera")?.quantity).toBe(2);
  });

  it("reads a brand as the system, not the device (\"Control4 SR260 remote\" is a remote)", async () => {
    const patterns = await loadPatterns();
    const c4 = patterns.find((p) => p.pattern === "home_automation")!;
    const roles = (o: object) =>
      materialize(approvedScope({ functional_systems: ["Control4"], existing_detectors: "not_provided", existing_equipment: { status: "none", retained: [], removed_or_replaced: [] }, ...o }).scope, c4).lines.map((l) => [l.role, l.quantity]);
    expect(roles({ requested_changes: ["Add a Control4 SR260 remote"] })).toEqual([["automation_remote", 1]]);
    expect(roles({ requested_changes: ["Add 2 Control4 remotes"], requested_quantities: [{ item: "Control4 remotes", quantity: 2 }] })).toEqual([["automation_remote", 2]]);
    // Naming only the brand still names the system's core.
    expect(roles({ requested_changes: ["Add Control4 to the family room"] }).map(([r]) => r)).toContain("automation_controller");
  });

  it("sells a Control4 remote without install labor", async () => {
    const patterns = await loadPatterns();
    const c4 = patterns.find((p) => p.pattern === "home_automation")!;
    const sel = materialize(approvedScope({ functional_systems: ["home_automation"], existing_detectors: "not_provided", existing_equipment: { status: "none", retained: [], removed_or_replaced: [] }, requested_changes: ["Add a Control4 SR260 remote"] }).scope, c4);
    expect(sel.lines.map((l) => l.role)).toEqual(["automation_remote"]);
    expect(sel.labor).toBeNull();
    expect(sel.allowances).toEqual([]);
    // A controller still carries its install time.
    const core = materialize(approvedScope({ functional_systems: ["home_automation"], existing_detectors: "not_provided", existing_equipment: { status: "none", retained: [], removed_or_replaced: [] }, requested_changes: ["Add a Control4 CORE 1 controller"] }).scope, c4);
    expect(core.labor?.hours).toBeGreaterThan(0);
  });

  it("prices a panel battery or a siren as just that, not a new alarm system", async () => {
    const patterns = await loadPatterns();
    const sec = patterns.find((p) => p.pattern === "security_modernization")!;
    const roles = (change: string) =>
      materialize(approvedScope({ functional_systems: ["intrusion_security"], existing_detectors: "not_provided", existing_equipment: { status: "none", retained: [], removed_or_replaced: [] }, requested_changes: [change] }).scope, sec).lines.map((l) => l.role);
    expect(roles("Replace the alarm panel battery")).toEqual(["panel_battery"]);
    expect(roles("Add a siren in the upstairs hall")).toEqual(["siren"]);
    // A plain security request is unchanged: no battery or siren unless asked.
    expect(roles("Install a new alarm system")).not.toContain("panel_battery");
    // A device word that only describes another device is not a request for it: a soundbar mount is a mount.
    const tv = patterns.find((p) => p.pattern === "tv_media")!;
    const tvRoles = (change: string) =>
      materialize(approvedScope({ functional_systems: ["audio_video"], existing_detectors: "not_provided", existing_equipment: { status: "none", retained: [], removed_or_replaced: [] }, requested_changes: [change] }).scope, tv).lines.map((l) => l.role);
    expect(tvRoles("Add a soundbar mount")).toEqual(["soundbar_mount"]);
  });

  it("prices a touchscreen and a volume control as themselves, not a new system", async () => {
    const patterns = await loadPatterns();
    const roles = (pattern: string, systems: string[], change: string) =>
      materialize(
        approvedScope({ functional_systems: systems, existing_detectors: "not_provided", existing_equipment: { status: "none", retained: [], removed_or_replaced: [] }, requested_changes: [change] }).scope,
        patterns.find((p) => p.pattern === pattern)!,
      ).lines.map((l) => l.role);
    expect(roles("home_automation", ["home_automation"], "Add a Control4 touchscreen in the kitchen")).toEqual(["touchscreen"]);
    expect(roles("whole_home_audio", ["whole_home_audio"], "Add 2 volume controls in the den and kitchen")).toEqual(["volume_control"]);
    expect(roles("home_automation", ["home_automation"], "Add a Control4 SR260 remote")).not.toContain("touchscreen");
  });

  it("prices a recorder as a recorder, and only when asked for", async () => {
    const patterns = await loadPatterns();
    const cams = patterns.find((p) => p.pattern === "surveillance")!;
    const sel = (change: string) =>
      materialize(approvedScope({ functional_systems: ["video_surveillance"], existing_detectors: "not_provided", existing_equipment: { status: "none", retained: [], removed_or_replaced: [] }, requested_changes: [change] }).scope, cams);
    const nvr = sel("Add an NVR in the basement rack");
    expect(nvr.lines.map((l) => l.role)).toEqual(["nvr"]);
    // A recorder add-on: a half-hour visit plus 2 hours for the recorder.
    expect(nvr.labor?.hours).toBe(2.5);
    expect(sel("Add 2 turret cameras by the front door").lines.map((l) => l.role)).not.toContain("nvr");
  });

  it("prices one memory card per camera", async () => {
    const patterns = await loadPatterns();
    const cams = patterns.find((p) => p.pattern === "surveillance")!;
    const sel = (o: object) => materialize(approvedScope({ functional_systems: ["video_surveillance"], existing_detectors: "not_provided", ...o }).scope, cams);
    const qty = (s: ReturnType<typeof sel>) => Object.fromEntries(s.lines.map((l) => [l.role, l.quantity]));
    expect(qty(sel({ requested_changes: ["Add 3 floodlight cameras"], requested_quantities: [{ item: "floodlight cameras", quantity: 3 }] }))).toMatchObject({ floodlight_camera: 3, camera_storage: 3 });
    expect(qty(sel({ requested_changes: ["Add 1 turret camera by the front door"], requested_quantities: [{ item: "turret camera", quantity: 1 }] }))).toMatchObject({ outdoor_camera: 1, camera_storage: 1 });
  });

  it("prices a smart lock as a lock, not a card-access door", async () => {
    const patterns = await loadPatterns();
    const systems = normalizeFunctionalSystems(["smart lock"]);
    const pattern = selectPattern(systems, patterns)!;
    expect(pattern.pattern).toBe("smart_locks");
    const sel = materialize(approvedScope({ functional_systems: systems, requested_changes: ["Add 2 Yale smart locks to the front and back doors"], requested_quantities: [{ item: "smart locks", quantity: 2 }], existing_detectors: "not_provided" }).scope, pattern);
    expect(sel.lines.map((l) => [l.role, l.quantity])).toEqual([["smart_lock", 2]]);
    expect(sel.labor?.hours).toBe(3.5);
  });

  it("prices a whole system when an add-on names nothing the pattern knows", async () => {
    const patterns = await loadPatterns();
    const net = patterns.find((p) => p.pattern === "home_network")!;
    const sel = materialize(approvedScope({ functional_systems: ["Wi-Fi"], requested_changes: ["Add Wi-Fi to the house"], existing_detectors: "not_provided" }).scope, net);
    expect(sel.add_on).toBe(false);
    expect(sel.lines.map((l) => l.role)).toEqual(expect.arrayContaining(["mesh_wifi", "network_switch"]));
  });

  it("selects exactly one applicable pattern or none", () => {
    const p = testPattern();
    expect(selectPattern(["intrusion_security", "fire_detection"], [p])?.pattern).toBe("security_modernization");
    expect(selectPattern(["audio_video"], [p])).toBeNull();
    expect(selectPattern(["intrusion_security"], [p, { ...p, pattern: "other" }])).toBeNull();
  });
});

describe("materialize → compile → bind → validate", () => {
  it("produces a reconciled, watermarked conceptual budget from the approved scope", async () => {
    const { proposal, validation, selection } = await pipeline();
    expect(validation).toEqual({ ok: true, findings: [] });
    expect(proposal.watermark).toBe("CONCEPTUAL BUDGET • NOT FOR APPROVAL");
    // Requested: panel+keypads, glass-break, smoke, CO, thermostat, doorbell, Alarm.com monitoring. Door contacts are retained.
    expect(selection.lines.map((l) => l.role).sort()).toEqual(
      ["co_detector", "glass_break", "keypad", "security_panel", "smoke_heat_detector", "thermostat", "video_doorbell"].sort(),
    );
    // Kept contacts are field-tested before reuse: listed to verify, without withholding the total (McGetrick, 2026-10-15).
    expect(selection.unresolved).toEqual([]);
    expect(selection.to_verify).toEqual(["Door/window contact (retained: Door contacts): existing equipment must be field-tested before it can be reused"]);
    expect(proposal.remaining_verification).toContain("Door/window contact (retained: Door contacts): existing equipment must be field-tested before it can be reused");
    // Labor covers every requested service, so nothing is left as an allowance.
    expect(selection.allowances).toEqual([]);
    expect(selection.services).toEqual([]);
    expect(proposal.commercial).toMatchObject({ complete: false, label: "Priced scope to date", total_cents: null, tax: { status: "tbd" } });
    // 600+150+80+120+110+250+230 equipment; 7 × $25 product labor + (2.5 + 7 × 0.5 = 6 hours) × $179.
    expect(proposal.commercial.equipment_cents).toBe(154000);
    expect(proposal.labor).toMatchObject({ labor_type: "07LABOR1MAN", hours: 6, devices: 7, price_cents: 107400, cost_cents: 53700 });
    expect(proposal.labor!.included).toEqual(["installation", "programming", "testing", "commissioning"]);
    expect(proposal.commercial.labor_cents).toBe(17500 + 107400);
    expect(proposal.commercial.services_cents).toBe(0);
    // Parts are 10% of the subtotal: ceil(278,900 × 10/90) cents in $1 units = 310 units.
    expect(proposal.parts).toMatchObject({ quantity: 310, price_cents: 31000, cost_cents: 310 * 40, cost_basis: "policy_parts_margin" });
    expect(proposal.commercial.parts_cents).toBe(31000);
    expect(proposal.commercial.subtotal_cents).toBe(154000 + 124900 + 31000);
    expect(proposal.internal.mix.parts.share_pct).toBe(10);
    expect(proposal.internal.minimum_gross_margin_pct).toBe(30);
    expect(proposal.remaining_verification).toEqual(expect.arrayContaining(["Keypad: number of keypads (one per primary entry)"]));
  });

  it("keeps internal financials out of the customer view and marks missing images", async () => {
    const { proposal } = await pipeline();
    const customer = customerView(proposal);
    expect(forbiddenCustomerKeys(customer)).toEqual([]);
    const json = JSON.stringify(customer);
    expect(json).not.toContain("36000"); // panel cost
    const bell = customer.sections.flatMap((s) => s.items).find((i) => i.model === "BELL-1");
    expect(bell?.image).toEqual({ pending: true });
    expect(proposal.internal.gross_margin_pct).toBeGreaterThan(30);
  });

  it("marks an unconfigured role unresolved and escalates life-safety gaps", async () => {
    const { selection, validation, proposal } = await pipeline({}, testPattern({ smoke: null }));
    expect(selection.requirements.find((r) => r.system === "fire_detection")).toMatchObject({ classification: "unresolved" });
    expect(validation.ok).toBe(true);
    expect(validation.findings).toEqual([{ code: "escalation", severity: "escalate", message: "Smoke/heat detector: no Livewire standard product is configured for this role" }]);
    expect(proposal.sections.flatMap((s) => s.lines).some((l) => l.role === "smoke_heat_detector")).toBe(false);
  });

  it("monitors existing smoke/CO detectors with a listener and radio card instead of new detectors", async () => {
    const { selection, validation } = await pipeline({ existing_detectors: "keep_and_monitor" });
    const roles = selection.lines.map((l) => l.role);
    expect(roles).toEqual(expect.arrayContaining(["panel_345_radio", "detector_listener"]));
    expect(roles).not.toContain("smoke_heat_detector");
    expect(roles).not.toContain("co_detector");
    expect(selection.requirements.filter((r) => ["fire_detection", "co_detection"].includes(r.system)).map((r) => r.classification)).toEqual(["supported", "supported"]);
    expect(validation.ok).toBe(true);
  });

  it("prices detectors the rep counts even when an exclusion names them (staging smoke, 2026-10-15)", async () => {
    const { selection } = await pipeline({
      existing_detectors: "none",
      requested_quantities: [{ item: "smoke/CO detectors upstairs", quantity: 2 }, { item: "smoke/CO detectors downstairs", quantity: 2 }],
      excluded_scope: ["replacement of existing smoke/CO detectors"],
    });
    expect(Object.fromEntries(selection.lines.map((l) => [l.role, l.quantity]))).toMatchObject({ smoke_heat_detector: 4, co_detector: 4 });
    // With no count, the same exclusion still removes them.
    const { selection: none } = await pipeline({ existing_detectors: "none", excluded_scope: ["smoke/CO detectors"] });
    expect(none.lines.map((l) => l.role)).not.toContain("smoke_heat_detector");
  });

  it("prices new detectors the rep counts even when existing ones are kept (staging smoke, 2026-10-15)", async () => {
    const { selection } = await pipeline({ existing_detectors: "keep_and_monitor", requested_quantities: [{ item: "smoke/CO detectors upstairs", quantity: 2 }] });
    expect(Object.fromEntries(selection.lines.map((l) => [l.role, l.quantity]))).toMatchObject({ smoke_heat_detector: 2, co_detector: 2, detector_listener: 1 });
  });

  it("uses the counts the requester stated, and verifies only the rest", async () => {
    const { selection, proposal } = await pipeline({ requested_quantities: [{ item: "Keypads", quantity: 2 }, { item: "glass-break sensors", quantity: 3 }] });
    expect(selection.lines.find((l) => l.role === "keypad")).toMatchObject({ quantity: 2, quantity_basis: "fixed", verify: null });
    expect(selection.lines.find((l) => l.role === "glass_break")).toMatchObject({ quantity: 3, quantity_basis: "fixed" });
    expect(selection.lines.find((l) => l.role === "smoke_heat_detector")).toMatchObject({ quantity: 1, quantity_basis: "minimum_to_verify" });
    expect(proposal.remaining_verification.some((v) => v.startsWith("Keypad:"))).toBe(false);
  });

  it("adds motion detectors only when the request mentions them", async () => {
    expect((await pipeline()).selection.lines.map((l) => l.role)).not.toContain("motion_detector");
    const withMotion = await pipeline({ requested_changes: ["Replace legacy panel and keypads", "Add motion detectors in the hallways"] });
    expect(withMotion.selection.lines.map((l) => l.role)).toContain("motion_detector");
  });

  it("applies the market's margin floor and leaves labor as an allowance without a policy rate", async () => {
    const floors: PolicyRecord = { ...POLICY, policy: { ...POLICY.policy, margin: { residential_min_gross_margin_pct: 30, commercial_min_gross_margin_pct: 90 } } };
    expect((await pipeline({}, testPattern(), floors)).validation.ok).toBe(true);
    const commercial = await pipeline({ market: "commercial" }, testPattern(), floors);
    expect(commercial.validation.findings).toEqual(expect.arrayContaining([expect.objectContaining({ code: "margin_exception", message: expect.stringContaining("90% commercial minimum") })]));

    const noRate: PolicyRecord = { ...POLICY, policy: { ...POLICY.policy, labor_rates: [{ labor_type: "OTHER", price_per_hour: 100, cost_per_hour: 50 }] } };
    const r = await pipeline({}, testPattern(), noRate);
    expect(r.proposal.labor).toBeNull();
    expect(r.proposal.allowances.map((a) => a.label)).toEqual(["Labor (6 hours)"]);
  });

  it("rejects labor hours that are not the pattern's estimate", async () => {
    const pattern = testPattern();
    const { scope } = approvedScope();
    const { admitted } = await admitAll(pattern);
    const selection = materialize(scope, pattern);
    selection.labor!.hours = 1;
    expect(compile(selection, admitted, pattern)).toMatchObject({ ok: false, errors: [expect.stringContaining("labor hours")] });
  });

  it("flags requested systems that no pattern role covers", async () => {
    const { selection } = await pipeline({ functional_systems: ["alarm panel", "pool automation"] });
    expect(selection.unresolved).toEqual(expect.arrayContaining([expect.objectContaining({ item: "pool automation", escalate: true })]));
  });

  it("blocks without a commercial policy and below the minimum margin", async () => {
    expect((await pipeline({}, testPattern(), null)).validation.findings.map((f) => f.code)).toContain("policy");
    const strict = { ...POLICY, policy: { ...POLICY.policy, margin: { residential_min_gross_margin_pct: 60, commercial_min_gross_margin_pct: 60 } } };
    const r = await pipeline({}, testPattern(), strict);
    expect(r.validation.ok).toBe(false);
    expect(r.validation.findings.map((f) => f.code)).toContain("margin_exception");
  });

  it("calculates tax and a total only when the commercial scope is complete", async () => {
    const taxed: PolicyRecord = { ...POLICY, policy: { ...POLICY.policy, tax: { mode: "rate", rate_pct: 8.25, applies_to: "taxable_equipment" } } };
    // Unresolved roles still withhold the total; quantities to verify alone do not.
    const partial = await pipeline({}, testPattern({ glass: null }), taxed);
    expect(partial.proposal.unresolved.length).toBeGreaterThan(0);
    expect(partial.proposal.commercial.total_cents).toBeNull();
    expect(partial.proposal.commercial.tax).toMatchObject({ status: "calculated", rate_pct: 8.25 });
    const complete = await pipeline(
      {
        functional_systems: ["alarm panel", "Alarm.com monitoring"],
        requested_changes: ["Replace panel"],
        existing_equipment: { status: "none", retained: [], removed_or_replaced: [] },
        service_categories: ["installation", "programming"],
      },
      // Fixed quantities only, so nothing is left to verify.
      (() => {
        const p = testPattern();
        p.roles = p.roles.filter((r) => r.role === "security_panel");
        return p;
      })(),
      taxed,
    );
    expect(complete.proposal.commercial).toMatchObject({ complete: true, label: "Total" });
    // Taxed like D-Tools: taxable equipment and the parts record; labor is not taxed.
    const parts = complete.proposal.parts!;
    expect(parts.is_taxable).toBe(true);
    expect(complete.proposal.commercial.total_cents).toBe(complete.proposal.commercial.subtotal_cents + Math.round((60000 + parts.price_cents) * 0.0825));
    expect(complete.validation.ok).toBe(true);

    // A minimum quantity is listed to verify but does not withhold the budget total.
    const withMinimum = await pipeline(
      { functional_systems: ["alarm panel", "Alarm.com monitoring"], existing_equipment: { status: "none", retained: [], removed_or_replaced: [] } },
      (() => {
        const p = testPattern();
        p.roles = p.roles.filter((r) => r.role === "security_panel" || r.role === "keypad");
        return p;
      })(),
      taxed,
    );
    expect(withMinimum.proposal.remaining_verification.some((v) => v.startsWith("Keypad"))).toBe(true);
    expect(withMinimum.proposal.commercial).toMatchObject({ complete: true, label: "Total" });
  });
});

describe("compiler rejections", () => {
  async function setup() {
    const pattern = testPattern();
    const { scope } = approvedScope();
    const { admitted } = await admitAll(pattern);
    return { pattern, admitted, selection: materialize(scope, pattern) };
  }

  it("rejects products without evidence, swapped records, duplicates and authority fields", async () => {
    const { pattern, admitted, selection } = await setup();
    const noEvidence = new Map(admitted);
    noEvidence.delete(IDS.panel);
    expect(compile(selection, noEvidence, pattern)).toMatchObject({ ok: false, errors: expect.arrayContaining([expect.stringContaining("no admitted D-Tools evidence")]) });

    const swapped = structuredClone(selection);
    swapped.lines[0]!.record_id = IDS.keypad;
    expect(compile(swapped, admitted, pattern).ok).toBe(false);

    const dup = structuredClone(selection);
    dup.lines.push(dup.lines[0]!);
    expect(compile(dup, admitted, pattern)).toMatchObject({ ok: false, errors: expect.arrayContaining([expect.stringContaining("appears twice")]) });

    expect(compile({ ...selection, approved_by: "zack" }, admitted, pattern)).toMatchObject({ ok: false });
    expect(compile({ ...selection, lines: [{ ...selection.lines[0], price: 1 }] }, admitted, pattern).ok).toBe(false);
  });

  it("rejects a critical role that silently disappears", async () => {
    const { pattern, admitted, selection } = await setup();
    const missing = structuredClone(selection);
    missing.lines = missing.lines.filter((l) => l.role !== "security_panel");
    expect(compile(missing, admitted, pattern)).toMatchObject({ ok: false, errors: expect.arrayContaining([expect.stringContaining("Security panel")]) });
  });

  it("validator catches tampered prices after binding", async () => {
    const { proposal, scope, scopeHash, admitted } = await pipeline();
    const tampered = structuredClone(proposal);
    tampered.sections[0]!.lines[0]!.unit_price_cents += 1;
    const v = validateProposal(tampered, scope, scopeHash, admitted, POLICY);
    expect(v.ok).toBe(false);
    expect(v.findings.map((f) => f.code)).toEqual(expect.arrayContaining(["provenance", "arithmetic"]));
  });
});

describe("empty proposals", () => {
  it("blocks when no role has a configured product", async () => {
    const unconfigured = testPattern(Object.fromEntries(Object.keys(IDS).map((k) => [k, null])));
    const { scope, scopeHash, receiptId } = approvedScope();
    const selection = materialize(scope, unconfigured);
    const compiled = compile(selection, new Map(), unconfigured);
    if (!compiled.ok) throw new Error(compiled.errors.join());
    const proposal = bind(compiled.draft, { runId: "r", receiptId, approvalId: "a", scopeHash, scope, policy: POLICY, releaseId: "rel" });
    const v = validateProposal(proposal, scope, scopeHash, new Map(), POLICY);
    expect(v.ok).toBe(false);
    expect(v.findings.map((f) => f.code)).toContain("empty_bom");
    // In words a rep can act on (Jinny's job, run_5229bcc8, 10/30: "failed validation with no reason given").
    expect(v.findings.find((f) => f.code === "empty_bom")!.message).toMatch(/^nothing in the request is a product Livewire prices as standard.*Say which new devices to price/);
  });
});

describe("a revision that removes a whole system", () => {
  it("builds without it instead of failing validation (\"remove the thermostats\")", async () => {
    const base = await pipeline({ functional_systems: ["alarm system", "thermostats"], requested_changes: ["Replace the alarm panel", "Add thermostats"] });
    expect(base.selection.requirements.find((r) => r.system === "climate_control")).toMatchObject({ classification: "supported" });
    const { selection, validation } = await pipeline({
      functional_systems: ["alarm system", "thermostats"],
      requested_changes: ["Replace the alarm panel", "Add thermostats"],
      excluded_scope: ["thermostats"],
    });
    expect(selection.lines.some((l) => l.role === "thermostat")).toBe(false);
    expect(selection.requirements.find((r) => r.system === "climate_control")).toMatchObject({ classification: "removed", roles: [] });
    expect(validation.findings.filter((f) => f.code === "scope_coverage")).toEqual([]);
  });
});

describe("Design & Delivery (Henry, 2026-10-12)", () => {
  const withDd = (floor: number): PolicyRecord => ({
    ...POLICY,
    policy: { ...POLICY.policy, design_delivery: { base_pct: 10, max_pct: 15 }, margin: { residential_min_gross_margin_pct: floor, commercial_min_gross_margin_pct: floor } },
  });

  it("is 10% of product + labor, and the line is called Design & Delivery", async () => {
    const { proposal } = await pipeline({}, testPattern(), withDd(30));
    // 154,000 equipment + 124,900 labor = 278,900 cents; 10% in $1 units = 279 units.
    expect(proposal.parts).toMatchObject({ quantity: 279, price_cents: 27900, pct_of_product_labor: 10 });
    expect(proposal.parts!.raised_for_margin).toBeUndefined();
  });

  it("rises in half-point steps until the budget clears the margin floor, and stops at 15%", async () => {
    const base = (await pipeline({}, testPattern(), withDd(30))).proposal.internal.gross_margin_pct!;
    const lifted = (await pipeline({}, testPattern(), withDd(base + 0.5))).proposal;
    expect(lifted.parts).toMatchObject({ raised_for_margin: true });
    expect(lifted.parts!.pct_of_product_labor).toBeGreaterThan(10);
    expect(lifted.parts!.pct_of_product_labor).toBeLessThan(15);
    expect(lifted.internal.gross_margin_pct).toBeGreaterThanOrEqual(base + 0.5);
    // Out of reach: capped at 15%, and the budget still goes to an admin (the margin stays under the floor).
    const capped = (await pipeline({}, testPattern(), withDd(90))).proposal;
    expect(capped.parts).toMatchObject({ pct_of_product_labor: 15, raised_for_margin: true, quantity: Math.ceil(278900 * 0.15 / 100) });
    expect(capped.internal.gross_margin_pct).toBeLessThan(90);
  });
});

describe("HDMI on TV jobs (Henry, 2026-10-12)", () => {
  it("adds one AudioQuest HDMI per source connected to the TV", async () => {
    const patterns = await loadPatterns();
    const tv = patterns.find((p) => p.pattern === "tv_media")!;
    const roles = (functional_systems: string[], requested_changes: string[]) =>
      new Map(materialize(approvedScope({ functional_systems, requested_changes, existing_detectors: "not_provided" }).scope, tv).lines.map((l) => [l.role, l.quantity]));
    // Soundbar + Apple TV: two cables, like most Livewire TV-and-soundbar quotes.
    expect(roles(["TV", "Sonos Arc Ultra", "Sonos Sub"], ['Provide a 77" OLED TV with a Sonos Arc Ultra and Sonos Sub', "Use the Apple TV remote to control everything"]).get("hdmi_cable")).toBe(2);
    // A TV hang with no new sources needs no new cable (Zack's test round, 2026-10-12).
    expect(roles(["TV"], ["Mount the customer's TV on the living room wall"]).has("hdmi_cable")).toBe(false);
    expect(roles(["TV"], ["Mount the customer's TV on the living room wall with a new Apple TV"]).get("hdmi_cable")).toBe(1);
  });
});

describe("Zack's test round (2026-10-12)", () => {
  const none = { existing_detectors: "not_provided" as const, existing_equipment: { status: "none" as const, retained: [], removed_or_replaced: [] } };
  const quantities = (sel: ReturnType<typeof materialize>) => Object.fromEntries(sel.lines.map((l) => [l.role, l.quantity]));
  async function job(o: object) {
    const patterns = await loadPatterns();
    const { scope } = approvedScope({ ...none, ...o });
    return materialize(scope, selectPattern(scope.functional_systems, patterns)!);
  }

  it("reads mentions as whole words in the request itself, not in system names or rooms", async () => {
    // Camera wording ("outdoor PoE cameras", "garage") adds no access points; the eero words sit in another change.
    const cams = await job({
      functional_systems: ["networking", "security cameras"],
      room_types: ["Garage", "Patio"],
      requested_changes: ["Install 4 outdoor PoE cameras around the garage and patio", "Add eero Wi-Fi to the house"],
      requested_quantities: [{ item: "outdoor PoE cameras", quantity: 4 }],
    });
    expect(quantities(cams)).toMatchObject({ mesh_wifi: 3, outdoor_camera: 4 });
    expect(cams.lines.map((l) => l.role)).not.toEqual(expect.arrayContaining(["wired_access_point"]));
    expect(cams.lines.map((l) => l.role)).not.toContain("outdoor_access_point");
    expect(cams.lines.map((l) => l.role)).not.toContain("floodlight_camera");
    // "arc" is a soundbar, not part of "arched".
    const tv = await job({ functional_systems: ["TV"], requested_changes: ["Mount the customer's TV in the arched niche"] });
    expect(tv.lines.map((l) => l.role)).not.toContain("soundbar");
    // Outdoor Wi-Fi asked in so many words still adds the outdoor eero.
    const outdoor = await job({ functional_systems: ["Wi-Fi"], requested_changes: ["Add outdoor WiFi for the back patio and pool"] });
    expect(quantities(outdoor)).toMatchObject({ outdoor_access_point: 1 });
  });

  it("takes \"only 1 eero\" as the eero count: other eeros it only mentioned go, and \"no additional eeros\" keeps the one", async () => {
    const base = {
      functional_systems: ["networking", "security cameras"],
      requested_changes: ["Add eero Wi-Fi with coverage out on the patio", "Install 4 outdoor PoE cameras"],
    };
    const before = await job({ ...base, requested_quantities: [{ item: "outdoor PoE cameras", quantity: 4 }] });
    expect(quantities(before)).toMatchObject({ mesh_wifi: 3, outdoor_access_point: 1 });
    const after = await job({
      ...base,
      requested_quantities: [{ item: "outdoor PoE cameras", quantity: 4 }, { item: "eero Pro 7", quantity: 1 }],
      excluded_scope: ["additional eeros"],
    });
    expect(quantities(after)).toMatchObject({ mesh_wifi: 1 });
    expect(after.lines.map((l) => l.role)).not.toContain("outdoor_access_point");
    // An outdoor eero the rep counts itself stays.
    const both = await job({ ...base, requested_quantities: [{ item: "eero Pro 7", quantity: 1 }, { item: "outdoor eero", quantity: 1 }] });
    expect(quantities(both)).toMatchObject({ mesh_wifi: 1, outdoor_access_point: 1 });
  });

  it("prices network gear only with the eero network, unless the request names it", async () => {
    // Networking came along with the cameras but nobody asked for Wi-Fi: no eeros, switch, OvrC or WattBox.
    const cams = await job({ functional_systems: ["networking", "security cameras"], requested_changes: ["Install 2 turret cameras"] });
    expect(cams.lines.map((l) => l.role).filter((r) => ["mesh_wifi", "network_switch", "remote_management", "power_protection"].includes(r))).toEqual([]);
    expect(cams.requirements.find((r) => r.system === "networking")).toMatchObject({ classification: "removed" });
    expect(cams.unresolved).toEqual([]);
    // A WattBox asked for by name is priced on its own.
    const wattbox = await job({ functional_systems: ["networking"], requested_changes: ["Add a WattBox to the rack"] });
    expect(wattbox.lines.map((l) => l.role)).toEqual(["power_protection"]);
  });

  it("leaves to verify only what the rep didn't settle: no minimum note on a stated or single count, no priced product, no repeats", async () => {
    const { proposal } = await pipeline({
      requested_quantities: [{ item: "Keypads", quantity: 2 }],
      unresolved_questions: ["Requested product: TestCo PANEL-1", "Requested product: Bretford cart", "Requested product: Bretford cart "],
    });
    const v = proposal.remaining_verification;
    expect(v.filter((x) => x.startsWith("Keypad"))).toEqual([]);
    expect(v.filter((x) => /PANEL-1/.test(x))).toEqual([]);
    expect(v.filter((x) => /Bretford/.test(x))).toEqual(["Requested product: Bretford cart"]);
    // "Replace the amplifier": the rep's one amp is not a minimum to verify.
    const amp = await job({
      functional_systems: ["Sonos"],
      requested_changes: ["Replace the amplifier for the existing ceiling speakers"],
      existing_equipment: { status: "described", retained: ["ceiling speakers"], removed_or_replaced: ["amplifier"] },
    });
    expect(amp.lines.find((l) => l.role === "zone_amplifier")).toMatchObject({ quantity: 1, quantity_basis: "fixed", verify: null });
  });

  it("counts stated speakers as pairs, and adds new speakers beside existing ones", async () => {
    const audio = async (o: object) => quantities(await job({ functional_systems: ["in-ceiling speakers"], requested_changes: ["Add in-ceiling speakers in the kitchen"], ...o }));
    expect((await audio({ requested_quantities: [{ item: "in-ceiling speakers", quantity: 2 }] })).in_ceiling_speakers).toBe(1);
    expect((await audio({ requested_quantities: [{ item: "speakers", quantity: 7 }] })).in_ceiling_speakers).toBe(4);
    expect((await audio({ requested_quantities: [{ item: "pairs of in-ceiling speakers", quantity: 3 }] })).in_ceiling_speakers).toBe(3);
    // "Add 2 more" beside 5 existing speakers prices one new pair; the existing ones are not a count of new pairs.
    const more = await job({
      functional_systems: ["in-ceiling speakers"],
      requested_changes: ["Add 2 more in-ceiling speakers in the kitchen"],
      requested_quantities: [{ item: "existing in-ceiling speakers", quantity: 5 }, { item: "in-ceiling speakers", quantity: 2 }],
      existing_equipment: { status: "described", retained: ["5 existing in-ceiling speakers"], removed_or_replaced: [] },
    });
    expect(quantities(more).in_ceiling_speakers).toBe(1);
    expect(more.unresolved.map((u) => u.role)).not.toContain("in_ceiling_speakers");
  });
});

describe("pricing decisions (Henry, 2026-10-12)", () => {
  const none = { existing_detectors: "not_provided" as const, existing_equipment: { status: "none" as const, retained: [], removed_or_replaced: [] } };
  const quantities = (sel: ReturnType<typeof materialize>) => Object.fromEntries(sel.lines.map((l) => [l.role, l.quantity]));
  async function job(o: object, named: Parameters<typeof materialize>[2] = []) {
    const patterns = await loadPatterns();
    const { scope } = approvedScope({ ...none, ...o });
    return materialize(scope, selectPattern(scope.functional_systems, patterns)!, named);
  }
  const CSA180Z = "fb79a157-4da4-45b2-a5b0-83c69fd3e778";

  it("sizes amplifiers by the speakers they drive: a Sonos Amp per 4 at home, a JBL CSA180Z per 8 on a commercial job", async () => {
    const audio = (o: object) => job({ functional_systems: ["in-ceiling speakers"], requested_changes: ["Install in-ceiling speakers in the kitchen and great room"], ...o });
    const home = await audio({ requested_quantities: [{ item: "in-ceiling speakers", quantity: 10 }] });
    expect(home.lines.find((l) => l.role === "zone_amplifier")).toMatchObject({ quantity: 3, quantity_basis: "fixed", record_id: "2f4f4038-cb86-4a7d-ba17-4919c5f2725f" });
    // Existing speakers the new amps drive count too: 1 new pair + 5 existing = 7 speakers, 2 amps.
    const more = await audio({
      requested_changes: ["Install 2 more in-ceiling speakers in the kitchen"],
      requested_quantities: [{ item: "in-ceiling speakers", quantity: 2 }],
      existing_equipment: { status: "described", retained: ["5 existing in-ceiling speakers"], removed_or_replaced: [] },
    });
    expect(quantities(more)).toMatchObject({ in_ceiling_speakers: 1, zone_amplifier: 2 });
    // Commercial: one 70V amplifier for up to 8 speakers.
    const office = await audio({ market: "commercial", requested_quantities: [{ item: "in-ceiling speakers", quantity: 6 }] });
    expect(office.lines.find((l) => l.role === "zone_amplifier")).toMatchObject({ record_id: CSA180Z, quantity: 1 });
    const big = await audio({ market: "commercial", requested_quantities: [{ item: "in-ceiling speakers", quantity: 12 }] });
    expect(big.lines.find((l) => l.role === "zone_amplifier")).toMatchObject({ record_id: CSA180Z, quantity: 2 });
    // An amplifier the rep names by model wins; its channels are its own, so the speakers don't set its count.
    const AMP = "abababab-abab-4bab-8bab-abababababab";
    const withModel = await job(
      { functional_systems: ["in-ceiling speakers"], requested_changes: ["Install in-ceiling speakers powered by a Sonos AMPG2"], requested_quantities: [{ item: "in-ceiling speakers", quantity: 10 }] },
      [{ record_id: AMP, model: "AMPG2", label: "Sonos Amp G2", category: "Amplifiers > Stereo (2-Channel)", text: "Install in-ceiling speakers powered by a Sonos AMPG2" }],
    );
    expect(withModel.lines.find((l) => l.role === "zone_amplifier")).toMatchObject({ record_id: AMP, quantity: 2, quantity_basis: "minimum_to_verify", requested_model: "AMPG2" });
    // Speakers nobody asked for (an amp-only job) leave the amp count as it was.
    expect(quantities(await job({ functional_systems: ["Sonos"], requested_changes: ["Replace the amps"] })).zone_amplifier).toBe(2);
  });

  it("mounts a TV on an articulating mount instead of the tilt mount, and a TV on a cart on no mount at all", async () => {
    const tv = (change: string, o: object = {}) => job({ functional_systems: ["TV"], requested_changes: [change], ...o });
    const swing = await tv("Mount the customer's 65-inch TV on an articulating TV mount in the den");
    expect(quantities(swing)).toMatchObject({ tv_mount_articulating: 1 });
    expect(swing.lines.map((l) => l.role)).not.toContain("tv_mount");
    const both = await tv("An articulating mount in the den and a tilt mount in the bedroom");
    expect(both.lines.map((l) => l.role)).toEqual(expect.arrayContaining(["tv_mount", "tv_mount_articulating"]));
    // A cart has no Livewire standard: no wall mount, and the cart is listed to price rather than swapped for a mount.
    const cart = await tv("Put the customer's TV on a rolling cart on the patio");
    expect(cart.lines.map((l) => l.role)).toEqual([]);
    expect(cart.to_verify).toEqual(["Requested product: TV cart (rolling stand) (no Livewire standard; priced in the final proposal)"]);
    expect(cart.unresolved).toEqual([]);
    expect(cart.requirements).toEqual([expect.objectContaining({ system: "audio_video", classification: "allowance" })]);
    // The rep's own "Requested product: Bretford cart" already says it.
    const bretford = await tv("Put the customer's TV on a Bretford rolling cart", { unresolved_questions: ["Requested product: Bretford cart"] });
    expect(bretford.to_verify).toEqual([]);
  });

  it("prices out-of-pattern work as labor allowances, and the Crowder job gets a total", async () => {
    const patterns = await loadPatterns();
    const { scope, scopeHash, receiptId } = approvedScope({
      ...none,
      client: "Rick Crowder",
      functional_systems: ["outdoor WiFi", "TV", "conduit", "outdoor outlet"],
      room_types: ["Patio"],
      requested_changes: [
        "Add outdoor WiFi for the back patio and pool",
        "Put the customer's TV on a Bretford rolling cart outside",
        "Run conduit from the house to the patio",
        "Add an outdoor outlet by the pool for the TV",
      ],
      unresolved_questions: ["Requested product: Bretford rolling cart"],
    });
    const pattern = selectPattern(scope.functional_systems, patterns)!;
    const selection = materialize(scope, pattern);
    expect(selection.labor_allowances.map((a) => [a.key, a.hours])).toEqual([["outdoor_outlet", 4.5], ["conduit", 6]]);
    expect(selection.requirements.filter((r) => r.classification === "allowance").map((r) => r.system).sort()).toEqual(["audio_video", "conduit", "outdoor outlet"]);
    expect(selection.unresolved).toEqual([]);
    const roles = selection.lines.map((l) => l.role);
    expect(roles).not.toContain("tv_mount");
    expect(roles).not.toContain("wired_access_point");
    expect(quantities(selection)).toMatchObject({ outdoor_access_point: 1 });

    // Synthetic records for the shipped patterns: $300 a device at half cost, the $1 parts record.
    const catalog = Object.fromEntries(
      patternRecordIds(pattern).map((id, i) => [id, id === pattern.parts!.product_id ? product(id, "Livewire", "PARTS", 1, 0.01, { laborItems: [] }) : product(id, "TestCo", `DEV-${i}`, 300, 150, { laborItems: [] })]),
    );
    const { admitted } = await admitAll(pattern, catalog);
    const compiled = compile(selection, admitted, pattern);
    if (!compiled.ok) throw new Error(compiled.errors.join("\n"));
    const taxed: PolicyRecord = { ...POLICY, policy: { ...POLICY.policy, tax: { mode: "rate", rate_pct: 6, applies_to: "taxable_equipment" } } };
    const proposal = bind(compiled.draft, { runId: "run_test", receiptId, approvalId: "ap_1", scopeHash, scope, policy: taxed, releaseId: "rel" });
    // 10.5 hours at $179: in the subtotal, the margin (at the $89.50 cost rate) and the total.
    expect(proposal.labor_allowances.map((a) => [a.label, a.price_cents, a.cost_cents])).toEqual([
      ["Outdoor electrical outlet (allowance)", 80550, 40275],
      ["Conduit run (allowance)", 107400, 53700],
    ]);
    expect(proposal.commercial.allowances_cents).toBe(187950);
    expect(proposal.commercial).toMatchObject({ complete: true, label: "Total" });
    expect(proposal.commercial.total_cents).not.toBeNull();
    expect(proposal.commercial.subtotal_cents).toBe(proposal.commercial.equipment_cents + proposal.commercial.labor_cents + 187950 + proposal.commercial.parts_cents);
    expect(proposal.remaining_verification).toContain("Requested product: Bretford rolling cart");
    expect(validateProposal(proposal, scope, scopeHash, admitted, taxed)).toMatchObject({ ok: true });
    const customer = customerView(proposal);
    expect(customer.labor_allowances).toEqual([
      { label: "Outdoor electrical outlet (allowance)", note: "About 4.5 hours of labor, confirmed on site", amount_cents: 80550 },
      { label: "Conduit run (allowance)", note: "About 6 hours of labor, confirmed on site", amount_cents: 107400 },
    ]);
    expect(forbiddenCustomerKeys(customer)).toEqual([]);

    // A system no template covers is still escalated, and a prewire job prices its own cable runs.
    expect((await job({ functional_systems: ["TV", "pool automation"], requested_changes: ["Mount the TV", "Pool automation"] })).unresolved).toEqual([expect.objectContaining({ item: "pool automation", escalate: true })]);
    expect((await job({ functional_systems: ["prewire"], requested_changes: ["Run cable to 6 data drops"] })).labor_allowances).toEqual([]);
    // One change can ask for two kinds of work; an outdoor outlet is not also an indoor one.
    const one = await job({ functional_systems: ["TV"], requested_changes: ["Mount the TV", "Run conduit from the house to the patio and add an outdoor outlet by the pool"] });
    expect(one.labor_allowances.map((a) => a.key)).toEqual(["outdoor_outlet", "conduit"]);
    // "Data outlets" and an eero "outlet mount" are not electrical work.
    expect((await job({ functional_systems: ["Wi-Fi"], requested_changes: ["Add eero Wi-Fi with an outlet mount in the hall"] })).labor_allowances).toEqual([]);
  });
});

describe("Zack's round 3 (2026-10-13)", () => {
  const none = { existing_equipment: { status: "none" as const, retained: [], removed_or_replaced: [] } };
  const quantities = (sel: ReturnType<typeof materialize>) => Object.fromEntries(sel.lines.map((l) => [l.role, l.quantity]));
  const SVR210 = "5df9bd7b-85fa-4b0b-841a-d68e9550fd9b";
  const SWITCH = "de42b9ff-167d-438c-88e0-df8afd6b46c9";
  const EERO_PRO_7 = "f9267d39-99d7-4906-8b19-081be5132697";
  // The eero records in Livewire's D-Tools catalog the Bowen-Rees request could name.
  const EEROS = catalogIndex([
    { id: EERO_PRO_7, name: "eero Pro 7 B0C6RBS846", brand: "eero", model: "Pro 7", partNumber: "B0C6RBS846", category: "Networking > Routers & Gateways" },
    { id: "b73b3608-eaf1-4517-b129-222a794f4f74", name: "eero eero 7 B0D954FD8R", brand: "eero", model: "eero 7", partNumber: "B0D954FD8R", category: "Networking > Routers & Gateways" },
    { id: "4372a3e8-dcae-404f-85e8-73a0ffe59747", name: "eero Outdoor PoE 7 SN11111", brand: "eero", model: "Outdoor PoE 7", partNumber: "SN11111", category: "Uncategorized" },
    { id: "9761ac74-f94c-4c62-bc5c-a166eb2d3266", name: "eero PoE 7", brand: "eero", model: "PoE 7", category: "Networking > Wireless Access Points" },
  ]);
  /** Synthetic records for the shipped patterns with their real brands and models: $300 a device at half cost, the $1 parts record. */
  const REAL: Record<string, [string, string]> = {
    [SWITCH]: ["Araknis Networks", "AN-220-SW-R-8-POE"],
    "4372a3e8-dcae-404f-85e8-73a0ffe59747": ["eero", "Outdoor PoE 7"],
    [EERO_PRO_7]: ["eero", "Pro 7"],
    "9761ac74-f94c-4c62-bc5c-a166eb2d3266": ["eero", "PoE 7"],
    "84e7060d-cd26-49b5-bbc7-cd9162dff768": ["Apple", "Apple TV 4K (2026)"],
  };
  async function build(pattern: PatternSpec, scopeOverrides: object, named: Parameters<typeof materialize>[2] = []) {
    const { scope, scopeHash, receiptId } = approvedScope({ ...none, ...scopeOverrides });
    const selection = materialize(scope, pattern, named);
    const catalog = Object.fromEntries(
      patternRecordIds(pattern).map((id, i) => [
        id,
        id === pattern.parts!.product_id ? product(id, "Livewire", "PARTS", 1, 0.01, { laborItems: [] }) : product(id, REAL[id]?.[0] ?? "TestCo", REAL[id]?.[1] ?? `DEV-${i}`, 300, 150, { laborItems: [] }),
      ]),
    );
    const { admitted } = await admitAll(pattern, catalog);
    const compiled = compile(selection, admitted, pattern);
    if (!compiled.ok) throw new Error(compiled.errors.join("\n"));
    const taxed: PolicyRecord = { ...POLICY, policy: { ...POLICY.policy, tax: { mode: "rate", rate_pct: 6, applies_to: "taxable_equipment" } } };
    const proposal = bind(compiled.draft, { runId: "run_test", receiptId, approvalId: "ap_1", scopeHash, scope, policy: taxed, releaseId: "rel" });
    return { scope, selection, proposal, validation: validateProposal(proposal, scope, scopeHash, admitted, taxed) };
  }

  // Ted Britt (run_837a7a53): network, outdoor TV, security, cameras and smoke/CO, as the extractor read it (no doorbell system).
  const BRITT = {
    client: "Ted Britt",
    existing_detectors: "none" as const,
    functional_systems: ["networking", "outdoor TV", "security system", "video surveillance", "smoke/CO detectors", "smart thermostat"],
    room_types: ["Master bedroom", "Hallway", "Dining room", "Living room", "Porch"],
    requested_changes: [
      "Add Ethernet port in master bedroom on top floor",
      "Add PoE access point in hallway of the top floor",
      "Add Ethernet port in dining room",
      "Add Ethernet port in living room",
      "Add Ethernet port behind the outdoor TV location on the back porch",
      "Install 55-inch outdoor rated TV with cover",
      "Install articulated mounting bracket for the outdoor TV",
      "Install SVR in the dining room",
      "Install security panel in hallway leading from carriage to the kitchen",
      "Install wired smart doorbell camera; the current doorbell is wired and the chime is working",
      "Install wired floodlight camera at the back of the house above the garage",
      "Install wired camera in the front of the house",
      "Install wired camera on the back corner of the house",
      "Install 2 smoke/CO detectors upstairs",
      "Install 2 smoke/CO detectors downstairs",
      "Install smart thermostat downstairs in the hallway between the kitchen and the front door",
    ],
    requested_quantities: [
      { item: "wired smart doorbell camera", quantity: 1 },
      { item: "wired floodlight camera", quantity: 1 },
      { item: "wired camera in the front of the house", quantity: 1 },
      { item: "wired camera on the back corner of the house", quantity: 1 },
      { item: "smoke/CO detectors upstairs", quantity: 2 },
      { item: "smoke/CO detectors downstairs", quantity: 2 },
      { item: "smart thermostat", quantity: 1 },
    ],
  };

  // Melissa Bowen-Rees (run_a770a3f5): cameras, a doorbell, an SVR and one more eero.
  const BOWEN_REES = {
    client: "Melissa Bowen-Rees",
    existing_detectors: "not_provided" as const,
    functional_systems: ["video surveillance", "networking"],
    requested_changes: [
      "Add 3 cameras and 1 video doorbell",
      "Add an additional Eero 7Pro to the son's bedroom",
      "Install wired Smart doorbell camera at front door (current doorbell and chime is operational)",
      "Install wired camera on the side of the house, facing the parking lot",
      "Install wired camera at the back of the house, facing the back yard",
      "Install wired floodlight camera above the garage, replacing the current floodlight",
      "Install SVR in the basement closet",
      "Add Eero 7 Pro in the son's bedroom below his desk; his room is a dead spot",
    ],
    requested_quantities: [
      { item: "wired Smart doorbell camera", quantity: 1 },
      { item: "wired camera on the side of the house", quantity: 1 },
      { item: "wired camera at the back of the house", quantity: 1 },
      { item: "wired floodlight camera", quantity: 1 },
      { item: "SVR", quantity: 1 },
      { item: "Eero 7 Pro", quantity: 1 },
    ],
  };

  it("prices Crowder's Apple TV for \"streaming\" and keeps the total, and drops verify lines the budget settles", async () => {
    const patterns = await loadPatterns();
    const crowder = {
      client: "Rick Crowder",
      existing_detectors: "not_provided" as const,
      functional_systems: ["outdoor WiFi", "TV cart", "streaming", "conduit and cabling", "outdoor electrical"],
      requested_changes: [
        "Add 2 eero Pro 7 and 1 outdoor eero PoE 7 for WiFi at the front yard post",
        "Add a PoE switch to power the outdoor eero",
        "Put the customer's LG 75UN7070PUC TV on a Bretford Explorer rolling cart",
        "Add an Apple TV connected via WiFi for streaming",
        "Run conduit from the head end to the post",
        "Add an outdoor receptacle at the post",
      ],
      requested_quantities: [
        { item: "eero Pro 7", quantity: 2 },
        { item: "outdoor eero PoE 7", quantity: 1 },
        { item: "Apple TV", quantity: 1 },
      ],
      unresolved_questions: [
        "Requested product: Bretford Explorer display cart ETCMV-SB*",
        "Requested product: LG 75UN7070PUC (client supplied)",
        "Requested product: Outdoor Eero PoE 7",
        "Requested product: Apple TV",
        "PoE switch vs 5 port switch with PoE injector undecided",
        "Is a second outdoor AP needed for TV use on the pool deck?",
      ],
    };
    const { scope } = approvedScope({ ...none, ...crowder });
    expect(scope.functional_systems).toContain("audio_video");
    expect(scope.functional_systems).not.toContain("streaming");
    const pattern = selectPattern(scope.functional_systems, patterns)!;
    expect(pattern.pattern).toBe("home_network+tv_media");
    const { selection, proposal, validation } = await build(pattern, crowder);
    expect(selection.unresolved).toEqual([]);
    expect(quantities(selection)).toMatchObject({ streamer: 1, mesh_wifi: 2, outdoor_access_point: 1, network_switch: 1 });
    expect(proposal.commercial.total_cents).not.toBeNull();
    expect(validation.ok).toBe(true);
    // The priced outdoor eero and Apple TV, the client's own TV and the PoE switch question are settled; the cart and the open question stay.
    const v = proposal.remaining_verification;
    expect(v.filter((x) => /Outdoor Eero|LG 75UN|Apple TV|PoE (switch|injector)/i.test(x))).toEqual([]);
    expect(v).toEqual(expect.arrayContaining(["Requested product: Bretford Explorer display cart ETCMV-SB*", "Is a second outdoor AP needed for TV use on the pool deck?"]));
  });

  it("prices Britt's doorbell, SVR, articulating mount, 4 smoke/CO pairs, the PoE access point and 5 cable runs, one switch, and no unasked keypad, contacts or mesh eeros", async () => {
    const patterns = await loadPatterns();
    const { scope } = approvedScope({ ...none, ...BRITT });
    const pattern = selectPattern(scope.functional_systems, patterns)!;
    expect(pattern.pattern).toBe("home_network+security_modernization+surveillance+tv_media+video_doorbell");
    const { selection, proposal, validation } = await build(pattern, BRITT);
    expect(quantities(selection)).toMatchObject({
      doorbell_camera: 1,
      nvr: 1,
      tv_mount_articulating: 1,
      smoke_heat_detector: 4,
      co_detector: 4,
      outdoor_camera: 2,
      floodlight_camera: 1,
      thermostat: 1,
      network_switch: 1,
      power_protection: 1,
      wired_access_point: 1,
    });
    const roles = selection.lines.map((l) => l.role);
    // Zack, 2026-10-15: wired drops and one PoE access point, not an eero mesh and an outdoor eero.
    for (const role of ["tv_mount", "camera_storage", "camera_poe_switch", "keypad", "door_window_contact", "mesh_wifi", "outdoor_access_point"]) expect(roles).not.toContain(role);
    expect(selection.lines.find((l) => l.role === "nvr")!.record_id).toBe(SVR210);
    expect(selection.lines.filter((l) => l.record_id === SWITCH)).toHaveLength(1);
    // The rep's detector counts leave nothing to verify; the access point with no eero router priced does.
    const v = proposal.remaining_verification;
    expect(v.filter((x) => /detector count|Keypad|Door\/window|mesh/.test(x))).toEqual([]);
    expect(v).toContain("eero access points join an eero network: confirm the existing eero router, or add an eero Pro 7 as the router");
    // Four Ethernet ports and the access point's drop, one cable-run allowance each: 5 × 2 h at $179.
    expect(proposal.labor_allowances.map((a) => [a.key, a.quantity, a.hours, a.price_cents])).toEqual([["wiring_run", 5, 10, 179000]]);
    expect(customerView(proposal).labor_allowances[0]!.note).toBe("5 × about 2 hours of labor (10 hours), confirmed on site");
    expect(validation.ok).toBe(true);
    expect(proposal.commercial.total_cents).not.toBeNull();
  });

  it("prices Bowen-Rees's doorbell, SVR, one switch and the eero Pro 7 she named, not the eero 7", async () => {
    const patterns = await loadPatterns();
    const { scope } = approvedScope({ ...none, ...BOWEN_REES });
    const named = findNamedProducts(scope, EEROS);
    expect(named.map((n) => n.record_id)).toEqual([EERO_PRO_7]);
    const pattern = selectPattern(scope.functional_systems, patterns)!;
    expect(pattern.pattern).toBe("home_network+surveillance+video_doorbell");
    const { selection, validation } = await build(pattern, BOWEN_REES, named);
    expect(quantities(selection)).toMatchObject({ doorbell_camera: 1, nvr: 1, outdoor_camera: 2, floodlight_camera: 1, mesh_wifi: 1, network_switch: 1 });
    expect(selection.lines.find((l) => l.role === "mesh_wifi")).toMatchObject({ record_id: EERO_PRO_7, quantity_basis: "fixed", verify: null });
    const roles = selection.lines.map((l) => l.role);
    for (const role of ["camera_storage", "camera_poe_switch", "wired_access_point", "outdoor_access_point"]) expect(roles).not.toContain(role);
    expect(selection.lines.filter((l) => l.record_id === SWITCH)).toHaveLength(1);
    expect(validation.ok).toBe(true);
  });

  it("keeps smoke and CO separate when asked separately, and a keypad or contacts when the request asks for them", async () => {
    const security = async (o: object) => {
      const patterns = await loadPatterns();
      const { scope } = approvedScope({ ...none, existing_detectors: "none", functional_systems: ["alarm panel", "smoke detectors", "CO detectors"], ...o });
      return quantities(materialize(scope, selectPattern(scope.functional_systems, patterns)!));
    };
    const separate = await security({ requested_changes: ["Replace the alarm panel", "Add 3 smoke detectors and 1 CO detector"], requested_quantities: [{ item: "smoke detectors", quantity: 3 }, { item: "CO detector", quantity: 1 }] });
    expect(separate).toMatchObject({ smoke_heat_detector: 3, co_detector: 1 });
    expect(separate).not.toHaveProperty("keypad");
    expect(separate).not.toHaveProperty("door_window_contact");
    expect(await security({ requested_changes: ["Replace the alarm panel and keypad", "Add contacts on the doors and windows"] })).toMatchObject({ keypad: 1, door_window_contact: 1 });
    expect(await security({ requested_changes: ["Replace the alarm panel"], requested_quantities: [{ item: "doors", quantity: 3 }] })).toMatchObject({ door_window_contact: 3 });
  });

  it("dedupes a product two combined patterns price, at the larger count or the rep's own", async () => {
    const patterns = await loadPatterns();
    const job = (o: object) => {
      const { scope } = approvedScope({ ...none, existing_detectors: "not_provided", functional_systems: ["Wi-Fi", "cameras"], ...o });
      return materialize(scope, selectPattern(scope.functional_systems, patterns)!);
    };
    const both = job({ requested_changes: ["Add eero Wi-Fi to the house", "Install 2 turret cameras"] });
    expect(both.lines.filter((l) => l.record_id === SWITCH).map((l) => [l.role, l.quantity])).toEqual([["network_switch", 1]]);
    expect(both.requirements.find((r) => r.system === "video_surveillance")!.roles).not.toContain("camera_poe_switch");
    const two = job({ requested_changes: ["Add eero Wi-Fi to the house", "Install 2 turret cameras", "Add 2 PoE switches"], requested_quantities: [{ item: "PoE switches", quantity: 2 }] });
    expect(two.lines.filter((l) => l.record_id === SWITCH).map((l) => l.quantity)).toEqual([2]);
  });

  it("tells the rep the total in plain words, or why it is withheld, with up to 12 items", async () => {
    const patterns = await loadPatterns();
    const { scope } = approvedScope({ ...none, ...BRITT });
    const { proposal } = await build(selectPattern(scope.functional_systems, patterns)!, BRITT);
    const text = budgetReadyLines(proposal).join("\n");
    expect(text).toMatch(/^Proposal validated for Ted Britt\.\nTotal \$[\d,.]+ incl\. tax \(subtotal \$[\d,.]+, tax \$[\d,.]+\)\./);
    expect(text).not.toContain("(total");
    const items = text.split("\n").filter((l) => l.startsWith("• "));
    expect(items).toHaveLength(12);
    expect(items[0]).toBe("• eero PoE 7 × 1");
    expect(text).toContain(`+${proposal.sections.reduce((n, s) => n + s.lines.length, 0) - 12} more`);
    expect(text).toContain("Allowances (verify on site): Low-voltage cable run (allowance) × 5 10 h, $1,790.00.");
    const withheld = { ...proposal, unresolved: [{ item: "pool automation", role: null, reason: "not covered", escalate: true }], commercial: { ...proposal.commercial, complete: false, total_cents: null } };
    expect(budgetReadyLines(withheld)[1]).toBe(`Priced so far ${formatUsd(proposal.commercial.subtotal_cents)} — total withheld: unresolved: pool automation.`);
  });

  it("matches a requested product to a priced line in any word order, case and punctuation", async () => {
    const pattern = selectPattern(["networking"], await loadPatterns())!;
    const { proposal } = await build(pattern, {
      functional_systems: ["outdoor WiFi"],
      requested_changes: ["Add outdoor WiFi for the back patio and pool"],
      unresolved_questions: ["Requested product: Outdoor Eero PoE 7", "Requested product: EERO outdoor-poe 7", "Requested product: Ubiquiti U7 Outdoor"],
    });
    expect(proposal.remaining_verification.filter((x) => x.startsWith("Requested product"))).toEqual(["Requested product: Ubiquiti U7 Outdoor"]);
  });

  it("Baker: customer's Sony TV, Sony mount named, Leon frame — same lines as before and margin at or above the floor", async () => {
    const tv = (await loadPatterns()).find((p) => p.pattern === "tv_media")!;
    const mount = tv.roles.find((r) => r.role === "tv_mount")!;
    const tvIds = new Set([tv.roles.find((r) => r.role === "television")!, ...(tv.roles.find((r) => r.role === "television")!.variants ?? [])].map((x) => x.product_id));
    // Synthetic records: the Sanus mount at a healthy margin, a Sony TV at a thin one (as TVs are), the $1 parts record.
    const catalog = Object.fromEntries(
      patternRecordIds(tv).map((id, i) => [
        id,
        id === tv.parts!.product_id
          ? product(id, "Livewire", "PARTS", 1, 0.01, { laborItems: [] })
          : id === mount.product_id
            ? product(id, "Sanus", "CILT4-B1", 249.99, 125, { laborItems: [] })
            : id === WATTBOX_WB_200_2
              ? product(id, "WattBox", "WB-200-2", 112.99, 47.71, { laborItems: [] })
            : tvIds.has(id)
              ? product(id, "Sony", `TV-${i}`, 1599, 1312, { laborItems: [] })
              : product(id, "TestCo", `DEV-${i}`, 300, 150, { laborItems: [] }),
      ]),
    );
    const { admitted } = await admitAll(tv, catalog);
    const policy: PolicyRecord = {
      ...POLICY,
      policy: { ...POLICY.policy, margin: { residential_min_gross_margin_pct: 40, commercial_min_gross_margin_pct: 37.5 }, design_delivery: { base_pct: 10, max_pct: 15 } },
    };
    const said = "Mount the customer's 65-inch Sony TV on the living room wall with a Sony ultra slim mount, inside a Leon frame.";
    const baker = {
      client: "Richard Baker",
      functional_systems: ["TV"],
      requested_changes: [said],
      existing_equipment: { status: "described" as const, retained: ["65-inch Sony TV"], removed_or_replaced: [] },
      existing_detectors: "not_provided" as const,
      unresolved_questions: ["Requested product: Sony ultra slim mount", "Requested product: Leon frame"],
    };
    const run = async (o: object) => {
      const { scope, scopeHash, receiptId } = approvedScope({ ...baker, ...o });
      const compiled = compile(materialize(scope, tv), admitted, tv);
      if (!compiled.ok) throw new Error(compiled.errors.join("\n"));
      const proposal = bind(compiled.draft, { runId: "run_test", receiptId, approvalId: "ap_1", scopeHash, scope, policy, releaseId: "rel" });
      return { proposal, validation: validateProposal(proposal, scope, scopeHash, admitted, policy) };
    };
    const variants: Record<string, object> = {
      // As b2b6865 read it: the TV kept, the mount and frame left to verify.
      before: {},
      // The Sony mount counted ("names the model, states the count"): Sony is the mount's brand, not a new Sony TV.
      "mount counted": { requested_quantities: [{ item: "Sony ultra slim mount", quantity: 1 }] },
      // The customer's TV not listed as kept equipment, only in the request's words.
      "TV not listed as kept": { existing_equipment: { status: "none", retained: [], removed_or_replaced: [] } },
      "customer's TV counted": { requested_quantities: [{ item: "customer's 65-inch Sony TV", quantity: 1 }] },
      "client-supplied TV": {
        requested_changes: ["Mount the client-supplied 65-inch Sony TV on the living room wall with a Sony ultra slim mount, inside a Leon frame."],
        existing_equipment: { status: "none", retained: [], removed_or_replaced: [] },
        requested_quantities: [{ item: "TV", quantity: 1 }],
      },
    };
    for (const [name, o] of Object.entries(variants)) {
      const { proposal, validation } = await run(o);
      expect(proposal.sections.flatMap((s) => s.lines.map((l) => `${l.brand} ${l.model} × ${l.quantity}`)), name).toEqual(["Sanus CILT4-B1 × 1", "WattBox WB-200-2 × 1"]);
      // $249.99 mount + 4 h at $179 + 10% Design & Delivery: $1,062.99, as on b2b6865; plus the $112.99 WattBox per mounted TV
      // and its Design & Delivery (Henry, 2026-11-10): $1,186.98.
      expect(proposal.commercial.subtotal_cents, name).toBe(118698);
      expect(proposal.internal.gross_margin_pct!, name).toBeGreaterThanOrEqual(40);
      expect(validation.findings.map((f) => f.code), name).not.toContain("margin_exception");
      expect(proposal.remaining_verification, name).toEqual(
        expect.arrayContaining([
          // A stated count of the Sony mount is the mount's own count (2026-11-06): nothing left to verify about it.
          ...(name === "mount counted" ? [] : ["Sanus tilt TV wall mount: one mount per wall-mounted TV"]),
          expect.stringMatching(/^Sony BRAVIA 7 65" TV \(retained: .*65-inch Sony TV\): existing equipment must be field-tested before it can be reused$/),
          "Requested product: Leon frame",
          "Requested product: Sony ultra slim mount",
        ]),
      );
    }
  });
});

describe("Zack's round 4 (2026-10-15)", () => {
  const none = { existing_equipment: { status: "none" as const, retained: [], removed_or_replaced: [] } };
  const quantities = (sel: ReturnType<typeof materialize>) => Object.fromEntries(sel.lines.map((l) => [l.role, l.quantity]));
  async function job(o: object) {
    const patterns = await loadPatterns();
    const { scope } = approvedScope({ ...none, existing_detectors: "not_provided", ...o });
    const pattern = selectPattern(scope.functional_systems, patterns)!;
    return { scope, pattern, selection: materialize(scope, pattern) };
  }

  it("Bowen-Rees: a stated total of exterior cameras is not more cameras on top of the itemized ones", async () => {
    const { selection } = await job({
      functional_systems: ["video surveillance", "networking"],
      requested_changes: [
        "Add 4 exterior cameras",
        "Install wired Smart doorbell camera at front door (current doorbell and chime is operational)",
        "Install wired camera on the side of the house, facing the parking lot",
        "Install wired camera at the back of the house, facing the back yard",
        "Install wired floodlight camera above the garage, replacing the current floodlight",
        "Install SVR in the basement closet",
        "Add an additional Eero 7 Pro in the son's bedroom; his room is a dead spot",
      ],
      requested_quantities: [
        { item: "exterior cameras", quantity: 4 },
        { item: "wired Smart doorbell camera", quantity: 1 },
        { item: "wired camera on the side of the house", quantity: 1 },
        { item: "wired camera at the back of the house", quantity: 1 },
        { item: "wired floodlight camera", quantity: 1 },
        { item: "SVR", quantity: 1 },
        { item: "Eero 7 Pro", quantity: 1 },
      ],
    });
    const q = quantities(selection);
    expect(q).toMatchObject({ outdoor_camera: 2, floodlight_camera: 1, doorbell_camera: 1, nvr: 1, network_switch: 1 });
    expect(q.outdoor_camera! + q.floodlight_camera! + q.doorbell_camera!).toBe(4);
    // Staging smoke, 2026-10-27: "wired cameras × 2" beside one wired floodlight and one wired doorbell camera is the two
    // wired cameras the request names on their own, not a total of the other two that happens to match.
    const counts = (extra: Array<{ item: string; quantity: number }>) =>
      job({
        functional_systems: ["video surveillance", "video doorbell"],
        requested_changes: [
          "Install 1 wired smart doorbell camera at the front door (current doorbell and chime work)",
          "Install 1 wired camera on the side of the house",
          "Install 1 wired camera at the back of the house",
          "Install 1 wired floodlight camera above the garage",
          "SVR in the basement closet",
        ],
        existing_equipment: { status: "described", retained: ["existing doorbell and chime"], removed_or_replaced: [] },
        requested_quantities: [
          ...extra,
          { item: "svr", quantity: 1 },
          { item: "wired cameras", quantity: 2 },
          { item: "wired floodlight camera", quantity: 1 },
          { item: "wired smart doorbell camera", quantity: 1 },
        ],
      });
    expect(quantities((await counts([])).selection)).toMatchObject({ outdoor_camera: 2, floodlight_camera: 1, doorbell_camera: 1, nvr: 1 });
    // A real total over them still goes: "4 exterior cameras" is the 2 wired cameras, the floodlight and the doorbell.
    const totaled = quantities((await counts([{ item: "exterior cameras", quantity: 4 }])).selection);
    expect(totaled).toMatchObject({ outdoor_camera: 2, floodlight_camera: 1, doorbell_camera: 1 });
    // A total of something else stays: 4 motion detectors are not the 2 smoke and 2 CO detectors.
    const security = await job({
      existing_detectors: "none",
      functional_systems: ["alarm panel", "motion detectors", "smoke detectors", "CO detectors"],
      requested_changes: ["Replace the alarm panel", "Add 4 motion detectors, 2 smoke detectors and 2 CO detectors"],
      requested_quantities: [{ item: "motion detectors", quantity: 4 }, { item: "smoke detectors", quantity: 2 }, { item: "CO detectors", quantity: 2 }],
    });
    expect(quantities(security.selection)).toMatchObject({ motion_detector: 4, smoke_heat_detector: 2, co_detector: 2 });
  });

  it("Britt: 2 smoke/CO detectors upstairs and 2 downstairs are 4 of each, however the floors are written", async () => {
    const counts: Array<Array<{ item: string; quantity: number }>> = [
      [{ item: "smoke/CO detectors (upstairs)", quantity: 2 }, { item: "smoke/CO detectors (downstairs)", quantity: 2 }],
      [{ item: "upstairs smoke/CO detectors", quantity: 2 }, { item: "downstairs smoke/CO detectors", quantity: 2 }],
      [{ item: "smoke/CO detectors", quantity: 4 }, { item: "smoke/CO detectors upstairs", quantity: 2 }, { item: "smoke/CO detectors downstairs", quantity: 2 }],
      // The same item listed once per floor (the normalizer used to keep only the last count).
      [{ item: "smoke/CO detectors", quantity: 2 }, { item: "smoke/CO detectors", quantity: 2 }],
    ];
    for (const requested_quantities of counts) {
      const { selection } = await job({
        existing_detectors: "none",
        functional_systems: ["security system", "smoke/CO detectors"],
        requested_changes: ["Install security panel in hallway", "Install 2 smoke/CO detectors upstairs", "Install 2 smoke/CO detectors downstairs"],
        requested_quantities,
      });
      expect(quantities(selection), JSON.stringify(requested_quantities)).toMatchObject({ smoke_heat_detector: 4, co_detector: 4 });
    }
  });

  it("Britt: a PoE access point and wired drops price the wired eero and a cable run each, not an eero mesh or an outdoor eero", async () => {
    for (const o of [
      {
        requested_changes: [
          "Add Ethernet port in master bedroom on top floor",
          "Add PoE access point in hallway of the top floor",
          "Add Ethernet port in dining room",
          "Add Ethernet port in living room",
          "Add Ethernet port behind the outdoor TV location on the back porch",
        ],
      },
      {
        // One change for the whole network section, with the outdoor TV in it.
        requested_changes: ["Network: Ethernet ports in the master bedroom, dining room and living room, and one behind the outdoor TV on the back porch; PoE access point in the top floor hallway"],
        requested_quantities: [{ item: "network drops", quantity: 5 }, { item: "PoE access point", quantity: 1 }],
      },
    ]) {
      const { selection } = await job({ functional_systems: ["networking"], ...o });
      // An add-on ("Add …" only) prices just the access point; a complete job adds the PoE switch, OvrC and WattBox with it.
      expect(quantities(selection)).toEqual(selection.add_on ? { wired_access_point: 1 } : { wired_access_point: 1, network_switch: 1, remote_management: 1, power_protection: 1 });
      expect(selection.labor_allowances.map((a) => [a.key, a.quantity])).toEqual([["wiring_run", 5]]);
      expect(selection.to_verify).toEqual(["eero access points join an eero network: confirm the existing eero router, or add an eero Pro 7 as the router"]);
    }
    // Wi-Fi asked for still prices the mesh, and an outdoor eero beside Wi-Fi words.
    const wifi = await job({ functional_systems: ["networking"], requested_changes: ["Add eero Wi-Fi to the house and a PoE access point for the back porch coverage"] });
    expect(quantities(wifi.selection)).toMatchObject({ mesh_wifi: 3, wired_access_point: 1, outdoor_access_point: 1 });
    expect(wifi.selection.to_verify).toEqual([]);
  });

  it("McGetrick: a kept Control4 controller is listed to field-test without withholding the total, and no Halo remote is added", async () => {
    const { selection } = await job({
      functional_systems: ["TV", "Control4"],
      requested_changes: ["Provide a new 65-inch TV for the family room on an articulated mount", "Integrate the TV with the existing Control4 controller"],
      requested_quantities: [{ item: "65-inch TV", quantity: 1 }],
      existing_equipment: { status: "described", retained: ["Control4 controller"], removed_or_replaced: [] },
    });
    expect(selection.unresolved).toEqual([]);
    // A WattBox per wall-mounted TV (Henry, 2026-11-10).
    expect(quantities(selection)).toEqual({ television: 1, tv_mount_articulating: 1, tv_power_protection: 1 });
    expect(selection.to_verify).toEqual(["Control4 CORE 1 controller (retained: Control4 controller): existing equipment must be field-tested before it can be reused"]);
    expect(selection.requirements.find((r) => r.system === "home_automation")).toMatchObject({ classification: "allowance", note: "existing equipment kept: Control4 CORE 1 controller" });
    // A remote the request asks for is still priced.
    const remote = await job({ functional_systems: ["Control4"], requested_changes: ["Add a Control4 Halo remote for the family room"] });
    expect(quantities(remote.selection)).toMatchObject({ automation_remote: 1 });
  });

  it("McGetrick: a 75\" full-weather outdoor TV is never priced as an indoor TV", async () => {
    const patterns = await loadPatterns();
    const tv = patterns.find((p) => p.pattern === "tv_media")!;
    const indoor = new Set([tv.roles.find((r) => r.role === "television")!.product_id, ...tv.roles.find((r) => r.role === "television")!.variants!.filter((v) => !v.outdoor).map((v) => v.product_id)]);
    const { selection } = await job({
      functional_systems: ["outdoor TV"],
      requested_changes: ['Provide a new 75" full weather outdoor TV for the patio', "Install on an articulated mount"],
      requested_quantities: [{ item: '75" full weather outdoor TV', quantity: 1 }],
    });
    const line = selection.lines.find((l) => l.role === "television");
    expect(line && indoor.has(line.record_id)).toBeFalsy();
    // Henry, 2026-10-15: the Samsung Terrace QN75LST9D, Livewire's most quoted 75" outdoor TV.
    expect(line!.record_id).toBe("23502905-bbcf-4e3f-af0d-9bf230a9ad14");
    // Henry, 2026-11-10: outdoors, the SunBrite SB-WM-ART2-L (42-75") replaces the Strong ART2-L (37-70"), as on Marshall's Morales quote.
    expect(selection.lines.find((l) => l.role === "tv_mount_articulating")!.record_id).toBe("e06d2894-e654-4e27-b55a-447dd33de949");
    expect(selection.to_verify).toEqual([]);
    // An outdoor size with no approved outdoor model is listed to price, not priced as an indoor TV.
    const odd = await job({ functional_systems: ["outdoor TV"], requested_changes: ['Provide a new 85" weatherproof TV for the pool deck'], requested_quantities: [{ item: '85" weatherproof TV', quantity: 1 }] });
    expect(odd.selection.lines.find((l) => l.role === "television")).toBeUndefined();
    expect(odd.selection.to_verify).toEqual(['Requested product: 85" outdoor TV (no Livewire standard outdoor model at this size; priced in the final proposal)']);
    // The customer's outdoor TV is theirs, as before.
    const own = await job({ functional_systems: ["outdoor TV"], requested_changes: ["Mount the customer's 55-inch outdoor TV on the porch"] });
    expect(own.selection.lines.find((l) => l.role === "television")).toBeUndefined();
    // An indoor 75" TV prices the 75" BRAVIA 7 (Henry, 2026-10-27).
    const inside = await job({ functional_systems: ["TV"], requested_changes: ['Provide a new 75" TV for the family room'], requested_quantities: [{ item: '75" TV', quantity: 1 }] });
    expect(inside.selection.lines.find((l) => l.role === "television")!.record_id).toBe("37d42d83-6eb6-47d2-90a3-ccbd95110fd5");
  });

  it("Biscuit Belly: Klipsch in-ceiling speakers price Klipsch, 70V on a commercial job, each at the count stated", async () => {
    const klipsch = async (market: string) =>
      (
        await job({
          market,
          functional_systems: ["audio"],
          requested_changes: ["Replace the 3 indoor speakers with Klipsch in-ceiling speakers", "Replace the amplifier"],
          requested_quantities: [{ item: "Klipsch in-ceiling speakers", quantity: 3 }],
        })
      ).selection.lines.find((l) => l.role === "in_ceiling_speakers")!;
    // The PIC-650-T record is a pair in D-Tools ("Professional In-Ceiling Speaker - Pair"): 3 speakers are 2 pairs (Zack, 2026-10-19).
    expect(await klipsch("commercial")).toMatchObject({ record_id: "2d7cf03e-3887-42d6-86f0-7ca328448201", quantity: 2, requested_model: "PIC-650-T BW" });
    expect(await klipsch("residential")).toMatchObject({ record_id: "2a31c82f-fc48-481f-86ae-57bf40bc0e6d", quantity: 3, requested_model: "CS-16C II" });
    // No brand named: the Sonos standard, as before.
    const sonos = await job({ functional_systems: ["audio"], requested_changes: ["Add in-ceiling speakers in the kitchen"], requested_quantities: [{ item: "in-ceiling speakers", quantity: 2 }] });
    expect(sonos.selection.lines.find((l) => l.role === "in_ceiling_speakers")).toMatchObject({ quantity: 1 });
    expect(sonos.selection.lines.find((l) => l.role === "in_ceiling_speakers")!.requested_model).toBeUndefined();
  });

  it("Crowder: trench and conduit labor scale with the length given, conduit in the trench at its own rate", async () => {
    const site = async (changes: string[]) =>
      Object.fromEntries((await job({ functional_systems: ["outdoor WiFi", "trenching", "conduit"], requested_changes: ["Add an outdoor eero at the post", ...changes] })).selection.labor_allowances.map((a) => [a.key, [a.hours, a.feet ?? null]]));
    // 120 ft × 0.083 h = 10 h of trench; two conduits in it, 240 ft × 0.05 h = 12 h.
    expect(await site(["Hand trench 120 ft from the house to the post, cut and relay the sod", "Lay two conduits in the trench, glued in sections"])).toEqual({ trenching: [10, 120], conduit: [12, 240] });
    expect(await site(["Hand trench 120 ft with the sod cut and relaid, plus two conduits glued and laid in sections"])).toEqual({ trenching: [10, 120], conduit: [12, 240] });
    // Conduit on its own: 50 ft × 0.17 h = 8.5 h. No length: the flat templates.
    expect(await site(["Run 50 ft of conduit along the garage wall"])).toEqual({ trenching: [6, null], conduit: [8.5, 50] });
    expect(await site(["Run conduit from the head end to the post", "Trench to the post"])).toEqual({ trenching: [6, null], conduit: [6, null] });
    // Short runs keep the minimum.
    expect(await site(["Trench 30 ft to the lamp post"])).toEqual({ trenching: [6, 30], conduit: [6, 30] });
  });

  it("Crowder: the Apple TV is the 2026 SKU, not the discontinued one (Ben, 2026-10-14)", async () => {
    const tv = (await loadPatterns()).find((p) => p.pattern === "tv_media")!;
    expect(tv.roles.find((r) => r.role === "streamer")!.product_id).toBe("84e7060d-cd26-49b5-bbc7-cd9162dff768");
  });
});

describe("staging smoke, Britt (2026-10-15)", () => {
  it("prices the security system, 4+4 smoke/CO and both wired cameras from the receipt the interpreter produced", async () => {
    const patterns = await loadPatterns();
    // The staging receipt: no security system among the model's systems, the places inside the camera items.
    const { scope } = approvedScope({
      existing_detectors: "none",
      functional_systems: ["audio_video", "climate_control", "co_detection", "fire_detection", "networking", "video_doorbell", "video_surveillance"],
      existing_equipment: { status: "described", retained: ["current doorbell and chime", "customer's 55-inch outdoor TV"], removed_or_replaced: [] },
      requested_changes: [
        "Add Ethernet ports in the master bedroom, dining room and living room, and one behind the outdoor TV on the back porch",
        "Add a PoE access point in the top floor hallway",
        "Mount the customer's 55-inch outdoor TV on an articulated mounting bracket",
        "Install the SVR in the dining room",
        "Install the security panel in the hallway from the garage to the kitchen",
        "Install a wired smart doorbell camera",
        "Install a wired floodlight camera above the garage, a wired camera at the front of the house and one on the back corner",
        "Install 2 smoke/CO detectors upstairs and 2 downstairs",
        "Install a smart thermostat downstairs",
      ],
      requested_quantities: [
        { item: "ethernet ports", quantity: 4 },
        { item: "poe access points", quantity: 1 },
        { item: "security panel", quantity: 1 },
        { item: "smart thermostats", quantity: 1 },
        { item: "smoke/co detectors downstairs", quantity: 2 },
        { item: "smoke/co detectors upstairs", quantity: 2 },
        { item: "svr", quantity: 1 },
        { item: "wired back corner cameras", quantity: 1 },
        { item: "wired floodlight cameras", quantity: 1 },
        { item: "wired front cameras", quantity: 1 },
        { item: "wired smart doorbell cameras", quantity: 1 },
      ],
    });
    expect(scope.functional_systems).toContain("intrusion_security");
    const pattern = selectPattern(scope.functional_systems, patterns)!;
    expect(pattern.pattern).toContain("security_modernization");
    const q = Object.fromEntries(materialize(scope, pattern).lines.map((l) => [l.role, l.quantity]));
    expect(q).toMatchObject({ security_panel: 1, smoke_heat_detector: 4, co_detector: 4, outdoor_camera: 2, floodlight_camera: 1, doorbell_camera: 1, nvr: 1, wired_access_point: 1, thermostat: 1 });
    // A kept panel is not a request for one.
    const { scope: kept } = approvedScope({ functional_systems: ["cameras"], existing_detectors: "not_provided", requested_changes: ["Add 2 cameras; keep the existing security panel"] });
    expect(kept.functional_systems).not.toContain("intrusion_security");
  });
});

describe("Zack's round 5 (2026-10-19)", () => {
  const none = { existing_equipment: { status: "none" as const, retained: [], removed_or_replaced: [] } };
  const quantities = (sel: ReturnType<typeof materialize>) => Object.fromEntries(sel.lines.map((l) => [l.role, l.quantity]));
  async function job(o: object) {
    const patterns = await loadPatterns();
    const { scope } = approvedScope({ ...none, client: "Ted Britt", existing_detectors: "none", ...o });
    const pattern = selectPattern(scope.functional_systems, patterns)!;
    return { scope, pattern, selection: materialize(scope, pattern) };
  }
  /** Synthetic records with the real brands where wording depends on them, at $300 a device; the $1 parts record. */
  async function compiled(o: object) {
    const { scope, pattern, selection } = await job(o);
    const sonos = new Set(pattern.roles.filter((r) => /sonos/i.test(r.label)).map((r) => r.product_id));
    // A brand's record carries its own model, as compile checks a requested model against the catalog.
    const brands = new Map(pattern.roles.flatMap((r) => (r.brand_variants ?? []).map((v) => [v.product_id, [v.brand, v.model] as const])));
    const catalog = Object.fromEntries(
      patternRecordIds(pattern).map((id, i) => [
        id,
        id === pattern.parts!.product_id
          ? product(id, "Livewire", "PARTS", 1, 0.01, { laborItems: [] })
          : product(id, brands.get(id)?.[0] ?? (sonos.has(id) ? "Sonos" : "TestCo"), brands.get(id)?.[1] ?? `DEV-${i}`, 300, 150, { laborItems: [] }),
      ]),
    );
    const { admitted } = await admitAll(pattern, catalog);
    const result = compile(selection, admitted, pattern);
    if (!result.ok) throw new Error(result.errors.join("\n"));
    return { scope, selection, draft: result.draft };
  }
  const SAMSUNG_55 = "25fa5dd7-fb1f-4d71-bec2-7bcb7b9db9ac";
  // Ted Britt (run_5f446650), the network and outdoor TV as Zack wrote them.
  const BRITT_NETWORK = [
    "Ethernet port in master bedroom on top floor",
    "POE Access point in hallway of the top floor",
    "Ethernet port in dining room",
    "Ethernet port in living room",
    "Ethernet port at the back of the house behind the outdoor TV location on the porch at the back of the house",
  ];

  it("Britt: a 55’’ outdoor rated TV is priced as the 55\" Samsung Terrace, and its count adds no outdoor eero", async () => {
    for (const tv of ["55’’ Outdoor rated TV with cover", "Install 55'' outdoor rated TV with cover", 'Install 55" outdoor rated TV with cover']) {
      for (const counted of [true, false]) {
        const { selection } = await job({
          functional_systems: ["networking", "outdoor TV"],
          requested_changes: [...BRITT_NETWORK, tv, "Articulated mounting bracket"],
          ...(counted ? { requested_quantities: [{ item: "Outdoor rated TV", quantity: 1 }] } : {}),
        });
        expect(selection.lines.find((l) => l.role === "television")).toMatchObject({ record_id: SAMSUNG_55, quantity: 1 });
        const roles = selection.lines.map((l) => l.role);
        expect(roles).not.toContain("outdoor_access_point");
        expect(roles).not.toContain("mesh_wifi");
        expect(selection.labor_allowances.map((a) => [a.key, a.quantity])).toEqual([["wiring_run", 5]]);
      }
    }
    // The customer's or an existing outdoor TV is still theirs.
    for (const change of ["Mount the customer's 55-inch outdoor TV on the porch", "Mount the existing 55'' outdoor TV on the porch"]) {
      const { selection } = await job({ functional_systems: ["outdoor TV"], requested_changes: [change] });
      expect(selection.lines.find((l) => l.role === "television")).toBeUndefined();
    }
  });

  it("Britt: the cable runs the budget prices cover a \"prewire\" service, so it doesn't withhold the total", async () => {
    const { selection } = await job({ functional_systems: ["networking"], service_categories: ["prewire", "installation"], requested_changes: BRITT_NETWORK });
    expect(selection.labor_allowances.map((a) => [a.key, a.quantity])).toEqual([["wiring_run", 5]]);
    expect(selection.allowances).toEqual([]);
  });

  it("Crowder: conduit by the stick, a trench depth that isn't a length, and a pipe size that isn't a count", async () => {
    const site = async (changes: string[]) =>
      Object.fromEntries((await job({ functional_systems: ["networking", "conduit", "trenching"], requested_changes: ["Add an outdoor eero PoE 7 at the post", ...changes] })).selection.labor_allowances.filter((a) => a.key !== "electrical_outlet").map((a) => [a.key, [a.hours, a.feet ?? null]]));
    // 12 sticks of 10 ft for data and 12 for electrical: 240 ft of conduit in a 120 ft trench. Henry, 2026-10-15: 10 h of trench and 12 h of conduit.
    expect(
      await site([
        "2 Cat6 burial runs through conduit from head end location to post location in the front yard",
        "12 - 10ft sticks of 3/4 conduit for data",
        "12 - 10ft sticks of 3/4 inch conduit for electrical",
        "120ft of conduit is likely enough",
        "Hand trench 1ft down along the same lines as the house power",
      ]),
    ).toEqual({ trenching: [10, 120], conduit: [12, 240] });
    // A depth alone gives the trench no length.
    expect(await site(["Hand trench 1 ft deep to the post"])).toMatchObject({ trenching: [6, null] });
    // "3/4 conduit" is one conduit, not four.
    expect(await site(["Run 50 ft of 3/4 conduit along the garage wall"])).toMatchObject({ conduit: [8.5, 50] });
  });

  it("Biscuit Belly: two restroom speakers on a commercial job are one PIC-650-T pair, and the amp counts both", async () => {
    const { selection } = await job({
      market: "commercial",
      client: "Ronnie Santillo",
      functional_systems: ["audio"],
      requested_changes: ["1 x new amplifier for background music on the existing 3 indoor and 2 terrace speakers", "1 x Klipsch in-ceiling speaker in the female and male restrooms each"],
      requested_quantities: [{ item: "Klipsch in-ceiling speaker", quantity: 2 }],
    });
    expect(selection.lines.find((l) => l.role === "in_ceiling_speakers")).toMatchObject({ record_id: "2d7cf03e-3887-42d6-86f0-7ca328448201", quantity: 1 });
  });

  it("McGetrick: a TV over 70\" gets an outdoor or full-motion mount that fits; one no mount fits is listed to confirm", async () => {
    const mount = (r: Awaited<ReturnType<typeof job>>) => r.selection.lines.find((l) => l.role === "tv_mount_articulating")!.record_id;
    const big = await job({ functional_systems: ["outdoor TV"], requested_changes: ['Provide a new 75" full weather outdoor TV', "Install an articulated mounting bracket"], requested_quantities: [{ item: '75" full weather outdoor TV', quantity: 1 }] });
    expect(mount(big)).toBe("e06d2894-e654-4e27-b55a-447dd33de949");
    expect(big.selection.to_verify).toEqual([]);
    const indoor = await job({ functional_systems: ["TV"], requested_changes: ['Mount the customer\'s 85" TV on an articulating mount in the family room'] });
    expect(mount(indoor)).toBe("2b111277-c810-411c-bebd-297ac03631ea");
    expect(indoor.selection.to_verify).toEqual([]);
    // 98" outdoors is beyond every approved mount: the standard, listed to confirm.
    const huge = await job({ functional_systems: ["outdoor TV"], requested_changes: ['Mount the customer\'s 98" outdoor TV on the patio on an articulating mount'] });
    expect(mount(huge)).toBe("e984e610-2be4-4e3e-9407-a90d3a70b6c8");
    expect(huge.selection.to_verify).toEqual(['Strong articulating TV wall mount is rated for 37-70" TVs and the TV is 98": confirm a mount rated for it']);
    const fits = await job({ functional_systems: ["outdoor TV"], requested_changes: ['Install 55" outdoor rated TV with cover', "Articulated mounting bracket"] });
    expect(fits.selection.to_verify).toEqual([]);
    // The tilt mount is rated 42-90": a 77" TV fits.
    const tilt = await job({ functional_systems: ["TV"], requested_changes: ['Provide a new 77" TV for the family room'], requested_quantities: [{ item: '77" TV', quantity: 1 }] });
    expect(tilt.selection.to_verify.filter((v) => /rated for/.test(v))).toEqual([]);
  });

  it("assumptions fit the job: no drywall for a TV outdoors or on a cart, no Sonos app without Sonos, and a commercial job is no residence", async () => {
    const outdoor = await compiled({ functional_systems: ["outdoor TV"], requested_changes: ['Install 55" outdoor rated TV with cover', "Articulated mounting bracket"] });
    expect(outdoor.draft.assumptions).toContain("The outdoor TV mounts to a solid exterior wall or structure, with weatherproof power and data at the mount.");
    expect(outdoor.draft.assumptions.some((a) => /drywall/.test(a))).toBe(false);
    const cart = await compiled({ functional_systems: ["TV"], requested_changes: ["Mount the customer's 75 inch TV on a rolling cart"] });
    expect(cart.draft.assumptions).toContain("The TV goes on a rolling cart; no wall mounting is included.");
    const indoor = await compiled({ functional_systems: ["TV"], requested_changes: ['Mount the customer\'s 65" TV on the family room wall'] });
    expect(indoor.draft.assumptions).toContain("TVs are mounted on standard drywall over wood studs, with power and data concealed in the wall.");
    const commercial = await compiled({
      market: "commercial",
      client: "Ronnie Santillo",
      functional_systems: ["audio"],
      requested_changes: ["1 x new amplifier for background music on the existing 3 indoor and 2 terrace speakers", "1 x Klipsch in-ceiling speaker in the female and male restrooms each"],
      requested_quantities: [{ item: "Klipsch in-ceiling speaker", quantity: 2 }],
    });
    expect(commercial.draft.assumptions.some((a) => /Sonos/.test(a))).toBe(false);
    expect(commercial.draft.assumptions).toContain("A working Wi-Fi network covers the equipment location.");
    const sonos = await compiled({ functional_systems: ["audio"], requested_changes: ["Add in-ceiling speakers in the kitchen"], requested_quantities: [{ item: "in-ceiling speakers", quantity: 2 }] });
    expect(sonos.draft.assumptions).toContain("A working Wi-Fi network covers the equipment location; Sonos is controlled from the Sonos app.");
    const proposal = bind(commercial.draft, { runId: "run_test", receiptId: "rc_1", approvalId: "ap_1", scopeHash: "h", scope: commercial.scope, policy: POLICY, releaseId: "rel" });
    const view = customerView(proposal);
    expect(view.title).toBe("Commercial Audio Budget");
    expect(view.intro.systems).toBe("commercial audio");
    expect(view.market).toBe("commercial");
  });
  it("Ben Khandan-Barani: relocating the client's Nest doorbell wiring builds, with no doorbell priced", async () => {
    // run_6fe66455 blocked: "critical role Alarm.com video doorbell … is neither priced nor unresolved".
    const { selection } = await compiled({
      client: "Ben Khandan-Barani",
      functional_systems: ["networking", "video doorbell", "TV"],
      requested_changes: [
        "Relocate doorbell wiring to the right side of the front door",
        "Install and configure the client-supplied Google Nest doorbell",
        "Mount the customer-supplied 65-inch Samsung Frame TV on the brick wall",
        "Install a network switch in the TV room cabinet",
      ],
    });
    expect(selection.lines.map((l) => l.role)).not.toContain("doorbell_camera");
    expect(selection.requirements.find((r) => r.system === "video_doorbell")).toMatchObject({ classification: "allowance" });
  });
  it("Henry, 10/19: commercial audio asks what plays the music; each wired camera says its Cat6 run is included", async () => {
    const restaurant = await job({
      market: "commercial",
      client: "Ronnie Santillo",
      functional_systems: ["audio"],
      requested_changes: ["1 x new amplifier for background music on the existing 3 indoor and 2 terrace speakers"],
    });
    expect(restaurant.selection.to_verify).toContain("Music source: none is priced; confirm what plays the music (the client's phone, POS or music service, or a Sonos Port)");
    const home = await job({ functional_systems: ["audio"], requested_changes: ["Add in-ceiling speakers in the kitchen"], requested_quantities: [{ item: "in-ceiling speakers", quantity: 2 }] });
    expect(home.selection.to_verify.some((v) => /Music source/.test(v))).toBe(false);
    const cams = await compiled({ functional_systems: ["video surveillance"], requested_changes: ["1 x wired camera at the front of the house", "1 x wired camera on the back corner"], requested_quantities: [{ item: "wired camera", quantity: 2 }] });
    const line = cams.draft.lines.find((l) => l.role === "outdoor_camera")!;
    expect(line.note).toBe("Includes its Cat6 run to the PoE switch: the run is in the install labor and the cable in Design & Delivery.");
    const view = customerView(bind(cams.draft, { runId: "run_test", receiptId: "rc_1", approvalId: "ap_1", scopeHash: "h", scope: cams.scope, policy: POLICY, releaseId: "rel" }));
    expect(view.sections.flatMap((x) => x.items).find((i) => i.note)!.note).toBe(line.note);
  });
});

describe("Zack's round 6 (2026-10-23)", () => {
  const none = { existing_equipment: { status: "none" as const, retained: [], removed_or_replaced: [] } };
  const quantities = (sel: ReturnType<typeof materialize>) => Object.fromEntries(sel.lines.map((l) => [l.role, l.quantity]));
  const SWITCH = "de42b9ff-167d-438c-88e0-df8afd6b46c9";
  async function job(o: object) {
    const patterns = await loadPatterns();
    const { scope, scopeHash, receiptId } = approvedScope({ ...none, existing_detectors: "not_provided", ...o });
    const pattern = selectPattern(scope.functional_systems, patterns)!;
    return { scope, scopeHash, receiptId, pattern, selection: materialize(scope, pattern) };
  }
  /** Synthetic records at $300 a device (a brand's record with its own model), the $1 parts record; compiled and bound. */
  async function built(o: object) {
    const { scope, scopeHash, receiptId, pattern, selection } = await job(o);
    const brands = new Map(pattern.roles.flatMap((r) => (r.brand_variants ?? []).map((v) => [v.product_id, [v.brand, v.model] as const])));
    const catalog = Object.fromEntries(
      patternRecordIds(pattern).map((id, i) => [
        id,
        id === pattern.parts!.product_id
          ? product(id, "Livewire", "PARTS", 1, 0.01, { laborItems: [] })
          : product(id, brands.get(id)?.[0] ?? "TestCo", brands.get(id)?.[1] ?? `DEV-${i}`, 300, 150, { laborItems: [] }),
      ]),
    );
    const { admitted } = await admitAll(pattern, catalog);
    const result = compile(selection, admitted, pattern);
    if (!result.ok) throw new Error(result.errors.join("\n"));
    const proposal = bind(result.draft, { runId: "run_test", receiptId, approvalId: "ap_1", scopeHash, scope, policy: POLICY, releaseId: "rel" });
    return { scope, selection, draft: result.draft, proposal };
  }

  it("Bowen-Rees: wired cameras added with \"Add …\" wording still get the PoE switch that powers them", async () => {
    // run_8ed480693: every change read as "Add …", so the job priced as an add-on and the switch dropped ($7,761 → $4,731).
    const { selection } = await job({
      client: "Melissa Bowen-Rees",
      functional_systems: ["video surveillance", "networking"],
      existing_equipment: { status: "described", retained: ["current doorbell and chime"], removed_or_replaced: ["current floodlight"] },
      requested_changes: [
        "Add 4 exterior cameras",
        "Add a wired Smart doorbell camera at the front door",
        "Add a wired camera on the side of the house, facing the parking lot",
        "Add a wired camera at the back of the house, facing the back yard",
        "Add a wired floodlight camera above the garage, replacing the current floodlight",
        "Add an SVR in the basement closet",
        "Add an additional Eero 7 Pro in the son's bedroom",
      ],
      requested_quantities: [
        { item: "exterior cameras", quantity: 4 },
        { item: "wired Smart doorbell camera", quantity: 1 },
        { item: "wired camera on the side of the house", quantity: 1 },
        { item: "wired camera at the back of the house", quantity: 1 },
        { item: "wired floodlight camera", quantity: 1 },
        { item: "SVR", quantity: 1 },
        { item: "Eero 7 Pro", quantity: 1 },
      ],
    });
    expect(selection.add_on).toBe(true);
    expect(quantities(selection)).toMatchObject({ outdoor_camera: 2, floodlight_camera: 1, doorbell_camera: 1, nvr: 1, mesh_wifi: 1 });
    expect(selection.lines.filter((l) => l.record_id === SWITCH)).toHaveLength(1);
    // A floodlight camera alone takes no switch, and neither does a camera added to cameras the customer keeps.
    const flood = await job({ functional_systems: ["video surveillance"], requested_changes: ["Add a floodlight camera above the garage"] });
    expect(flood.selection.lines.some((l) => l.record_id === SWITCH)).toBe(false);
    const kept = await job({
      functional_systems: ["video surveillance"],
      existing_equipment: { status: "described", retained: ["existing Alarm.com cameras"], removed_or_replaced: [] },
      requested_changes: ["Add 1 wired camera at the back corner"],
      requested_quantities: [{ item: "wired camera", quantity: 1 }],
    });
    expect(quantities(kept.selection)).toEqual({ outdoor_camera: 1 });
  });

  it("Crowder: conduit counted as \"10ft sticks\" with the count beside it is 120 ft per run, once however often it is stated", async () => {
    // run_918da0cb: the counts went to the stated quantities, and "10ft sticks" alone was read as 10 ft (6 h each).
    const site = async (o: object) =>
      Object.fromEntries(
        (await job({ functional_systems: ["networking", "conduit", "trenching"], ...o })).selection.labor_allowances.filter((a) => a.key === "trenching" || a.key === "conduit").map((a) => [a.key, [a.hours, a.feet ?? null]]),
      );
    const changes = [
      "Add an outdoor eero PoE 7 at the post",
      "Run 2 Cat6 burial runs through conduit from the head end to the post in the front yard",
      "Run 1 electrical run through conduit along the same path",
      "Hand trench 1ft down along the same lines as the house power; cut the sod, lay the conduit in sections and relay the sod",
    ];
    const sticks = [
      { item: "10ft sticks of 3/4 conduit for data", quantity: 12 },
      { item: "10ft sticks of 3/4 inch conduit for electrical", quantity: 12 },
    ];
    expect(await site({ requested_changes: changes, requested_quantities: sticks })).toEqual({ trenching: [10, 120], conduit: [12, 240] });
    // The same sticks as a change and a stated count are not 480 ft.
    expect(
      await site({ requested_changes: [...changes, "12 - 10ft sticks of 3/4 conduit for data", "12 - 10ft sticks of 3/4 inch conduit for electrical"], requested_quantities: sticks }),
    ).toEqual({ trenching: [10, 120], conduit: [12, 240] });
  });

  it("Britt: a count of 4 Ethernet ports and a PoE access point is still 5 cable runs", async () => {
    const { selection } = await job({
      functional_systems: ["networking"],
      requested_changes: [
        "Ethernet port in master bedroom on top floor",
        "POE Access point in hallway of the top floor",
        "Ethernet port in dining room",
        "Ethernet port in living room",
        "Ethernet port at the back of the house behind the outdoor TV location on the porch",
      ],
      requested_quantities: [{ item: "ethernet ports", quantity: 4 }, { item: "PoE access point", quantity: 1 }],
    });
    expect(selection.labor_allowances.map((a) => [a.key, a.quantity])).toEqual([["wiring_run", 5]]);
  });

  it("Britt: a 55\" outdoor TV goes on the Sanus outdoor mount, like McGetrick's 75\"; an indoor one stays on the Strong", async () => {
    const mount = async (o: object) => (await job(o)).selection.lines.find((l) => l.role === "tv_mount_articulating")!.record_id;
    expect(await mount({ functional_systems: ["outdoor TV"], requested_changes: ["55’’ Outdoor rated TV with cover", "Articulated mounting bracket"] })).toBe("e06d2894-e654-4e27-b55a-447dd33de949");
    expect(await mount({ functional_systems: ["TV"], requested_changes: ["Mount the customer's 55-inch TV in the living room on an articulating mount"] })).toBe("e984e610-2be4-4e3e-9407-a90d3a70b6c8");
  });

  it("McGetrick: a kept Control4 system prices nothing from home automation, so the budget isn't titled or worded for it", async () => {
    // run_aa12f15e: "Home Automation" in the title and Control4 CORE 1 assumptions, with no Control4 gear priced.
    const { draft, proposal } = await built({
      client: "Brad McGetrick",
      functional_systems: ["outdoor TV", "Control4"],
      existing_equipment: { status: "described", retained: ["Control4 system"], removed_or_replaced: [] },
      requested_changes: ['Provide a new 75" full weather outdoor TV with an articulated mounting bracket', "Connect the TV audio to the existing Control4 system"],
      requested_quantities: [{ item: '75" full weather outdoor TV', quantity: 1 }],
    });
    expect(draft.pattern).toBe("home_automation+tv_media");
    expect(draft.title_pattern).toBe("tv_media");
    expect(draft.assumptions.some((a) => /CORE 1/.test(a))).toBe(false);
    expect(draft.exclusions.some((x) => /4Sight/.test(x))).toBe(false);
    const view = customerView(proposal);
    expect(view.title).not.toMatch(/Automation/);
    expect(view.intro.systems).not.toMatch(/automation/);
    // The kept controller is still listed to field-test.
    expect(proposal.remaining_verification.some((v) => /Control4 CORE 1 controller \(retained/.test(v))).toBe(true);
    // A job that prices from every part keeps the full title and wording.
    const both = await built({ functional_systems: ["TV", "Control4"], requested_changes: ['Provide a new 65" TV for the family room', "Add a Control4 CORE 1 controller and a Halo remote"], requested_quantities: [{ item: '65" TV', quantity: 1 }] });
    expect(both.draft.title_pattern).toBeUndefined();
    expect(both.draft.assumptions.some((a) => /CORE 1/.test(a))).toBe(true);
  });

  it("Biscuit Belly: the verify list doesn't ask for the amplifier model once the amplifier is priced", async () => {
    const { proposal } = await built({
      market: "commercial",
      client: "Ronnie Santillo",
      functional_systems: ["audio"],
      requested_changes: ["1 x new amplifier for background music on the existing 3 indoor and 2 terrace speakers", "1 x Klipsch in-ceiling speaker in the female and male restrooms each"],
      requested_quantities: [{ item: "Klipsch in-ceiling speaker", quantity: 2 }],
      unresolved_questions: [
        "Amplifier model and number of zones/channels not specified; the message says the same music plays on all speakers",
        "Opening date is Oct 26, 2026; installation date not specified",
      ],
    });
    expect(proposal.sections.flatMap((s) => s.lines).some((l) => l.role === "zone_amplifier")).toBe(true);
    expect(proposal.remaining_verification.filter((v) => /^Amplifier model/.test(v))).toEqual([]);
    expect(proposal.remaining_verification).toContain("Opening date is Oct 26, 2026; installation date not specified");
  });
});

describe("Zack's round 7 (2026-10-26)", () => {
  const none = { existing_equipment: { status: "none" as const, retained: [], removed_or_replaced: [] } };
  const quantities = (sel: ReturnType<typeof materialize>) => Object.fromEntries(sel.lines.map((l) => [l.role, l.quantity]));
  async function job(o: object) {
    const patterns = await loadPatterns();
    const { scope, scopeHash, receiptId } = approvedScope({ ...none, existing_detectors: "not_provided", project_type: null, ...o });
    const pattern = selectPattern(scope.functional_systems, patterns)!;
    return { scope, scopeHash, receiptId, pattern, selection: materialize(scope, pattern) };
  }
  /** Synthetic records at $300 a device, the $1 parts record; compiled, bound and validated. */
  async function built(o: object) {
    const { scope, scopeHash, receiptId, pattern, selection } = await job(o);
    const catalog = Object.fromEntries(
      patternRecordIds(pattern).map((id, i) => [
        id,
        id === pattern.parts!.product_id ? product(id, "Livewire", "PARTS", 1, 0.01, { laborItems: [] }) : product(id, "TestCo", `DEV-${i}`, 300, 150, { laborItems: [] }),
      ]),
    );
    const { admitted } = await admitAll(pattern, catalog);
    const result = compile(selection, admitted, pattern);
    if (!result.ok) throw new Error(result.errors.join("\n"));
    const proposal = bind(result.draft, { runId: "run_test", receiptId, approvalId: "ap_1", scopeHash, scope, policy: POLICY, releaseId: "rel" });
    return { scope, selection, draft: result.draft, proposal, validation: validateProposal(proposal, scope, scopeHash, admitted, POLICY) };
  }

  // Andrew Giessel (run_799c5e88, run_9745cbb5, run_df1c3f43): Cat6 home runs and a keystone patch panel into a finished house.
  const giessel = {
    client: "Andrew Giessel",
    requested_changes: [
      "Replace a loose Ethernet plate in the great room with a 2-port Cat6 keystone plate (one port terminates the Fios ONT feed, the other is a new run down to a basement hub)",
      "Cat6 home runs from the unfinished basement (drill-up access to all first-floor walls) to the library (2 ports), living room and mud room",
      "Terminate all runs on a small 8-port keystone patch panel in the basement mech room, tested and labeled",
      "Two-story Cat6 run up to the master bedroom via the bath/laundry plumbing chase, priced separately",
    ],
  };

  it("Giessel: cabling with no Wi-Fi is structured wiring, whatever the model calls it, never the Wi-Fi pattern", () => {
    for (const label of ["Structured cabling", "Network cabling", "Cat6 cabling", "Ethernet home runs", "Low-voltage cabling", "Keystone patch panel"]) {
      expect(normalizeFunctionalSystems([label]), label).toEqual(["structured_wiring"]);
    }
    // Wi-Fi is still networking; speaker and HDMI cabling are not structured wiring; a Wi-Fi job's Ethernet ports stay its cable runs.
    expect(normalizeFunctionalSystems(["home network"])).toEqual(["networking"]);
    expect(normalizeFunctionalSystems(["speaker cabling"])).toEqual(["whole_home_audio"]);
    expect(normalizeFunctionalSystems(["Ethernet ports"])).toEqual(["ethernet ports"]);
  });

  it("Dunham (the Giessel request): a keystone patch panel replaces the enclosure, its 8 ports are not 8 enclosures, the jacks take the stated count", async () => {
    // run_df1c3f43 priced WP-SW-PL-ENCL-42-1PK × 8: the enclosure's "panel" took the patch panel's count.
    // Henry, 2026-10-27: the panel is the C2G 12-port keystone panel, the plates Wirepath keystone plates, and a retrofit
    // drop takes a jack at each end. Giessel names 2-port plates, so they are PLATE-2-WH, one per 2 drops.
    for (const requested_quantities of [[], [{ item: "patch panel ports", quantity: 8 }], [{ item: "8-port keystone patch panel", quantity: 1 }]]) {
      const { pattern, selection } = await job({ ...giessel, functional_systems: ["structured cabling"], requested_quantities });
      expect(pattern.pattern).toBe("prewire");
      // Plates one per room since 10/30: the great room's and library's 2 ports share a plate, the other 2 drops one each.
      expect(quantities(selection), JSON.stringify(requested_quantities)).toEqual({ patch_panel: 1, data_drop: 12, wall_plate: 4, cat6_cable: 450 });
      expect(selection.lines.find((l) => l.role === "patch_panel")!.record_id).toBe("1d118218-96f0-421e-a29e-b686b6b2f069");
      expect(selection.lines.find((l) => l.role === "wall_plate")!.record_id).toBe("90b2d65c-6d4f-4dc0-bc7e-752688f5197b");
      expect(selection.to_verify).toEqual([]);
    }
    const counted = await job({ ...giessel, functional_systems: ["structured cabling"], requested_quantities: [{ item: "Cat6 data ports", quantity: 7 }] });
    expect(quantities(counted.selection)).toMatchObject({ data_drop: 14, patch_panel: 1 });
    // With no patch panel named, new construction still gets the enclosure.
    const prewire = await job({ functional_systems: ["prewire"], requested_changes: ["Prewire the new construction home for data"] });
    expect(quantities(prewire.selection)).toMatchObject({ media_enclosure: 1 });
  });

  it("Dunham: a retrofit is worded as one, not as open walls with retrofit fishing excluded", async () => {
    const retrofit = await built({ ...giessel, functional_systems: ["structured cabling"] });
    expect(retrofit.selection.retrofit).toBe(true);
    expect(retrofit.draft.assumptions).toContain("Cables are fished through finished walls or drilled up from an unfinished basement or attic; no wall is opened.");
    expect(retrofit.draft.assumptions.some((a) => /open walls/.test(a))).toBe(false);
    expect(retrofit.draft.exclusions).toContain("Opening, patching and painting walls or ceilings.");
    expect(retrofit.draft.exclusions.some((x) => /^Retrofit fishing/.test(x))).toBe(false);
    const open = await built({ functional_systems: ["prewire"], requested_changes: ["Prewire the new construction home before drywall"] });
    expect(open.selection.retrofit).toBeUndefined();
    expect(open.draft.assumptions).toContain("New construction or open walls: cables are run before drywall.");
  });

  it("Giessel: Ethernet drops alone on a network job are a budget of cable-run allowances, not 'no products could be priced'", async () => {
    const { selection, validation } = await built({ functional_systems: ["networking"], requested_changes: ["Add an Ethernet drop in the office", "Add an Ethernet drop in the den"] });
    expect(selection.lines).toEqual([]);
    expect(selection.labor_allowances.map((a) => [a.key, a.quantity])).toEqual([["wiring_run", 2]]);
    expect(validation.findings.filter((f) => f.code === "empty_bom")).toEqual([]);
  });

  it("Young: moving the customer's TV with the tilt mount asked for is one mount, not two", async () => {
    // run_362dce0d: Sanus CILT4-B1 × 2 for one 55" LG the client supplies.
    const { selection } = await job({
      client: "Rich Young",
      functional_systems: ["TV mounting"],
      existing_equipment: { status: "described", retained: ["55-inch LG TV (client-supplied)", "Sonos Playbar (client-supplied)"], removed_or_replaced: [] },
      requested_changes: ["Move the existing TV closer to the wall on a Sanus Advanced Tilt mount", "Mount the Sonos Playbar with a compatible mount"],
    });
    expect(quantities(selection)).toMatchObject({ tv_mount: 1 });
  });

  it("Paulenich: two new TVs get two mounts; a ProRemote is the TVs' remote, not a Control4 CORE 1", async () => {
    // run_1d29cdcd: Sony K65XR80 × 2 with Sanus CILT4-B1 × 1, and a Control4 C4-CORE1 nobody asked for.
    const tvs = await job({
      client: "Randy Paulenich",
      functional_systems: ["TV"],
      requested_changes: ["Replace 2 TVs"],
      requested_quantities: [{ item: "Upstairs TV", quantity: 1 }, { item: "Downstairs TV", quantity: 1 }],
    });
    expect(quantities(tvs.selection)).toMatchObject({ television: 2, tv_mount: 2 });
    expect(normalizeFunctionalSystems(["Universal remote control (ProRemote)", "TV"])).toEqual(["audio_video"]);
    expect(normalizeFunctionalSystems(["Control4 Halo remote"])).toEqual(["home_automation"]);
  });

  it("Paulenich: a Sonos Amp Multi the rep asks for is priced, with its rack mount, beside the Sonos Amp", async () => {
    // Henry, 2026-10-27: the Amp Multi is in the catalog (on 3 Livewire quotes), so it is priced when named.
    const { selection, proposal } = await built({
      client: "Randy Paulenich",
      functional_systems: ["Sonos whole-home audio"],
      requested_changes: ["Sonos Amp for the downstairs bedroom in-ceiling speakers", "2 Sonos Amp Multi for the independently controlled music zones"],
      unresolved_questions: ["Requested product: Sonos Amp Multi (4 zones)", "Requested product: Sonos Amp"],
    });
    expect(selection.lines.map((l) => l.role)).toEqual(expect.arrayContaining(["zone_amplifier", "multi_zone_amplifier", "amp_multi_rack_mount"]));
    expect(selection.lines.find((l) => l.role === "multi_zone_amplifier")!.record_id).toBe("4cd69589-af0d-4ac0-8694-f0c9f673c82f");
    expect(proposal.remaining_verification).not.toContain("Requested product: Sonos Amp Multi (4 zones)");
    expect(proposal.remaining_verification).not.toContain("Requested product: Sonos Amp");
  });

  it("Jinny's: Luma cameras on the Luma NVR they keep price as Luma placeholders, with no cards and no PoE switch", async () => {
    // run_95c25155: Alarm.com ADC-VC838PF × 2 and an Araknis PoE switch beside the client's Luma NVR.
    const jinny = {
      client: "Mark Dunham & Jinny",
      market: "commercial",
      functional_systems: ["video surveillance"],
      existing_equipment: { status: "described", retained: ["Luma NVR", "2 existing cameras"], removed_or_replaced: ["2 indoor dome cameras"] },
      requested_changes: ["Replace the front desk indoor dome camera with a Luma camera", "Replace the back room indoor dome camera with a Luma camera"],
      requested_quantities: [{ item: "Luma cameras", quantity: 2 }],
      unresolved_questions: ["Requested product: Luma cameras"],
    };
    const { selection } = await job(jinny);
    // Henry, 2026-11-03: placeholders at our equivalent's price, named as the request describes them (Zack: not "outdoor turrets").
    expect(quantities(selection)).toEqual({ outdoor_camera: 2 });
    expect(selection.lines[0]).toMatchObject({ equivalent_of: "Luma", placeholder_for: "Luma indoor dome camera" });
    // Indoor domes aren't listed under our outdoor camera's "Exterior" (Zack, 2026-11-03).
    const noRoom = await job({ ...jinny, room_types: ["front desk", "back room"] });
    expect(noRoom.selection.lines[0]!.location).toBe("Interior");
    expect(selection.to_verify).toContain("PoE source: no PoE switch is priced; confirm the existing Luma NVR powers the new cameras");
    // Alarm.com cameras the rep asks for still price, with their switch.
    const adc = await job({ ...jinny, existing_equipment: none.existing_equipment, requested_changes: ["Install 2 turret cameras"], requested_quantities: [], unresolved_questions: [] });
    expect(quantities(adc.selection)).toMatchObject({ outdoor_camera: 2, camera_poe_switch: 1 });
  });
});

describe("Henry's decisions (2026-10-27): D-Tools quote history for cabling, cameras, soundbars, outdoor TVs, amps and the TV", () => {
  const none = { existing_detectors: "not_provided" as const, project_type: null, existing_equipment: { status: "none" as const, retained: [], removed_or_replaced: [] } };
  const quantities = (sel: ReturnType<typeof materialize>) => Object.fromEntries(sel.lines.map((l) => [l.role, l.quantity]));
  const record = (sel: ReturnType<typeof materialize>, role: string) => sel.lines.find((l) => l.role === role)?.record_id;
  async function job(o: object) {
    const patterns = await loadPatterns();
    const { scope } = approvedScope({ ...none, ...o });
    const pattern = selectPattern(scope.functional_systems, patterns)!;
    return { pattern, selection: materialize(scope, pattern) };
  }

  it("patterns carry the new version", async () => {
    const versions = Object.fromEntries((await loadPatterns()).map((p) => [p.pattern, p.version]));
    expect(versions).toMatchObject({ prewire: "2026-10-30.1", tv_media: "2026-12-14.3", whole_home_audio: "2026-11-13.1", home_theater: "2026-11-19.1", lighting_control: "2026-12-07.1" });
  });

  it("Q1: a retrofit drop is two keystone jacks and 2 hours; a new-construction drop one jack and 1 hour", async () => {
    const drops = (change: string, n: number, extra: string[] = []) =>
      job({ functional_systems: ["structured cabling"], requested_changes: [change, ...extra], requested_quantities: [{ item: "Cat6 drops", quantity: n }] });
    const retro = await drops("Fish Cat6 drops through the finished walls to a patch panel in the basement", 4);
    expect(retro.selection.retrofit).toBe(true);
    expect(quantities(retro.selection)).toMatchObject({ data_drop: 8, patch_panel: 1 });
    // The line is the jacks, not outlets: 8 jacks for 4 retrofit drops.
    expect(retro.pattern.roles.find((r) => r.role === "data_drop")!.label).toBe("Cat6 keystone jack");
    expect(retro.selection.lines.find((l) => l.role === "data_drop")!.verify).toBe("2 keystone jacks per retrofit drop: one at the wall plate, one at the patch panel or enclosure");
    // 1 h setup + 8 jacks at 1 h + the panel's 1 h: 2 hours a drop.
    expect(laborHoursFor(retro.pattern, retro.selection.lines)).toBe(10);
    const open = await drops("Prewire the new construction home before drywall, with a patch panel", 4);
    expect(open.selection.retrofit).toBeUndefined();
    expect(quantities(open.selection)).toMatchObject({ data_drop: 4, patch_panel: 1 });
    // A 12-port panel per 12 drops: 14 retrofit drops (28 jacks) are two panels.
    expect(quantities((await drops("Fish Cat6 drops through the finished walls to a patch panel", 14)).selection)).toMatchObject({ data_drop: 28, patch_panel: 2 });
  });

  it("Q1: keystone plates are Wirepath PLATE-1-WH, one per drop, or the 2- or 4-port plate the request names, always verified per location", async () => {
    const plates = async (change: string) =>
      (await job({ functional_systems: ["prewire"], requested_changes: ["Prewire the new construction home before drywall", change], requested_quantities: [{ item: "data drops", quantity: 8 }] })).selection;
    const one = await plates("Keystone wall plates at each outlet");
    expect([record(one, "wall_plate"), quantities(one).wall_plate]).toEqual(["8a3ac5a3-aa6f-4e6e-a668-f0a2242804c4", 8]);
    expect(one.lines.find((l) => l.role === "wall_plate")).toMatchObject({ quantity_basis: "minimum_to_verify", verify: "one plate per outlet location, sized to its ports" });
    const four = await plates("4-port keystone wall plates in the office and den");
    expect([record(four, "wall_plate"), quantities(four).wall_plate]).toEqual(["9f38f625-4696-4a83-a30a-00369deb72a2", 2]);
    // No plate named, none priced.
    const bare = (await job({ functional_systems: ["prewire"], requested_changes: ["Prewire the new construction home before drywall"] })).selection;
    expect(quantities(bare).wall_plate).toBeUndefined();
  });

  it("Q2: troubleshooting the customer's cameras is a 2-hour allowance, with no new cameras", async () => {
    const { selection } = await job({
      functional_systems: ["security cameras"],
      requested_changes: ["Troubleshoot the offline cameras on the existing DVR"],
      existing_equipment: { status: "described", retained: ["4 existing cameras", "DVR"], removed_or_replaced: [] },
    });
    expect(selection.lines).toEqual([]);
    expect(selection.labor_allowances.map((a) => [a.key, a.hours])).toEqual([["camera_troubleshooting", 2]]);
    // Replacing a camera is a new camera, not a service call.
    const replace = await job({ functional_systems: ["security cameras"], requested_changes: ["Replace the offline driveway camera with a new turret camera"] });
    expect(replace.selection.labor_allowances.map((a) => a.key)).not.toContain("camera_troubleshooting");
  });

  it("Q3: a Sonos Beam is priced with the Sanus WSSBM1-B2; the Arc and Arc Ultra keep the WSSATM1-B2; a Playbar's mount is listed to price", async () => {
    const BEAM = "b8dc2e4b-a25b-4508-bf5b-e7f19959e73d";
    const WSSBM1 = "7fb73570-69b6-4b86-b9b6-613bc02370ff";
    const WSSATM1 = "5e66b358-6e5b-44b9-85ef-8945af55280a";
    const beam = (await job({ functional_systems: ["TV", "soundbar"], requested_changes: ["Mount a new 65-inch TV with a Sonos Beam soundbar"] })).selection;
    expect([record(beam, "soundbar"), record(beam, "soundbar_mount")]).toEqual([BEAM, WSSBM1]);
    const arc = (await job({ functional_systems: ["TV", "soundbar"], requested_changes: ["Mount a new 65-inch TV with a Sonos Arc Ultra soundbar"] })).selection;
    expect([record(arc, "soundbar"), record(arc, "soundbar_mount")]).toEqual(["5eb671b0-b05d-4671-940a-0d77f3bbeac7", WSSATM1]);
    // The Arc it replaces the Beam with sets the mount.
    const swap = (await job({ functional_systems: ["soundbar"], requested_changes: ["Replace the Sonos Beam with an Arc Ultra"], existing_equipment: { status: "described", retained: [], removed_or_replaced: ["Sonos Beam"] } })).selection;
    expect(record(swap, "soundbar_mount")).toBe(WSSATM1);
    // The customer's Beam is theirs; its mount is the Beam's.
    const kept = (await job({ functional_systems: ["soundbar"], requested_changes: ["Mount the existing Sonos Beam below the TV"], existing_equipment: { status: "described", retained: ["Sonos Beam"], removed_or_replaced: [] } })).selection;
    expect([record(kept, "soundbar"), record(kept, "soundbar_mount")]).toEqual([undefined, WSSBM1]);
    // "New" sells the mount: the soundbar words describe the mount or name the customer's Beam (Henry, 2026-10-27).
    const newMount = (await job({ functional_systems: ["soundbar"], requested_changes: ["New soundbar mount for the existing Sonos Beam"], existing_equipment: { status: "described", retained: ["Sonos Beam"], removed_or_replaced: [] } })).selection;
    expect([record(newMount, "soundbar"), record(newMount, "soundbar_mount")]).toEqual([undefined, WSSBM1]);
    // A new soundbar is still sold when the request sells one.
    const sold = (await job({ functional_systems: ["soundbar"], requested_changes: ["Sell a new Sonos Beam soundbar and mount it"], existing_equipment: { status: "described", retained: ["Sonos Beam"], removed_or_replaced: [] } })).selection;
    expect(record(sold, "soundbar")).toBe(BEAM);
    const playbar = (
      await job({
        functional_systems: ["TV mounting"],
        requested_changes: ["Move the existing TV closer to the wall on a Sanus Advanced Tilt mount", "Mount the Sonos Playbar with a compatible mount"],
        existing_equipment: { status: "described", retained: ["55-inch LG TV (client-supplied)", "Sonos Playbar (client-supplied)"], removed_or_replaced: [] },
      })
    ).selection;
    expect(record(playbar, "soundbar_mount")).toBeUndefined();
    expect(playbar.to_verify).toContain("Requested product: Soundbar mount for the Sonos Playbar (no Livewire standard; priced in the final proposal)");
  });

  it("Q4: a 55-inch outdoor TV is the partial-sun Terrace LST7 (there is no 55-inch LST9); 65 and 75 inches are the LST9", async () => {
    const outdoor = async (size: number) =>
      record((await job({ functional_systems: ["outdoor TV"], requested_changes: [`Provide a new ${size}" outdoor TV for the patio`] })).selection, "television");
    expect(await outdoor(55)).toBe("25fa5dd7-fb1f-4d71-bec2-7bcb7b9db9ac");
    expect(await outdoor(65)).toBe("9ad8ffc2-6092-4cf2-a483-d95a5086933d");
    expect(await outdoor(75)).toBe("23502905-bbcf-4e3f-af0d-9bf230a9ad14");
  });

  it("Q5: at least one Sonos Amp per room with speakers, still one per 4 speakers; the Amp Multi alone replaces the Sonos Amps", async () => {
    const amps = async (o: object) => quantities((await job({ functional_systems: ["in-ceiling speakers"], ...o })).selection).zone_amplifier;
    // 4 speakers in two rooms: 2 amps (one per 4 speakers would be 1).
    expect(await amps({ requested_changes: ["In-ceiling speakers in the kitchen and the office"], requested_quantities: [{ item: "in-ceiling speakers", quantity: 4 }] })).toBe(2);
    // 10 speakers in two rooms: 3 amps, one per 4 speakers.
    expect(await amps({ requested_changes: ["In-ceiling speakers in the kitchen and great room"], requested_quantities: [{ item: "in-ceiling speakers", quantity: 10 }] })).toBe(3);
    // One room of 4: one amp. A master bedroom is one room, not also a bedroom.
    expect(await amps({ requested_changes: ["In-ceiling speakers in the master bedroom"], requested_quantities: [{ item: "in-ceiling speakers", quantity: 4 }] })).toBe(1);
    const multi = (await job({ functional_systems: ["Sonos whole-home audio"], requested_changes: ["Sonos Amp Multi for 4 zones of in-ceiling speakers"], requested_quantities: [{ item: "in-ceiling speakers", quantity: 8 }] })).selection;
    expect(quantities(multi)).toMatchObject({ multi_zone_amplifier: 1, amp_multi_rack_mount: 1 });
    expect(quantities(multi).zone_amplifier).toBeUndefined();
    // No Multi named: no Multi and no rack mount.
    const plain = (await job({ functional_systems: ["in-ceiling speakers"], requested_changes: ["In-ceiling speakers in the kitchen"] })).selection;
    expect(plain.lines.map((l) => l.role)).not.toEqual(expect.arrayContaining(["multi_zone_amplifier"]));
    expect(plain.lines.map((l) => l.role)).not.toEqual(expect.arrayContaining(["amp_multi_rack_mount"]));
  });

  it("Q6: a TV with no model named is the Sony BRAVIA 7; a BRAVIA 8 or an OLED the request names is the BRAVIA 8", async () => {
    const tv = async (change: string) => record((await job({ functional_systems: ["TV"], requested_changes: [change] })).selection, "television");
    expect(await tv("Provide and mount a new 65-inch TV")).toBe("430b2a72-ece3-42c6-ab88-baff1d0bf464");
    expect(await tv("Provide and mount a new TV")).toBe("430b2a72-ece3-42c6-ab88-baff1d0bf464");
    expect(await tv("Provide and mount a new 55-inch TV")).toBe("0cf5b1a4-63e2-403d-b458-12d6b0d4764c");
    expect(await tv("Provide and mount a new 75-inch TV")).toBe("37d42d83-6eb6-47d2-90a3-ccbd95110fd5");
    expect(await tv("Provide and mount a new 65-inch Sony BRAVIA 8 TV")).toBe("47e8ba9b-b520-4890-b2d0-d92d37378382");
    expect(await tv("Provide and mount a new 55-inch OLED TV")).toBe("9984eb72-588e-448c-831a-d734c401c15f");
    expect(await tv("Provide and mount a new 77-inch OLED TV")).toBe("b89ed236-fff6-4985-a526-31d12b9c796f");
  });
});

describe("Zack's Standon job (2026-10-27): another brand's cameras are listed to price and the rest still builds", () => {
  const none = { existing_detectors: "not_provided" as const, project_type: null, existing_equipment: { status: "none" as const, retained: [], removed_or_replaced: [] } };
  /** Materialized and compiled against synthetic records for every product the pattern names, at $300 a device. */
  async function build(o: object) {
    const patterns = await loadPatterns();
    const { scope } = approvedScope({ ...none, ...o });
    const pattern = selectPattern(scope.functional_systems, patterns)!;
    const selection = materialize(scope, pattern);
    const catalog = Object.fromEntries(
      patternRecordIds(pattern).map((id, i) => [id, id === pattern.parts?.product_id ? product(id, "Livewire", "PARTS", 1, 0.01, { laborItems: [] }) : product(id, "TestCo", `DEV-${i}`, 300, 150, { laborItems: [] })]),
    );
    const { admitted } = await admitAll(pattern, catalog);
    return { selection, compiled: compile(selection, admitted, pattern) };
  }

  it("cameras another brand's NVR the customer keeps records to price as named placeholders; everything else prices, and the build compiles", async () => {
    // Both runs failed: "critical role Alarm.com outdoor turret camera … is neither priced nor unresolved".
    // Since Henry's 10/30 decision, only a kept system of that brand (a UniFi NVR here) keeps the cameras listed to price.
    const { selection, compiled } = await build({
      functional_systems: ["video surveillance", "home network", "whole home audio"],
      existing_equipment: { status: "described", retained: ["UniFi Protect NVR"], removed_or_replaced: [] },
      requested_changes: ["Install 4 UniFi cameras", "Install a network rack with a UPS", "Install 2 pairs of in-ceiling speakers"],
      requested_quantities: [{ item: "UniFi cameras", quantity: 4 }],
      unresolved_questions: ["Requested product: UniFi cameras"],
    });
    expect(compiled.ok ? [] : compiled.errors).toEqual([]);
    // Henry, 2026-11-03: placeholders, priced at our equivalent, named for what the request asks for.
    const camera = selection.lines.find((l) => l.role === "outdoor_camera")!;
    expect(camera).toMatchObject({ quantity: 4, equivalent_of: "UniFi", placeholder_for: "UniFi outdoor turret camera" });
    const roles = selection.lines.map((l) => l.role);
    // No microSD cards for cameras that record to the UniFi NVR, and no PoE switch beside it (the budget asks to confirm it).
    expect(roles).not.toContain("camera_storage");
    expect(roles).not.toContain("camera_poe_switch");
    expect(roles).toEqual(expect.arrayContaining(["power_protection", "zone_amplifier", "in_ceiling_speakers"]));
  });

  it("a cameras-only job in another brand compiles: Jinny's Luma cameras on the Luma NVR they keep price as placeholders", async () => {
    const luma = await build({
      market: "commercial",
      functional_systems: ["video surveillance"],
      existing_equipment: { status: "described", retained: ["Luma NVR", "2 existing cameras"], removed_or_replaced: ["2 indoor dome cameras"] },
      requested_changes: ["Replace the front desk indoor dome camera with a Luma camera", "Replace the back room indoor dome camera with a Luma camera"],
      requested_quantities: [{ item: "Luma cameras", quantity: 2 }],
      unresolved_questions: ["Requested product: Luma cameras"],
    });
    expect(luma.compiled.ok ? [] : luma.compiled.errors).toEqual([]);
    const line = luma.compiled.ok ? luma.compiled.draft.lines.find((l) => l.role === "outdoor_camera")! : null;
    expect(line).toMatchObject({ quantity: 2, label: "Placeholder: Luma indoor dome camera" });
    expect(line!.note).toMatch(/^Placeholder priced at Livewire's equivalent \(TestCo DEV-\d+\); the final proposal prices the Luma equipment\./);
  });

  it("Alarm.com cameras still price with their cards, and named cards stay with another brand's cameras", async () => {
    const adc = await build({ functional_systems: ["video surveillance"], requested_changes: ["Install 2 turret cameras"] });
    expect(adc.compiled.ok).toBe(true);
    expect(adc.selection.lines.map((l) => l.role)).toEqual(expect.arrayContaining(["outdoor_camera", "camera_storage"]));
    const cards = await build({
      functional_systems: ["video surveillance"],
      requested_changes: ["Install 4 UniFi outdoor cameras", "Add a 256 GB microSD card to each camera"],
      unresolved_questions: ["Requested product: UniFi cameras"],
    });
    expect(cards.selection.lines.map((l) => l.role)).toContain("camera_storage");
  });
});

describe("Henry's 10/28 asks: one record never stops the build; Dunham's separately priced run; Paulenich's CD player", () => {
  const none = { existing_detectors: "not_provided" as const, project_type: null, existing_equipment: { status: "none" as const, retained: [], removed_or_replaced: [] } };
  /** Materialized with only the records in `admitted` (all of the pattern's by default), then compiled against them. */
  async function build(o: object, drop: (pattern: PatternSpec) => string[] = () => []) {
    const patterns = await loadPatterns();
    const { scope } = approvedScope({ ...none, ...o });
    const pattern = selectPattern(scope.functional_systems, patterns)!;
    const missing = new Set(drop(pattern));
    const catalog = Object.fromEntries(
      patternRecordIds(pattern)
        .filter((id) => !missing.has(id))
        .map((id, i) => [id, id === pattern.parts?.product_id ? product(id, "Livewire", "PARTS", 1, 0.01, { laborItems: [] }) : product(id, "TestCo", `DEV-${i}`, 300, 150, { laborItems: [] })]),
    );
    const { admitted } = await admitAll(pattern, catalog);
    const selection = materialize(scope, pattern, [], new Set(admitted.keys()));
    return { pattern, selection, compiled: compile(selection, admitted, pattern) };
  }
  const roleId = (pattern: PatternSpec, role: string) => pattern.roles.find((r) => r.role === role)!.product_id!;

  it("a device whose D-Tools record can't be read is listed to price; the rest prices and compiles", async () => {
    const tv = { functional_systems: ["TV mounting"], requested_changes: ["Provide and mount a new 65-inch TV", "Add a soundbar"] };
    const { selection, compiled } = await build(tv, (p) => [roleId(p, "tv_mount")]);
    expect(compiled.ok ? [] : compiled.errors).toEqual([]);
    expect(selection.lines.map((l) => l.role)).not.toContain("tv_mount");
    expect(selection.lines.map((l) => l.role)).toEqual(expect.arrayContaining(["television", "soundbar"]));
    expect(selection.to_verify.some((v) => /^Requested product: .*can't be read; priced in the final proposal\)$/.test(v))).toBe(true);
    expect(selection.listed).toContain("tv_mount");
    // Without the admitted set (every record taken as admitted), nothing changes.
    const all = await build(tv);
    expect(all.selection.lines.map((l) => l.role)).toContain("tv_mount");
    expect(all.selection.listed).toBeUndefined();
  });

  it("a critical device's missing record doesn't stop the build either: a camera with no record drops its cards too", async () => {
    const { selection, compiled } = await build({ functional_systems: ["video surveillance"], requested_changes: ["Install 2 turret cameras"] }, (p) => [roleId(p, "outdoor_camera")]);
    expect(compiled.ok ? [] : compiled.errors).toEqual([]);
    expect(selection.lines.map((l) => l.role)).not.toContain("camera_storage");
  });

  it("a missing parts record leaves the parts line out instead of stopping the build", async () => {
    const { selection, compiled } = await build({ functional_systems: ["TV mounting"], requested_changes: ["Provide and mount a new 65-inch TV"] }, (p) => [p.parts!.product_id]);
    expect(selection.parts).toBeNull();
    expect(compiled.ok ? [] : compiled.errors).toEqual([]);
  });

  it("Dunham: the master-bedroom run the request wants priced separately is its own cable-run line", async () => {
    const giessel = {
      functional_systems: ["structured cabling"],
      requested_changes: [
        "Cat6 home runs from the unfinished basement (drill-up access to all first-floor walls) to the library (2 ports), living room and mud room",
        "Terminate all runs on a small 8-port keystone patch panel in the basement mech room, tested and labeled",
        "Two-story Cat6 run up to the master bedroom via the bath/laundry plumbing chase, priced separately",
      ],
    };
    const { selection, compiled } = await build(giessel);
    expect(compiled.ok ? [] : compiled.errors).toEqual([]);
    expect(selection.labor_allowances).toEqual([expect.objectContaining({ key: "wiring_run", label: "Low-voltage cable run (allowance)", hours: 2 })]);
    expect(selection.to_verify).toEqual([]);
    // With a drop count stated, whether it includes the separate run is asked, not guessed.
    const counted = await build({ ...giessel, requested_quantities: [{ item: "Cat6 data ports", quantity: 7 }] });
    expect(counted.selection.to_verify).toContain("Cable runs priced separately (1): confirm the Cat6 keystone jack count leaves them out");
    // Without "priced separately", a wiring job's runs stay in the drops.
    const together = await build({ ...giessel, requested_changes: giessel.requested_changes.map((c) => c.replace(", priced separately", "")) });
    expect(together.selection.labor_allowances).toEqual([]);
  });

  it("Paulenich: a CD player gets a Sonos Port, mentioned or kept (Henry, 2026-10-28)", async () => {
    const audio = { functional_systems: ["whole home audio"], requested_changes: ["Install 2 pairs of in-ceiling speakers", "Connect the existing CD player"] };
    const port = (sel: ReturnType<typeof materialize>) => sel.lines.filter((l) => l.role === "streaming_port").map((l) => l.quantity);
    const { selection, compiled } = await build(audio);
    expect(compiled.ok ? [] : compiled.errors).toEqual([]);
    expect(port(selection)).toEqual([1]);
    expect(selection.to_verify.some((v) => /CD player/.test(v))).toBe(false);
    // A CD player only in the equipment the customer keeps asks for the Port too.
    const kept = await build({ ...audio, requested_changes: ["Install 2 pairs of in-ceiling speakers"], existing_equipment: { status: "described", retained: ["CD player"], removed_or_replaced: [] } });
    expect(port(kept.selection)).toEqual([1]);
    const plain = await build({ ...audio, requested_changes: ["Install 2 pairs of in-ceiling speakers"] });
    expect(port(plain.selection)).toEqual([]);
  });
});

describe("Zack's round 8 (2026-10-30) and Henry's 10/30 decisions", () => {
  const none = { existing_detectors: "not_provided" as const, project_type: null, existing_equipment: { status: "none" as const, retained: [], removed_or_replaced: [] } };
  async function build(o: object) {
    const patterns = await loadPatterns();
    const { scope } = approvedScope({ ...none, ...o });
    const pattern = selectPattern(scope.functional_systems, patterns)!;
    const selection = materialize(scope, pattern);
    const catalog = Object.fromEntries(
      patternRecordIds(pattern).map((id, i) => [id, id === pattern.parts?.product_id ? product(id, "Livewire", "PARTS", 1, 0.01, { laborItems: [] }) : product(id, "TestCo", `DEV-${i}`, 300, 150, { laborItems: [] })]),
    );
    const { admitted } = await admitAll(pattern, catalog);
    return { scope, pattern, selection, compiled: compile(selection, admitted, pattern) };
  }
  const quantities = (sel: ReturnType<typeof materialize>) => Object.fromEntries(sel.lines.map((l) => [l.role, l.quantity]));

  // Nick Standon (run_f6844652): an all-UniFi intake, "Assume all pre-wire work is complete".
  const standon = {
    functional_systems: ["home network", "video surveillance", "video doorbell", "security system", "access control", "structured cabling"],
    requested_changes: [
      "Assume all pre-wire work is complete",
      "Install and configure a Ubiquiti UniFi Dream Machine Special Edition (UDM-SE)",
      "Install and configure two UniFi U6+ wireless access points",
      "Install and configure four UniFi security cameras",
      "Install and configure a UniFi video doorbell",
      "Install UniFi Protect Alarm Hub Kit with 6 door contacts, 2 motion sensors and a siren",
      "Install a UniFi G6 Pro Entry Reader",
    ],
    requested_quantities: [{ item: "G6 Bullet camera", quantity: 4 }, { item: "Door Contacts", quantity: 6 }, { item: "motion sensors", quantity: 2 }],
    unresolved_questions: [
      "Requested product: Ubiquiti UniFi Dream Machine Special Edition (UDM-SE)",
      "Requested product: UniFi U6+ access points",
      "Requested product: UniFi G6 Bullet camera",
      "Requested product: UniFi video doorbell",
      "Requested product: UniFi Protect Alarm Hub Kit",
      "Requested product: UniFi G6 Pro Entry Reader",
    ],
  };

  it("Standon: another brand named for a system prices Livewire's standard, each line labeled as the stand-in (Henry: our gear, labeled)", async () => {
    const { selection, compiled } = await build(standon);
    expect(compiled.ok ? [] : compiled.errors).toEqual([]);
    const label = Object.fromEntries(selection.lines.map((l) => [l.role, l.equivalent_of]));
    expect(label).toMatchObject({ mesh_wifi: "UniFi", outdoor_camera: "UniFi", doorbell_camera: "UniFi", security_panel: "UniFi", door_reader: "UniFi" });
    const notes = compiled.ok ? compiled.draft.lines.filter((l) => l.role === "mesh_wifi").map((l) => l.note) : [];
    expect(notes).toEqual(["Livewire equivalent of the requested UniFi equipment; the final proposal can price UniFi instead."]);
    // The cameras keep their own note after the stand-in one.
    const camera = compiled.ok ? compiled.draft.lines.find((l) => l.role === "outdoor_camera")!.note : "";
    // Henry, 2026-11-03: a placeholder named for the requested camera, priced at ours.
    expect(camera).toMatch(/^Placeholder priced at Livewire's equivalent \(.*\); the final proposal prices the UniFi equipment\. Includes its Cat6 run to the PoE switch/);
    // A request naming no other brand labels nothing.
    const plain = await build({ functional_systems: ["home network"], requested_changes: ["Install whole-home Wi-Fi"] });
    expect(plain.selection.lines.every((l) => !l.equivalent_of)).toBe(true);
  });

  it("Standon revision \"Ubiquiti, not Eero\" (run_0d5787a3, 10/28): the brand swap the interpreter writes labels the network as the UniFi stand-in", async () => {
    const { selection } = await build({
      functional_systems: ["home network"],
      requested_changes: ["Install whole-home Wi-Fi"],
      unresolved_questions: ["Requested product: Ubiquiti network equipment in place of eero"],
    });
    expect(selection.lines.find((l) => l.role === "mesh_wifi")?.equivalent_of).toBe("UniFi");
  });

  it("Standon: pre-wire the request says is complete prices no structured wiring, cable or prewire service", async () => {
    const { scope, pattern, selection } = await build({ ...standon, service_categories: ["Installation", "Prewire"] });
    expect(scope.functional_systems).not.toContain("structured_wiring");
    expect(scope.service_categories).not.toContain("prewire");
    expect(pattern.pattern).not.toMatch(/prewire/);
    expect(selection.lines.map((l) => l.role)).not.toEqual(expect.arrayContaining(["cat6_cable"]));
    for (const said of ["The home is already prewired", "Existing prewire in place", "Prewire has been completed"]) {
      const { scope: s } = approvedScope({ ...none, functional_systems: ["structured cabling", "home network"], requested_changes: [said, "Install Wi-Fi"] });
      expect(s.functional_systems, said).not.toContain("structured_wiring");
    }
    const { scope: wiring } = approvedScope({ ...none, functional_systems: ["structured cabling"], requested_changes: ["Prewire the new construction home for data"] });
    expect(wiring.functional_systems).toContain("structured_wiring");
  });

  it("Dunham Surveillance: a stated crew and day sets the labor hours; a 4-channel NVR asked for says what's priced", async () => {
    const { selection, compiled } = await build({
      functional_systems: ["video surveillance"],
      existing_equipment: { status: "described", retained: [], removed_or_replaced: ["Luma LUM-500-NVR-4CH NVR", "4 old cameras"] },
      requested_changes: ["Upgrade to a newer model 4 channel NVR", "Install 3 new turret style cameras to replace the 2 dome cameras and the old camera"],
      requested_quantities: [{ item: "turret cameras", quantity: 3 }],
      unresolved_questions: ["Assume a 2 man job for a full day of labor"],
    });
    expect(compiled.ok ? [] : compiled.errors).toEqual([]);
    expect(selection.labor).toMatchObject({ hours: 16, set_by_rep: true });
    expect(selection.to_verify).toContain("Recorder: the request asks for 4 channels; priced as Livewire's standard 8-channel Alarm.com SVR, which records them");
    // Two techs for two days, and a half day for one; no crew stated keeps the estimate.
    const two = await build({ functional_systems: ["video surveillance"], requested_changes: ["Install 2 turret cameras", "2 techs for 2 days"] });
    expect(two.selection.labor?.hours).toBe(32);
    const half = await build({ functional_systems: ["video surveillance"], requested_changes: ["Install 2 turret cameras", "one tech, half day"] });
    expect(half.selection.labor?.hours).toBe(4);
    const est = await build({ functional_systems: ["video surveillance"], requested_changes: ["Install 2 turret cameras"] });
    expect(est.selection.labor?.set_by_rep).toBeUndefined();
  });

  it("Jinny's: camera audio trouble written as a question gets the troubleshooting allowance, so the build has something to price", async () => {
    const { selection, compiled } = await build({
      market: "commercial",
      functional_systems: ["video surveillance"],
      existing_equipment: { status: "described", retained: ["Luma NVR", "2 existing cameras"], removed_or_replaced: ["2 indoor dome cameras"] },
      requested_changes: ["Replace the front desk indoor dome camera with a Luma camera", "Replace the back room indoor dome camera with a Luma camera"],
      requested_quantities: [{ item: "Luma cameras", quantity: 2 }],
      unresolved_questions: ["Requested product: Luma cameras", "Cause of difficulty hearing camera audio is unknown"],
    });
    expect(compiled.ok ? [] : compiled.errors).toEqual([]);
    expect(selection.labor_allowances).toEqual([expect.objectContaining({ key: "camera_troubleshooting", hours: 2 })]);
  });

  it("Giessel: a plumbing-chase route in the questions is a retrofit; a stated length per drop sizes the cable", async () => {
    const { selection } = await build({
      functional_systems: ["structured cabling"],
      requested_changes: [
        "Cat6 home runs from the unfinished basement to the library (2 ports), living room and mud room",
        "Terminate all runs on a small 8-port keystone patch panel in the basement mech room, tested and labeled",
        "Two-story Cat6 run up to the master bedroom",
      ],
      unresolved_questions: ["Assumed 50 feet per data drop", "Cable route to the master bedroom is likely via the bath/laundry plumbing chase, not confirmed"],
    });
    expect(selection.retrofit).toBe(true);
    // 6 drops (the minimum to verify) × 2 jacks, and 6 × 50 ft of cable.
    expect(quantities(selection)).toMatchObject({ data_drop: 12, cat6_cable: 300 });
    expect(selection.lines.find((l) => l.role === "cat6_cable")).toMatchObject({ quantity_basis: "minimum_to_verify", verify: "50 ft per drop, as the request states" });
  });

  it("Paulenich: named amps drive the client's speakers (none added), two Ports, ProRemote programming at 2 h, and a CD player to price", async () => {
    const { selection, compiled } = await build({
      functional_systems: ["whole home audio", "TV"],
      requested_changes: [
        "Two Sonos Amp Multi units with rack mount for the independently controlled music zones",
        "Additional Sonos Amp dedicated to the downstairs bedroom",
        "Two Sonos Ports for the upstairs and downstairs TV systems",
        "Upstairs and downstairs living-room speakers working off a Sonos Port connected to the AV receiver",
        "Replace 2 TVs",
        "Program the ProRemote to turn on the TV zones",
        "Need CD player",
      ],
      requested_quantities: [{ item: "Sonos Amp Multi", quantity: 2 }, { item: "Sonos Amp", quantity: 1 }, { item: "Sonos Port", quantity: 2 }, { item: "TV", quantity: 2 }],
    });
    expect(compiled.ok ? [] : compiled.errors).toEqual([]);
    expect(selection.lines.map((l) => l.role)).not.toContain("in_ceiling_speakers");
    expect(quantities(selection)).toMatchObject({ streaming_port: 2, multi_zone_amplifier: 2, zone_amplifier: 1, television: 2, tv_mount: 2 });
    expect(selection.labor_allowances).toEqual([expect.objectContaining({ key: "remote_programming", hours: 2 })]);
    expect(selection.to_verify).toContain("Requested product: CD player (no Livewire standard; priced in the final proposal)");
    // Speakers the request asks to install still price with the amp, and a kept CD player isn't one to buy.
    const speakers = await build({ functional_systems: ["whole home audio"], requested_changes: ["Install a Sonos Amp and 2 pairs of in-ceiling speakers in the den", "Connect the existing CD player"] });
    expect(selection.lines.length && speakers.selection.lines.map((l) => l.role)).toEqual(expect.arrayContaining(["zone_amplifier", "in_ceiling_speakers", "streaming_port"]));
    expect(speakers.selection.to_verify.some((v) => /CD player \(no Livewire standard/.test(v))).toBe(false);
  });
});

describe("Zack's 10/30 re-runs (run_41804c72 Giessel, run_b2781fb0 Paulenich)", () => {
  const none = { existing_detectors: "not_provided" as const, project_type: null, existing_equipment: { status: "none" as const, retained: [], removed_or_replaced: [] } };
  async function job(o: object) {
    const patterns = await loadPatterns();
    const { scope } = approvedScope({ ...none, ...o });
    return materialize(scope, selectPattern(scope.functional_systems, patterns)!);
  }
  const quantities = (sel: ReturnType<typeof materialize>) => Object.fromEntries(sel.lines.map((l) => [l.role, l.quantity]));

  it("Giessel: wall plates go one per room, a room with several ports on one plate; a patch panel's ports aren't a room", async () => {
    // 7 ports in 5 rooms: the great room's 2-port plate, the library (2 ports), living room, mud room and master.
    const giessel = {
      functional_systems: ["structured cabling"],
      requested_quantities: [{ item: "Cat6 data ports", quantity: 7 }],
      requested_changes: [
        "Replace a loose Ethernet plate in the great room with a proper 2-port Cat6 keystone plate",
        "Cat6 home runs from the unfinished basement to the library (2 ports), living room and mud room",
        "Terminate all runs on a small 8-port keystone patch panel in the basement mech room",
        "Two-story Cat6 run up to the master bedroom",
      ],
      unresolved_questions: ["Assumed 50 feet per data drop", "Route for master bedroom run is likely via bath/laundry plumbing chase; to be confirmed"],
    };
    const sel = await job(giessel);
    expect(sel.retrofit).toBe(true);
    expect(quantities(sel)).toMatchObject({ patch_panel: 1, data_drop: 14, wall_plate: 5, cat6_cable: 350 });
    // "2-port plates throughout" names no single room: plates stay one per two ports.
    const throughout = await job({ functional_systems: ["structured cabling"], requested_quantities: [{ item: "Cat6 data ports", quantity: 8 }], requested_changes: ["Cat6 drops with 2-port keystone plates throughout"] });
    expect(quantities(throughout)).toMatchObject({ wall_plate: 4 });
  });

  it("Paulenich: 'Two Sonos Ports' in a change outranks the 1 read off the product line, named or not", async () => {
    const paulenich = {
      functional_systems: ["whole home audio", "TV"],
      requested_changes: ["Two Sonos Amp Multi units with rack mount", "Additional Sonos Amp for the downstairs bedroom", "Two Sonos Ports for the upstairs and downstairs TV systems", "Replace 2 TVs"],
      requested_quantities: [{ item: "Sonos Amp Multi", quantity: 2 }, { item: "Sonos Port Streaming Pre-Amp", quantity: 1 }, { item: "Upstairs TV", quantity: 1 }, { item: "Downstairs TV", quantity: 1 }],
    };
    expect(quantities(await job(paulenich))).toMatchObject({ streaming_port: 2 });
    const patterns = await loadPatterns();
    const { scope } = approvedScope({ ...none, ...paulenich });
    const pattern = selectPattern(scope.functional_systems, patterns)!;
    const port = pattern.roles.find((r) => r.role === "streaming_port")!;
    const named = materialize(scope, pattern, [{ record_id: port.product_id!, model: "PORT", label: "Sonos Port", category: "Distributed Audio/Video > Streamers", text: "Sonos Port Streaming Pre-Amp" }]);
    expect(quantities(named)).toMatchObject({ streaming_port: 2 });
    // A smaller count in words doesn't lower a larger stated one.
    expect(quantities(await job({ ...paulenich, requested_quantities: [{ item: "Sonos Port", quantity: 3 }] }))).toMatchObject({ streaming_port: 3 });
  });
});

describe("Zack's round 9 (2026-11-02/03): plates per room, PoE source, camera models, recorder, pre-wire done", () => {
  const none = { existing_detectors: "not_provided" as const, project_type: null, existing_equipment: { status: "none" as const, retained: [], removed_or_replaced: [] } };
  async function job(o: object) {
    const patterns = await loadPatterns();
    const { scope } = approvedScope({ ...none, ...o });
    return { scope, selection: materialize(scope, selectPattern(scope.functional_systems, patterns)!) };
  }
  const quantities = (sel: ReturnType<typeof materialize>) => Object.fromEntries(sel.lines.map((l) => [l.role, l.quantity]));

  it("Giessel (run_0d6bbc0e): a stated count of the great room's 2-port plate doesn't lower the plates to 1", async () => {
    const giessel = {
      functional_systems: ["structured cabling"],
      requested_quantities: [{ item: "2-port Cat6 keystone plate", quantity: 1 }, { item: "Cat6 data ports", quantity: 7 }],
      requested_changes: [
        "Replace a loose Ethernet plate in the great room with a proper 2-port Cat6 keystone plate",
        "Cat6 home runs from the unfinished basement to the library (2 ports), living room and mud room",
        "Terminate all runs on a small 8-port keystone patch panel in the basement mech room",
        "Two-story Cat6 run up to the master bedroom",
      ],
      unresolved_questions: ["Assume 50 feet for each data drop", "Cat6 run to master bedroom likely via bath/laundry plumbing chase - route to be confirmed"],
    };
    expect(quantities((await job(giessel)).selection)).toMatchObject({ data_drop: 14, wall_plate: 5, cat6_cable: 350 });
    // A larger stated count of plates still stands.
    const more = await job({ ...giessel, requested_quantities: [{ item: "wall plates", quantity: 8 }, { item: "Cat6 data ports", quantity: 7 }] });
    expect(quantities(more.selection)).toMatchObject({ wall_plate: 8 });
  });

  it("Giessel (11/3 re-run): the rep's 50 ft per drop holds wherever and however the scope says it", async () => {
    const base = {
      functional_systems: ["structured cabling"],
      requested_quantities: [{ item: "Cat6 data ports", quantity: 7 }],
      requested_changes: ["Cat6 home runs from the unfinished basement to the library (2 ports), living room and mud room", "Two-story Cat6 run up to the master bedroom"],
      unresolved_questions: ["Cat6 run to master bedroom likely via bath/laundry plumbing chase - route to be confirmed"],
    };
    const said = [
      { unresolved_questions: [...base.unresolved_questions, "Each data drop is 50 feet"] },
      { unresolved_questions: [...base.unresolved_questions, "Drops of 50 ft each"] },
      { requested_changes: [...base.requested_changes, "50-foot Cat6 drops"] },
      { excluded_scope: ["Assume 50 feet for each data drop"] },
      { requested_quantities: [...base.requested_quantities, { item: "feet of Cat6 per data drop", quantity: 50 }] },
    ];
    for (const s of said) expect(quantities((await job({ ...base, ...s })).selection).cat6_cable, JSON.stringify(s)).toBe(350);
    // Nothing said: our 75 ft per drop.
    expect(quantities((await job(base)).selection).cat6_cable).toBeGreaterThan(350);
  });

  it("Dunham Surveillance (run_f08e1662): a new recorder beside a kept old camera still gets the PoE switch the SVR doesn't have", async () => {
    const dunham = {
      functional_systems: ["video surveillance"],
      existing_equipment: { status: "described", retained: ["1 older Luma camera"], removed_or_replaced: ["Luma LUM-500-NVR-4CH NVR", "2 dome cameras", "old Wirepath camera"] },
      requested_changes: ["Upgrade to a newer model 4 channel NVR", "Install 3 new turret style cameras to replace the 2 dome cameras and the old camera"],
      requested_quantities: [{ item: "turret cameras", quantity: 3 }],
    };
    const { selection } = await job(dunham);
    expect(quantities(selection)).toMatchObject({ outdoor_camera: 3, nvr: 1, camera_poe_switch: 1 });
    // With the client's recorder kept and no new one, it is the source, and the budget says to confirm it.
    const kept = await job({ ...dunham, existing_equipment: { status: "described", retained: ["Luma PoE NVR"], removed_or_replaced: [] }, requested_changes: ["Install 3 new turret style cameras"] });
    expect(kept.selection.lines.map((l) => l.role)).not.toContain("camera_poe_switch");
    expect(kept.selection.to_verify).toContain("PoE source: no PoE switch is priced; confirm the existing Luma PoE NVR powers the new cameras");
  });

  it("Standon (run_ccfb99fd): 3 G6 Bullets and 1 G6 Pro Bullet are 4 cameras; a surveillance hard drive is the recorder, not microSD cards", async () => {
    const { selection } = await job({
      functional_systems: ["video surveillance"],
      requested_changes: ["Install and configure four security cameras at the home's designated locations"],
      requested_quantities: [{ item: "G6 Bullet cameras", quantity: 3 }, { item: "G6 Pro Bullet camera", quantity: 1 }, { item: "surveillance hard drive", quantity: 1 }],
    });
    expect(quantities(selection)).toMatchObject({ outdoor_camera: 4, nvr: 1 });
    expect(selection.lines.map((l) => l.role)).not.toContain("camera_storage");
    // A total and its breakdown don't double up.
    const total = await job({ functional_systems: ["video surveillance"], requested_quantities: [{ item: "exterior cameras", quantity: 4 }, { item: "G6 Bullet cameras", quantity: 3 }] });
    expect(quantities(total.selection).outdoor_camera).toBeLessThan(7);
  });

  it("Standon: pre-wire said done in other words prices no structured wiring; pre-wire still to do does", async () => {
    for (const said of ["Pre-wire work (assumed complete)", "All pre-wire assumed done"]) {
      const { scope } = await job({ functional_systems: ["structured cabling", "home network"], requested_changes: ["Install Wi-Fi"], unresolved_questions: [said] });
      expect(scope.functional_systems, said).not.toContain("structured_wiring");
    }
    const { scope } = await job({ functional_systems: ["structured cabling"], requested_changes: ["Prewire still needs to be completed in the basement"] });
    expect(scope.functional_systems).toContain("structured_wiring");
  });
});

describe("Zack's live session (2026-11-05)", () => {
  const kept = { existing_equipment: { status: "described" as const, retained: [], removed_or_replaced: [] }, existing_detectors: "not_provided", project_type: "Upgrade" };
  const priced = (sel: ReturnType<typeof materialize>) => sel.lines.map((l) => `${l.role}${l.placeholder_for ? ` [${l.placeholder_for}]` : ""} × ${l.quantity}`);
  async function job(o: object) {
    const patterns = await loadPatterns();
    const { scope, scopeHash, receiptId } = approvedScope({ ...kept, ...o });
    const pattern = selectPattern(scope.functional_systems, patterns)!;
    return { scope, scopeHash, receiptId, pattern, selection: materialize(scope, pattern) };
  }
  async function built(o: object) {
    const { scope, scopeHash, receiptId, pattern, selection } = await job(o);
    const catalog = Object.fromEntries(
      patternRecordIds(pattern).map((id, i) => [
        id,
        id === pattern.parts!.product_id ? product(id, "Livewire", "PARTS", 1, 0.01, { laborItems: [] }) : product(id, "TestCo", `DEV-${i}`, 300, 150, { laborItems: [] }),
      ]),
    );
    const { admitted } = await admitAll(pattern, catalog);
    const result = compile(selection, admitted, pattern);
    if (!result.ok) throw new Error(result.errors.join("\n"));
    const proposal = bind(result.draft, { runId: "run_test", receiptId, approvalId: "ap_1", scopeHash, scope, policy: POLICY, releaseId: "rel" });
    return { selection, draft: result.draft, proposal, customer: customerView(proposal), admitted, scope, scopeHash };
  }

  // run_4a0421d7 and its revision run_42556b4a: three rooms of TVs priced one, and adding two more changed nothing.
  const annie = {
    client: "Annie Lewis",
    functional_systems: ["TV"],
    room_types: ["guest room", "living room", "downstairs"],
    requested_changes: [
      "Guest room: 43-inch TV with articulating wall mount; relocate power and data",
      "Living room: 65-inch Sony TV proposed (compare with a 55-inch option) with articulating mount and Sonos Arc Ultra on a soundbar bracket",
      "Downstairs: 43-inch TV on a single-arm articulating mount",
    ],
    requested_quantities: [{ item: "65-inch Sony TV", quantity: 1 }],
  };
  it("Annie Lewis: each room's sized TV is priced, a size with no standard as a placeholder at the closest one", async () => {
    const { selection } = await job(annie);
    expect(priced(selection)).toEqual(expect.arrayContaining(["television [43-inch TV] × 2", "television × 1", "tv_mount_articulating × 3"]));
    const revised = await job({ ...annie, requested_changes: [...annie.requested_changes, "Add 1 43\" TV for office, with mount and Sonos Beam"] });
    // The office's "with mount" names no type: the standard Sanus tilt, beside the three articulating ones (Henry, 2026-11-19).
    expect(priced(revised.selection)).toEqual(expect.arrayContaining(["television [43\" TV] × 1", "television [43-inch TV] × 2", "tv_mount_articulating × 3", "tv_mount × 1", "tv_power_protection × 4"]));
    // The intro covers the TV rooms, not the rooms of the network port list the request also gives.
    const { customer } = await built({ ...annie, room_types: [...annie.room_types, "rec room", "family room"] });
    expect([...customer.intro.rooms].sort()).toEqual(["downstairs", "guest room", "living room"]);
  });

  // run_69c577c6: 3 door and 4 window contacts priced as 3; existing thermostats to integrate priced as new ones.
  it("Annie Lewis security: door and window contacts add up; thermostats to integrate are the customer's", async () => {
    const { selection } = await job({
      client: "Annie Lewis",
      functional_systems: ["alarm panel", "Alarm.com monitoring", "thermostats"],
      requested_changes: ["Replace the Concord 4 panel", "Thermostat integration with up to 2 existing thermostats; verify Z-Wave compatibility"],
      requested_quantities: [
        { item: "Door contacts", quantity: 3 },
        { item: "Window contacts", quantity: 4 },
        { item: "Motion sensors", quantity: 2 },
        { item: "Keypads", quantity: 2 },
        { item: "Thermostat integration", quantity: 2 },
      ],
    });
    expect(priced(selection)).toEqual(expect.arrayContaining(["door_window_contact × 7", "motion_detector × 2", "keypad × 2"]));
    expect(selection.lines.some((l) => l.role === "thermostat")).toBe(false);
  });

  // run_82167164 and its revision run_245baf4b.
  const bennett = {
    client: "Monty Bennett",
    functional_systems: ["TV", "home automation", "structured wiring"],
    room_types: ["basement movie room"],
    requested_changes: [
      "1 x 85” Sony Bravia RGB TV, standing on top of a very long cabinet",
      "1 x Control4 Halo Remote + CoreLite to operate the devices",
      "1 x Ethernet port at the back of the TV location; data cables run from the headend to the front porch and down to the basement, approx 150 ft",
    ],
    requested_quantities: [
      { item: "85” Sony Bravia RGB TV", quantity: 1 },
      { item: "Control4 Halo Remote", quantity: 1 },
      { item: "Ethernet port", quantity: 1 },
    ],
    unresolved_questions: ["Requested product: Sony Bravia RGB TV 85-inch", "Requested product: Control4 CoreLite"],
  };
  it("Bennett: an 85-inch TV on a cabinet, a CoreLite, and one 150 ft run into an existing home", async () => {
    const { selection, proposal, customer } = await built(bennett);
    expect(priced(selection)).toEqual(
      expect.arrayContaining(["television [85” Sony Bravia RGB TV] × 1", "automation_controller [Control4 CoreLite] × 1", "cat6_cable × 150", "data_drop × 2"]),
    );
    // A placeholder at the closest size: the 75-inch BRAVIA 7 II True RGB, not the 65 (Livewire has no 85-inch one on
    // order; Henry, 2026-12-14).
    const tv = (await loadPatterns()).find((p) => p.pattern === "tv_media")!.roles.find((r) => r.role === "television")!;
    expect(selection.lines.find((l) => l.role === "television")!.record_id).toBe(tv.word_variants!.find((v) => v.model === "K75XR70M2")!.product_id);
    // No wall mount for a TV on a cabinet, no enclosure for one drop, and nothing outdoor about a run past the porch.
    expect(selection.lines.some((l) => /mount|enclosure/.test(l.role))).toBe(false);
    // The WattBox goes with a wall-mounted TV; a TV on a cabinet plugs in where it stands (Henry, 2026-11-10).
    expect(selection.lines.some((l) => l.role === "tv_power_protection")).toBe(false);
    expect(selection.to_verify.some((v) => /outdoor/i.test(v))).toBe(false);
    expect(proposal.remaining_verification.filter((v) => /^Requested product/.test(v))).toEqual([]);
    expect(customer.title).toMatch(/Structured Wiring/);
    expect(customer.title).not.toMatch(/Prewire/);
  });

  // run_7e9003da: one new drop into an existing home took a 42" enclosure and 450 ft of Cat6.
  it("Hansen: one drop is about 75 ft of Cat6 with no new enclosure", async () => {
    const { selection } = await job({
      client: "Jeff Hansen",
      functional_systems: ["networking", "structured wiring"],
      requested_changes: ["1 x Ethernet port on top floor, behind the TV", "3 x Eero 7 Pros, one on each floor"],
      requested_quantities: [{ item: "Ethernet port", quantity: 1 }, { item: "Eero 7 Pro", quantity: 3 }],
      retained_equipment: ["Firewalla router"],
    });
    expect(priced(selection)).toEqual(expect.arrayContaining(["cat6_cable × 75", "mesh_wifi × 3"]));
    expect(selection.lines.some((l) => l.role === "media_enclosure")).toBe(false);
    expect(selection.retrofit).toBe(true);
  });

  // run_bd4617ad (Marshall's job, run by Zack): the customer supplies the whole UniFi system, the speakers were wired during
  // construction and the closet terminates existing runs; we supply the great room TV and mount all three TVs.
  const morales = {
    client: "Michael Morales",
    project_type: "Upgrade",
    functional_systems: ["networking", "structured wiring", "video surveillance", "TV", "whole home audio"],
    room_types: ["great room", "kitchen", "porch", "primary bedroom", "media closet"],
    requested_changes: [
      "Great Room: Sony Bravia 7 or 9 (65”) (streaming only content) with flat mount",
      "Great Room: Sonos amp in box behind TV connected to speakers wired during construction",
      "Kitchen: Sonos amp in customer supplied rack connected to speakers installed during construction",
      "Porch: Customer supplied TV (55-65”) (indoor rated), outdoor TV install with art arm mount (outdoor rated mount - SunBrite)",
      "Porch: Sonos Beam package installed (indoor spec fine) for the outdoor TV",
      "Primary Bedroom: Customer supplied TV (55-65”) flat/tilt mounted, Wi-Fi only",
      "Mount and connect all customer-provided APs and cameras per the attached layout",
      "Complete the media closet terminations owed under the existing Biringer contract: punch-down into rack-mount keystone patch panel, labeling, and end-to-end testing",
      "Mount and configure all customer-provided UniFi equipment in a customer-provided 24U floor cabinet",
      "Install customer-provided HDD into the Dream Machine SE and configure UniFi Protect with the UNVR as the primary camera recording device",
      "Connect and recognize the customer-provided Synology DS925+ NAS on the network",
      "Connect customer-provided patch cables from patch panel to switch ports",
    ],
    requested_quantities: [
      { item: "Sonos Amp", quantity: 2 },
      { item: "U7 Pro access point", quantity: 3 },
      { item: "U7 Outdoor access point", quantity: 1 },
      { item: "G6 Edge Turret camera", quantity: 3 },
      { item: "G6 Dome camera", quantity: 1 },
      { item: "UniFi Network Video Recorder (NVR)", quantity: 1 },
    ],
    existing_equipment: { status: "described" as const, retained: ["customer-provided APs and cameras", "Customer supplied TVs", "Speakers wired during construction"], removed_or_replaced: [] },
    existing_detectors: "not_provided",
    excluded_scope: ["All UniFi equipment is supplied by the customer"],
    unresolved_questions: [
      "Attached layout for APs and cameras was not included",
      "Customer-supplied equipment list includes 4 in-ceiling speakers, 12U rack and 2 patch panels while a 24U floor cabinet is mentioned - confirm which rack is used",
      "Number of Cat6 terminations/patch panel ports not stated",
      "Requested product: Sonos Beam package",
      "Requested product: Sony Bravia 7 or 9 (65\") - model to be chosen",
      "Requested product: SunBrite outdoor rated art arm mount",
    ],
  };
  it("Morales: the customer's UniFi gear is installed, not sold; our TV and three mounts are priced", async () => {
    const { selection, proposal } = await built(morales);
    const roles = selection.lines.map((l) => l.role);
    for (const r of ["mesh_wifi", "outdoor_access_point", "network_switch", "remote_management", "power_protection", "patch_panel", "nvr", "cat6_cable", "speaker_prewire", "outdoor_speakers"]) expect(roles).not.toContain(r);
    expect(priced(selection)).toEqual(expect.arrayContaining(["television × 1", "tv_mount × 2", "tv_mount_articulating × 1", "zone_amplifier × 2", "soundbar × 1"]));
    expect(selection.to_verify).toEqual(expect.arrayContaining([
      "Customer-supplied UniFi network equipment: installed and configured on site; no equipment is priced",
      "Customer-supplied UniFi camera equipment: installed and configured on site; no equipment is priced",
      "Cabling: the request terminates existing runs; no new cable is priced",
    ]));
    // Installing and configuring the customer's gear is still labor, their four cameras included (Henry, 2026-11-07).
    expect(selection.installed).toEqual(expect.arrayContaining([{ role: "outdoor_camera", quantity: 4 }]));
    expect(selection.labor!.hours).toBeGreaterThan(50);
    // The porch's art arm mount is outdoor-rated (SunBrite SB-WM-ART2-L, Henry 2026-11-10), not the indoor Strong mount.
    expect(selection.lines.find((l) => l.role === "tv_mount_articulating")!.record_id).toBe("e06d2894-e654-4e27-b55a-447dd33de949");
    // A WattBox per mounted TV, three as on Marshall's quote (D-Tools #32610; Henry, 2026-11-10).
    const mounts = selection.lines.filter((l) => l.role === "tv_mount" || l.role === "tv_mount_articulating").reduce((n, l) => n + l.quantity, 0);
    expect(mounts).toBe(3);
    expect(selection.lines.find((l) => l.role === "tv_power_protection")).toMatchObject({ record_id: WATTBOX_WB_200_2, quantity: 3 });
    expect(proposal.commercial.subtotal_cents).toBeGreaterThan(0);
  });

  // Zack's three re-runs of Morales (2026-11-06) read the same intake three ways; each wording prices the same job.
  it("Morales re-runs: a model number is no TV count, an amp in the customer's rack is ours, punching down existing runs is no new cable", async () => {
    const variant = {
      ...morales,
      requested_changes: morales.requested_changes.map((c) =>
        c.startsWith("Great Room: Sony")
          ? "Great Room: Sony Bravia 7 or 9 65-inch TV, flat mount, streaming only"
          : c.startsWith("Complete the media closet")
            ? "Media closet: Biringer contract terminations (punch-down, labeling, testing)"
            : c,
      ),
      unresolved_questions: [
        "Kitchen Sonos amp goes in the customer supplied rack - confirm rack location",
        "Existing Biringer contract terms for owed media closet terminations need to be confirmed",
        "Requested product: Sonos amp",
        "Requested product: SunBrite outdoor rated art arm mount",
      ],
      existing_equipment: { status: "described" as const, retained: ["customer-provided APs and cameras", "Customer supplied TVs", "Sonos amp and speakers wired during construction in the great room"], removed_or_replaced: [] },
    };
    const { selection } = await built(variant);
    expect(priced(selection)).toEqual(expect.arrayContaining(["television × 1", "tv_mount × 2", "tv_mount_articulating × 1", "zone_amplifier × 2"]));
    for (const r of ["cat6_cable", "patch_panel", "media_enclosure", "mesh_wifi", "network_switch"]) expect(selection.lines.map((l) => l.role)).not.toContain(r);
  });

  it("speakers wired during construction take no speaker prewire; speakers to be wired during construction do", async () => {
    const prewire = (change: string) =>
      job({ functional_systems: ["structured wiring", "whole home audio"], requested_changes: [change, "Cat6 to the office"] }).then((j) => j.selection.lines.some((l) => l.role === "speaker_prewire"));
    expect(await prewire("Sonos Amp for the kitchen speakers wired during construction")).toBe(false);
    expect(await prewire("Kitchen speakers to be wired during construction")).toBe(true);
  });

  it("a porch TV's soundbar asks for no outdoor speakers; music on the patio still does", async () => {
    const audio = (changes: string[]) => job({ functional_systems: ["TV", "whole home audio"], requested_changes: changes }).then((j) => j.selection.lines.some((l) => l.role === "outdoor_speakers"));
    expect(await audio(["Porch: outdoor TV install with art arm mount", "Porch: Sonos Beam package for the outdoor TV", "Kitchen: Sonos Amp for the ceiling speakers"])).toBe(false);
    expect(await audio(["Sonos music in the kitchen and on the back patio"])).toBe(true);
  });

  // The device list (Henry, 2026-11-06): pricing reads who supplies each device from the list, so the misreads in the
  // sentences of Zack's three Morales re-runs (amps kept, "7 or 9" read as a count, the customer's APs counted) don't matter.
  const livewire = (item: string, room: string | null, quantity = 1) => ({ item, room, quantity, supplied_by: "livewire" as const, existing: false });
  const customer = (item: string, room: string | null, quantity = 1, existing = false) => ({ item, room, quantity, supplied_by: "customer" as const, existing });
  const moralesDevices = [
    livewire("Sony Bravia 7 or 9 65-inch TV", "great room"),
    livewire("flat TV mount", "great room"),
    livewire("Sonos Amp", "great room"),
    livewire("Sonos Amp", "kitchen"),
    customer("TV", "porch"),
    livewire("SunBrite outdoor art arm TV mount", "porch"),
    livewire("Sonos Beam soundbar", "porch"),
    customer("TV", "primary bedroom"),
    livewire("flat/tilt TV mount", "primary bedroom"),
    customer("in-ceiling speakers", "great room", 2, true),
    customer("in-ceiling speakers", "kitchen", 2, true),
    customer("UniFi Dream Machine SE gateway", "media closet"),
    customer("UniFi Pro Max 48 PoE switch", "media closet"),
    customer("U7 Pro access point", null, 3),
    customer("U7 Outdoor access point", null),
    customer("G6 Edge Turret camera", null, 3),
    customer("G6 Dome camera", null),
    customer("UniFi UNVR network video recorder", "media closet"),
    customer("24-port keystone patch panel", "media closet", 2),
  ];
  it("Morales from its device list: the same budget however the sentences read", async () => {
    const messy = {
      ...morales,
      devices: moralesDevices,
      // The sentences as the re-runs read them: amps kept, the customer's access points counted, a model number before the size.
      requested_changes: morales.requested_changes.map((c) => (c.startsWith("Great Room: Sony") ? "Great Room: Sony Bravia 7 or 9 65-inch TV, flat mount" : c)),
      existing_equipment: { status: "described" as const, retained: ["Sonos amps and speakers wired during construction"], removed_or_replaced: [] },
      unresolved_questions: [],
      excluded_scope: [],
    };
    const { selection, proposal } = await built(messy);
    expect(priced(selection)).toEqual(
      expect.arrayContaining(["television × 1", "tv_mount × 2", "tv_mount_articulating × 1", "zone_amplifier × 2", "soundbar × 1"]),
    );
    for (const r of ["mesh_wifi", "outdoor_access_point", "network_switch", "remote_management", "power_protection", "patch_panel", "nvr", "outdoor_speakers", "speaker_prewire", "cat6_cable"]) {
      expect(selection.lines.map((l) => l.role)).not.toContain(r);
    }
    // The customer's new gear is installed: its hours are in the labor.
    expect(selection.installed?.length).toBeGreaterThan(0);
    expect(proposal.commercial.subtotal_cents).toBeGreaterThan(0);
  });

  // Staging smoke, Morales run 1 (2026-11-19): the device list as the interpreter wrote it. The TV's note "(streaming only
  // content)" made the listed TV read as a streamer, so no TV was priced and it went to the verify list as a requested
  // product; run 2 of the same request priced it.
  const run1Devices = [
    livewire("Sony Bravia 7 or 9 65-inch TV (streaming only content)", "Great Room"),
    livewire("flat mount", "Great Room"),
    livewire("Sonos Amp", "Great Room"),
    livewire("Sonos Amp", "Kitchen"),
    livewire("SunBrite outdoor rated art arm mount", "Porch"),
    livewire("Sonos Beam package", "Porch"),
    livewire("flat/tilt mount", "Primary Bedroom"),
    livewire("rack-mount keystone patch panel", "Media Closet"),
    customer("TV (55-65 inch, indoor rated)", "Porch"),
    customer("TV (55-65 inch)", "Primary Bedroom"),
    customer("24U floor cabinet", null),
    customer("Dream Machine SE", null),
    customer("Pro Max 48 PoE switch", null),
    customer("U7 Pro access point", null, 3),
    customer("U7 Outdoor access point", null),
    customer("G6 Edge Turret camera", null, 3),
    customer("G6 Dome camera", null),
    customer("UNVR", null),
    customer("UPS 2U", null),
    customer("24-port blank keystone patch panel", null, 2),
    customer("speakers wired during construction", "Great Room", 1, true),
    customer("rack", "Kitchen", 1, true),
    customer("speakers installed during construction", "Kitchen", 1, true),
  ];
  it("Morales run 1: a listed TV with a note about streaming is still our TV, and is priced", async () => {
    const run1 = {
      ...morales,
      devices: run1Devices,
      existing_equipment: {
        status: "described" as const,
        retained: [
          "Customer supplied UniFi equipment",
          "Customer supplied rack in the Kitchen",
          "Customer-provided 24U floor cabinet",
          "Speakers installed during construction in the Kitchen",
          "Speakers wired during construction in the Great Room",
        ],
        removed_or_replaced: [],
      },
      excluded_scope: [],
      unresolved_questions: [
        "Requested product: Sonos Beam package",
        "Requested product: Sony Bravia 7 or 9 65-inch TV",
        "Requested product: SunBrite outdoor rated art arm mount",
        "Requested product: rack-mount keystone patch panel",
        "Which Sony Bravia model (7 or 9) is to be used in the Great Room?",
      ],
    };
    const { selection } = await built(run1);
    expect(priced(selection)).toEqual(expect.arrayContaining(["television × 1", "tv_mount × 2", "tv_mount_articulating × 1", "zone_amplifier × 2", "soundbar × 1"]));
    expect(selection.to_verify).not.toContain("Requested product: Sony Bravia 7 or 9 65-inch TV");
  });

  it("the receipt shows the device list by who supplies it", async () => {
    const { buildReceipt, normalizeExtraction } = await import("@sd/core");
    const { completeExtraction } = await import("../../core/test/fixtures.ts");
    const receipt = buildReceipt({
      runId: "run_test",
      version: 1,
      requesterPersonId: "zack",
      route: { platform: "google_chat", space_id: "s", thread_id: "t", session_generation: 1 },
      extraction: normalizeExtraction(completeExtraction({ devices: moralesDevices.slice(0, 5) })).scope,
    });
    const text = JSON.stringify(receipt);
    expect(text).toContain("Livewire supplies: Sony Bravia 7 or 9 65-inch TV (great room) × 1");
    expect(text).toContain("Customer supplies (Livewire installs): TV (porch) × 1");
  });

  // Staging smoke, 2026-11-06, on the live interpreter's device lists.
  it("Biscuit Belly: \"no new speakers, just the amp\" prices the amp and keeps the customer's speakers", async () => {
    for (const unresolved_questions of [[], ["Requested product: ceiling speakers"]]) {
      const { selection } = await job({
        client: "Biscuit Belly",
        market: "commercial",
        project_type: "Replacement",
        functional_systems: ["whole home audio"],
        requested_changes: ["Replace the amplifier for the existing ceiling speakers", "No new speakers, just the amp"],
        existing_equipment: { status: "described" as const, retained: ["ceiling speakers"], removed_or_replaced: ["amplifier"] },
        unresolved_questions,
        devices: [livewire("amplifier", null), customer("ceiling speakers", null, 1, true)],
      });
      expect(priced(selection)).toEqual(["zone_amplifier × 1"]);
    }
  });

  it("Annie Lewis: a soundbar bracket is the soundbar's mount, not a second soundbar", async () => {
    const { selection } = await job({
      ...annie,
      devices: [
        livewire("43-inch TV", "Guest room"),
        livewire("articulating wall mount", "Guest room"),
        livewire("Sony 65-inch TV", "Living room"),
        livewire("articulating mount", "Living room"),
        livewire("Sonos Arc Ultra", "Living room"),
        livewire("soundbar bracket", "Living room"),
        livewire("43-inch TV", "Downstairs"),
        livewire("single-arm articulating mount", "Downstairs"),
      ],
    });
    expect(priced(selection)).toEqual(expect.arrayContaining(["soundbar × 1", "soundbar_mount × 1", "tv_mount_articulating × 3"]));
    expect(selection.lines.filter((l) => l.role === "television").reduce((n, l) => n + l.quantity, 0)).toBe(3);
  });

  it("Baker (staging smoke): the device list's \"Sony ultra slim mount\" is a mount, and the customer's Sony TV isn't sold", async () => {
    const { selection } = await job({
      client: "Richard Baker",
      functional_systems: ["TV"],
      requested_changes: ["Mount the customer's 65-inch Sony TV on the living room wall with a Sony ultra slim mount, inside a Leon frame."],
      devices: [livewire("Sony ultra slim mount", "living room"), livewire("Leon frame", "living room"), customer("Sony 65-inch TV", "living room")],
    });
    expect(selection.lines.some((l) => l.role === "television")).toBe(false);
    expect(priced(selection)).toEqual(expect.arrayContaining(["tv_mount × 1"]));
  });

  it("Green (staging smoke): the new family-room TV and soundbar get mounts beside the fitness room's listed ones", async () => {
    const { selection } = await job({
      client: "Smoke Test",
      functional_systems: ["TV", "networking"],
      requested_changes: [
        "Sell a new 77-inch Sony BRAVIA 8 OLED TV with a Sonos Arc Ultra soundbar for the family room",
        "Move the existing TV and soundbar to the fitness room and wall-mount both there",
        "Add 3 eero access points",
      ],
      existing_equipment: { status: "described" as const, retained: ["existing TV", "existing soundbar"], removed_or_replaced: [] },
      devices: [
        livewire("Sony BRAVIA 8 OLED 77-inch TV", "family room"),
        livewire("Sonos Arc Ultra soundbar", "family room"),
        livewire("wall mount for TV", "fitness room"),
        livewire("wall mount for soundbar", "fitness room"),
        livewire("eero access point", null, 3),
        customer("existing TV", "fitness room", 1, true),
        customer("existing soundbar", "fitness room", 1, true),
      ],
    });
    expect(priced(selection)).toEqual(expect.arrayContaining(["television × 1", "tv_mount × 2", "soundbar_mount × 2", "mesh_wifi × 3"]));
  });

  it("Green (staging smoke, step 3): \"only need 1 TV mount\" with no mount on the device list prices 1", async () => {
    const { selection } = await job({
      client: "Smoke Test",
      functional_systems: ["TV", "networking"],
      requested_changes: [
        "Sell a new 77-inch Sony BRAVIA 8 OLED TV with a Sonos Arc Ultra soundbar for the family room",
        "Move the existing TV and soundbar to the fitness room and wall-mount both there",
        "Add 3 eero access points",
        "The existing soundbar keeps its own mount",
        "Only need 1 TV mount",
      ],
      requested_quantities: [{ item: "TV mount", quantity: 1 }],
      existing_equipment: { status: "described" as const, retained: ["existing TV", "existing soundbar"], removed_or_replaced: [] },
      devices: [
        livewire("Sony BRAVIA 8 OLED 77-inch TV", "family room"),
        livewire("Sonos Arc Ultra soundbar", "family room"),
        livewire("eero access point", null, 3),
        customer("existing TV", "fitness room", 1, true),
        customer("existing soundbar", "fitness room", 1, true),
      ],
    });
    expect(priced(selection)).toEqual(expect.arrayContaining(["tv_mount × 1"]));
  });

  it("Green (staging smoke, step 3, 2026-11-17): \"only need 1 TV mount\" with the fitness room's mount still listed prices 1", async () => {
    const step3 = (changes: string[]) =>
      job({
        client: "Smoke Test",
        functional_systems: ["TV", "networking"],
        requested_changes: [
          "Sell a new 77-inch Sony BRAVIA 8 OLED TV with a Sonos Arc Ultra soundbar for the family room",
          "Move the existing TV and soundbar to the fitness room and wall-mount both there",
          "Add 3 eero access points",
          "The existing soundbar keeps its own mount",
          ...changes,
        ],
        requested_quantities: [{ item: "TV mount", quantity: 1 }],
        existing_equipment: { status: "described" as const, retained: ["existing TV", "existing soundbar"], removed_or_replaced: [] },
        excluded_scope: ["wall mount for soundbar"],
        devices: [
          livewire("Sony BRAVIA 8 OLED 77-inch TV", "family room"),
          livewire("Sonos Arc Ultra soundbar", "family room"),
          livewire("wall mount for TV", "fitness room"),
          livewire("eero access point", null, 3),
          customer("existing TV", "fitness room", 1, true),
          customer("existing soundbar", "fitness room", 1, true),
        ],
      });
    expect(priced((await step3(["Only need 1 TV mount"])).selection)).toEqual(expect.arrayContaining(["tv_mount × 1"]));
    // Without the rep's words, a count equal to the listed mount is the list: the family room's new TV still gets its own.
    expect(priced((await step3([])).selection)).toEqual(expect.arrayContaining(["tv_mount × 2"]));
  });

  it("Green (staging smoke, step 3, 2026-11-17 second run): the rep's \"TV mount\" × 1 beside \"wall mount (fitness room)\" × 2 prices 1", async () => {
    const { selection } = await job({
      client: "Smoke Test",
      functional_systems: ["TV", "networking"],
      requested_changes: [
        "Sell a new 77-inch Sony BRAVIA 8 OLED TV with a Sonos Arc Ultra soundbar for the family room",
        "Move the existing TV and soundbar to the fitness room and wall-mount both there",
        "Add 3 eero access points",
        "The existing soundbar keeps its own mount",
      ],
      requested_quantities: [{ item: "TV mount", quantity: 1 }],
      existing_equipment: { status: "described" as const, retained: ["existing TV", "existing soundbar"], removed_or_replaced: [] },
      devices: [
        livewire("Sony BRAVIA 8 OLED 77-inch TV", "family room"),
        livewire("Sonos Arc Ultra soundbar", "family room"),
        livewire("wall mount", "fitness room", 2),
        livewire("eero access point", null, 3),
        customer("existing TV", "fitness room", 1, true),
        customer("existing soundbar", "fitness room", 1, true),
      ],
    });
    expect(priced(selection)).toEqual(expect.arrayContaining(["tv_mount × 1"]));
  });

  // Henry, 2026-11-07: eeros on the customer's own router are eeros, OvrC and a WattBox, no switch.
  describe("eeros on the customer's own router", () => {
    const network = (o: object) => job({ functional_systems: ["networking"], ...o }).then((j) => j.selection.lines.map((l) => l.role));
    it("takes no switch when the customer keeps their router", async () => {
      for (const o of [
        { requested_changes: ["New eero Wi-Fi network for the whole house; the customer keeps their own Verizon router"] },
        { requested_changes: ["New eero Wi-Fi for the whole house, keeping the customer's own router"] },
        { requested_changes: ["Upgrade the Wi-Fi with eeros; the customer keeps their existing router"] },
        { requested_changes: ["Whole-home Wi-Fi upgrade with eeros"], existing_equipment: { status: "described" as const, retained: ["Xfinity modem/router"], removed_or_replaced: [] } },
      ]) {
        const roles = await network(o);
        expect(roles).toEqual(expect.arrayContaining(["mesh_wifi", "remote_management", "power_protection"]));
        expect(roles).not.toContain("network_switch");
      }
    });
    it("keeps the switch when the router is replaced, a wired access point is priced, or the rep asks for one", async () => {
      expect(await network({ requested_changes: ["Replace the existing router with 3 new eeros"] })).toContain("network_switch");
      expect(await network({ requested_changes: ["New eero Wi-Fi for the house and a wired access point in the garage; the customer keeps their own router"] })).toContain("network_switch");
      expect(await network({ requested_changes: ["Add 3 eeros and an 8-port switch; the customer keeps their own router"] })).toContain("network_switch");
      expect(await network({ requested_changes: ["Add 3 eeros for whole-home Wi-Fi"] })).toContain("network_switch");
    });
  });

  // Henry, 2026-11-07: a rep's dollar placeholder is priced at the rep's amount (Zack's Bennett job: "$1,000 placeholder for the turntable").
  describe("equipment allowances at the rep's amount", () => {
    it("parses the ways a rep writes one, and none from a whole-job budget", async () => {
      const allowances = async (c: string) => (await job({ functional_systems: ["TV"], requested_changes: ["Living room: 65-inch Sony TV on the wall", c] })).selection.equipment_allowances ?? [];
      expect(await allowances("Add a $1,000 placeholder for the turntable")).toEqual([{ label: "Turntable (allowance)", amount_cents: 100000 }]);
      expect(await allowances("Include an allowance of $2,500 for the bar TV")).toEqual([{ label: "Bar TV (allowance)", amount_cents: 250000 }]);
      expect(await allowances("Turntable – $1.5k allowance")).toEqual([{ label: "Turntable (allowance)", amount_cents: 150000 }]);
      expect(await allowances("Turntable placeholder ($1,000)")).toEqual([{ label: "Turntable (allowance)", amount_cents: 100000 }]);
      expect(await allowances("Customer has a $20,000 budget for the whole project")).toEqual([]);
    });
    it("prices the allowance in the total, taxed and costed at the equipment margin, and shows it to the customer", async () => {
      const base = { client: "Bennett", functional_systems: ["TV"], requested_changes: ["Living room: 65-inch Sony TV on the wall"] };
      const without = await built(base);
      const { proposal, customer, admitted, scope, scopeHash } = await built({ ...base, requested_changes: [...base.requested_changes, "Add a $1,000 placeholder for the turntable"] });
      expect(proposal.equipment_allowances).toEqual([{ label: "Turntable (allowance)", price_cents: 100000, cost_cents: expect.any(Number) }]);
      expect(proposal.commercial.allowances_cents! - (without.proposal.commercial.allowances_cents ?? 0)).toBe(100000);
      expect(proposal.commercial.subtotal_cents).toBeGreaterThan(without.proposal.commercial.subtotal_cents + 100000 - 1);
      expect(customer.labor_allowances).toEqual(expect.arrayContaining([{ label: "Turntable (allowance)", note: expect.stringContaining("Equipment allowance"), amount_cents: 100000 }]));
      const v = validateProposal(proposal, scope, scopeHash, admitted, POLICY);
      expect(v.findings.filter((f) => f.severity === "block")).toEqual([]);
    });
  });

  // Henry, 2026-11-07: a porch TV on a tilt mount takes the SunBrite outdoor tilt mount, not the indoor Sanus.
  it("a porch TV on a tilt mount gets the SunBrite outdoor tilt mount; an indoor one keeps the Sanus", async () => {
    const tilt = async (changes: string[]) => (await job({ functional_systems: ["TV"], requested_changes: changes })).selection.lines.find((l) => l.role === "tv_mount")?.record_id;
    expect(await tilt(["Porch: mount the customer's 65-inch outdoor TV with a tilt mount"])).toBe("7d186711-3314-4306-8d11-0f8e8958b1df");
    expect(await tilt(["Living room: 65-inch Sony TV with a tilt mount"])).toBe("a5e143b4-5150-4b7c-a9d7-bb039287e63d");
    // One indoor and one porch tilt mount: the line stays the standard one rather than putting both outside.
    expect(await tilt(["Living room: 65-inch Sony TV with a tilt mount", "Porch: customer's 55-inch outdoor TV with a tilt mount"])).toBe("a5e143b4-5150-4b7c-a9d7-bb039287e63d");
  });

  it("Green (staging smoke, 2026-11-07): a generic \"wall mount\" × 2 beside the moved TV and soundbar is one TV mount and one soundbar mount", async () => {
    const { selection } = await job({
      client: "Smoke Test",
      functional_systems: ["TV", "networking"],
      requested_changes: [
        "Sell a new 77-inch Sony BRAVIA 8 OLED TV with a Sonos Arc Ultra soundbar for the family room",
        "Move the existing TV and soundbar to the fitness room and wall-mount both there",
        "Add 3 eero access points",
      ],
      existing_equipment: { status: "described" as const, retained: ["existing TV", "existing soundbar"], removed_or_replaced: [] },
      devices: [
        livewire("77-inch Sony BRAVIA 8 OLED TV", "family room"),
        livewire("Sonos Arc Ultra soundbar", "family room"),
        livewire("eero access point", null, 3),
        livewire("wall mount", "fitness room", 2),
        customer("existing TV", "fitness room", 1, true),
        customer("existing soundbar", "fitness room", 1, true),
      ],
    });
    expect(priced(selection)).toEqual(expect.arrayContaining(["television × 1", "tv_mount × 2", "soundbar_mount × 2", "mesh_wifi × 3"]));
  });

  // Past-quote scorecard, 2026-11-08: a UPC or part number before a product's name was read as its count (207,363 cameras).
  it("a long number or a code before a device's name is no count", async () => {
    const mounts = async (change: string) =>
      (await job({ functional_systems: ["TV"], requested_changes: [change], requested_quantities: [{ item: "Sanus tilt TV wall mount", quantity: 2 }] })).selection.lines.find((l) => l.role === "tv_mount")?.quantity;
    expect(await mounts("Add 163615 Sanus tilt TV wall mount")).toBe(2);
    expect(await mounts("Add V-1092 Sanus tilt TV wall mount")).toBe(2);
    expect(await mounts("Add 3 Sanus tilt TV wall mounts")).toBe(3);
  });
});


// Henry's demo (2026-11-09): "10' linear lighting in kitchen" had no product; Henry: add linear lighting under lighting,
// at the electrician rate, 5 h for a run up to a 16 ft roll and 0.1 h a foot past it.
describe("linear lighting (Henry, 2026-11-09)", () => {
  const none = { existing_equipment: { status: "none" as const, retained: [], removed_or_replaced: [] } };
  const ELECTRICIAN = { labor_type: "LW Electrical  Labor", price_per_hour: 205, cost_per_hour: 102.5 };
  const policy = { ...POLICY, policy: { ...POLICY.policy, labor_rates: [...POLICY.policy.labor_rates, ELECTRICIAN] } };
  const quantities = (sel: ReturnType<typeof materialize>) => Object.fromEntries(sel.lines.map((l) => [l.role, l.quantity]));
  async function job(o: object) {
    const patterns = await loadPatterns();
    const { scope, scopeHash, receiptId } = approvedScope({ ...none, existing_detectors: "not_provided", project_type: null, ...o });
    const pattern = selectPattern(scope.functional_systems, patterns)!;
    return { scope, scopeHash, receiptId, pattern, selection: materialize(scope, pattern) };
  }
  async function built(o: object, withPolicy = policy) {
    const { scope, scopeHash, receiptId, pattern, selection } = await job(o);
    const catalog = Object.fromEntries(
      patternRecordIds(pattern).map((id, i) => [
        id,
        id === pattern.parts!.product_id ? product(id, "Livewire", "PARTS", 1, 0.01, { laborItems: [] }) : product(id, "TestCo", `DEV-${i}`, 300, 150, { laborItems: [] }),
      ]),
    );
    const { admitted } = await admitAll(pattern, catalog);
    const result = compile(selection, admitted, pattern);
    if (!result.ok) throw new Error(result.errors.join("\n"));
    const proposal = bind(result.draft, { runId: "run_test", receiptId, approvalId: "ap_1", scopeHash, scope, policy: withPolicy, releaseId: "rel" });
    return { scope, selection, draft: result.draft, proposal, validation: validateProposal(proposal, scope, scopeHash, admitted, withPolicy) };
  }

  it("routes linear, tape and under-cabinet lighting to linear lighting, not Lutron lighting control", () => {
    expect(normalizeFunctionalSystems(["10' linear lighting in kitchen"])).toEqual(["linear_lighting"]);
    expect(normalizeFunctionalSystems(["under-cabinet lighting"])).toEqual(["linear_lighting"]);
    expect(normalizeFunctionalSystems(["LED tape lights in the cove"])).toEqual(["linear_lighting"]);
    expect(normalizeFunctionalSystems(["lighting control"])).toEqual(["lighting_control"]);
    expect(normalizeFunctionalSystems(["kitchen lighting"])).toEqual(["lighting_control"]);
  });

  it("prices 10 ft as one roll, two extrusions, a driver, connectors and a dimmer, with 5 h of electrician labor", async () => {
    const { selection } = await job({ functional_systems: ["linear lighting"], requested_changes: ["Add 10' of linear lighting in the kitchen"] });
    expect(quantities(selection)).toEqual({ linear_tape_light: 1, linear_extrusion: 2, linear_driver: 1, linear_connectors: 1, linear_dimmer: 1 });
    expect(selection.lines.every((l) => l.quantity_basis === "fixed")).toBe(true);
    expect(selection.labor_allowances).toEqual([expect.objectContaining({ key: "linear_lighting", hours: 5, feet: 10, labor_type: "LW Electrical  Labor" })]);
  });

  it("sizes 40 ft by the roll and adds 0.1 h a foot past 16 ft", async () => {
    const { selection } = await job({ functional_systems: ["linear lighting"], requested_changes: ["Install 40 ft of LED tape light under the kitchen cabinets"] });
    expect(quantities(selection)).toEqual({ linear_tape_light: 3, linear_extrusion: 7, linear_driver: 3, linear_connectors: 1, linear_dimmer: 1 });
    expect(selection.labor_allowances).toEqual([expect.objectContaining({ key: "linear_lighting", hours: 7.5, feet: 40 })]);
  });

  it("without a length, prices one 16 ft roll to verify", async () => {
    const { selection } = await job({ functional_systems: ["linear lighting"], requested_changes: ["Add linear lighting in the kitchen"] });
    expect(quantities(selection)).toEqual({ linear_tape_light: 1, linear_extrusion: 3, linear_driver: 1, linear_connectors: 1, linear_dimmer: 1 });
    expect(selection.lines.find((l) => l.role === "linear_tape_light")).toMatchObject({ quantity_basis: "minimum_to_verify", verify: "length of linear lighting, in feet" });
    expect(selection.labor_allowances).toEqual([expect.objectContaining({ key: "linear_lighting", hours: 5 })]);
  });

  it("joins a Cat6 job: each keeps its own labor, the electrician hours at the electrician rate", async () => {
    const o = {
      client: "Jeff German",
      functional_systems: ["structured wiring", "linear lighting"],
      requested_changes: ["Retrofit Cat6 cabling in an existing home for a WiFi access point", "Add 10' of linear lighting in the kitchen"],
    };
    const { proposal, validation, draft } = await built(o);
    expect(draft.labor?.labor_type).toBe("07LABOR1MAN");
    expect(proposal.labor_allowances).toEqual([expect.objectContaining({ key: "linear_lighting", hours: 5, price_per_hour_cents: 20500, price_cents: 102500 })]);
    expect(validation.findings.filter((f) => f.severity === "block")).toEqual([]);
    // Before the policy carries the electrician rate, the hours are a TBD allowance rather than mispriced.
    const old = await built(o, POLICY);
    expect(old.proposal.labor_allowances ?? []).toEqual([]);
    expect(old.proposal.allowances).toEqual(expect.arrayContaining([expect.objectContaining({ label: "Linear lighting installation (electrician) (5 hours)" })]));
  });

  it("alone, it builds and validates with no labor of its own", async () => {
    const { proposal, validation } = await built({ functional_systems: ["linear lighting"], requested_changes: ["Add 10' of linear lighting in the kitchen"] });
    expect(proposal.labor_allowances).toEqual([expect.objectContaining({ key: "linear_lighting", price_cents: 102500 })]);
    expect(validation.findings.filter((f) => f.severity === "block")).toEqual([]);
  });
});

// Zack's re-run after the 11/8 release (2026-11-09): Bennett's turntable allowance, Lewis's panel and Lewis's office Beam.
describe("Zack's re-run (2026-11-09)", () => {
  const none = { existing_equipment: { status: "none" as const, retained: [], removed_or_replaced: [] } };
  const livewire = (item: string, room: string | null, quantity = 1) => ({ item, room, quantity, supplied_by: "livewire" as const, existing: false });
  const existing = (item: string, room: string | null, quantity = 1) => ({ item, room, quantity, supplied_by: "customer" as const, existing: true });
  async function job(o: object) {
    const patterns = await loadPatterns();
    const { scope } = approvedScope({ ...none, existing_detectors: "not_provided", project_type: null, ...o });
    const pattern = selectPattern(scope.functional_systems, patterns)!;
    return { scope, pattern, selection: materialize(scope, pattern) };
  }
  const priced = (sel: ReturnType<typeof materialize>) => sel.lines.map((l) => `${l.role}:${l.record_id} × ${l.quantity}`);

  // run_de5d502b: "1 x New turntable player to play his LP records, include a $1,000 allowance".
  it("an allowance stated after its item is priced, not left as a question", async () => {
    const allowances = async (change: string) => (await job({ functional_systems: ["TV"], requested_changes: ["Living room: 65-inch Sony TV on the wall", change] })).selection.equipment_allowances;
    expect(await allowances("1 x New turntable player to play his LP records, include a $1,000 allowance")).toEqual([{ label: "Turntable player (allowance)", amount_cents: 100000 }]);
    expect(await allowances("Add a new turntable with a $1,000 allowance")).toEqual([{ label: "Turntable (allowance)", amount_cents: 100000 }]);
    // The ones that already worked still read the same way, once.
    expect(await allowances("Add a $1,000 placeholder for the turntable")).toEqual([{ label: "Turntable (allowance)", amount_cents: 100000 }]);
    expect(await allowances("Customer has a $20,000 budget for the whole project")).toBeUndefined();
  });

  // run_604ef411: a Concord 4 kept as the panel while Qolsys PowerG keypads and sensors were priced.
  it("a kept Concord 4 panel is replaced by the IQ Panel when new PowerG devices are priced", async () => {
    const lewis = {
      functional_systems: ["security", "alarm monitoring"],
      requested_changes: ["Add 3 door contacts", "Add 4 window contacts", "Add 2 motion sensors", "Add 2 keypads"],
      existing_equipment: { status: "described" as const, retained: ["Concord 4 panel"], removed_or_replaced: [] },
    };
    const { selection } = await job(lewis);
    expect(selection.lines.map((l) => l.role)).toContain("security_panel");
    expect(selection.to_verify).toEqual(expect.arrayContaining([expect.stringContaining("the existing Concord 4 panel is replaced")]));
    // A kept Qolsys IQ panel stays: the new sensors work with it.
    const kept = await job({ ...lewis, existing_equipment: { status: "described" as const, retained: ["Qolsys IQ Panel 4"], removed_or_replaced: [] } });
    expect(kept.selection.lines.map((l) => l.role)).not.toContain("security_panel");
    // Nothing new priced with it: the kept Concord stays, field-tested.
    const alone = await job({ functional_systems: ["alarm monitoring"], requested_changes: ["Monitor the existing Concord 4 panel"], existing_equipment: { status: "described" as const, retained: ["Concord 4 panel"], removed_or_replaced: [] } });
    expect(alone.selection.lines.map((l) => l.role)).not.toContain("security_panel");
  });

  // run_912cc317: an Arc Ultra in the living room and a Beam in the office priced as two Arc Ultras and two Arc mounts.
  it("a device list with an Arc Ultra and a Beam prices one of each, with each one's mount", async () => {
    const { pattern, selection } = await job({
      functional_systems: ["TV"],
      requested_changes: ["Living room: 65-inch Sony TV, Sonos Arc Ultra with a soundbar bracket", "Office: 43-inch TV and a Sonos Beam"],
      devices: [livewire("65-inch Sony TV", "living room"), livewire("Sonos Arc Ultra soundbar", "living room"), livewire("43-inch TV", "office"), livewire("Sonos Beam", "office")],
    });
    const soundbar = pattern.roles.find((r) => r.role === "soundbar")!;
    const mount = pattern.roles.find((r) => r.role === "soundbar_mount")!;
    const id = (r: typeof soundbar, word: string) => r.word_variants!.find((v) => v.words.includes(word))!.product_id;
    expect(priced(selection)).toEqual(
      expect.arrayContaining([
        `soundbar:${id(soundbar, "arc ultra")} × 1`,
        `soundbar:${id(soundbar, "beam")} × 1`,
        `soundbar_mount:${id(mount, "arc ultra")} × 1`,
        `soundbar_mount:${id(mount, "beam")} × 1`,
      ]),
    );
    // One soundbar named twice in the list is still one model.
    const two = await job({
      functional_systems: ["TV"],
      requested_changes: ["Living room and den: 65-inch Sony TVs, each with a Sonos Arc Ultra"],
      devices: [livewire("65-inch Sony TV", "living room"), livewire("Sonos Arc Ultra", "living room"), livewire("65-inch Sony TV", "den"), livewire("Sonos Arc Ultra", "den"), existing("old soundbar", "basement")],
    });
    expect(priced(two.selection).filter((l) => l.startsWith("soundbar:"))).toEqual([`soundbar:${id(soundbar, "arc ultra")} × 2`]);
  });
});

// Henry, 2026-11-10, from Marshall's Morales quote (D-Tools #32610): the SunBrite ART2-L is the outdoor articulating
// mount, and every wall-mounted TV gets a WattBox WB-200-2.
describe("outdoor articulating mount and a WattBox per TV (Henry, 2026-11-10)", () => {
  const none = { existing_equipment: { status: "none" as const, retained: [], removed_or_replaced: [] } };
  const quantities = (sel: ReturnType<typeof materialize>) => Object.fromEntries(sel.lines.map((l) => [l.role, l.quantity]));
  async function job(o: object) {
    const patterns = await loadPatterns();
    const { scope } = approvedScope({ ...none, existing_detectors: "not_provided", ...o });
    const pattern = selectPattern(scope.functional_systems, patterns)!;
    return { scope, pattern, selection: materialize(scope, pattern) };
  }
  const mount = async (inches: number) =>
    (await job({ functional_systems: ["outdoor TV"], requested_changes: [`Mount the customer's ${inches}-inch outdoor TV on the patio on an articulating mount`] })).selection.lines.find(
      (l) => l.role === "tv_mount_articulating",
    )!.record_id;

  it("an outdoor TV goes on the SunBrite ART2-L, the ART2-XL past 75 inches, and the Sanus only past 80", async () => {
    expect(await mount(55)).toBe("e06d2894-e654-4e27-b55a-447dd33de949");
    expect(await mount(75)).toBe("e06d2894-e654-4e27-b55a-447dd33de949");
    expect(await mount(80)).toBe("5b8f507a-f2bf-4506-8cd7-fb95138d0870");
    expect(await mount(85)).toBe("5e126131-73ba-4869-a490-941cee78cd26");
  });

  it("each wall-mounted TV, ours or the customer's, gets a WattBox WB-200-2", async () => {
    const { selection } = await job({
      functional_systems: ["TV"],
      requested_changes: ["Mount the customer's 65-inch TV in the family room", "Mount the customer's 55-inch TV in the bedroom on an articulating mount"],
    });
    const q = quantities(selection);
    expect((q.tv_mount ?? 0) + (q.tv_mount_articulating ?? 0)).toBe(2);
    expect(q.tv_power_protection).toBe(2);
    expect(selection.lines.find((l) => l.role === "tv_power_protection")!.record_id).toBe(WATTBOX_WB_200_2);
  });
});

// Dillon's Gayatri job (2026-11-11): a theater with a projector and a second-floor TV priced 8 Sonos Subs, 4 Arc Ultras
// with their mounts and 2 Sonos Ports, and dropped the projector, screen and receiver without a word.
describe("Dillon's Gayatri job (2026-11-11)", () => {
  const none = { existing_equipment: { status: "none" as const, retained: [], removed_or_replaced: [] } };
  const lw = (item: string, room: string | null, quantity = 1) => ({ item, room, quantity, supplied_by: "livewire" as const, existing: false });
  async function job(o: object) {
    const patterns = await loadPatterns();
    const { scope } = approvedScope({ ...none, existing_detectors: "not_provided", project_type: null, ...o });
    const pattern = selectPattern(scope.functional_systems, patterns)!;
    return { scope, pattern, selection: materialize(scope, pattern) };
  }
  const gayatri = {
      client: "Gayatri",
      functional_systems: ["home theater", "projection", "surround sound", "Sonos", "TV", "soundbar", "lighting", "electrical"],
      requested_changes: [
        "Theater: acoustically transparent screen, approximately 130-inch, fixed-frame, wall-mounted",
        "Theater: projector for the 130-inch screen at a 225-inch throw distance, target equipment budget approximately $2,500",
        "Theater: projector mount/hardware allowance",
        "Theater: 3 front in-wall speakers (left, center, right)",
        "Theater: 2 in-ceiling surround speakers",
        "Theater: powered subwoofer, 10- or 12-inch driver",
        "Theater: AV receiver for the 5.1 system, Sony considered",
        "Theater: Sonos Port to integrate the theater receiver into Sonos",
        "Theater: surge protector",
        "Wall sconces 6-7, client-supplied",
        "Electrical boxes, wiring and materials for sconces and TV power",
        "Switches or compatible dimmers",
        "Relocate or add power behind the second-floor TV",
        "Second floor: 45-inch TV",
        "Second floor: TV mount",
        "Second floor: Sonos soundbar",
        "Second floor: soundbar mounting hardware",
        "Second floor: surge protector",
        "Second floor: HDMI cables and cable-management materials for gaming and streaming",
      ],
      requested_quantities: [
        { item: "acoustically transparent screen", quantity: 1 }, { item: "projector", quantity: 1 }, { item: "front in-wall speakers", quantity: 3 },
        { item: "in-ceiling surround speakers", quantity: 2 }, { item: "powered subwoofer", quantity: 1 }, { item: "AV receiver", quantity: 1 },
        { item: "Sonos Port", quantity: 1 }, { item: "surge protector", quantity: 2 }, { item: "wall sconces", quantity: 7 },
        { item: "television", quantity: 1 }, { item: "TV mount", quantity: 1 }, { item: "Sonos soundbar", quantity: 1 }, { item: "soundbar mounting hardware", quantity: 1 },
      ],
      devices: [
        lw("acoustically transparent screen 130-inch", "Theater"), lw("projector", "Theater"), lw("projector mount", "Theater"),
        lw("front in-wall speakers", "Theater", 3), lw("in-ceiling surround speakers", "Theater", 2), lw("powered subwoofer", "Theater"),
        lw("Sony AV receiver", "Theater"), lw("Sonos Port", "Theater"), lw("surge protector", "Theater"),
        { item: "wall sconces", room: null, quantity: 7, supplied_by: "customer" as const, existing: false },
        lw("45-inch TV", "Second floor"), lw("TV mount", "Second floor"), lw("Sonos soundbar", "Second floor"), lw("soundbar mounting hardware", "Second floor"),
        lw("surge protector", "Second floor"), lw("HDMI cables", "Second floor"),
      ],
  };

  it("counts each device by what it is, not the room it's in or the system it belongs to", async () => {
    const { selection } = await job(gayatri);
    const q = Object.fromEntries(selection.lines.map((l) => [l.role, l.quantity]));
    // "projector (Theater)" is no subwoofer; "in-ceiling surround speakers" are no soundbars; an AV receiver is no Sonos Port or TV.
    // The second floor keeps its TV, mount, soundbar and soundbar mount.
    expect(q).toMatchObject({ soundbar: 1, soundbar_mount: 1, television: 1, tv_mount: 1 });
    // Two surge protectors asked for: the theater's and the TV's.
    expect(q.tv_power_protection).toBe(2);
  });

  // Henry, 2026-11-13: Livewire's theater package from its accepted D-Tools quotes, a rep's target budget as an allowance,
  // a $2,500 screen allowance, and plain Lutron dimmers unless smart control or Control4 is asked for.
  it("prices the theater package: receiver, in-wall LCR, in-ceiling surrounds, Klipsch sub, projector mount and Sonos Port", async () => {
    const { scope, selection } = await job(gayatri);
    expect(scope.functional_systems).toContain("home_theater");
    // The theater's Port joins its receiver to Sonos: no whole-home audio is asked for.
    expect(scope.functional_systems).not.toContain("whole_home_audio");
    const q = Object.fromEntries(selection.lines.map((l) => [l.role, l.quantity]));
    expect(q).toMatchObject({ av_receiver: 1, front_speakers: 3, surround_speakers: 2, theater_subwoofer: 1, projector_mount: 1, theater_sonos_port: 1 });
    // The theater's Klipsch sub, not a Sonos Sub; its in-wall fronts, not in-ceiling ones.
    expect(q).not.toHaveProperty("subwoofer");
    expect(q).not.toHaveProperty("front_speakers_ceiling");
    expect(q).not.toHaveProperty("streaming_port");
  });

  it("prices the projector at Dillon's target budget and the screen as a $2,500 allowance, with nothing left to price", async () => {
    const { selection } = await job(gayatri);
    expect(selection.equipment_allowances).toEqual([
      { label: "Projector (allowance)", amount_cents: 250000 },
      { label: "Projection screen (allowance)", amount_cents: 250000 },
    ]);
    // The allowance is the projector: the standard Sony is not priced too.
    expect(selection.lines.map((l) => l.role)).not.toContain("projector");
    expect(selection.to_verify.some((v) => /^Requested product/.test(v))).toBe(false);
  });

  it("prices the sconces' dimmers as plain Lutron dimmers, with no RadioRA processor", async () => {
    const { selection } = await job(gayatri);
    const dimmers = selection.lines.find((l) => l.role === "smart_dimmer")!;
    expect(dimmers.record_id).toBe("4dad2907-ef73-4676-bfb2-b08f0bccd2cd");
    expect(selection.lines.map((l) => l.role)).not.toContain("lighting_processor");
  });
});

// Henry's standards from Livewire's accepted D-Tools quotes (2026-11-13): the theater package, a rep's target budget as an
// allowance, a $2,500 screen allowance, and plain Lutron dimmers unless Control4 or smart control is asked for.
describe("Henry's theater, allowance and dimmer standards (2026-11-13)", () => {
  const none = { existing_equipment: { status: "none" as const, retained: [], removed_or_replaced: [] } };
  const quantities = (sel: ReturnType<typeof materialize>) => Object.fromEntries(sel.lines.map((l) => [l.role, l.quantity]));
  async function job(o: object) {
    const patterns = await loadPatterns();
    const { scope } = approvedScope({ ...none, existing_detectors: "not_provided", project_type: null, ...o });
    const pattern = selectPattern(scope.functional_systems, patterns)!;
    return { scope, pattern, selection: materialize(scope, pattern) };
  }

  it("a theater with in-ceiling LCR prices the in-ceiling fronts, the projector, its mount and the screen allowance, and no TV", async () => {
    const { scope, selection } = await job({
      functional_systems: ["home theater", "surround sound"],
      requested_changes: ["Basement theater: 7.1 system with in-ceiling LCR speakers", "Basement theater: 4 in-ceiling surround speakers", "Basement theater: projector and a 120-inch projection screen", "Basement theater: new AV receiver"],
      requested_quantities: [{ item: "in-ceiling surround speakers", quantity: 4 }],
    });
    expect(scope.functional_systems).toEqual(expect.arrayContaining(["home_theater"]));
    expect(scope.functional_systems).not.toContain("audio_video");
    expect(scope.functional_systems).not.toContain("whole_home_audio");
    expect(quantities(selection)).toEqual(
      expect.objectContaining({ av_receiver: 1, front_speakers_ceiling: 3, surround_speakers: 4, theater_subwoofer: 1, projector: 1, projector_mount: 1 }),
    );
    expect(quantities(selection)).not.toHaveProperty("front_speakers");
    expect(quantities(selection)).not.toHaveProperty("theater_sonos_port");
    expect(selection.equipment_allowances).toEqual([{ label: "Projection screen (allowance)", amount_cents: 250000 }]);
  });

  it("Oscar Durante: the receiver and Klipsch sub on his TV, with his four in-ceiling speakers kept and no Sonos Sub", async () => {
    const { scope, selection } = await job({
      functional_systems: ["TV", "home theater", "surround sound"],
      existing_equipment: { status: "described", retained: ["four existing in-ceiling speakers", "completed prewiring"], removed_or_replaced: ["Sonos Sub Gen 4"] },
      requested_changes: [
        "Change the Sony TV to a 100-inch Sony BRAVIA 7, quantity 1",
        "Remove the Sonos Sub Gen 4 and replace it with 1 Klipsch powered subwoofer",
        "Add 1 Sony STR-AZ3000ES A/V receiver",
        "Include 1 WattBox surge protector",
        "Use the four existing in-ceiling speakers and completed prewiring",
      ],
      requested_quantities: [{ item: "Sony BRAVIA 7 100-inch TV", quantity: 1 }, { item: "Klipsch powered subwoofer", quantity: 1 }, { item: "Sony STR-AZ3000ES A/V receiver", quantity: 1 }],
    });
    expect(scope.functional_systems).toContain("home_theater");
    const q = quantities(selection);
    expect(q).toMatchObject({ av_receiver: 1, theater_subwoofer: 1, television: 1 });
    // His own speakers stay; the Sonos Sub he's removing isn't priced back.
    for (const r of ["front_speakers", "front_speakers_ceiling", "surround_speakers", "subwoofer"]) expect(q).not.toHaveProperty(r);
  });

  it("Danny Lewis: rewiring his existing 5.1 system sells no theater", async () => {
    const { scope } = await job({
      functional_systems: ["TV", "home theater"],
      existing_equipment: { status: "described", retained: ["55-inch Sony TV", "Yamaha receiver", "Klipsch speakers and one subwoofer"], removed_or_replaced: [] },
      requested_changes: ["Remove and reinstall the existing TV", "Supply and install new speaker wiring for all five speakers", "Reconnect and test the existing 5.1 system", "Reconnect the TV, Yamaha receiver, speakers and subwoofer"],
    });
    expect(scope.functional_systems).not.toContain("home_theater");
  });

  it("a rep's target budget for the receiver prices it as an allowance instead of the standard", async () => {
    const { selection } = await job({
      functional_systems: ["home theater"],
      requested_changes: ["Media room: 5.1 system", "Media room: target budget of $3,000 for the AV receiver"],
    });
    expect(selection.equipment_allowances).toEqual([{ label: "AV receiver (allowance)", amount_cents: 300000 }]);
    expect(selection.lines.map((l) => l.role)).not.toContain("av_receiver");
    expect(quantities(selection)).toMatchObject({ front_speakers: 3, surround_speakers: 2, theater_subwoofer: 1 });
  });

  it("a target budget after \"with\" is the device's allowance, and a projector ceiling mount is the projector mount", async () => {
    // Staging smoke, 2026-11-13: "a projector with a target equipment budget of about $2,500" priced the standard projector.
    const { selection } = await job({
      functional_systems: ["home theater"],
      requested_changes: ["Basement theater: projector with a target equipment budget of about $2,500", "Basement theater: projector ceiling mount"],
    });
    expect(selection.equipment_allowances).toEqual([{ label: "Projector (allowance)", amount_cents: 250000 }]);
    expect(selection.lines.map((l) => l.role)).not.toContain("projector");
    expect(quantities(selection)).toMatchObject({ projector_mount: 1 });
    expect(selection.to_verify.some((v) => /^Requested product/.test(v))).toBe(false);
  });

  it("a device's target budget in the other ways reps write it is that device's allowance", async () => {
    // Staging smoke, 2026-11-13 (second run): the projector's target still priced the standard projector.
    for (const change of [
      "Projector: target equipment budget of about $2,500",
      "Projector (target budget ~$2,500)",
      "Projector - target budget approximately $2,500",
      "The projector alone has a target equipment budget of about $2,500",
      "Add a projector with a $2,500 target budget",
      "Projector, $2,500 target",
    ]) {
      const { selection } = await job({ functional_systems: ["home theater"], requested_changes: ["Basement theater: 5.1 system", change] });
      expect(selection.equipment_allowances, change).toEqual([{ label: "Projector (allowance)", amount_cents: 250000 }]);
      expect(selection.lines.map((l) => l.role), change).not.toContain("projector");
    }
  });

  it("a budget for the whole job is no allowance", async () => {
    const { selection } = await job({ functional_systems: ["home theater"], requested_changes: ["Media room: 5.1 system, budget around $20,000"] });
    expect(selection.equipment_allowances).toBeUndefined();
    expect(selection.lines.map((l) => l.role)).toContain("av_receiver");
  });

  it("dimmers are plain Lutron by default, Control4 when Control4 is mentioned, RadioRA 3 with its processor for smart control", async () => {
    const dimmers = async (changes: string[], systems = ["lighting"]) => (await job({ functional_systems: systems, requested_changes: changes, requested_quantities: [{ item: "dimmers", quantity: 8 }] })).selection;
    const plain = await dimmers(["Replace 8 light switches with dimmers"]);
    expect(plain.lines.find((l) => l.role === "smart_dimmer")).toMatchObject({ record_id: "4dad2907-ef73-4676-bfb2-b08f0bccd2cd", quantity: 8 });
    expect(plain.lines.map((l) => l.role)).not.toContain("lighting_processor");
    const c4 = await dimmers(["Replace 8 light switches with Control4 dimmers"]);
    expect(c4.lines.find((l) => l.role === "smart_dimmer")).toMatchObject({ record_id: "dca9e13e-8799-438f-ad4e-88863586714f", quantity: 8 });
    expect(c4.lines.map((l) => l.role)).not.toContain("lighting_processor");
    const smart = await dimmers(["Replace 8 light switches with smart dimmers controlled from the app"]);
    expect(smart.lines.find((l) => l.role === "smart_dimmer")).toMatchObject({ record_id: "4c30dde8-aebb-48ed-b663-656fcb3ab1c3", quantity: 8 });
    expect(smart.lines.map((l) => l.role)).toContain("lighting_processor");
  });
});

// Henry's Kashouty job (2026-11-12): a family room Arc and Apple TV, a new master bedroom TV on an arm/tilt mount, and a
// basic 3-door 2-motion security system. Every change read "Add …", so it priced as an add-on: the contacts and motions
// without a panel, no WattBox, a tilt mount for the arm mount, and the mount and soundbar still listed to verify.
describe("Henry's Kashouty job (2026-11-12)", () => {
  const none = { existing_equipment: { status: "none" as const, retained: [], removed_or_replaced: [] } };
  const quantities = (sel: ReturnType<typeof materialize>) => Object.fromEntries(sel.lines.map((l) => [l.role, l.quantity]));
  async function job(o: object) {
    const patterns = await loadPatterns();
    const { scope, scopeHash, receiptId } = approvedScope({ ...none, existing_detectors: "not_provided", project_type: null, ...o });
    const pattern = selectPattern(scope.functional_systems, patterns)!;
    return { scope, scopeHash, receiptId, pattern, selection: materialize(scope, pattern) };
  }
  async function built(o: object) {
    const { scope, scopeHash, receiptId, pattern, selection } = await job(o);
    const catalog = Object.fromEntries(
      patternRecordIds(pattern).map((id, i) => [
        id,
        id === pattern.parts!.product_id ? product(id, "Livewire", "PARTS", 1, 0.01, { laborItems: [] }) : product(id, "TestCo", `DEV-${i}`, 300, 150, { laborItems: [] }),
      ]),
    );
    const { admitted } = await admitAll(pattern, catalog);
    const result = compile(selection, admitted, pattern);
    if (!result.ok) throw new Error(result.errors.join("\n"));
    return { selection, proposal: bind(result.draft, { runId: "run_test", receiptId, approvalId: "ap_1", scopeHash, scope, policy: POLICY, releaseId: "rel" }) };
  }
  const kashouty = {
    client: "Jonathan Kashouty",
    functional_systems: ["TV", "soundbar", "streaming", "security system"],
    requested_changes: [
      "Add a Sonos Arc to the existing family room TV",
      "Add an Apple TV in the family room",
      "Add a basic security system with 3 door contacts and 2 motion sensors",
      "Add an arm/tilt mount in the master bedroom",
      "Add a new 60-inch Sony micro LED TV in the master bedroom",
      "Add a Sonos Arc in the master bedroom",
      "Add an Apple TV in the master bedroom",
    ],
    requested_quantities: [{ item: "Sonos Arc", quantity: 2 }, { item: "Apple TV", quantity: 2 }, { item: "door contacts", quantity: 3 }, { item: "motion sensors", quantity: 2 }],
    unresolved_questions: ["Requested product: Arm/tilt mount", "Requested product: soundbar for master bedroom"],
  };

  it("prices the security system whole, the arm mount as articulating, and a WattBox with the new TV", async () => {
    const { selection } = await job(kashouty);
    expect(selection.add_on).toBe(false);
    expect(quantities(selection)).toMatchObject({
      security_panel: 1, door_window_contact: 3, motion_detector: 2,
      tv_mount_articulating: 1, television: 1, soundbar: 2, soundbar_mount: 2, streamer: 2, tv_power_protection: 1,
    });
    expect(selection.lines.some((l) => l.role === "tv_mount")).toBe(false);
  });

  it("leaves no generic requested product open once a priced line is that device", async () => {
    const { proposal } = await built(kashouty);
    expect(proposal.remaining_verification.filter((v) => /^Requested product/.test(v))).toEqual([]);
  });

  it("prices a basic security system as 3 door contacts and 2 motions, and a TV solution as a TV", async () => {
    const { selection } = await job({ functional_systems: ["TV", "security system"], requested_changes: ["TV solution for the master bedroom", "Basic security system"] });
    expect(quantities(selection)).toMatchObject({ security_panel: 1, door_window_contact: 3, motion_detector: 2, television: 1, tv_mount: 1, tv_power_protection: 1 });
    // Counts the request states win over the package's.
    const four = await job({ functional_systems: ["security system"], requested_changes: ["Basic security system with 4 door contacts"], requested_quantities: [{ item: "door contacts", quantity: 4 }] });
    expect(quantities(four.selection)).toMatchObject({ door_window_contact: 4, motion_detector: 2 });
  });

  it("keeps the WattBox with a TV mount an add-on prices", async () => {
    const { selection } = await job({ functional_systems: ["TV"], requested_changes: ["Add a tilt mount for the customer's TV in the den"] });
    expect(selection.add_on).toBe(true);
    expect(quantities(selection)).toMatchObject({ tv_mount: 1, tv_power_protection: 1 });
  });
});


// Weekly learn pass, 2026-11-16: Dillon's Gayatri Choudhary job (run_44a7eade6dd148f6bc0f2c917370bc16 and its 15
// revisions, 2026-11-13) showed no total on any version and priced 2 Sanus mounts for 1 TV and the client's back
// speakers as Klipsch surrounds; Dillon's Danny Lewis job (run_bf641b680c4c4c8792217318f6b81537, 2026-11-11) priced a
// Sonos Sub on top of his own subwoofer.
describe("learn pass (2026-11-16): Gayatri Choudhary and Danny Lewis", () => {
  const none = { existing_equipment: { status: "none" as const, retained: [], removed_or_replaced: [] } };
  const lw = (item: string, room: string | null, quantity = 1) => ({ item, room, quantity, supplied_by: "livewire" as const, existing: false });
  const cust = (item: string, room: string | null, quantity = 1) => ({ item, room, quantity, supplied_by: "customer" as const, existing: false });
  const quantities = (sel: ReturnType<typeof materialize>) => Object.fromEntries(sel.lines.map((l) => [l.role, l.quantity]));
  async function job(o: object) {
    const patterns = await loadPatterns();
    const { scope } = approvedScope({ ...none, existing_detectors: "not_provided", project_type: null, ...o });
    const pattern = selectPattern(scope.functional_systems, patterns)!;
    return { scope, pattern, selection: materialize(scope, pattern) };
  }
  const gayatri = {
    client: "Gayatri Choudhary",
    functional_systems: ["home theater", "projection", "surround sound", "Sonos", "TV", "soundbar", "surge protection"],
    requested_changes: [
      "Theater: 130-inch acoustically transparent, fixed-frame, wall-mounted screen",
      "Theater: projector for the 130-inch screen at a 225-inch throw distance, target equipment budget approximately $2,500",
      "Theater: projector mount is supplied",
      "Theater: supplied front in-wall speakers: front left, center and right, also back left and right",
      "Theater: powered subwoofer, 10- or 12-inch driver",
      "Theater: AV receiver Sony 3000",
      "Theater: Sonos Port to integrate the theater receiver into Sonos",
      "Theater: surge protector WattBox 300",
      "Second-floor TV and gaming area: relocate power behind the second-floor TV",
      "Second floor: 45-inch Sony Bravia TV",
      "Second-floor TV and gaming area: fixed TV mount",
      "Second floor: Sonos Arc soundbar",
      "Second floor: soundbar mounting hardware if mounted beneath the TV",
      "Second floor: surge protector for TV and associated equipment",
    ],
    requested_quantities: [
      { item: "screen", quantity: 1 }, { item: "projector", quantity: 1 }, { item: "powered subwoofer", quantity: 1 }, { item: "AV receiver", quantity: 1 },
      { item: "Sonos Port", quantity: 1 }, { item: "surge protector", quantity: 2 }, { item: "television", quantity: 1 }, { item: "TV mount", quantity: 1 },
      { item: "Sonos soundbar", quantity: 1 }, { item: "soundbar mounting hardware", quantity: 1 },
    ],
    devices: [
      lw("130-inch acoustically transparent screen", "Theater"), lw("projector", "Theater"), cust("projector mount", "Theater"),
      cust("front in-wall speakers", "Theater", 3), cust("back left and right speakers", "Theater", 2),
      lw("powered subwoofer", "Theater"), lw("Sony 3000 AV receiver", "Theater"), lw("Sonos Port", "Theater"), lw("WattBox 300 surge protector", "Theater"),
      lw("Sony Bravia 45-inch TV", "Second floor"), lw("fixed TV mount", "Second-floor TV and gaming area"), lw("Sonos Arc", "Second floor"),
      lw("soundbar mounting hardware", "Second floor"), lw("surge protector", "Second floor"),
    ],
  };

  it("\"surge protection\" and \"projection\" listed as systems are the TV's and theater's gear, not uncovered systems", async () => {
    const { scope, selection } = await job(gayatri);
    expect(scope.functional_systems).not.toContain("surge protection");
    expect(scope.functional_systems).not.toContain("projection");
    expect(selection.requirements.filter((r) => r.classification === "unresolved")).toEqual([]);
    // Without a TV, theater or network they are still escalated, as before.
    const alone = approvedScope({ ...none, existing_detectors: "not_provided", project_type: null, functional_systems: ["lighting", "surge protection"], requested_changes: ["Whole-house surge protection"] });
    expect(alone.scope.functional_systems).toContain("surge protection");
  });

  it("prices 1 TV mount for 1 TV: the soundbar's mounting hardware is not a TV mount", async () => {
    const { selection } = await job(gayatri);
    expect(quantities(selection)).toMatchObject({ television: 1, tv_mount: 1, soundbar: 1, soundbar_mount: 1 });
  });

  it("a TV mount listed under a longer name for the TV's room is that TV's mount", async () => {
    const { selection } = await job({
      functional_systems: ["TV"],
      requested_changes: ["Second floor: 45-inch Sony Bravia TV", "Second-floor TV and gaming area: fixed TV mount"],
      requested_quantities: [{ item: "TV mount", quantity: 1 }],
      devices: [lw("Sony Bravia 45-inch TV", "Second floor"), lw("fixed TV mount", "Second-floor TV and gaming area")],
    });
    expect(quantities(selection)).toMatchObject({ television: 1, tv_mount: 1 });
    // A TV in a room no mount names still gets its own.
    const two = await job({
      functional_systems: ["TV"],
      requested_changes: ["Second floor: 45-inch Sony Bravia TV", "Basement: 65-inch Sony Bravia TV", "Second-floor TV and gaming area: fixed TV mount"],
      devices: [lw("Sony Bravia 45-inch TV", "Second floor"), lw("Sony Bravia 65-inch TV", "Basement"), lw("fixed TV mount", "Second-floor TV and gaming area")],
    });
    expect(quantities(two.selection).tv_mount).toBe(2);
  });

  it("the client's back left and right speakers are surrounds they supply: installed, not priced", async () => {
    const { selection } = await job(gayatri);
    const q = quantities(selection);
    expect(q).not.toHaveProperty("surround_speakers");
    expect(q).not.toHaveProperty("front_speakers");
    expect(q).toMatchObject({ av_receiver: 1, theater_subwoofer: 1, theater_sonos_port: 1 });
    // One entry for the whole set supplies the surrounds it names too.
    const one = await job({
      functional_systems: ["home theater"],
      requested_changes: ["Theater: AV receiver", "Theater: powered subwoofer", "Theater: supplied front in-wall speakers, also back left and right"],
      devices: [cust("front in-wall speakers left, center, right and back left and right", "Theater", 5), lw("AV receiver", "Theater")],
    });
    expect(quantities(one.selection)).not.toHaveProperty("surround_speakers");
    expect(quantities(one.selection)).not.toHaveProperty("front_speakers");
  });

  it("Danny Lewis: the subwoofer he keeps is not priced again", async () => {
    const { selection } = await job({
      functional_systems: ["TV", "home theater", "surround sound", "surge protection"],
      existing_equipment: {
        status: "described",
        retained: ["55-inch Sony TV", "Yamaha receiver", "Klipsch speakers and one subwoofer", "Comcast/Xfinity cable box", "over-the-air antenna"],
        removed_or_replaced: ["existing speaker wiring and HDMI cables", "existing surge protector"],
      },
      requested_changes: [
        "Remove and reinstall the existing TV to access wiring",
        "Remove the existing speaker wiring and HDMI cables",
        "Supply and install new wiring for all five speakers and replacement HDMI",
        "Replace the existing surge protector with one large WattBox",
        "Reconnect the TV, Yamaha receiver, speakers, subwoofer, cable box and existing antenna",
        "Test audio and video operation",
      ],
    });
    const q = quantities(selection);
    expect(q).not.toHaveProperty("subwoofer");
    expect(q).not.toHaveProperty("theater_subwoofer");
    expect(q).toHaveProperty("tv_power_protection");
  });

  it("Danny Lewis: a count worded as his kept TV (\"55-inch Sony TV\" × 1) prices no new TV", async () => {
    const { selection } = await job({
      functional_systems: ["TV", "home theater", "surround sound", "surge protection"],
      existing_equipment: {
        status: "described",
        retained: ["55-inch Sony TV", "Yamaha receiver", "Klipsch speakers and one subwoofer", "Comcast/Xfinity cable box", "over-the-air antenna"],
        removed_or_replaced: ["existing speaker wiring and HDMI cables", "existing surge protector"],
      },
      requested_changes: [
        "Remove and reinstall the existing TV to access wiring",
        "Supply and install new wiring for all five speakers and replacement HDMI #2",
        "Replace the existing surge protector with one large WattBox; final model to be confirmed",
        "Reconnect the TV, Yamaha receiver, speakers, subwoofer, cable box, and existing antenna",
      ],
      requested_quantities: [{ item: "55-inch Sony TV", quantity: 1 }, { item: "WattBox", quantity: 1 }],
    });
    const q = quantities(selection);
    expect(q).not.toHaveProperty("television");
    expect(q).toHaveProperty("tv_power_protection");
    // A new TV the rep asks for beside a kept one is still priced.
    const both = await job({
      functional_systems: ["TV"],
      existing_equipment: { status: "described", retained: ["55-inch Sony TV"], removed_or_replaced: [] },
      requested_changes: ["Keep the 55-inch Sony TV in the den", "Add a new 65-inch Sony TV in the bedroom"],
      requested_quantities: [{ item: "65-inch Sony TV", quantity: 1 }],
    });
    expect(quantities(both.selection).television).toBe(1);
  });

  // Henry, 2026-11-16 (1a): moving a speaker the client supplies or keeps is 1 hour of labor per speaker.
  it("labor to move a supplied speaker is a speaker relocation allowance, 1 hour per speaker", async () => {
    const allowance = async (change: string) =>
      (await job({ functional_systems: ["home theater"], requested_changes: ["Theater: AV receiver", change] })).selection.labor_allowances?.find((a) => a.key === "speaker_relocation");
    expect(await allowance("Add labor to move the supplied center channel speaker up 14 inches")).toMatchObject({ hours: 1 });
    expect(await allowance("Relocate the 2 existing surround speakers to the back wall")).toMatchObject({ hours: 2, quantity: 2 });
    expect(await allowance("Move both rear speakers behind the couch")).toMatchObject({ hours: 2, quantity: 2 });
    // New speakers and speaker wiring are not a relocation.
    expect(await allowance("Add 6 in-ceiling speakers on the lower level")).toBeUndefined();
    expect(await allowance("Remove the existing speaker wiring and run new speaker wire")).toBeUndefined();
  });
});

// Henry's HomeWorks standard (2026-11-16, decision 2b), from Livewire's accepted D-Tools HomeWorks quotes. Morgan's Roger
// Jones job (run_3645b2c32da84affb5b053cb894d9838) asked for HomeWorks with 8 Palladiom keypads and 3 Palladiom wired shades
// and priced RA3, Sunnata and battery Triathlon shades.
describe("Henry's HomeWorks standard (2026-11-16)", () => {
  const none = { existing_equipment: { status: "none" as const, retained: [], removed_or_replaced: [] } };
  const records = (sel: ReturnType<typeof materialize>) => Object.fromEntries(sel.lines.map((l) => [l.role, { record_id: l.record_id, quantity: l.quantity }]));
  async function job(o: object) {
    const patterns = await loadPatterns();
    const { scope } = approvedScope({ ...none, existing_detectors: "not_provided", project_type: null, ...o });
    const pattern = selectPattern(scope.functional_systems, patterns)!;
    return { scope, pattern, selection: materialize(scope, pattern) };
  }
  const HQP7 = "600eacda-2e76-4617-a51c-b9acdbfe621e";
  const roger = {
    client: "Roger Jones",
    functional_systems: ["lighting control", "motorized shades"],
    requested_changes: ["Lutron HomeWorks lighting control system", "8 Palladiom keypads", "3 Palladiom wired shades"],
    requested_quantities: [{ item: "Palladiom keypads", quantity: 8 }, { item: "Palladiom wired shades", quantity: 3 }],
  };

  it("Roger Jones: a HomeWorks processor, PoE injector, HomeWorks dimmers and QS power, no RA3 or Sunnata RF", async () => {
    const { selection } = await job(roger);
    const r = records(selection);
    expect(r.lighting_processor).toEqual({ record_id: HQP7, quantity: 1 });
    expect(r.homeworks_poe_injector).toEqual({ record_id: "e900de5e-27cf-406a-9b48-c7f46390ca94", quantity: 1 });
    expect(r.smart_dimmer!.record_id).toBe("eb16a320-7a52-4f44-a30b-d6278547a059");
    expect(r.homeworks_qs_power!.record_id).toBe("b7731603-a016-4ab5-8b77-4ab7f52c6033");
    expect(r.homeworks_enclosure!.record_id).toBe("36460a59-a103-4c20-ac8e-9048e872a1b8");
    const ids = selection.lines.map((l) => l.record_id);
    for (const ra3 of ["620daa43-9ffe-47a0-abfb-9d050b77f4d5", "4c30dde8-aebb-48ed-b663-656fcb3ab1c3", "a06da045-6a77-4aba-b494-711061e755b5"]) expect(ids).not.toContain(ra3);
    expect(selection.labor?.extras).toContain("homeworks_programming");
  });

  it("Roger Jones: Palladiom keypads are listed to price with 1 hour each, and the rep is told it's a Lutron custom quote", async () => {
    const { selection } = await job(roger);
    expect(selection.lines.map((l) => l.role)).not.toContain("scene_keypad");
    expect(selection.to_verify).toContain("Requested product: Lutron Palladiom or Alisse keypad (no Livewire standard; priced in the final proposal)");
    expect(selection.to_verify.some((v) => /^HomeWorks: priced with one processor .*custom quote/.test(v))).toBe(true);
    expect(selection.labor_allowances?.find((a) => a.key === "palladiom_keypads")).toMatchObject({ hours: 8, quantity: 8 });
  });

  it("Roger Jones: wired shades are $4,476 allowances with 3 hours each and a power supply each, not battery shades", async () => {
    const { selection } = await job(roger);
    expect(selection.equipment_allowances).toEqual([{ label: "Wired motorized shade (allowance, 3 × $4,476)", amount_cents: 1342800 }]);
    const r = records(selection);
    expect(r.shade_power_supply).toEqual({ record_id: "3808f945-7aa7-451d-9b6e-a8e47c85042f", quantity: 3 });
    expect(r).not.toHaveProperty("shade_power_panel");
    expect(r).not.toHaveProperty("battery_shade");
    expect(r).not.toHaveProperty("shade_batteries");
    expect(selection.labor_allowances?.find((a) => a.key === "wired_shade_install")).toMatchObject({ hours: 9, quantity: 3 });
  });

  it("more than 4 wired shades go on 10-shade panels instead of a supply each", async () => {
    const { selection } = await job({ functional_systems: ["motorized shades"], requested_changes: ["12 wired shades in the great room"] });
    const r = records(selection);
    expect(r.shade_power_panel).toEqual({ record_id: "e9710332-96f0-4899-b097-f77e112fd951", quantity: 2 });
    expect(r).not.toHaveProperty("shade_power_supply");
    expect(selection.equipment_allowances).toEqual([{ label: "Wired motorized shade (allowance, 12 × $4,476)", amount_cents: 5371200 }]);
  });

  it("a HomeWorks job without wired keypads prices the HomeWorks Sunnata keypad and no QS power", async () => {
    const { selection } = await job({ functional_systems: ["lighting"], requested_changes: ["HomeWorks QSX lighting with 10 dimmers and 3 keypads"], requested_quantities: [{ item: "dimmers", quantity: 10 }, { item: "keypads", quantity: 3 }] });
    const r = records(selection);
    expect(r.lighting_processor!.record_id).toBe(HQP7);
    expect(r.scene_keypad).toEqual({ record_id: "9e12e7c5-6876-4da6-b8a6-51ce6408f5f7", quantity: 3 });
    expect(r.smart_dimmer).toEqual({ record_id: "eb16a320-7a52-4f44-a30b-d6278547a059", quantity: 10 });
    expect(r).not.toHaveProperty("homeworks_qs_power");
    expect(r).not.toHaveProperty("homeworks_enclosure");
  });

  it("smart lighting and battery shades without HomeWorks stay on RadioRA 3 and Triathlon", async () => {
    const { selection } = await job({ functional_systems: ["lighting", "shades"], requested_changes: ["Replace 8 light switches with smart dimmers", "2 keypads", "4 motorized shades"], requested_quantities: [{ item: "dimmers", quantity: 8 }] });
    const roles = selection.lines.map((l) => l.role);
    expect(records(selection).lighting_processor!.record_id).toBe("620daa43-9ffe-47a0-abfb-9d050b77f4d5");
    for (const r of ["homeworks_poe_injector", "homeworks_qs_power", "shade_power_supply", "shade_power_panel"]) expect(roles).not.toContain(r);
    expect(roles).toContain("battery_shade");
    expect(selection.equipment_allowances).toBeUndefined();
    expect(selection.labor?.extras ?? []).not.toContain("homeworks_programming");
  });
});

// Staging smoke, 2026-11-17 (release #119): Annie Lewis's four TVs priced 3 articulating mounts once the Arc Ultra's
// "mounted to the TV" stopped counting as a TV mount: the Office TV, with no mount listed, got none.
describe("staging smoke (2026-11-17): every new wall TV gets a mount", () => {
  const lw = (item: string, room: string | null, quantity = 1) => ({ item, room, quantity, supplied_by: "livewire" as const, existing: false });
  it("Annie Lewis: 4 TVs, 3 articulating mounts listed, prices 4 mounts and 4 WattBoxes", async () => {
    const patterns = await loadPatterns();
    const { scope } = approvedScope({
      existing_equipment: { status: "none", retained: [], removed_or_replaced: [] }, existing_detectors: "not_provided", project_type: null,
      functional_systems: ["AV", "television installations"],
      requested_changes: [
        "Guest Room: 43-inch TV using streaming apps, articulating wall mount, relocate existing power and data connections behind the TV",
        "Living Room: 65-inch Sony TV, articulating wall mount using existing power and data locations",
        "Living Room: Sonos Arc Ultra mounted to the TV using a compatible soundbar bracket",
        "Downstairs: 43-inch TV using Wi-Fi, single-arm articulating mount",
        "Office: 43-inch TV and a Sonos Beam",
      ],
      requested_quantities: [],
      devices: [
        lw("43-inch TV", "Guest Room"), lw("articulating wall mount", "Guest Room"), lw("65-inch Sony TV", "Living Room"), lw("articulating wall mount", "Living Room"),
        lw("Sonos Arc Ultra", "Living Room"), lw("soundbar bracket", "Living Room"), lw("43-inch TV", "Downstairs"), lw("single-arm articulating mount", "Downstairs"),
        lw("43-inch TV", "Office"), lw("Sonos Beam", "Office"),
      ],
    });
    const selection = materialize(scope, selectPattern(scope.functional_systems, patterns)!);
    const sum = (role: string) => selection.lines.filter((l) => l.role === role).reduce((n, l) => n + l.quantity, 0);
    expect(sum("television")).toBe(4);
    expect(sum("tv_mount") + sum("tv_mount_articulating")).toBe(4);
    expect(sum("tv_power_protection")).toBe(4);
    expect(sum("soundbar_mount")).toBe(2);
  });
});

// Weekly learn, 2026-11-16: Dillon's Gayatri Choudhary job (2026-11-13, run_44a7eade… through run_99392dfc…) withheld its
// total on every one of 15 revisions and kept 2 TV mounts for 1 TV; Danny Lewis (run_bf641b68…) priced a Sonos Sub over his own.
describe("weekly learn (2026-11-16)", () => {
  const lw = (item: string, room: string | null, quantity = 1, supplied_by: "livewire" | "customer" = "livewire") => ({ item, room, quantity, supplied_by, existing: false });
  async function job(o: Parameters<typeof approvedScope>[0]) {
    const patterns = await loadPatterns();
    const { scope } = approvedScope(o);
    const pattern = selectPattern(scope.functional_systems, patterns)!;
    return { scope, selection: materialize(scope, pattern) };
  }
  const choudhary = () => ({
    existing_equipment: { status: "none", retained: [], removed_or_replaced: [] }, existing_detectors: "not_provided", project_type: null,
    functional_systems: ["home theater", "projection", "surround sound", "Sonos", "TV", "soundbar", "surge protection", "electrical"],
    requested_changes: [
      "Theater: 130-inch acoustically transparent, fixed-frame, wall-mounted screen",
      "Theater: projector for the 130-inch screen at a 225-inch throw distance, target equipment budget approximately $2,500",
      "Theater: projector mount is customer-supplied",
      "Theater: customer-supplied front in-wall left, center and right speakers and back left and right speakers",
      "Theater: powered subwoofer, 10- or 12-inch driver",
      "Theater: Sony 3000 AV receiver",
      "Theater: Sonos Port to integrate the theater receiver into Sonos",
      "Theater: WattBox 300 surge protector",
      "Second floor: relocate power behind the TV",
      "Second floor: 45-inch Sony Bravia TV",
      "Second floor: fixed TV mount",
      "Second floor: Sonos Arc soundbar",
      "Second floor: soundbar mounting hardware",
      "Second floor: surge protector for the TV",
    ],
    requested_quantities: [],
    devices: [
      lw("acoustically transparent screen 130-inch", "Theater"), lw("projector", "Theater"), lw("projector mount", "Theater", 1, "customer"),
      lw("front in-wall speakers", "Theater", 3, "customer"), lw("back in-wall speakers", "Theater", 2, "customer"), lw("powered subwoofer", "Theater"),
      lw("Sony 3000 AV receiver", "Theater"), lw("Sonos Port", "Theater"), lw("WattBox 300 surge protector", "Theater"),
      lw("Sony Bravia 45-inch TV", "Second-floor TV and gaming area"), lw("fixed TV mount", "Second floor"), lw("Sonos Arc", "Second floor"), lw("soundbar mounting hardware", "Second floor"), lw("surge protector", "Second floor"),
    ],
  });

  it("Gayatri Choudhary: \"surge protection\" and \"projection\" are devices of the theater and TV, not systems that withhold the total", async () => {
    const { scope, selection } = await job(choudhary());
    expect(scope.functional_systems).not.toContain("surge protection");
    expect(scope.functional_systems).not.toContain("projection");
    expect(selection.unresolved).toEqual([]);
  });

  it("Gayatri Choudhary: a TV mount listed under another name for the TV's room is that TV's mount, not a second one", async () => {
    const { selection } = await job(choudhary());
    expect(selection.lines.find((l) => l.role === "tv_mount")?.quantity).toBe(1);
  });

  it("Gayatri Choudhary: the client's back in-wall speakers are the surrounds, installed and not priced", async () => {
    const { selection } = await job(choudhary());
    expect(selection.lines.map((l) => l.role)).not.toContain("surround_speakers");
    expect(selection.lines.map((l) => l.role)).not.toContain("front_speakers");
  });

  it("Danny Lewis: rewiring a 5.1 system keeps the client's subwoofer and withholds nothing", async () => {
    const { selection } = await job({
    existing_equipment: { status: "described", retained: ["55-inch Sony TV", "Yamaha receiver", "Klipsch speakers and one subwoofer", "Comcast/Xfinity cable box", "over-the-air antenna"], removed_or_replaced: ["existing surge protector", "existing speaker wiring and HDMI cables"] },
    existing_detectors: "not_provided", project_type: null,
    functional_systems: ["home theater", "TV", "surround sound", "surge protection"],
    requested_changes: [
      "Remove and reinstall the existing TV to access wiring",
      "Remove the existing speaker wiring and HDMI cables",
      "Supply and install new wiring for all five speakers and replacement HDMI",
      "Replace the existing surge protector with one large WattBox",
      "Reconnect the TV, Yamaha receiver, speakers, subwoofer, cable box, and existing antenna",
      "Test audio and video operation",
    ],
    requested_quantities: [{ item: "WattBox", quantity: 1 }],
  });
    expect(selection.lines.map((l) => l.role)).not.toContain("subwoofer");
    expect(selection.unresolved).toEqual([]);
  });
});

// Weekly learn, 2026-11-23: Dillon's Jennifer Levy job (2026-11-19, run_dd8a0db0… through run_281b4d9f…, 9 runs) priced an
// Araknis PoE switch for a Wi-Fi camera on every version, "remove Araknis Networks AN-220-SW-R-8-POE × 1" removed nothing, the
// ADC-V730 it priced by model was also listed as "no Livewire standard", and "alarm_monitoring" withheld the total; Oscar
// Durante's job (run_f5063214…, 2026-11-20) withheld its total over "power management".
describe("weekly learn (2026-11-23)", () => {
  const lw = (item: string, room: string | null, quantity = 1) => ({ item, room, quantity, supplied_by: "livewire" as const, existing: false });
  async function job(o: Parameters<typeof approvedScope>[0], named: Parameters<typeof materialize>[2] = []) {
    const patterns = await loadPatterns();
    const { scope } = approvedScope({ existing_equipment: { status: "none", retained: [], removed_or_replaced: [] }, existing_detectors: "not_provided", project_type: null, ...o });
    const pattern = selectPattern(scope.functional_systems, patterns)!;
    return { scope, pattern, selection: materialize(scope, pattern, named) };
  }
  const roles = (s: ReturnType<typeof materialize>) => s.lines.map((l) => l.role);

  it("Jennifer Levy: a Wi-Fi camera takes no PoE switch; wired cameras beside wireless door contacts still do", async () => {
    const wifi = await job({ functional_systems: ["video doorbell", "cameras"], requested_changes: ["New wireless bullet camera", "New wireless video doorbell", "All cameras are wireless"] });
    expect(roles(wifi.selection)).not.toContain("camera_poe_switch");
    expect(roles(wifi.selection)).toContain("outdoor_camera");
    const wired = await job({ functional_systems: ["security", "cameras"], requested_changes: ["Install 4 wireless door contacts", "Install 4 outdoor turret cameras"] });
    expect(roles(wired.selection)).toContain("camera_poe_switch");
  });

  it("Jennifer Levy: removing a device by the model printed on the budget removes it", async () => {
    const { selection } = await job({ functional_systems: ["cameras", "video doorbell"], requested_changes: ["Install 1 turret camera by the garage", "Install 1 video doorbell"], excluded_scope: ["Araknis Networks AN-220-SW-R-8-POE × 1"] });
    expect(roles(selection)).not.toContain("camera_poe_switch");
  });

  it("Jennifer Levy: a camera priced by the model the rep named is not also listed as an unpriced product", async () => {
    const scope = { functional_systems: ["cameras", "video doorbell"], requested_changes: ["Install 1 Alarm.com ADC-V730 Wi-Fi spotlight camera by the garage", "Install 1 Alarm.com video doorbell"], devices: [lw("Alarm.com ADC-V730", "Garage"), lw("Alarm.com video doorbell", "Front entry")] };
    const patterns = await loadPatterns();
    const category = selectPattern(approvedScope({ existing_detectors: "not_provided", ...scope }).scope.functional_systems, patterns)!.roles.find((r) => r.role === "outdoor_camera")!.categories![0]!;
    const { selection } = await job(scope, [{ record_id: "11111111-1111-4111-8111-111111111111", model: "ADC-V730", label: "Alarm.com ADC-V730", category, text: "Alarm.com ADC-V730" }]);
    expect(selection.lines.find((l) => l.role === "outdoor_camera")?.requested_model).toBe("ADC-V730");
    expect(selection.to_verify.some((v) => /ADC-V730.*no Livewire standard/.test(v))).toBe(false);
  });

  it("Jennifer Levy and Oscar Durante: \"alarm_monitoring\" on a camera job and \"power management\" on a TV job withhold nothing", async () => {
    const levy = await job({ functional_systems: ["video doorbell", "cameras", "monitoring"], requested_changes: ["Install 1 Wi-Fi video doorbell", "Install 1 Wi-Fi turret camera by the garage"] });
    expect(levy.scope.functional_systems).not.toContain("alarm_monitoring");
    expect(levy.selection.unresolved).toEqual([]);
    const oscar = await job({ functional_systems: ["TV", "power management"], requested_changes: ["Flat mount for an 85-inch TV", "1 Sony Bravia 7", "1 WattBox"] });
    expect(oscar.scope.functional_systems).not.toContain("power management");
    expect(oscar.selection.unresolved).toEqual([]);
  });
});

// Henry's picks, 2026-11-23, on the weekly update: a camera the request calls Wi-Fi or wireless is priced as the Alarm.com
// ADC-V730 (the Wi-Fi camera Livewire buys most: 4 D-Tools purchase orders), and a Sonos Sub Mini the rep names is priced as
// the Sub Mini, not the Sub Gen 4 (Oscar Durante, run_f5063214…: "1 x sonos mini sub" priced as a Sonos Sub G4).
describe("Henry's pricing decisions (2026-11-23)", () => {
  const V730 = "95b3ff13-6b04-434e-8714-21b72097dd50";
  const SUB_MINI = "5f22b53e-43f6-42ce-b106-d740ba53ba64";
  const SUB_G4 = "8f0f4999-80cf-40c8-9fab-28fc1d5f52ba";
  async function job(o: Parameters<typeof approvedScope>[0]) {
    const patterns = await loadPatterns();
    const { scope } = approvedScope({ existing_equipment: { status: "none", retained: [], removed_or_replaced: [] }, existing_detectors: "not_provided", project_type: null, ...o });
    const pattern = selectPattern(scope.functional_systems, patterns)!;
    return materialize(scope, pattern, []);
  }
  const line = (s: ReturnType<typeof materialize>, role: string) => s.lines.find((l) => l.role === role);

  it("Jennifer Levy: a Wi-Fi or wireless camera is priced as the ADC-V730, with no PoE switch", async () => {
    for (const change of ["One turret camera wifi by the garage", "1 wireless camera", "Add a Wi-Fi camera by the back door"]) {
      const s = await job({ functional_systems: ["video doorbell", "cameras"], requested_changes: ["One Wi-Fi video doorbell", change] });
      expect(line(s, "outdoor_camera")?.record_id, change).toBe(V730);
      expect(line(s, "camera_poe_switch"), change).toBeUndefined();
    }
  });

  it("a wired camera stays the PoE turret, even beside wireless door contacts or a Wi-Fi doorbell", async () => {
    const contacts = await job({ functional_systems: ["security", "cameras"], requested_changes: ["Install 4 wireless door contacts", "Install 4 outdoor turret cameras"] });
    expect(line(contacts, "outdoor_camera")?.record_id).toBe("4a9c385f-6bf6-42c2-98c9-a15566cbe8d4");
    const poe = await job({ functional_systems: ["cameras"], requested_changes: ["Two wireless cameras, one PoE camera on a Cat6 run"] });
    expect(line(poe, "outdoor_camera")?.record_id).toBe("4a9c385f-6bf6-42c2-98c9-a15566cbe8d4");
  });

  it("the ADC-V730's budget line says it runs on Wi-Fi, not a Cat6 run to a PoE switch", async () => {
    const patterns = await loadPatterns();
    const role = patterns.find((p) => p.pattern === "surveillance")!.roles.find((r) => r.role === "outdoor_camera")!;
    const v = role.word_variants!.find((w) => w.product_id === V730)!;
    expect(v.customer_note).toMatch(/Wi-Fi/);
    expect(v.customer_note).not.toMatch(/Cat6 run to the PoE switch/);
  });

  it("Oscar Durante: a Sonos Sub Mini (or \"mini sub\") is priced as the Sub Mini; a Sonos Sub stays the Gen 4", async () => {
    for (const change of ["1 x sonos mini sub", "Add a Sonos Sub Mini"]) {
      const s = await job({ functional_systems: ["TV"], requested_changes: ["Flat mount for an 85-inch TV", "1 Sony Bravia 7", change] });
      expect(line(s, "subwoofer")?.record_id, change).toBe(SUB_MINI);
    }
    const sub = await job({ functional_systems: ["TV"], requested_changes: ["65-inch TV with a Sonos Arc Ultra and Sonos Sub"] });
    expect(line(sub, "subwoofer")?.record_id).toBe(SUB_G4);
  });
});

// Henry's follow-ups, 2026-11-23 (2:27 PM ET): the ADC-V730 Wi-Fi camera takes 1 install hour, not the PoE turret's 2 with
// its Cat6 run; a Sub Mini is priced in white when the rep says white, in black otherwise.
describe("Henry's follow-ups (2026-11-23)", () => {
  const V730 = "95b3ff13-6b04-434e-8714-21b72097dd50";
  const TURRET = "4a9c385f-6bf6-42c2-98c9-a15566cbe8d4";
  async function job(o: Parameters<typeof approvedScope>[0]) {
    const patterns = await loadPatterns();
    const { scope } = approvedScope({ existing_equipment: { status: "none", retained: [], removed_or_replaced: [] }, existing_detectors: "not_provided", project_type: null, ...o });
    const pattern = selectPattern(scope.functional_systems, patterns)!;
    return { pattern, selection: materialize(scope, pattern, []) };
  }

  it("a Wi-Fi camera is 1 install hour each; a PoE turret stays 2", async () => {
    const patterns = await loadPatterns();
    const p = patterns.find((x) => x.pattern === "surveillance")!;
    const wifi = laborHoursFor(p, [{ role: "outdoor_camera", quantity: 2, record_id: V730 }]);
    const turret = laborHoursFor(p, [{ role: "outdoor_camera", quantity: 2, record_id: TURRET }]);
    expect(turret - wifi).toBe(2);
    const { pattern, selection } = await job({ functional_systems: ["cameras"], requested_changes: ["2 wireless cameras by the garage"] });
    const line = selection.lines.find((l) => l.role === "outdoor_camera")!;
    expect(line.record_id).toBe(V730);
    expect(laborHoursFor(pattern, [line]) - laborHoursFor(pattern, [{ ...line, record_id: TURRET }])).toBe(-line.quantity);
  });

  it("a white Sub Mini is priced in white; any other Sub Mini in black", async () => {
    const sub = async (change: string) =>
      (await job({ functional_systems: ["TV"], requested_changes: ["Flat mount for a 65-inch TV", "1 Sony Bravia 7", change] })).selection.lines.find((l) => l.role === "subwoofer")?.record_id;
    expect(await sub("1 white Sonos Sub Mini")).toBe("97aa761a-e027-40d9-8c41-660fe83280ae");
    expect(await sub("Sonos Sub Mini in white")).toBe("97aa761a-e027-40d9-8c41-660fe83280ae");
    expect(await sub("1 x sonos mini sub")).toBe("5f22b53e-43f6-42ce-b106-d740ba53ba64");
  });
});

// Henry's picks from the Dec 4 usage review (2026-12-05): runs that stalled or failed on cabling, power and kept gear.
describe("stalled and failing runs (2026-12-05)", () => {
  async function job(o: Parameters<typeof approvedScope>[0]) {
    const patterns = await loadPatterns();
    const { scope } = approvedScope({ existing_equipment: { status: "none", retained: [], removed_or_replaced: [] }, existing_detectors: "not_provided", project_type: null, ...o });
    const pattern = selectPattern(scope.functional_systems, patterns)!;
    return { scope, pattern, selection: materialize(scope, pattern, []) };
  }
  const quantities = (s: ReturnType<typeof materialize>) => Object.fromEntries(s.lines.map((l) => [l.role, l.quantity]));

  it("Marshall's Jeff German job: one retrofit run of Cat6 is one drop, with no enclosure, counted or not", async () => {
    // run_275f14bf priced 12 jacks, 450 ft of Cat6 and a 42" enclosure for one access point drop, and the revision
    // "this is only 1 run of cat6 in an existing home" couldn't be applied.
    const said = { functional_systems: ["structured cabling"], project_type: "Retrofit in an existing home" };
    for (const o of [
      { requested_changes: ["Retrofit cat6 jack in 2nd floor for a wifi access point"] },
      { requested_changes: ["Retrofit cat6 jack in 2nd floor for a wifi access point", "This is only 1 run of cat6 in an existing home"], requested_quantities: [{ item: "Cat6 runs", quantity: 1 }] },
    ]) {
      const { selection } = await job({ ...said, ...o });
      expect(quantities(selection), JSON.stringify(o)).toEqual({ data_drop: 2, cat6_cable: 75 });
    }
    // Drops for several places keep the minimum to verify.
    const rooms = await job({ ...said, requested_changes: ["Retrofit a cat6 jack in each bedroom"] });
    expect(quantities(rooms.selection).data_drop).toBe(12);
  });

  it("an enclosure the request keeps is not priced again, and drops added beside it still get their cable", async () => {
    const kept = await job({ functional_systems: ["structured cabling"], requested_changes: ["Add 4 Cat6 drops", "Keep the existing structured media enclosure"], requested_quantities: [{ item: "Cat6 drops", quantity: 4 }] });
    expect(quantities(kept.selection)).toEqual({ data_drop: 4, cat6_cable: 300 });
    expect(kept.selection.to_verify.some((v) => /enclosure \(retained: keep the existing structured media enclosure\)/.test(v))).toBe(true);
    const replaced = await job({ functional_systems: ["structured cabling"], requested_changes: ["Add 4 Cat6 drops", "Replace the existing structured media enclosure with a new one"], requested_quantities: [{ item: "Cat6 drops", quantity: 4 }] });
    expect(quantities(replaced.selection).media_enclosure).toBe(1);
    // An add-on to a home with its enclosure on the kept list: the 4 drops' cable is priced with them.
    const addOn = await job({
      functional_systems: ["structured cabling"],
      existing_equipment: { status: "described", retained: ["existing structured media panel"], removed_or_replaced: [] },
      requested_changes: ["Add 4 Cat6 drops"],
      requested_quantities: [{ item: "Cat6 drops", quantity: 4 }],
    });
    expect(quantities(addOn.selection)).toMatchObject({ cat6_cable: 300 });
    expect(quantities(addOn.selection).media_enclosure).toBeUndefined();
  });

  it("Dillon's Malcolm Gray job: prewired camera locations and \"no need for a new run\" price no cable run", async () => {
    // run_3bb13ad3 (revision 4) added a $358 low-voltage cable run allowance for "No need for a new run".
    const { selection } = await job({
      functional_systems: ["video surveillance"],
      requested_changes: ["Install three Luma PoE cameras and a local NVR", "All camera locations are prewired", "No need for a new cable run; Cat 6 will be prepared at the camera locations"],
      requested_quantities: [{ item: "Luma PoE cameras", quantity: 3 }],
    });
    expect(selection.labor_allowances.map((a) => a.key)).not.toContain("wiring_run");
    const asked = await job({ functional_systems: ["video surveillance"], requested_changes: ["Install 2 turret cameras", "Run a new cable run to the garage camera"] });
    expect(asked.selection.labor_allowances.map((a) => a.key)).toContain("wiring_run");
    // "Locations are prewired" is pre-wire that's done: no structured wiring is priced.
    const { scope } = approvedScope({ functional_systems: ["structured cabling", "video surveillance"], requested_changes: ["All camera locations are prewired", "Install 3 cameras"] });
    expect(scope.functional_systems).not.toContain("structured_wiring");
  });

  it("hours the rep states in the request set the labor; a per-device rate doesn't", async () => {
    for (const said of ["Labor: 3 hours", "about 3 hours of labor", "a 3 hour install"]) {
      const { selection } = await job({ functional_systems: ["TV"], requested_changes: ["Mount a 65-inch TV", said] });
      expect(selection.labor, said).toMatchObject({ hours: 3, set_by_rep: true });
    }
    const asked = await job({ functional_systems: ["TV"], requested_changes: ["Mount a 65-inch TV"], unresolved_questions: ["Estimate 4 hours of labor"] });
    expect(asked.selection.labor?.hours).toBe(4);
    const rate = await job({ functional_systems: ["video surveillance"], requested_changes: ["Install 2 turret cameras", "Labor is 2 hours per camera"] });
    expect(rate.selection.labor?.set_by_rep).toBeUndefined();
    const monitoring = await job({ functional_systems: ["video surveillance"], requested_changes: ["Install 2 turret cameras with 24 hour recording"] });
    expect(monitoring.selection.labor?.set_by_rep).toBeUndefined();
  });

  it("Dillon's Hathaway job: Wiremold and in-wall boxes are the power pattern's, alone or beside a TV", async () => {
    // run_d230a1ad (2026-12-01) blocked: "no single approved architecture pattern covers power management".
    const dec1 = await job({
      client: "Sara & Brantley Hathaway",
      functional_systems: ["power management"],
      requested_changes: ["Make it Wiremold C210, White CordMate II Kit, and 2 Livewire Electrical In-Wall Enclosure & Outlet Addon Package"],
      requested_quantities: [{ item: "Livewire Electrical In-Wall Enclosure & Outlet Addon Package", quantity: 2 }, { item: "Wiremold C210 White CordMate II Kit", quantity: 1 }],
    });
    expect(dec1.pattern.pattern).toBe("power");
    expect(quantities(dec1.selection)).toEqual({ cord_raceway: 1, recessed_box: 2 });
    expect(dec1.selection.unresolved).toEqual([]);
    // Beside a TV: the cord kit is priced as the Wiremold Livewire buys, not a 6-hour conduit run.
    const tv = await job({ functional_systems: ["TV"], requested_changes: ["Mount the client's 65-inch TV on a tilt mount", "Wiremold C210 White CordMate II Kit x2", "Add an outlet behind the TV"], requested_quantities: [{ item: "Wiremold C210 White CordMate II Kit", quantity: 2 }] });
    expect(tv.pattern.pattern).toBe("power+tv_media");
    expect(quantities(tv.selection)).toMatchObject({ cord_raceway: 2 });
    expect(tv.selection.labor_allowances.map((a) => a.key)).toEqual(["electrical_outlet"]);
    // A conduit run is still a conduit run.
    const conduit = await job({ functional_systems: ["TV"], requested_changes: ["Mount a 65-inch TV", "Run conduit from the house to the patio"] });
    expect(conduit.selection.labor_allowances.map((a) => a.key)).toEqual(["conduit"]);
  });

  it("an outlet-only job is the power pattern's outlet allowance, whatever the model called the system", async () => {
    for (const functional_systems of [["electrical"], ["Electrical outlet installation"]]) {
      const { pattern, selection } = await job({ functional_systems, requested_changes: ["Add an outlet behind the TV"] });
      expect(pattern.pattern, functional_systems[0]).toBe("power");
      expect(selection.labor_allowances.map((a) => a.key)).toEqual(["electrical_outlet"]);
      expect(selection.unresolved).toEqual([]);
    }
  });
});

// Weekly learn, 2026-12-07.
// - A rep's lighting job (2026-12-01): "installation of 21 smart switches throughout the house"
//   priced 6 Sunnata dimmers, the role's minimum, and listed the 21 as a product with no Livewire standard.
// - A rep's TV job (2026-11-28): "Prepare a proposal for a 75\" Sony Bravia Series 9" priced the
//   75-inch BRAVIA 7 under its own name. A TV model Livewire has no standard for is priced as the standard, a placeholder
//   named for the TV the rep asked for (Henry, 2026-11-03), as the Control4 CoreLite is.
describe("weekly learn (2026-12-07)", () => {
  const none = { existing_equipment: { status: "none" as const, retained: [], removed_or_replaced: [] }, existing_detectors: "not_provided", project_type: null };
  const lw = (item: string, quantity = 1) => ({ item, room: null, quantity, supplied_by: "livewire" as const, existing: false });
  async function built(o: object) {
    const patterns = await loadPatterns();
    const { scope, scopeHash, receiptId } = approvedScope({ ...none, ...o });
    const pattern = selectPattern(scope.functional_systems, patterns)!;
    const selection = materialize(scope, pattern);
    const catalog = Object.fromEntries(
      patternRecordIds(pattern).map((id, i) => [
        id,
        id === pattern.parts!.product_id ? product(id, "Livewire", "PARTS", 1, 0.01, { laborItems: [] }) : product(id, "TestCo", `DEV-${i}`, 300, 150, { laborItems: [] }),
      ]),
    );
    const { admitted } = await admitAll(pattern, catalog);
    const result = compile(selection, admitted, pattern);
    if (!result.ok) throw new Error(result.errors.join("\n"));
    const proposal = bind(result.draft, { runId: "run_test", receiptId, approvalId: "ap_1", scopeHash, scope, policy: POLICY, releaseId: "rel" });
    return { pattern, selection, proposal };
  }
  const line = (s: ReturnType<typeof materialize>, role: string) => s.lines.find((l) => l.role === role);

  it("21 smart switches are 21 Sunnata dimmers, not the minimum 6, and not listed as unpriced", async () => {
    const lightingJob = {
      client: "Test Client",
      functional_systems: ["lighting control", "structured wiring"],
      requested_changes: ["Installation of 21 smart switches throughout the house", "3 data drops"],
      requested_quantities: [{ item: "smart switches", quantity: 21 }, { item: "data drops", quantity: 3 }],
    };
    const { pattern, selection, proposal } = await built({ ...lightingJob, devices: [lw("Smart switches", 21), lw("Data drops", 3)] });
    const sunnata = pattern.roles.find((r) => r.role === "smart_dimmer")!.word_variants!.find((v) => v.model === "RRST-PRO-N-WH")!;
    expect(line(selection, "smart_dimmer")).toMatchObject({ quantity: 21, record_id: sunnata.product_id });
    expect(proposal.remaining_verification.some((v) => /smart switches.*no Livewire standard/i.test(v))).toBe(false);
    // Without a device list too.
    expect(line((await built(lightingJob)).selection, "smart_dimmer")?.quantity).toBe(21);
  });

  it("Test Client: a 75-inch BRAVIA 9 is the 75-inch BRAVIA 9 PRO itself, not a placeholder (Henry, 2026-12-14)", async () => {
    const { pattern, selection, proposal } = await built({
      client: "Test Client",
      functional_systems: ["TV"],
      requested_changes: ["Prepare a proposal for a 75\" Sony Bravia Series 9"],
      requested_quantities: [{ item: "75\" Sony Bravia Series 9 TV", quantity: 1 }],
      unresolved_questions: ["Requested product: Sony Bravia Series 9 75-inch TV"],
    });
    const tv = pattern.roles.find((r) => r.role === "television")!;
    expect(line(selection, "television")?.placeholder_for).toBeUndefined();
    expect(line(selection, "television")?.record_id).toBe(tv.word_variants!.find((v) => v.model === "K75XR90PRO")!.product_id);
    expect(proposal.remaining_verification.some((v) => /^Requested product: .*no Livewire standard/i.test(v))).toBe(false);
  });

  it("a BRAVIA 7, or a choice of \"7 or 9\", is still priced as the BRAVIA 7 itself", async () => {
    for (const asked of ["1 x 75-inch Sony Bravia 7 TV", "Sony Bravia 7 or 9 65-inch TV"]) {
      const { selection } = await built({ functional_systems: ["TV"], requested_changes: [asked] });
      expect(line(selection, "television")?.placeholder_for).toBeUndefined();
    }
  });
});

describe("network good/better/best: eero, Araknis, Access Networks (Dillon, 2026-12-11)", () => {
  const none = { existing_detectors: "not_provided" as const, existing_equipment: { status: "none" as const, retained: [], removed_or_replaced: [] } };
  const ARAKNIS_AP = "627b4722-4ac8-429d-846e-274c287f4bfa";
  const ARAKNIS_OUTDOOR = "a75d5cf6-8d52-462a-9a4c-676460e9cab5";
  const ACCESS_AP = "65481ab3-d4a4-4432-8238-1d8db2fbe6d6";
  const EERO = "f9267d39-99d7-4906-8b19-081be5132697";
  const ROUTER = "bd9f1cde-c25a-4ae6-b7db-9402e87a2c82";
  async function job(o: object) {
    const patterns = await loadPatterns();
    const { scope } = approvedScope({ ...none, ...o });
    return materialize(scope, selectPattern(scope.functional_systems, patterns)!);
  }
  const lines = (s: Awaited<ReturnType<typeof job>>) => Object.fromEntries(s.lines.map((l) => [l.role, [l.record_id, l.quantity]]));

  it("prices eero with no router when the rep names no brand (Good)", async () => {
    const good = await job({ functional_systems: ["networking"], requested_changes: ["Whole-home Wi-Fi upgrade"] });
    expect(lines(good)).toMatchObject({ mesh_wifi: [EERO, 3] });
    expect(good.lines.map((l) => l.role)).not.toContain("network_router");
  });

  it("prices Araknis access points, the outdoor one and the Araknis router when the rep names Araknis (Better)", async () => {
    // Dillon's Johnny Newmen job (2026-12-10): "Better Range — Araknis Network Equipment" came back as eeros.
    const better = await job({
      functional_systems: ["networking"],
      requested_changes: ["Better range: Araknis network equipment", "Install 11 indoor Wi-Fi 7 access points and 1 outdoor access point at the screened porch"],
      requested_quantities: [{ item: "indoor access points", quantity: 11 }, { item: "outdoor access point", quantity: 1 }],
    });
    expect(lines(better)).toMatchObject({ mesh_wifi: [ARAKNIS_AP, 11], outdoor_access_point: [ARAKNIS_OUTDOOR, 1], network_router: [ROUTER, 1] });
    expect(better.lines.map((l) => l.role)).toEqual(expect.arrayContaining(["network_switch", "remote_management", "power_protection"]));
  });

  it("prices Access Networks access points at the rep's count when the rep names Access Networks (Best)", async () => {
    // Zack's Dr. McGillicuddy job (2026-12-10): "an access networks budget, 4 AP's" came back as 3 eeros.
    const best = await job({
      functional_systems: ["networking"],
      requested_changes: ["Access Networks Wi-Fi budget: 4 access points, 1 switch, 1 WattBox, and a data drop to each access point"],
      requested_quantities: [{ item: "Access Networks access points", quantity: 4 }, { item: "switch", quantity: 1 }, { item: "WattBox", quantity: 1 }],
    });
    expect(lines(best)).toMatchObject({ mesh_wifi: [ACCESS_AP, 4], network_router: [ROUTER, 1] });
    // With no count, the minimum is verified as access points, not as eero nodes.
    const minimum = await job({ functional_systems: ["networking"], requested_changes: ["Whole-home Wi-Fi upgrade with Access Networks"] });
    expect(minimum.lines.find((l) => l.role === "mesh_wifi")).toMatchObject({ record_id: ACCESS_AP, quantity: 3, verify: expect.stringMatching(/^one access point per floor/) });
    // Ruckus is Access Networks' maker: same tier.
    const ruckus = await job({ functional_systems: ["networking"], requested_changes: ["Whole-home Ruckus Wi-Fi"] });
    expect(lines(ruckus)).toMatchObject({ mesh_wifi: [ACCESS_AP, 3] });
  });

  it("keeps eero when the rep names eero, or names Araknis only for the switch", async () => {
    const both = await job({ functional_systems: ["networking"], requested_changes: ["Add eero Wi-Fi to the house and an Araknis 16-port switch"], requested_quantities: [{ item: "eero access points", quantity: 3 }] });
    expect(lines(both)).toMatchObject({ mesh_wifi: [EERO, 3] });
    expect(both.lines.map((l) => l.role)).not.toContain("network_router");
    const switchOnly = await job({ functional_systems: ["networking"], requested_changes: ["Whole-home Wi-Fi upgrade", "Add an Araknis switch in the office"] });
    expect(lines(switchOnly)).toMatchObject({ mesh_wifi: [EERO, 3] });
  });

  it("an add-on of Araknis access points prices only them, and lists the router and switch to confirm", async () => {
    const addOn = await job({ functional_systems: ["networking"], requested_changes: ["Add 2 Araknis access points"], requested_quantities: [{ item: "Araknis access points", quantity: 2 }] });
    expect(addOn.lines.map((l) => [l.role, l.record_id, l.quantity])).toEqual([["mesh_wifi", ARAKNIS_AP, 2]]);
    expect(addOn.to_verify).toContain("Araknis access points need a router and a PoE switch: confirm the customer's, or add the Araknis router and PoE switch");
  });

  it("freezes the tier into the run's pattern, with its records read like any standard", async () => {
    const net = (await loadPatterns()).find((p) => p.pattern === "home_network")!;
    expect(patternRecordIds(net)).toEqual(expect.arrayContaining([ARAKNIS_AP, ARAKNIS_OUTDOOR, ACCESS_AP, ROUTER]));
    const { scope } = approvedScope({ ...none, functional_systems: ["networking"], requested_changes: ["Araknis Wi-Fi for the house"] });
    const tiered = withBrandTier(scope, net);
    expect(tiered.roles.find((r) => r.role === "mesh_wifi")).toMatchObject({ product_id: ARAKNIS_AP, hours_each: 1 });
    expect(tiered.roles.some((r) => r.brand_tiers)).toBe(false);
    expect(withBrandTier(scope, tiered)).toEqual(tiered);
    // No brand named: eero, and no router role at all.
    const plain = withBrandTier(approvedScope({ ...none, functional_systems: ["networking"], requested_changes: ["Wi-Fi for the house"] }).scope, net);
    expect(plain.roles.find((r) => r.role === "mesh_wifi")?.product_id).toBe(EERO);
    expect(plain.roles.map((r) => r.role)).not.toContain("network_router");
  });
});

// Weekly learn, 2026-12-14. Altus's Jesse Hawthorne job (run_2317d1da…, 2026-12-09): "one 65” Sony Bravia RGB TV" priced the
// 65-inch BRAVIA 7 under the BRAVIA 7's own name (D-Tools quote 46% higher). Henry, 2026-12-14: a Bravia RGB that names no
// series prices the BRAVIA 7 II True RGB at the asked size.
describe("weekly learn (2026-12-14)", () => {
  const none = { existing_equipment: { status: "none" as const, retained: [], removed_or_replaced: [] }, existing_detectors: "not_provided", project_type: null };
  async function built(o: object) {
    const patterns = await loadPatterns();
    const { scope, scopeHash, receiptId } = approvedScope({ ...none, ...o });
    const pattern = selectPattern(scope.functional_systems, patterns)!;
    const selection = materialize(scope, pattern);
    const catalog = Object.fromEntries(
      patternRecordIds(pattern).map((id, i) => [
        id,
        id === pattern.parts!.product_id ? product(id, "Livewire", "PARTS", 1, 0.01, { laborItems: [] }) : product(id, "TestCo", `DEV-${i}`, 300, 150, { laborItems: [] }),
      ]),
    );
    const { admitted } = await admitAll(pattern, catalog);
    const result = compile(selection, admitted, pattern);
    if (!result.ok) throw new Error(result.errors.join("\n"));
    const proposal = bind(result.draft, { runId: "run_test", receiptId, approvalId: "ap_1", scopeHash, scope, policy: POLICY, releaseId: "rel" });
    return { pattern, selection, proposal };
  }

  it("Jesse Hawthorne: a 65-inch Sony Bravia RGB is the 65-inch BRAVIA 7 II True RGB", async () => {
    const { pattern, selection, proposal } = await built({
      client: "Jesse Hawthorne",
      functional_systems: ["networking", "structured wiring", "TV"],
      requested_changes: ["5 data drops", "2 Eero 7 Pros", "One 65\" Sony Bravia RGB TV"],
      requested_quantities: [{ item: "data drops", quantity: 5 }, { item: "Eero 7 Pro", quantity: 2 }, { item: "65\" Sony Bravia RGB TV", quantity: 1 }],
      unresolved_questions: ["Requested product: Sony Bravia RGB 65-inch TV"],
    });
    const tv = selection.lines.find((l) => l.role === "television")!;
    expect(tv.placeholder_for).toBeUndefined();
    expect(tv.record_id).toBe(pattern.roles.find((r) => r.role === "television")!.word_variants!.find((v) => v.model === "K65XR70M2")!.product_id);
    expect(proposal.remaining_verification.filter((v) => /^Requested product/.test(v))).toEqual([]);
  });
});

// Henry, 2026-12-14 (reply 1 to decision A of the 12/14 summary): a BRAVIA 9 request prices the BRAVIA 9 PRO (XR90PRO) at the
// asked size, from its D-Tools record, instead of the BRAVIA 7. Livewire has the BRAVIA 9 on 12 D-Tools quotes, mostly the PRO
// this fall. A Bravia RGB that names no series prices the BRAVIA 7 II True RGB (Henry's pick, same day).
describe("BRAVIA 9 prices the XR90PRO (Henry, 2026-12-14)", () => {
  const none = { existing_equipment: { status: "none" as const, retained: [], removed_or_replaced: [] }, existing_detectors: "not_provided", project_type: null };
  async function tv(o: object) {
    const patterns = await loadPatterns();
    const { scope } = approvedScope({ ...none, functional_systems: ["TV"], ...o });
    const pattern = selectPattern(scope.functional_systems, patterns)!;
    const role = pattern.roles.find((r) => r.role === "television")!;
    const pro = (model: string) => role.word_variants!.find((v) => v.model === model)!.product_id;
    return { lines: materialize(scope, pattern).lines.filter((l) => l.role === "television"), pro, role };
  }

  it("each size the PRO comes in prices that PRO, under its own name", async () => {
    for (const [asked, model] of [
      ["1 x 65\" Sony BRAVIA 9 TV", "K65XR90PRO"],
      ["Mount a new 75-inch Sony Bravia 9 TV", "K75XR90PRO"],
      ["One 85\" Sony BRAVIA 9 II TV for the family room", "K85XR90PRO"],
      ["1 x 77\" Sony BRAVIA 9 TV", "K75XR90PRO"],
    ] as const) {
      const { lines, pro } = await tv({ requested_changes: [asked] });
      expect(lines, asked).toHaveLength(1);
      expect(lines[0]).toMatchObject({ record_id: pro(model), quantity: 1 });
      expect(lines[0]!.placeholder_for, asked).toBeUndefined();
    }
  });

  it("a BRAVIA 9 with no size is the 65-inch PRO", async () => {
    const { lines, pro } = await tv({ requested_changes: ["Provide and mount a new Sony BRAVIA 9 TV"] });
    expect(lines[0]).toMatchObject({ record_id: pro("K65XR90PRO") });
    expect(lines[0]!.placeholder_for).toBeUndefined();
  });

  it("a size the PRO doesn't come in is a placeholder at the closest PRO, named for the TV asked for", async () => {
    const { lines, pro } = await tv({ requested_changes: ["1 x 55\" Sony Bravia 9 TV"] });
    expect(lines[0]).toMatchObject({ record_id: pro("K65XR90PRO") });
    expect(lines[0]!.placeholder_for).toMatch(/55.*Bravia 9 TV/i);
  });

  it("a BRAVIA 9 and a BRAVIA 7 on one job price each TV as itself", async () => {
    const { lines, pro, role } = await tv({ requested_changes: ["Living room: 1 x 85\" Sony BRAVIA 9 TV", "Bedroom: 1 x 65\" Sony BRAVIA 7 TV"] });
    expect(lines.map((l) => l.record_id).sort()).toEqual([pro("K85XR90PRO"), role.product_id].sort());
  });

  it("a Bravia 9 RGB is the XR90PRO (its D-Tools record is the BRAVIA 9 II PRO True RGB), not the BRAVIA 7 II True RGB", async () => {
    for (const asked of ["1 x 65\" Sony Bravia 9 RGB TV", "One 75\" Sony Bravia 9 True RGB TV"]) {
      const { lines, pro } = await tv({ requested_changes: [asked] });
      expect(lines[0]!.record_id, asked).toBe(pro(asked.includes("75") ? "K75XR90PRO" : "K65XR90PRO"));
      expect(lines[0]!.placeholder_for, asked).toBeUndefined();
    }
  });
});

// Henry, 2026-12-14 (his pick after the XR90PRO change): a Bravia RGB that names no series prices the BRAVIA 7 II True RGB
// (XR70M2) at the asked size, from its D-Tools record. Livewire's purchase orders carry it 38 times to 11 for the BRAVIA 9 II.
describe("Bravia RGB prices the BRAVIA 7 II True RGB (Henry, 2026-12-14)", () => {
  const none = { existing_equipment: { status: "none" as const, retained: [], removed_or_replaced: [] }, existing_detectors: "not_provided", project_type: null };
  async function tv(o: object) {
    const patterns = await loadPatterns();
    const { scope } = approvedScope({ ...none, functional_systems: ["TV"], ...o });
    const pattern = selectPattern(scope.functional_systems, patterns)!;
    const role = pattern.roles.find((r) => r.role === "television")!;
    const rgb = (model: string) => role.word_variants!.find((v) => v.model === model)!.product_id;
    return { lines: materialize(scope, pattern).lines.filter((l) => l.role === "television"), rgb, role };
  }

  it("each size it comes in prices that size, under its own name", async () => {
    for (const [asked, model] of [
      ["1 x 50\" Sony Bravia RGB TV", "K50XR70M2"],
      ["One 55-inch Sony RGB TV", "K55XR70M2"],
      ["1 x 65\" Sony Bravia 7 RGB TV", "K65XR70M2"],
      ["Mount a new 75-inch Sony Bravia RGB TV", "K75XR70M2"],
      ["1 x 77\" Sony True RGB TV", "K75XR70M2"],
      ["1 x 98\" Sony Bravia RGB TV", "K98XR70M2"],
    ] as const) {
      const { lines, rgb } = await tv({ requested_changes: [asked] });
      expect(lines, asked).toHaveLength(1);
      expect(lines[0]).toMatchObject({ record_id: rgb(model), quantity: 1 });
      expect(lines[0]!.placeholder_for, asked).toBeUndefined();
    }
  });

  it("a Bravia RGB with no size is the 65-inch", async () => {
    const { lines, rgb } = await tv({ requested_changes: ["Provide and mount a new Sony Bravia RGB TV"] });
    expect(lines[0]).toMatchObject({ record_id: rgb("K65XR70M2") });
    expect(lines[0]!.placeholder_for).toBeUndefined();
  });

  it("an 85-inch one, which Livewire hasn't ordered, is a placeholder at the 75-inch, named for the TV asked for", async () => {
    const { lines, rgb } = await tv({ requested_changes: ["1 x 85\" Sony Bravia RGB TV"] });
    expect(lines[0]).toMatchObject({ record_id: rgb("K75XR70M2") });
    expect(lines[0]!.placeholder_for).toMatch(/85.*Bravia RGB TV/i);
  });

  it("a plain TV, a BRAVIA 7 and a BRAVIA 9 are unchanged beside it", async () => {
    const { lines, rgb, role } = await tv({
      requested_changes: ["Living room: 1 x 65\" Sony Bravia RGB TV", "Bedroom: 1 x 65\" Sony BRAVIA 7 TV", "Den: 1 x 85\" Sony BRAVIA 9 TV"],
    });
    const pro = role.word_variants!.find((v) => v.model === "K85XR90PRO")!.product_id;
    expect(lines.map((l) => l.record_id).sort()).toEqual([rgb("K65XR70M2"), role.product_id, pro].sort());
  });
});

// Weekly learn, 2026-12-21. Dillon's David Frediani job (run_a2747343… to run_8586e62c…, 2026-12-18, 9 runs): two cameras,
// a floodlight camera and two motion floodlights. "Outdoor lighting" priced 6 Lutron dimmers nobody asked for; "Remove 6
// lutron switches" then took out the Araknis PoE camera switch and left the dimmers, and three tries to add a switch back
// changed nothing.
describe("weekly learn (2026-12-21)", () => {
  const none = { existing_equipment: { status: "none" as const, retained: [], removed_or_replaced: [] }, existing_detectors: "not_provided", project_type: null };
  async function job(o: Parameters<typeof approvedScope>[0]) {
    const patterns = await loadPatterns();
    const { scope } = approvedScope({ ...none, ...o });
    const pattern = selectPattern(scope.functional_systems, patterns)!;
    return { scope, pattern, selection: materialize(scope, pattern) };
  }
  const roles = (s: ReturnType<typeof materialize>) => s.lines.map((l) => l.role);
  const frediani = [
    "1 outdoor PoE camera for the back patio",
    "1 outdoor PoE camera for the side yard and garden",
    "1 hardwired floodlight camera for the far side of the backyard",
    "1 compatible 2 TB network video recorder (NVR)",
    "1 PoE switch, 8 port",
    "1 outdoor motion-sensing floodlight near the patio door",
    "1 outdoor motion-sensing floodlight for the side walkway, pending final location confirmation",
  ];

  it("David Frediani: outdoor floodlights on a camera job are no lighting control and withhold nothing", async () => {
    const { scope, selection } = await job({ client: "David Frediani", functional_systems: ["cameras", "outdoor lighting", "structured wiring"], requested_changes: frediani });
    expect(scope.functional_systems).not.toContain("lighting_control");
    expect(roles(selection)).not.toContain("smart_dimmer");
    expect(roles(selection)).toContain("camera_poe_switch");
    expect(selection.unresolved).toEqual([]);
    // Lighting itself, or lighting control outdoors, is still lighting control.
    expect((await job({ functional_systems: ["lighting"], requested_changes: ["Install 6 dimmers"] })).scope.functional_systems).toContain("lighting_control");
    expect((await job({ functional_systems: ["outdoor lighting control"], requested_changes: ["Install 6 dimmers"] })).scope.functional_systems).toContain("lighting_control");
  });

  const device = (item: string, quantity: number, room: string | null) => ({ item, quantity, room, supplied_by: "livewire" as const, existing: false });
  const floodlightLine = "Requested product: outdoor motion-sensing floodlight × 2 (no Livewire standard; priced in the final proposal)";

  it("1 floodlight camera and 2 motion floodlights are 1 camera and 2 lights to price, not 3 cameras", async () => {
    const cameras = ["cameras"];
    // As a device list, as stated counts and as the changes' own counts.
    const devices = [device("outdoor PoE camera", 2, "exterior"), device("hardwired floodlight camera", 1, "backyard"), device("outdoor motion-sensing floodlight", 1, "patio door"), device("outdoor motion-sensing floodlight", 1, "side walkway")];
    const requested_quantities = [{ item: "outdoor PoE camera", quantity: 2 }, { item: "hardwired floodlight camera", quantity: 1 }, { item: "outdoor motion-sensing floodlight", quantity: 2 }];
    for (const o of [{ devices }, { requested_quantities }, {}]) {
      const { selection } = await job({ functional_systems: cameras, requested_changes: frediani, ...o });
      expect(selection.lines.find((l) => l.role === "floodlight_camera")?.quantity).toBe(1);
      expect(selection.to_verify.filter((v) => /floodlight/.test(v))).toEqual([floodlightLine]);
    }
    // Taking the lights off the job takes them off the list, and leaves the camera.
    const { selection } = await job({ functional_systems: cameras, requested_changes: frediani, requested_quantities, excluded_scope: ["motion-sensing floodlights"] });
    expect(selection.lines.find((l) => l.role === "floodlight_camera")?.quantity).toBe(1);
    expect(selection.to_verify.filter((v) => /floodlight/.test(v))).toEqual([]);
    // And after the revision has dropped their phrases too.
    const after = await job({ functional_systems: cameras, requested_changes: frediani.filter((c) => !/motion-sensing/.test(c)), requested_quantities: requested_quantities.slice(0, 2), excluded_scope: ["2 motion floodlights"] });
    expect(after.selection.lines.find((l) => l.role === "floodlight_camera")?.quantity).toBe(1);
  });

  it("floodlights on a camera job that names no floodlight camera are still the cameras", async () => {
    const { selection } = await job({ functional_systems: ["cameras"], requested_changes: ["2 outdoor cameras", "2 floodlights at the driveway"], requested_quantities: [{ item: "outdoor cameras", quantity: 2 }, { item: "floodlights", quantity: 2 }] });
    expect(selection.lines.find((l) => l.role === "floodlight_camera")?.quantity).toBe(2);
    expect(selection.to_verify).toEqual([]);
  });

  // A three-TV hang budget (run_d22d9e97…, 2026-12-01) carried a conduit run read from "visible wire molding", days before
  // wire molding stopped pricing one. This holds that fix.
  it("visible wire molding is a cord channel, not a conduit run", async () => {
    const { selection } = await job({ functional_systems: ["TV mounting"], project_type: "retrofit", requested_changes: ["Install three client-supplied TVs", "Bring power to the TV using visible wire molding", "Move electrical near the mantel so there is less of a wire mold run", "Relocate the existing outlet so it sits behind the TV"] });
    expect(selection.labor_allowances.map((a) => a.key)).not.toContain("conduit");
  });

  it("David Frediani: removing \"6 lutron switches\" removes the Lutron dimmers, not the Araknis PoE camera switch", async () => {
    for (const removal of ["6 Lutron switches", "Lutron switches"]) {
      const { selection } = await job({ functional_systems: ["cameras", "lighting control"], requested_changes: frediani, excluded_scope: [removal] });
      expect(roles(selection)).not.toContain("smart_dimmer");
      expect(roles(selection)).toContain("camera_poe_switch");
    }
    // The switch's own brand still removes it.
    const { selection } = await job({ functional_systems: ["cameras"], requested_changes: frediani, excluded_scope: ["Araknis switch"] });
    expect(roles(selection)).not.toContain("camera_poe_switch");
  });
});

// Weekly learn, 2026-12-28. Zack's Bob Doyle job (run_2ff937d1…, 2026-12-23): "Add cat6 cabling assuming 100ft per camera"
// on a 4-camera job changed nothing (total 0%), as "3 cat 6 data runs to each camera" did on Dillon's Frediani job.
describe("weekly learn (2026-12-28)", () => {
  const none = { existing_equipment: { status: "none" as const, retained: [], removed_or_replaced: [] }, existing_detectors: "not_provided", project_type: null };
  async function job(o: Parameters<typeof approvedScope>[0]) {
    const patterns = await loadPatterns();
    const { scope } = approvedScope({ ...none, ...o });
    const pattern = selectPattern(scope.functional_systems, patterns)!;
    return { scope, pattern, selection: materialize(scope, pattern) };
  }
  const doyle = ["4 Alarm.com dome cameras fed from 1 closet", "Alarm.com SVR", "1 switch", "1 WattBox"];

  it("Bob Doyle: Cat6 cabling the rep asks for on a camera job is priced", async () => {
    const without = await job({ client: "Bob Doyle", functional_systems: ["cameras"], requested_changes: doyle });
    expect(without.selection.lines.some((l) => l.role === "cat6_cable")).toBe(false);
    const asked = await job({ client: "Bob Doyle", functional_systems: ["cameras"], requested_changes: [...doyle, "Add cat6 cabling assuming 100ft per camera"] });
    expect(asked.scope.functional_systems).toContain("structured_wiring");
    expect(asked.selection.lines.some((l) => l.role === "cat6_cable")).toBe(true);
    expect(asked.selection.lines.some((l) => l.role === "outdoor_camera")).toBe(true);
  });

  it("existing cable, or cable already in place, adds no cabling", async () => {
    for (const said of ["Reuse the existing Cat6 runs to each camera", "Cat 6 will be prepared at desired camera locations. No need for a new run.", "All camera locations are prewired"]) {
      const { scope } = await job({ functional_systems: ["cameras"], requested_changes: [...doyle, said] });
      expect(scope.functional_systems).not.toContain("structured_wiring");
    }
  });
});
