import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BigQuery } from "@google-cloud/bigquery";
import type { Store } from "@sd/store";
import { byClient, matchRun, type DToolsMatch, type DToolsOpportunity } from "@sd/worker";
import { scoreRuns, type ScoredRow } from "./report.ts";

/**
 * Copy the scored run log into BigQuery so it can be queried read-only (by an
 * admin, or Claude through the BigQuery connector) without database access.
 * Each pass replaces the table with the last 180 days, so a retry is harmless.
 */
const DAYS = 180;

export type RunlogRow = Omit<ScoredRow, "diff" | "later_messages"> & { later_messages: string[] } & NullableMatch & { exported_at: string };
type NullableMatch = { [K in keyof DToolsMatch]: DToolsMatch[K] extends string[] ? string[] : DToolsMatch[K] | null };

const NO_MATCH: NullableMatch = { dtools_client: null, dtools_opportunities: [], dtools_price_usd: null, dtools_diff_pct: null };

export interface RunlogSink {
  replace(rows: RunlogRow[]): Promise<void>;
}

const FIELDS: Array<[keyof RunlogRow, "STRING" | "INTEGER" | "FLOAT" | "TIMESTAMP", "NULLABLE" | "REQUIRED" | "REPEATED"]> = [
  ["run_id", "STRING", "REQUIRED"],
  ["created_at", "TIMESTAMP", "REQUIRED"],
  ["requester", "STRING", "NULLABLE"],
  ["space_id", "STRING", "NULLABLE"],
  ["revision", "INTEGER", "NULLABLE"],
  ["parent_run_id", "STRING", "NULLABLE"],
  ["request", "STRING", "NULLABLE"],
  ["later_messages", "STRING", "REPEATED"],
  ["changes", "STRING", "NULLABLE"],
  ["state", "STRING", "NULLABLE"],
  ["pattern", "STRING", "NULLABLE"],
  ["client", "STRING", "NULLABLE"],
  ["subtotal_usd", "FLOAT", "NULLABLE"],
  ["total_usd", "FLOAT", "NULLABLE"],
  ["likely_low_usd", "FLOAT", "NULLABLE"],
  ["likely_high_usd", "FLOAT", "NULLABLE"],
  ["retainer_usd", "FLOAT", "NULLABLE"],
  ["retainer_opportunity", "STRING", "NULLABLE"],
  ["retainer_invoice", "STRING", "NULLABLE"],
  ["retainer_paid_at", "TIMESTAMP", "NULLABLE"],
  ["items", "STRING", "REPEATED"],
  ["allowances", "STRING", "REPEATED"],
  ["total_withheld", "STRING", "REPEATED"],
  ["to_verify", "STRING", "REPEATED"],
  ["final_quote_usd", "FLOAT", "NULLABLE"],
  ["final_quote_diff_pct", "FLOAT", "NULLABLE"],
  ["dtools_client", "STRING", "NULLABLE"],
  ["dtools_opportunities", "STRING", "REPEATED"],
  ["dtools_price_usd", "FLOAT", "NULLABLE"],
  ["dtools_diff_pct", "FLOAT", "NULLABLE"],
  ["thread_runs", "INTEGER", "NULLABLE"],
  ["stars", "INTEGER", "NULLABLE"],
  ["why", "STRING", "NULLABLE"],
  ["pdf_sha256", "STRING", "NULLABLE"],
  ["last_error", "STRING", "NULLABLE"],
  ["exported_at", "TIMESTAMP", "REQUIRED"],
];

/**
 * `opportunities` (D-Tools opportunities created since `runlogSince(now)`, or null
 * when D-Tools couldn't be read) fills the dtools_* columns: the price Livewire
 * put in D-Tools for each run's client, beside ours.
 */
export async function exportRunlog(store: Store, sink: RunlogSink, now: Date, opportunities: DToolsOpportunity[] | null = null): Promise<number> {
  const scored = await scoreRuns(store, await store.runReport(runlogSince(now)), now);
  const clients = byClient(opportunities ?? []);
  const rows = scored.map(({ diff: _diff, ...r }) => ({ ...r, ...(matchRun(r, clients) ?? NO_MATCH), exported_at: now.toISOString() }));
  await sink.replace(rows);
  return rows.length;
}

/** Replace `<dataset>.runs` with a load job (WRITE_TRUNCATE), from a temporary newline-delimited JSON file. */
/** The oldest run the export copies. */
export const runlogSince = (now: Date) => new Date(now.getTime() - DAYS * 86_400_000);

export function bigQueryRunlogSink(datasetId: string, bigquery = new BigQuery()): RunlogSink {
  return {
    async replace(rows) {
      const dir = await mkdtemp(join(tmpdir(), "runlog-"));
      const file = join(dir, "runs.jsonl");
      try {
        await writeFile(file, rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : ""));
        await bigquery.dataset(datasetId).table("runs").load(file, {
          sourceFormat: "NEWLINE_DELIMITED_JSON",
          writeDisposition: "WRITE_TRUNCATE",
          createDisposition: "CREATE_IF_NEEDED",
          schema: { fields: FIELDS.map(([name, type, mode]) => ({ name, type, mode })) },
        });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}
