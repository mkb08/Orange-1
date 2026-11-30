import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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

/**
 * Default SQLite location. `DATA_DIR` lets a long-running host (e.g. a Cloud Run container with a
 * mounted volume) point the ledger at persistent storage; otherwise Vercel uses /tmp and local/standalone
 * servers use ./data.
 */
function resolveDefaultDbPath(): string {
  const dataDir = process.env.DATA_DIR?.trim();
  if (dataDir) {
    return path.resolve(dataDir, 'notouch_syndicate.db');
  }
  return process.env.VERCEL
    ? path.join(os.tmpdir(), 'notouch_syndicate.db')
    : path.resolve(process.cwd(), 'data', 'notouch_syndicate.db');
}

export class SyndicateDataCollector {
  public readonly db: DatabaseSync;
  public readonly dbPath: string;

  constructor(dbPath: string = resolveDefaultDbPath()) {
    let resolvedPath = dbPath;
    let db: DatabaseSync;
    try {
      if (resolvedPath !== ':memory:') {
        fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
      }
      db = new DatabaseSync(resolvedPath);
      db.exec('PRAGMA journal_mode = WAL;');
      db.exec('PRAGMA synchronous = NORMAL;');
    } catch (err) {
      console.warn(
        `[dataCollector] Could not open SQLite database at ${resolvedPath} (${
          err instanceof Error ? err.message : String(err)
        }); falling back to in-memory storage — trade history will not persist.`,
      );
      resolvedPath = ':memory:';
      db = new DatabaseSync(':memory:');
    }
    this.dbPath = resolvedPath;
    this.db = db;
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ticks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        symbol TEXT NOT NULL,
        epoch_ms INTEGER NOT NULL,
        quote REAL NOT NULL,
        window_id INTEGER NOT NULL,
        elapsed_sec INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ticks_symbol_window ON ticks(symbol, window_id, epoch_ms);

      CREATE TABLE IF NOT EXISTS windows (
        window_id INTEGER NOT NULL,
        symbol TEXT NOT NULL,
        open_spot REAL NOT NULL,
        recon_high REAL NOT NULL,
        recon_low REAL NOT NULL,
        recon_sigma REAL NOT NULL,
        final_high REAL NOT NULL,
        final_low REAL NOT NULL,
        close_spot REAL NOT NULL,
        final_sigma REAL NOT NULL,
        hurst REAL NOT NULL,
        regime_label TEXT NOT NULL,
        completed_at INTEGER NOT NULL,
        PRIMARY KEY (window_id, symbol)
      );

      CREATE TABLE IF NOT EXISTS signals_and_matrix_evals (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        window_id INTEGER NOT NULL,
        symbol TEXT NOT NULL,
        elapsed_sec INTEGER NOT NULL,
        cell_key TEXT NOT NULL,
        archetype TEXT NOT NULL,
        barrier TEXT NOT NULL,
        duration_spec TEXT NOT NULL,
        ask_price REAL NOT NULL,
        payout REAL NOT NULL,
        fpt_prob REAL NOT NULL,
        calibrated_prob REAL NOT NULL,
        ev REAL NOT NULL,
        was_traded INTEGER NOT NULL DEFAULT 0,
        veto_reason TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS trades (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        contract_id INTEGER NOT NULL UNIQUE,
        window_id INTEGER NOT NULL,
        symbol TEXT NOT NULL,
        account_login_id TEXT NOT NULL,
        account_type TEXT NOT NULL,
        barrier TEXT NOT NULL,
        direction TEXT NOT NULL,
        entry_elapsed_sec INTEGER NOT NULL,
        duration_spec TEXT NOT NULL,
        stake REAL NOT NULL,
        payout REAL NOT NULL,
        entry_spot REAL NOT NULL,
        exit_spot REAL NOT NULL,
        outcome TEXT NOT NULL,
        pnl REAL NOT NULL,
        mae_distance REAL NOT NULL,
        mae_ratio REAL NOT NULL,
        best_entry_sec INTEGER NOT NULL,
        autopsy_summary TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        closed_at INTEGER NOT NULL,
        mode TEXT NOT NULL DEFAULT 'PAPER_SANDBOX',
        source TEXT NOT NULL DEFAULT 'WARROOM',
        cell_key TEXT NOT NULL DEFAULT '',
        position_json TEXT
      );

      CREATE TABLE IF NOT EXISTS counterfactual_replays (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        window_id INTEGER NOT NULL,
        symbol TEXT NOT NULL,
        cell_key TEXT NOT NULL,
        entry_sec INTEGER NOT NULL,
        barrier TEXT NOT NULL,
        direction TEXT NOT NULL,
        duration_sec INTEGER NOT NULL,
        survived INTEGER NOT NULL,
        mae_distance REAL NOT NULL,
        simulated_ev REAL NOT NULL,
        optimal_exit_sec INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_cf_window_symbol ON counterfactual_replays(window_id, symbol);
      CREATE INDEX IF NOT EXISTS idx_cf_cell ON counterfactual_replays(cell_key);

      CREATE TABLE IF NOT EXISTS learning_state (
        key TEXT PRIMARY KEY,
        json_payload TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS operator_config (
        key TEXT PRIMARY KEY,
        value_text TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS window_lessons (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        window_id INTEGER NOT NULL,
        symbol TEXT NOT NULL,
        traded_count INTEGER NOT NULL,
        counterfactual_cells INTEGER NOT NULL,
        counterfactual_win_rate REAL NOT NULL,
        best_cell_key TEXT NOT NULL,
        best_entry_sec INTEGER NOT NULL,
        summary_text TEXT NOT NULL,
        rule_updates_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE(window_id, symbol)
      );
    `);

    // Ledger migration for databases created before mode/source-aware trade recording:
    // add the new columns in place so existing trade history is preserved (not dropped). The
    // mode/closed_at index is only created afterwards because it references the migrated columns.
    const tradeColumns = new Set(
      (this.db.prepare('PRAGMA table_info(trades)').all() as Array<{ name: string }>).map((c) => c.name),
    );
    const additiveColumns: Array<[string, string]> = [
      ['mode', "TEXT NOT NULL DEFAULT 'PAPER_SANDBOX'"],
      ['source', "TEXT NOT NULL DEFAULT 'WARROOM'"],
      ['cell_key', "TEXT NOT NULL DEFAULT ''"],
      ['position_json', 'TEXT'],
    ];
    for (const [column, definition] of additiveColumns) {
      if (!tradeColumns.has(column)) {
        this.db.exec(`ALTER TABLE trades ADD COLUMN ${column} ${definition};`);
      }
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_trades_mode_closed ON trades(mode, closed_at);');
  }

  public insertTick(symbol: string, tick: TickPoint, windowId: number, elapsedSec: number): void {
    const stmt = this.db.prepare(
      `INSERT INTO ticks (symbol, epoch_ms, quote, window_id, elapsed_sec) VALUES (?, ?, ?, ?, ?)`,
    );
    stmt.run(symbol, tick.epochMs, tick.quote, windowId, elapsedSec);
  }

  public insertTicksBatch(
    symbol: string,
    windowId: number,
    ticks: TickPoint[],
  ): void {
    if (ticks.length === 0) return;
    const stmt = this.db.prepare(
      `INSERT INTO ticks (symbol, epoch_ms, quote, window_id, elapsed_sec) VALUES (?, ?, ?, ?, ?)`,
    );
    this.db.exec('BEGIN');
    try {
      for (const tick of ticks) {
        const elapsed = Math.max(0, Math.floor(tick.epochMs / 1000) - windowId);
        stmt.run(symbol, tick.epochMs, tick.quote, windowId, elapsed);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  public getWindowTicks(symbol: string, windowId: number): TickPoint[] {
    const rows = this.db
      .prepare(
        `SELECT epoch_ms, quote FROM ticks WHERE symbol = ? AND window_id = ? ORDER BY epoch_ms ASC`,
      )
      .all(symbol, windowId) as Array<{ epoch_ms: number; quote: number }>;
    return rows.map((r) => ({ epochMs: r.epoch_ms, quote: r.quote }));
  }

  public upsertCompletedWindow(params: {
    metrics: ReconMetrics;
    finalHigh: number;
    finalLow: number;
    closeSpot: number;
    finalSigma: number;
    regimeLabel: string;
  }): void {
    const { metrics, finalHigh, finalLow, closeSpot, finalSigma, regimeLabel } = params;
    this.db
      .prepare(
        `INSERT INTO windows (
          window_id, symbol, open_spot, recon_high, recon_low, recon_sigma,
          final_high, final_low, close_spot, final_sigma, hurst, regime_label, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(window_id, symbol) DO UPDATE SET
          final_high = excluded.final_high,
          final_low = excluded.final_low,
          close_spot = excluded.close_spot,
          final_sigma = excluded.final_sigma,
          hurst = excluded.hurst,
          regime_label = excluded.regime_label,
          completed_at = excluded.completed_at`,
      )
      .run(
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
      );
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
    this.db
      .prepare(
        `INSERT INTO signals_and_matrix_evals (
          window_id, symbol, elapsed_sec, cell_key, archetype, barrier, duration_spec,
          ask_price, payout, fpt_prob, calibrated_prob, ev, was_traded, veto_reason, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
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
      );
  }

  public recordTradeAutopsy(trade: StoredTradeRecord): void {
    const mode = trade.mode ?? 'PAPER_SANDBOX';
    const source = trade.source ?? 'WARROOM';
    this.db
      .prepare(
        `INSERT INTO trades (
          contract_id, window_id, symbol, account_login_id, account_type,
          barrier, direction, entry_elapsed_sec, duration_spec, stake, payout,
          entry_spot, exit_spot, outcome, pnl, mae_distance, mae_ratio,
          best_entry_sec, autopsy_summary, created_at, closed_at,
          mode, source, cell_key, position_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(contract_id) DO UPDATE SET
          payout = excluded.payout,
          exit_spot = excluded.exit_spot,
          outcome = excluded.outcome,
          pnl = excluded.pnl,
          mae_distance = excluded.mae_distance,
          mae_ratio = excluded.mae_ratio,
          best_entry_sec = excluded.best_entry_sec,
          autopsy_summary = excluded.autopsy_summary,
          closed_at = excluded.closed_at,
          position_json = COALESCE(excluded.position_json, trades.position_json)`,
      )
      .run(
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
      );
  }

  /**
   * Ledger reconciliation with Deriv's authoritative settlement record (profit_table /
   * proposal_open_contract). Deriv's financial fields (stake, payout, profit, outcome) win over any
   * locally estimated values; War Room metadata (cell key, entry timing, ...) is preserved when the
   * contract was originally opened by the War Room.
   */
  public recordDerivSettledContract(trade: StoredTradeRecord & { source: 'DERIV_IMPORT' }): void {
    this.db
      .prepare(
        `INSERT INTO trades (
          contract_id, window_id, symbol, account_login_id, account_type,
          barrier, direction, entry_elapsed_sec, duration_spec, stake, payout,
          entry_spot, exit_spot, outcome, pnl, mae_distance, mae_ratio,
          best_entry_sec, autopsy_summary, created_at, closed_at,
          mode, source, cell_key, position_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'LIVE_DERIV', 'DERIV_IMPORT', ?, ?)
        ON CONFLICT(contract_id) DO UPDATE SET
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
          position_json = CASE WHEN trades.source = 'WARROOM' THEN trades.position_json ELSE excluded.position_json END`,
      )
      .run(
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
      );
  }

  /** Highest synthetic (paper) contract id already stored, so a restarted process never reuses one. */
  public getMaxPaperContractId(): number {
    const row = this.db
      .prepare(`SELECT MAX(contract_id) AS c FROM trades WHERE mode = 'PAPER_SANDBOX' AND contract_id < 1000000000`)
      .get() as { c: number | null };
    return typeof row?.c === 'number' ? row.c : 0;
  }

  public getOpenTrades(mode: StoredTradeMode): StoredTradeRow[] {
    return this.mapTradeRows(
      this.db
        .prepare(`SELECT * FROM trades WHERE mode = ? AND outcome = 'OPEN' ORDER BY created_at DESC`)
        .all(mode),
    );
  }

  public getTrades(options: { mode?: StoredTradeMode; includeOpen?: boolean; limit?: number } = {}): StoredTradeRow[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (options.mode) {
      clauses.push('mode = ?');
      params.push(options.mode);
    }
    if (!options.includeOpen) {
      clauses.push("outcome != 'OPEN'");
    }
    const limit = Math.max(1, Math.min(500, options.limit ?? 50));
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    params.push(limit);
    return this.mapTradeRows(
      this.db.prepare(`SELECT * FROM trades ${where} ORDER BY closed_at DESC, contract_id DESC LIMIT ?`).all(...params),
    );
  }

  public getTrade(contractId: number): StoredTradeRow | null {
    const rows = this.mapTradeRows(this.db.prepare(`SELECT * FROM trades WHERE contract_id = ?`).all(contractId));
    return rows[0] ?? null;
  }

  /** Aggregated P&L / W-L / Agent 16 saves for one execution mode (open contracts excluded). */
  public getTradeTotals(mode: StoredTradeMode): StoredTradeTotals {
    const row = this.db
      .prepare(
        `SELECT
          COUNT(*) AS count,
          COALESCE(SUM(pnl), 0) AS pnl,
          SUM(CASE WHEN pnl >= 0 THEN 1 ELSE 0 END) AS wins,
          SUM(CASE WHEN pnl < 0 THEN 1 ELSE 0 END) AS losses,
          SUM(CASE WHEN source = 'WARROOM' AND outcome = 'EARLY_SELL_PROFIT' THEN 1 ELSE 0 END) AS tp,
          SUM(CASE WHEN source = 'WARROOM' AND outcome = 'EARLY_SELL_RESCUE' THEN 1 ELSE 0 END) AS rescue
        FROM trades WHERE mode = ? AND outcome != 'OPEN'`,
      )
      .get(mode) as { count: number; pnl: number; wins: number | null; losses: number | null; tp: number | null; rescue: number | null };
    return {
      count: Number(row?.count ?? 0),
      pnlUsd: Number(row?.pnl ?? 0),
      wins: Number(row?.wins ?? 0),
      losses: Number(row?.losses ?? 0),
      earlyProfitSaves: Number(row?.tp ?? 0),
      earlyRescueSaves: Number(row?.rescue ?? 0),
    };
  }

  private mapTradeRows(rows: unknown[]): StoredTradeRow[] {
    return (rows as Array<Record<string, unknown>>).map((r) => ({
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

  public insertCounterfactualReplays(rows: CounterfactualReplayRow[]): void {
    if (rows.length === 0) return;
    const stmt = this.db.prepare(
      `INSERT INTO counterfactual_replays (
        window_id, symbol, cell_key, entry_sec, barrier, direction,
        duration_sec, survived, mae_distance, simulated_ev, optimal_exit_sec, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const now = Date.now();
    this.db.exec('BEGIN');
    try {
      for (const r of rows) {
        stmt.run(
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
        );
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  public saveWindowLesson(lesson: WindowLessonRecord): void {
    this.db
      .prepare(
        `INSERT INTO window_lessons (
          window_id, symbol, traded_count, counterfactual_cells, counterfactual_win_rate,
          best_cell_key, best_entry_sec, summary_text, rule_updates_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(window_id, symbol) DO UPDATE SET
          traded_count = excluded.traded_count,
          counterfactual_cells = excluded.counterfactual_cells,
          counterfactual_win_rate = excluded.counterfactual_win_rate,
          best_cell_key = excluded.best_cell_key,
          best_entry_sec = excluded.best_entry_sec,
          summary_text = excluded.summary_text,
          rule_updates_json = excluded.rule_updates_json,
          created_at = excluded.created_at`,
      )
      .run(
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
      );
  }

  public saveLearningState(key: string, payload: unknown): void {
    this.db
      .prepare(
        `INSERT INTO learning_state (key, json_payload, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET json_payload = excluded.json_payload, updated_at = excluded.updated_at`,
      )
      .run(key, JSON.stringify(payload), Date.now());
  }

  public loadLearningState<T>(key: string): T | null {
    const row = this.db
      .prepare(`SELECT json_payload FROM learning_state WHERE key = ?`)
      .get(key) as { json_payload: string } | undefined;
    if (!row) return null;
    try {
      return JSON.parse(row.json_payload) as T;
    } catch {
      return null;
    }
  }

  /**
   * Used by Agent 11 (Pattern Miner) and Agent 14 (500-Window Empirical Sandbox Back-Verifier)
   */
  public queryHistoricalMatrixMatches(symbol?: string, limit = 25): HistoricalCellMatchStats[] {
    const sql = symbol
      ? `SELECT cell_key, COUNT(*) as cnt, AVG(survived) as win_rate, AVG(simulated_ev) as avg_ev, AVG(mae_distance) as avg_mae
         FROM counterfactual_replays WHERE symbol = ?
         GROUP BY cell_key ORDER BY avg_ev DESC LIMIT ?`
      : `SELECT cell_key, COUNT(*) as cnt, AVG(survived) as win_rate, AVG(simulated_ev) as avg_ev, AVG(mae_distance) as avg_mae
         FROM counterfactual_replays
         GROUP BY cell_key ORDER BY avg_ev DESC LIMIT ?`;

    const rows = (symbol
      ? this.db.prepare(sql).all(symbol, limit)
      : this.db.prepare(sql).all(limit)) as Array<{
      cell_key: string;
      cnt: number;
      win_rate: number;
      avg_ev: number;
      avg_mae: number;
    }>;

    return rows.map((r) => ({
      cellKey: r.cell_key,
      sampleCount: r.cnt,
      winRate: r.win_rate,
      avgSimulatedEv: r.avg_ev,
      avgMaeDistance: r.avg_mae,
    }));
  }

  public getRecentLessons(limit = 12): WindowLessonRecord[] {
    const rows = this.db
      .prepare(
        `SELECT window_id, symbol, traded_count, counterfactual_cells, counterfactual_win_rate,
                best_cell_key, best_entry_sec, summary_text, rule_updates_json, created_at
         FROM window_lessons ORDER BY created_at DESC LIMIT ?`,
      )
      .all(limit) as Array<{
      window_id: number;
      symbol: string;
      traded_count: number;
      counterfactual_cells: number;
      counterfactual_win_rate: number;
      best_cell_key: string;
      best_entry_sec: number;
      summary_text: string;
      rule_updates_json: string;
      created_at: number;
    }>;

    return rows.map((r) => ({
      windowId: r.window_id,
      symbol: r.symbol,
      tradedCount: r.traded_count,
      counterfactualCells: r.counterfactual_cells,
      counterfactualWinRate: r.counterfactual_win_rate,
      bestCellKey: r.best_cell_key,
      bestEntrySec: r.best_entry_sec,
      summaryText: r.summary_text,
      ruleUpdatesJson: r.rule_updates_json,
      createdAt: r.created_at,
    }));
  }

  public getCorpusStats(): {
    totalWindows: number;
    totalTicks: number;
    totalTrades: number;
    totalCounterfactuals: number;
    totalLessons: number;
  } {
    const w = this.db.prepare('SELECT COUNT(*) as c FROM windows').get() as { c: number };
    const t = this.db.prepare('SELECT COUNT(*) as c FROM ticks').get() as { c: number };
    const tr = this.db.prepare('SELECT COUNT(*) as c FROM trades').get() as { c: number };
    const cf = this.db.prepare('SELECT COUNT(*) as c FROM counterfactual_replays').get() as { c: number };
    const ls = this.db.prepare('SELECT COUNT(*) as c FROM window_lessons').get() as { c: number };
    return {
      totalWindows: w.c,
      totalTicks: t.c,
      totalTrades: tr.c,
      totalCounterfactuals: cf.c,
      totalLessons: ls.c,
    };
  }

  /**
   * Operator-only Fixed Stake persistence.
   * Stored in a dedicated `operator_config` table isolated from CHIMERA
   * `learning_state` so autonomous agents and self-learning loops can NEVER
   * alter, override, or bypass the operator's fixed stake.
   */
  public getOperatorFixedStakeUsd(fallback = 10): number {
    const row = this.db
      .prepare(`SELECT value_text FROM operator_config WHERE key = 'fixed_stake_usd'`)
      .get() as { value_text: string } | undefined;
    if (!row) {
      return sanitizeFixedStakeUsd(fallback, 10);
    }
    return sanitizeFixedStakeUsd(row.value_text, fallback);
  }

  public setOperatorFixedStakeUsd(stakeUsd: number): number {
    const sanitized = sanitizeFixedStakeUsd(stakeUsd, 10);
    this.db
      .prepare(
        `INSERT INTO operator_config (key, value_text, updated_at)
         VALUES ('fixed_stake_usd', ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value_text = excluded.value_text,
           updated_at = excluded.updated_at`,
      )
      .run(String(sanitized), Date.now());
    return sanitized;
  }
}
