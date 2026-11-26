// Cloudflare D1 backend for the Workers deployment (see DEPLOY.cloudflare.md).
// One table holds every collection: the key is the whole StoreKey, encoded so
// that a prefix of parts is a prefix of the encoded string, and each row keeps
// the JSON value plus its expiry. Reads check expiry against the injected
// clock like every other backend; the daily cron sweep is garbage collection.
import type { Clock, Store, StoreKey } from "../src/store/store.ts";
import { BackendUnavailableError, isLive } from "../src/store/store.ts";

/** The subset of Cloudflare's D1Database binding this store uses. */
export interface D1Statement {
  bind(...values: unknown[]): D1Statement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<unknown>;
}
export interface D1DatabaseLike {
  prepare(query: string): D1Statement;
}

const SEP = "~";
// "~" is 0x7E; every encoded part is URI-encoded ASCII below it, so all keys
// under a prefix P sort in [P + "~", P + "\x7f").
const UPPER = "\x7f";

/** Reversible, collision-free and prefix-preserving. */
export function encodeKey(parts: StoreKey): string {
  return parts.map((p) => encodeURIComponent(p).replace(/~/g, "%7E")).join(SEP);
}

export function decodeKey(k: string): StoreKey {
  return k.split(SEP).map((p) => decodeURIComponent(p));
}

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, expires_at INTEGER)",
  "CREATE INDEX IF NOT EXISTS kv_expires_at ON kv (expires_at)",
];

type Row = { k: string; v: string; expires_at: number | null };

// D1 reports transient trouble (and the free plan's daily limits) as errors;
// map those to 503 so clients retry instead of seeing a 500.
const TRANSIENT = /network|timeout|timed out|overloaded|reset|unavailable|exceeded|too many|internal error/i;

async function guard<T>(op: () => Promise<T>): Promise<T> {
  try {
    return await op();
  } catch (error) {
    if (TRANSIENT.test(String((error as Error)?.message ?? error))) throw new BackendUnavailableError("d1", error);
    throw error;
  }
}

function live<T>(row: Pick<Row, "v" | "expires_at"> | null, clock: Clock): T | null {
  if (!row) return null;
  const env = { v: JSON.parse(row.v) as T, expiresAt: row.expires_at ?? null };
  return isLive(env, clock) ? env.v : null;
}

export class D1Store implements Store {
  private ready: Promise<void> | null = null;

  constructor(private readonly db: D1DatabaseLike, private readonly clock: Clock) {}

  /** Creates the table on first use in each isolate (idempotent). */
  private init(): Promise<void> {
    this.ready ??= (async () => {
      for (const sql of SCHEMA) await guard(() => this.db.prepare(sql).run());
    })().catch((error) => {
      this.ready = null;
      throw error;
    });
    return this.ready;
  }

  async get<T>(key: StoreKey): Promise<T | null> {
    await this.init();
    const row = await guard(() =>
      this.db.prepare("SELECT v, expires_at FROM kv WHERE k = ?1").bind(encodeKey(key)).first<Row>(),
    );
    return live<T>(row, this.clock);
  }

  async set<T>(key: StoreKey, value: T, opts?: { ttlMs?: number }): Promise<void> {
    await this.init();
    const expiresAt = opts?.ttlMs === undefined ? null : this.clock() + opts.ttlMs;
    await guard(() =>
      this.db
        .prepare(
          "INSERT INTO kv (k, v, expires_at) VALUES (?1, ?2, ?3) " +
            "ON CONFLICT(k) DO UPDATE SET v = excluded.v, expires_at = excluded.expires_at",
        )
        .bind(encodeKey(key), JSON.stringify(value ?? null), expiresAt)
        .run(),
    );
  }

  async delete(key: StoreKey): Promise<void> {
    await this.init();
    await guard(() => this.db.prepare("DELETE FROM kv WHERE k = ?1").bind(encodeKey(key)).run());
  }

  /** One DELETE ... RETURNING statement: SQLite runs it atomically, so exactly one caller wins. */
  async take<T>(key: StoreKey): Promise<T | null> {
    await this.init();
    const row = await guard(() =>
      this.db.prepare("DELETE FROM kv WHERE k = ?1 RETURNING v, expires_at").bind(encodeKey(key)).first<Row>(),
    );
    return live<T>(row, this.clock);
  }

  async list<T>(prefix: StoreKey): Promise<Array<{ key: StoreKey; value: T }>> {
    await this.init();
    const p = encodeKey(prefix);
    const { results } = await guard(() =>
      this.db
        .prepare("SELECT k, v, expires_at FROM kv WHERE k >= ?1 AND k < ?2")
        .bind(p + SEP, p + UPPER)
        .all<Row>(),
    );
    const out: Array<{ key: StoreKey; value: T }> = [];
    for (const row of results) {
      const value = live<T>(row, this.clock);
      if (value !== null) out.push({ key: decodeKey(row.k), value });
    }
    return out;
  }

  /** Deletes expired rows; run from the scheduled (cron) handler. */
  async sweep(): Promise<void> {
    await this.init();
    await guard(() =>
      this.db.prepare("DELETE FROM kv WHERE expires_at IS NOT NULL AND expires_at <= ?1").bind(this.clock()).run(),
    );
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}
