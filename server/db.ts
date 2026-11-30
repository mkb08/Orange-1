/**
 * Thin database access layer shared by the Postgres-backed data collector.
 *
 * - `DATABASE_URL` set  -> real Postgres over TCP (Neon, Supabase, local Postgres, ...) via `pg`
 * - otherwise          -> PGlite (real Postgres compiled to WASM, in-process): in-memory for tests,
 *                         or a local directory for `npm run dev` so data survives restarts
 *
 * Both speak the same SQL dialect, so the collector only ever contains Postgres SQL.
 */
import path from 'node:path';
import { Pool } from 'pg';
import type { PGlite } from '@electric-sql/pglite';

export interface QueryResultRow {
  [column: string]: unknown;
}

export interface QueryResult {
  rows: QueryResultRow[];
  rowCount: number;
}

export interface DbExecutor {
  query(text: string, params?: unknown[]): Promise<QueryResult>;
}

export interface DbClient extends DbExecutor {
  readonly kind: 'postgres' | 'pglite';
  /** Human-readable, credential-free description for logs. */
  readonly label: string;
  transaction<T>(fn: (tx: DbExecutor) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

function sslOptionsFor(connectionString: string): { rejectUnauthorized: boolean } | undefined {
  let mode = '';
  try {
    mode = new URL(connectionString).searchParams.get('sslmode') ?? '';
  } catch {
    mode = '';
  }
  if (mode === 'disable' || mode === 'allow') return undefined;
  return { rejectUnauthorized: mode === 'verify-full' || mode === 'verify-ca' };
}

function redactConnectionString(connectionString: string): string {
  try {
    const url = new URL(connectionString);
    return `${url.protocol}//${url.username ? `${url.username}@` : ''}${url.host}${url.pathname}`;
  } catch {
    return 'postgres';
  }
}

class PostgresClient implements DbClient {
  readonly kind = 'postgres' as const;
  readonly label: string;
  private readonly pool: Pool;

  constructor(connectionString: string, schema?: string) {
    const isLocalhost = /@(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\//.test(connectionString);
    this.pool = new Pool({
      connectionString,
      // Neon's pooled endpoint multiplexes many clients onto one compute; a small pool is plenty for a
      // single always-on server process that batches its writes.
      max: 3,
      // Close idle clients quickly so a managed compute (Neon autosuspends after 5 idle minutes) can sleep.
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 15_000,
      // Managed Postgres (Neon, Supabase, ...) requires TLS. `sslmode` in the URL decides verification:
      // verify-full/verify-ca check the server certificate; require/default encrypt without pinning the
      // provider's CA; disable turns TLS off (local containers).
      ssl: isLocalhost ? undefined : sslOptionsFor(connectionString),
    });
    if (schema) {
      if (!/^[a-z_][a-z0-9_]*$/.test(schema)) {
        throw new Error(`Invalid schema name: ${JSON.stringify(schema)}`);
      }
      // search_path is per connection: apply it to every client the pool ever opens (pg queues this
      // statement ahead of the caller's first query on that client).
      this.pool.on('connect', (client) => {
        void client.query(`SET search_path TO ${schema}`);
      });
    }
    this.label = redactConnectionString(connectionString) + (schema ? `?schema=${schema}` : '');
  }

  async query(text: string, params?: unknown[]): Promise<QueryResult> {
    const result = await this.pool.query(text, params as never[]);
    return { rows: result.rows as QueryResultRow[], rowCount: result.rowCount ?? 0 };
  }

  async transaction<T>(fn: (tx: DbExecutor) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn({
        query: async (text: string, params?: unknown[]) => {
          const r = await client.query(text, params as never[]);
          return { rows: r.rows as QueryResultRow[], rowCount: r.rowCount ?? 0 };
        },
      });
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

class PgliteClient implements DbClient {
  readonly kind = 'pglite' as const;
  readonly label: string;
  private readonly db: PGlite;
  private readonly ownsInstance: boolean;

  constructor(db: PGlite, label: string, ownsInstance = true) {
    this.db = db;
    this.label = label;
    this.ownsInstance = ownsInstance;
  }

  async query(text: string, params?: unknown[]): Promise<QueryResult> {
    const result = await this.db.query(text, params as never[]);
    return { rows: result.rows as QueryResultRow[], rowCount: result.affectedRows ?? 0 };
  }

  async transaction<T>(fn: (tx: DbExecutor) => Promise<T>): Promise<T> {
    return this.db.transaction(async (tx) =>
      fn({
        query: async (text: string, params?: unknown[]) => {
          const r = await tx.query(text, params as never[]);
          return { rows: r.rows as QueryResultRow[], rowCount: r.affectedRows ?? 0 };
        },
      }),
    );
  }

  async close(): Promise<void> {
    if (this.ownsInstance) await this.db.close();
  }
}

export interface CreateDbClientOptions {
  /** Postgres connection string. Defaults to `process.env.DATABASE_URL`. */
  connectionString?: string;
  /**
   * Where PGlite keeps its data when no connection string is configured:
   * ':memory:' (or `true`) for an ephemeral in-process database, otherwise a filesystem directory.
   */
  pgliteDataDir?: string | true;
  /** Use an already-open PGlite instance instead of opening one (it is not closed by `close()`). */
  pgliteInstance?: PGlite;
  /**
   * Schema every connection searches (Postgres: applied on each pooled connection; PGlite: once per
   * session). The schema must already exist — the collector creates it before opening queries.
   */
  schema?: string;
}

export async function createDbClient(options: CreateDbClientOptions = {}): Promise<DbClient> {
  const connectionString = (options.connectionString ?? process.env.DATABASE_URL ?? '').trim();
  if (connectionString) {
    return new PostgresClient(connectionString, options.schema);
  }
  if (options.pgliteInstance) {
    await options.pgliteInstance.waitReady;
    return new PgliteClient(options.pgliteInstance, 'pglite://shared', false);
  }
  const { PGlite } = await import('@electric-sql/pglite');
  const dataDir =
    options.pgliteDataDir === true || options.pgliteDataDir === ':memory:'
      ? undefined
      : options.pgliteDataDir ?? path.join(process.cwd(), 'data', 'pglite');
  const db = dataDir ? new PGlite(dataDir) : new PGlite();
  await db.waitReady;
  return new PgliteClient(db, dataDir ? `pglite://${dataDir}` : 'pglite://memory');
}
