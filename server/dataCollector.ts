import type { PGlite } from '@electric-sql/pglite';
import { createDbClient, type DbClient, type DbExecutor, type QueryResultRow } from './db.ts';
import { sanitizeFixedStakeUsd } from './config.ts';
import type { ReconMetrics, TickPoint } from './windowClockAndMatrix.ts';

export type StoredTradeOutcome = 'OPEN' | 'WON' | 'LOST' | 'EARLY_SELL_PROFIT' | 'EARLY_SELL_RESCUE';
export type StoredTradeMode = 'PAPER_SANDBOX' | 'LIVE_DERIV';
/** WARROOM = opened by the War Room council; DERIV_IMPORT = settled NOTOUCH contract imported from Deriv (profit_table). */
export type StoredTradeSource = 'WARROOM' | 'DERIV_IMPORT';

export interface StoredTradeRecord {
  contractId: number;
  windowId: number;
  symbol: string;
  accountLoginId: string;
  accountType: 'real' | 'demo';
  barrier: string;
  direction: 'UPPER' | 'LOWER';
  entryElapsedSec: number;
  durationSpec: string;
  stake: number;
  payout: number;
  entrySpot: number;
  exitSpot: number;
  outcome: StoredTradeOutcome;
  pnl: number;
  maeDistance: number;
  maeRatio: number;
  bestEntrySec: number;
  autopsySummary: string;
  createdAt: number;
  closedAt: number;
  /** Defaults to PAPER_SANDBOX for rows written before the ledger was mode-aware. */
  mode?: StoredTradeMode;
  /** Defaults to WARROOM for rows written before Deriv reconciliation existed. */
  source?: StoredTradeSource;
  cellKey?: string;
  /** Lossless WarRoomPosition snapshot so a restarted process can rehydrate the exact ledger row. */
  positionJson?: string | null;
}

export interface StoredTradeRow extends StoredTradeRecord {
  mode: StoredTradeMode;
  source: StoredTradeSource;
  cellKey: string;
  positionJson: string | null;
}

export interface StoredTradeTotals {
  count: number;
  pnlUsd: number;
  wins: number;
  losses: number;
  earlyProfitSaves: number;
  earlyRescueSaves: number;
}

export interface CounterfactualReplayRow {
  windowId: number;
  symbol: string;
  cellKey: string;
  entrySec: number;
  barrier: string;
  direction: 'UPPER' | 'LOWER';
  durationSec: number;
  survived: boolean;
  maeDistance: number;
  simulatedEv: number;
  optimalExitSec: number;
}

export interface WindowLessonRecord {
  windowId: number;
  symbol: string;
  tradedCount: number;
  counterfactualCells: number;
  counterfactualWinRate: number;
  bestCellKey: string;
  bestEntrySec: number;
  summaryText: string;
  ruleUpdatesJson: string;
  createdAt: number;
}

export interface HistoricalCellMatchStats {
  cellKey: string;
  sampleCount: number;
  winRate: number;
  avgSimulatedEv: number;
  avgMaeDistance: number;
}

export interface CorpusStats {
  totalWindows: number;
  totalTicks: number;
  totalTrades: number;
  totalCounterfactuals: number;
  totalLessons: number;
}

export interface CollectorOptions {
  /** Postgres connection string (Neon, ...). Defaults to DATABASE_URL; without it PGlite is used. */
  connectionString?: string;
  /** PGlite storage when no connection string: ':memory:'/true for ephemeral, otherwise a directory. */
  pgliteDataDir?: string | true;
  /** Share an already-open PGlite instance (e.g. one per test file); combine with `schema` for isolation. */
  pgliteInstance?: PGlite;
  /** Create the ledger inside this Postgres schema instead of `public` (lowercase identifier). */
  schema?: string;
  /**
   * How often queued writes are committed as one transaction. Default: LEDGER_FLUSH_INTERVAL_MS env,
   * else 15 min for Postgres (keeps Neon's free compute-hours budget: every DB touch keeps the compute
   * awake for its 5-minute autosuspend window) and 0 = immediately for local PGlite.
   */
  flushIntervalMs?: number;
  /** Rows older than this are pruned (ticks are hot-path data; the audit trail of matrix evals is bulky). */
  tickRetentionDays?: number;
  matrixEvalRetentionDays?: number;
}

/** Upper bound for the in-memory write queue (≈ 5.5 h of 1 Hz ticks); oldest entries are dropped first. */
const MAX_PENDING_WRITES = 20_000;
const LESSON_CACHE_SIZE = 50;
const PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** Postgres schema (idempotent). Executed statement by statement so it works identically on PGlite. */
const SCHEMA_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS ticks (
     id BIGSERIAL PRIMARY KEY,
     symbol TEXT NOT NULL,
     epoch_ms BIGINT NOT NULL,
     quote DOUBLE PRECISION NOT NULL,
     window_id BIGINT NOT NULL,
     elapsed_sec INTEGER NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS idx_ticks_symbol_window ON ticks(symbol, window_id, epoch_ms)`,
  `CREATE TABLE IF NOT EXISTS windows (
     window_id BIGINT NOT NULL,
     symbol TEXT NOT NULL,
     open_spot DOUBLE PRECISION NOT NULL,
     recon_high DOUBLE PRECISION NOT NULL,
     recon_low DOUBLE PRECISION NOT NULL,
     recon_sigma DOUBLE PRECISION NOT NULL,
     final_high DOUBLE PRECISION NOT NULL,
     final_low DOUBLE PRECISION NOT NULL,
     close_spot DOUBLE PRECISION NOT NULL,
     final_sigma DOUBLE PRECISION NOT NULL,
     hurst DOUBLE PRECISION NOT NULL,
     regime_label TEXT NOT NULL,
     completed_at BIGINT NOT NULL,
     PRIMARY KEY (window_id, symbol)
   )`,
  `CREATE TABLE IF NOT EXISTS signals_and_matrix_evals (
     id BIGSERIAL PRIMARY KEY,
     window_id BIGINT NOT NULL,
     symbol TEXT NOT NULL,
     elapsed_sec INTEGER NOT NULL,
     cell_key TEXT NOT NULL,
     archetype TEXT NOT NULL,
     barrier TEXT NOT NULL,
     duration_spec TEXT NOT NULL,
     ask_price DOUBLE PRECISION NOT NULL,
     payout DOUBLE PRECISION NOT NULL,
     fpt_prob DOUBLE PRECISION NOT NULL,
     calibrated_prob DOUBLE PRECISION NOT NULL,
     ev DOUBLE PRECISION NOT NULL,
     was_traded INTEGER NOT NULL DEFAULT 0,
     veto_reason TEXT,
     created_at BIGINT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS trades (
     id BIGSERIAL PRIMARY KEY,
     contract_id BIGINT NOT NULL UNIQUE,
     window_id BIGINT NOT NULL,
     symbol TEXT NOT NULL,
     account_login_id TEXT NOT NULL,
     account_type TEXT NOT NULL,
     barrier TEXT NOT NULL,
     direction TEXT NOT NULL,
     entry_elapsed_sec INTEGER NOT NULL,
     duration_spec TEXT NOT NULL,
     stake DOUBLE PRECISION NOT NULL,
     payout DOUBLE PRECISION NOT NULL,
     entry_spot DOUBLE PRECISION NOT NULL,
     exit_spot DOUBLE PRECISION NOT NULL,
     outcome TEXT NOT NULL,
     pnl DOUBLE PRECISION NOT NULL,
     mae_distance DOUBLE PRECISION NOT NULL,
     mae_ratio DOUBLE PRECISION NOT NULL,
     best_entry_sec INTEGER NOT NULL,
     autopsy_summary TEXT NOT NULL,
     created_at BIGINT NOT NULL,
     closed_at BIGINT NOT NULL,
     mode TEXT NOT NULL DEFAULT 'PAPER_SANDBOX',
     source TEXT NOT NULL DEFAULT 'WARROOM',
     cell_key TEXT NOT NULL DEFAULT '',
     position_json TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS idx_trades_mode_closed ON trades(mode, closed_at)`,
  `CREATE TABLE IF NOT EXISTS counterfactual_replays (
     id BIGSERIAL PRIMARY KEY,
     window_id BIGINT NOT NULL,
     symbol TEXT NOT NULL,
     cell_key TEXT NOT NULL,
     entry_sec INTEGER NOT NULL,
     barrier TEXT NOT NULL,
     direction TEXT NOT NULL,
     duration_sec INTEGER NOT NULL,
     survived INTEGER NOT NULL,
     mae_distance DOUBLE PRECISION NOT NULL,
     simulated_ev DOUBLE PRECISION NOT NULL,
     optimal_exit_sec INTEGER NOT NULL,
     created_at BIGINT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS idx_cf_window_symbol ON counterfactual_replays(window_id, symbol)`,
  `CREATE INDEX IF NOT EXISTS idx_cf_cell ON counterfactual_replays(cell_key)`,
  `CREATE TABLE IF NOT EXISTS learning_state (
     key TEXT PRIMARY KEY,
     json_payload TEXT NOT NULL,
     updated_at BIGINT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS operator_config (
     key TEXT PRIMARY KEY,
     value_text TEXT NOT NULL,
     updated_at BIGINT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS window_lessons (
     id BIGSERIAL PRIMARY KEY,
     window_id BIGINT NOT NULL,
     symbol TEXT NOT NULL,
     traded_count INTEGER NOT NULL,
     counterfactual_cells INTEGER NOT NULL,
     counterfactual_win_rate DOUBLE PRECISION NOT NULL,
     best_cell_key TEXT NOT NULL,
     best_entry_sec INTEGER NOT NULL,
     summary_text TEXT NOT NULL,
     rule_updates_json TEXT NOT NULL,
     created_at BIGINT NOT NULL,
     UNIQUE (window_id, symbol)
   )`,
];

const TRADE_COLUMNS = `contract_id, window_id, symbol, account_login_id, account_type,
  barrier, direction, entry_elapsed_sec, duration_spec, stake, payout,
  entry_spot, exit_spot, outcome, pnl, mae_distance, mae_ratio,
  best_entry_sec, autopsy_summary, created_at, closed_at,
  mode, source, cell_key, position_json`;

type WriteOp = (tx: DbExecutor) => Promise<void>;

interface CellAggregate {
  n: number;
  sumSurvived: number;
  sumEv: number;
  sumMae: number;
}

const EMPTY_TOTALS: StoredTradeTotals = {
  count: 0,
  pnlUsd: 0,
  wins: 0,
  losses: 0,
  earlyProfitSaves: 0,
  earlyRescueSaves: 0,
};

function resolveFlushIntervalMs(explicit: number | undefined, kind: 'postgres' | 'pglite'): number {
  if (explicit !== undefined && Number.isFinite(explicit) && explicit >= 0) return explicit;
  const fromEnv = Number.parseInt(process.env.LEDGER_FLUSH_INTERVAL_MS ?? '', 10);
  if (Number.isFinite(fromEnv) && fromEnv >= 0) return fromEnv;
  return kind === 'postgres' ? 15 * 60 * 1000 : 0;
}

function resolveRetentionDays(raw: string | undefined, fallback: number): number {
  const parsed = Number.parseFloat(raw ?? '');
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function toCellStats(n: number, agg: CellAggregate): Omit<HistoricalCellMatchStats, 'cellKey'> {
  return {
    sampleCount: n,
    winRate: n > 0 ? agg.sumSurvived / n : 0,
    avgSimulatedEv: n > 0 ? agg.sumEv / n : 0,
    avgMaeDistance: n > 0 ? agg.sumMae / n : 0,
  };
}

/**
 * Durable syndicate ledger (trades, windows, matrix evaluations, counterfactuals, CHIMERA learning state,
 * operator config) on Postgres — Neon in production, PGlite (in-process Postgres) locally and in tests.
 *
 * The collector keeps an exact in-memory mirror of the small, hot tables (trades, lessons, per-cell
 * counterfactual aggregates, corpus counters, operator stake). Every write updates the mirror at once and
 * queues the equivalent SQL; queued writes are committed as ONE transaction per flush — immediately for
 * live Deriv ledger rows and on local PGlite, otherwise every `flushIntervalMs` (default 15 min). Reads
 * are synchronous and never touch the network, so the tick loop, the 20-agent debate and the dashboard
 * cost no database time. The database is therefore the durable replica that survives restarts and
 * redeploys; the process is its single writer.
 */
export class SyndicateDataCollector {
  private client: DbClient | null = null;
  private initPromise: Promise<void> | null = null;
  private readonly options: CollectorOptions;
  private flushIntervalMs = 0;
  private tickRetentionDays = 7;
  private matrixEvalRetentionDays = 30;
  private warnedUninitialised = false;

  private pending: WriteOp[] = [];
  private draining: Promise<void> | null = null;
  private drainTimer: ReturnType<typeof setInterval> | null = null;
  private drainScheduled = false;
  private lastPruneAt = 0;

  // ---- in-memory mirror (hydrated from the database once in init(), maintained by every write) ----
  private tradesById = new Map<number, StoredTradeRow>();
  private windowKeys = new Set<string>();
  private tickCount = 0;
  private counterfactualCount = 0;
  /** key: `${symbol}\u0000${cellKey}` -> running sums (AVG == sum / n, exactly as SQL computes it). */
  private cellAggregates = new Map<string, CellAggregate & { symbol: string; cellKey: string }>();
  private cellStatsDirty = true;
  private cellMatchesBySymbol = new Map<string, HistoricalCellMatchStats[]>();
  private cellMatchesAll: HistoricalCellMatchStats[] = [];
  private lessonsByKey = new Map<string, WindowLessonRecord>();
  private lessonsSorted: WindowLessonRecord[] = [];
  private lessonsDirty = true;
  /** Raw persisted operator stake, or null when the operator has never saved one (env fallback applies). */
  private operatorStakeStored: string | null = null;

  constructor(options: CollectorOptions | string = {}) {
    // Back-compat: a plain string selects PGlite storage (':memory:' or a directory).
    const opts: CollectorOptions =
      typeof options === 'string'
        ? { pgliteDataDir: options === ':memory:' ? true : options }
        : options;
    this.options = opts;
    this.tickRetentionDays = resolveRetentionDays(process.env.TICK_RETENTION_DAYS, opts.tickRetentionDays ?? 7);
    this.matrixEvalRetentionDays = resolveRetentionDays(
      process.env.MATRIX_EVAL_RETENTION_DAYS,
      opts.matrixEvalRetentionDays ?? 30,
    );
  }

  /** Credential-free description of the backing store (for logs and /api/health). */
  get storageLabel(): string {
    return this.client?.label ?? 'not-initialised';
  }

  get storageKind(): 'postgres' | 'pglite' | null {
    return this.client?.kind ?? null;
  }

  /** Number of queued writes not yet committed to the database. */
  get pendingWrites(): number {
    return this.pending.length;
  }

  /**
   * Opens the connection, creates the schema if needed and hydrates the in-memory mirror from the
   * database. Must be awaited before the council / learning engine are constructed or started.
   */
  public init(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = this.doInit().catch((err) => {
        this.initPromise = null;
        throw err;
      });
    }
    return this.initPromise;
  }

  private async doInit(): Promise<void> {
    let client: DbClient;
    try {
      client = await createDbClient({
        connectionString: this.options.connectionString,
        pgliteDataDir: this.options.pgliteDataDir,
        pgliteInstance: this.options.pgliteInstance,
        schema: this.options.schema,
      });
    } catch (err) {
      throw new Error(
        `Could not open the ledger database (DATABASE_URL ${process.env.DATABASE_URL ? 'set' : 'unset'}): ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    this.client = client;
    this.flushIntervalMs = resolveFlushIntervalMs(this.options.flushIntervalMs, client.kind);
    if (this.options.schema) {
      const schema = this.options.schema;
      if (!/^[a-z_][a-z0-9_]*$/.test(schema)) {
        throw new Error(`Invalid ledger schema name: ${JSON.stringify(schema)}`);
      }
      // Postgres pools set search_path per connection (see db.ts); PGlite has one session, set it here.
      await client.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
      if (client.kind === 'pglite') await client.query(`SET search_path TO ${schema}`);
    }
    await client.transaction(async (tx) => {
      for (const statement of SCHEMA_STATEMENTS) {
        await tx.query(statement);
      }
    });
    await this.loadMirror();
    await this.pruneOldRows();
    if (this.flushIntervalMs > 0) {
      this.drainTimer = setInterval(() => {
        void this.drainNow();
      }, this.flushIntervalMs);
      this.drainTimer.unref?.();
    }
    console.log(
      `[dataCollector] ledger ready on ${client.label} — ${this.tradesById.size} trades, ${this.windowKeys.size} windows mirrored; queued writes flush ${
        this.flushIntervalMs === 0 ? 'immediately' : `every ${Math.round(this.flushIntervalMs / 60000)} min (live Deriv rows immediately)`
      }`,
    );
  }

  /** Commits every queued write and closes the connection (graceful shutdown). */
  public async close(): Promise<void> {
    if (this.drainTimer) {
      clearInterval(this.drainTimer);
      this.drainTimer = null;
    }
    try {
      await this.flush();
    } finally {
      const client = this.client;
      this.client = null;
      this.initPromise = null;
      if (client) await client.close();
    }
  }

  /**
   * Commits queued writes and detaches from the database without closing it (for shared PGlite
   * instances). Production shutdowns use `close()`.
   */
  public async dispose(): Promise<void> {
    if (this.drainTimer) {
      clearInterval(this.drainTimer);
      this.drainTimer = null;
    }
    await this.flush();
    this.client = null;
    this.initPromise = null;
  }

  private db(): DbClient {
    if (!this.client) {
      throw new Error('SyndicateDataCollector used before init() — call and await init() first.');
    }
    return this.client;
  }

  // ------------------------------------------------------------------ write-behind queue

  private enqueue(op: WriteOp, options: { urgent?: boolean } = {}): void {
    if (!this.client && !this.warnedUninitialised) {
      this.warnedUninitialised = true;
      console.warn('[dataCollector] write queued before init(): the mirror is updated but nothing can be persisted yet.');
    }
    if (this.pending.length >= MAX_PENDING_WRITES) {
      console.warn(`[dataCollector] write queue full (${MAX_PENDING_WRITES}); dropping the oldest queued writes.`);
      this.pending.splice(0, this.pending.length - MAX_PENDING_WRITES + 1);
    }
    this.pending.push(op);
    if (this.flushIntervalMs === 0) this.scheduleImmediateDrain();
    else if (options.urgent) void this.drainNow();
  }

  private scheduleImmediateDrain(): void {
    if (this.drainScheduled || this.draining) return;
    this.drainScheduled = true;
    setTimeout(() => {
      this.drainScheduled = false;
      void this.drainNow();
    }, 0);
  }

  /** Awaits the in-flight flush and commits anything still queued. Call at shutdown and before DB reads. */
  public async flush(): Promise<void> {
    while (this.draining) {
      await this.draining.catch(() => undefined);
    }
    if (this.pending.length > 0 && this.client) {
      await this.drainNow();
    }
  }

  private async drainNow(): Promise<void> {
    if (this.draining) return this.draining;
    const client = this.client;
    if (!client || this.pending.length === 0) return Promise.resolve();
    const batch = this.pending;
    this.pending = [];
    this.draining = (async () => {
      try {
        await client.transaction(async (tx) => {
          for (const op of batch) await op(tx);
        });
      } catch (batchErr) {
        // Either the connection dropped (retry per statement) or one statement is poison (it would block
        // the queue forever inside a transaction). Re-run individually so good writes survive either way.
        console.error(
          `[dataCollector] batch flush failed (${batchErr instanceof Error ? batchErr.message : String(batchErr)}); retrying ${batch.length} writes individually.`,
        );
        for (const op of batch) {
          try {
            await op(client);
          } catch (err) {
            console.error(`[dataCollector] write dropped: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      } finally {
        this.draining = null;
        if (this.pending.length > 0 && this.flushIntervalMs === 0) this.scheduleImmediateDrain();
      }
      try {
        await this.pruneOldRows();
      } catch (err) {
        console.error(`[dataCollector] retention prune failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    })();
    return this.draining;
  }

  // ------------------------------------------------------------------ ticks

  public insertTick(symbol: string, tick: TickPoint, windowId: number, elapsedSec: number): void {
    const params = [symbol, tick.epochMs, tick.quote, windowId, elapsedSec];
    this.tickCount += 1;
    this.enqueue((tx) =>
      tx.query(`INSERT INTO ticks (symbol, epoch_ms, quote, window_id, elapsed_sec) VALUES ($1, $2, $3, $4, $5)`, params).then(() => undefined),
    );
  }

  public insertTicksBatch(symbol: string, windowId: number, ticks: TickPoint[]): void {
    if (ticks.length === 0) return;
    const sql = `INSERT INTO ticks (symbol, epoch_ms, quote, window_id, elapsed_sec) VALUES ($1, $2, $3, $4, $5)`;
    const rows = ticks.map((tick) => [symbol, tick.epochMs, tick.quote, windowId, Math.max(0, Math.floor(tick.epochMs / 1000) - windowId)]);
    this.tickCount += rows.length;
    this.enqueue(async (tx) => {
      for (const params of rows) await tx.query(sql, params);
    });
  }

  /** Ticks are not mirrored (they are bulky); this is the only read that goes to the database. */
  public async getWindowTicks(symbol: string, windowId: number): Promise<TickPoint[]> {
    await this.flush();
    const { rows } = await this.db().query(
      `SELECT epoch_ms, quote FROM ticks WHERE symbol = $1 AND window_id = $2 ORDER BY epoch_ms ASC`,
      [symbol, windowId],
    );
    return rows.map((r) => ({ epochMs: Number(r.epoch_ms), quote: Number(r.quote) }));
  }

  // ------------------------------------------------------------------ windows & matrix

  public upsertCompletedWindow(params: {
    metrics: ReconMetrics;
    finalHigh: number;
    finalLow: number;
    closeSpot: number;
    finalSigma: number;
    regimeLabel: string;
  }): void {
    const { metrics, finalHigh, finalLow, closeSpot, finalSigma, regimeLabel } = params;
    this.windowKeys.add(`${metrics.windowId}\u0000${metrics.symbol}`);
    const sql = `INSERT INTO windows (
         window_id, symbol, open_spot, recon_high, recon_low, recon_sigma,
         final_high, final_low, close_spot, final_sigma, hurst, regime_label, completed_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       ON CONFLICT (window_id, symbol) DO UPDATE SET
         final_high = excluded.final_high,
         final_low = excluded.final_low,
         close_spot = excluded.close_spot,
         final_sigma = excluded.final_sigma,
         hurst = excluded.hurst,
         regime_label = excluded.regime_label,
         completed_at = excluded.completed_at`;
    const values = [
      metrics.windowId,
      metrics.symbol,
      metrics.openSpot,
      metrics.reconHigh,
      metrics.reconLow,
      metrics.sigmaFirst120s,
      finalHigh,
      finalLow,
      closeSpot,
      finalSigma,
      metrics.hurstExponent,
      regimeLabel,
      Date.now(),
    ];
    this.enqueue((tx) => tx.query(sql, values).then(() => undefined));
  }

  public recordMatrixEvaluation(params: {
    windowId: number;
    symbol: string;
    elapsedSec: number;
    cellKey: string;
    archetype: string;
    barrier: string;
    durationSpec: string;
    askPrice: number;
    payout: number;
    fptProb: number;
    calibratedProb: number;
    ev: number;
    wasTraded: boolean;
    vetoReason?: string | null;
  }): void {
    const sql = `INSERT INTO signals_and_matrix_evals (
         window_id, symbol, elapsed_sec, cell_key, archetype, barrier, duration_spec,
         ask_price, payout, fpt_prob, calibrated_prob, ev, was_traded, veto_reason, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`;
    const values = [
      params.windowId,
      params.symbol,
      params.elapsedSec,
      params.cellKey,
      params.archetype,
      params.barrier,
      params.durationSpec,
      params.askPrice,
      params.payout,
      params.fptProb,
      params.calibratedProb,
      params.ev,
      params.wasTraded ? 1 : 0,
      params.vetoReason ?? null,
      Date.now(),
    ];
    this.enqueue((tx) => tx.query(sql, values).then(() => undefined));
  }

  // ------------------------------------------------------------------ trades (ledger)

  public recordTradeAutopsy(trade: StoredTradeRecord): void {
    const mode = trade.mode ?? 'PAPER_SANDBOX';
    const source = trade.source ?? 'WARROOM';
    this.mirrorRecordTradeAutopsy(trade, mode, source);
    const sql = `INSERT INTO trades (${TRADE_COLUMNS})
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25)
       ON CONFLICT (contract_id) DO UPDATE SET
         payout = excluded.payout,
         exit_spot = excluded.exit_spot,
         outcome = excluded.outcome,
         pnl = excluded.pnl,
         mae_distance = excluded.mae_distance,
         mae_ratio = excluded.mae_ratio,
         best_entry_sec = excluded.best_entry_sec,
         autopsy_summary = excluded.autopsy_summary,
         closed_at = excluded.closed_at,
         position_json = COALESCE(excluded.position_json, trades.position_json)`;
    const values = [
      trade.contractId,
      trade.windowId,
      trade.symbol,
      trade.accountLoginId,
      trade.accountType,
      trade.barrier,
      trade.direction,
      trade.entryElapsedSec,
      trade.durationSpec,
      trade.stake,
      trade.payout,
      trade.entrySpot,
      trade.exitSpot,
      trade.outcome,
      trade.pnl,
      trade.maeDistance,
      trade.maeRatio,
      trade.bestEntrySec,
      trade.autopsySummary,
      trade.createdAt,
      trade.closedAt,
      mode,
      source,
      trade.cellKey ?? '',
      trade.positionJson ?? null,
    ];
    // Real-money rows are rare: commit them at once instead of waiting for the periodic flush.
    this.enqueue((tx) => tx.query(sql, values).then(() => undefined), { urgent: mode === 'LIVE_DERIV' });
  }

  private mirrorRecordTradeAutopsy(trade: StoredTradeRecord, mode: StoredTradeMode, source: StoredTradeSource): void {
    const existing = this.tradesById.get(trade.contractId);
    if (!existing) {
      this.tradesById.set(trade.contractId, {
        contractId: trade.contractId,
        windowId: trade.windowId,
        symbol: trade.symbol,
        accountLoginId: trade.accountLoginId,
        accountType: trade.accountType,
        barrier: trade.barrier,
        direction: trade.direction,
        entryElapsedSec: trade.entryElapsedSec,
        durationSpec: trade.durationSpec,
        stake: trade.stake,
        payout: trade.payout,
        entrySpot: trade.entrySpot,
        exitSpot: trade.exitSpot,
        outcome: trade.outcome,
        pnl: trade.pnl,
        maeDistance: trade.maeDistance,
        maeRatio: trade.maeRatio,
        bestEntrySec: trade.bestEntrySec,
        autopsySummary: trade.autopsySummary,
        createdAt: trade.createdAt,
        closedAt: trade.closedAt,
        mode,
        source,
        cellKey: trade.cellKey ?? '',
        positionJson: trade.positionJson ?? null,
      });
      return;
    }
    existing.payout = trade.payout;
    existing.exitSpot = trade.exitSpot;
    existing.outcome = trade.outcome;
    existing.pnl = trade.pnl;
    existing.maeDistance = trade.maeDistance;
    existing.maeRatio = trade.maeRatio;
    existing.bestEntrySec = trade.bestEntrySec;
    existing.autopsySummary = trade.autopsySummary;
    existing.closedAt = trade.closedAt;
    if (trade.positionJson != null) existing.positionJson = trade.positionJson; // COALESCE(excluded, existing)
  }

  /**
   * Ledger reconciliation with Deriv's authoritative settlement record (profit_table /
   * proposal_open_contract). Deriv's financial fields (stake, payout, profit, outcome) win over any
   * locally estimated values; War Room metadata (cell key, entry timing, ...) is preserved when the
   * contract was originally opened by the War Room.
   */
  public recordDerivSettledContract(trade: StoredTradeRecord & { source: 'DERIV_IMPORT' }): void {
    this.mirrorRecordDerivSettledContract(trade);
    const sql = `INSERT INTO trades (${TRADE_COLUMNS})
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, 'LIVE_DERIV', 'DERIV_IMPORT', $22, $23)
       ON CONFLICT (contract_id) DO UPDATE SET
         symbol = excluded.symbol,
         account_login_id = excluded.account_login_id,
         account_type = excluded.account_type,
         stake = excluded.stake,
         payout = excluded.payout,
         exit_spot = excluded.exit_spot,
         outcome = excluded.outcome,
         pnl = excluded.pnl,
         autopsy_summary = CASE WHEN trades.source = 'WARROOM' THEN trades.autopsy_summary ELSE excluded.autopsy_summary END,
         closed_at = excluded.closed_at,
         position_json = CASE WHEN trades.source = 'WARROOM' THEN trades.position_json ELSE excluded.position_json END`;
    const values = [
      trade.contractId,
      trade.windowId,
      trade.symbol,
      trade.accountLoginId,
      trade.accountType,
      trade.barrier,
      trade.direction,
      trade.entryElapsedSec,
      trade.durationSpec,
      trade.stake,
      trade.payout,
      trade.entrySpot,
      trade.exitSpot,
      trade.outcome,
      trade.pnl,
      trade.maeDistance,
      trade.maeRatio,
      trade.bestEntrySec,
      trade.autopsySummary,
      trade.createdAt,
      trade.closedAt,
      trade.cellKey ?? '',
      trade.positionJson ?? null,
    ];
    this.enqueue((tx) => tx.query(sql, values).then(() => undefined), { urgent: true });
  }

  private mirrorRecordDerivSettledContract(trade: StoredTradeRecord & { source: 'DERIV_IMPORT' }): void {
    const existing = this.tradesById.get(trade.contractId);
    if (!existing) {
      this.mirrorRecordTradeAutopsy({ ...trade, mode: 'LIVE_DERIV', source: 'DERIV_IMPORT' }, 'LIVE_DERIV', 'DERIV_IMPORT');
      return;
    }
    existing.symbol = trade.symbol;
    existing.accountLoginId = trade.accountLoginId;
    existing.accountType = trade.accountType;
    existing.stake = trade.stake;
    existing.payout = trade.payout;
    existing.exitSpot = trade.exitSpot;
    existing.outcome = trade.outcome;
    existing.pnl = trade.pnl;
    if (existing.source !== 'WARROOM') {
      existing.autopsySummary = trade.autopsySummary;
      existing.positionJson = trade.positionJson ?? null;
    }
    existing.closedAt = trade.closedAt;
  }

  /** Highest synthetic (paper) contract id already stored, so a restarted process never reuses one. */
  public getMaxPaperContractId(): number {
    let max = 0;
    for (const row of this.tradesById.values()) {
      if (row.mode === 'PAPER_SANDBOX' && row.contractId < 1000000000 && row.contractId > max) {
        max = row.contractId;
      }
    }
    return max;
  }

  public getOpenTrades(mode: StoredTradeMode): StoredTradeRow[] {
    return Array.from(this.tradesById.values())
      .filter((row) => row.mode === mode && row.outcome === 'OPEN')
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  public getTrades(options: { mode?: StoredTradeMode; includeOpen?: boolean; limit?: number } = {}): StoredTradeRow[] {
    const limit = Math.max(1, Math.min(500, options.limit ?? 50));
    return Array.from(this.tradesById.values())
      .filter((row) => (!options.mode || row.mode === options.mode) && (options.includeOpen || row.outcome !== 'OPEN'))
      .sort((a, b) => b.closedAt - a.closedAt || b.contractId - a.contractId)
      .slice(0, limit);
  }

  public getTrade(contractId: number): StoredTradeRow | null {
    return this.tradesById.get(contractId) ?? null;
  }

  /** Aggregated P&L / W-L / Agent 16 saves for one execution mode (open contracts excluded). */
  public getTradeTotals(mode: StoredTradeMode): StoredTradeTotals {
    const totals: StoredTradeTotals = { ...EMPTY_TOTALS };
    for (const row of this.tradesById.values()) {
      if (row.mode !== mode || row.outcome === 'OPEN') continue;
      totals.count += 1;
      totals.pnlUsd += row.pnl;
      if (row.pnl >= 0) totals.wins += 1;
      else totals.losses += 1;
      if (row.source === 'WARROOM') {
        if (row.outcome === 'EARLY_SELL_PROFIT') totals.earlyProfitSaves += 1;
        else if (row.outcome === 'EARLY_SELL_RESCUE') totals.earlyRescueSaves += 1;
      }
    }
    return totals;
  }

  // ------------------------------------------------------------------ counterfactuals & lessons (CHIMERA corpus)

  public insertCounterfactualReplays(rows: CounterfactualReplayRow[]): void {
    if (rows.length === 0) return;
    const sql = `INSERT INTO counterfactual_replays (
      window_id, symbol, cell_key, entry_sec, barrier, direction,
      duration_sec, survived, mae_distance, simulated_ev, optimal_exit_sec, created_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`;
    const now = Date.now();
    const values = rows.map((r) => [
      r.windowId,
      r.symbol,
      r.cellKey,
      r.entrySec,
      r.barrier,
      r.direction,
      r.durationSec,
      r.survived ? 1 : 0,
      r.maeDistance,
      r.simulatedEv,
      r.optimalExitSec,
      now,
    ]);
    for (const r of rows) this.addCellSample(r.symbol, r.cellKey, r.survived ? 1 : 0, r.simulatedEv, r.maeDistance);
    this.counterfactualCount += rows.length;
    this.enqueue(async (tx) => {
      for (const params of values) await tx.query(sql, params);
    });
  }

  private addCellSample(symbol: string, cellKey: string, survived: number, ev: number, mae: number): void {
    const key = `${symbol}\u0000${cellKey}`;
    const agg = this.cellAggregates.get(key) ?? { symbol, cellKey, n: 0, sumSurvived: 0, sumEv: 0, sumMae: 0 };
    agg.n += 1;
    agg.sumSurvived += survived;
    agg.sumEv += ev;
    agg.sumMae += mae;
    this.cellAggregates.set(key, agg);
    this.cellStatsDirty = true;
  }

  private rebuildCellStats(): void {
    const bySymbol = new Map<string, HistoricalCellMatchStats[]>();
    const overall = new Map<string, { n: number; agg: CellAggregate }>();
    for (const agg of this.cellAggregates.values()) {
      const list = bySymbol.get(agg.symbol) ?? [];
      list.push({ cellKey: agg.cellKey, ...toCellStats(agg.n, agg) });
      bySymbol.set(agg.symbol, list);
      const combined = overall.get(agg.cellKey) ?? { n: 0, agg: { n: 0, sumSurvived: 0, sumEv: 0, sumMae: 0 } };
      combined.n += agg.n;
      combined.agg.sumSurvived += agg.sumSurvived;
      combined.agg.sumEv += agg.sumEv;
      combined.agg.sumMae += agg.sumMae;
      overall.set(agg.cellKey, combined);
    }
    const sortDesc = (a: HistoricalCellMatchStats, b: HistoricalCellMatchStats) => b.avgSimulatedEv - a.avgSimulatedEv;
    for (const list of bySymbol.values()) list.sort(sortDesc);
    this.cellMatchesBySymbol = bySymbol;
    this.cellMatchesAll = Array.from(overall.entries())
      .map(([cellKey, { n, agg }]) => ({ cellKey, ...toCellStats(n, agg) }))
      .sort(sortDesc);
    this.cellStatsDirty = false;
  }

  public saveWindowLesson(lesson: WindowLessonRecord): void {
    const key = `${lesson.windowId}\u0000${lesson.symbol}`;
    this.lessonsByKey.set(key, { ...lesson });
    this.lessonsDirty = true;
    const sql = `INSERT INTO window_lessons (
       window_id, symbol, traded_count, counterfactual_cells, counterfactual_win_rate,
       best_cell_key, best_entry_sec, summary_text, rule_updates_json, created_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (window_id, symbol) DO UPDATE SET
       traded_count = excluded.traded_count,
       counterfactual_cells = excluded.counterfactual_cells,
       counterfactual_win_rate = excluded.counterfactual_win_rate,
       best_cell_key = excluded.best_cell_key,
       best_entry_sec = excluded.best_entry_sec,
       summary_text = excluded.summary_text,
       rule_updates_json = excluded.rule_updates_json,
       created_at = excluded.created_at`;
    const values = [
      lesson.windowId,
      lesson.symbol,
      lesson.tradedCount,
      lesson.counterfactualCells,
      lesson.counterfactualWinRate,
      lesson.bestCellKey,
      lesson.bestEntrySec,
      lesson.summaryText,
      lesson.ruleUpdatesJson,
      lesson.createdAt,
    ];
    this.enqueue((tx) => tx.query(sql, values).then(() => undefined));
  }

  // ------------------------------------------------------------------ learning state

  /** CHIMERA persists after every window; queued like every other write. */
  public saveLearningState(key: string, payload: unknown): void {
    const json = JSON.stringify(payload);
    const updatedAt = Date.now();
    const sql = `INSERT INTO learning_state (key, json_payload, updated_at) VALUES ($1, $2, $3)
       ON CONFLICT (key) DO UPDATE SET json_payload = excluded.json_payload, updated_at = excluded.updated_at`;
    this.enqueue((tx) => tx.query(sql, [key, json, updatedAt]).then(() => undefined));
  }

  /** Reads persisted state straight from the database (used once at startup by the learning engine). */
  public async loadLearningState<T>(key: string): Promise<T | null> {
    await this.flush();
    const { rows } = await this.db().query(`SELECT json_payload FROM learning_state WHERE key = $1`, [key]);
    const row = rows[0];
    if (!row) return null;
    try {
      return JSON.parse(String(row.json_payload)) as T;
    } catch {
      return null;
    }
  }

  // ------------------------------------------------------------------ synchronous readers (in-memory mirror)

  /**
   * Historical per-cell statistics from the counterfactual corpus, best average simulated EV first.
   * Used by Agent 11 (Pattern Miner) and Agent 14 (500-Window Empirical Sandbox Back-Verifier)
   */
  public queryHistoricalMatrixMatches(symbol?: string, limit = 25): HistoricalCellMatchStats[] {
    if (this.cellStatsDirty) this.rebuildCellStats();
    const source = symbol ? this.cellMatchesBySymbol.get(symbol) ?? [] : this.cellMatchesAll;
    return source.slice(0, Math.max(0, limit));
  }

  public getRecentLessons(limit = 12): WindowLessonRecord[] {
    if (this.lessonsDirty) {
      this.lessonsSorted = Array.from(this.lessonsByKey.values()).sort((a, b) => b.createdAt - a.createdAt).slice(0, LESSON_CACHE_SIZE);
      this.lessonsDirty = false;
    }
    return this.lessonsSorted.slice(0, Math.max(0, limit));
  }

  public getCorpusStats(): CorpusStats {
    return {
      totalWindows: this.windowKeys.size,
      totalTicks: this.tickCount,
      totalTrades: this.tradesById.size,
      totalCounterfactuals: this.counterfactualCount,
      totalLessons: this.lessonsByKey.size,
    };
  }

  /**
   * Operator-only Fixed Stake persistence.
   * Stored in a dedicated `operator_config` table isolated from CHIMERA `learning_state` so autonomous
   * agents and self-learning loops can NEVER alter, override, or bypass the operator's fixed stake.
   * Synchronous read from the write-through cache; `setOperatorFixedStakeUsd` queues the durable write.
   */
  public getOperatorFixedStakeUsd(fallback = 10): number {
    if (this.operatorStakeStored === null) {
      return sanitizeFixedStakeUsd(fallback, 10);
    }
    return sanitizeFixedStakeUsd(this.operatorStakeStored, fallback);
  }

  public setOperatorFixedStakeUsd(stakeUsd: number): number {
    const sanitized = sanitizeFixedStakeUsd(stakeUsd, 10);
    this.operatorStakeStored = String(sanitized);
    const updatedAt = Date.now();
    const sql = `INSERT INTO operator_config (key, value_text, updated_at)
       VALUES ('fixed_stake_usd', $1, $2)
       ON CONFLICT (key) DO UPDATE SET value_text = excluded.value_text, updated_at = excluded.updated_at`;
    this.enqueue((tx) => tx.query(sql, [String(sanitized), updatedAt]).then(() => undefined), { urgent: true });
    return sanitized;
  }

  // ------------------------------------------------------------------ mirror hydration & retention

  private mapTradeRows(rows: QueryResultRow[]): StoredTradeRow[] {
    return rows.map((r) => ({
      contractId: Number(r.contract_id),
      windowId: Number(r.window_id),
      symbol: String(r.symbol),
      accountLoginId: String(r.account_login_id),
      accountType: r.account_type === 'real' ? 'real' : 'demo',
      barrier: String(r.barrier),
      direction: r.direction === 'UPPER' ? 'UPPER' : 'LOWER',
      entryElapsedSec: Number(r.entry_elapsed_sec),
      durationSpec: String(r.duration_spec),
      stake: Number(r.stake),
      payout: Number(r.payout),
      entrySpot: Number(r.entry_spot),
      exitSpot: Number(r.exit_spot),
      outcome: String(r.outcome) as StoredTradeOutcome,
      pnl: Number(r.pnl),
      maeDistance: Number(r.mae_distance),
      maeRatio: Number(r.mae_ratio),
      bestEntrySec: Number(r.best_entry_sec),
      autopsySummary: String(r.autopsy_summary),
      createdAt: Number(r.created_at),
      closedAt: Number(r.closed_at),
      mode: r.mode === 'LIVE_DERIV' ? 'LIVE_DERIV' : 'PAPER_SANDBOX',
      source: r.source === 'DERIV_IMPORT' ? 'DERIV_IMPORT' : 'WARROOM',
      cellKey: String(r.cell_key ?? ''),
      positionJson: typeof r.position_json === 'string' ? r.position_json : null,
    }));
  }

  /**
   * Loads the whole ledger mirror from the database. The queries run one after another on a single
   * connection: startup is the only time the database is read in bulk, and a small Neon compute (or a
   * single-connection embedded Postgres) gains nothing from parallel round trips.
   */
  private async loadMirror(): Promise<void> {
    const db = this.db();
    const tradeRows = await db.query(`SELECT * FROM trades`);
    const windowRows = await db.query(`SELECT window_id, symbol FROM windows`);
    const countRows = await db.query(
      `SELECT (SELECT COUNT(*) FROM ticks) AS t, (SELECT COUNT(*) FROM counterfactual_replays) AS cf`,
    );
    const cellRows = await db.query(
      `SELECT symbol, cell_key, COUNT(*) AS n, COALESCE(SUM(survived), 0) AS s, COALESCE(SUM(simulated_ev), 0) AS ev,
              COALESCE(SUM(mae_distance), 0) AS mae
       FROM counterfactual_replays GROUP BY symbol, cell_key`,
    );
    const lessonRows = await db.query(
      `SELECT window_id, symbol, traded_count, counterfactual_cells, counterfactual_win_rate,
              best_cell_key, best_entry_sec, summary_text, rule_updates_json, created_at
       FROM window_lessons ORDER BY created_at DESC LIMIT $1`,
      [LESSON_CACHE_SIZE],
    );
    const stakeRows = await db.query(`SELECT value_text FROM operator_config WHERE key = 'fixed_stake_usd'`);

    this.tradesById = new Map(this.mapTradeRows(tradeRows.rows).map((row) => [row.contractId, row]));
    this.windowKeys = new Set(windowRows.rows.map((r) => `${Number(r.window_id)}\u0000${String(r.symbol)}`));
    this.tickCount = Number(countRows.rows[0]?.t ?? 0);
    this.counterfactualCount = Number(countRows.rows[0]?.cf ?? 0);

    this.cellAggregates = new Map();
    for (const r of cellRows.rows) {
      const symbol = String(r.symbol);
      const cellKey = String(r.cell_key);
      this.cellAggregates.set(`${symbol}\u0000${cellKey}`, {
        symbol,
        cellKey,
        n: Number(r.n),
        sumSurvived: Number(r.s),
        sumEv: Number(r.ev),
        sumMae: Number(r.mae),
      });
    }
    this.cellStatsDirty = true;

    this.lessonsByKey = new Map();
    for (const r of lessonRows.rows) {
      const lesson: WindowLessonRecord = {
        windowId: Number(r.window_id),
        symbol: String(r.symbol),
        tradedCount: Number(r.traded_count),
        counterfactualCells: Number(r.counterfactual_cells),
        counterfactualWinRate: Number(r.counterfactual_win_rate),
        bestCellKey: String(r.best_cell_key),
        bestEntrySec: Number(r.best_entry_sec),
        summaryText: String(r.summary_text),
        ruleUpdatesJson: String(r.rule_updates_json),
        createdAt: Number(r.created_at),
      };
      this.lessonsByKey.set(`${lesson.windowId}\u0000${lesson.symbol}`, lesson);
    }
    this.lessonsDirty = true;

    const stakeRow = stakeRows.rows[0];
    this.operatorStakeStored = stakeRow ? String(stakeRow.value_text) : null;
  }

  /**
   * Keeps the ledger inside Neon's free storage budget: ticks are only needed for the autopsy of the
   * window that just closed, matrix evaluations are a write-only audit trail. Runs at startup and at most
   * every 6 hours afterwards. Nothing that feeds learning (windows, counterfactuals, lessons, trades,
   * learning state) is ever pruned.
   */
  private async pruneOldRows(): Promise<void> {
    const now = Date.now();
    if (now - this.lastPruneAt < PRUNE_INTERVAL_MS) return;
    this.lastPruneAt = now;
    const tickCutoff = now - this.tickRetentionDays * 24 * 60 * 60 * 1000;
    const evalCutoff = now - this.matrixEvalRetentionDays * 24 * 60 * 60 * 1000;
    const ticks = await this.db().query(`DELETE FROM ticks WHERE epoch_ms < $1`, [tickCutoff]);
    const evals = await this.db().query(`DELETE FROM signals_and_matrix_evals WHERE created_at < $1`, [evalCutoff]);
    const prunedTicks = Math.max(0, ticks.rowCount);
    this.tickCount = Math.max(0, this.tickCount - prunedTicks);
    if (prunedTicks > 0 || evals.rowCount > 0) {
      console.log(
        `[dataCollector] retention: removed ${prunedTicks} ticks (>${this.tickRetentionDays}d) and ${evals.rowCount} matrix evaluations (>${this.matrixEvalRetentionDays}d)`,
      );
    }
  }
}
