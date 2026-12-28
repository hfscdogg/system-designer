import type { ScopeExtraction } from "./scope.ts";

/**
 * Deterministic normalization (PRD §8.2). Equivalent phrasings map to the same
 * canonical terms so the scope hash is stable. The tables are bounded: a term
 * that matches nothing is kept as the requester wrote it (whitespace and case
 * folded), never coerced into a known pattern.
 */

/** Power gear the power pattern prices: Wiremold cord channel and a recessed in-wall box (VersaBox). */
const POWER_GEAR = /\b(wire ?mold(ing)?|wire ?mould|cord ?mate|cord (covers?|channels?|raceways?)|versa ?box(es)?|recessed (in-wall )?(box|enclosure|outlet|receptacle|power)(es|s)?|in-wall (box|enclosure)(es|s)?)\b/;

const FUNCTIONAL_SYSTEMS: Array<[canonical: string, patterns: RegExp[]]> = [
  ["intrusion_security", [/\b((?<!(smoke|fire|co|monoxide) )alarm|alarm panel|security|security panel|intrusion|burglar|door contacts?|window contacts?|(?:door\/window|wireless) contacts?|glass[- ]?break( sensors?)?|motion (detector|sensor)s?|(?<!(lutron|scene|lighting|control4|c4) )(alarm |security )?keypads?(?! for lighting| locks?))\b/]],
  ["alarm_monitoring", [/\b(alarm\.com|monitoring|central station|monitored)\b/]],
  ["fire_detection", [/\b(fire|smoke)( detection| detectors?| alarms?| sensors?)?\b/]],
  ["co_detection", [/\b(co|carbon monoxide)( detection| detectors?| alarms?| sensors?)\b/]],
  ["climate_control", [/\b(thermostats?|hvac control|climate( control)?)\b/]],
  ["video_doorbell", [/\b(video )?door ?bell\b/]],
  // An SVR/NVR records the cameras: "a streaming video recorder" is surveillance, not a TV.
  ["video_surveillance", [/\b((?<!door ?bell )cameras?|cctv|surveillance|nvr|svr|dvr|(streaming |stream )?video recorders?)\b/]],
  // Music through the house is its own system (Sonos amps and architectural speakers); TVs and theaters are audio_video.
  ["whole_home_audio", [/\b(sonos|whole[- ](home|house) (audio|music)|distributed audio|multi[- ]room (audio|music)|background music|(in|on)[- ](ceiling|wall) speakers?|ceiling speakers?|outdoor speakers?|landscape speakers?|patio speakers?|speakers?|music|sonos amps?|(?<!\d ?)amps?|amplifiers?)\b/]],
  // Bare "video" is a TV; "video doorbell" and "video cameras" are their own systems. Streaming is the TV's
  // source (an Apple TV), priced by the TV pattern (Zack's Crowder job, 2026-10-13).
  ["audio_video", [/\b(tvs?|television|home theater|theatre|media room|audio[/ -]?video|a\/v|av|soundbar|surround( sound)?|video(?! ?(door ?bell|surveillance|cameras?|security|recorders?))|streaming(?! video recorders?)( devices?| media| players?| boxes?| sticks?)?|streamers?|apple ?tv( 4k)?|roku|fire ?tv( stick)?|chromecast|media players?)\b/]],
  // New-construction cabling; listed before networking so "network drops" are wiring, not Wi-Fi.
  // Cabling into a finished home is the same work: "structured cabling", "Cat6 home runs", a patch panel
  // (Zack's Giessel job, 2026-10-26, went to the Wi-Fi pattern as "network cabling" and priced nothing).
  ["structured_wiring", [/\b(structured (wiring|cabling)|pre-?wire|prewiring|pre-?wired|low[- ]voltage (wiring|cabling)|cat ?6 (runs?|drops?|wiring)|data (drops?|outlets?|runs?)|network (drops?|outlets?|wiring)|(cat ?6|ethernet|data|network) (cabling|home runs?)|patch panels?|keystone (jacks?|plates?|patch panels?)|rough[- ]?in)\b/]],
  // "wireless" alone names how a device connects (wireless contacts, sensors), not a network.
  ["networking", [/\b(wi-?fi|network(ing)?(?! (drops?|outlets?|wiring|cabling|home runs?))|access points?|router|wireless (network|internet|coverage))\b/]],
  // Bare "automation" is too broad (pool automation): only whole-home control platforms.
  ["home_automation", [/\b(control4|c4|halo( remotes?)?|(home|house) automation|smart home|whole[- ](home|house) control|universal remote|savant|crestron)\b/]],
  // Linear (tape) lighting is a fixture kit with its electrician labor, not a Lutron control system (Henry, 2026-11-09:
  // "10' linear lighting in the kitchen" priced a RadioRA processor and six dimmers).
  ["linear_lighting", [/\b(linear (lighting|lights?)|(led )?tape (lighting|lights?)|led tape|strip (lighting|lights?)|light ?strips?|under[- ]?cabinet (lighting|lights?)|cove (lighting|lights?)|toe[- ]?kick (lighting|lights?))\b/]],
  ["lighting_control", [/\b(lighting control|lutron|dimmers?|keypads? for lighting|(?<!(linear|tape|strip|cabinet|cove|kick|outdoor|exterior|landscape|security|motion|motion-sensing|path|pathway|flood) )lighting)\b/]],
  ["motorized_shades", [/\b(shades?|blinds|motorized (window )?treatments?)\b/]],
  // Residential smart locks (a Yale or Schlage deadbolt) are their own system; card-access doors are access control.
  ["smart_locks", [/\b(smart (door )?locks?|door locks?|deadbolts?|keypad locks?|keyless (entry|locks?)|yale( assure)?|schlage|kwikset)\b/]],
  ["access_control", [/\b(access control|card (readers?|access)|key ?fobs?|door strikes?|electric strikes?|mag(netic)? locks?|gate)\b/]],
  // Small power work beside the low-voltage job: a TV's cord channel, a recessed box, a new outlet (Dillon's Hathaway job,
  // 2026-12-01: "power management" for Wiremold and outlet packages matched no pattern and blocked).
  ["electrical_power", [/^(electrical( work| outlets?| power)?|(power|electrical) (outlets?|work)|outlets?|receptacles?|power( management)?|(wire|cord|cable) management)$/, POWER_GEAR]],
];

/** Service categories are labor/service delivery only (PRD §8.1). */
const SERVICE_CATEGORIES: Array<[canonical: string, patterns: RegExp[]]> = [
  ["design", [/\b(design|engineering|system design)\b/]],
  ["prewire", [/\b(pre-?wire|rough[- ]?in|wiring|cabling)\b/]],
  ["installation", [/\b(install(ation)?|trim(-out)?|mounting)\b/]],
  ["programming", [/\b(programming|configuration|setup|set-up)\b/]],
  ["testing", [/\btest(ing)?\b/]],
  ["commissioning", [/\bcommission(ing)?\b/]],
  ["project_management", [/\b(project management|pm|coordination)\b/]],
  ["training", [/\b(training|walkthrough|orientation)\b/]],
  ["removal", [/\b(removal|demo(lition)?|decommission(ing)?|take[- ]?out)\b/]],
  ["monitoring_activation", [/\b(monitoring activation|activate monitoring|account activation)\b/]],
];

function clean(s: string): string {
  return s.normalize("NFKC").replace(/\s+/g, " ").trim();
}

function fold(s: string): string {
  return clean(s).toLowerCase();
}

function uniqSorted(values: string[]): string[] {
  return [...new Set(values.filter((v) => v.length > 0))].sort();
}

/** Map free text to every canonical term it names. Empty when nothing matches. */
function matchAll(table: Array<[string, RegExp[]]>, text: string): string[] {
  const t = fold(text);
  return table.filter(([, patterns]) => patterns.some((p) => p.test(t))).map(([c]) => c);
}

/**
 * Words that describe a camera rather than name another system: "security
 * cameras" are not an alarm, "WiFi cameras" are not a network, "floodlight
 * cameras" are not lighting control. Dropped before matching when the item is
 * about cameras.
 */
const CAMERA_ITEM = /\b(cameras?|cams?|surveillance|cctv|nvr|svr)\b/;
const CAMERA_FEATURES = /\b(security|wi-?fi|wireless|hard-?wired|lighting|lights?|flood ?lights?|motion|power(ed)?|poe)\b/g;

/**
 * A Pro Control remote ("ProRemote", URC) runs the TV and its sources, not a Control4 system: it is the
 * TV's, and prices no CORE 1 controller (Zack's Paulenich job, 2026-10-26).
 */
const OTHER_REMOTE = /\b(pro ?remotes?|pro ?control( remotes?)?|urc( remotes?)?)\b/;

function systemHits(item: string): string[] {
  const t = fold(item);
  if (OTHER_REMOTE.test(t) && !/\b(control4|c4|halo)\b/.test(t)) {
    const hits = matchAll(FUNCTIONAL_SYSTEMS, t.replace(OTHER_REMOTE, " ")).filter((h) => h !== "home_automation");
    return [...new Set([...hits, "audio_video"])];
  }
  return matchAll(FUNCTIONAL_SYSTEMS, CAMERA_ITEM.test(t) ? t.replace(CAMERA_FEATURES, " ") : t);
}

/** The canonical systems a piece of text talks about ("Is the Halo remote compatible with Control4?" → home_automation). */
export function systemsMentioned(text: string): string[] {
  return systemHits(text);
}

/** A TV's own sound: a soundbar and its sub ("Sonos Arc Ultra", "Sonos Sub Mini"). */
const TV_SOUND = /\b(soundbars?|sound bars?|arc( ultra)?|beam|ray|sub( mini)?|subwoofers?)\b/;
/** Music through the house, which a TV's soundbar never is. */
const HOUSE_MUSIC = /\b((in|on)[- ](ceiling|wall)|ceiling|outdoor|landscape|patio|amps?|amplifiers?|era|sonos five|zones?|whole[- ](home|house)|distributed|multi[- ]room|background|music)\b/;

const AUDIO_WORDS = /\b(sonos|audio|speakers?|music|sound)\b/;
const TV_WORDS = /\b(tvs?|television|oled|qled|projector|soundbars?|sound bars?|arc( ultra)?|beam|ray|sub( mini)?|subwoofers?|surround)\b/;

/**
 * With a TV in the job, whole-home audio stays only when the rep's own requests
 * ask for music through the house (in-ceiling speakers, amps, "Sonos in the
 * kitchen"). Otherwise the audio is the TV's sound, priced by the TV pattern's
 * soundbar and sub. The model's system labels ("Sonos sound system",
 * "whole-home audio") vary run to run, so they aren't evidence (Henry's Darren
 * Mackin job, 2026-10-11/12).
 */
function tvSoundOnly(systems: string[], requests: string[]): string[] {
  if (!systems.includes("audio_video") || !systems.includes("whole_home_audio")) return systems;
  const houseMusic = requests.map(fold).some((t) => HOUSE_MUSIC.test(t) || (AUDIO_WORDS.test(t) && !TV_WORDS.test(t)));
  return houseMusic ? systems : systems.filter((s) => s !== "whole_home_audio");
}

/**
 * The other way round: a job the model labels "audio/video" whose requests name no TV but an amplifier or house
 * speakers ("Replace the amplifier for the existing ceiling speakers") is music through the house, not a TV job
 * (staging smoke, Biscuit Belly, 2026-11-12: priced a TV mount and WattBox for an amplifier swap).
 */
function musicNotTv(systems: string[], requests: string[]): string[] {
  if (!systems.includes("audio_video") || systems.includes("whole_home_audio")) return systems;
  const texts = requests.map(fold);
  if (texts.some((t) => TV_WORDS.test(t) || /\b(home theater|theatre|media room|apple ?tv|roku|streaming|streamers?)\b/.test(t))) return systems;
  if (!texts.some((t) => /\b((in|on)[- ](ceiling|wall)|ceiling|outdoor|patio|landscape) speakers?\b|\b(?<!\d ?)amps?\b|\bamplifiers?\b/.test(t))) return systems;
  return [...systems.filter((s) => s !== "audio_video"), "whole_home_audio"];
}

export function normalizeFunctionalSystems(items: string[]): string[] {
  const raw = items.map((item) => ({ item, hits: systemHits(item) }));
  const hasTv = raw.some((m) => m.hits.includes("audio_video"));
  const mapped = raw.map(({ item, hits }) => {
    const t = fold(item);
    // With a TV in the job, a Sonos soundbar or sub ("Sonos Arc Ultra", "Sonos Sub") is the TV's
    // sound, not music through the house (Henry's Darren Mackin job, 2026-10-11). A bare "Sonos" is
    // decided by the requests themselves (tvSoundOnly).
    const tvSound = (hits.includes("audio_video") || hasTv) && hits.includes("whole_home_audio") && !HOUSE_MUSIC.test(t) && TV_SOUND.test(t);
    return { item, hits: tvSound ? [...new Set([...hits.filter((h) => h !== "whole_home_audio"), "audio_video"])] : hits };
  });
  const hasAv = mapped.some((m) => m.hits.includes("audio_video"));
  return uniqSorted(
    mapped.flatMap(({ item, hits }) => {
      if (hits.length) return hits;
      // Bare "audio" ("commercial audio", "restaurant audio system") is the TV's sound when a TV is in scope, otherwise music through the house.
      if (/^((commercial|residential|business|restaurant|retail|office|bar|store|home|house) )?audio( systems?)?$/.test(fold(item))) return [hasAv ? "audio_video" : "whole_home_audio"];
      return [fold(item)];
    }),
  );
}

/** Smoke and CO in one device ("2 smoke/CO detectors", "smoke and carbon monoxide detectors", "combo detectors"). */
export const SMOKE_CO_COMBO = /\b(smoke ?(\/|&|\+|-|and)? ?(co|carbon monoxide)|(co|carbon monoxide) ?(\/|&|\+|and) ?smoke|(combo|combination) (smoke |smoke\/co )?(detectors?|alarms?))\b/;

const THEATER_GEAR =
  /\b(?<!(existing|current|old|the|keep|their|his|her|its|customer's|client's|owner's) )(a\/?v receivers?|avrs?|surround receivers?|(theater|theatre) receivers?|projectors?|projection screens?|[579]\.[124](\.[246])?( (channel|system|surround|setup|sound))?|lcr|left[, ]+center[, ]+(and )?right|center channel)\b/;

/** Music through the house in a theater job: words a theater's own speakers never are ("in-ceiling surround speakers" are not). */
const THEATER_HOUSE_MUSIC = /\b(whole[- ](home|house)|distributed|multi[- ]room|background|music|zones?|outdoor|patio|landscape|kitchen|sonos amps?|(?<!\d ?)amps?|amplifiers?|era( 100| 300)?|sonos five)\b/;
const TV_ITSELF = /\b(tvs?|televisions?|oled|qled|soundbars?|sound bars?|arc( ultra)?|sonos beam|apple ?tv|roku)\b/;

/**
 * A theater job is priced by the theater pattern: whole-home audio stays only when the requests ask for music through the
 * house, and the TV pattern only when they name a TV or soundbar (Henry, 2026-11-13; Dillon's Gayatri job priced the
 * theater as 8 Sonos Subs).
 */
function theaterOnly(systems: string[], requests: string[]): string[] {
  if (!systems.includes("home_theater")) return systems;
  const texts = requests.map(fold);
  return systems.filter(
    (s) => !(s === "whole_home_audio" && !texts.some((t) => THEATER_HOUSE_MUSIC.test(t))) && !(s === "audio_video" && !texts.some((t) => TV_ITSELF.test(t))),
  );
}

/**
 * Systems a device the rep asks for implies, whatever the model listed as systems: the extractor
 * folds "1 x wired smart doorbell camera" into the cameras (Zack's Britt and Bowen-Rees jobs,
 * 2026-10-13), and "smoke/CO detectors" are both smoke and CO detection.
 */
/** Cable runs the request asks Livewire to pull, not ones already there ("existing Cat6", "no need for a new run"). */
const CABLE_ASKED = /\b(?<!(existing|current|old|no) )(cat ?6|cat ?5e?|ethernet|data|network) (cabling|cable runs?|data runs?|runs?|wiring|wire)\b/;

const REQUESTED_SYSTEMS: Array<[systems: string[], pattern: RegExp]> = [
  [["video_doorbell"], /\b((?<!(existing|current|old) )(video|smart|wired|wi-?fi|camera) door ?bells?|door ?bell cam(era)?s?)\b/],
  [["fire_detection", "co_detection"], SMOKE_CO_COMBO],
  // "Security panel × 1" asks for the alarm system even when the model left it off the systems (staging smoke, 2026-10-15).
  [["intrusion_security"], /\b(?<!(existing|current|old|keep the|keep) )(security|alarm|intrusion) (panel|system)s?\b/],
  // A theater's own gear asks for Livewire's theater package (Henry, 2026-11-13): a new AV receiver, a projector and its
  // screen, a 5.1 or 7.1 system, front LCR speakers.
  [["home_theater"], THEATER_GEAR],
  [["electrical_power"], POWER_GEAR],
  // Cable the rep asks for prices the cable: "Add cat6 cabling assuming 100ft per camera" on a camera job changed nothing
  // (Zack's Doyle job, 2026-12-23; Dillon's Frediani job, 2026-12-18: "3 cat 6 data runs to each camera").
  [["structured_wiring"], CABLE_ASKED],
];

const PREWIRE_DONE =
  /\b(pre-?wir(e|ing)( work)? (is |was |are |has been )?(already )?(complete|completed|done|finished|in place)|(already|fully|been) pre-?wired|(home|house) is pre-?wired|existing pre-?wir(e|ing)|pre-?wir(e|ing) (already )?exists|(locations?|drops?|rooms?|cameras?|tvs?|speakers?|outlets?|everything|all) (are|is|were|was|have been|has been) (all )?(already )?pre-?wired)\b/;
/** Pre-wire said done in other words ("pre-wire work (assumed complete)", "all pre-wire assumed done"), not still to do. */
const PREWIRE_DONE_LOOSE = /\bpre-?wir(e|ing)\b(?![^.;]*\b(to be|needs?|will|should|must|remaining|left)\b)[^.;]{0,30}?\b(complete|completed|done|finished|in place)\b/;

/** Work on gear the customer keeps ("Reconnect and test the existing 5.1 system") sells no theater (Dillon's Danny Lewis job, 2026-11-12). */
const KEPT_GEAR = /\b(existing|current|reconnect\w*|reinstall\w*|retain\w*|keep|keeping|kept|reus\w*|remove|removing)\b/;

/**
 * Parts of a TV, theater or network the model sometimes lists as systems of their own ("surge protection", "projection").
 * With a TV, theater or network in the job they are that system's gear, priced by its pattern (the WattBox, the projector
 * and screen), not systems no pattern covers that withhold the total (Dillon's Gayatri Choudhary job, 2026-11-13: no
 * total on any of 15 revisions). Without one, they stay as written and are escalated as before.
 */
const COMPONENT_SYSTEMS = /^(surge( protection| protectors?| suppression)?|power (protection|conditioning|conditioners?|management)|(battery backup|ups)( power)?|projection( screens?| systems?)?|projectors?( screens?)?)$/;
const COMPONENT_HOSTS = ["audio_video", "home_theater", "networking"];

const CAMERA_JOB_LIGHTING = /^(outdoor|exterior|landscape|security|motion|motion-sensing|flood) ?(lighting|lights?|floodlights?|flood lights?)$/;

function withoutComponentSystems(systems: string[]): string[] {
  // Alarm.com monitoring on a camera or doorbell job with no alarm system is the devices' video plan, a question for the
  // rep, not a system no pattern covers (Dillon's Jennifer Levy job, 2026-11-19: "alarm_monitoring" withheld the total).
  const videoOnly = !systems.includes("intrusion_security") && systems.some((s) => s === "video_doorbell" || s === "video_surveillance");
  const monitored = videoOnly ? systems.filter((s) => s !== "alarm_monitoring") : systems;
  // Outdoor or motion floodlights on a camera job are the cameras' lights or an electrician's fixtures, not a system no
  // pattern covers (Dillon's Frediani job, 2026-12-18: "outdoor lighting" priced 6 Lutron dimmers, then withheld the total).
  const cameras = systems.includes("video_surveillance");
  const kept = cameras ? monitored.filter((s) => !CAMERA_JOB_LIGHTING.test(s)) : monitored;
  if (!kept.some((s) => COMPONENT_HOSTS.includes(s))) return kept;
  return kept.filter((s) => !COMPONENT_SYSTEMS.test(s));
}

const KNOWN_SYSTEMS = new Set(FUNCTIONAL_SYSTEMS.map(([c]) => c));
const OUTLET_WORK = /\b(outlets?|receptacles?|gfci|electrical)\b/;
const NOT_POWER = /\b(data|ethernet|cat ?6|network|coax|speaker|usb|hdmi)\b/;

/**
 * A job that is only power work ("add an outlet behind the TV and run Wiremold") is the power pattern's, whatever the
 * model called the system ("Electrical outlet installation"), instead of a system no pattern covers.
 */
function powerOnly(systems: string[], requests: string[]): string[] {
  if (systems.some((s) => KNOWN_SYSTEMS.has(s))) return systems;
  const texts = requests.map(fold);
  if (!texts.some((t) => OUTLET_WORK.test(t) && !NOT_POWER.test(t))) return systems;
  return uniqSorted([...systems.filter((s) => !/\b(outlets?|receptacles?|electrical|electric|power|wiremold)\b/.test(s)), "electrical_power"]);
}

function requestedSystems(requests: string[]): string[] {
  const texts = requests.map(fold);
  return REQUESTED_SYSTEMS.filter(([, p]) => texts.some((t) => p.test(t) && !(p === THEATER_GEAR && KEPT_GEAR.test(t)))).flatMap(([systems]) => systems);
}

export interface ServiceNormalization {
  categories: string[];
  /** Entries that were not labor/service categories and were dropped. */
  rejected: string[];
}

export function normalizeServiceCategories(items: string[]): ServiceNormalization {
  const categories: string[] = [];
  const rejected: string[] = [];
  for (const item of items) {
    // Canonical names stay as they are, so normalizing twice changes nothing.
    if (SERVICE_CATEGORIES.some(([c]) => c === fold(item))) {
      categories.push(fold(item));
      continue;
    }
    const hits = matchAll(SERVICE_CATEGORIES, item);
    if (hits.length) categories.push(...hits);
    else rejected.push(clean(item));
  }
  return { categories: uniqSorted(categories), rejected: uniqSorted(rejected) };
}

/**
 * Stated counts keyed by item (folded). A repeated item is the same device counted place by place
 * ("2 smoke/CO detectors upstairs, 2 downstairs" read as two "smoke/CO detectors" counts), so its
 * counts add up (Zack's Britt job, 2026-10-15). Sorted for a stable hash.
 */
function normalizeQuantities(items: Array<{ item: string; quantity: number }>): Array<{ item: string; quantity: number }> {
  const byItem = new Map<string, number>();
  for (const q of items) {
    const item = clean(q.item).toLowerCase();
    if (item) byItem.set(item, (byItem.get(item) ?? 0) + q.quantity);
  }
  return [...byItem.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([item, quantity]) => ({ item, quantity }));
}

export interface NormalizedExtraction {
  scope: ScopeExtraction;
  notes: string[];
}

/** Normalize an already-validated extraction. Idempotent. */
export function normalizeExtraction(input: ScopeExtraction): NormalizedExtraction {
  const notes: string[] = [];
  const nullableClean = (s: string | null) => {
    if (s === null) return null;
    const c = clean(s);
    return c.length ? c : null;
  };
  const list = (xs: string[]) => uniqSorted(xs.map(clean));

  const services = normalizeServiceCategories(input.service_categories);
  if (services.rejected.length) {
    notes.push(`Not a service category, ignored: ${services.rejected.join("; ")}`);
  }

  let date = nullableClean(input.target_installation_date);
  if (date !== null && /^(unknown|tbd|undecided|not sure)$/i.test(date)) date = "unknown";

  let proposalNumber = nullableClean(input.proposal.number);
  if (proposalNumber !== null && /^unassigned$/i.test(proposalNumber)) proposalNumber = "UNASSIGNED";

  const requests = [...input.requested_changes, ...input.requested_quantities.map((q) => q.item)];
  // Pre-wire the request says is already done is not priced again: no structured wiring and no prewire service
  // (Zack's Standon job, 2026-10-30: "Assume all pre-wire work is complete" priced 450 ft of Cat6 and a "Prewire" title).
  const prewired = [input.project_type ?? "", ...requests, ...input.unresolved_questions, ...input.excluded_scope, ...input.existing_equipment.retained]
    .map(fold)
    .some((t) => PREWIRE_DONE.test(t) || PREWIRE_DONE_LOOSE.test(t));
  if (prewired) notes.push("Pre-wire is already complete: structured wiring is not priced");
  const systems = powerOnly(withoutComponentSystems(theaterOnly(uniqSorted([...musicNotTv(tvSoundOnly(normalizeFunctionalSystems(input.functional_systems), requests), requests), ...requestedSystems(requests)]), requests)).filter(
    (s) => !(prewired && s === "structured_wiring"),
  ), requests);
  const scope: ScopeExtraction = {
    client: nullableClean(input.client),
    property: {
      line1: nullableClean(input.property.line1),
      city: nullableClean(input.property.city),
      region: nullableClean(input.property.region),
      postal_code: nullableClean(input.property.postal_code),
    },
    project_type: nullableClean(input.project_type),
    market: input.market,
    room_types: list(input.room_types),
    functional_systems: systems,
    requested_changes: list(input.requested_changes),
    requested_quantities: normalizeQuantities(input.requested_quantities),
    requested_discount: input.requested_discount ? { pct: input.requested_discount.pct, note: clean(input.requested_discount.note) } : null,
    existing_equipment: {
      status: input.existing_equipment.status,
      retained: list(input.existing_equipment.retained),
      removed_or_replaced: list(input.existing_equipment.removed_or_replaced),
    },
    existing_detectors: input.existing_detectors,
    excluded_scope: list(input.excluded_scope),
    service_categories: prewired ? services.categories.filter((c) => c !== "prewire") : services.categories,
    size: input.size,
    budget: input.budget,
    target_installation_date: date,
    proposal: { number: proposalNumber, name: nullableClean(input.proposal.name) },
    unresolved_questions: list(input.unresolved_questions),
    // Only a revision sets it; absent stays absent so older scopes hash the same.
    ...(input.labor_hours ? { labor_hours: input.labor_hours } : {}),
    ...(input.item_quantities?.length ? { item_quantities: input.item_quantities } : {}),
    ...(input.rep_totals?.length ? { rep_totals: input.rep_totals.map((t) => ({ item: clean(t.item), quantity: t.quantity, room: nullableClean(t.room) })).filter((t) => t.item) } : {}),
    // Likewise the device list: absent or empty stays absent.
    ...(normalizeDevices(input.devices ?? []).length ? { devices: normalizeDevices(input.devices ?? []) } : {}),
  };
  return { scope, notes };
}

/** The device list, cleaned: blank items dropped, the same device in the same room for the same supplier counted once. */
function normalizeDevices(devices: NonNullable<ScopeExtraction["devices"]>): NonNullable<ScopeExtraction["devices"]> {
  const out: NonNullable<ScopeExtraction["devices"]> = [];
  for (const d of devices) {
    const item = clean(d.item);
    if (!item) continue;
    const room = d.room === null ? null : clean(d.room) || null;
    const same = out.find((o) => fold(o.item) === fold(item) && fold(o.room ?? "") === fold(room ?? "") && o.supplied_by === d.supplied_by && o.existing === d.existing);
    if (same) same.quantity = Math.max(same.quantity, d.quantity);
    else out.push({ item, room, quantity: d.quantity, supplied_by: d.supplied_by, existing: d.existing });
  }
  return out;
}
