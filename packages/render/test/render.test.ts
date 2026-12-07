import { describe, expect, it } from "vitest";
import { PDFDocument } from "pdf-lib";
import { customerView, formatUsd, retainerCents, type CustomerProposal } from "@sd/build";
import { sha256Hex } from "@sd/core";
import { recordedDToolsReader } from "@sd/dtools";
import { admitProduct, bind, compile, loadPatterns, materialize, patternRecordIds, type AdmittedProduct } from "@sd/build";
import { coverFor, FORBIDDEN, htmlToPdf, IMAGE_PENDING, loadBrand, preflightPdf, renderProposalHtml } from "../src/index.ts";
import { approvedScope, CATALOG, POLICY, testPattern } from "../../build/test/fixtures.ts";

async function customer(): Promise<CustomerProposal> {
  const pattern = testPattern();
  const { scope, scopeHash, receiptId } = approvedScope();
  const reader = recordedDToolsReader(CATALOG);
  const admitted = new Map<string, AdmittedProduct>();
  for (const id of patternRecordIds(pattern)) {
    const a = admitProduct(id, await reader.getProduct(id), "k");
    if (a.ok) admitted.set(id, a.product);
  }
  const compiled = compile(materialize(scope, pattern), admitted, pattern);
  if (!compiled.ok) throw new Error(compiled.errors.join());
  return customerView(bind(compiled.draft, { runId: "run_r1", receiptId, approvalId: "a", scopeHash, scope, policy: POLICY, releaseId: "rel" }));
}

const PIXEL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const meta = { runId: "run_r1", preparedOn: "2026-10-05" };

async function render(c: CustomerProposal, opts: { watermark?: string; images?: Record<string, string> } = {}) {
  const images = opts.images ?? Object.fromEntries(c.sections.flatMap((s) => s.items).flatMap((i) => ("url" in i.image ? [[i.image.url, PIXEL]] : [])));
  const html = renderProposalHtml(c, await loadBrand(), images, meta);
  const pdf = await htmlToPdf(html, { watermark: opts.watermark });
  return { html, pdf };
}

describe("customer HTML", () => {
  it("contains no internal fields, no acceptance controls, and marks missing images", async () => {
    const c = await customer();
    const html = renderProposalHtml(c, await loadBrand(), {}, meta);
    // Inspect visible markup only: CSS has "margin" properties and base64 data can spell anything.
    const body = html.replace(/<style>[\s\S]*?<\/style>/, "").replace(/data:[^"]+/g, "");
    expect(body).not.toMatch(/unit_cost|margin|markup|signature|<input|<form/i);
    expect(html).not.toMatch(/https?:\/\//); // fully self-contained
    expect(html.split(IMAGE_PENDING).length - 1).toBe(c.sections.flatMap((s) => s.items).length);
    expect(html).toContain("Priced scope to date");
    expect(html).not.toMatch(/>Total</);
  });
});

describe("PDF + preflight", () => {
  it("renders a PDF that passes preflight", async () => {
    const c = await customer();
    const { pdf } = await render(c);
    const r = await preflightPdf(pdf, { customer: c, runId: "run_r1", sha256: sha256Hex(pdf) });
    expect(r.failures).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.pages).toBeGreaterThanOrEqual(1);
  }, 60_000);

  it("looks like a D-Tools proposal: presenter, priced lines, summary and a design retainer", async () => {
    const c = await customer();
    // 4% of the total, or of the priced scope while the total is incomplete (tax TBD here).
    expect(c.commercial.total_cents).toBeNull();
    expect(c.commercial.retainer).toEqual({ cents: retainerCents(c.commercial) });
    const html = renderProposalHtml(c, await loadBrand(), {}, { ...meta, presenter: { name: "Henry Clifford", email: "henry@getlivewire.com" } });
    const pdf = await htmlToPdf(html);
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const doc = await pdfjs.getDocument({ data: new Uint8Array(pdf), disableFontFace: true, verbosity: 0 }).promise;
    let text = "";
    for (let n = 1; n <= doc.numPages; n++) text += " " + (await (await doc.getPage(n)).getTextContent()).items.map((i) => ("str" in i ? i.str : "")).join(" ");
    text = text.replace(/\s+/g, " ");
    for (const s of ["Henry Clifford", "henry@getlivewire.com", "Project Number", "Why Livewire?", "System Proposal", "Your Custom Quote:", "ITEM QTY", "Installation Labor", "90 Day Warranty", "Summary", "Product + Labor", "Design & Delivery", "Rather than building these costs into individual equipment prices", "Responsible disposal and recycling of packaging and replaced electronics", "Looking for Financing or ACH Options?", "Terms & Conditions"]) {
      expect(text, s).toContain(s);
    }
    expect(text).toContain(`Design Retainer ${formatUsd(c.commercial.retainer.cents)}`);
    expect(text).toMatch(/10\/05\/2026 Smith Family Security Modernization Budget Page 1 of \d/);
    // Like Livewire's current proposals: quantities per line, prices only as area totals.
    expect(text).not.toMatch(/UNIT PRICE/);
    expect(text).not.toMatch(/Signature/i);
  }, 60_000);

  it("fails when the watermark is missing or duplicated", async () => {
    const c = await customer();
    const missing = (await render(c, { watermark: "DRAFT" })).pdf;
    expect((await preflightPdf(missing, { customer: c, runId: "run_r1", sha256: sha256Hex(missing) })).failures.join()).toMatch(/watermark 0 times/);
    const dup = await htmlToPdf(renderProposalHtml({ ...c, assumptions: ["CONCEPTUAL BUDGET • NOT FOR APPROVAL"] }, await loadBrand(), {}, meta));
    expect((await preflightPdf(dup, { customer: c, runId: "run_r1", sha256: sha256Hex(dup) })).failures.join()).toMatch(/watermark 2 times/);
  }, 60_000);

  it("fails on form fields, forbidden wording, wrong title, wrong totals and hash mismatch", async () => {
    const c = await customer();
    const { pdf } = await render(c);

    const withForm = await PDFDocument.load(pdf);
    withForm.getForm().createTextField("client.signature").addToPage(withForm.getPage(0), { x: 50, y: 50 });
    const formBytes = await withForm.save();
    expect((await preflightPdf(formBytes, { customer: c, runId: "run_r1", sha256: sha256Hex(formBytes) })).failures.join()).toMatch(/form/);

    const leaky = await htmlToPdf(renderProposalHtml({ ...c, exclusions: ["Internal cost basis available on request"] }, await loadBrand(), {}, meta));
    expect((await preflightPdf(leaky, { customer: c, runId: "run_r1", sha256: sha256Hex(leaky) })).failures.join()).toMatch(/forbidden wording/);

    // "Accept" as ordinary English is not an acceptance block (Alexis Courtney, run_7fbb8005, 2026-10-12: "Doors and frames accept a standard electric strike").
    expect(FORBIDDEN.some((re) => re.test("Doors and frames accept a standard electric strike."))).toBe(false);
    expect(FORBIDDEN.some((re) => re.test("Accepted by: ______"))).toBe(true);
    // The same words inside the requester's own scope text are data, not an acceptance block (pilot: Alexis Courtney).
    const own = { ...c, exclusions: [...c.exclusions, "Client to accept delivery of the Bretford cart"], remaining_verification: [...c.remaining_verification, "Requested product: low-cost conduit"] };
    const ownPdf = await htmlToPdf(renderProposalHtml(own, await loadBrand(), {}, meta));
    expect((await preflightPdf(ownPdf, { customer: own, runId: "run_r1", sha256: sha256Hex(ownPdf) })).failures).toEqual([]);

    expect((await preflightPdf(pdf, { customer: c, runId: "run_other", sha256: sha256Hex(pdf) })).failures.join()).toMatch(/title/);
    const other = { ...c, commercial: { ...c.commercial, subtotal_cents: c.commercial.subtotal_cents + 100 } };
    expect((await preflightPdf(pdf, { customer: other, runId: "run_r1", sha256: sha256Hex(pdf) })).failures.join()).toMatch(/subtotal/);
    expect((await preflightPdf(pdf, { customer: c, runId: "run_r1", sha256: "0".repeat(64) })).failures.join()).toMatch(/hash/);
    expect((await preflightPdf(new TextEncoder().encode("not a pdf"), { customer: c, runId: "run_r1", sha256: "x" })).ok).toBe(false);
  }, 90_000);

  it("never blocks Livewire's own wording: every pattern's customer-facing text and the brand copy pass the wording rules", async () => {
    const patterns = await loadPatterns();
    const brand = await loadBrand();
    const own: Array<[string, string]> = [];
    const add = (where: string, ...texts: Array<string | undefined>) => texts.forEach((t) => t && own.push([where, t]));
    for (const p of patterns) {
      add(`${p.pattern} title`, p.title);
      p.assumptions.forEach((t) => add(`${p.pattern} assumption`, t));
      p.exclusions.forEach((t) => add(`${p.pattern} exclusion`, t));
      p.services.forEach((s) => add(`${p.pattern} service`, s.label));
      add(`${p.pattern} parts`, p.parts?.label);
      (p.labor_extras ?? []).forEach((x) => add(`${p.pattern} labor extra`, x.label));
      (p.allowances ?? []).forEach((x) => add(`${p.pattern} allowance`, x.label));
      for (const r of p.roles) {
        add(`${p.pattern}.${r.role}`, r.label, r.location, r.capability, r.quantity.kind === "minimum" ? r.quantity.verify : undefined);
        (r.variants ?? []).forEach((v) => add(`${p.pattern}.${r.role} variant`, v.label));
      }
    }
    const walk = (where: string, v: unknown): void => {
      if (typeof v === "string") add(where, v);
      else if (Array.isArray(v)) v.forEach((x, i) => walk(`${where}[${i}]`, x));
      else if (v && typeof v === "object") Object.entries(v).forEach(([k, x]) => walk(`${where}.${k}`, x));
    };
    walk("brand", { companyName: brand.companyName, tagline: brand.tagline, address: brand.address, website: brand.website, copy: brand.copy });
    const hits = own.flatMap(([where, text]) => FORBIDDEN.filter((re) => re.test(text)).map((re) => `${where}: "${text}" (${re.source})`));
    expect(hits).toEqual([]);

    // And rendered: a budget carrying every pattern's assumptions and exclusions passes preflight.
    const c = await customer();
    const all = { ...c, assumptions: [...new Set(patterns.flatMap((p) => p.assumptions))], exclusions: [...new Set(patterns.flatMap((p) => p.exclusions))] };
    const pdf = await htmlToPdf(renderProposalHtml(all, brand, {}, meta));
    expect((await preflightPdf(pdf, { customer: all, runId: "run_r1", sha256: sha256Hex(pdf) })).failures).toEqual([]);
  }, 60_000);

  it("prints labor allowances in their own section with their amounts, and preflight checks them", async () => {
    const c = await customer();
    const withAllowances = {
      ...c,
      labor_allowances: [{ label: "Conduit run (allowance)", note: "About 6 hours of labor, confirmed on site", amount_cents: 107400 }],
      commercial: { ...c.commercial, allowances_cents: 107400 },
    };
    const pdf = await htmlToPdf(renderProposalHtml(withAllowances, await loadBrand(), {}, meta));
    expect((await preflightPdf(pdf, { customer: withAllowances, runId: "run_r1", sha256: sha256Hex(pdf) })).failures).toEqual([]);
    const missing = { ...withAllowances, labor_allowances: [...withAllowances.labor_allowances, { label: "Trenching for buried cable (allowance)", note: "About 6 hours of labor, confirmed on site", amount_cents: 99_999 }] };
    expect((await preflightPdf(pdf, { customer: missing, runId: "run_r1", sha256: sha256Hex(pdf) })).failures.join()).toMatch(/Trenching for buried cable .* not found/);
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const doc = await pdfjs.getDocument({ data: new Uint8Array(pdf), disableFontFace: true, verbosity: 0 }).promise;
    let text = "";
    for (let n = 1; n <= doc.numPages; n++) text += " " + (await (await doc.getPage(n)).getTextContent()).items.map((i) => ("str" in i ? i.str : "")).join(" ");
    text = text.replace(/\s+/g, " ");
    expect(text).toContain("Allowances — verify on site");
    expect(text).toContain("Allowances (verify on site) $1,074.00");
  }, 60_000);

  it("refuses to render anything that loads external resources", async () => {
    await expect(htmlToPdf('<html><body><img src="https://example.com/x.png">hi</body></html>')).rejects.toThrow(/external resources/);
  }, 60_000);
});

// Henry and Zack, 2026-11-18: the cover photo matches the job, from Livewire's own installs (photos from Josh).
describe("cover photo", () => {
  it("picks the cover by the job's leading system, a commercial install for commercial jobs, else the standard cover", async () => {
    const brand = await loadBrand();
    const cover = (systems: string[], market?: string, project_type = "") => coverFor({ systems, market, project_type }, brand);
    expect(cover(["home_theater", "tv_media"])).toBe(brand.covers.theater);
    expect(cover(["home_network", "tv_media"])).toBe(brand.covers.tv);
    expect(cover(["lighting_control", "motorized_shades"])).toBe(brand.covers.lighting);
    expect(cover(["surveillance", "video_doorbell"])).toBe(brand.covers.security);
    expect(cover(["prewire"])).toBe(brand.covers.network);
    expect(cover(["whole_home_audio"], "commercial")).toBe(brand.covers.commercial);
    expect(cover(["home_theater"], undefined, "Commercial office fit-out")).toBe(brand.covers.commercial);
    expect(cover(["something_new"])).toBe(brand.heroDataUri);
    expect(cover([])).toBe(brand.heroDataUri);
    // Every cover is a distinct photo.
    expect(new Set(Object.values(brand.covers)).size).toBe(Object.keys(brand.covers).length);
  });

  it("renders the matched cover on the budget's first page", async () => {
    const c = await customer();
    const brand = await loadBrand();
    const html = renderProposalHtml({ ...c, systems: ["home_automation"] }, brand, {}, meta);
    expect(html).toContain(`<img class="hero" src="${brand.covers.automation}"`);
  });
});
