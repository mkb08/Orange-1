import { EventEmitter } from 'node:events';
import {
  appConfig,
  MAX_FIXED_STAKE_USD,
  MIN_FIXED_STAKE_USD,
  sanitizeFixedStakeUsd,
} from './config.ts';
import {
  conveneSyndicateDebate,
  evaluateAgent16Guardian,
  type ArbiterConsensusResult,
  type GuardianDecision,
} from './agentsNotouch.ts';
import type {
  SyndicateDataCollector,
  StoredTradeMode,
  StoredTradeRecord,
  StoredTradeRow,
} from './dataCollector.ts';
import type {
  DerivClosedContract,
  DerivOAuthAndWsClient,
  DerivOpenContract,
  DerivTransactionRecord,
} from './derivOauthAndWs.ts';
import { computeFptSurvivalProbability } from './derivOauthAndWs.ts';
import type { ChimeraPersistedState, ChimeraSelfLearningEngine, WindowAutopsyReport } from './selfLearningEngine.ts';
import {
  buildLast3MinutesMatrixSpecs,
  computeReconMetrics,
  estimateSyntheticNotouchPayout,
  getWindowClockState,
  type BarrierDirection,
  type MatrixCellEvaluation,
  type ReconMetrics,
  type TickPoint,
  type WindowClockState,
} from './windowClockAndMatrix.ts';

export type WarRoomExecutionMode = 'PAPER_SANDBOX' | 'LIVE_DERIV';
/** WARROOM = contract opened by the council; DERIV_IMPORT = contract adopted/imported from Deriv's own record. */
export type WarRoomPositionSource = 'WARROOM' | 'DERIV_IMPORT';

/** Deriv's view of one tracked live contract: its proposal_open_contract state and any 'sell' transaction seen. */
interface LiveContractResolution {
  contract?: DerivOpenContract;
  sellTx?: DerivTransactionRecord;
}

export type WarRoomScenario =
  | 'theta_compression'
  | 'post_sweep_exhaustion'
  | 'unilateral_drift_up'
  | 'vol_expansion_spike';

export interface WarRoomMessage {
  id: string;
  timestamp: number;
  windowId: number;
  elapsedSec: number;
  speaker: string;
  category: 'CHRONOMETRY' | 'RECON' | 'DEBATE' | 'EXECUTION' | 'GUARDIAN' | 'AUTOPSY';
  severity: 'info' | 'positive' | 'warning' | 'alert';
  text: string;
}

export interface WarRoomPosition {
  contractId: number;
  windowId: number;
  symbol: string;
  mode: WarRoomExecutionMode;
  cellKey: string;
  direction: BarrierDirection;
  barrierOffset: string;
  barrierPrice: number;
  entryElapsedSec: number;
  durationSec: number;
  expirySecInWindow: number;
  stakeUsd: number;
  fixedStakeLocked: true;
  payoutUsd: number;
  entrySpot: number;
  currentSpot: number;
  bidPrice: number;
  maeDistance: number;
  bestEntrySec: number;
  status: 'OPEN' | 'WON' | 'LOST' | 'EARLY_SELL_PROFIT' | 'EARLY_SELL_RESCUE';
  pnlUsd: number;
  openedAt: number;
  closedAt?: number;
  lastGuardianDecision?: GuardianDecision;
  source: WarRoomPositionSource;
  /** Deriv epoch expiry (seconds) for LIVE_DERIV contracts. `expirySecInWindow` is only exact for paper trades. */
  dateExpiry?: number;
}

export interface MatrixHeatmapCell {
  cellKey: string;
  direction: BarrierDirection;
  offsetTier: 'TIGHT' | 'MEDIUM' | 'WIDE';
  durationLabel: string;
  durationSec: number;
  barrierOffset: string;
  calibratedSurvivalProb: number;
  breakEvenSurvivalProb: number;
  expectedValue: number;
  evRatio: number;
  kellyStakeUsd: number;
  fixedStakeLocked: true;
  vetoed: boolean;
  vetoReason: string | null;
}

export interface WarRoomStateSnapshot {
  running: boolean;
  symbol: string;
  scenario: WarRoomScenario;
  executionMode: WarRoomExecutionMode;
  useLlm: boolean;
  fixedStakeUsd: number;
  stakeLockedByOperator: true;
  stepIntervalSec: number;
  clock: WindowClockState;
  metrics: ReconMetrics | null;
  activePosition: WarRoomPosition | null;
  closedPositions: WarRoomPosition[];
  lastConsensus: ArbiterConsensusResult | null;
  lastAutopsy: WindowAutopsyReport | null;
  heatmapCells: MatrixHeatmapCell[];
  messages: WarRoomMessage[];
  learningSummary: {
    windowsProcessed: number;
    ftrlUpdates: number;
    evolvedPolicy: ChimeraPersistedState['evolvedPolicy'];
    agentWeights: number[];
    agentBrierEma: number[];
    vetoRules: ChimeraPersistedState['vetoRules'];
    totalTrades: number;
    totalCounterfactuals: number;
  };
  cumulativePnlUsd: number;
  winsCount: number;
  lossesCount: number;
  earlyProfitSaves: number;
  earlyRescueSaves: number;
}

export function buildMatrixHeatmapCells(rankedCells: MatrixCellEvaluation[]): MatrixHeatmapCell[] {
  // Keep BALANCED_70 (or highest-scoring exit policy per (direction, offsetTier, duration)) for crisp 2D grid display
  const deduped = new Map<string, MatrixCellEvaluation>();
  for (const cell of rankedCells) {
    const durationLabel = `${cell.durationMode === 'WINDOW_ALIGNED' ? 'WIN' : 'ROLL'}:${cell.durationValue}${cell.durationUnit}`;
    const key = `${cell.direction}|${cell.offsetTier}|${durationLabel}`;
    const existing = deduped.get(key);
    if (!existing || cell.compositeScore > existing.compositeScore) {
      deduped.set(key, cell);
    }
  }

  return Array.from(deduped.values()).map((c) => ({
    cellKey: c.cellKey,
    direction: c.direction,
    offsetTier: c.offsetTier,
    durationLabel: `${c.durationMode === 'WINDOW_ALIGNED' ? 'WIN' : 'ROLL'} ${c.durationValue}${c.durationUnit}`,
    durationSec: c.durationSec,
    barrierOffset: c.barrierOffset,
    calibratedSurvivalProb: c.calibratedSurvivalProb,
    breakEvenSurvivalProb: c.breakEvenSurvivalProb,
    expectedValue: c.expectedValue,
    evRatio: c.evRatio,
    kellyStakeUsd: c.kellyStakeUsd,
    fixedStakeLocked: true,
    vetoed: c.vetoed,
    vetoReason: c.vetoReasons[0] ?? null,
  }));
}

export class WarRoomCouncilOrchestrator extends EventEmitter {
  private readonly collector: SyndicateDataCollector;
  private readonly learningEngine: ChimeraSelfLearningEngine;

  private running = false;
  private loopTimer: NodeJS.Timeout | null = null;
  private stepping = false;

  private symbol = 'R_100';
  private scenario: WarRoomScenario = 'theta_compression';
  private executionMode: WarRoomExecutionMode = 'PAPER_SANDBOX';
  private useLlm = false;
  private operatorFixedStakeUsd: number;
  private stepSecIncrement = 5;
  private loopDelayMs = 900;

  private activeSessionClient: DerivOAuthAndWsClient | null = null;

  private currentWindowId: number;
  private currentElapsedSec = 0;
  private windowTicks: TickPoint[] = [];
  private spotCursor = 1120;
  private tradesInCurrentWindow = 0;
  private contractSeq = 70001;
  private msgSeq = 1;
  private lastSettlementQueryAt = 0;

  private latestMetrics: ReconMetrics | null = null;
  private activePosition: WarRoomPosition | null = null;
  private lastConsensus: ArbiterConsensusResult | null = null;
  private lastAutopsy: WindowAutopsyReport | null = null;
  private heatmapCells: MatrixHeatmapCell[] = [];
  private messages: WarRoomMessage[] = [];
  private lastDebateElapsedSec = -999;
  private lastAgentVotesForWindow: number[] | undefined;

  // Trade ledger (closed positions, P&L, W/L, Agent 16 saves) is derived from the persisted
  // `trades` table on every snapshot, so it survives process restarts and is reconciled with Deriv.
  // OPEN LIVE_DERIV positions are persisted too, so a restarted council resumes tracking them.

  constructor(
    collector: SyndicateDataCollector,
    learningEngine: ChimeraSelfLearningEngine,
  ) {
    super();
    this.collector = collector;
    this.learningEngine = learningEngine;
    this.operatorFixedStakeUsd = this.collector.getOperatorFixedStakeUsd(
      appConfig.windowDoctrine.fixedStakeUsd,
    );
    const baseClock = getWindowClockState();
    this.currentWindowId = baseClock.windowId;
    // Never reuse a synthetic contract id already stored in the ledger (contract_id is UNIQUE).
    this.contractSeq = Math.max(70001, this.collector.getMaxPaperContractId() + 1);
    // Resume guarding a live Deriv contract that was still open when the previous process stopped.
    this.activePosition = this.rehydrateOpenLivePosition();
    this.resetWindowBuffer(this.currentWindowId, this.symbol);
  }

  private initPromise: Promise<void> | null = null;

  /**
   * Loads everything the council derives from the durable ledger: the CHIMERA learning state, the next
   * synthetic paper contract id (contract_id is UNIQUE) and any LIVE_DERIV contract that was still open
   * when the previous process stopped. The constructor already reads these from the collector's in-memory
   * mirror, which is empty until the collector itself is initialised — hence this must be awaited after
   * `collector.init()` and before `start()`.
   */
  public init(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = (async () => {
        await this.learningEngine.init();
        this.contractSeq = Math.max(this.contractSeq, this.collector.getMaxPaperContractId() + 1);
        if (!this.activePosition) {
          this.activePosition = this.rehydrateOpenLivePosition();
        }
      })().catch((err) => {
        this.initPromise = null;
        throw err;
      });
    }
    return this.initPromise;
  }

  /** The Deriv session client currently attached to the council (if any). */
  public getActiveSessionClient(): DerivOAuthAndWsClient | null {
    return this.activeSessionClient;
  }

  private loadClosedPositions(mode: StoredTradeMode, limit: number): WarRoomPosition[] {
    return this.collector.getTrades({ mode, includeOpen: false, limit }).map((row) => this.rowToPosition(row));
  }

  private rehydrateOpenLivePosition(): WarRoomPosition | null {
    const rows = this.collector.getOpenTrades('LIVE_DERIV');
    return rows.length > 0 ? this.rowToPosition(rows[0]) : null;
  }

  /** Rebuilds a WarRoomPosition from a persisted ledger row (position_json keeps War Room metadata lossless). */
  private rowToPosition(row: StoredTradeRow): WarRoomPosition {
    let saved: Partial<WarRoomPosition> = {};
    if (row.positionJson) {
      try {
        saved = JSON.parse(row.positionJson) as Partial<WarRoomPosition>;
      } catch {
        saved = {};
      }
    }
    const durationMatch = /^(\d+)s$/.exec(row.durationSpec.trim());
    const durationSec = saved.durationSec ?? (durationMatch ? Number(durationMatch[1]) : 0);
    const status = row.outcome;
    return {
      contractId: row.contractId,
      windowId: row.windowId,
      symbol: row.symbol,
      mode: row.mode,
      cellKey: row.cellKey,
      direction: row.direction,
      barrierOffset: row.barrier,
      barrierPrice: saved.barrierPrice ?? row.entrySpot,
      entryElapsedSec: row.entryElapsedSec,
      durationSec,
      expirySecInWindow: saved.expirySecInWindow ?? Math.min(300, row.entryElapsedSec + durationSec),
      stakeUsd: row.stake,
      fixedStakeLocked: true,
      payoutUsd: row.payout,
      entrySpot: row.entrySpot,
      currentSpot: saved.currentSpot ?? row.exitSpot,
      bidPrice: saved.bidPrice ?? (status === 'LOST' ? 0 : row.exitSpot),
      maeDistance: row.maeDistance,
      bestEntrySec: row.bestEntrySec,
      status,
      pnlUsd: row.pnl,
      openedAt: row.createdAt,
      closedAt: status === 'OPEN' ? undefined : row.closedAt,
      lastGuardianDecision: saved.lastGuardianDecision,
      source: row.source,
      dateExpiry: saved.dateExpiry,
    };
  }

  private toStoredRecord(pos: WarRoomPosition, summary: string): StoredTradeRecord {
    const derivStatus = pos.mode === 'LIVE_DERIV' ? this.activeSessionClient?.getStatus() : undefined;
    const initialDist = Math.max(Math.abs(pos.barrierPrice - pos.entrySpot), 1e-6);
    return {
      contractId: pos.contractId,
      windowId: pos.windowId,
      symbol: pos.symbol,
      accountLoginId: derivStatus?.activeLoginId ?? 'SANDBOX_PAPER',
      accountType: derivStatus?.activeAccountType ?? 'demo',
      barrier: pos.barrierOffset,
      direction: pos.direction,
      entryElapsedSec: pos.entryElapsedSec,
      durationSpec: `${pos.durationSec}s`,
      stake: pos.stakeUsd,
      payout: pos.payoutUsd,
      entrySpot: pos.entrySpot,
      exitSpot: pos.currentSpot,
      outcome: pos.status,
      pnl: pos.pnlUsd,
      maeDistance: pos.maeDistance,
      maeRatio: Math.round((1 - pos.maeDistance / initialDist) * 1000) / 1000,
      bestEntrySec: pos.bestEntrySec,
      autopsySummary: summary,
      createdAt: pos.openedAt,
      closedAt: pos.closedAt ?? pos.openedAt,
      mode: pos.mode,
      source: pos.source,
      cellKey: pos.cellKey,
      positionJson: JSON.stringify(pos),
    };
  }

  private persistTrade(pos: WarRoomPosition, summary: string): void {
    this.collector.recordTradeAutopsy(this.toStoredRecord(pos, summary));
  }

  /**
   * Returns the operator-locked Fixed Stake (USD).
   * AI agents, CHIMERA self-learning, and Kelly sizing are strictly prohibited from modifying this value.
   */
  public getOperatorFixedStakeUsd(): number {
    return this.operatorFixedStakeUsd;
  }

  /**
   * Operator-only setter for the Fixed Stake (USD).
   * Rejects non-finite or out-of-range stakes instead of letting agents/callers pass invalid amounts.
   */
  public setOperatorFixedStakeUsd(rawStakeUsd: number): WarRoomStateSnapshot {
    if (
      typeof rawStakeUsd !== 'number' ||
      !Number.isFinite(rawStakeUsd) ||
      rawStakeUsd < MIN_FIXED_STAKE_USD ||
      rawStakeUsd > MAX_FIXED_STAKE_USD
    ) {
      throw new Error(
        `Invalid fixed stake ($${String(rawStakeUsd)}). Must be between $${MIN_FIXED_STAKE_USD.toFixed(2)} and $${MAX_FIXED_STAKE_USD.toLocaleString()}.`,
      );
    }
    const sanitized = sanitizeFixedStakeUsd(rawStakeUsd, this.operatorFixedStakeUsd);
    const changed = sanitized !== this.operatorFixedStakeUsd;
    this.operatorFixedStakeUsd = this.collector.setOperatorFixedStakeUsd(sanitized);
    if (changed) {
      this.pushMessage(
        'Operator Risk Desk',
        'CHRONOMETRY',
        'info',
        `Fixed Stake LOCKED by operator at $${this.operatorFixedStakeUsd.toFixed(2)} USD. AI agents & Kelly sizing cannot alter or bypass this stake.`,
      );
    }
    const snapshot = this.getSnapshot();
    this.emit('warroom:state', snapshot);
    return snapshot;
  }

  private resetWindowBuffer(windowId: number, symbol: string): void {
    this.currentWindowId = windowId;
    this.currentElapsedSec = 0;
    this.spotCursor = symbol.includes('75') ? 42500 : symbol.includes('50') ? 220 : 1120;
    this.windowTicks = [
      {
        epochMs: windowId * 1000,
        quote: this.spotCursor,
      },
    ];
    this.tradesInCurrentWindow = 0;
    this.lastDebateElapsedSec = -999;
    this.lastAgentVotesForWindow = undefined;
    this.latestMetrics = computeReconMetrics(
      symbol,
      windowId,
      this.windowTicks,
      windowId * 1000,
    );
  }

  private pushMessage(
    speaker: string,
    category: WarRoomMessage['category'],
    severity: WarRoomMessage['severity'],
    text: string,
  ): void {
    const msg: WarRoomMessage = {
      id: `wr-${this.currentWindowId}-${this.msgSeq++}`,
      timestamp: Date.now(),
      windowId: this.currentWindowId,
      elapsedSec: this.currentElapsedSec,
      speaker,
      category,
      severity,
      text,
    };
    this.messages = [msg, ...this.messages].slice(0, 120);
    this.emit('warroom:message', msg);
  }

  private generateSyntheticNextSpot(elapsedSec: number): number {
    const baseSpot = this.symbol.includes('75') ? 42500 : this.symbol.includes('50') ? 220 : 1120;
    const stepScale = baseSpot * 0.00024;
    let delta = 0;

    if (this.scenario === 'post_sweep_exhaustion') {
      if (elapsedSec < 95) delta = stepScale * 1.35;
      else if (elapsedSec < 125) delta = stepScale * 0.3;
      else delta = -stepScale * 0.25 + Math.sin(elapsedSec / 7) * stepScale * 0.14;
    } else if (this.scenario === 'unilateral_drift_up') {
      delta = stepScale * 0.58 + Math.sin(elapsedSec / 11) * stepScale * 0.1;
    } else if (this.scenario === 'vol_expansion_spike') {
      delta =
        elapsedSec < 120
          ? (elapsedSec % 2 === 0 ? stepScale * 0.1 : -stepScale * 0.1)
          : (elapsedSec % 2 === 0 ? stepScale * 3.8 : -stepScale * 3.2);
    } else {
      // theta_compression
      delta =
        elapsedSec < 120
          ? Math.sin(elapsedSec / 9) * stepScale * 1.15
          : Math.sin(elapsedSec / 9) * stepScale * 0.30;
    }

    this.spotCursor = Math.round((this.spotCursor + delta) * 10000) / 10000;
    return this.spotCursor;
  }

  public getSnapshot(): WarRoomStateSnapshot {
    const clock = getWindowClockState((this.currentWindowId + Math.min(299, this.currentElapsedSec)) * 1000);
    const snap = this.learningEngine.getStateSnapshot();
    const corpus = this.collector.getCorpusStats();
    // Ledger figures are read from the persisted trades table for the active execution mode, so
    // paper simulations never pollute the live Deriv record (and vice versa) and nothing is lost
    // on a restart. Deriv's settlement figures are authoritative for LIVE_DERIV rows.
    const totals = this.collector.getTradeTotals(this.executionMode);

    return {
      running: this.running,
      symbol: this.symbol,
      scenario: this.scenario,
      executionMode: this.executionMode,
      useLlm: this.useLlm,
      fixedStakeUsd: this.operatorFixedStakeUsd,
      stakeLockedByOperator: true,
      stepIntervalSec: this.stepSecIncrement,
      clock,
      metrics: this.latestMetrics,
      activePosition: this.activePosition,
      closedPositions: this.loadClosedPositions(this.executionMode, 20),
      lastConsensus: this.lastConsensus,
      lastAutopsy: this.lastAutopsy,
      heatmapCells: this.heatmapCells,
      messages: this.messages.slice(0, 60),
      learningSummary: {
        windowsProcessed: snap.windowsProcessed,
        ftrlUpdates: snap.ftrlUpdates,
        evolvedPolicy: snap.evolvedPolicy,
        agentWeights: snap.agentWeights,
        agentBrierEma: snap.agentBrierEma,
        vetoRules: snap.vetoRules,
        totalTrades: corpus.totalTrades,
        totalCounterfactuals: corpus.totalCounterfactuals,
      },
      cumulativePnlUsd: Math.round(totals.pnlUsd * 100) / 100,
      winsCount: totals.wins,
      lossesCount: totals.losses,
      earlyProfitSaves: totals.earlyProfitSaves,
      earlyRescueSaves: totals.earlyRescueSaves,
    };
  }

  public start(options?: {
    symbol?: string;
    scenario?: WarRoomScenario;
    executionMode?: WarRoomExecutionMode;
    useLlm?: boolean;
    fixedStakeUsd?: number;
    sessionClient?: DerivOAuthAndWsClient | null;
    loopDelayMs?: number;
  }): WarRoomStateSnapshot {
    if (options?.symbol) this.symbol = options.symbol;
    if (options?.scenario) this.scenario = options.scenario;
    if (options?.executionMode) this.executionMode = options.executionMode;
    if (typeof options?.useLlm === 'boolean') this.useLlm = options.useLlm;
    if (typeof options?.fixedStakeUsd === 'number') {
      this.setOperatorFixedStakeUsd(options.fixedStakeUsd);
    }
    if (options?.sessionClient !== undefined) this.activeSessionClient = options.sessionClient;
    if (typeof options?.loopDelayMs === 'number' && options.loopDelayMs >= 200) {
      this.loopDelayMs = options.loopDelayMs;
    }

    if (this.running) {
      return this.getSnapshot();
    }

    this.running = true;
    this.pushMessage(
      'Agent 1 — Window Chronometrist',
      'CHRONOMETRY',
      'info',
      `Live War Room started on ${this.symbol} (${this.scenario}, mode=${this.executionMode}, Fixed Stake=$${this.operatorFixedStakeUsd.toFixed(2)} LOCKED). Monitoring 5-minute cycle.`,
    );

    // Live mode: align the ledger with Deriv before trading (adopt any open contract, import settled ones).
    if (this.executionMode === 'LIVE_DERIV') {
      void this.reconcileLedgerWithDeriv()
        .then(() => this.emit('warroom:state', this.getSnapshot()))
        .catch(() => {});
    }

    this.loopTimer = setInterval(() => {
      if (!this.running || this.stepping) return;
      void this.stepCycle(this.stepSecIncrement).catch((err) => {
        this.pushMessage(
          'Agent 19 — Infrastructure Auditor',
          'CHRONOMETRY',
          'alert',
          `War Room step error: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }, this.loopDelayMs);

    const snapshot = this.getSnapshot();
    this.emit('warroom:state', snapshot);
    return snapshot;
  }

  public stop(): WarRoomStateSnapshot {
    this.running = false;
    if (this.loopTimer) {
      clearInterval(this.loopTimer);
      this.loopTimer = null;
    }
    this.pushMessage(
      'Agent 20 — Supreme Consensus Arbiter',
      'CHRONOMETRY',
      'info',
      'War Room live loop paused by operator.',
    );
    const snapshot = this.getSnapshot();
    this.emit('warroom:state', snapshot);
    return snapshot;
  }

  public configure(options: {
    symbol?: string;
    scenario?: WarRoomScenario;
    executionMode?: WarRoomExecutionMode;
    useLlm?: boolean;
    fixedStakeUsd?: number;
    sessionClient?: DerivOAuthAndWsClient | null;
  }): WarRoomStateSnapshot {
    const symbolChanged = options.symbol && options.symbol !== this.symbol;
    if (options.symbol) this.symbol = options.symbol;
    if (options.scenario) this.scenario = options.scenario;
    if (options.executionMode) this.executionMode = options.executionMode;
    if (typeof options.useLlm === 'boolean') this.useLlm = options.useLlm;
    if (typeof options.fixedStakeUsd === 'number') {
      this.setOperatorFixedStakeUsd(options.fixedStakeUsd);
    }
    if (options.sessionClient !== undefined) this.activeSessionClient = options.sessionClient;

    if (symbolChanged && !this.activePosition) {
      this.resetWindowBuffer(this.currentWindowId, this.symbol);
    }
    const snapshot = this.getSnapshot();
    this.emit('warroom:state', snapshot);
    return snapshot;
  }

  /**
   * Advances the current 5-minute window by `deltaSec` seconds (default 5s),
   * executing Reconnaissance, Last-3-Min Matrix + 20-Agent Debate, Trade Entry,
   * Agent 16 Active Guardian early-sell monitoring, and Window-Close Autopsy.
   */
  public async stepCycle(deltaSec = 5, externalTickSpot?: number): Promise<WarRoomStateSnapshot> {
    if (this.stepping) return this.getSnapshot();
    this.stepping = true;

    try {
      const targetElapsed = Math.min(300, this.currentElapsedSec + Math.max(1, deltaSec));
      const startSec = this.currentElapsedSec + 1;

      // Record intermediate 2-second ticks so sigma, Hurst, and barrier breach detection have high resolution
      for (let s = startSec; s <= targetElapsed; s += 2) {
        const tickSpot =
          s >= targetElapsed - 1 && typeof externalTickSpot === 'number'
            ? externalTickSpot
            : this.generateSyntheticNextSpot(s);
        const tick: TickPoint = {
          epochMs: (this.currentWindowId + s) * 1000,
          quote: tickSpot,
        };
        this.windowTicks.push(tick);
        this.collector.insertTick(this.symbol, tick, this.currentWindowId, s);

        if (this.activePosition && this.activePosition.status === 'OPEN') {
          await this.evaluateOpenPositionOnTick(tickSpot, s);
        }
      }

      if (targetElapsed > startSec && (targetElapsed - startSec) % 2 !== 0) {
        const finalSpot =
          typeof externalTickSpot === 'number'
            ? externalTickSpot
            : this.generateSyntheticNextSpot(targetElapsed);
        const tick: TickPoint = {
          epochMs: (this.currentWindowId + targetElapsed) * 1000,
          quote: finalSpot,
        };
        this.windowTicks.push(tick);
        this.collector.insertTick(this.symbol, tick, this.currentWindowId, targetElapsed);
        if (this.activePosition && this.activePosition.status === 'OPEN') {
          await this.evaluateOpenPositionOnTick(finalSpot, targetElapsed);
        }
      }

      const prevElapsed = this.currentElapsedSec;
      this.currentElapsedSec = targetElapsed;
      const clampedSec = Math.min(299, this.currentElapsedSec);
      const clock = getWindowClockState((this.currentWindowId + clampedSec) * 1000);
      this.latestMetrics = computeReconMetrics(
        this.symbol,
        this.currentWindowId,
        this.windowTicks,
        clock.nowMs,
      );

      // Live mode: the account's real open NOTOUCH contract (opened by a previous process, the
      // Scanner, or manually on Deriv) must appear in the ledger instead of being invisible to it.
      if (
        this.executionMode === 'LIVE_DERIV' &&
        !this.activePosition &&
        this.activeSessionClient?.getStatus().authorized
      ) {
        this.adoptOpenDerivContract(this.activeSessionClient);
      }

      // Phase transition announcements
      if (prevElapsed < 120 && this.currentElapsedSec >= 120) {
        this.pushMessage(
          'Agent 1 — Window Chronometrist',
          'CHRONOMETRY',
          'positive',
          `Last-3-Minutes Sniper Gate OPENED (t=${this.currentElapsedSec}s). Min 0-2 Range=[${this.latestMetrics.reconLow.toFixed(2)}, ${this.latestMetrics.reconHigh.toFixed(2)}], Vol Ratio=${this.latestMetrics.volCompressionRatio.toFixed(2)}x.`,
        );
      } else if (prevElapsed < 20 && this.currentElapsedSec >= 20) {
        this.pushMessage(
          'Agent 2 — Trap & Range Mapper',
          'RECON',
          'info',
          `Min 0-2 Reconnaissance calibrating liquidity traps on ${this.symbol}. Entries remain locked until t=120s.`,
        );
      }

      // Inside Last-3-Minutes zone: update Matrix Heatmap and convene 20-agent debate every 15s (or immediately on gate open)
      if (clock.sniperGateOpen) {
        const lockedStakeUsd = this.getOperatorFixedStakeUsd();
        const specs = buildLast3MinutesMatrixSpecs({
          symbol: this.symbol,
          clock,
          metrics: this.latestMetrics,
        });
        const ranked = this.learningEngine.evaluateAndRankMatrix({
          specs,
          metrics: this.latestMetrics,
          stakeUsd: lockedStakeUsd,
        });
        this.heatmapCells = buildMatrixHeatmapCells(ranked);

        const dueForDebate = this.currentElapsedSec - this.lastDebateElapsedSec >= 15;
        if (dueForDebate && ranked.length > 0) {
          this.lastDebateElapsedSec = this.currentElapsedSec;
          const candidate = ranked[0];
          const derivStatus = this.activeSessionClient?.getStatus() ?? null;
          const openContracts = this.activeSessionClient?.getOpenContracts() ?? [];

          const consensus = await conveneSyndicateDebate(
            {
              clock,
              metrics: this.latestMetrics,
              candidate,
              allRankedCells: ranked,
              collector: this.collector,
              learningEngine: this.learningEngine,
              derivStatus,
              openContracts,
              requireAuthorizedAccountForTrade: this.executionMode === 'LIVE_DERIV',
              fixedStakeUsd: lockedStakeUsd,
            },
            { useLlm: this.useLlm },
          );
          this.lastConsensus = consensus;
          this.lastAgentVotesForWindow = consensus.votes.map((v) => v.survivalEstimate);

          // Log concise debate highlights to War Room transcript
          if (consensus.verdict === 'ABORT_VETO') {
            this.pushMessage(
              'Agent 20 — Supreme Consensus Arbiter',
              'DEBATE',
              'warning',
              `ABORT_VETO at t=${this.currentElapsedSec}s (${candidate.cellKey}): ${consensus.hardVetoes[0]?.reason ?? 'Hard veto triggered.'}`,
            );
          } else if (consensus.verdict === 'EXECUTE_NOTOUCH') {
            this.pushMessage(
              'Agent 20 — Supreme Consensus Arbiter',
              'DEBATE',
              'positive',
              `EXECUTE_NOTOUCH consensus at t=${this.currentElapsedSec}s (${(consensus.weightedSurvivalProb * 100).toFixed(1)}% survival, EV +$${candidate.expectedValue.toFixed(2)}). ${consensus.llmSynthesis ? consensus.llmSynthesis.summary : ''}`,
            );

            if (!this.activePosition && this.tradesInCurrentWindow < 1) {
              await this.openNotouchTrade(candidate, consensus);
            }
          }
        }
      }

      // Window close at t >= 300s: settle any remaining open trade & run CHIMERA-NT counterfactual autopsy
      if (this.currentElapsedSec >= 300) {
        await this.closeWindowAndRunAutopsy();
      }

      const snapshot = this.getSnapshot();
      this.emit('warroom:state', snapshot);
      return snapshot;
    } finally {
      this.stepping = false;
    }
  }

  private async openNotouchTrade(
    candidate: MatrixCellEvaluation,
    _consensus: ArbiterConsensusResult,
  ): Promise<void> {
    // HARD OPERATOR STAKE LOCK:
    // Always enforce the operator's fixed stake directly from operator config.
    // Any recommendedStakeUsd / kellyStakeUsd / LLM output from AI agents is completely ignored.
    const lockedStakeUsd = this.getOperatorFixedStakeUsd();
    let stakeUsd = lockedStakeUsd;
    const metrics = this.latestMetrics!;
    const entryElapsedSec = this.currentElapsedSec;
    let actualDurationSec = candidate.durationSec;
    let actualDurationSpec = `${candidate.durationValue}${candidate.durationUnit}`;
    let actualBarrierOffset = candidate.barrierOffset;

    let contractId = this.contractSeq++;
    let actualPayout = Math.round((stakeUsd * (candidate.estimatedPayout / Math.max(candidate.askPrice, 1e-6))) * 100) / 100;
    let actualEntrySpot = metrics.currentSpot;
    let modeUsed: WarRoomExecutionMode = 'PAPER_SANDBOX';
    let liveDateExpiry: number | undefined;

    if (this.executionMode === 'LIVE_DERIV') {
      if (!this.activeSessionClient || !this.activeSessionClient.getStatus().authorized) {
        throw new Error('Live Deriv execution mode requires an authorized Deriv session. Please sign in with Deriv or PAT token on the OAuth & Sync tab first.');
      }
      try {
        const quote = await this.activeSessionClient.getNotouchProposal({
          symbol: candidate.symbol,
          barrier: candidate.barrierOffset,
          duration: candidate.durationValue,
          durationUnit: candidate.durationUnit,
          amount: lockedStakeUsd,
          basis: 'stake',
        });
        const hardMaxStakeCap = Math.round(lockedStakeUsd * 1.02 * 100) / 100;
        if (quote.askPrice > hardMaxStakeCap) {
          throw new Error(
            `Fixed Stake Lock Guard: broker quote askPrice ($${quote.askPrice.toFixed(2)}) exceeds operator locked fixed stake ($${lockedStakeUsd.toFixed(2)}). Order aborted.`,
          );
        }
        const maxBuyPrice = Math.min(Math.round(quote.askPrice * 1.02 * 100) / 100, hardMaxStakeCap);
        const bought = await this.activeSessionClient.buyNotouchContract(quote.id, maxBuyPrice);
        contractId = bought.contractId;
        stakeUsd = Math.round(bought.buyPrice * 100) / 100;
        actualPayout = Math.round(bought.payout * 100) / 100;
        actualEntrySpot = quote.spot || metrics.currentSpot;
        actualBarrierOffset = quote.barrier || candidate.barrierOffset;
        actualDurationSpec = `${quote.duration}${quote.durationUnit}`;
        liveDateExpiry = quote.dateExpiry > 0 ? quote.dateExpiry : undefined;
        actualDurationSec =
          quote.durationUnit === 'm'
            ? quote.duration * 60
            : quote.durationUnit === 'h'
              ? quote.duration * 3600
              : quote.durationUnit === 's'
                ? quote.duration
                : candidate.durationSec;
        modeUsed = 'LIVE_DERIV';
      } catch (err) {
        throw new Error(`Live Deriv order execution failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    const expirySecInWindow = Math.min(300, entryElapsedSec + actualDurationSec);
    const parsedRelOffset = Number(actualBarrierOffset);
    const barrierNum =
      Number.isFinite(parsedRelOffset) && (actualBarrierOffset.startsWith('+') || actualBarrierOffset.startsWith('-'))
        ? actualEntrySpot + parsedRelOffset
        : candidate.direction === 'UPPER'
          ? actualEntrySpot + Math.abs(candidate.barrierPrice - candidate.spot)
          : actualEntrySpot - Math.abs(candidate.spot - candidate.barrierPrice);

    const pos: WarRoomPosition = {
      contractId,
      windowId: this.currentWindowId,
      symbol: candidate.symbol,
      mode: modeUsed,
      cellKey: candidate.cellKey,
      direction: candidate.direction,
      barrierOffset: actualBarrierOffset,
      barrierPrice: Math.round(barrierNum * 10000) / 10000,
      entryElapsedSec,
      durationSec: actualDurationSec,
      expirySecInWindow,
      stakeUsd,
      fixedStakeLocked: true,
      payoutUsd: actualPayout,
      entrySpot: actualEntrySpot,
      currentSpot: actualEntrySpot,
      bidPrice: Math.round(stakeUsd * 0.96 * 100) / 100,
      maeDistance: Math.abs(barrierNum - actualEntrySpot),
      bestEntrySec: entryElapsedSec,
      status: 'OPEN',
      pnlUsd: 0,
      openedAt: Date.now(),
      source: 'WARROOM',
      dateExpiry: liveDateExpiry,
    };

    this.activePosition = pos;
    this.tradesInCurrentWindow += 1;

    if (pos.mode === 'LIVE_DERIV') {
      // Persist the OPEN live contract so a restarted process resumes tracking it until Deriv settles it.
      this.persistTrade(pos, `Opened live Deriv contract #${pos.contractId}; awaiting Deriv settlement.`);
    }

    this.collector.recordMatrixEvaluation({
      windowId: this.currentWindowId,
      symbol: candidate.symbol,
      elapsedSec: entryElapsedSec,
      cellKey: candidate.cellKey,
      archetype: candidate.archetype,
      barrier: actualBarrierOffset,
      durationSpec: actualDurationSpec,
      askPrice: stakeUsd,
      payout: actualPayout,
      fptProb: candidate.fptSurvivalProb,
      calibratedProb: candidate.calibratedSurvivalProb,
      ev: candidate.expectedValue,
      wasTraded: true,
    });

    this.pushMessage(
      'Agent 3 & Agent 15 — Execution Desk',
      'EXECUTION',
      'positive',
      `OPENED #${pos.contractId} (${modeUsed}): ${pos.symbol} ${pos.direction} ${pos.barrierOffset} (Barrier ${pos.barrierPrice.toFixed(2)}, ${actualDurationSpec}), Fixed Stake $${pos.stakeUsd.toFixed(2)} [LOCKED] -> Payout $${pos.payoutUsd.toFixed(2)}. Agent 16 Guardian armed.`,
    );
  }

  private async evaluateOpenPositionOnTick(spot: number, elapsedSec: number): Promise<void> {
    const pos = this.activePosition;
    if (!pos || pos.status !== 'OPEN') return;

    const isLive = pos.mode === 'LIVE_DERIV';
    let liveContract: DerivOpenContract | undefined;

    if (isLive) {
      // Live contracts: only Deriv decides the outcome. Its settlement (is_sold / status / profit) is read
      // from the proposal_open_contract stream, or re-queried directly when that stream may have been
      // missed (expiry passed, contract vanished from the mirror, or a Deriv 'sell' transaction was seen).
      const resolved = await this.resolveLiveContract(pos);
      liveContract = resolved.contract;

      if (this.settleFromResolved(pos, resolved)) {
        return;
      }
      if (!liveContract) {
        // No live telemetry at all (stream/bridge down): keep the contract OPEN rather than guess.
        return;
      }

      if (liveContract.currentSpot > 0) {
        pos.currentSpot = liveContract.currentSpot;
      }
      if (liveContract.bidPrice > 0) {
        pos.bidPrice = Math.round(liveContract.bidPrice * 100) / 100;
      }
      pos.pnlUsd = Math.round(liveContract.profit * 100) / 100;
      if (liveContract.dateExpiry > 0) {
        pos.dateExpiry = liveContract.dateExpiry;
      }
    }

    const effectiveSpot = liveContract && liveContract.currentSpot > 0 ? liveContract.currentSpot : spot;
    pos.currentSpot = effectiveSpot;
    const distToBarrier =
      pos.direction === 'UPPER' ? pos.barrierPrice - effectiveSpot : effectiveSpot - pos.barrierPrice;
    if (distToBarrier < pos.maeDistance) {
      pos.maeDistance = Math.max(0, Math.round(distToBarrier * 10000) / 10000);
    }

    // 1. Barrier touch breach — paper only. For live contracts settlement is Deriv's decision, never ours.
    if (!isLive && distToBarrier <= 0) {
      pos.status = 'LOST';
      pos.pnlUsd = Math.round(-pos.stakeUsd * 100) / 100;
      pos.bidPrice = 0;
      pos.closedAt = Date.now();
      this.finalizeClosedPosition(pos, 'Barrier touched intra-window before expiry.');
      return;
    }

    // 2. Expiry reached without touch -> WON — paper only. A live contract that is still running on
    //    Deriv stays OPEN (and is carried into the next window) until Deriv reports its settlement.
    if (!isLive && elapsedSec >= pos.expirySecInWindow) {
      pos.status = 'WON';
      pos.pnlUsd = Math.round((pos.payoutUsd - pos.stakeUsd) * 100) / 100;
      pos.bidPrice = pos.payoutUsd;
      pos.closedAt = Date.now();
      this.finalizeClosedPosition(pos, 'Contract expired untouched! Full payout captured.');
      return;
    }

    // 3. Mark-to-market live bid via FPT survival & evaluate Agent 16 Guardian
    const nowSec = Math.floor(Date.now() / 1000);
    const remainingSec = isLive
      ? Math.max(
          1,
          (liveContract?.dateExpiry || pos.dateExpiry || nowSec + Math.max(1, pos.expirySecInWindow - elapsedSec)) - nowSec,
        )
      : Math.max(1, pos.expirySecInWindow - elapsedSec);
    const prevTick = this.windowTicks.length >= 2 ? this.windowTicks[this.windowTicks.length - 2] : null;
    const velocity = prevTick
      ? (effectiveSpot - prevTick.quote) / Math.max(0.5, (elapsedSec - Math.max(0, elapsedSec - 2)))
      : 0;
    const sigma = Math.max(this.latestMetrics?.sigmaLast60s ?? effectiveSpot * 0.0002, effectiveSpot * 0.00008);

    const liveSurvival = computeFptSurvivalProbability({
      spot: effectiveSpot,
      barrierPrice: pos.barrierPrice,
      sigmaPerSqrtSec: sigma,
      remainingSeconds: remainingSec,
      driftPerSec: velocity,
    });

    if (!liveContract || liveContract.bidPrice <= 0) {
      // Resale price converges from stake toward payout as liveSurvival approaches 1 and remainingSec shrinks
      const timeProgress = 1 - remainingSec / Math.max(1, pos.durationSec);
      const fairBid = pos.payoutUsd * liveSurvival * (0.94 + 0.05 * timeProgress);
      pos.bidPrice = Math.round(Math.max(0.1, Math.min(pos.payoutUsd * 0.99, fairBid)) * 100) / 100;
      pos.pnlUsd = Math.round((pos.bidPrice - pos.stakeUsd) * 100) / 100;
    }

    const policy = this.learningEngine.getStateSnapshot().evolvedPolicy;
    const guardian = evaluateAgent16Guardian({
      contractId: pos.contractId,
      symbol: pos.symbol,
      direction: pos.direction,
      entrySpot: pos.entrySpot,
      currentSpot: effectiveSpot,
      barrierPrice: pos.barrierPrice,
      buyPrice: pos.stakeUsd,
      bidPrice: pos.bidPrice,
      payout: pos.payoutUsd,
      remainingSec,
      recentTickVelocity: velocity,
      sigmaPerSqrtSec: sigma,
      takeProfitResalePct: policy.takeProfitResalePct,
      rescueProximityRatio: policy.rescueProximityRatio,
    });
    pos.lastGuardianDecision = guardian;

    if (guardian.shouldSell) {
      let soldFor = pos.bidPrice;
      if (pos.mode === 'LIVE_DERIV') {
        if (liveContract && !liveContract.isValidToSell) {
          return;
        }
        if (!this.activeSessionClient?.getStatus().authorized) {
          return;
        }
        try {
          const sold = await this.activeSessionClient.sellContractEarly(pos.contractId, 0);
          soldFor = sold.soldFor;
        } catch {
          // Do not falsely close an open live Deriv contract if early resale was rejected
          return;
        }
      }

      pos.bidPrice = soldFor;
      pos.pnlUsd = Math.round((soldFor - pos.stakeUsd) * 100) / 100;
      pos.status =
        guardian.action === 'SELL_EARLY_PROFIT' ? 'EARLY_SELL_PROFIT' : 'EARLY_SELL_RESCUE';
      pos.closedAt = Date.now();
      this.finalizeClosedPosition(pos, guardian.reason);
    }
  }

  private finalizeClosedPosition(pos: WarRoomPosition, summary: string): void {
    // Persist first: the dashboard's P&L / W-L / closed-trade table are derived from this ledger row.
    this.persistTrade(pos, summary);
    this.activePosition = null;

    this.pushMessage(
      'Agent 16 — Live Contract Guardian',
      'GUARDIAN',
      pos.pnlUsd >= 0 ? 'positive' : 'warning',
      `CLOSED #${pos.contractId} [${pos.status}] P&L ${pos.pnlUsd >= 0 ? '+' : ''}$${pos.pnlUsd.toFixed(2)} — ${summary}`,
    );
  }

  /** Looks up the tracked live contract in Deriv's mirror, re-querying Deriv directly when settlement may have been missed. */
  private async resolveLiveContract(
    pos: WarRoomPosition,
    options: { force?: boolean } = {},
  ): Promise<LiveContractResolution> {
    const client = this.activeSessionClient;
    if (!client) return {};
    let contract = client.getOpenContracts().find((c) => c.contractId === pos.contractId);
    const sellTx = client
      .getRecentTransactions()
      .find((t) => t.action === 'sell' && t.contractId === pos.contractId);
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    const expirySec = contract?.dateExpiry || pos.dateExpiry || 0;
    const expired = expirySec > 0 && nowSec >= expirySec + 1;
    const needsQuery = !contract || (!contract.isSold && (expired || Boolean(sellTx)));
    // At most one direct settlement lookup per second (steps are >= 0.9s apart, so <= 1 per step).
    const throttleOk = options.force || nowMs - this.lastSettlementQueryAt >= 1000;
    if (needsQuery && throttleOk && client.supportsDirectRequests()) {
      this.lastSettlementQueryAt = nowMs;
      contract = (await client.getContractSettlement(pos.contractId).catch(() => null)) ?? contract;
    }
    return { contract, sellTx };
  }

  /**
   * Closes a tracked live position using Deriv's own settlement data (proposal_open_contract or the
   * Deriv 'sell' transaction). Returns false while Deriv still reports the contract as running.
   */
  private settleFromResolved(pos: WarRoomPosition, resolved: LiveContractResolution): boolean {
    const live = resolved.contract;
    if (live?.isSold) {
      this.settleLivePosition(pos, {
        profit: live.profit,
        status: live.status,
        exitSpot: live.currentSpot,
        bidPrice: live.bidPrice,
        source: `Deriv settled live contract #${pos.contractId} (${live.status || 'settled'})`,
      });
      return true;
    }
    if (!live && resolved.sellTx) {
      // Deriv credited the sale (transaction stream) but the contract itself is not retrievable:
      // the credited amount is Deriv's own settlement figure, so record exactly that.
      const credited = Math.round(resolved.sellTx.amount * 100) / 100;
      this.settleLivePosition(pos, {
        profit: credited - pos.stakeUsd,
        status: credited >= pos.stakeUsd ? 'won' : 'lost',
        exitSpot: pos.currentSpot,
        bidPrice: credited,
        source: `Deriv sell transaction for #${pos.contractId} credited $${credited.toFixed(2)}`,
      });
      return true;
    }
    return false;
  }

  /** Applies Deriv's settlement figures (profit / status) to the tracked position and closes it. */
  private settleLivePosition(
    pos: WarRoomPosition,
    settlement: { profit: number; status: string; exitSpot?: number; bidPrice?: number; source: string },
  ): void {
    const profit = Math.round(settlement.profit * 100) / 100;
    const derivStatus = String(settlement.status || '').toLowerCase();
    pos.pnlUsd = profit;
    if (settlement.exitSpot && settlement.exitSpot > 0) {
      pos.currentSpot = settlement.exitSpot;
    }
    pos.bidPrice =
      settlement.bidPrice && settlement.bidPrice > 0
        ? Math.round(settlement.bidPrice * 100) / 100
        : Math.max(0, Math.round((pos.stakeUsd + profit) * 100) / 100);
    if (derivStatus === 'sold') {
      pos.status = profit >= 0 ? 'EARLY_SELL_PROFIT' : 'EARLY_SELL_RESCUE';
    } else if (derivStatus === 'lost' || profit < 0) {
      pos.status = 'LOST';
    } else {
      pos.status = 'WON';
    }
    pos.closedAt = Date.now();
    this.finalizeClosedPosition(
      pos,
      `${settlement.source}, P&L ${profit >= 0 ? '+' : ''}$${profit.toFixed(2)} — recorded from Deriv's settlement.`,
    );
  }

  private async closeWindowAndRunAutopsy(): Promise<void> {
    if (this.activePosition && this.activePosition.status === 'OPEN') {
      const pos = this.activePosition;
      if (pos.mode === 'LIVE_DERIV') {
        // Never assume an outcome for a real contract: confirm with Deriv, otherwise carry it over.
        if (!this.settleFromResolved(pos, await this.resolveLiveContract(pos, { force: true })) && this.activePosition === pos) {
          const expiryText = pos.dateExpiry ? new Date(pos.dateExpiry * 1000).toISOString() : 'expiry pending';
          this.persistTrade(pos, `Still running on Deriv at window close (expires ${expiryText}); awaiting Deriv settlement.`);
          this.pushMessage(
            'Agent 16 — Live Contract Guardian',
            'GUARDIAN',
            'warning',
            `Live Deriv contract #${pos.contractId} is still running on Deriv at window close (expires ${expiryText}). Carried into the next window — the ledger will record Deriv's settlement, never an assumed result.`,
          );
        }
      } else {
        pos.status = 'WON';
        pos.pnlUsd = Math.round((pos.payoutUsd - pos.stakeUsd) * 100) / 100;
        pos.closedAt = Date.now();
        this.finalizeClosedPosition(pos, 'Settled untouched at 300s window close.');
      }
    }

    const autopsy = this.learningEngine.processCompletedWindow({
      symbol: this.symbol,
      windowId: this.currentWindowId,
      ticks: this.windowTicks,
      tradedCount: this.tradesInCurrentWindow,
      agentVotesForWindow: this.lastAgentVotesForWindow,
      stakeUsd: this.operatorFixedStakeUsd,
    });
    this.lastAutopsy = autopsy;

    this.pushMessage(
      'Agent 17 & Agent 18 — Autopsy & CHIMERA-NT',
      'AUTOPSY',
      'info',
      autopsy.lesson.summaryText,
    );

    // Advance cleanly to next 5-minute window
    const nextWindowId = this.currentWindowId + appConfig.windowDoctrine.windowSeconds;
    this.resetWindowBuffer(nextWindowId, this.symbol);

    // Once per window: align the live ledger with Deriv's closed-contract history.
    if (this.executionMode === 'LIVE_DERIV') {
      await this.reconcileLedgerWithDeriv().catch(() => undefined);
    }
  }

  /** Builds a tracked position from Deriv's own open-contract telemetry (used when adopting a contract). */
  private positionFromDerivContract(live: DerivOpenContract, source: WarRoomPositionSource): WarRoomPosition {
    const entrySpot = live.entrySpot > 0 ? live.entrySpot : live.currentSpot;
    const barrierNum = Number(live.barrier);
    const hasBarrier = Number.isFinite(barrierNum) && live.barrier.trim() !== '';
    const direction: BarrierDirection = hasBarrier && barrierNum < entrySpot ? 'LOWER' : 'UPPER';
    const relOffset = hasBarrier && entrySpot > 0 ? barrierNum - entrySpot : 0;
    const barrierOffset = hasBarrier
      ? `${relOffset >= 0 ? '+' : ''}${Math.round(relOffset * 10000) / 10000}`
      : live.barrier;
    const windowSec = appConfig.windowDoctrine.windowSeconds;
    const startSec = live.dateStart > 0 ? live.dateStart : Math.floor(Date.now() / 1000);
    const windowId = Math.floor(startSec / windowSec) * windowSec;
    const entryElapsedSec = Math.max(0, Math.min(windowSec - 1, startSec - windowId));
    const durationSec = live.dateExpiry > 0 ? Math.max(1, live.dateExpiry - startSec) : 0;
    return {
      contractId: live.contractId,
      windowId,
      symbol: live.symbol || this.symbol,
      mode: 'LIVE_DERIV',
      cellKey: '',
      direction,
      barrierOffset,
      barrierPrice: hasBarrier ? barrierNum : entrySpot,
      entryElapsedSec,
      durationSec,
      expirySecInWindow: Math.min(windowSec, entryElapsedSec + durationSec),
      stakeUsd: Math.round(live.buyPrice * 100) / 100,
      fixedStakeLocked: true,
      payoutUsd: Math.round(live.payout * 100) / 100,
      entrySpot,
      currentSpot: live.currentSpot > 0 ? live.currentSpot : entrySpot,
      bidPrice: Math.round(live.bidPrice * 100) / 100,
      maeDistance: hasBarrier ? Math.abs(barrierNum - entrySpot) : 0,
      bestEntrySec: entryElapsedSec,
      status: 'OPEN',
      pnlUsd: Math.round(live.profit * 100) / 100,
      openedAt: startSec * 1000,
      source,
      dateExpiry: live.dateExpiry > 0 ? live.dateExpiry : undefined,
    };
  }

  /**
   * Adopts the account's open NOTOUCH contract that the council is not tracking (opened by a previous
   * process before a restart, via the Scanner, or manually on Deriv) so it is guarded and — crucially —
   * settled into the ledger with Deriv's real result instead of being invisible to the record.
   */
  private adoptOpenDerivContract(client: DerivOAuthAndWsClient): WarRoomPosition | null {
    if (this.activePosition) return null;
    const live = client
      .getOpenContracts()
      .filter((c) => !c.isSold && (!c.contractType || c.contractType.toUpperCase() === 'NOTOUCH'))
      .sort((a, b) => b.dateStart - a.dateStart)[0];
    if (!live) return null;

    const pos = this.positionFromDerivContract(live, 'DERIV_IMPORT');
    this.activePosition = pos;
    this.persistTrade(pos, `Adopted open Deriv NOTOUCH contract #${pos.contractId}; awaiting Deriv settlement.`);
    this.pushMessage(
      'Agent 15 — Capital & Risk Allocator',
      'EXECUTION',
      'info',
      `Tracking open Deriv NOTOUCH contract #${pos.contractId}: ${pos.symbol} ${pos.direction} ${pos.barrierOffset} (Barrier ${pos.barrierPrice.toFixed(2)}), stake $${pos.stakeUsd.toFixed(2)} -> payout $${pos.payoutUsd.toFixed(2)}. Agent 16 Guardian armed; new entries blocked until Deriv settles it.`,
    );
    return pos;
  }

  /** Converts a Deriv profit_table entry (optionally enriched by proposal_open_contract) into a ledger row. */
  private closedContractToRecord(
    c: DerivClosedContract,
    enriched: DerivOpenContract | null,
    accountLoginId: string,
    accountType: 'real' | 'demo',
  ): StoredTradeRecord & { source: 'DERIV_IMPORT' } {
    const purchaseSec = c.purchaseTime > 0 ? c.purchaseTime : c.sellTime || Math.floor(Date.now() / 1000);
    const sellSec = c.sellTime > 0 ? c.sellTime : purchaseSec;
    const windowSec = appConfig.windowDoctrine.windowSeconds;
    const windowId = Math.floor(purchaseSec / windowSec) * windowSec;
    const entryElapsedSec = Math.max(0, Math.min(windowSec - 1, purchaseSec - windowId));

    const barrierRaw = (enriched?.barrier || c.barrier || '').trim();
    const barrierNum = Number(barrierRaw);
    const hasBarrier = barrierRaw !== '' && Number.isFinite(barrierNum);
    const entrySpot = enriched?.entrySpot || c.entrySpot || 0;
    let direction: BarrierDirection = 'LOWER';
    let barrierOffset = barrierRaw;
    if (hasBarrier && /^[+-]/.test(barrierRaw)) {
      direction = barrierRaw.startsWith('-') ? 'LOWER' : 'UPPER';
    } else if (hasBarrier && entrySpot > 0) {
      const rel = barrierNum - entrySpot;
      direction = rel >= 0 ? 'UPPER' : 'LOWER';
      barrierOffset = `${rel >= 0 ? '+' : ''}${Math.round(rel * 10000) / 10000}`;
    }

    const profit = Math.round(c.profit * 100) / 100;
    const status = String(c.status || '').toLowerCase();
    const outcome: StoredTradeRecord['outcome'] =
      status === 'sold'
        ? profit >= 0
          ? 'EARLY_SELL_PROFIT'
          : 'EARLY_SELL_RESCUE'
        : status === 'lost' || profit < 0
          ? 'LOST'
          : 'WON';
    const stake = Math.round((enriched?.buyPrice || c.buyPrice) * 100) / 100;
    const payout = Math.round((enriched?.payout || c.payout) * 100) / 100;
    const startSec = enriched?.dateStart || purchaseSec;
    const endSec = enriched?.dateExpiry || c.dateExpiry || sellSec;
    const exitSpot = enriched?.currentSpot || c.exitSpot || entrySpot;

    return {
      contractId: c.contractId,
      windowId,
      symbol: c.symbol || enriched?.symbol || this.symbol,
      accountLoginId,
      accountType,
      barrier: barrierOffset,
      direction,
      entryElapsedSec,
      durationSpec: `${Math.max(0, endSec - startSec)}s`,
      stake,
      payout,
      entrySpot: entrySpot || exitSpot,
      exitSpot: exitSpot || entrySpot,
      outcome,
      pnl: profit,
      maeDistance: hasBarrier && entrySpot > 0 ? Math.abs(barrierNum - entrySpot) : 0,
      maeRatio: 0,
      bestEntrySec: entryElapsedSec,
      autopsySummary: `Imported from Deriv's settlement record: ${status || 'settled'}, stake $${stake.toFixed(2)}, payout $${payout.toFixed(2)}, profit ${profit >= 0 ? '+' : ''}$${profit.toFixed(2)}. ${c.longcode}`.trim(),
      createdAt: purchaseSec * 1000,
      closedAt: sellSec * 1000,
      source: 'DERIV_IMPORT',
    };
  }

  /**
   * Reconciles the trade ledger with Deriv's authoritative records for the attached session:
   *  1. refresh Deriv's open-contract mirror,
   *  2. settle the tracked live contract if Deriv reports it done,
   *  3. import settled NOTOUCH contracts from Deriv's profit_table (the Deriv "Closed" tab) within
   *     the configured lookback — exact profit/outcome, deduplicated by contract id,
   *  4. adopt an open contract the council is not tracking.
   * Safe to call repeatedly; never fabricates an outcome when Deriv has nothing to report.
   */
  public async reconcileLedgerWithDeriv(
    client: DerivOAuthAndWsClient | null = this.activeSessionClient,
  ): Promise<{ imported: number; adopted: number; settled: number }> {
    const result = { imported: 0, adopted: 0, settled: 0 };
    if (!client || !client.getStatus().authorized) return result;
    const status = client.getStatus();
    const accountLoginId = status.activeLoginId ?? 'DERIV';
    const accountType = status.activeAccountType ?? 'demo';

    // 1. Refresh the open-contract mirror (direct WebSocket only; the browser bridge pushes its own mirror).
    if (client.supportsDirectRequests()) {
      await client.syncOpenPositionsFromDeriv().catch(() => []);
    }

    // 2. Settle the tracked live contract if Deriv says it is done.
    const tracked = this.activePosition && this.activePosition.mode === 'LIVE_DERIV' ? this.activePosition : null;
    if (tracked && this.settleFromResolved(tracked, await this.resolveLiveContract(tracked, { force: true }))) {
      result.settled += 1;
    }

    // 3. Import Deriv's settled NOTOUCH contracts within the lookback window.
    const lookbackFromSec = Math.floor(Date.now() / 1000) - appConfig.deriv.ledgerLookbackHours * 3600;
    const closed: DerivClosedContract[] = client.supportsDirectRequests()
      ? await client.fetchClosedNotouchContracts({ limit: 100, dateFrom: lookbackFromSec }).catch(() => [])
      : client.getSettledContracts().filter((c) => c.sellTime >= lookbackFromSec);
    let enrichBudget = 25;
    for (const c of closed) {
      const trackedPos =
        this.activePosition && this.activePosition.contractId === c.contractId ? this.activePosition : null;
      if (trackedPos) {
        this.settleLivePosition(trackedPos, {
          profit: c.profit,
          status: c.status,
          exitSpot: c.exitSpot,
          source: `Deriv settled live contract #${c.contractId} (${c.status || 'settled'}, profit_table)`,
        });
        result.settled += 1;
        continue;
      }
      const existing = this.collector.getTrade(c.contractId);
      let enriched: DerivOpenContract | null = null;
      if (!existing && enrichBudget > 0 && client.supportsDirectRequests()) {
        enrichBudget -= 1;
        enriched = await client.getContractSettlement(c.contractId, { mirror: false }).catch(() => null);
      }
      this.collector.recordDerivSettledContract(this.closedContractToRecord(c, enriched, accountLoginId, accountType));
      if (!existing) result.imported += 1;
    }

    // 4. Adopt an open contract the council is not tracking (live mode only).
    if (this.executionMode === 'LIVE_DERIV' && this.adoptOpenDerivContract(client)) {
      result.adopted += 1;
    }

    if (result.imported > 0 || result.adopted > 0) {
      this.pushMessage(
        'Agent 19 — Infrastructure Auditor',
        'CHRONOMETRY',
        'info',
        `Deriv ledger reconciliation (${accountLoginId}): ${closed.length} settled NOTOUCH contract(s) in the last ${appConfig.deriv.ledgerLookbackHours}h — ${result.imported} newly imported, ${result.settled} settled, ${result.adopted > 0 ? `adopted open contract #${this.activePosition?.contractId ?? ''}` : 'no untracked open contract'}. Syndicate P&L / W-L now mirror Deriv.`,
      );
    }
    this.emit('warroom:state', this.getSnapshot());
    return result;
  }

  /**
   * Executes a complete 0 -> 300s 5-minute window cycle in deterministic steps,
   * ideal for interactive simulation & verification.
   */
  public async runFullWindowSimulation(options?: {
    symbol?: string;
    scenario?: WarRoomScenario;
    useLlm?: boolean;
    fixedStakeUsd?: number;
  }): Promise<WarRoomStateSnapshot> {
    if (
      options?.symbol ||
      options?.scenario ||
      typeof options?.useLlm === 'boolean' ||
      typeof options?.fixedStakeUsd === 'number'
    ) {
      this.configure({
        symbol: options.symbol,
        scenario: options.scenario,
        useLlm: options.useLlm,
        fixedStakeUsd: options.fixedStakeUsd,
      });
    }
    if (this.currentElapsedSec > 0) {
      this.resetWindowBuffer(this.currentWindowId + 300, this.symbol);
    }

    // Step through the 300s window in 15s increments
    for (let t = 0; t < 300; t += 15) {
      await this.stepCycle(15);
    }

    const snap = this.getSnapshot();
    this.emit('warroom:state', snap);
    return snap;
  }
}
