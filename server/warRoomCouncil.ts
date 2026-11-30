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
import type { SyndicateDataCollector } from './dataCollector.ts';
import {
  computeFptSurvivalProbability,
  computeNotouchExpectedValue,
  type DerivOAuthAndWsClient,
} from './derivOauthAndWs.ts';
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

  private latestMetrics: ReconMetrics | null = null;
  private activePosition: WarRoomPosition | null = null;
  private closedPositions: WarRoomPosition[] = [];
  private lastConsensus: ArbiterConsensusResult | null = null;
  private lastAutopsy: WindowAutopsyReport | null = null;
  private heatmapCells: MatrixHeatmapCell[] = [];
  private messages: WarRoomMessage[] = [];
  private lastDebateElapsedSec = -999;
  private lastAgentVotesForWindow: number[] | undefined;

  private cumulativePnlUsd = 0;
  private winsCount = 0;
  private lossesCount = 0;
  private earlyProfitSaves = 0;
  private earlyRescueSaves = 0;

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
    this.resetWindowBuffer(this.currentWindowId, this.symbol);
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
      closedPositions: this.closedPositions.slice(0, 20),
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
      cumulativePnlUsd: Math.round(this.cumulativePnlUsd * 100) / 100,
      winsCount: this.winsCount,
      lossesCount: this.lossesCount,
      earlyProfitSaves: this.earlyProfitSaves,
      earlyRescueSaves: this.earlyRescueSaves,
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
    };

    this.activePosition = pos;
    this.tradesInCurrentWindow += 1;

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

    const liveContract =
      pos.mode === 'LIVE_DERIV' && this.activeSessionClient
        ? this.activeSessionClient.getOpenContracts().find((c) => c.contractId === pos.contractId)
        : undefined;

    if (liveContract) {
      if (liveContract.currentSpot > 0) {
        pos.currentSpot = liveContract.currentSpot;
      }
      if (liveContract.bidPrice > 0) {
        pos.bidPrice = Math.round(liveContract.bidPrice * 100) / 100;
      }
      pos.pnlUsd = Math.round(liveContract.profit * 100) / 100;
      if (liveContract.isSold) {
        pos.status = liveContract.status === 'won' || liveContract.profit > 0 ? 'WON' : 'LOST';
        pos.closedAt = Date.now();
        this.finalizeClosedPosition(
          pos,
          `Deriv settled live contract #${pos.contractId} (${liveContract.status}, PnL $${pos.pnlUsd.toFixed(2)}).`,
        );
        return;
      }
    }

    const effectiveSpot = liveContract && liveContract.currentSpot > 0 ? liveContract.currentSpot : spot;
    pos.currentSpot = effectiveSpot;
    const distToBarrier =
      pos.direction === 'UPPER' ? pos.barrierPrice - effectiveSpot : effectiveSpot - pos.barrierPrice;
    if (distToBarrier < pos.maeDistance) {
      pos.maeDistance = Math.max(0, Math.round(distToBarrier * 10000) / 10000);
    }

    // 1. Check barrier touch breach (for live contracts, defer settlement to Deriv if live telemetry is active)
    if (distToBarrier <= 0 && !liveContract) {
      pos.status = 'LOST';
      pos.pnlUsd = Math.round(-pos.stakeUsd * 100) / 100;
      pos.bidPrice = 0;
      pos.closedAt = Date.now();
      this.finalizeClosedPosition(pos, 'Barrier touched intra-window before expiry.');
      return;
    }

    // 2. Check expiry reached without touch -> WON
    if (elapsedSec >= pos.expirySecInWindow && !liveContract) {
      pos.status = 'WON';
      pos.pnlUsd = Math.round((pos.payoutUsd - pos.stakeUsd) * 100) / 100;
      pos.bidPrice = pos.payoutUsd;
      pos.closedAt = Date.now();
      this.finalizeClosedPosition(pos, 'Contract expired untouched! Full payout captured.');
      return;
    }

    // 3. Mark-to-market live bid via FPT survival & evaluate Agent 16 Guardian
    const remainingSec = liveContract && liveContract.dateExpiry > 0
      ? Math.max(1, liveContract.dateExpiry - Math.floor(Date.now() / 1000))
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
    this.cumulativePnlUsd += pos.pnlUsd;
    if (pos.pnlUsd >= 0) this.winsCount += 1;
    else this.lossesCount += 1;

    if (pos.status === 'EARLY_SELL_PROFIT') this.earlyProfitSaves += 1;
    if (pos.status === 'EARLY_SELL_RESCUE') this.earlyRescueSaves += 1;

    const derivStatus = this.activeSessionClient?.getStatus();
    const initialDist = Math.max(Math.abs(pos.barrierPrice - pos.entrySpot), 1e-6);

    this.collector.recordTradeAutopsy({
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
      outcome:
        pos.status === 'OPEN'
          ? 'WON'
          : pos.status,
      pnl: pos.pnlUsd,
      maeDistance: pos.maeDistance,
      maeRatio: Math.round((1 - pos.maeDistance / initialDist) * 1000) / 1000,
      bestEntrySec: pos.bestEntrySec,
      autopsySummary: summary,
      createdAt: pos.openedAt,
      closedAt: pos.closedAt ?? Date.now(),
    });

    this.closedPositions = [pos, ...this.closedPositions].slice(0, 50);
    this.activePosition = null;

    this.pushMessage(
      'Agent 16 — Live Contract Guardian',
      'GUARDIAN',
      pos.pnlUsd >= 0 ? 'positive' : 'warning',
      `CLOSED #${pos.contractId} [${pos.status}] P&L ${pos.pnlUsd >= 0 ? '+' : ''}$${pos.pnlUsd.toFixed(2)} — ${summary}`,
    );
  }

  private async closeWindowAndRunAutopsy(): Promise<void> {
    if (this.activePosition && this.activePosition.status === 'OPEN') {
      const pos = this.activePosition;
      pos.status = 'WON';
      pos.pnlUsd = Math.round((pos.payoutUsd - pos.stakeUsd) * 100) / 100;
      pos.closedAt = Date.now();
      this.finalizeClosedPosition(pos, 'Settled untouched at 300s window close.');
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
