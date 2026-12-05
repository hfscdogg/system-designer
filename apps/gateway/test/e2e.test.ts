import { beforeEach, describe, expect, it } from "vitest";
import { FakeChannelAdapter, type View } from "@sd/channels";
import type { ClarificationInterpreter, ScopeExtractor } from "@sd/llm";
import { checkRetainerPayments, createActivities, followUpFinalQuotes, InlineWorkflows, readFinalQuote } from "@sd/worker";
import { recordingQboClient, type QboClient } from "@sd/qbo";
import { completeExtraction, noPatch } from "../../../packages/core/test/fixtures.ts";
import { TEST_POLICY, testStore } from "../../../packages/store/test/helpers.ts";
import { recordedDToolsReader, recordingDToolsWriter, type DToolsWriter } from "@sd/dtools";
import { loadPatterns, patternRecordIds, selectPattern, type CustomerProposal, type PatternSpec, type Proposal, type Selection } from "@sd/build";
import { CATALOG, product, testPattern } from "../../../packages/build/test/fixtures.ts";
import { htmlToPdf, preflightPdf } from "@sd/render";
import { sha256Hex } from "@sd/core";
import type { DToolsReader } from "@sd/dtools";

const PIXEL = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="), (ch) => ch.charCodeAt(0));
import { handleGoogleChat, type GatewayDeps } from "../src/handler.ts";
import { learnReport, runsCsv, scoreRuns } from "../src/report.ts";
import { exportRunlog, type RunlogRow } from "../src/runlog-export.ts";
import { prepareSmoke, runSmoke, SMOKE_PERSON, SMOKE_SCENARIOS, type SmokeScenario } from "../src/smoke.ts";

const SPACE = "spaces/A";
const THREAD = "spaces/A/threads/T";
let seq = 0;

function chatMessage(text: string, opts: { user?: string; thread?: string; space?: string; dm?: boolean; id?: string } = {}) {
  const space = opts.space ?? SPACE;
  return {
    type: "MESSAGE",
    eventTime: "2026-10-05T12:00:00Z",
    space: { name: space, spaceType: opts.dm ? "DIRECT_MESSAGE" : "SPACE" },
    message: {
      name: opts.id ?? `${space}/messages/m${++seq}`,
      text,
      argumentText: text,
      createTime: "2026-10-05T12:00:00Z",
      sender: { name: opts.user ?? "users/zack", displayName: "Someone", type: "HUMAN" },
      thread: { name: opts.thread ?? THREAD },
    },
  };
}

function click(receiptId: string, scopeHash: string, user = "users/zack", thread = THREAD) {
  return {
    type: "CARD_CLICKED",
    eventTime: `2026-10-05T12:0${++seq % 10}:00Z`,
    space: { name: SPACE, spaceType: "SPACE" },
    message: { name: `${SPACE}/messages/app-x`, thread: { name: thread } },
    user: { name: user, type: "HUMAN" },
    common: { invokedFunction: "approve_scope", parameters: { receipt_id: receiptId, scope_hash: scopeHash } },
  };
}

function answerClick(receiptId: string, field: string, values: string[], user = "users/zack") {
  const single = values.length === 1 && !["functional_systems", "service_categories", "room_types"].includes(field);
  return {
    type: "CARD_CLICKED",
    eventTime: `2026-10-05T12:1${++seq % 10}:00Z`,
    space: { name: SPACE, spaceType: "SPACE" },
    message: { name: `${SPACE}/messages/app-q${seq}`, thread: { name: THREAD } },
    user: { name: user, type: "HUMAN" },
    common: {
      invokedFunction: "answer_question",
      parameters: { receipt_id: receiptId, field, ...(single ? { value: values[0]! } : {}) },
      ...(single ? {} : { formInputs: { answer: { stringInputs: { value: values } } } }),
    },
  };
}

function controlClick(control: string, ref: string, user = "users/zack") {
  return {
    type: "CARD_CLICKED",
    eventTime: `2026-10-05T12:2${++seq % 10}:00Z`,
    space: { name: SPACE, spaceType: "SPACE" },
    message: { name: `${SPACE}/messages/app-c${seq}`, thread: { name: THREAD } },
    user: { name: user, type: "HUMAN" },
    common: { invokedFunction: "conversation_control", parameters: { control, ref } },
  };
}

interface BuildOptions {
  catalog?: Record<string, unknown>;
  dtools?: DToolsReader & { calls: string[] };
  patterns?: PatternSpec[];
  policy?: boolean | Record<string, unknown>;
  writer?: DToolsWriter;
  qbo?: QboClient;
}

async function setup(extractions: unknown[] = [], patches: unknown[] = [], build: BuildOptions = {}) {
  const { store, db } = await testStore();
  if (build.policy !== false) await store.publishPolicy(typeof build.policy === "object" ? build.policy : TEST_POLICY, "henry", "test policy");
  const chat = new FakeChannelAdapter();
  const extractor: ScopeExtractor = {
    extract: async () => {
      const next = extractions.shift();
      if (next instanceof Error) throw next; // simulates an activity that keeps failing
      return { raw: next, model: "fake-model" };
    },
  };
  const interpreter: ClarificationInterpreter = { interpret: async () => ({ raw: patches.shift(), model: "fake-model" }) };
  const dtools = build.dtools ?? recordedDToolsReader(build.catalog ?? CATALOG);
  const acts = createActivities({
    store,
    adapters: { google_chat: chat },
    extractor,
    interpreter,
    dtools,
    dtoolsWriter: build.writer ?? null,
    qbo: build.qbo ?? null,
    patterns: build.patterns ?? [testPattern()],
    renderPdf: (html) => htmlToPdf(html),
    // Only the panel has a reachable image; everything else must show IMAGE PENDING.
    fetchImage: async (url) => (url.includes("PANEL") ? { bytes: PIXEL, contentType: "image/png" } : null),
  });
  const workflows = new InlineWorkflows(acts);
  const deps: GatewayDeps = { store, workflows, verifyGoogleChat: async (h) => h === "Bearer good" };
  const send = async (event: unknown, authorization = "Bearer good") => {
    const res = await handleGoogleChat(deps, { authorization, body: new TextEncoder().encode(JSON.stringify(event)) });
    // Let any run touched by this event reach its next wait point.
    for (const r of await store.listRunsForPerson("zack", 20)) await workflows.settled(r.id);
    return res;
  };
  const receipts = () => chat.list().map((m) => m.view).filter((v): v is Extract<View, { kind: "receipt" }> => v.kind === "receipt");
  const questions = () => chat.list().map((m) => m.view).filter((v): v is Extract<View, { kind: "question" }> => v.kind === "question");
  const statusCard = () => chat.list().find((m) => m.view.kind === "status")?.view as Extract<View, { kind: "status" }> | undefined;
  const texts = () => chat.list().map((m) => m.view).filter((v): v is Extract<View, { kind: "text" }> => v.kind === "text").map((v) => v.text);
  /** What each message or action card says, in order. */
  const said = () => chat.list().map((m) => m.view).flatMap((v) => (v.kind === "text" || v.kind === "budget_actions" ? [v.text] : []));
  const actions = () => chat.list().map((m) => m.view).filter((v): v is Extract<View, { kind: "budget_actions" }> => v.kind === "budget_actions");
  return { store, db, chat, workflows, send, receipts, questions, statusCard, texts, said, actions, dtools, acts };
}

beforeEach(() => {
  seq = 0;
});

describe("Google Chat → scope approval vertical slice", () => {
  it("captures, clarifies, publishes receipts verbatim and approves via the button", async () => {
    // Only what can't be inferred is asked: here the client and the market. The budget and date are assumed.
    const partial = completeExtraction({ client: null, market: "not_provided", budget: { status: "not_provided", amount_usd: null }, target_installation_date: null });
    const t = await setup([partial], [{ ...noPatch, client: "Smith Family", market: "residential" }]);

    expect(await t.send(chatMessage("Old alarm needs modernizing…"))).toEqual({ status: 200, body: {} });
    // Open questions are asked one at a time; the receipt rides along verbatim.
    expect(t.receipts()).toHaveLength(0);
    const q = t.questions();
    expect(q).toHaveLength(1);
    expect(q[0]).toMatchObject({ field: "client", remaining: 2, choices: null });
    expect(q[0]!.lines[1]).toBe("Status: NEEDS_CLARIFICATION");
    expect(q[0]!.lines).toEqual(expect.arrayContaining(["Budget: unknown (assumed)", "Target install: unknown (assumed)"]));
    expect(t.statusCard()?.steps.map((s) => s.state)).toEqual(["done", "done", "active", "pending", "pending", "pending", "pending", "pending"]);

    // One typed reply can answer several questions.
    await t.send(chatMessage("It's the Smith family, residential"));
    const r = t.receipts();
    expect(r).toHaveLength(1);
    const v2 = r[0]!;
    expect(v2.status).toBe("AWAITING_APPROVAL");
    expect(v2.lines).toContain("Client: Smith Family");
    expect(v2.lines.at(-1)).toBe(`To approve: Approve scope ${v2.receiptId}`);

    const res = await t.send(click(v2.approve!.receiptId, v2.approve!.scopeHash));
    expect(res.body).toEqual({ text: `✅ Scope ${v2.receiptId} approved by Zack Reichert.` });
    const runs = await t.store.listRunsForPerson("zack");
    expect(runs).toHaveLength(1);
    expect(runs[0]!.state).toBe("READY_HELD");
    expect(await t.workflows.result(runs[0]!.id)).toMatchObject({ state: "READY_HELD", receiptId: v2.receiptId });
    expect(t.statusCard()?.steps.map((s) => s.state)).toEqual(Array(8).fill("done"));
    expect(t.statusCard()?.note).toBe("Held for internal review — not sent to the customer.");
    const summary = t.texts().find((x) => x.startsWith("Proposal validated"));
    expect(summary).toContain("Proposal validated for Smith Family.");
    // Zack's round 3 (2026-10-13): no "Total (total)"; why the total is withheld, and what was priced, model × count.
    // Kept door contacts are field-tested, not a reason to withhold the total (McGetrick, 2026-10-15).
    expect(summary).toContain("Priced so far $3,099.00 — total withheld: tax TBD.");
    expect(summary).toContain("Items:\n• TestCo PANEL-1 × 1\n• TestCo KEYPAD-1 × 1");
    expect(summary).not.toMatch(/\+\d+ more/);

    const events = (await t.store.listEvents(runs[0]!.id)).map((e) => e.type);
    expect(events).toEqual(
      expect.arrayContaining(["run_started", "scope_extracted", "receipt_published", "clarification_applied", "scope_approved", "build_acquired", "artifact_published", "held_handoff"]),
    );
    // Exactly one status card, edited in place.
    expect(t.chat.list().filter((m) => m.view.kind === "status")).toHaveLength(1);
  });

  it("asks one question at a time, recommends an answer, and takes taps without a model", async () => {
    const partial = completeExtraction({ market: "not_provided", functional_systems: [], existing_detectors: "not_provided" });
    const t = await setup([partial]);
    await t.send(chatMessage("Smith family wants their old alarm modernized…"));
    let q = t.questions().at(-1)!;
    expect(q).toMatchObject({ field: "functional_systems", remaining: 2, choices: { multi: true } });

    // Someone else, an empty pick, an older card, or a value that isn't offered changes nothing.
    expect((await t.send(answerClick(q.receiptId, "functional_systems", ["security", "smoke detectors"], "users/henry"))).body).toEqual({
      text: "Only the person who made this request can answer its questions.",
    });
    expect((await t.send(answerClick(q.receiptId, "functional_systems", []))).body).toEqual({ text: "Pick at least one option, then tap Done." });
    expect((await t.send(answerClick(q.receiptId, "functional_systems", ["pool heater"]))).body).toEqual({ text: "That isn't one of the choices. Pick from the card, or type your answer." });

    const systems = ["security", "monitoring", "smoke detectors", "carbon monoxide detectors", "thermostats", "video doorbell"];
    expect((await t.send(answerClick(q.receiptId, "functional_systems", systems))).body).toEqual({
      text: "✓ Security / alarm, Alarm monitoring, Smoke detection, CO detection, Thermostats, Video doorbell",
    });
    expect((await t.send(answerClick(q.receiptId, "functional_systems", systems))).body).toEqual({ text: "That question was already answered. Use the latest card." });

    q = t.questions().at(-1)!;
    expect(q).toMatchObject({ field: "market", remaining: 2 });
    expect(q.choices!.options[0]).toEqual({ value: "residential", label: "Residential", recommended: true });
    expect((await t.send(answerClick(q.receiptId, "market", ["residential"]))).body).toEqual({ text: "✓ Residential" });

    // Smoke/CO detection is now in scope, so the detector question follows.
    q = t.questions().at(-1)!;
    expect(q).toMatchObject({ field: "existing_detectors", remaining: 1 });
    expect(q.choices!.options.find((o) => o.recommended)?.value).toBe("replace");
    await t.send(answerClick(q.receiptId, "existing_detectors", ["replace"]));

    const [receipt] = t.receipts();
    expect(receipt!.status).toBe("AWAITING_APPROVAL");
    expect(receipt!.lines).toEqual(expect.arrayContaining(["Market: residential", "Existing smoke/CO detectors: replace with new"]));
    const [run] = await t.store.listRunsForPerson("zack");
    const events = await t.store.listEvents(run!.id);
    expect(events.filter((e) => e.type === "answer_applied").map((e) => e.data.field)).toEqual(["functional_systems", "market", "existing_detectors"]);
    expect(events.some((e) => e.type === "answer_applied" && "model" in e.data)).toBe(false);
  });

  it("reads a scope sent after a contact-only first message together with it, as one request (Zack's test round)", async () => {
    // The first message is only who and where: the model finds no systems, so the receipt asks for them.
    const contactOnly = completeExtraction({ functional_systems: [], requested_changes: [], service_categories: [] });
    const t = await setup([contactOnly, completeExtraction()]);
    await t.send(chatMessage("Rick Crowder, 100 Main St, Richmond VA 23220. Residential."));
    expect(t.questions().at(-1)).toMatchObject({ field: "functional_systems" });
    // The next message is the request itself: both are read again as one message, not patched onto the empty scope.
    await t.send(chatMessage("Replace the legacy alarm panel and keypads, add glass-break sensors, smoke and CO detectors."));
    const receipt = t.receipts().at(-1)!;
    expect(receipt.status).toBe("AWAITING_APPROVAL");
    expect(receipt.lines.join("\n")).not.toMatch(/needed|Which systems/i);
    const [run] = await t.store.listRunsForPerson("zack");
    const replies = (await t.store.listArtifacts(run!.id)).filter((a) => a.stage === "model");
    const inputs = await Promise.all(replies.map((a) => t.store.readArtifact<{ kind: string; input: { text: string } }>(run!.id, "model", a.name)));
    expect(inputs.map((r) => r!.kind)).toEqual(["extraction", "extraction"]);
    expect(inputs.map((r) => r!.input.text)).toContain("Rick Crowder, 100 Main St, Richmond VA 23220. Residential.\n\nReplace the legacy alarm panel and keypads, add glass-break sensors, smoke and CO detectors.");
  });

  it("accepts the text approval form", async () => {
    const t = await setup([completeExtraction()]);
    await t.send(chatMessage("Smith security upgrade"));
    const [receipt] = t.receipts();
    const res = await t.send(chatMessage(`Approve scope ${receipt!.receiptId}`));
    expect(res.body).toMatchObject({ text: expect.stringContaining("approved") });
    expect((await t.store.listRunsForPerson("zack"))[0]!.state).toBe("READY_HELD");
  });

  it("ignores a replayed provider message: one run, one receipt", async () => {
    const t = await setup([completeExtraction(), completeExtraction()]);
    const msg = chatMessage("Smith security upgrade", { id: "spaces/A/messages/dup" });
    await t.send(msg);
    await t.send(msg);
    expect(await t.store.listRunsForPerson("zack")).toHaveLength(1);
    expect(t.receipts()).toHaveLength(1);
  });

  it("rejects requests without a valid Google token", async () => {
    const t = await setup();
    expect((await t.send(chatMessage("hi"), "Bearer forged")).status).toBe(401);
    expect((await t.send(chatMessage("hi"), "")).status).toBe(401);
  });

  it("refuses unknown people and non-allowed spaces, but allows DMs with known people", async () => {
    const t = await setup([completeExtraction()]);
    expect((await t.send(chatMessage("hi", { user: "users/stranger" }))).body).toMatchObject({ text: expect.stringContaining("not set up") });
    expect((await t.send(chatMessage("hi", { space: "spaces/CUSTOMER" }))).body).toMatchObject({ text: expect.stringContaining("isn't approved") });
    expect(await t.store.listRunsForPerson("zack")).toHaveLength(0);
    await t.send(chatMessage("Smith security upgrade", { space: "spaces/DM-ZACK", dm: true, thread: "spaces/DM-ZACK/threads/x" }));
    const runs = await t.store.listRunsForPerson("zack");
    expect(runs).toHaveLength(1);
    expect(runs[0]!.thread_id).toBe("spaces/DM-ZACK");
  });

  it("only the requester can approve, only from the run's thread, only the latest receipt", async () => {
    const t = await setup(
      [completeExtraction()],
      [{ ...noPatch, budget: { status: "known", amount_usd: 50000 } }],
    );
    await t.send(chatMessage("Smith security upgrade"));
    const v1 = t.receipts()[0]!;
    expect((await t.send(click(v1.receiptId, v1.approve!.scopeHash, "users/henry"))).body).toMatchObject({ text: expect.stringContaining("only the requester") });
    expect((await t.send(click(v1.receiptId, v1.approve!.scopeHash, "users/zack", "spaces/A/threads/OTHER"))).body).toMatchObject({ text: expect.stringContaining("can't accept") });

    await t.send(chatMessage("Budget is $50k"));
    const v2 = t.receipts()[1]!;
    expect(v2.lines).toContain("Budget: $50,000");
    expect((await t.send(click(v1.receiptId, v1.approve!.scopeHash))).body).toMatchObject({ text: expect.stringContaining("not the latest receipt") });
    expect((await t.send(click(v2.receiptId, "sha256:forged"))).body).toMatchObject({ text: expect.stringContaining("scope hash") });
    expect((await t.store.listRunsForPerson("zack"))[0]!.state).toBe("AWAITING_SCOPE_APPROVAL");
    expect((await t.send(click(v2.receiptId, v2.approve!.scopeHash))).body).toMatchObject({ text: expect.stringContaining("approved") });
    expect((await t.send(click(v2.receiptId, v2.approve!.scopeHash))).body).toMatchObject({ text: expect.stringContaining("already approved") });
  });

  it("a session reset closes the run and its receipt can no longer be approved", async () => {
    const t = await setup([completeExtraction()]);
    await t.send(chatMessage("Smith security upgrade"));
    const v1 = t.receipts()[0]!;
    expect((await t.send(chatMessage("reset"))).body).toMatchObject({ text: expect.stringContaining("Cleared") });
    const [run] = await t.store.listRunsForPerson("zack");
    expect(run!.state).toBe("STALE");
    expect(await t.workflows.result(run!.id)).toMatchObject({ state: "STALE" });
    expect((await t.send(click(v1.receiptId, v1.approve!.scopeHash))).body).toMatchObject({ text: expect.stringContaining("can't accept") });
  });

  it("blocks the run when the model authors authority fields, and says nothing was sent", async () => {
    const t = await setup([{ ...completeExtraction(), approved_by: "zack" }, { ...completeExtraction(), route: "x" }]);
    await t.send(chatMessage("Smith security upgrade"));
    const [run] = await t.store.listRunsForPerson("zack");
    expect(run!.state).toBe("BLOCKED");
    expect(t.receipts()).toHaveLength(0);
    expect(t.texts().at(-1)).toContain("Nothing was sent anywhere");
    expect(t.statusCard()?.steps[1]!.state).toBe("failed");
  });

  it("does not let another person's message clarify someone else's open request", async () => {
    const t = await setup([completeExtraction()]);
    await t.send(chatMessage("Smith security upgrade"));
    const res = await t.send(chatMessage("budget is $1", { user: "users/henry" }));
    expect(res.body).toMatchObject({ text: expect.stringContaining("someone else") });
    expect(t.receipts()).toHaveLength(1);
  });

  it("tells the requester when a clarification cannot be mapped", async () => {
    const t = await setup([completeExtraction()], [{ ...noPatch, unmapped: true }]);
    await t.send(chatMessage("Smith security upgrade"));
    await t.send(chatMessage("what's for lunch"));
    expect(t.texts().at(-1)).toContain("I couldn't place \"what's for lunch\" in the scope");
    expect(t.receipts()).toHaveLength(1);
  });

  it("asks the model again when its first reading of an answer comes back unmapped", async () => {
    // Staging smoke, 2026-11-09: a revision the model placed in two runs came back unmapped in the third.
    const partial = completeExtraction({ client: null });
    const t = await setup([partial], [{ ...noPatch, unmapped: true }, { ...noPatch, client: "Smith Family" }]);
    await t.send(chatMessage("Old alarm needs modernizing…"));
    await t.send(chatMessage("it's for the Smith Family"));
    expect(t.texts().join("\n")).not.toContain("I couldn't place");
    expect(t.receipts().at(-1)!.lines).toContain("Client: Smith Family");
  });

  it("applies what every reading wrote correctly when each one also restates a list wrongly", async () => {
    // Staging smoke, 2026-11-10: a revision refused twice; one malformed device list shouldn't discard the change.
    const bad = { ...noPatch, client: "Smith Family", devices: [{ item: "linear lighting", room: "kitchen", quantity: "10 ft", supplied_by: "livewire", existing: false }] };
    const t = await setup([completeExtraction({ client: null })], [bad, bad]);
    await t.send(chatMessage("Old alarm needs modernizing…"));
    await t.send(chatMessage("it's for the Smith Family"));
    expect(t.texts().join("\n")).not.toContain("I couldn't place");
    expect(t.receipts().at(-1)!.lines).toContain("Client: Smith Family");
    const run = (await t.store.listRunsForPerson("zack"))[0]!;
    expect((await t.store.listEvents(run.id)).find((e) => e.type === "clarification_salvaged")?.data).toMatchObject({ dropped: ["devices"] });
  });

  it("answers help and status without starting a run", async () => {
    const t = await setup();
    expect((await t.send(chatMessage("help"))).body).toMatchObject({ text: expect.stringContaining("scope receipt") });
    expect((await t.send(chatMessage("status"))).body).toEqual({ text: "You have no proposal runs yet." });
    expect(await t.store.listRunsForPerson("zack")).toHaveLength(0);
  });

  it("answers \"hi\", \"test\" or a bare mention with an example request, without opening a run (Dec 4 review: 11 of 25 stale runs)", async () => {
    const t = await setup([completeExtraction()]);
    for (const text of ["hi", "Hi", "test", "@System Designer", "Hi TEST JOB", "hello there!"]) {
      expect((await t.send(chatMessage(text))).body, text).toMatchObject({ text: expect.stringContaining("For example:") });
    }
    expect(await t.store.listRunsForPerson("zack")).toHaveLength(0);
    // A real request still starts a run.
    await t.send(chatMessage("Hi, Smith security upgrade"));
    expect(await t.store.listRunsForPerson("zack")).toHaveLength(1);
    expect(t.receipts()).toHaveLength(1);
  });

  it("blocks the build when no D-Tools record can be read, and keeps the run for review", async () => {
    // One missing record lists its device to price (below); with none readable there is no budget to make.
    const t = await setup([completeExtraction()], [], { catalog: {} });
    await t.send(chatMessage("Smith security upgrade"));
    const [receipt] = t.receipts();
    await t.send(click(receipt!.receiptId, receipt!.approve!.scopeHash));
    const [run] = await t.store.listRunsForPerson("zack");
    expect(run!.state).toBe("BLOCKED");
    expect(t.said().at(-1)).toContain("Nothing was sent to a customer or written to D-Tools");
    expect(t.statusCard()?.steps[5]!.state).toBe("failed");
    // The approved scope isn't a dead end: the card offers Revise and New request, with no retainer to collect.
    expect(t.actions().at(-1)).toMatchObject({ runId: run!.id, retainer: false });
    expect((await t.send(controlClick("revise_budget", run!.id))).body).toMatchObject({ text: expect.stringMatching(/^What should change\?/) });
  });

  it("blocks at validation when no commercial policy has been published", async () => {
    const t = await setup([completeExtraction()], [], { policy: false });
    await t.send(chatMessage("Smith security upgrade"));
    const [receipt] = t.receipts();
    await t.send(click(receipt!.receiptId, receipt!.approve!.scopeHash));
    const [run] = await t.store.listRunsForPerson("zack");
    expect(run!.state).toBe("BLOCKED");
    expect(t.said().at(-1)).toContain("no commercial policy is configured");
  });

  it("blocks scopes with no approved architecture pattern and asks for Zack's review", async () => {
    const t = await setup([completeExtraction({ functional_systems: ["home theater"] })]);
    await t.send(chatMessage("Smith theater"));
    const [receipt] = t.receipts();
    await t.send(click(receipt!.receiptId, receipt!.approve!.scopeHash));
    expect(t.said().at(-1)).toContain("Zack needs to review");
    expect(t.dtools.calls).toEqual([]);
  });

  it("reads each D-Tools record once to build and once to refresh, and builds once", async () => {
    const t = await setup([completeExtraction()]);
    await t.send(chatMessage("Smith security upgrade"));
    const [receipt] = t.receipts();
    await t.send(click(receipt!.receiptId, receipt!.approve!.scopeHash));
    await t.send(click(receipt!.receiptId, receipt!.approve!.scopeHash));
    const perRecord = Object.values(t.dtools.calls.reduce<Record<string, number>>((m, id) => ((m[id] = (m[id] ?? 0) + 1), m), {}));
    expect(new Set(perRecord)).toEqual(new Set([2]));
    const [run] = await t.store.listRunsForPerson("zack");
    const builds = await t.db.query(`SELECT 1 FROM builds WHERE run_id = $1`, [run!.id]);
    expect(builds.rows).toHaveLength(1);
    const customer = await t.store.readArtifact<Record<string, unknown>>(run!.id, "validate", "customer_view");
    expect(JSON.stringify(customer)).not.toMatch(/cost|margin/i);
  });

  it("replaying every build stage after success (lost activity results) changes nothing", async () => {
    const t = await setup([completeExtraction()]);
    await t.send(chatMessage("Smith security upgrade"));
    const [receipt] = t.receipts();
    await t.send(click(receipt!.receiptId, receipt!.approve!.scopeHash));
    const [run] = await t.store.listRunsForPerson("zack");
    const before = await t.db.query(`SELECT stage, name, sha256 FROM artifacts WHERE run_id = $1 ORDER BY stage, name`, [run!.id]);
    const messages = t.chat.list().length;
    for (const stage of ["prebuild", "admitCatalog", "compileSelection", "bindProposal", "validate"] as const) {
      expect(await t.acts.buildStage({ runId: run!.id, stage })).toMatchObject({ ok: true });
    }
    const after = await t.db.query(`SELECT stage, name, sha256 FROM artifacts WHERE run_id = $1 ORDER BY stage, name`, [run!.id]);
    expect(after.rows).toEqual(before.rows);
    expect((await t.store.getRun(run!.id)).state).toBe("READY_HELD");
    expect(t.chat.list()).toHaveLength(messages);
  });

  it("posts exactly one held PDF that independently passes preflight and matches the recorded hand-off", async () => {
    const t = await setup([completeExtraction()]);
    await t.send(chatMessage("Smith security upgrade"));
    const [receipt] = t.receipts();
    await t.send(click(receipt!.receiptId, receipt!.approve!.scopeHash));
    const [run] = await t.store.listRunsForPerson("zack");
    expect(run!.state).toBe("READY_HELD");
    expect(t.chat.files).toHaveLength(1);
    const posted = t.chat.files[0]!;
    expect(posted.thread).toEqual({ platform: "google_chat", spaceId: SPACE, threadId: THREAD });
    expect(posted.file.filename).toBe("Livewire-UNASSIGNED-conceptual-budget.pdf");
    expect(posted.file.text).toContain("not sent to the customer");

    const customer = (await t.store.readArtifact<any>(run!.id, "validate", "customer_view"))!;
    const independent = await preflightPdf(posted.file.bytes, { customer, runId: run!.id, sha256: sha256Hex(posted.file.bytes) });
    expect(independent.failures).toEqual([]);
    const handoff = await t.store.getHandoff(run!.id);
    expect(handoff).toEqual({ pdf_sha256: sha256Hex(posted.file.bytes), provider_message_id: posted.messageId });

    // The confidential report is stored but never posted.
    expect(await t.store.readArtifact(run!.id, "internal", "financial_report")).toMatchObject({ run_id: run!.id });
    const everything = JSON.stringify(t.chat.list());
    expect(everything).not.toMatch(/gross_margin|cost_cents|financial_report/);
    const manifest = await t.store.readArtifact<any>(run!.id, "packet", "manifest");
    expect(manifest).toMatchObject({ run_id: run!.id, pdf_sha256: handoff!.pdf_sha256, provider_message_id: posted.messageId, models: ["fake-model"] });
    expect(manifest.artifacts.map((a: any) => `${a.stage}/${a.name}`)).toEqual(expect.arrayContaining(["render/pdf", "preflight/result", "internal/financial_report", "validate/result"]));
  });

  it("stops for reconciliation when a D-Tools record changes before the PDF is made", async () => {
    const base = recordedDToolsReader(CATALOG);
    const seen = new Map<string, number>();
    const panelId = Object.keys(CATALOG)[0]!;
    const changing: DToolsReader & { calls: string[] } = {
      calls: base.calls,
      async getProduct(id) {
        seen.set(id, (seen.get(id) ?? 0) + 1);
        if (id === panelId && seen.get(id)! > 1) {
          return recordedDToolsReader({ [id]: { ...(CATALOG[id] as object), unitPrice: 999 } }).getProduct(id);
        }
        return base.getProduct(id);
      },
    };
    const t = await setup([completeExtraction()], [], { dtools: changing });
    await t.send(chatMessage("Smith security upgrade"));
    const [receipt] = t.receipts();
    await t.send(click(receipt!.receiptId, receipt!.approve!.scopeHash));
    const [run] = await t.store.listRunsForPerson("zack");
    expect(run!.state).toBe("RECONCILIATION_REQUIRED");
    expect(t.chat.files).toHaveLength(0);
    expect(t.texts().at(-1)).toContain("TestCo PANEL-1 changed in D-Tools");
    expect(await t.store.readBinaryArtifact(run!.id, "render", "pdf")).toBeNull();
  });

  it("a standard record D-Tools can't read lists that device to price and still posts the budget (Zack's Standon job, 2026-10-27)", async () => {
    // One record used to stop the whole run at catalog admission, even for a device the job didn't use.
    const glass = "44444444-4444-4444-8444-444444444444";
    const { [glass]: _missing, ...rest } = CATALOG as Record<string, unknown>;
    const t = await setup([completeExtraction()], [], { dtools: recordedDToolsReader(rest) });
    await t.send(chatMessage("Smith security upgrade"));
    const [receipt] = t.receipts();
    await t.send(click(receipt!.receiptId, receipt!.approve!.scopeHash));
    const [run] = await t.store.listRunsForPerson("zack");
    expect(run!.state).toBe("READY_HELD");
    expect(t.chat.files).toHaveLength(1);
    const customer = (await t.store.readArtifact<CustomerProposal>(run!.id, "validate", "customer_view"))!;
    expect(customer.sections.flatMap((s) => s.items).some((i) => i.model === "GLASS-1")).toBe(false);
    expect(customer.remaining_verification.some((v) => /can't be read; priced in the final proposal/.test(v))).toBe(true);
  });

  it("handles Workspace add-on events end to end and wraps replies for them", async () => {
    const t = await setup([completeExtraction()]);
    const addon = (text: string, id: string) => ({
      commonEventObject: { hostApp: "CHAT" },
      chat: {
        user: { name: "users/zack", type: "HUMAN" },
        eventTime: "2026-10-05T12:00:00Z",
        messagePayload: { space: { name: SPACE, spaceType: "SPACE" }, message: { name: id, text, sender: { name: "users/zack", type: "HUMAN" }, thread: { name: THREAD } } },
      },
    });
    expect((await t.send(addon("help", `${SPACE}/messages/h1`))).body).toMatchObject({
      hostAppDataAction: { chatDataAction: { createMessageAction: { message: { text: expect.stringContaining("scope receipt") } } } },
    });
    await t.send(addon("Smith security upgrade", `${SPACE}/messages/a1`));
    const [receipt] = t.receipts();
    const res = await t.send({
      commonEventObject: { parameters: { action: "approve_scope", receipt_id: receipt!.receiptId, scope_hash: receipt!.approve!.scopeHash } },
      chat: { user: { name: "users/zack", type: "HUMAN" }, eventTime: "2026-10-05T12:02:00Z", buttonClickedPayload: { space: { name: SPACE, spaceType: "SPACE" }, message: { name: `${SPACE}/messages/app-x`, thread: { name: THREAD } } } },
    });
    expect(JSON.stringify(res.body)).toContain("approved by Zack Reichert");
    expect((await t.store.listRunsForPerson("zack"))[0]!.state).toBe("READY_HELD");
  });
});

describe("a new request sent while another waits (Zack's Giessel/Dunham job, 2026-10-26)", () => {
  // run_df1c3f43: the Dunham/Jinny's intake landed in the Giessel thread while it waited, and was read as Giessel's answer.
  const giessel = () => completeExtraction({ client: "Andrew Giessel" });
  const dunham = () => completeExtraction({ client: "Mark Dunham & Jinny" });
  const runs = async (t: Awaited<ReturnType<typeof setup>>) => (await t.store.listRunsForPerson("zack", 10)).reverse(); // oldest first

  it('"New request: …" closes the open request and starts this one', async () => {
    const t = await setup([giessel(), dunham()]);
    await t.send(chatMessage("Andrew Giessel: Cat6 home runs to a keystone patch panel"));
    const old = t.receipts()[0]!;
    const fresh = chatMessage("New request: Mark Dunham & Jinny, replace two dome cameras with Luma cameras");
    const res = await t.send(fresh);
    expect(res.body).toEqual({ text: "Closed the open request for Andrew Giessel. Working on this new request now." });
    // Chat redelivers the same message: the new request stays open.
    expect((await t.send(fresh)).body).toEqual({});
    const [first, second] = await runs(t);
    expect(first!.state).toBe("STALE");
    expect(second!.state).toBe("AWAITING_SCOPE_APPROVAL");
    expect(t.receipts().at(-1)!.lines).toContain("Client: Mark Dunham & Jinny");
    // The closed request's receipt can no longer be approved.
    expect((await t.send(click(old.receiptId, old.approve!.scopeHash))).body).toMatchObject({ text: expect.stringContaining("can't accept") });
  });

  it('"new request" alone closes the open request and waits for the next message', async () => {
    const t = await setup([giessel(), dunham()]);
    await t.send(chatMessage("Andrew Giessel: Cat6 home runs to a keystone patch panel"));
    expect((await t.send(chatMessage("new request"))).body).toEqual({ text: "Closed the open request for Andrew Giessel. Send the new request whenever you're ready." });
    await t.send(chatMessage("Mark Dunham & Jinny: Luma cameras"));
    const [first, second] = await runs(t);
    expect([first!.state, second!.state]).toEqual(["STALE", "AWAITING_SCOPE_APPROVAL"]);
  });

  it("asks when a message names another client, and starts it as a new request on a tap", async () => {
    const t = await setup([giessel(), dunham()]);
    await t.send(chatMessage("Andrew Giessel: Cat6 home runs to a keystone patch panel"));
    const res = await t.send(chatMessage("Client: Mark Dunham & Jinny\nReplace the front desk and back room dome cameras with Luma cameras"));
    const body = res.body as { fallbackText: string; cardsV2: Array<{ card: unknown }> };
    expect(body.fallbackText).toBe(
      "This names Mark Dunham & Jinny, but the open request is for Andrew Giessel. Is it an answer to my questions, or a new request? A new request closes the open one.",
    );
    const buttons = JSON.stringify(body.cardsV2);
    expect(buttons).toContain("Answer to my questions");
    expect(buttons).toContain('"intake_new"');
    // Nothing is read into the open request until the rep chooses.
    expect((await runs(t)).map((r) => r.state)).toEqual(["AWAITING_SCOPE_APPROVAL"]);
    const intakeId = JSON.parse(buttons).flatMap((c: any) => c.card.sections[0].widgets[1].buttonList.buttons).find((b: any) => b.text === "New request").onClick.action.parameters.find((p: any) => p.key === "ref").value;
    expect((await t.send(controlClick("intake_new", intakeId))).body).toEqual({ text: "Closed the open request for Andrew Giessel. Working on this new request now." });
    const [first, second] = await runs(t);
    expect([first!.state, second!.state]).toEqual(["STALE", "AWAITING_SCOPE_APPROVAL"]);
    expect(t.receipts().at(-1)!.lines).toContain("Client: Mark Dunham & Jinny");
    // A second tap changes nothing.
    expect((await t.send(controlClick("intake_new", intakeId))).body).toEqual({ text: "That message was already used." });
  });

  it("uses the message as the answer when the rep says so", async () => {
    const t = await setup([giessel()], [{ ...noPatch, client: "Mark Dunham" }]);
    await t.send(chatMessage("Andrew Giessel: Cat6 home runs to a keystone patch panel"));
    await t.send(chatMessage("Client: Mark Dunham"));
    const [run] = await runs(t);
    const asked = (await t.store.listEvents(run!.id)).find((e) => e.type === "intake_choice_asked")!;
    expect((await t.send(controlClick("intake_answer", asked.data.intakeId as string))).body).toEqual({ text: "✓ Using it as your answer." });
    expect(await runs(t)).toHaveLength(1);
    expect(t.receipts().at(-1)!.lines).toContain("Client: Mark Dunham");
  });

  it("reads an answer that restates the same client, or a short reply, as an answer without asking", async () => {
    const t = await setup([completeExtraction({ client: null })], [{ ...noPatch, client: "Andrew Giessel" }]);
    await t.send(chatMessage("Cat6 home runs to a keystone patch panel"));
    // Giessel's own answer (run_9745cbb5): a client line with nothing open to compare is an answer.
    expect((await t.send(chatMessage("Client: Andrew Giessel. Any other info mark NA"))).body).toEqual({});
    expect(await runs(t)).toHaveLength(1);
    expect(t.receipts().at(-1)!.lines).toContain("Client: Andrew Giessel");
  });

  it("asks about a whole intake even when no client is named, and wraps the card for add-on events", async () => {
    const t = await setup([giessel()]);
    await t.send(chatMessage("Andrew Giessel: Cat6 home runs to a keystone patch panel"));
    const intake = "Address: 12 Oak St\nRooms: kitchen, office\nBudget: $5k\nTimeline: next month";
    const res = await t.send({
      commonEventObject: { hostApp: "CHAT" },
      chat: {
        user: { name: "users/zack", type: "HUMAN" },
        eventTime: "2026-10-05T12:00:00Z",
        messagePayload: { space: { name: SPACE, spaceType: "SPACE" }, message: { name: `${SPACE}/messages/a9`, text: intake, sender: { name: "users/zack", type: "HUMAN" }, thread: { name: THREAD } } },
      },
    });
    expect(res.body).toMatchObject({
      hostAppDataAction: { chatDataAction: { createMessageAction: { message: { fallbackText: expect.stringContaining("This reads like a whole new request, and the open request is for Andrew Giessel.") } } } },
    });
  });
});

describe("runs whose workflow stopped", () => {
  it("reports a step that keeps failing instead of going silent", async () => {
    const t = await setup([new Error("Chat rejected the post")]);
    await t.send(chatMessage("Smith family wants their old alarm modernized…"));
    const [run] = await t.store.listRunsForPerson("zack");
    expect(await t.workflows.result(run!.id)).toEqual({ state: "BLOCKED", reason: "an internal step failed (Chat rejected the post)" });
    expect((await t.store.getRun(run!.id)).state).toBe("BLOCKED");
    expect(t.texts().some((x) => x.includes("an internal step failed (Chat rejected the post)"))).toBe(true);
  });

  it("closes a request whose workflow ended without closing it, instead of swallowing the next message", async () => {
    const t = await setup([completeExtraction({ budget: { status: "not_provided", amount_usd: null } })]);
    await t.send(chatMessage("Smith family wants their old alarm modernized…"));
    const [run] = await t.store.listRunsForPerson("zack");
    // The workflow ends while the database still lists the run as open (e.g. it failed outright).
    await t.workflows.signal(run!.id, { type: "invalidate", reason: "test" });
    await t.workflows.settled(run!.id);

    const res = await t.send(chatMessage("Budget unknown"));
    expect(res.body).toEqual({ text: "Your previous request in this conversation stopped with an error, so I've closed it. Please send your request again as a new message." });
    expect((await t.store.getRun(run!.id)).state).toBe("FAILED");
    expect(await t.store.findOpenRun({ platform: "google_chat", spaceId: SPACE, threadId: THREAD })).toBeNull();
  });
});

describe("builds whose workflow stopped", () => {
  it("closes an approved build whose workflow died, so a new request in the DM is not refused", async () => {
    const DM = "spaces/ZACK-DM";
    const t = await setup([completeExtraction(), completeExtraction()]);
    await t.send(chatMessage("Smith family wants their old alarm modernized…", { space: DM, thread: DM, dm: true }));
    const [old] = await t.store.listRunsForPerson("zack");
    // The workflow ends while the database still lists the run as mid-build (as before failures were reported).
    await t.workflows.signal(old!.id, { type: "invalidate", reason: "test" });
    await t.workflows.settled(old!.id);
    await t.db.query(`UPDATE runs SET state = 'VALIDATED' WHERE id = $1`, [old!.id]);

    const res = await t.send(chatMessage("Jones family needs a new alarm…", { space: DM, thread: DM, dm: true }));
    expect(res.body).toEqual({ text: "The previous build in this conversation stopped with an error, so I've closed it. Working on this new request now." });
    expect((await t.store.getRun(old!.id)).state).toBe("FAILED");
    const [fresh] = await t.store.listRunsForPerson("zack");
    expect(fresh!.id).not.toBe(old!.id);
    expect(fresh!.state).toBe("AWAITING_SCOPE_APPROVAL");
  });
});

describe("margin exceptions (2026 sales comp policy)", () => {
  const STRICT = { ...TEST_POLICY, margin: { residential_min_gross_margin_pct: 90, commercial_min_gross_margin_pct: 90 } };
  const HENRY_DM = "spaces/HENRY-DM";

  function marginClick(exceptionId: string, decision: "approved" | "declined", user = "users/henry") {
    return {
      type: "CARD_CLICKED",
      eventTime: `2026-10-05T13:0${++seq % 10}:00Z`,
      space: { name: user === "users/henry" ? HENRY_DM : "spaces/ZACK-DM", spaceType: "DIRECT_MESSAGE" },
      message: { name: `${HENRY_DM}/messages/app-y` },
      user: { name: user, type: "HUMAN" },
      common: { invokedFunction: "margin_exception", parameters: { exception_id: exceptionId, decision } },
    };
  }

  async function heldRun(t: Awaited<ReturnType<typeof setup>>, adminReachable = true) {
    if (adminReachable) await t.send(chatMessage("help", { user: "users/henry", space: HENRY_DM, dm: true }));
    await t.send(chatMessage("Smith family wants their old alarm modernized…"));
    const r = t.receipts().at(-1)!;
    await t.send(click(r.approve!.receiptId, r.approve!.scopeHash));
    const [run] = await t.store.listRunsForPerson("zack");
    return run!;
  }

  const exceptionCards = (t: Awaited<ReturnType<typeof setup>>) =>
    [...t.chat.messages.values()].filter((m) => m.view.kind === "margin_exception") as Array<{ thread: { spaceId: string }; view: Extract<View, { kind: "margin_exception" }> }>;

  it("holds any requested discount for an admin's approval and shows it on the budget once approved", async () => {
    const t = await setup([completeExtraction({ requested_discount: { pct: 10, note: "friends and family" } })]);
    const run = await heldRun(t);
    expect(t.receipts()[0]!.lines).toContain("Discount: 10% (friends and family), needs Henry's or Zack's approval");
    // The margin clears the floor, but the discount alone needs written approval.
    expect(run.state).toBe("AWAITING_MARGIN_APPROVAL");
    const [card] = exceptionCards(t);
    expect(t.statusCard()?.note).toContain("a 10% discount (friends and family) was requested");
    await t.send(marginClick(card!.view.exceptionId, "approved"));
    await t.workflows.settled(run.id);
    expect((await t.store.getRun(run.id)).state).toBe("READY_HELD");
    const customer = await t.store.readArtifact<{ commercial: { reduction: { pct: number; cents: number } | null; subtotal_cents: number } }>(run.id, "validate", "customer_view");
    expect(customer!.commercial.reduction).toMatchObject({ pct: 10 });
    expect(customer!.commercial.reduction!.cents).toBeGreaterThan(0);
    expect(t.chat.files).toHaveLength(1);
  });

  it("holds a build below the floor, asks the admin directly, and posts the PDF once approved", async () => {
    const t = await setup([completeExtraction()], [], { policy: STRICT });
    const run = await heldRun(t);
    expect(run.state).toBe("AWAITING_MARGIN_APPROVAL");
    expect(t.chat.files).toHaveLength(0);
    // The held build still owns the conversation while its workflow waits.
    expect((await t.send(chatMessage("Another job"))).body).toEqual({ text: "The scope in this thread is approved and still being built. Start a new thread for a new request or a scope change." });

    const cards = exceptionCards(t);
    expect(cards).toHaveLength(1);
    expect(cards[0]!.thread.spaceId).toBe(HENRY_DM);
    const exceptionId = cards[0]!.view.exceptionId;
    expect(cards[0]!.view.lines.join("\n")).toMatch(/Gross margin [\d.]+% vs the 90% residential floor/);
    expect(t.texts().some((x) => x.includes("I've asked Henry Clifford to approve the exception"))).toBe(true);
    expect(t.statusCard()?.note).toContain("below the 90% residential minimum");

    // The requester cannot approve their own exception, and the database agrees.
    expect((await t.send(marginClick(exceptionId, "approved", "users/zack"))).body).toEqual({ text: "I can't record that decision: only an admin can decide a margin exception." });

    const res = await t.send(marginClick(exceptionId, "approved"));
    expect(res.body).toEqual({ text: `✅ Margin exception ${exceptionId} approved by Henry Clifford. The PDF is on its way to the requester.` });
    await t.workflows.settled(run.id);
    expect((await t.store.getRun(run.id)).state).toBe("READY_HELD");
    expect(t.chat.files).toHaveLength(1);
    const validation = await t.store.readArtifact<{ findings: Array<{ code: string; message: string }> }>(run.id, "validate", "result");
    expect(validation!.findings).toEqual(expect.arrayContaining([expect.objectContaining({ code: "margin_exception_approved", message: expect.stringContaining("approved by Henry Clifford") })]));
    expect((await t.send(marginClick(exceptionId, "approved"))).body).toEqual({ text: `${exceptionId} is already approved.` });
  });

  it("stops the run when an admin declines", async () => {
    const t = await setup([completeExtraction()], [], { policy: STRICT });
    const run = await heldRun(t);
    const exceptionId = exceptionCards(t)[0]!.view.exceptionId;
    await t.send(chatMessage(`decline exception ${exceptionId}`, { user: "users/henry", space: HENRY_DM, dm: true }));
    await t.workflows.settled(run.id);
    expect((await t.store.getRun(run.id)).state).toBe("BLOCKED");
    expect(t.chat.files).toHaveLength(0);
    expect(t.said().some((x) => x.includes("margin exception declined by Henry Clifford"))).toBe(true);
  });

  it("holds even when no admin can be reached, and accepts a typed approval later", async () => {
    const t = await setup([completeExtraction()], [], { policy: STRICT });
    const run = await heldRun(t, false);
    expect(exceptionCards(t)).toHaveLength(0);
    expect(t.texts().some((x) => x.includes("No admin can be reached yet"))).toBe(true);
    const exception = await t.store.getMarginException(run.id);
    await t.send(chatMessage(`approve exception ${exception!.id}`, { user: "users/henry", space: HENRY_DM, dm: true }));
    await t.workflows.settled(run.id);
    expect((await t.store.getRun(run.id)).state).toBe("READY_HELD");
  });
});

describe("editing a scope and revising a finished budget", () => {
  const EDIT_PROMPT = /^What should change\? Reply in plain words/;

  it("offers Edit and Start over on the receipt; Edit asks for the change and Start over closes the request", async () => {
    const t = await setup([completeExtraction()]);
    await t.send(chatMessage("Smith security upgrade"));
    const [receipt] = t.receipts();
    expect((await t.send(controlClick("edit_scope", receipt!.receiptId))).body).toMatchObject({ text: expect.stringMatching(EDIT_PROMPT) });
    expect((await t.send(controlClick("edit_scope", receipt!.receiptId, "users/henry"))).body).toEqual({ text: "Only the person who made this request can change it." });
    expect((await t.send(controlClick("start_over", receipt!.receiptId))).body).toEqual({ text: "Cleared. Send the request again whenever you're ready." });
    const [run] = await t.store.listRunsForPerson("zack");
    expect(run!.state).toBe("STALE");
  });

  /** D-Tools stand-ins for the retainer: opportunities the writer created, and quotes reps add under them. */
  function retainerDTools(writer: ReturnType<typeof recordingDToolsWriter>, quotes: Record<string, Record<string, unknown>> = {}) {
    const json = (endpoint: string, query: Record<string, string>, value: unknown) => {
      const body = new TextEncoder().encode(JSON.stringify(value));
      return { endpoint, query, status: 200, body, sha256: "x", fetchedAt: "2026-10-10T12:00:00.000Z" };
    };
    return Object.assign(recordedDToolsReader(CATALOG), {
      findOpportunities: async (search: string) => json("Opportunities/GetOpportunities", { search }, { opportunities: writer.created.filter((o) => o.name.includes(search)) }),
      getOpportunity: async (id: string) => json("Opportunities/GetOpportunity", { id }, { id, number: "P-9001", name: writer.created.find((o) => o.id === id)!.name, quoteIds: Object.keys(quotes) }),
      getQuote: async (id: string) => json("Quotes/GetQuote", { id }, quotes[id]),
    });
  }
  const RETAINER_PROMPT = 'What email should the retainer invoice go to? Reply with just the address, or "cancel".';

  it("sends the design retainer: asks for the email, opens the D-Tools opportunity, and QuickBooks emails the invoice", async () => {
    const writer = recordingDToolsWriter();
    // The real quote is added under the retainer's opportunity later.
    const quotes: Record<string, Record<string, unknown>> = {};
    const dtools = retainerDTools(writer, quotes);
    // QuickBooks already has someone else called "Smith Family", so the new customer is named with the email.
    const qbo = recordingQboClient({ customers: [{ Id: "7", DisplayName: "Smith Family", PrimaryEmailAddr: { Address: "other@example.com" } }] });
    const t = await setup([completeExtraction()], [], { writer, dtools, qbo });
    await t.send(chatMessage("Smith security upgrade"));
    const [first] = t.receipts();
    await t.send(click(first!.receiptId, first!.approve!.scopeHash));
    const [run] = await t.store.listRunsForPerson("zack");
    expect(run!.state).toBe("READY_HELD");
    const ref = `SD-${run!.id.slice(4, 12)}`;

    expect((await t.send(controlClick("send_retainer", run!.id, "users/henry"))).body).toEqual({ text: "Only the person who made this request can send its retainer." });
    // The tap only asks for the address; nothing is created yet.
    expect((await t.send(controlClick("send_retainer", run!.id))).body).toEqual({ text: RETAINER_PROMPT });
    expect(writer.created).toEqual([]);
    // Anything but one address is asked again, and is not taken as a new request.
    expect((await t.send(chatMessage("it's jane at example dot com"))).body).toEqual({
      text: 'That doesn\'t look like one email address. Reply with just the client\'s email (like jane@example.com), or "cancel".',
    });
    expect((await t.send(chatMessage("jane@example.com, bob@example.com"))).body).toMatchObject({ text: expect.stringContaining("doesn't look like one email address") });
    expect(await t.store.listRunsForPerson("zack")).toHaveLength(1);
    expect(writer.created).toEqual([]);

    expect((await t.send(chatMessage("  client@example.com  "))).body).toEqual({ text: "Sending the design retainer to client@example.com from QuickBooks. I'll confirm here in a moment." });
    expect(writer.created).toEqual([expect.objectContaining({ clientName: "Smith Family", name: expect.stringContaining(ref) })]);
    expect(writer.created[0]).not.toHaveProperty("quoteTemplate");
    expect(qbo.customers.at(-1)).toEqual({ Id: expect.any(String), DisplayName: "Smith Family (client@example.com)", PrimaryEmailAddr: { Address: "client@example.com" } });
    expect(qbo.invoices).toHaveLength(1);
    expect(qbo.invoices[0]!.payload).toMatchObject({
      CustomerRef: { value: qbo.customers.at(-1)!.Id },
      DocNumber: ref,
      PrivateNote: `System Designer ${ref}; D-Tools opportunity P-9001.`,
      BillEmail: { Address: "client@example.com" },
      AllowOnlineCreditCardPayment: true,
      AllowOnlineACHPayment: true,
      Line: [
        {
          Amount: 100,
          Description: expect.stringMatching(/^Design Retainer: 4% Deposit Against Estimated Total Budget of \$[\d,]+( – \$[\d,]+)?\. Non-refundable; applied in full toward your final project value\.$/),
          SalesItemLineDetail: { ItemRef: { value: "3649" }, Qty: 1, UnitPrice: 100, TaxCodeRef: { value: "NON" } },
        },
      ],
    });
    expect(qbo.sent).toEqual([{ id: qbo.invoices[0]!.Id, email: "client@example.com" }]);
    expect(t.texts().at(-1)).toBe(
      `Design retainer $100.00 (4% of ${(await t.store.readArtifact<{ basis: string }>(run!.id, "retainer", "opportunity"))!.basis}) sent to client@example.com from QuickBooks ` +
        `(invoice ${ref}, customer "Smith Family (client@example.com)"). D-Tools opportunity P-9001 is set up for the real quote.`,
    );

    // A second tap says where it went instead of sending again.
    expect((await t.send(controlClick("send_retainer", run!.id))).body).toEqual({ text: `The design retainer already went to client@example.com from QuickBooks (invoice ${ref}).` });
    expect(writer.created).toHaveLength(1);
    expect(qbo.sent).toHaveLength(1);

    // The run log: the request as typed, what was built, and the retainer, one row per run.
    const [row] = await t.store.runReport(new Date("2000-01-01"));
    expect(row).toMatchObject({
      run_id: run!.id,
      request: "Smith security upgrade",
      state: "READY_HELD",
      retainer_opportunity: "P-9001",
      retainer_invoice: ref,
      retainer_paid_at: null,
      retainer_usd: 100,
      pdf_sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    const ours = row!.total_usd ?? row!.subtotal_usd!;
    expect(ours).toBeGreaterThan(0);
    // Line items, and why a total is withheld, so a review can see what was priced without the PDF.
    expect(row!.items.length).toBeGreaterThan(0);
    expect(row!.items.every((i) => / × \d+$/.test(i))).toBe(true);
    if (row!.total_usd === null) expect(row!.total_withheld.length).toBeGreaterThan(0);
    else expect(row!.total_withheld).toEqual([]);
    expect(Array.isArray(row!.to_verify)).toBe(true);
    // Left as built and the retainer sent: 5 stars.
    const [scored] = await scoreRuns(t.store, [row!], new Date());
    expect(scored).toMatchObject({ changes: null, stars: 5, why: "left as built; retainer sent", final_quote_usd: null });

    // The hourly check: unpaid stays unpaid; once the balance is 0 it is recorded and the thread told, once.
    const notify = (r: { platform: string; space_id: string; thread_id: string }, text: string, key: string) =>
      t.chat.post({ platform: r.platform, spaceId: r.space_id, threadId: r.thread_id }, { kind: "text", text }, key).then(() => undefined);
    expect(await checkRetainerPayments(t.store, qbo, notify)).toEqual({ checked: 1, paid: 0, failed: [] });
    Object.assign(qbo.invoices[0]!, { Balance: 0, MetaData: { LastUpdatedTime: "2026-10-13T09:30:00-07:00" } });
    expect(await checkRetainerPayments(t.store, qbo, notify)).toEqual({ checked: 1, paid: 1, failed: [] });
    expect(t.texts().at(-1)).toBe(`✓ Design retainer paid: $100.00 (QuickBooks invoice ${ref}).`);
    expect(await checkRetainerPayments(t.store, qbo, notify)).toEqual({ checked: 0, paid: 0, failed: [] });
    expect(await t.store.readArtifact(run!.id, "retainer", "payment")).toEqual({ paid_at: "2026-10-13T16:30:00.000Z", amount_cents: 10_000, invoice_id: qbo.invoices[0]!.Id, doc_number: ref });
    const [paidRow] = await t.store.runReport(new Date("2000-01-01"));
    expect(paidRow).toMatchObject({ retainer_paid_at: "2026-10-13T16:30:00.000Z" });
    expect((await scoreRuns(t.store, [paidRow!], new Date()))[0]).toMatchObject({ stars: 5, why: "left as built; retainer paid" });
    const csv = runsCsv([scored!]);
    expect(csv.split("\n")[0]).toContain("request,later_messages,changes,state");
    expect(csv.split("\n")[0]).toContain("final_quote_usd,final_quote_diff_pct,thread_runs,stars,why");
    expect(csv).toContain('"Smith security upgrade"');

    // The rep builds the real quote under the retainer's opportunity. A draft isn't final; once presented it is recorded.
    quotes["q-2"] = { id: "q-2", number: "32501", name: "Quote", version: 1, price: ours * 2, state: "Design Development", items: [] };
    expect(await followUpFinalQuotes(t.store, dtools)).toEqual({ checked: 1, recorded: 0, failed: [] });
    quotes["q-2"] = {
      ...quotes["q-2"],
      state: "Presented",
      price: ours * 2,
      items: [
        { type: "Product", quantity: 4, isBillable: true, system: "Security System", unitLaborTime: 1800 },
        { type: "Labor", quantity: 2, isBillable: true, system: "Security System", unitLaborTime: 3600 },
      ],
    };
    expect(await followUpFinalQuotes(t.store, dtools)).toEqual({ checked: 1, recorded: 1, failed: [] });
    expect(await followUpFinalQuotes(t.store, dtools)).toEqual({ checked: 1, recorded: 0, failed: [] });
    expect(await readFinalQuote(t.store, run!.id)).toMatchObject({ state: "Presented", number: "32501", equipment_by_system: { "Security System": 4 }, labor_hours: 4 });
    // Ours was half the real quote: more than 20% off caps the score at 3.
    const [missed] = await scoreRuns(t.store, await t.store.runReport(new Date("2000-01-01")), new Date());
    expect(missed).toMatchObject({ stars: 3, final_quote_usd: ours * 2, final_quote_diff_pct: -50, why: "left as built; ours -50% vs presented quote 32501" });
    // The client accepts a revised quote close to ours: within 20% keeps the 5, and accepted ends the follow-up.
    quotes["q-2"] = { ...quotes["q-2"], version: 2, price: ours * 1.1, state: "Accepted", acceptedDate: "2026-10-20T15:00:00" };
    expect(await followUpFinalQuotes(t.store, dtools)).toEqual({ checked: 1, recorded: 1, failed: [] });
    expect(await followUpFinalQuotes(t.store, dtools)).toEqual({ checked: 0, recorded: 0, failed: [] });
    const [hit] = await scoreRuns(t.store, await t.store.runReport(new Date("2000-01-01")), new Date());
    expect(hit).toMatchObject({ stars: 5, final_quote_diff_pct: -9.1 });

    // The same scored log is copied to BigQuery, minus the internal diff.
    const exported: RunlogRow[][] = [];
    expect(await exportRunlog(t.store, { replace: async (rows) => void exported.push(rows) }, new Date())).toBe(1);
    expect(exported[0]![0]).toMatchObject({ run_id: run!.id, request: "Smith security upgrade", stars: 5, later_messages: [], exported_at: expect.any(String) });
    expect(exported[0]![0]).not.toHaveProperty("diff");
    expect(exported[0]![0]).toMatchObject({ dtools_client: null, dtools_opportunities: [], dtools_price_usd: null, dtools_diff_pct: null });
    // With D-Tools read, the client's opportunity price sits beside ours (the retainer opportunity itself is skipped).
    const opportunities = [
      { id: "o-1", number: "P-9001", name: "Design Retainer · Smith Family · SD-1", clientName: "Smith Family", price: 0, stage: "New", createdDate: new Date().toISOString() },
      { id: "o-2", number: "P-9002", name: "Security Upgrade", clientName: "Smith Family", price: 2 * row!.subtotal_usd!, stage: "Won", createdDate: new Date().toISOString() },
    ];
    expect(await exportRunlog(t.store, { replace: async (rows) => void exported.push(rows) }, new Date(), opportunities)).toBe(1);
    expect(exported[1]![0]).toMatchObject({ dtools_client: "Smith Family", dtools_opportunities: [expect.stringMatching(/^P-9002 Security Upgrade \(Won, /)], dtools_diff_pct: -50 });
    // The model's raw reply is kept with what it was given.
    const replies = (await t.store.listArtifacts(run!.id)).filter((a) => a.stage === "model");
    expect(replies.map((a) => a.name)).toEqual([expect.stringMatching(/^extraction-[0-9a-f]{16}$/)]);
    expect(await t.store.readArtifact(run!.id, "model", replies[0]!.name)).toMatchObject({ kind: "extraction", model: "fake-model", input: { text: "Smith security upgrade" } });
  });

  it("retainer email: cancel, another person's message, a failed send retried on the same invoice, and expiry", async () => {
    const writer = recordingDToolsWriter();
    const qbo = recordingQboClient({ customers: [{ Id: "7", DisplayName: "Smith Household", PrimaryEmailAddr: { Address: "Client@Example.com" } }] });
    const t = await setup([completeExtraction(), completeExtraction({ client: "Henry Test" })], [], { writer, dtools: retainerDTools(writer), qbo });
    await t.send(chatMessage("Smith security upgrade"));
    const [first] = t.receipts();
    await t.send(click(first!.receiptId, first!.approve!.scopeHash));
    const [run] = await t.store.listRunsForPerson("zack");
    const ref = `SD-${run!.id.slice(4, 12)}`;
    const thread = { platform: "google_chat", spaceId: SPACE, threadId: THREAD };

    // A request started before emails were asked for has no address: the opportunity is made, QuickBooks is skipped.
    await t.acts.createRetainer({ runId: run!.id, tap: "old-tap" });
    expect(writer.created).toHaveLength(1);
    expect(qbo.invoices).toEqual([]);
    expect(t.texts().at(-1)).toMatch(/^No email address came with this request, so send the design retainer from QuickBooks by hand for \$100\.00/);

    expect((await t.send(controlClick("send_retainer", run!.id))).body).toEqual({ text: RETAINER_PROMPT });
    expect((await t.send(chatMessage("Cancel"))).body).toEqual({ text: 'OK, no retainer sent. Tap "Send design retainer" again when you have the client\'s email.' });
    expect(await t.store.pendingRetainer(thread)).toBeNull();

    // Someone else's address in the thread is not the requester's answer: it is an ordinary message (here, Henry's own request).
    await t.send(controlClick("send_retainer", run!.id));
    const other = await t.send(chatMessage("henry@example.com", { user: "users/henry" }));
    for (const r of await t.store.listRunsForPerson("henry")) await t.workflows.settled(r.id);
    expect(other.body).not.toMatchObject({ text: expect.stringContaining("Sending the design retainer") });
    expect(qbo.invoices).toEqual([]);
    expect(await t.store.pendingRetainer(thread)).toMatchObject({ run_id: run!.id, person_id: "zack" });

    // QuickBooks fails to email it: the invoice stays, and the next try sends that same invoice.
    qbo.failSends = 1;
    expect((await t.send(chatMessage("client@example.com"))).body).toMatchObject({ text: expect.stringContaining("Sending the design retainer to client@example.com") });
    expect(t.texts().at(-1)).toMatch(new RegExp(`^⚠️ QuickBooks invoice ${ref} for \\$100\\.00 is created, but sending it to client@example\\.com failed`));
    expect(await t.store.readArtifact(run!.id, "retainer", "invoice")).toBeNull();
    expect(await t.send(controlClick("send_retainer", run!.id))).toMatchObject({ body: { text: RETAINER_PROMPT } });
    await t.send(chatMessage("client@example.com"));
    expect(qbo.invoices).toHaveLength(1);
    expect(qbo.sent).toEqual([{ id: qbo.invoices[0]!.Id, email: "client@example.com" }]);
    expect(writer.created).toHaveLength(1);
    // The one existing customer with that email (any case) was used.
    expect(qbo.customers).toHaveLength(1);
    expect(t.texts().at(-1)).toContain(`sent to client@example.com from QuickBooks (invoice ${ref}, customer "Smith Household")`);

    // An ask left unanswered for a day lapses.
    await t.store.setPendingRetainer(thread, run!.id, "zack");
    await t.db.query(`UPDATE pending_retainers SET created_at = now() - interval '25 hours'`);
    expect(await t.store.pendingRetainer(thread)).toBeNull();
  });

  it("offers the one email address typed in the request, and \"yes\" sends the retainer there", async () => {
    const writer = recordingDToolsWriter();
    const qbo = recordingQboClient();
    const t = await setup([completeExtraction()], [], { writer, dtools: retainerDTools(writer), qbo });
    await t.send(chatMessage("Smith security upgrade.\nEmail: Jane.Smith@example.com"));
    const [first] = t.receipts();
    await t.send(click(first!.receiptId, first!.approve!.scopeHash));
    const [run] = await t.store.listRunsForPerson("zack");
    expect((await t.send(controlClick("send_retainer", run!.id))).body).toEqual({ text: 'Send the retainer invoice to Jane.Smith@example.com? Reply "yes", another address, or "cancel".' });
    expect((await t.send(chatMessage("sure thing"))).body).toMatchObject({ text: expect.stringContaining('Reply "yes" to send it to Jane.Smith@example.com') });
    expect((await t.send(chatMessage("Yes"))).body).toEqual({ text: "Sending the design retainer to Jane.Smith@example.com from QuickBooks. I'll confirm here in a moment." });
    expect(qbo.sent).toEqual([{ id: qbo.invoices[0]!.Id, email: "Jane.Smith@example.com" }]);
  });

  it("asks for the address when the request has none, or more than one", async () => {
    const writer = recordingDToolsWriter();
    const t = await setup([completeExtraction()], [], { writer, dtools: retainerDTools(writer), qbo: recordingQboClient() });
    await t.send(chatMessage("Smith security upgrade. Email jane@example.com or bob@example.com"));
    const [first] = t.receipts();
    await t.send(click(first!.receiptId, first!.approve!.scopeHash));
    const [run] = await t.store.listRunsForPerson("zack");
    expect((await t.send(controlClick("send_retainer", run!.id))).body).toEqual({ text: RETAINER_PROMPT });
    // With nothing offered, "yes" is not an address.
    expect((await t.send(chatMessage("yes"))).body).toMatchObject({ text: expect.stringContaining("doesn't look like one email address") });
  });

  it("without QuickBooks the retainer still opens the D-Tools opportunity and says to invoice by hand", async () => {
    const writer = recordingDToolsWriter();
    const t = await setup([completeExtraction()], [], { writer, dtools: retainerDTools(writer) });
    await t.send(chatMessage("Smith security upgrade"));
    const [first] = t.receipts();
    await t.send(click(first!.receiptId, first!.approve!.scopeHash));
    const [run] = await t.store.listRunsForPerson("zack");
    await t.send(controlClick("send_retainer", run!.id));
    await t.send(chatMessage("client@example.com"));
    expect(writer.created).toHaveLength(1);
    expect(t.texts().at(-1)).toMatch(
      /^The QuickBooks invoice isn't switched on here yet, so send the design retainer from QuickBooks by hand for \$100\.00 \(4% of the (low estimate|budget), \$[\d,.]+\)\. D-Tools opportunity P-9001 is set up for the real quote\.$/,
    );
  });

  it("revises a finished budget from its approved scope: Revision 2 receipt, -rev2 PDF, old budget superseded", async () => {
    const t = await setup([completeExtraction()], [{ ...noPatch, requested_quantities: [{ item: "Glass-break sensor", quantity: 4 }] }]);
    await t.send(chatMessage("Smith security upgrade"));
    const [first] = t.receipts();
    await t.send(click(first!.receiptId, first!.approve!.scopeHash));
    const [original] = await t.store.listRunsForPerson("zack");
    expect(original!.state).toBe("READY_HELD");
    // The budget comes with Revise / New request buttons.
    expect(t.chat.list().map((m) => m.view)).toContainEqual(expect.objectContaining({ kind: "budget_actions", runId: original!.id }));

    // Only the requester can revise; the requester gets the prompt.
    expect((await t.send(controlClick("revise_budget", original!.id, "users/henry"))).body).toEqual({ text: "Only the person who made this request can revise it." });
    expect((await t.send(controlClick("revise_budget", original!.id))).body).toMatchObject({ text: expect.stringMatching(EDIT_PROMPT) });

    // The next message is the change; no new extraction is made (the extractor queue is empty).
    await t.send(chatMessage("make it 4 glass breaks"));
    const runs = await t.store.listRunsForPerson("zack");
    const revision = runs.find((r) => r.id !== original!.id)!;
    expect(revision).toMatchObject({ parent_run_id: original!.id, revision: 2, state: "AWAITING_SCOPE_APPROVAL" });
    const second = t.receipts().at(-1)!;
    expect(second.lines).toContain(`Note: Revision 2 of the budget approved in ${first!.receiptId}; it replaces that budget once approved.`);
    expect(second.lines).toContain("Note: Changed: glass-break sensor: none → 4");
    expect(second.lines).toContain("Client: Smith Family");

    await t.send(click(second.receiptId, second.approve!.scopeHash));
    expect((await t.store.getRun(revision.id)).state).toBe("READY_HELD");
    expect((await t.store.getRun(original!.id)).state).toBe("SUPERSEDED");
    expect(t.chat.files.map((f) => f.file.filename)).toEqual(["Livewire-UNASSIGNED-conceptual-budget.pdf", "Livewire-UNASSIGNED-conceptual-budget-rev2.pdf"]);
    // A superseded budget can't be revised again; the newest one can.
    expect((await t.send(controlClick("revise_budget", original!.id))).body).toEqual({ text: "That budget was already revised. Use the newest one." });

    // The run log shows what the revision changed and scores the thread on its newest version.
    const scored = await scoreRuns(t.store, await t.store.runReport(new Date("2000-01-01")), new Date());
    expect(scored.map((r) => [r.run_id, r.stars, r.why])).toEqual([
      [original!.id, null, "see the newer version of this budget"],
      [revision.id, null, expect.stringMatching(/^1 (small edit|edit changed the scope), total moved [\d.]+%; retainer not sent yet$/)],
    ]);
    expect(scored[1]!.changes).toMatch(/glass_break/);
    expect(learnReport(scored)).toContain("Quantities reps changed most");
  });

  it("revises from a pasted item list: the budget's own lines with new counts, applied without the model (Zack, 2026-11-06)", async () => {
    // No interpretations queued: a pasted list must never reach the model.
    const t = await setup([completeExtraction()]);
    await t.send(chatMessage("Smith security upgrade"));
    const [first] = t.receipts();
    await t.send(click(first!.receiptId, first!.approve!.scopeHash));
    const [original] = await t.store.listRunsForPerson("zack");
    expect(original!.state).toBe("READY_HELD");
    const before = (await t.store.readArtifact<Proposal>(original!.id, "bind", "proposal"))!.sections.flatMap((s) => s.lines);
    const [keep, change, drop] = before;
    expect(drop).toBeDefined();
    const name = (l: { brand: string; model: string }) => `${l.brand} ${l.model}`;

    await t.send(controlClick("revise_budget", original!.id));
    // As copied from the budget message: bullets, "×", one line per item, a header line, one item removed with 0.
    await t.send(chatMessage([`Proposal validated for Smith Family.`, `• ${name(change!)} × ${change!.quantity + 2}`, `• ${name(drop!)} × 0`, `• ${name(keep!)} × ${keep!.quantity}`].join("\n")));
    const revision = (await t.store.listRunsForPerson("zack")).find((r) => r.id !== original!.id)!;
    const second = t.receipts().at(-1)!;
    expect(second.lines.join("\n")).toContain(`${name(change!)}: set to ${change!.quantity + 2} (pasted list)`);
    expect(second.lines.join("\n")).toContain(`${name(drop!)}: removed (pasted list)`);
    await t.send(click(second.receiptId, second.approve!.scopeHash));
    expect((await t.store.getRun(revision.id)).state).toBe("READY_HELD");
    const after = (await t.store.readArtifact<Proposal>(revision.id, "bind", "proposal"))!.sections.flatMap((s) => s.lines);
    expect(after.find((l) => name(l) === name(change!))!.quantity).toBe(change!.quantity + 2);
    expect(after.some((l) => name(l) === name(drop!))).toBe(false);
    expect(after.find((l) => name(l) === name(keep!))!.quantity).toBe(keep!.quantity);
  });

  it("takes a pasted removal list's counts off the budget instead of setting them (Dillon's Gayatri job, 2026-11-11)", async () => {
    const t = await setup([completeExtraction()]);
    await t.send(chatMessage("Smith security upgrade"));
    const [first] = t.receipts();
    await t.send(click(first!.receiptId, first!.approve!.scopeHash));
    const [original] = await t.store.listRunsForPerson("zack");
    const [multi, single] = (await t.store.readArtifact<Proposal>(original!.id, "bind", "proposal"))!.sections.flatMap((s) => s.lines);
    const name = (l: { brand: string; model: string }) => `${l.brand} ${l.model}`;
    // First a budget with 3 of one item.
    await t.send(controlClick("revise_budget", original!.id));
    await t.send(chatMessage(`• ${name(multi!)} × 3\n• ${name(single!)} × ${single!.quantity}`));
    const set = t.receipts().at(-1)!;
    await t.send(click(set.receiptId, set.approve!.scopeHash));
    const three = (await t.store.listRunsForPerson("zack")).find((r) => r.id !== original!.id && r.state === "READY_HELD")!;
    // Then, as Dillon wrote it: a "Remove -" header and the budget's lines with the count to take out.
    await t.send(controlClick("revise_budget", three.id));
    await t.send(chatMessage([`Remove - `, `• ${name(multi!)} × 1`, `• ${name(single!)} × ${single!.quantity}`].join("\n")));
    const second = t.receipts().at(-1)!;
    expect(second.lines.join("\n")).toContain(`${name(multi!)}: set to 2 (pasted list)`);
    expect(second.lines.join("\n")).toContain(`${name(single!)}: removed (pasted list)`);
  });

  it("reads a one-line removal with its counts between commas (Dillon's Gayatri job, 2026-11-11)", async () => {
    const t = await setup([completeExtraction()]);
    await t.send(chatMessage("Smith security upgrade"));
    const [first] = t.receipts();
    await t.send(click(first!.receiptId, first!.approve!.scopeHash));
    const [original] = await t.store.listRunsForPerson("zack");
    const [a, b] = (await t.store.readArtifact<Proposal>(original!.id, "bind", "proposal"))!.sections.flatMap((s) => s.lines);
    await t.send(controlClick("revise_budget", original!.id));
    // No space between brand and model, and a count before an item, as typed: "SanusCILT4-B1 x2", "x 1 SonosArc Ultra".
    await t.send(chatMessage(`System Designer - Dillon remove ${a!.brand}${a!.model} x${a!.quantity}, x ${b!.quantity} ${b!.brand} ${b!.model}`));
    const second = t.receipts().at(-1)!;
    expect(second.lines.join("\n")).toContain(`${a!.brand} ${a!.model}: removed (pasted list)`);
    expect(second.lines.join("\n")).toContain(`${b!.brand} ${b!.model}: removed (pasted list)`);
  });

  it("names a pasted item that isn't on the budget instead of guessing", async () => {
    const t = await setup([completeExtraction()]);
    await t.send(chatMessage("Smith security upgrade"));
    const [first] = t.receipts();
    await t.send(click(first!.receiptId, first!.approve!.scopeHash));
    const [original] = await t.store.listRunsForPerson("zack");
    const [line] = (await t.store.readArtifact<Proposal>(original!.id, "bind", "proposal"))!.sections.flatMap((s) => s.lines);
    await t.send(controlClick("revise_budget", original!.id));
    await t.send(chatMessage(`• ${line!.brand} ${line!.model} × 2\n• Acme Widget-9 × 1`));
    const texts = t.chat.list().map((m) => JSON.stringify(m.view));
    expect(texts.some((x) => x.includes('I couldn\'t match \\"Acme Widget-9\\"'))).toBe(true);
  });

  it("revises a build that stopped after approval: the revision builds from the approved scope and replaces it (Zack's Giessel job, 2026-10-26)", async () => {
    const t = await setup([completeExtraction({ functional_systems: ["home theater"] })], [{ ...noPatch, functional_systems: ["security system"] }]);
    await t.send(chatMessage("Smith theater"));
    const [first] = t.receipts();
    await t.send(click(first!.receiptId, first!.approve!.scopeHash));
    const [blocked] = await t.store.listRunsForPerson("zack");
    expect(blocked!.state).toBe("BLOCKED");

    // Typing "revise …" finds the blocked run as well as tapping the card.
    await t.send(chatMessage("revise: it's a security system, not a theater"));
    const revision = (await t.store.listRunsForPerson("zack")).find((r) => r.id !== blocked!.id)!;
    expect(revision).toMatchObject({ parent_run_id: blocked!.id, revision: 2, state: "AWAITING_SCOPE_APPROVAL" });
    const second = t.receipts().at(-1)!;
    await t.send(click(second.receiptId, second.approve!.scopeHash));
    expect((await t.store.getRun(revision.id)).state).toBe("READY_HELD");
    expect((await t.store.getRun(blocked!.id)).state).toBe("SUPERSEDED");
    expect(t.said().some((x) => x.startsWith("I couldn't apply your change"))).toBe(false);
  });

  it("says a revision that changed nothing priced couldn't be applied, in the rep's words", async () => {
    const t = await setup([completeExtraction()], [{ ...noPatch, excluded_scope: ["the neighbor's garage"] }]);
    await t.send(chatMessage("Smith security upgrade"));
    const [first] = t.receipts();
    await t.send(click(first!.receiptId, first!.approve!.scopeHash));
    await t.send(chatMessage("Revise: nothing for the neighbor's garage"));
    const second = t.receipts().at(-1)!;
    await t.send(click(second.receiptId, second.approve!.scopeHash));
    expect(t.texts().at(-1)).toMatch(/^I couldn't apply your change \("Revise: nothing for the neighbor's garage"\): Revision 2 prices the same equipment, quantities and labor as the budget it revises\./);
  });

  it("lowers the budget for \"only need 1 eero Pro 7\" on a network and camera job (Zack's test round)", async () => {
    const patterns = await loadPatterns();
    const both = selectPattern(["networking", "video_surveillance"], patterns)!;
    // Synthetic records for the shipped patterns: $300 a device at half cost, the $1 parts record.
    const catalog = Object.fromEntries(patternRecordIds(both).map((id, i) => [id, id === both.parts!.product_id ? product(id, "Livewire", "PARTS", 1, 0.01, { laborItems: [] }) : product(id, "TestCo", `DEV-${i}`, 300, 150, { laborItems: [] })]));
    const job = completeExtraction({
      project_type: "Network and cameras",
      functional_systems: ["eero Wi-Fi", "security cameras"],
      requested_changes: ["Add eero Wi-Fi with coverage out on the patio", "Install 4 outdoor PoE cameras"],
      requested_quantities: [{ item: "outdoor PoE cameras", quantity: 4 }],
      existing_equipment: { status: "none", retained: [], removed_or_replaced: [] },
      existing_detectors: "not_provided",
    });
    const revision = { ...noPatch, requested_quantities: [{ item: "outdoor PoE cameras", quantity: 4 }, { item: "eero Pro 7", quantity: 1 }], excluded_scope: ["additional eeros"] };
    const t = await setup([job], [revision], { catalog, patterns });
    await t.send(chatMessage("Network and cameras for the Smiths"));
    const [first] = t.receipts();
    await t.send(click(first!.receiptId, first!.approve!.scopeHash));
    const [original] = await t.store.listRunsForPerson("zack");
    expect(original!.state).toBe("READY_HELD");
    const lines = async (runId: string) => Object.fromEntries((await t.store.readArtifact<Selection>(runId, "selection", "selection"))!.lines.map((l) => [l.role, l.quantity]));
    expect(await lines(original!.id)).toMatchObject({ mesh_wifi: 3, outdoor_access_point: 1, outdoor_camera: 4 });
    expect(await lines(original!.id)).not.toHaveProperty("wired_access_point");

    await t.send(chatMessage("Revise: I only need 1 eero pro 7"));
    const second = t.receipts().at(-1)!;
    await t.send(click(second.receiptId, second.approve!.scopeHash));
    const revised = (await t.store.listRunsForPerson("zack")).find((r) => r.id !== original!.id)!;
    expect(revised.state).toBe("READY_HELD");
    expect(await lines(revised.id)).toMatchObject({ mesh_wifi: 1, outdoor_camera: 4 });
    expect(await lines(revised.id)).not.toHaveProperty("outdoor_access_point");
    const subtotal = async (runId: string) => (await t.store.readArtifact<{ commercial: { subtotal_cents: number } }>(runId, "validate", "customer_view"))!.commercial.subtotal_cents;
    expect(await subtotal(revised.id)).toBeLessThan(await subtotal(original!.id));
    expect(t.texts().some((x) => x.startsWith("I couldn't apply"))).toBe(false);
  });

  it("builds the Crowder job to a held PDF with a total: allowances for the conduit and outdoor outlet, the cart to price, no wall mount (Henry, 2026-10-12)", async () => {
    const patterns = await loadPatterns();
    const both = selectPattern(["networking", "audio_video"], patterns)!;
    const catalog = Object.fromEntries(patternRecordIds(both).map((id, i) => [id, id === both.parts!.product_id ? product(id, "Livewire", "PARTS", 1, 0.01, { laborItems: [] }) : product(id, "TestCo", `DEV-${i}`, 300, 150, { laborItems: [] })]));
    const crowder = completeExtraction({
      client: "Rick Crowder",
      project_type: "Outdoor WiFi and TV",
      room_types: ["Patio"],
      functional_systems: ["outdoor WiFi", "TV", "conduit", "outdoor outlet"],
      requested_changes: ["Add outdoor WiFi for the back patio and pool", "Put the customer's TV on a Bretford rolling cart outside", "Run conduit from the house to the patio", "Add an outdoor outlet by the pool for the TV"],
      existing_equipment: { status: "described", retained: ["TV"], removed_or_replaced: [] },
      existing_detectors: "not_provided",
      unresolved_questions: ["Requested product: Bretford rolling cart"],
    });
    const t = await setup([crowder], [], { catalog, patterns, policy: { ...TEST_POLICY, tax: { mode: "rate", rate_pct: 6, applies_to: "taxable_equipment" } } });
    await t.send(chatMessage("Rick Crowder outdoor WiFi and TV cart"));
    const [first] = t.receipts();
    await t.send(click(first!.receiptId, first!.approve!.scopeHash));
    const [run] = await t.store.listRunsForPerson("zack");
    expect(run!.state).toBe("READY_HELD");
    const view = (await t.store.readArtifact<CustomerProposal>(run!.id, "validate", "customer_view"))!;
    expect(view.commercial.total_cents).not.toBeNull();
    expect(view.labor_allowances.map((a) => a.label)).toEqual(["Outdoor electrical outlet (allowance)", "Conduit run (allowance)"]);
    expect(view.remaining_verification).toContain("Requested product: Bretford rolling cart");
    const roles = (await t.store.readArtifact<Selection>(run!.id, "selection", "selection"))!.lines.map((l) => l.role);
    expect(roles).not.toContain("tv_mount");
    expect(roles).not.toContain("wired_access_point");
    expect(t.chat.files).toHaveLength(1);
    expect(t.texts().some((x) => x.startsWith("⚠️ Needs Zack's review"))).toBe(false);
  });

  it("sets the labor hours in a revision (\"hours to 7\"), replacing the estimate", async () => {
    const t = await setup([completeExtraction()], [{ ...noPatch, labor_hours: 7 }]);
    await t.send(chatMessage("Smith security upgrade"));
    const [first] = t.receipts();
    await t.send(click(first!.receiptId, first!.approve!.scopeHash));
    const [original] = await t.store.listRunsForPerson("zack");
    const before = await t.store.readArtifact<{ intro: { labor_hours: number | null } }>(original!.id, "validate", "customer_view");
    expect(before!.intro.labor_hours).not.toBe(7);

    await t.send(chatMessage("Revise: hours to 7"));
    const second = t.receipts().at(-1)!;
    expect(second.lines).toContain("Labor: 7 hours total (set in a revision; replaces the estimate)");
    expect(second.lines).toContain(`Note: Changed: Labor hours: estimated → 7 h`);
    await t.send(click(second.receiptId, second.approve!.scopeHash));
    const revision = (await t.store.listRunsForPerson("zack")).find((r) => r.id !== original!.id)!;
    const done = await t.store.getRun(revision.id);
    expect([done.state, (done as { last_error?: string | null }).last_error ?? null]).toEqual(["READY_HELD", null]);
    const after = await t.store.readArtifact<{ intro: { labor_hours: number | null } }>(revision.id, "validate", "customer_view");
    expect(after!.intro.labor_hours).toBe(7);
  });

  it("treats a message starting with \"revise\" as a revision of the latest budget, and anything else as a new request", async () => {
    const t = await setup(
      [completeExtraction(), completeExtraction({ client: "Jones Family" }), completeExtraction()],
      [{ ...noPatch, client: "Smith-Jones Family" }],
    );
    await t.send(chatMessage("Smith security upgrade"));
    const [first] = t.receipts();
    await t.send(click(first!.receiptId, first!.approve!.scopeHash));
    await t.send(chatMessage("Revise: the client is the Smith-Jones family"));
    const revised = t.receipts().at(-1)!;
    expect(revised.lines).toContain("Client: Smith-Jones Family");
    expect(revised.lines).toContain("Note: Changed: Client: Smith Family → Smith-Jones Family");
    await t.send(click(revised.receiptId, revised.approve!.scopeHash));

    // "New request" clears nothing pending, and a plain message is a new job from scratch.
    const latest = (await t.store.listRunsForPerson("zack"))[0]!;
    expect((await t.send(controlClick("new_request", latest.id))).body).toEqual({ text: "OK. Send the new request whenever you're ready." });
    await t.send(chatMessage("Jones security upgrade"));
    const newest = (await t.store.listRunsForPerson("zack"))[0]!;
    expect(newest.parent_run_id).toBeNull();
    expect(t.receipts().at(-1)!.lines).toContain("Client: Jones Family");

    // Starting over for the same client the same day is scored as one more try at the same budget.
    await t.send(click(t.receipts().at(-1)!.receiptId, t.receipts().at(-1)!.approve!.scopeHash));
    await t.send(controlClick("new_request", (await t.store.listRunsForPerson("zack"))[0]!.id));
    await t.send(chatMessage("Smith security upgrade"));
    await t.send(click(t.receipts().at(-1)!.receiptId, t.receipts().at(-1)!.approve!.scopeHash));
    const scored = await scoreRuns(t.store, await t.store.runReport(new Date("2000-01-01")), new Date());
    expect(scored.map((r) => [r.client, r.thread_runs, r.why])).toEqual([
      ["Smith Family", 3, "see the newer version of this budget"],
      ["Smith-Jones Family", 3, "see the newer version of this budget"],
      ["Jones Family", 1, "left as built; retainer not sent yet"],
      ["Smith Family", 3, "2 small edits, total moved 0%; retainer not sent yet"],
    ]);
  });
});

describe("post-deploy smoke test", () => {
  const smoke = async (scenarios: SmokeScenario[], extractions = [completeExtraction()], throttleOnce: boolean | string = false) => {
    const t = await setup(extractions, [{ ...noPatch, requested_quantities: [{ item: "Glass-break sensor", quantity: 4 }] }]);
    await prepareSmoke(t.db, "spaces/S");
    let throttled = !throttleOnce;
    const chat = Object.assign(Object.create(t.chat), {
      post: (...args: Parameters<typeof t.chat.post>) => {
        if (!throttled) {
          throttled = true;
          return Promise.reject(new Error(typeof throttleOnce === "string" ? throttleOnce : "Quota limit exceeded."));
        }
        return t.chat.post(...args);
      },
    });
    const run = runSmoke({
      store: t.store,
      workflows: t.workflows,
      chat,
      retryDelaysMs: [1, 1],
      paceMs: 0,
      spaceId: "spaces/S",
      release: "sha256:0123456789abcdef",
      scenarios,
      pollMs: 1,
      settle: (id) => t.workflows.settled(id),
      log: () => {},
    });
    return { t, run };
  };
  const security = (glassBreaks: number): SmokeScenario => ({
    name: "Smith security",
    steps: [
      { say: "Smith security upgrade", pattern: "security_modernization", expect: { security_panel: 1 } },
      { say: "Revise: make it 4 glass breaks", expect: { glass_break: glassBreaks, security_panel: 1 }, receipt: ["Revision 2"] },
    ],
  });

  it("plays each job in its own thread as the smoke user, approves each receipt and checks the finished budgets", async () => {
    const { t, run } = await smoke([security(4)]);
    const { runs, failures } = await run;
    expect(failures).toEqual([]);
    expect(runs).toHaveLength(2);
    const [revised, original] = await t.store.listRunsForPerson(SMOKE_PERSON.id);
    expect(revised).toMatchObject({ id: runs[1], parent_run_id: runs[0], state: "READY_HELD", space_id: "spaces/S" });
    expect(original!.state).toBe("SUPERSEDED");
    // The scripted lines, the real replies and the result all land in the smoke space.
    expect(t.texts()).toContain("🧪 Smoke: Smith security (release 0123456789ab)");
    expect(t.texts()).toContain("🧪 User says: Revise: make it 4 glass breaks");
    expect(t.texts()).toContain("✅ Smith security: passed.");
    expect(t.texts().at(-1)).toBe("✅ Smoke passed: 1 jobs, 2 budgets.");
    expect(t.chat.files.map((f) => f.file.filename)).toHaveLength(2);
  });

  it("reports every failing job, keeps going, and fails overall", async () => {
    const wrongPattern: SmokeScenario = { name: "Jones cameras", steps: [{ say: "Jones cameras", pattern: "surveillance" }] };
    const { t, run } = await smoke([wrongPattern, security(5)], [completeExtraction(), completeExtraction({ client: "Smith Family" })]);
    await expect(run).rejects.toThrow(/Jones cameras, step 1 .*pattern expected surveillance, got security_modernization/);
    // The second job still ran after the first failed, and its own mismatch is reported in its thread.
    expect(t.texts()).toContain("🧪 Smoke: Smith security (release 0123456789ab)");
    expect(t.texts().some((x) => /^❌ Smoke failed: Smith security, step 2 .*glass_break expected 5, got 4/.test(x))).toBe(true);
    expect(t.texts().at(-1)).toBe("❌ Smoke failed: 2 of 2 jobs (3 budgets built).");
  });

  it("waits out Chat throttling on its own posts instead of failing", async () => {
    const { t, run } = await smoke([security(4)], [completeExtraction()], true);
    expect((await run).failures).toEqual([]);
    expect(t.texts().at(-1)).toBe("✅ Smoke passed: 1 jobs, 2 budgets.");
  });

  it("retries a post Chat fails with a transient server error (staging, 2026-10-28)", async () => {
    const { t, run } = await smoke([security(4)], [completeExtraction()], "Internal error encountered.");
    expect((await run).failures).toEqual([]);
    expect(t.texts().at(-1)).toBe("✅ Smoke passed: 1 jobs, 2 budgets.");
  });

  it("says why a budget was blocked", async () => {
    const bad = { ...completeExtraction(), approved_by: "zack" };
    const { t, run } = await smoke([{ name: "Smith", steps: [{ say: "Smith security upgrade" }] }], [bad, bad]);
    await expect(run).rejects.toThrow(/Smith, step 1 .*ended BLOCKED \(at .+: .+\)/);
    expect(t.texts().some((x) => /^❌ Smoke failed: .*ended BLOCKED \(at /.test(x))).toBe(true);
  });

  it("checks the receipt text", async () => {
    const { run } = await smoke([{ name: "Smith", steps: [{ say: "Smith security upgrade", receipt: ["Requested product: Sony ultra slim mount"] }] }]);
    await expect(run).rejects.toThrow(/receipt is missing "Requested product: Sony ultra slim mount"/);
  });
});

describe("smoke scenarios", () => {
  it("name only roles the shipped patterns have", async () => {
    const { loadPatterns } = await import("@sd/build");
    const patterns = await loadPatterns();
    const roles = new Set(patterns.flatMap((p) => p.roles.map((r) => r.role)));
    const names = new Set(patterns.map((p) => p.pattern));
    for (const s of SMOKE_SCENARIOS.flatMap((x) => x.steps)) {
      for (const role of [...Object.keys(s.expect ?? {}), ...Object.keys(s.atLeast ?? {})]) expect(roles, role).toContain(role);
      if (s.pattern) expect(names, s.pattern).toContain(s.pattern);
    }
  });
});
