import { sha256Hex } from "@sd/core";

/**
 * Read-only D-Tools Cloud access (PRD §11.1): this transport can only issue GET
 * requests. The one approved write, creating a design-retainer opportunity,
 * lives apart in writer.ts.
 */
export interface DToolsRead {
  endpoint: string;
  query: Record<string, string>;
  status: number;
  /** Exact response bytes, kept as catalog evidence. */
  body: Uint8Array;
  sha256: string;
  fetchedAt: string;
}

export interface DToolsReader {
  getProduct(id: string): Promise<DToolsRead>;
  /** One page (1-based) of the product catalog, for finding products a request names by model. */
  listProducts?(page: number, pageSize?: number): Promise<DToolsRead>;
  /** Opportunities whose name or number matches `search` (for finding a retainer already created). */
  findOpportunities?(search: string): Promise<DToolsRead>;
  getOpportunity?(id: string): Promise<DToolsRead>;
  getQuote?(id: string): Promise<DToolsRead>;
  /** One page (1-based) of opportunities created on or after `fromCreatedDate` (YYYY-MM-DD), archived included. */
  listOpportunities?(q: { fromCreatedDate: string; page: number; pageSize: number }): Promise<DToolsRead>;
}

export class DToolsReadError extends Error {
  readonly status: number | null;
  readonly endpoint: string;

  constructor(message: string, endpoint: string, status: number | null) {
    super(message);
    this.name = "DToolsReadError";
    this.endpoint = endpoint;
    this.status = status;
  }
}

export interface DToolsHttpConfig {
  baseUrl?: string;
  apiKey: string;
  /** D-Tools' fixed "Basic ..." Authorization value from their API docs. */
  basicAuth: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
  now?: () => Date;
  /** Waits between retries of a rate-limited read; injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
}

/** Retries of a read D-Tools rate-limits (429) before it is reported: a build reads every pattern record twice. */
const RATE_LIMIT_RETRIES = 4;
const MAX_RETRY_WAIT_MS = 30_000;

/** Whether a failed read may succeed if tried again: D-Tools rate-limited it, or had an outage. Not a missing or rejected record. */
export function transientRead(err: unknown): boolean {
  return err instanceof DToolsReadError && (err.status === null || err.status === 429 || err.status >= 500);
}

const DEFAULT_BASE_URL = "https://dtcloudapi.d-tools.cloud/api/v1";

export function httpDToolsReader(cfg: DToolsHttpConfig): DToolsReader {
  const base = (cfg.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const doFetch = cfg.fetch ?? fetch;
  const now = cfg.now ?? (() => new Date());
  const sleep = cfg.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  async function get(endpoint: string, query: Record<string, string>): Promise<DToolsRead> {
    const url = new URL(`${base}/${endpoint}`);
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
    let res: Response;
    for (let attempt = 0; ; attempt++) {
      try {
        res = await doFetch(url, {
          method: "GET",
          headers: { Authorization: cfg.basicAuth, "X-API-Key": cfg.apiKey, Accept: "application/json" },
          signal: AbortSignal.timeout(cfg.timeoutMs ?? 30_000),
        });
      } catch (err) {
        throw new DToolsReadError(`D-Tools request failed: ${(err as Error).message}`, endpoint, null);
      }
      // Rate-limited (staging smoke, 2026-10-27: 30 records of one Britt build returned 429): wait as asked, then read again.
      if (res.status !== 429 || attempt >= RATE_LIMIT_RETRIES) break;
      const asked = Number(res.headers.get("retry-after"));
      await res.arrayBuffer().catch(() => undefined);
      await sleep(Math.min(MAX_RETRY_WAIT_MS, Number.isFinite(asked) && asked > 0 ? asked * 1000 : 1000 * 2 ** attempt));
    }
    const body = new Uint8Array(await res.arrayBuffer());
    if (!res.ok) throw new DToolsReadError(`D-Tools ${endpoint} returned ${res.status}`, endpoint, res.status);
    return { endpoint, query, status: res.status, body, sha256: sha256Hex(body), fetchedAt: now().toISOString() };
  }

  return {
    getProduct: (id) => get("Products/GetProduct", { id }),
    listProducts: (page, pageSize = 500) => get("Products/GetProducts", { page: String(page), pageSize: String(pageSize) }),
    findOpportunities: (search) => get("Opportunities/GetOpportunities", { search, includeArchived: "true", pageSize: "50" }),
    getOpportunity: (id) => get("Opportunities/GetOpportunity", { id }),
    getQuote: (id) => get("Quotes/GetQuote", { id }),
    listOpportunities: ({ fromCreatedDate, page, pageSize }) =>
      get("Opportunities/GetOpportunities", { fromCreatedDate, includeArchived: "true", page: String(page), pageSize: String(pageSize) }),
  };
}

/** Replays recorded responses keyed by product id. For tests and offline development. */
export function recordedDToolsReader(products: Record<string, unknown>, fetchedAt = "2026-10-05T12:00:00.000Z"): DToolsReader & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async listProducts(page, pageSize = 500) {
      const all = Object.values(products);
      const body = new TextEncoder().encode(JSON.stringify({ products: all.slice((page - 1) * pageSize, page * pageSize), totalCount: all.length }));
      return { endpoint: "Products/GetProducts", query: { page: String(page), pageSize: String(pageSize) }, status: 200, body, sha256: sha256Hex(body), fetchedAt };
    },
    async getProduct(id) {
      calls.push(id);
      if (!(id in products)) throw new DToolsReadError(`D-Tools Products/GetProduct returned 404`, "Products/GetProduct", 404);
      const body = new TextEncoder().encode(JSON.stringify(products[id]));
      return { endpoint: "Products/GetProduct", query: { id }, status: 200, body, sha256: sha256Hex(body), fetchedAt };
    },
  };
}
