import { canonicalJson } from "./canonical.ts";
import type { ScopeExtraction } from "./scope.ts";

/**
 * What a revision changed, in plain words, for the receipt's "Changed:" line.
 * Compares the approved scope a revision starts from with the revised one.
 */
export function describeScopeChanges(before: ScopeExtraction, after: ScopeExtraction): string[] {
  const out: string[] = [];
  // Canonical JSON: a scope read back from the database may list its keys in a different order.
  const same = (a: unknown, b: unknown) => canonicalJson(a ?? null) === canonicalJson(b ?? null);
  const list = (label: string, a: string[], b: string[]) => {
    const added = b.filter((x) => !a.includes(x));
    const removed = a.filter((x) => !b.includes(x));
    if (added.length) out.push(`${label} added: ${added.join("; ")}`);
    if (removed.length) out.push(`${label} removed: ${removed.join("; ")}`);
  };
  const value = (label: string, a: unknown, b: unknown, show: (v: never) => string = (v) => String(v ?? "none")) => {
    if (!same(a, b)) out.push(`${label}: ${show(a as never)} → ${show(b as never)}`);
  };

  value("Client", before.client, after.client);
  if (!same(before.property, after.property)) out.push("Property address changed");
  value("Market", before.market, after.market);
  list("Systems", before.functional_systems, after.functional_systems);
  list("Requested", before.requested_changes, after.requested_changes);
  list("Rooms", before.room_types, after.room_types);
  const qty = (s: ScopeExtraction) => new Map(s.requested_quantities.map((q) => [q.item, q.quantity]));
  const [qa, qb] = [qty(before), qty(after)];
  for (const [item, n] of qb) if (qa.get(item) !== n) out.push(`${item}: ${qa.get(item) ?? "none"} → ${n}`);
  for (const [item, n] of qa) if (!qb.has(item)) out.push(`${item}: ${n} → none`);
  const devices = (s: ScopeExtraction) => (s.devices ?? []).map((d) => `${d.item}${d.room ? ` (${d.room})` : ""} × ${d.quantity}${d.supplied_by === "customer" ? (d.existing ? ", customer's existing" : ", customer supplies") : ""}`);
  list("Devices", devices(before), devices(after));
  const pasted = (s: ScopeExtraction) => new Map((s.item_quantities ?? []).map((q) => [q.item, q.quantity]));
  const [pa, pb] = [pasted(before), pasted(after)];
  for (const [item, n] of pb) if (pa.get(item) !== n) out.push(`${item}: ${n === 0 ? "removed" : `set to ${n}`} (pasted list)`);
  const totals = (s: ScopeExtraction) => new Map((s.rep_totals ?? []).map((t) => [`${t.item}${t.room ? ` (${t.room})` : ""}`, t.quantity]));
  const [ta, tb] = [totals(before), totals(after)];
  for (const [item, n] of tb) if (ta.get(item) !== n) out.push(`${item}: total set to ${n}`);
  value("Discount", before.requested_discount?.pct ?? null, after.requested_discount?.pct ?? null, (v: number | null) => (v === null ? "none" : `${v}%`));
  list("Kept equipment", before.existing_equipment.retained, after.existing_equipment.retained);
  value("Existing detectors", before.existing_detectors, after.existing_detectors);
  list("Excluded", before.excluded_scope, after.excluded_scope);
  value("Budget", before.budget.amount_usd, after.budget.amount_usd, (v: number | null) => (v === null ? "unknown" : `$${v.toLocaleString("en-US")}`));
  value("Target install", before.target_installation_date, after.target_installation_date);
  value("Labor hours", before.labor_hours ?? null, after.labor_hours ?? null, (v: number | null) => (v === null ? "estimated" : `${v} h`));
  return out;
}

const ADDS = /\b(?:(?:re-?)?add(?:s|ed|ing)?|put)\b\s+(.*)$/;
const NOT_ADDED = /\b(no|not|don'?t|doesn'?t|without|never|remove|removing|instead)\b/;
/** What follows says where it goes or what it works with, not what is added: "add 2 eeros to the customer's router". */
const AFTER_ITEM = /\s+(?:with|to|for|on|in|near|behind|by|at|from|using|beside)\s.*$/;
const THEIRS = /\b(existing|current|customer|client|homeowner|their|his|her|own)\b/;
/** Words of a removal that say which kind of switch or gear, which a rep may leave out or word differently when adding it back. */
const LOOSE = new Set(["the", "a", "an", "any", "all", "new", "livewire", "of", "and", "port", "poe", "managed", "unmanaged", "ethernet", "unit", "device"]);
/** A light switch is no network switch. */
const LIGHTING = /\b(lights?|lighting|dimmers?|lutron|keypads?)\b/;
const words = (t: string) => t.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).map((w) => w.replace(/(?<=ch|sh|x|ss)es$|(?<=[a-z]{2}[^s])s$/, ""));

/**
 * A device the rep removed and now adds back is no longer excluded: "remove the PoE switch", then "add 1 8 port managed
 * network switch". Left on the list, the removal keeps taking the device out and the revision changes nothing (Dillon's
 * camera job, 2026-12-18: three tries to add a switch back). Only removals from before this change are lifted, and only
 * when the change names all of their words: "add an Araknis switch" does not bring back the Lutron switches.
 */
export function withoutReadded(before: ScopeExtraction, after: ScopeExtraction, change: string): ScopeExtraction {
  const adds = change
    .toLowerCase()
    .split(/[.;\n]+/)
    .filter((c) => !NOT_ADDED.test(c))
    .flatMap((c) => ADDS.exec(c)?.[1]?.split(/,|\band\b/) ?? [])
    .map((item) => ` ${item.trim()}`.replace(AFTER_ITEM, ""))
    .filter((item) => item.trim() && !THEIRS.test(item));
  if (!adds.length) return after;
  const readded = (item: string) => {
    const wanted = words(item).filter((w) => !LOOSE.has(w) && !/^\d+$/.test(w));
    if (!wanted.length) return false;
    return adds.some((c) => {
      const said = new Set(words(c));
      const kind = (w: string) => said.has(w) || (w === "network" && said.has("switch"));
      return wanted.every(kind) && (LIGHTING.test(item.toLowerCase()) || !said.has("switch") || !LIGHTING.test(c));
    });
  };
  const excluded = after.excluded_scope.filter((x) => !before.excluded_scope.includes(x) || !readded(x));
  return excluded.length === after.excluded_scope.length ? after : { ...after, excluded_scope: excluded };
}
