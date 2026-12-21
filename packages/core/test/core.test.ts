import { describe, expect, it } from "vitest";
import {
  ANSWER_CHOICES,
  answerPatch,
  applyClarification,
  buildReceipt,
  canTransition,
  computeBlockers,
  decideSignal,
  findAuthorityFields,
  hashCanonical,
  normalizeExtraction,
  describeScopeChanges,
  withoutReadded,
  isAddOnRequest,
  systemsMentioned,
  normalizeFunctionalSystems,
  normalizeServiceCategories,
  parseApprovalText,
  validateClarificationPatch,
  salvageClarificationPatch,
  validateExtraction,
} from "../src/index.ts";
import { completeExtraction, emptyExtraction, noPatch } from "./fixtures.ts";

const route = { platform: "google_chat", space_id: "spaces/A", thread_id: "spaces/A/threads/T", session_generation: 1 };
const receiptFor = (extraction = completeExtraction(), version = 1) =>
  buildReceipt({ runId: "run-0123456789abcdef", version, requesterPersonId: "zack", route, extraction: normalizeExtraction(extraction).scope });

describe("scope validation", () => {
  it("accepts a well-formed extraction", () => {
    expect(validateExtraction(completeExtraction()).ok).toBe(true);
  });

  it("rejects unrecognized fields", () => {
    const r = validateExtraction({ ...completeExtraction(), favorite_color: "blue" });
    expect(r.ok).toBe(false);
  });

  it("rejects model-authored authority fields at any depth", () => {
    const raw = { ...completeExtraction(), property: { ...completeExtraction().property, approved_by: "zack" } };
    const r = validateExtraction(raw);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors[0]).toContain("$.property.approved_by");
    expect(findAuthorityFields({ a: [{ scope_hash: "x" }] })).toEqual(["$.a[0].scope_hash"]);
  });

  it("rejects bad dates, sizes and budgets", () => {
    expect(validateExtraction(completeExtraction({ target_installation_date: "2026-02-30" })).ok).toBe(false);
    expect(validateExtraction(completeExtraction({ target_installation_date: "next spring" })).ok).toBe(false);
    expect(validateExtraction(completeExtraction({ size: { value: 0, unit: "sqft" } })).ok).toBe(false);
    expect(validateExtraction(completeExtraction({ budget: { status: "known", amount_usd: -5 } })).ok).toBe(false);
    expect(validateExtraction(completeExtraction({ budget: { status: "unknown", amount_usd: 100 } })).ok).toBe(false);
  });
});

describe("normalization", () => {
  it("maps equivalent phrasings to the same canonical scope and hash", () => {
    const a = completeExtraction();
    const b = completeExtraction({
      functional_systems: ["Alarm.com", "security system", "fire detection", "carbon monoxide detectors", "thermostat", "doorbell camera"],
      service_categories: ["commissioning", "install", "test", "system programming"],
    });
    const ra = receiptFor(a);
    const rb = receiptFor(b);
    expect(ra.scope!.functional_systems).toEqual(rb.scope!.functional_systems);
    expect(ra.scope!.service_categories).toEqual(["commissioning", "installation", "programming", "testing"]);
    expect(ra.scope_hash).toBe(rb.scope_hash);
  });

  it("keeps testing and commissioning separate", () => {
    const { scope } = normalizeExtraction(completeExtraction({ service_categories: ["testing & commissioning"] }));
    expect(scope.service_categories).toEqual(["commissioning", "testing"]);
  });

  it("does not coerce unknown systems into a known pattern", () => {
    const { scope } = normalizeExtraction(completeExtraction({ functional_systems: ["Pool automation"] }));
    expect(scope.functional_systems).toEqual(["pool automation"]);
  });

  it("does not treat smoke alarms as intrusion security", () => {
    const { scope } = normalizeExtraction(completeExtraction({ functional_systems: ["smoke alarms"] }));
    expect(scope.functional_systems).toEqual(["fire_detection"]);
  });

  it("drops equipment listed as a service category and says so", () => {
    const { scope, notes } = normalizeExtraction(completeExtraction({ service_categories: ["installation", "keypads"] }));
    expect(scope.service_categories).toEqual(["installation"]);
    expect(notes[0]).toContain("keypads");
  });
  it("is idempotent, including canonical service names", () => {
    const once = normalizeExtraction(completeExtraction({ service_categories: ["monitoring activation", "project management", "installation"] })).scope;
    expect(once.service_categories).toEqual(["installation", "monitoring_activation", "project_management"]);
    expect(normalizeExtraction(once)).toEqual({ scope: once, notes: [] });
  });
});

describe("revision changes", () => {
  it("lists what a revision changed in plain words, and nothing when nothing changed", () => {
    const before = normalizeExtraction(completeExtraction({ requested_quantities: [{ item: "eero", quantity: 3 }] })).scope;
    const after = normalizeExtraction(completeExtraction({ client: "Monica Greene", requested_quantities: [{ item: "eero", quantity: 4 }], excluded_scope: ["Painting"] })).scope;
    expect(describeScopeChanges(before, after)).toEqual(["Client: Smith Family → Monica Greene", "eero: 3 → 4", "Excluded added: Painting"]);
    expect(describeScopeChanges(before, structuredClone(before))).toEqual([]);
  });
});

describe("systems a sentence mentions", () => {
  it("finds the systems an open question is about", () => {
    expect(systemsMentioned("Which existing remotes are being consolidated into the Halo remote and are they compatible with Control4?")).toEqual(["home_automation"]);
    expect(systemsMentioned("Is the existing soundbar compatible with the fitness room setup?")).toEqual(["audio_video"]);
  });
});

describe("smart locks", () => {
  it("reads a residential smart lock as its own system, and card access as access control", () => {
    expect(normalizeFunctionalSystems(["smart lock"])).toEqual(["smart_locks"]);
    expect(normalizeFunctionalSystems(["Yale keypad lock on the front door"])).toEqual(["smart_locks"]);
    expect(normalizeFunctionalSystems(["Schlage deadbolt"])).toEqual(["smart_locks"]);
    expect(normalizeFunctionalSystems(["card readers for the office"])).toEqual(["access_control"]);
    expect(normalizeFunctionalSystems(["access control"])).toEqual(["access_control"]);
  });
});

describe("Control4 remotes", () => {
  it("reads Halo remotes as Control4, not lighting", () => {
    expect(normalizeFunctionalSystems(["Halo remotes"])).toEqual(["home_automation"]);
    // An amp is music through the house; electrical amps ("20 amp circuit") are not.
    expect(normalizeFunctionalSystems(["amplifier"])).toEqual(["whole_home_audio"]);
    expect(normalizeFunctionalSystems(["Sonos Amp"])).toEqual(["whole_home_audio"]);
    expect(normalizeFunctionalSystems(["20 amp outdoor circuit"])).toEqual(["20 amp outdoor circuit"]);
  });
  it("reads a Sonos soundbar as TV sound, not whole-home audio", () => {
    expect(normalizeFunctionalSystems(["Sonos Arc Ultra soundbar"])).toEqual(["audio_video"]);
    expect(normalizeFunctionalSystems(["Sonos in the kitchen"])).toEqual(["whole_home_audio"]);
  });

  it("reads a Sonos soundbar and sub next to a TV as the TV's sound (the Darren Mackin job)", () => {
    expect(normalizeFunctionalSystems(["77\" OLED TV", "Sonos Arc Ultra", "Sonos Sub"])).toEqual(["audio_video"]);
    expect(normalizeFunctionalSystems(["TV", "Sonos Sub Mini"])).toEqual(["audio_video"]);
    // Music through the house is still its own system, TV or not.
    expect(normalizeFunctionalSystems(["TV", "Sonos in-ceiling speakers in the kitchen"])).toEqual(["audio_video", "whole_home_audio"]);
    expect(normalizeFunctionalSystems(["TV", "Sonos Amp"])).toEqual(["audio_video", "whole_home_audio"]);
    expect(normalizeFunctionalSystems(["Sonos Sub"])).toEqual(["whole_home_audio"]);
  });

  it("keeps whole-home audio next to a TV only when the requests ask for music through the house", () => {
    const tvJob = (functional_systems: string[], requested_changes: string[]) =>
      normalizeExtraction(completeExtraction({ functional_systems, requested_changes, requested_quantities: [] })).scope.functional_systems;
    const darren = ['Provide a 77" OLED TV in the playroom with a Sonos Arc Ultra and Sonos Sub', "Use the Apple TV remote to control everything"];
    // However the model labels the systems, Henry's job is the TV and its sound.
    for (const labels of [["TV", "Whole-home audio"], ['77" OLED TV', "Sonos sound system"], ["TV", "audio"], ["TV", "Sonos Arc Ultra", "Sonos Sub"], ["TV", "Sonos"]]) {
      expect(tvJob(labels, darren), labels.join(" + ")).toEqual(["audio_video"]);
    }
    // Music through the house is still its own system.
    expect(tvJob(["TV", "Sonos"], ["Mount the TV in the family room", "Sonos in the kitchen"])).toEqual(["audio_video", "whole_home_audio"]);
    expect(tvJob(["TV", "whole-home audio"], ["Mount the TV", "In-ceiling speakers in the dining room"])).toEqual(["audio_video", "whole_home_audio"]);
    expect(tvJob(["TV", "Sonos Amp"], ["Mount the TV", "Sonos Amp for the patio speakers"])).toEqual(["audio_video", "whole_home_audio"]);
    // No TV: nothing to fold into.
    expect(tvJob(["Sonos Amp"], ["Replace the amplifier for the existing ceiling speakers"])).toEqual(["whole_home_audio"]);
  });
});

describe("add-on requests", () => {
  it("treats pure additions to an existing system as add-ons", () => {
    expect(isAddOnRequest({ requested_changes: ["Add 3 Halo remotes"] })).toBe(true);
    expect(isAddOnRequest({ requested_changes: ["Add a Sonos Port", "another amp in the den"] })).toBe(true);
  });
  it("prices replacements, new systems and anything unclear as a complete system", () => {
    expect(isAddOnRequest({ requested_changes: ["Replace the alarm panel"] })).toBe(false);
    expect(isAddOnRequest({ requested_changes: ["Add a new security system"] })).toBe(false);
    expect(isAddOnRequest({ requested_changes: ["Add whole-home audio"] })).toBe(false);
    expect(isAddOnRequest({ requested_changes: ["Add glass-break sensors", "Replace legacy panel"] })).toBe(false);
    expect(isAddOnRequest({ requested_changes: [] })).toBe(false);
  });
  // Henry's Kashouty job (2026-11-12): the contacts and motions were priced without a panel.
  it("prices a basic security system added beside other additions as a new system", () => {
    expect(isAddOnRequest({ requested_changes: ["Add a Sonos Arc to the family room TV", "Add a basic security system with 3 door contacts and 2 motion sensors"] })).toBe(false);
    expect(isAddOnRequest({ requested_changes: ["Add Apple TV", "Budget basic 3 door 2 motion system"] })).toBe(false);
    expect(isAddOnRequest({ requested_changes: ["Add 2 door contacts to the existing alarm"] })).toBe(true);
  });
});

describe("generic audio and video", () => {
  it("reads bare audio and video as a TV when a TV is in scope, otherwise music", () => {
    expect(normalizeFunctionalSystems(["audio", "video"])).toEqual(["audio_video"]);
    expect(normalizeFunctionalSystems(["video"])).toEqual(["audio_video"]);
    expect(normalizeFunctionalSystems(["A/V"])).toEqual(["audio_video"]);
    expect(normalizeFunctionalSystems(["audio"])).toEqual(["whole_home_audio"]);
    expect(normalizeFunctionalSystems(["commercial audio"])).toEqual(["whole_home_audio"]);
    expect(normalizeFunctionalSystems(["restaurant audio system"])).toEqual(["whole_home_audio"]);
    expect(normalizeFunctionalSystems(["commercial audio", "tv"])).toEqual(["audio_video"]);
    expect(normalizeFunctionalSystems(["video doorbell"])).toEqual(["video_doorbell"]);
    expect(normalizeFunctionalSystems(["video surveillance"])).toEqual(["video_surveillance"]);
    expect(normalizeFunctionalSystems(["cameras", "video"])).toEqual(["audio_video", "video_surveillance"]);
    // Pilot feedback: words describing a camera are not other systems.
    expect(normalizeFunctionalSystems(["security cameras"])).toEqual(["video_surveillance"]);
    expect(normalizeFunctionalSystems(["WiFi cameras with hardwired power"])).toEqual(["video_surveillance"]);
    expect(normalizeFunctionalSystems(["floodlight camera lighting"])).toEqual(["video_surveillance"]);
    expect(normalizeFunctionalSystems(["security cameras", "alarm"])).toEqual(["intrusion_security", "video_surveillance"]);
    expect(normalizeFunctionalSystems(["Wi-Fi", "cameras"])).toEqual(["networking", "video_surveillance"]);
    expect(normalizeFunctionalSystems(["Lutron scene keypads"])).toEqual(["lighting_control"]);
  });
  it("leaves canonical names unchanged", () => {
    const canonical = ["audio_video", "video_doorbell", "video_surveillance", "whole_home_audio"];
    expect(normalizeFunctionalSystems(canonical)).toEqual(canonical);
  });
});

describe("Zack's round 3 (2026-10-13)", () => {
  it("reads streaming and an Apple TV as the TV's source (Crowder), and an SVR as the cameras' recorder", () => {
    expect(normalizeFunctionalSystems(["streaming"])).toEqual(["audio_video"]);
    expect(normalizeFunctionalSystems(["Apple TV", "streaming device"])).toEqual(["audio_video"]);
    expect(normalizeFunctionalSystems(["SVR"])).toEqual(["video_surveillance"]);
    expect(normalizeFunctionalSystems(["streaming video recorder"])).toEqual(["video_surveillance"]);
  });

  it("adds a doorbell camera (Britt, Bowen-Rees) and smoke/CO combos the requests ask for to the systems", () => {
    const systems = (o: object) => normalizeExtraction(completeExtraction({ functional_systems: ["video surveillance"], ...o })).scope.functional_systems;
    expect(systems({ requested_changes: ["Install wired camera at the back"], requested_quantities: [{ item: "wired smart doorbell camera", quantity: 1 }] })).toEqual(["video_doorbell", "video_surveillance"]);
    expect(systems({ requested_changes: ["Install a camera at the front door (current doorbell and chime is operational)"] })).toEqual(["video_surveillance"]);
    expect(systems({ requested_changes: ["Install 2 smoke/CO detectors upstairs"] })).toEqual(["co_detection", "fire_detection", "video_surveillance"]);
    // Normalizing twice changes nothing.
    const once = normalizeExtraction(completeExtraction({ requested_changes: ["Add a video doorbell"] })).scope;
    expect(normalizeExtraction(once).scope).toEqual(once);
  });
});

describe("tap-to-answer choices", () => {
  it("maps every system and service choice to exactly one canonical term", () => {
    for (const o of ANSWER_CHOICES.functional_systems!.options) expect(normalizeFunctionalSystems([o.value]), o.value).toHaveLength(1);
    for (const o of ANSWER_CHOICES.service_categories!.options) {
      const n = normalizeServiceCategories([o.value]);
      expect(n.categories, o.value).toHaveLength(1);
      expect(n.rejected).toEqual([]);
    }
  });

  it("turns each offered choice into a patch that clears its question, and refuses anything else", () => {
    const base = normalizeExtraction(
      completeExtraction({
        market: "not_provided",
        project_type: null,
        room_types: [],
        functional_systems: ["smoke detectors"],
        existing_equipment: { status: "not_provided", retained: [], removed_or_replaced: [] },
        existing_detectors: "not_provided",
        service_categories: [],
        budget: { status: "not_provided", amount_usd: null },
        target_installation_date: null,
      }),
    ).scope;
    for (const [field, choices] of Object.entries(ANSWER_CHOICES)) {
      for (const o of choices.options) {
        const patch = answerPatch(field, [o.value]);
        expect(validateClarificationPatch(patch).ok, `${field}=${o.value}`).toBe(true);
        const next = normalizeExtraction(applyClarification(base, patch!)).scope;
        expect(computeBlockers(next).map((b) => b.field), `${field}=${o.value}`).not.toContain(field);
      }
    }
    expect(answerPatch("market", ["industrial"])).toBeNull();
    expect(answerPatch("market", ["residential", "commercial"])).toBeNull();
    expect(answerPatch("client", ["Smith"])).toBeNull();
    expect(answerPatch("room_types", [])).toBeNull();
  });
});

describe("blockers and receipts", () => {
  it("treats explicit unknowns as answers", () => {
    expect(computeBlockers(completeExtraction())).toEqual([]);
  });

  it("normalizes stated quantities and shows them on the receipt", () => {
    const r = receiptFor(completeExtraction({ requested_quantities: [{ item: " Keypads ", quantity: 2 }, { item: "glass-break sensors", quantity: 3 }] }));
    expect(r.scope?.requested_quantities).toEqual([{ item: "glass-break sensors", quantity: 3 }, { item: "keypads", quantity: 2 }]);
    expect(r.lines).toContain("Stated quantities: glass-break sensors × 3; keypads × 2");
  });

  it("classifies keypads and wireless contacts as security, not networking", () => {
    expect(normalizeExtraction(completeExtraction({ functional_systems: ["keypads", "wireless contacts"] })).scope.functional_systems).toEqual(["intrusion_security"]);
  });

  it("asks whether the job is residential or commercial only when the request does not say", () => {
    expect(computeBlockers(normalizeExtraction(completeExtraction({ market: "not_provided" })).scope).map((b) => b.field)).toEqual(["market"]);
    const r = receiptFor(completeExtraction({ market: "commercial" }));
    expect(r.lines).toContain("Market: commercial");
    expect(r.scope?.market).toBe("commercial");
  });

  it("asks about existing smoke/CO detectors only when fire or CO detection is in scope", () => {
    const fire = normalizeExtraction(completeExtraction({ existing_detectors: "not_provided" })).scope;
    expect(computeBlockers(fire).map((b) => b.field)).toEqual(["existing_detectors"]);
    const security = normalizeExtraction(completeExtraction({ functional_systems: ["alarm panel"], existing_detectors: "not_provided" })).scope;
    expect(computeBlockers(security)).toEqual([]);
    const answered = receiptFor(completeExtraction({ existing_detectors: "keep_and_monitor" }));
    expect(answered.lines).toContain("Existing smoke/CO detectors: keep and monitor");
    expect(answered.scope?.existing_detectors).toBe("keep_and_monitor");
    expect(receiptFor(completeExtraction({ functional_systems: ["alarm panel"] })).scope?.existing_detectors).toBe("not_applicable");
  });

  it("asks at most three questions per turn and never offers approval while blocked", () => {
    const r = receiptFor(emptyExtraction());
    expect(r.status).toBe("NEEDS_CLARIFICATION");
    expect(r.approval_action).toBeNull();
    expect(r.scope_hash).toBeNull();
    expect(r.lines.filter((l) => /^\d\. /.test(l))).toHaveLength(3);
  });

  it("produces an approvable receipt with a stable hash and approval phrase", () => {
    const r = receiptFor();
    expect(r.status).toBe("AWAITING_APPROVAL");
    expect(r.receipt_id).toBe("R-RUN0123456-1");
    expect(r.approval_action).toBe("Approve scope R-RUN0123456-1");
    expect(r.scope_hash).toBe(hashCanonical(r.scope));
    expect(r.lines.at(-1)).toBe("To approve: Approve scope R-RUN0123456-1");
  });

  it("drops an UNASSIGNED selector but shows it on the receipt", () => {
    const r = receiptFor(completeExtraction({ proposal: { number: "unassigned", name: "Smith" } }));
    expect(r.scope!.source_quote_selector).toBeUndefined();
    expect(r.lines).toContain("Proposal: UNASSIGNED (draft)");
    const withQuote = receiptFor(completeExtraction({ proposal: { number: "P-2566", name: "Smith AV" } }));
    expect(withQuote.scope!.source_quote_selector).toEqual({ number: "P-2566", name: "Smith AV" });
  });

  it("parses the text approval form", () => {
    expect(parseApprovalText("approve scope r-run0123456-1")).toBe("R-RUN0123456-1");
    expect(parseApprovalText("Approve scope R-RUN0123456-1 please")).toBeNull();
  });
});

describe("clarification", () => {
  it("preserves supplied values and only changes what the answer covers", () => {
    const base = completeExtraction({ budget: { status: "not_provided", amount_usd: null }, target_installation_date: null });
    const patch = validateClarificationPatch({ ...noPatch, budget: { status: "known", amount_usd: 45000 } });
    expect(patch.ok).toBe(true);
    if (!patch.ok) return;
    const next = applyClarification(base, patch.value);
    expect(next.budget).toEqual({ status: "known", amount_usd: 45000 });
    expect(next.target_installation_date).toBeNull();
    expect(next.client).toBe("Smith Family");
    // An unknown install date is assumed, not asked (minimal questions).
    expect(computeBlockers(next)).toEqual([]);
  });

  it("carries a rep's total from a revision into the approved scope, and says so (Henry, 2026-11-19)", () => {
    const base = completeExtraction();
    const patch = validateClarificationPatch({ ...noPatch, rep_totals: [{ item: "Sanus CILT4-B1", quantity: 1, room: null }] });
    if (!patch.ok) throw new Error(patch.errors.join());
    const next = normalizeExtraction(applyClarification(base, patch.value)).scope;
    expect(next.rep_totals).toEqual([{ item: "Sanus CILT4-B1", quantity: 1, room: null }]);
    expect(describeScopeChanges(normalizeExtraction(base).scope, next)).toContain("Sanus CILT4-B1: total set to 1");
    const receipt = receiptFor(next);
    expect(receipt.scope?.rep_totals).toEqual([{ item: "Sanus CILT4-B1", quantity: 1, room: null }]);
    expect(receipt.lines).toContain("Totals you set: Sanus CILT4-B1 × 1");
    // A scope with no totals hashes as before: the field stays absent.
    expect(receiptFor().scope).not.toHaveProperty("rep_totals");
  });

  it("fills only the address components supplied", () => {
    const base = completeExtraction({ property: { line1: "12 Oak Lane", city: null, region: null, postal_code: null } });
    const patch = validateClarificationPatch({ ...noPatch, property: { line1: null, city: "Richmond", region: "VA", postal_code: null } });
    if (!patch.ok) throw new Error(patch.errors.join());
    expect(applyClarification(base, patch.value).property).toEqual({ line1: "12 Oak Lane", city: "Richmond", region: "VA", postal_code: null });
  });

  it("rejects authority fields in a clarification", () => {
    expect(validateClarificationPatch({ ...noPatch, approved: true }).ok).toBe(false);
  });
});

describe("state machine and signals", () => {
  it("forbids skipping approval and leaving terminal states", () => {
    expect(canTransition("AWAITING_SCOPE_APPROVAL", "SCOPE_APPROVED")).toBe(true);
    expect(canTransition("NEEDS_CLARIFICATION", "SCOPE_APPROVED")).toBe(false);
    expect(canTransition("AUTHENTICATED_AND_CAPTURED", "PREBUILD_VERIFIED")).toBe(false);
    expect(canTransition("READY_HELD", "FAILED")).toBe(false);
    // A finished budget can only be replaced by its revision.
    expect(canTransition("READY_HELD", "SUPERSEDED")).toBe(true);
    expect(canTransition("SUPERSEDED", "READY_HELD")).toBe(false);
    expect(canTransition("COMPILED", "BLOCKED")).toBe(true);
  });

  const current = { receiptId: "R-X-2", status: "AWAITING_APPROVAL" as const, scopeHash: "sha256:abc" };

  it("accepts approval only for the latest receipt and hash", () => {
    expect(decideSignal(current, { type: "approved", receiptId: "R-X-2", scopeHash: "sha256:abc", approvalId: "a1" })).toEqual({ action: "approve", approvalId: "a1" });
    expect(decideSignal(current, { type: "approved", receiptId: "R-X-1", scopeHash: "sha256:abc", approvalId: "a1" }).action).toBe("reject");
    expect(decideSignal(current, { type: "approved", receiptId: "R-X-2", scopeHash: "sha256:zzz", approvalId: "a1" }).action).toBe("reject");
    expect(decideSignal({ ...current, status: "NEEDS_CLARIFICATION" }, { type: "approved", receiptId: "R-X-2", scopeHash: "sha256:abc", approvalId: "a1" }).action).toBe("reject");
  });
});

// Staging smoke, 2026-11-10: Jeff German's "add 10' of linear lighting in the kitchen" refused twice.
describe("a reply refused for one malformed field", () => {
  it("keeps the fields it wrote correctly and names the ones left out", () => {
    const raw = {
      ...noPatch,
      requested_changes: ["Retrofit one Cat6 run", "Add 10 ft of linear lighting in the kitchen"],
      functional_systems: ["structured wiring", "linear lighting"],
      devices: [{ item: "linear lighting", room: "kitchen", quantity: "10 ft", supplied_by: "livewire", existing: false }],
    };
    expect(validateClarificationPatch(raw).ok).toBe(false);
    const salvaged = salvageClarificationPatch(raw)!;
    expect(salvaged.dropped).toEqual(["devices"]);
    expect(salvaged.value).toMatchObject({ requested_changes: raw.requested_changes, functional_systems: raw.functional_systems, devices: null, unmapped: false });
  });

  it("salvages nothing from a reply that says it couldn't map the answer, or one with nothing valid", () => {
    expect(salvageClarificationPatch({ ...noPatch, unmapped: true, devices: [{ item: "x", quantity: "a lot" }] })).toBeNull();
    expect(salvageClarificationPatch({ ...noPatch, devices: [{ item: "x", quantity: "a lot" }] })).toBeNull();
    expect(salvageClarificationPatch("not a patch")).toBeNull();
  });
});

// Staging smoke, Biscuit Belly (2026-11-12): labeled "audio/video", an amplifier swap priced a TV mount and WattBox.
describe("an amplifier job the model labels audio/video", () => {
  const systems = (functional_systems: string[], requested_changes: string[]) =>
    normalizeExtraction(completeExtraction({ functional_systems, requested_changes, requested_quantities: [] })).scope.functional_systems;
  it("is music through the house when no request names a TV", () => {
    expect(systems(["Audio/video"], ["Replace the amplifier for the existing ceiling speakers"])).toEqual(["whole_home_audio"]);
  });
  it("stays a TV job when a request names the TV", () => {
    expect(systems(["Audio/video"], ["Mount the 65-inch TV", "Add an amp for the TV's speakers"])).toContain("audio_video");
  });
});

// Weekly learn follow-up, 2026-12-21: on Dillon's camera job (2026-12-18) three tries to add a switch back changed nothing, because
// the earlier removal kept taking it out.
describe("a device the rep removed and adds back", () => {
  const left = (excluded: string[], change: string, added: string[] = []) => {
    const before = completeExtraction({ excluded_scope: excluded });
    const after = { ...structuredClone(before), excluded_scope: [...excluded, ...added] };
    return withoutReadded(before, after, change).excluded_scope;
  };
  it("is no longer excluded, however the rep words it", () => {
    for (const change of ["add 1 8 port managed network switch", "adding quantity 1 of a araknes 8 port managed switch", "add the PoE switch back", "put the switch back"]) {
      expect(left(["PoE switch"], change), change).toEqual([]);
      expect(left(["network switch"], change), change).toEqual([]);
    }
    expect(left(["6 Lutron switches", "Painting"], "add 3 Lutron switches")).toEqual(["Painting"]);
    expect(left(["Halo remote"], "Add the Halo remote and a second Apple TV")).toEqual([]);
  });
  it("stays excluded when the change adds something else, or names it only in passing", () => {
    expect(left(["6 Lutron switches"], "add an Araknis 8 port switch")).toEqual(["6 Lutron switches"]);
    expect(left(["PoE switch"], "add 2 smart light switches")).toEqual(["PoE switch"]);
    expect(left(["TV mount"], "add a soundbar mount")).toEqual(["TV mount"]);
    expect(left(["Router"], "add 2 eeros to the customer's router")).toEqual(["Router"]);
    expect(left(["Router"], "add 2 eeros, customer has their own router")).toEqual(["Router"]);
    expect(left(["Keypad"], "don't add the keypad")).toEqual(["Keypad"]);
    // A removal in the same change is the newest word on it.
    expect(left([], "add 2 cameras and leave out the switch", ["switch"])).toEqual(["switch"]);
  });
});
