import { answerLabels, OPEN_INTAKE_STATES, parseApprovalText, type RunSignal, type ThreadRef } from "@sd/core";
import {
  googleChatMessageReplyBody,
  googleChatReplyBody,
  isAddonBody,
  parseGoogleChatEvent,
  renderGoogleChat,
  type InboundEvent,
  type RenderOptions,
  type RequestVerifier,
  type View,
  type WebhookReply,
} from "@sd/channels";
import type { Person, RunRecord, Store } from "@sd/store";
import { WorkflowClosedError, type RetainerInvoiceRecord, type WorkflowPort } from "@sd/worker";

/**
 * Webhook front door. Deterministic code only: verify the provider, resolve the
 * person, capture the original message, claim it, then hand off to the run's
 * workflow. No LLM is called here (PRD §6.2, §10.2).
 */
export interface GatewayDeps {
  store: Store;
  workflows: WorkflowPort;
  verifyGoogleChat: RequestVerifier;
  log?: (entry: Record<string, unknown>) => void;
  /** How card buttons in a synchronous reply call back (the endpoint URL for add-on Chat apps). */
  renderOptions?: RenderOptions;
}

export interface WebhookRequest {
  authorization: string | undefined;
  body: Uint8Array;
}

const reply = (text: string): WebhookReply => ({ status: 200, body: { text } });
const card = (deps: GatewayDeps, view: View): WebhookReply => ({ status: 200, body: renderGoogleChat(view, deps.renderOptions) });
const silent: WebhookReply = { status: 200, body: {} };

const HELP = [
  "I turn a project description into a scope receipt and, once you approve it, a held conceptual-budget PDF.",
  "Send the client, address, rooms, what they want, what happens to existing gear, budget and timeline. \"Unknown\" is a fine answer.",
  "To change a scope before approving, tap Edit or just reply. To change a finished budget, tap \"Revise this budget\" under it (or start a message with \"revise\").",
  'To start a different job while one is still open here, start your message with "new request".',
  "Commands: `status` (your recent runs), `reset` (abandon the request in this conversation), `help`.",
].join("\n");

async function withRetry<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      if ((err as { final?: boolean }).final) throw err;
      last = err;
      await new Promise((r) => setTimeout(r, 200 * 2 ** i));
    }
  }
  throw last;
}

export async function handleGoogleChat(deps: GatewayDeps, req: WebhookRequest): Promise<WebhookReply> {
  if (!(await deps.verifyGoogleChat(req.authorization))) return { status: 401, body: { error: "unauthenticated" } };
  const out = await handleEvent(deps, parseGoogleChatEvent(req.body));
  // Workspace add-on Chat apps expect replies wrapped in a host-app action.
  const body = out.body as Record<string, unknown>;
  if (!isAddonBody(req.body)) return out;
  if (typeof body.text === "string") return { status: out.status, body: googleChatReplyBody(body.text, true) };
  if (body.cardsV2) return { status: out.status, body: googleChatMessageReplyBody(body, true) };
  return out;
}

export async function handleEvent(deps: GatewayDeps, event: InboundEvent): Promise<WebhookReply> {
  const { store } = deps;
  const log = deps.log ?? (() => {});
  if (event.kind === "ignored") {
    log({ msg: "event ignored", reason: event.reason });
    return silent;
  }

  const person = event.sender.isHuman ? await store.resolvePerson(event.platform, event.sender.providerUserId) : null;
  if (!person) {
    await store.appendEvent(null, "unauthorized_sender", "system", {
      platform: event.platform,
      providerUserId: event.sender.providerUserId,
      email: event.sender.email,
      displayName: event.sender.displayName,
    });
    return reply("You're not set up to use System Designer yet. Ask Henry to add you.");
  }
  // Pilot hold: only DMs with authorized people and explicitly allowed internal spaces.
  if (!event.isDirectMessage && !(await store.isAllowedSpace(event.platform, event.thread.spaceId))) {
    await store.appendEvent(null, "space_not_allowed", person.id, { thread: event.thread });
    return reply("This space isn't approved for System Designer. Message me directly or ask Henry to add the space.");
  }

  // Remember each person's direct conversation, so admins can be asked for margin decisions.
  if (event.isDirectMessage) await store.rememberDirectSpace(event.platform, event.sender.providerUserId, event.thread.spaceId);

  if (event.kind === "margin_click") {
    return decideMargin(deps, person, event.exceptionId, event.decision, event.providerEventId, "button");
  }
  if (event.kind === "approve_click") {
    return approve(deps, person, event.thread, event.receiptId, event.scopeHash, event.providerEventId, "button");
  }
  if (event.kind === "answer_click") return answer(deps, person, event);
  if (event.kind === "control_click") return control(deps, person, event);
  return message(deps, person, event);
}

/** A tapped answer to a question card. The workflow applies it and posts the next question or the receipt. */
async function answer(deps: GatewayDeps, person: Person, event: Extract<InboundEvent, { kind: "answer_click" }>): Promise<WebhookReply> {
  const { store } = deps;
  const receipt = await store.getReceipt(event.receiptId);
  if (!receipt) return reply("I can't find that question any more.");
  const run = await store.getRun(receipt.run_id);
  if (run.person_id !== person.id) return reply("Only the person who made this request can answer its questions.");
  const latest = await store.latestReceipt(run.id);
  if (!OPEN_INTAKE_STATES.includes(run.state) || receipt.superseded_at || latest?.id !== receipt.id) {
    return reply("That question was already answered. Use the latest card.");
  }
  const labels = answerLabels(event.field, event.values);
  if (!labels) return reply(event.values.length ? "That isn't one of the choices. Pick from the card, or type your answer." : "Pick at least one option, then tap Done.");
  if (!(await store.claimMessage(event.platform, event.providerEventId, "answer", run.id))) return silent;
  if ((await signal(deps, run.id, { type: "answer", receiptId: receipt.id, field: event.field, values: event.values })) === "closed") {
    await store.transitionRun(run.id, "FAILED", "system", { error: "workflow is no longer running" });
    return reply("Your previous request in this conversation stopped with an error, so I've closed it. Please send your request again as a new message.");
  }
  return reply(`✓ ${labels.join(", ")}`);
}

/** How long after a budget is finished a "revise …" message still revises it. */
const REVISION_WINDOW_DAYS = 14;
// Only an explicit "revise": in a DM every job shares one conversation, so "change the panel for the Joneses" may be a new job.
const REVISE_WORDS = /^(revise|revision)\b/i;
const EDIT_PROMPT = "What should change? Reply in plain words, for example \"make it 4 eeros\", \"remove the niche\" or \"client is Monica Greene\".";
const RETAINER_EMAIL_PROMPT = "What email should the retainer invoice go to? Reply with just the address, or \"cancel\".";
const retainerConfirmPrompt = (email: string) => `Send the retainer invoice to ${email}? Reply "yes", another address, or "cancel".`;
/** How long after "Send design retainer" a typed address still answers it. */
const RETAINER_EMAIL_HOURS = 24;
/**
 * One email address and nothing else. The retainer invoice goes only to an
 * address the rep typed and this matched; a model never supplies it
 * (customer_email is an authority key).
 */
const EMAIL = /^(?!\.)(?!.*\.\.)[A-Za-z0-9._%+'-]{1,64}(?<!\.)@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,24}$/;
export const isInvoiceEmail = (text: string) => text.length <= 100 && EMAIL.test(text);
const EMAIL_IN_TEXT = /[A-Za-z0-9._%+'-]+@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,24}/g;

/**
 * The one email address the rep typed in the request itself: the messages captured for the
 * run and the budgets it revises, never model output. Null when there is none, or several.
 * The rep's own address (a signature) is not the client's.
 */
async function emailInRequest(store: Store, run: RunRecord): Promise<string | null> {
  const texts: string[] = [];
  for (let r: RunRecord | null = run; r; r = r.parent_run_id ? await store.getRun(r.parent_run_id) : null) {
    texts.push((await store.getIntake(r.intake_id)).text);
    // Messages read together with the request (a contact-only first message, then the scope).
    for (const e of (await store.listEvents(r.id)).filter((x) => x.type === "intake_combined")) {
      for (const id of e.data.intakeIds as string[]) texts.push((await store.getIntake(id)).text);
    }
  }
  const own = (await store.requesterEmail(run.id))?.toLowerCase();
  const found = new Map<string, string>();
  for (const m of texts.flatMap((t) => t.match(EMAIL_IN_TEXT) ?? [])) {
    const email = m.replace(/^[.'-]+|[.'-]+$/g, "");
    if (isInvoiceEmail(email) && email.toLowerCase() !== own && !found.has(email.toLowerCase())) found.set(email.toLowerCase(), email);
  }
  return found.size === 1 ? [...found.values()][0]! : null;
}

/** Card controls: edit or restart an open scope, revise a finished budget, or start a new request. */
async function control(deps: GatewayDeps, person: Person, event: Extract<InboundEvent, { kind: "control_click" }>): Promise<WebhookReply> {
  const { store } = deps;
  if (event.control === "intake_answer" || event.control === "intake_new") return intakeChoice(deps, person, event);
  if (event.control === "edit_scope" || event.control === "start_over") {
    const receipt = await store.getReceipt(event.ref);
    if (!receipt) return reply("I can't find that receipt any more.");
    const run = await store.getRun(receipt.run_id);
    if (run.person_id !== person.id) return reply("Only the person who made this request can change it.");
    if (!OPEN_INTAKE_STATES.includes(run.state)) {
      return reply("That scope is already approved. When the budget is posted, tap \"Revise this budget\" to change it.");
    }
    if (event.control === "edit_scope") return reply(EDIT_PROMPT);
    if (!(await store.claimMessage(event.platform, event.providerEventId, "reset", run.id))) return silent;
    const { staleRunIds } = await store.resetSession(event.thread, person.id);
    for (const runId of staleRunIds) await signal(deps, runId, { type: "invalidate", reason: "session reset" });
    return reply("Cleared. Send the request again whenever you're ready.");
  }
  const run = await store.getRun(event.ref).catch(() => null);
  if (!run) return reply("I can't find that budget any more.");
  if (run.person_id !== person.id) {
    return reply(event.control === "send_retainer" ? "Only the person who made this request can send its retainer." : "Only the person who made this request can revise it.");
  }
  if (event.control === "new_request") {
    await store.clearPendingRevision(event.thread);
    await store.clearPendingRetainer(event.thread);
    return reply("OK. Send the new request whenever you're ready.");
  }
  if (event.control === "send_retainer") {
    if (run.state !== "READY_HELD") {
      return reply(run.state === "SUPERSEDED" ? "That budget was revised. Send the retainer from the newest one." : "That budget isn't finished yet.");
    }
    const sent = await store.readArtifact<RetainerInvoiceRecord>(run.id, "retainer", "invoice");
    if (sent) return reply(`The design retainer already went to ${sent.sent_to} from QuickBooks (invoice ${sent.qbo_doc_number}).`);
    if (!(await store.claimMessage(event.platform, event.providerEventId, "retainer", run.id))) return silent;
    // The workflow starts when the rep replies with the client's email, or "yes" to the one in the request (see message()).
    const suggested = await emailInRequest(store, run);
    await store.setPendingRetainer(event.thread, run.id, person.id, suggested);
    return reply(suggested ? retainerConfirmPrompt(suggested) : RETAINER_EMAIL_PROMPT);
  }
  if (!(await revisable(store, run))) {
    return reply(run.state === "SUPERSEDED" ? "That budget was already revised. Use the newest one." : "That budget isn't finished, so it can't be revised yet.");
  }
  await store.clearPendingRetainer(event.thread);
  await store.setPendingRevision(event.thread, run.id, person.id);
  return reply(EDIT_PROMPT);
}

/** The rep's answer to "an answer to my questions, or a new request?" about a message they sent (`ref` is that message). */
async function intakeChoice(deps: GatewayDeps, person: Person, event: Extract<InboundEvent, { kind: "control_click" }>): Promise<WebhookReply> {
  const { store } = deps;
  const intake = await store.getIntake(event.ref).catch(() => null);
  if (!intake) return reply("I can't find that message any more.");
  if (intake.person_id !== person.id) return reply("Only the person who sent that message can choose.");
  const open = await store.findOpenRun(event.thread);
  if (!(await store.claimMessage(event.platform, event.providerEventId, event.control, open?.id ?? null))) return silent;
  if (event.control === "intake_answer") {
    if (!open || open.person_id !== person.id) return reply("That request is no longer open. Send your message again to start it as a new request.");
    if (!(await store.claimMessage(intake.platform, intake.provider_message_id, "clarification", open.id))) return reply("That message was already used.");
    if ((await signal(deps, open.id, { type: "clarification", intakeId: intake.id })) === "closed") {
      await store.transitionRun(open.id, "FAILED", "system", { error: "workflow is no longer running", intakeId: intake.id });
      return reply("Your previous request in this conversation stopped with an error, so I've closed it. Please send your request again as a new message.");
    }
    return reply("✓ Using it as your answer.");
  }
  // A new request: the message starts its own run in this session, after the open one closes.
  if (intake.session_generation !== (await store.currentGeneration(event.thread))) return reply("This conversation was reset since then. Send the request again.");
  const building = await store.findBuildingRun(event.thread);
  if (building && (await deps.workflows.isRunning(building.id))) return reply("I'm still building the proposal approved here. Send the new request after it's posted.");
  const client = open ? await openClient(store, open) : null;
  const closed = await closeForNewRequest(deps, person, event.thread, intake.id);
  const started = await store.startRun(intake);
  if (!started.ok) return reply(started.reason === "already_claimed" ? "That message was already used." : "Another request is open here. Send the new request again in a moment.");
  try {
    await withRetry(() => deps.workflows.start(started.run.id));
  } catch (err) {
    await store.appendEvent(started.run.id, "workflow_start_failed", "system", { error: String(err) });
    return reply("I saved your request but couldn't start working on it. It will be picked up automatically; nothing was sent anywhere.");
  }
  return reply(closed.length ? `Closed the open request${client ? ` for ${client}` : ""}. Working on this new request now.` : "Working on it as a new request now.");
}

/** The finished budget this person asked to send a retainer for in this thread, while it is still finished and the ask is fresh. */
async function pendingRetainerRun(
  deps: GatewayDeps,
  person: Person,
  event: Extract<InboundEvent, { kind: "message" }>,
): Promise<{ run: RunRecord; suggested: string | null } | null> {
  const { store } = deps;
  const pending = await store.pendingRetainer(event.thread, RETAINER_EMAIL_HOURS);
  if (!pending || pending.person_id !== person.id) return null;
  const run = await store.getRun(pending.run_id);
  if (run.state === "READY_HELD") return { run, suggested: pending.suggested_email };
  await store.clearPendingRetainer(event.thread);
  return null;
}

/**
 * A finished budget, or a build that stopped after its scope was approved: both revise from the approved scope
 * (Zack's Giessel job, 2026-10-26: the blocked run could only be revised from a budget that was never made).
 */
async function revisable(store: Store, run: RunRecord): Promise<boolean> {
  return run.state === "READY_HELD" || (run.state === "BLOCKED" && (await store.getApprovalForRun(run.id)) !== null);
}

/** The finished run a new message revises: one the requester tapped Revise on, or their latest budget when the message starts with "revise". */
async function revisionTarget(deps: GatewayDeps, person: Person, event: Extract<InboundEvent, { kind: "message" }>): Promise<string | null> {
  const { store } = deps;
  const pending = await store.pendingRevision(event.thread);
  if (pending && pending.person_id === person.id) {
    const run = await store.getRun(pending.run_id);
    if (await revisable(store, run)) return run.id;
    await store.clearPendingRevision(event.thread);
  }
  if (!REVISE_WORDS.test(event.text.trim())) return null;
  const latest = await store.findLatestFinishedRun(event.thread, REVISION_WINDOW_DAYS);
  return latest && latest.person_id === person.id ? latest.id : null;
}

async function message(deps: GatewayDeps, person: Person, event: Extract<InboundEvent, { kind: "message" }>): Promise<WebhookReply> {
  const { store } = deps;
  const generation = await store.currentGeneration(event.thread);
  // Capture first, before anything interprets the text (PRD §7.2).
  const { intake } = await store.captureIntake(
    {
      platform: event.platform,
      providerMessageId: event.providerMessageId,
      spaceId: event.thread.spaceId,
      threadId: event.thread.threadId,
      requesterProviderId: event.sender.providerUserId,
      requesterEmail: event.sender.email,
      text: event.text,
      attachments: event.attachments.map((a) => ({ ...a, admitted: false as const })),
      providerTime: event.providerTime,
      rawBytes: event.rawBytes,
    },
    person,
    generation,
  );
  const claim = (purpose: string, runId: string | null = null) => store.claimMessage(event.platform, event.providerMessageId, purpose, runId);
  const text = event.text.trim();

  if (/^(help|\/help|\?)$/i.test(text)) return (await claim("help")) ? reply(HELP) : silent;

  if (/^\/?status$/i.test(text)) {
    if (!(await claim("status"))) return silent;
    const runs = await store.listRunsForPerson(person.id, 5);
    if (!runs.length) return reply("You have no proposal runs yet.");
    return reply(["Your recent runs:", ...runs.map((r) => `• ${r.id.slice(4, 12)} — ${r.state}`)].join("\n"));
  }

  if (/^\/?reset$/i.test(text)) {
    if (!(await claim("reset"))) return silent;
    const { staleRunIds } = await store.resetSession(event.thread, person.id);
    for (const runId of staleRunIds) await signal(deps, runId, { type: "invalidate", reason: "session reset" });
    return reply(staleRunIds.length ? "Cleared. The open request here is closed and its receipt can no longer be approved." : "Nothing to clear.");
  }

  const marginText = /^\s*(approve|decline) exception\s+(MX-[A-Z0-9]+)\s*$/i.exec(text);
  if (marginText) {
    if (!(await claim("margin_decision"))) return silent;
    const decision = marginText[1]!.toLowerCase() === "approve" ? "approved" : "declined";
    return decideMargin(deps, person, marginText[2]!.toUpperCase(), decision, event.providerMessageId, "text");
  }

  const approvalReceipt = parseApprovalText(text);
  if (approvalReceipt) {
    if (!(await claim("approval"))) return silent;
    const receipt = await store.getReceipt(approvalReceipt);
    if (!receipt?.scope_hash) return reply(`I can't find an approvable receipt ${approvalReceipt}.`);
    return approve(deps, person, event.thread, receipt.id, receipt.scope_hash, event.providerMessageId, "text");
  }

  // "Send design retainer" asked for the invoice email: an address, "yes" to the one offered, or "cancel", answers it.
  const pendingRetainer = await pendingRetainerRun(deps, person, event);
  if (pendingRetainer) {
    const { run: retainer, suggested } = pendingRetainer;
    const email = isInvoiceEmail(text) ? text : suggested && /^(y|yes)[.!]?$/i.test(text) ? suggested : null;
    if (email) {
      if (!(await claim("retainer_email", retainer.id))) return silent;
      await withRetry(() => deps.workflows.startRetainer(retainer.id, event.providerMessageId, email));
      await store.clearPendingRetainer(event.thread);
      return reply(`Sending the design retainer to ${email} from QuickBooks. I'll confirm here in a moment.`);
    }
    if (/^cancel$/i.test(text)) {
      if (!(await claim("retainer_cancel", retainer.id))) return silent;
      await store.clearPendingRetainer(event.thread);
      return reply("OK, no retainer sent. Tap \"Send design retainer\" again when you have the client's email.");
    }
    // Other text goes to a revision or open request this person also has here; otherwise it is not a new request.
    const revising = await store.pendingRevision(event.thread);
    if (revising?.person_id !== person.id && !(await store.findOpenRun(event.thread))) {
      if (!(await claim("retainer_email_invalid", retainer.id))) return silent;
      return reply(
        suggested
          ? `That doesn't look like one email address. Reply "yes" to send it to ${suggested}, just the client's email (like jane@example.com), or "cancel".`
          : "That doesn't look like one email address. Reply with just the client's email (like jane@example.com), or \"cancel\".",
      );
    }
  }

  const newRequest = NEW_REQUEST_WORDS.test(text);
  // "New request …" is never a revision of the last budget, even after Revise was tapped.
  if (newRequest) await store.clearPendingRevision(event.thread);
  let closedFor: string | null = null;
  const open = await store.findOpenRun(event.thread);
  if (open) {
    if (open.person_id !== person.id) {
      await claim("ignored_not_requester", open.id);
      return reply("This conversation has an open request from someone else. Start a new thread for yours.");
    }
    // A redelivered "new request …" finds the run it started open: nothing more to do.
    if (open.intake_id === intake.id) return silent;
    if (newRequest) {
      // "New request" alone closes the open one and waits; with a request after it, that request starts now.
      const client = await openClient(store, open);
      await closeForNewRequest(deps, person, event.thread, intake.id);
      if (!text.replace(NEW_REQUEST_WORDS, "").trim()) {
        await claim("new_request", open.id);
        return reply(`Closed the open request${client ? ` for ${client}` : ""}. Send the new request whenever you're ready.`);
      }
      closedFor = client ?? "";
    } else {
      // A message that reads like another job is asked about, not read into this one's answers (Zack's Giessel/Dunham job, 2026-10-26).
      const why = await looksLikeNewRequest(store, open, text);
      if (why) {
        await store.appendEvent(open.id, "intake_choice_asked", person.id, { intakeId: intake.id, why });
        return card(deps, { kind: "intake_choice", intakeId: intake.id, text: `${why} Is it an answer to my questions, or a new request? A new request closes the open one.` });
      }
    }
  }
  if (open && closedFor === null) {
    if (!(await claim("clarification", open.id))) return silent;
    if ((await signal(deps, open.id, { type: "clarification", intakeId: intake.id })) === "closed") {
      // The run's workflow stopped without closing the run (for example after an error): close it, don't go silent.
      await store.transitionRun(open.id, "FAILED", "system", { error: "workflow is no longer running", intakeId: intake.id });
      return reply("Your previous request in this conversation stopped with an error, so I've closed it. Please send your request again as a new message.");
    }
    return silent;
  }

  const building = await store.findBuildingRun(event.thread);
  let closedBuild = false;
  if (building) {
    if (await deps.workflows.isRunning(building.id)) {
      await claim("ignored_building", building.id);
      return reply(
        event.isDirectMessage
          ? "I'm still building the proposal approved in this conversation and will post it here when it's done. Send your next request after that."
          : "The scope in this thread is approved and still being built. Start a new thread for a new request or a scope change.",
      );
    }
    // The build's workflow died (for example on an error before failures were reported): close it so it no longer holds the conversation.
    await store.transitionRun(building.id, "FAILED", "system", { error: "workflow is no longer running", intakeId: intake.id });
    closedBuild = true;
  }

  const parentRunId = await revisionTarget(deps, person, event);
  // "hi", "test" or a bare mention carries no job: answer with an example instead of opening a run that waits two
  // weeks for one (11 of the 25 runs that went stale by Dec 4, 2026 started this way).
  if (!parentRunId && !event.attachments.length && isGreeting(text)) return (await claim("greeting")) ? reply(closedBuild ? `${GREETING_REPLY}\n\n(The previous build here stopped with an error, so I've closed it.)` : GREETING_REPLY) : silent;
  const started = await store.startRun(intake, parentRunId ? { parentRunId } : {});
  if (!started.ok) {
    // Duplicate delivery, or another message opened a run first: never start a second run.
    return silent;
  }
  try {
    await withRetry(() => deps.workflows.start(started.run.id));
  } catch (err) {
    await store.appendEvent(started.run.id, "workflow_start_failed", "system", { error: String(err) });
    return reply("I saved your request but couldn't start working on it. It will be picked up automatically; nothing was sent anywhere.");
  }
  if (closedFor !== null) return reply(`Closed the open request${closedFor ? ` for ${closedFor}` : ""}. Working on this new request now.`);
  return closedBuild ? reply("The previous build in this conversation stopped with an error, so I've closed it. Working on this new request now.") : silent;
}

export const GREETING_REPLY = [
  "Hi! Send me a job and I'll write up the scope for you to approve, then a conceptual budget. For example:",
  "\"Client: Jane Smith, 123 Main St, Richmond. Residential. Mount a 65-inch TV over the living room fireplace with a Sonos Arc Ultra, and add 3 eero access points for whole-home Wi-Fi. Budget about $8k, install in January.\"",
  "Send what you know. \"Unknown\" is a fine answer, and I'll ask for anything I need. Type `help` for more.",
].join("\n\n");

/** Words that carry no job on their own: a greeting, a test, the app's name. */
const GREETING_WORDS = new Set([
  "hi", "hii", "hello", "hey", "heya", "hiya", "howdy", "yo", "sup", "hola", "greetings", "morning", "afternoon", "evening", "good",
  "test", "testing", "tests", "ping", "job", "there", "system", "designer", "sd", "bot", "you", "are", "working", "anyone", "ok", "okay", "start",
]);

/** A message that is only a greeting, a test or a mention of the app ("hi", "test", "@System Designer", "Hi TEST JOB"). */
export function isGreeting(text: string): boolean {
  const words = text
    .replace(/@[\w.-]+(?:\s+designer)?/gi, " ")
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter(Boolean);
  return words.length <= 6 && words.every((w) => GREETING_WORDS.has(w));
}

/** "New request: …" starts a different job even while another waits for answers here. */
const NEW_REQUEST_WORDS = /^\s*new\s+(?:request|job|project)\b\s*[:.,\-–—]?\s*/i;

/** Labeled intake fields at the start of a line ("Client:", "Address -"): three or more read as a request, not an answer. */
const INTAKE_FIELD = /^\s*[-*•]?\s*(client|customer|address|property|location|rooms?|systems?|scope|budget|timeline|existing(?: gear| equipment)?|contact|phone|email)\s*[:\-–]/gim;
const CLIENT_LINE = /(?:^|\n|\.\s)\s*[-*•]?\s*(?:client|customer)(?:\s+name)?\s*[:\-–]\s*([^\n.;,]+)/i;
const NAME_FILLER = new Set(["and", "the", "family", "residence", "res", "inc", "llc", "mr", "mrs", "ms", "dr", "job", "project"]);
const nameWords = (s: string) => new Set(s.toLowerCase().split(/[^a-z]+/).filter((w) => w.length > 2 && !NAME_FILLER.has(w)));

/** The client the open request is for, as its latest receipt read it. */
async function openClient(store: Store, run: RunRecord): Promise<string | null> {
  return (await store.latestReceipt(run.id))?.body.extraction.client?.trim() || null;
}

/**
 * Why a message sent while a request waits for answers looks like a different job, or null: it names a client
 * who isn't the open request's, or it is a whole intake (three or more labeled fields such as Client, Address, Budget).
 */
async function looksLikeNewRequest(store: Store, run: RunRecord, text: string): Promise<string | null> {
  const current = await openClient(store, run);
  const named = CLIENT_LINE.exec(text)?.[1]?.trim();
  if (named && current) {
    const [a, b] = [nameWords(named), nameWords(current)];
    if (a.size && b.size && ![...a].some((w) => b.has(w))) return `This names ${named}, but the open request is for ${current}.`;
  }
  const fields = new Set([...text.matchAll(INTAKE_FIELD)].map((m) => m[1]!.toLowerCase().replace(/s$/, "")));
  if (fields.size >= 3) return `This reads like a whole new request${current ? `, and the open request is for ${current}` : ""}.`;
  return null;
}

/** Close the open request here so a new one can start, and stop its workflow. */
async function closeForNewRequest(deps: GatewayDeps, person: Person, thread: ThreadRef, intakeId: string): Promise<string[]> {
  const ids = await deps.store.closeOpenRuns(thread, person.id, { intakeId });
  for (const id of ids) await signal(deps, id, { type: "invalidate", reason: "new request" });
  return ids;
}

async function approve(
  deps: GatewayDeps,
  person: Person,
  thread: ThreadRef,
  receiptId: string,
  scopeHash: string,
  providerEventId: string,
  method: "button" | "text",
): Promise<WebhookReply> {
  const result = await deps.store.commitApproval({ receiptId, scopeHash, approverPersonId: person.id, thread, providerEventId, method });
  if (!result.ok) return reply(`I can't accept that approval: ${result.reason}.`);
  if (result.duplicate) return reply(`${receiptId} is already approved.`);
  // The approval is committed. If this signal is lost the workflow reconciles it from the database.
  await signal(deps, result.runId, { type: "approved", receiptId, scopeHash, approvalId: result.approvalId });
  return reply(`✅ Scope ${receiptId} approved by ${person.display_name}.`);
}

async function decideMargin(
  deps: GatewayDeps,
  person: Person,
  exceptionId: string,
  decision: "approved" | "declined",
  providerEventId: string,
  method: "button" | "text",
): Promise<WebhookReply> {
  const result = await deps.store.decideMarginException({ exceptionId, deciderPersonId: person.id, decision, providerEventId, method });
  if (!result.ok) return reply(`I can't record that decision: ${result.reason}.`);
  if (result.duplicate) return reply(`${exceptionId} is already ${result.decision}.`);
  // The decision is committed. If this signal is lost the workflow reconciles it from the database.
  await signal(deps, result.runId, { type: "margin_decision", exceptionId, decision });
  return reply(decision === "approved" ? `✅ Margin exception ${exceptionId} approved by ${person.display_name}. The PDF is on its way to the requester.` : `Margin exception ${exceptionId} declined by ${person.display_name}. The run is stopped.`);
}

async function signal(deps: GatewayDeps, runId: string, s: RunSignal): Promise<"delivered" | "closed" | "failed"> {
  try {
    await withRetry(async () => {
      try {
        await deps.workflows.signal(runId, s);
      } catch (err) {
        // A closed workflow will not reopen: retrying only delays the answer.
        if (err instanceof WorkflowClosedError) throw Object.assign(err, { final: true });
        throw err;
      }
    });
    return "delivered";
  } catch (err) {
    await deps.store.appendEvent(runId, "signal_delivery_failed", "system", { signal: s.type, error: String(err) });
    return err instanceof WorkflowClosedError ? "closed" : "failed";
  }
}
