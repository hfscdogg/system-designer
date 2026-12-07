import type { DToolsReader } from "@sd/dtools";

/**
 * Our budget next to the price Livewire actually put in D-Tools for the same
 * client, for every run, not just the few whose design retainer went out.
 * Read-only: one paged listing of recent opportunities per pass, matched to the
 * run's client by name, then to the run by date and by the systems the
 * opportunity's name mentions. A rough comparison (the rep's scope can differ
 * from ours), so it is reported beside the score and never changes it.
 */

export interface DToolsOpportunity {
  id: string;
  number: string;
  name: string;
  clientName: string;
  price: number;
  stage: string;
  createdDate: string;
}

export interface DToolsMatch {
  /** The D-Tools client the run's client matched. */
  dtools_client: string;
  /** The opportunities compared, e.g. "P-2883 AV & Network Upgrade (Won, $10,801.84, 2026-11-05)". */
  dtools_opportunities: string[];
  dtools_price_usd: number;
  /** Ours (before tax) vs the D-Tools price, in percent: + means we were high. */
  dtools_diff_pct: number | null;
}

export interface MatchableRun {
  client: string | null;
  pattern: string | null;
  created_at: string;
  subtotal_usd: number | null;
  total_usd: number | null;
}

const DAY_MS = 86_400_000;
/** Opportunities created this long before a run (a rep replaying a job already quoted) … */
export const LOOKBACK_DAYS = 180;
/** … or this long after it (the real quote built from our budget) can be its job. */
const LOOKAHEAD_DAYS = 90;
/** Opportunities created this close together are one job split into several quotes. */
const SAME_JOB_DAYS = 14;
const PAGE_SIZE = 100;
const MAX_PAGES = 50;

/** Every opportunity created since `since` (archived included), read a page at a time. */
export async function listRecentOpportunities(dtools: DToolsReader, since: Date): Promise<DToolsOpportunity[]> {
  if (!dtools.listOpportunities) return [];
  const out = new Map<string, DToolsOpportunity>();
  for (let page = 1; page <= MAX_PAGES; page++) {
    const read = await dtools.listOpportunities({ fromCreatedDate: since.toISOString().slice(0, 10), page, pageSize: PAGE_SIZE });
    const body = JSON.parse(new TextDecoder().decode(read.body)) as { opportunities?: unknown[] };
    const list = Array.isArray(body.opportunities) ? body.opportunities : [];
    for (const o of list) {
      const opp = opportunityOf(o);
      // Keyed by id: a record created mid-listing can shift one onto the next page.
      if (opp) out.set(opp.id, opp);
    }
    if (list.length < PAGE_SIZE) break;
  }
  return [...out.values()];
}

export function opportunityOf(o: unknown): DToolsOpportunity | null {
  if (!o || typeof o !== "object") return null;
  const r = o as Record<string, unknown>;
  if (typeof r.clientName !== "string" || typeof r.price !== "number" || typeof r.createdDate !== "string") return null;
  return {
    id: String(r.id ?? ""),
    number: typeof r.number === "string" ? r.number : "",
    name: typeof r.name === "string" ? r.name : "",
    clientName: r.clientName,
    price: r.price,
    stage: typeof r.stage === "string" ? r.stage : "",
    createdDate: r.createdDate,
  };
}

const NICKNAMES: Record<string, string> = {
  mike: "michael", nick: "nicholas", tom: "thomas", rick: "richard", rich: "richard", dick: "richard",
  matt: "matthew", dan: "daniel", danny: "daniel", jim: "james", jimmy: "james", bob: "robert", rob: "robert",
  bill: "william", will: "william", joe: "joseph", tony: "anthony", chris: "christopher", steve: "steven",
  dave: "david", andy: "andrew", drew: "andrew", ben: "benjamin", sam: "samuel", alex: "alexander",
  kate: "katherine", katie: "katherine", cathy: "catherine", liz: "elizabeth", beth: "elizabeth", jen: "jennifer",
  jenny: "jennifer", sue: "susan", pat: "patrick", greg: "gregory", jeff: "jeffrey", ted: "edward", ed: "edward",
};
const FILLER = new Set(["family", "residence", "the", "and", "mr", "mrs", "ms", "dr"]);

/** "Ronnie Santillo (Biscuit Belly)" → ["ronnie", "santillo"]; "Sara & Brantley Hathaway" → ["sara", "brantley", "hathaway"]. */
export function nameTokens(name: string): string[] {
  return name
    .toLowerCase()
    .replace(/\([^)]*\)/g, " ")
    .replace(/[^a-z\s'-]/g, " ")
    .split(/[\s'-]+/)
    .filter((t) => t.length > 1 && !FILLER.has(t));
}

const sameFirst = (a: string, b: string) => a === b || (NICKNAMES[a] ?? a) === (NICKNAMES[b] ?? b);

/**
 * The D-Tools client names a run's client can mean. Exact (after tidying) wins;
 * otherwise the D-Tools surname must be in ours and the first names agree
 * (nicknames allowed). A lone name ("Jones Family", or a rep typing their own
 * name) is too loose to match, and so is more than one candidate.
 */
export function matchClient(client: string, dtoolsClients: Iterable<string>): string | null {
  const ours = nameTokens(client);
  if (!ours.length) return null;
  const names = [...new Set(dtoolsClients)];
  const exact = names.filter((n) => nameTokens(n).join(" ") === ours.join(" "));
  if (exact.length === 1) return exact[0]!;
  const fits = names.filter((n) => {
    const theirs = nameTokens(n);
    if (theirs.length < 2) return false;
    const [first, last] = [theirs[0]!, theirs.at(-1)!];
    if (ours.length === 1) return false;
    return ours.includes(last) && ours.some((t) => sameFirst(t, first));
  });
  return fits.length === 1 ? fits[0]! : null;
}

/** Systems by family, and the words in an opportunity's name that say it covers one. */
const FAMILY_OF: Record<string, string> = {
  tv_media: "av", home_theater: "av", whole_home_audio: "av",
  home_network: "network",
  surveillance: "security", video_doorbell: "security", security_modernization: "security", access_control: "security",
  lighting_control: "control", motorized_shades: "control", home_automation: "control",
  prewire: "prewire",
};
const FAMILY_WORDS: Record<string, RegExp> = {
  av: /\b(tvs?|av|a\/v|media|mount(s|ing)?|soundbar|frame|streaming|theaters?|theatres?|cinema|projectors?|surround|audio|speakers?|music|sonos|2-channel)\b/,
  network: /\b(network(s|ing)?|wi-?fi|eero|internet|data)\b/,
  security: /\b(cameras?|surveillance|nvr|security|alarm|doorbells?|access control)\b/,
  control: /\b(lighting|lights?|lutron|dimmers?|homeworks|caseta|shades?|blinds?|automation|control4|smart switch(es)?|remotes?)\b/,
  prewire: /\b(pre-?wire|re-?wire|wiring|cabling|data drops?|finish out)\b/,
};

/** The system families an opportunity's name mentions ("AV & Network Upgrade" → av, network). */
export function familiesNamed(opportunityName: string): Set<string> {
  const name = opportunityName.toLowerCase();
  return new Set(Object.keys(FAMILY_WORDS).filter((f) => FAMILY_WORDS[f]!.test(name)));
}

export function familiesOf(pattern: string | null): Set<string> {
  return new Set((pattern ?? "").split("+").map((s) => FAMILY_OF[s]).filter((f): f is string => !!f));
}

const isRetainer = (o: DToolsOpportunity) => /^design retainer/i.test(o.name.trim());
const created = (o: DToolsOpportunity) => Date.parse(o.createdDate.length <= 19 ? `${o.createdDate}Z` : o.createdDate);
const usd = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Index the listing by client once per pass. */
export function byClient(opps: DToolsOpportunity[]): Map<string, DToolsOpportunity[]> {
  const m = new Map<string, DToolsOpportunity[]>();
  for (const o of opps) m.set(o.clientName, [...(m.get(o.clientName) ?? []), o]);
  return m;
}

/**
 * The D-Tools job for one run, among the client's priced, non-retainer
 * opportunities created from 180 days before the run to 90 days after:
 * the closest in time whose name mentions one of the run's system families,
 * preferring names that mention none of ours we didn't price ("TV Install"
 * over "Network + TV & Audio" for a TV budget), plus any created within 14
 * days of it that cover another of our families (one job quoted in parts).
 * Two quotes for the same systems that close together: the larger.
 * With no name mentioning our systems, the nearest whose name mentions no
 * system at all ("Kim Residence"). Null when nothing fits.
 */
export function matchRun(run: MatchableRun, clients: Map<string, DToolsOpportunity[]>): DToolsMatch | null {
  if (!run.client) return null;
  const client = matchClient(run.client, clients.keys());
  if (!client) return null;
  const at = Date.parse(run.created_at);
  const ours = familiesOf(run.pattern);
  const candidates = clients
    .get(client)!
    .filter((o) => !isRetainer(o) && o.price > 0)
    .filter((o) => created(o) >= at - LOOKBACK_DAYS * DAY_MS && created(o) <= at + LOOKAHEAD_DAYS * DAY_MS)
    .map((o) => {
      const named = familiesNamed(o.name);
      return { o, named, shared: [...named].filter((f) => ours.has(f)), extra: [...named].filter((f) => !ours.has(f)).length, gap: Math.abs(created(o) - at) };
    });
  const relevant = candidates.filter((c) => c.shared.length).sort((a, b) => a.extra - b.extra || a.gap - b.gap);
  let job: DToolsOpportunity[];
  if (relevant.length) {
    // Two quotes for the same systems at once (a second site, or tiers): the larger is the main job.
    const top = relevant[0]!;
    const first = relevant
      .filter((c) => c.extra === top.extra && c.shared.join() === top.shared.join() && Math.abs(created(c.o) - created(top.o)) <= SAME_JOB_DAYS * DAY_MS)
      .sort((a, b) => b.o.price - a.o.price)[0]!;
    const covered = new Set(first.shared);
    job = [first.o];
    for (const c of relevant.filter((c) => c !== first).sort((a, b) => a.gap - b.gap)) {
      if (Math.abs(created(c.o) - created(first.o)) > SAME_JOB_DAYS * DAY_MS || c.shared.every((f) => covered.has(f))) continue;
      c.shared.forEach((f) => covered.add(f));
      job.push(c.o);
    }
  } else {
    const generic = candidates.filter((c) => !c.named.size).sort((a, b) => a.gap - b.gap)[0];
    if (!generic) return null;
    job = [generic.o];
  }
  job.sort((a, b) => a.number.localeCompare(b.number));
  const price = Math.round(job.reduce((s, o) => s + o.price, 0) * 100) / 100;
  const budget = run.subtotal_usd ?? run.total_usd;
  return {
    dtools_client: client,
    dtools_opportunities: job.map((o) => `${o.number} ${o.name.trim()} (${o.stage || "?"}, ${usd(o.price)}, ${o.createdDate.slice(0, 10)})`),
    dtools_price_usd: price,
    dtools_diff_pct: budget !== null ? Math.round((budget / price - 1) * 1000) / 10 : null,
  };
}
