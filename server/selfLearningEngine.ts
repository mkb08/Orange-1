import { appConfig } from './config.ts';
import type {
  CounterfactualReplayRow,
  SyndicateDataCollector,
  WindowLessonRecord,
} from './dataCollector.ts';
import {
  computeFptSurvivalProbability,
  computeNotouchExpectedValue,
} from './derivOauthAndWs.ts';
import {
  buildLast3MinutesMatrixSpecs,
  computeReconMetrics,
  estimateSyntheticNotouchPayout,
  evaluateBaselineCell,
  extractCellFeatures,
  type BarrierDirection,
  type MatrixCellEvaluation,
  type MatrixCellSpec,
  type MatrixFeatureVector,
  type ReconMetrics,
  type TickPoint,
} from './windowClockAndMatrix.ts';

export interface BayesianBetaBucket {
  alpha: number;
  beta: number;
  samples: number;
  lastUpdatedAt: number;
}

export interface BanditArmState {
  // Diagonal LinUCB / Thompson ridge approximation for fast O(d) per-cell updates
  diagPrecision: number[];
  bVec: number[];
  pulls: number;
}

export interface SymbolicVetoRule {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  triggerCount: number;
  threshold: number;
}

export interface EpisodicLossMemory {
  windowId: number;
  symbol: string;
  direction: BarrierDirection;
  featureVec: number[];
  reason: string;
  maeDistance: number;
  timestamp: number;
}

export interface EvolvedExitPolicy {
  takeProfitResalePct: number;
  rescueProximityRatio: number;
  minEvMargin: number;
  generation: number;
  oosSharpeScore: number;
}

export interface ChimeraPersistedState {
  ftrlZ: number[];
  ftrlN: number[];
  ftrlUpdates: number;
  bayesianBuckets: Record<string, BayesianBetaBucket>;
  banditArms: Record<string, BanditArmState>;
  agentWeights: number[]; // length 20
  agentBrierEma: number[]; // length 20
  vetoRules: SymbolicVetoRule[];
  lossEpisodes: EpisodicLossMemory[];
  evolvedPolicy: EvolvedExitPolicy;
  windowsProcessed: number;
}

export interface WindowAutopsyReport {
  lesson: WindowLessonRecord;
  counterfactualRowsCount: number;
  survivedCount: number;
  touchedCount: number;
  topCounterfactualCells: Array<{
    cellKey: string;
    entrySec: number;
    barrier: string;
    direction: BarrierDirection;
    survived: boolean;
    maeDistance: number;
    simulatedEv: number;
  }>;
  evolutionRan: boolean;
}

const FEATURE_DIM = 10; // bias + 9 MatrixFeatureVector dimensions
const NUM_AGENTS = 20;

export function featureVectorToArray(f: MatrixFeatureVector): number[] {
  return [
    1.0,
    f.logitFpt,
    f.volCompressionRatio,
    f.absNormalizedDrift,
    f.driftAwayAlignment,
    f.kineticExhaustion,
    f.hurstCentered,
    f.tauNormalized,
    f.barrierSigmaDistance,
    f.sweepShieldScore,
  ];
}

export function sigmoid(z: number): number {
  const clamped = Math.min(30, Math.max(-30, z));
  return 1 / (1 + Math.exp(-clamped));
}

function defaultChimeraState(): ChimeraPersistedState {
  const initialWeights = Array.from({ length: NUM_AGENTS }, () => 1 / NUM_AGENTS);
  const initialBrier = Array.from({ length: NUM_AGENTS }, () => 0.15);
  const ftrlZ = Array.from({ length: FEATURE_DIM }, () => 0);

  return {
    ftrlZ,
    ftrlN: Array.from({ length: FEATURE_DIM }, () => 1.0),
    ftrlUpdates: 0,
    bayesianBuckets: {},
    banditArms: {},
    agentWeights: initialWeights,
    agentBrierEma: initialBrier,
    vetoRules: [
      {
        id: 'VETO_VOL_EXPANSION_SPIKE',
        name: 'Volatility Expansion Spike Shield',
        description: 'Blocks tight barriers when last-60s realized volatility expands > 1.75x Minute 0-2 volatility.',
        enabled: true,
        triggerCount: 0,
        threshold: 1.75,
      },
      {
        id: 'VETO_UNSWEPT_MAGNET_COLLISION',
        name: 'Un-Swept Liquidity Magnet Guard',
        description: 'Blocks placing UPPER/LOWER barrier directly ahead of an un-swept recon extreme with positive velocity toward it.',
        enabled: true,
        triggerCount: 0,
        threshold: 0.12,
      },
      {
        id: 'VETO_KINETIC_ACCELERATION_BREACH',
        name: 'Kinetic Acceleration Toward Barrier',
        description: 'Blocks entry when price accelerates strongly toward the selected barrier (driftAwayAlignment < 0 & |accel| > 1.5).',
        enabled: true,
        triggerCount: 0,
        threshold: 1.5,
      },
    ],
    lossEpisodes: [],
    evolvedPolicy: {
      takeProfitResalePct: 0.70,
      rescueProximityRatio: 0.25,
      minEvMargin: appConfig.windowDoctrine.minExpectedValueThreshold,
      generation: 1,
      oosSharpeScore: 0,
    },
    windowsProcessed: 0,
  };
}

export class ChimeraSelfLearningEngine {
  private readonly collector: SyndicateDataCollector;
  private state: ChimeraPersistedState;
  private initialised = false;
  private initPromise: Promise<void> | null = null;

  // FTRL hyperparameters
  private readonly ftrlAlpha = 0.08;
  private readonly ftrlBeta = 1.0;
  private readonly ftrlL1 = 0.01;
  private readonly ftrlL2 = 0.15;

  // Bayesian forgetting & Hedge rate
  private readonly bayesianDecay = 0.985;
  private readonly banditDecay = 0.97;
  private readonly hedgeEta = 0.25;
  private readonly minAgentWeight = 0.015;

  constructor(collector: SyndicateDataCollector) {
    this.collector = collector;
    // The persisted state is loaded asynchronously by init() (the ledger on Postgres is async);
    // until then the engine holds the default state so the constructor stays free of I/O.
    this.state = defaultChimeraState();
  }

  /** Loads the persisted CHIMERA state (`chimera_nt_v1`). Await before the first window is processed. */
  public init(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = this.collector
        .loadLearningState<ChimeraPersistedState>('chimera_nt_v1')
        .then((saved) => {
          if (saved) this.state = saved;
          this.initialised = true;
        })
        .catch((err) => {
          this.initPromise = null;
          throw err;
        });
    }
    return this.initPromise;
  }

  public getStateSnapshot(): ChimeraPersistedState {
    return JSON.parse(JSON.stringify(this.state)) as ChimeraPersistedState;
  }

  public persist(): void {
    if (!this.initialised) {
      // Never overwrite persisted learning with the default state because init() has not run yet.
      console.warn('[chimera] persist() skipped: engine not initialised (call and await init() first).');
      return;
    }
    this.collector.saveLearningState('chimera_nt_v1', this.state);
  }

  // ---- Method 6: Online FTRL-Proximal Calibrated Logistic Hazard Regression ----
  private computeFtrlWeights(): number[] {
    const w = Array.from({ length: FEATURE_DIM }, () => 0);
    for (let j = 0; j < FEATURE_DIM; j += 1) {
      const z = this.state.ftrlZ[j];
      if (Math.abs(z) <= this.ftrlL1) {
        w[j] = 0;
      } else {
        const sign = z < 0 ? -1 : 1;
        const denom =
          (this.ftrlBeta + Math.sqrt(this.state.ftrlN[j])) / this.ftrlAlpha + this.ftrlL2;
        w[j] = -(z - sign * this.ftrlL1) / denom;
      }
    }
    return w;
  }

  public predictCalibratedSurvival(
    _fptProb: number,
    features: MatrixFeatureVector,
  ): number {
    const w = this.computeFtrlWeights();
    const x = featureVectorToArray(features);
    let residualDot = 0;
    for (let j = 0; j < FEATURE_DIM; j += 1) {
      residualDot += w[j] * x[j];
    }
    // Physics-anchored residual calibration: logit(P_cal) = logit(P_FPT) + w_residual · x
    const clampedResidual = Math.min(2.5, Math.max(-2.5, residualDot));
    return Math.min(0.994, Math.max(0.05, sigmoid(features.logitFpt + clampedResidual)));
  }

  public updateFtrlHazard(
    features: MatrixFeatureVector,
    survived: boolean,
  ): void {
    const x = featureVectorToArray(features);
    const w = this.computeFtrlWeights();
    let residualDot = 0;
    for (let j = 0; j < FEATURE_DIM; j += 1) {
      residualDot += w[j] * x[j];
    }
    const p = sigmoid(features.logitFpt + Math.min(2.5, Math.max(-2.5, residualDot)));
    const y = survived ? 1.0 : 0.0;
    const grad = p - y;

    for (let j = 0; j < FEATURE_DIM; j += 1) {
      const g = grad * x[j];
      const nPrev = this.state.ftrlN[j];
      const nNew = nPrev + g * g;
      const sigma = (Math.sqrt(nNew) - Math.sqrt(nPrev)) / this.ftrlAlpha;
      this.state.ftrlZ[j] += g - sigma * w[j];
      this.state.ftrlN[j] = nNew;
    }
    this.state.ftrlUpdates += 1;
  }

  // ---- Method 2: Hierarchical Bayesian Beta-Binomial Priors ----
  private makeBucketKey(spec: MatrixCellSpec, metrics: ReconMetrics): string {
    const volRegime =
      metrics.volCompressionRatio < 0.85
        ? 'COMPRESS'
        : metrics.volCompressionRatio > 1.25
          ? 'EXPAND'
          : 'NORMAL';
    const tauBucket =
      spec.durationSec <= 60 ? 'TAU_60' : spec.durationSec <= 120 ? 'TAU_120' : 'TAU_180';
    return `${spec.symbol}:${spec.offsetTier}:${tauBucket}:${volRegime}`;
  }

  public getBayesianSurvivalFloor(
    spec: MatrixCellSpec,
    metrics: ReconMetrics,
    fptPrior: number,
  ): number {
    const bucketKey = this.makeBucketKey(spec, metrics);
    const bucket = this.state.bayesianBuckets[bucketKey];
    if (!bucket || bucket.samples < 2) {
      // Unobserved bucket: conservative shrink toward analytical FPT prior
      return Math.max(0.05, fptPrior - 0.03);
    }
    const mean = bucket.alpha / (bucket.alpha + bucket.beta);
    const variance =
      (bucket.alpha * bucket.beta) /
      ((bucket.alpha + bucket.beta) ** 2 * (bucket.alpha + bucket.beta + 1));
    // Lower 1-sigma credible floor for conservative EV & Kelly
    return Math.min(0.99, Math.max(0.05, mean - Math.sqrt(variance)));
  }

  public updateBayesianPrior(
    spec: MatrixCellSpec,
    metrics: ReconMetrics,
    survived: boolean,
    fptPrior: number,
  ): void {
    const bucketKey = this.makeBucketKey(spec, metrics);
    const existing = this.state.bayesianBuckets[bucketKey] ?? {
      alpha: Math.max(1, fptPrior * 6),
      beta: Math.max(1, (1 - fptPrior) * 6),
      samples: 0,
      lastUpdatedAt: Date.now(),
    };
    existing.alpha = existing.alpha * this.bayesianDecay + (survived ? 1 : 0);
    existing.beta = existing.beta * this.bayesianDecay + (survived ? 0 : 1);
    existing.samples += 1;
    existing.lastUpdatedAt = Date.now();
    this.state.bayesianBuckets[bucketKey] = existing;
  }

  // ---- Method 1: Sliding-Window Contextual Bandit (LinUCB / Thompson) ----
  public scoreMatrixCellWithBandit(
    cellKey: string,
    features: MatrixFeatureVector,
  ): number {
    const arm = this.state.banditArms[cellKey];
    const x = featureVectorToArray(features);
    if (!arm) {
      // Cold-start exploration bonus
      return 0.15;
    }
    let expectedReward = 0;
    let uncertainty = 0;
    for (let j = 0; j < FEATURE_DIM; j += 1) {
      const prec = Math.max(1e-3, arm.diagPrecision[j]);
      const thetaHat = arm.bVec[j] / prec;
      expectedReward += thetaHat * x[j];
      uncertainty += (x[j] * x[j]) / prec;
    }
    return expectedReward + 0.35 * Math.sqrt(uncertainty);
  }

  public updateBanditCell(
    cellKey: string,
    features: MatrixFeatureVector,
    normalizedReward: number,
  ): void {
    const x = featureVectorToArray(features);
    const arm = this.state.banditArms[cellKey] ?? {
      diagPrecision: Array.from({ length: FEATURE_DIM }, () => 1.0),
      bVec: Array.from({ length: FEATURE_DIM }, () => 0),
      pulls: 0,
    };

    for (let j = 0; j < FEATURE_DIM; j += 1) {
      arm.diagPrecision[j] = arm.diagPrecision[j] * this.banditDecay + x[j] * x[j];
      arm.bVec[j] = arm.bVec[j] * this.banditDecay + normalizedReward * x[j];
    }
    arm.pulls += 1;
    this.state.banditArms[cellKey] = arm;
  }

  // ---- Method 5: Episodic Loss Memory & Symbolic Veto Guard Evaluation ----
  public evaluateSymbolicVetoes(
    spec: MatrixCellSpec,
    metrics: ReconMetrics,
    features: MatrixFeatureVector,
  ): string[] {
    const reasons: string[] = [];

    const volRule = this.state.vetoRules.find((r) => r.id === 'VETO_VOL_EXPANSION_SPIKE');
    if (
      volRule?.enabled &&
      spec.offsetTier === 'TIGHT' &&
      metrics.volCompressionRatio > volRule.threshold
    ) {
      reasons.push(
        `VETO_VOL_EXPANSION_SPIKE: vol ratio ${metrics.volCompressionRatio.toFixed(2)} > ${volRule.threshold}`,
      );
      volRule.triggerCount += 1;
    }

    const magnetRule = this.state.vetoRules.find((r) => r.id === 'VETO_UNSWEPT_MAGNET_COLLISION');
    if (magnetRule?.enabled) {
      if (spec.direction === 'UPPER' && metrics.unSweptHighMagnet) {
        reasons.push('VETO_UNSWEPT_MAGNET_COLLISION: un-swept high liquidity magnet above spot.');
        magnetRule.triggerCount += 1;
      } else if (spec.direction === 'LOWER' && metrics.unSweptLowMagnet) {
        reasons.push('VETO_UNSWEPT_MAGNET_COLLISION: un-swept low liquidity magnet below spot.');
        magnetRule.triggerCount += 1;
      }
    }

    const accelRule = this.state.vetoRules.find((r) => r.id === 'VETO_KINETIC_ACCELERATION_BREACH');
    if (
      accelRule?.enabled &&
      features.driftAwayAlignment < 0 &&
      Math.abs(metrics.kineticAcceleration) > accelRule.threshold
    ) {
      reasons.push(
        `VETO_KINETIC_ACCELERATION_BREACH: kinetic acceleration ${metrics.kineticAcceleration.toFixed(2)} toward barrier.`,
      );
      accelRule.triggerCount += 1;
    }

    // Episodic cosine-similarity warning against recent loss clusters
    if (this.state.lossEpisodes.length >= 3) {
      const vec = featureVectorToArray(features);
      let highSimMatches = 0;
      for (const ep of this.state.lossEpisodes.slice(-20)) {
        if (ep.direction === spec.direction && cosineSimilarity(vec, ep.featureVec) > 0.96) {
          highSimMatches += 1;
        }
      }
      if (highSimMatches >= 2) {
        reasons.push(`EPISODIC_LOSS_CLUSTER: matched ${highSimMatches} prior barrier-touch loss episodes.`);
      }
    }

    return reasons;
  }

  // ---- Method 4: Dynamic Agent Credibility Meta-Learning (Discounted Hedge) ----
  public updateAgentCredibilityWeights(
    agentSurvivalEstimates: number[], // length 20
    realizedSurvived: boolean,
  ): number[] {
    const y = realizedSurvived ? 1.0 : 0.0;
    const n = Math.min(NUM_AGENTS, agentSurvivalEstimates.length);
    const updated = [...this.state.agentWeights];

    for (let i = 0; i < n; i += 1) {
      const p = Math.min(0.99, Math.max(0.01, agentSurvivalEstimates[i]));
      const brier = (p - y) ** 2;
      this.state.agentBrierEma[i] = 0.85 * this.state.agentBrierEma[i] + 0.15 * brier;
      updated[i] = updated[i] * Math.exp(-this.hedgeEta * brier);
    }

    const sum = updated.reduce((a, b) => a + b, 0) || 1;
    const floored = updated.map((w) => Math.max(this.minAgentWeight, w / sum));
    const finalSum = floored.reduce((a, b) => a + b, 0);
    this.state.agentWeights = floored.map((w) => Math.round((w / finalSum) * 10000) / 10000);
    return this.state.agentWeights;
  }

  // ---- Full Matrix Tensor Ranking ----
  public evaluateAndRankMatrix(params: {
    specs: MatrixCellSpec[];
    metrics: ReconMetrics;
    stakeUsd?: number;
    liveQuotesByBarrier?: Map<string, { askPrice: number; payout: number; spot: number }>;
  }): MatrixCellEvaluation[] {
    const {
      specs,
      metrics,
      stakeUsd = this.collector.getOperatorFixedStakeUsd(appConfig.windowDoctrine.fixedStakeUsd),
      liveQuotesByBarrier,
    } = params;

    const evaluations: MatrixCellEvaluation[] = specs.map((spec) => {
      const liveQuote = liveQuotesByBarrier?.get(spec.barrierOffset);
      const base = evaluateBaselineCell({ spec, metrics, stakeUsd, liveQuote });

      const bayesianFloorProb = this.getBayesianSurvivalFloor(spec, metrics, base.fptSurvivalProb);
      const calibratedSurvivalProb = this.predictCalibratedSurvival(
        base.fptSurvivalProb,
        base.features,
      );
      // Conservative blended probability: never exceed calibrated or fall dangerously blind
      const effectiveProb = Math.min(calibratedSurvivalProb, (calibratedSurvivalProb + bayesianFloorProb) * 0.5 + 0.02);
      const evCalc = computeNotouchExpectedValue({
        survivalProb: effectiveProb,
        askPrice: base.askPrice,
        payout: base.estimatedPayout,
      });

      const banditUcbScore = this.scoreMatrixCellWithBandit(spec.cellKey, base.features);
      const vetoReasons = this.evaluateSymbolicVetoes(spec, metrics, base.features);
      const vetoed = vetoReasons.length > 0;

      const compositeScore = vetoed
        ? -999
        : evCalc.evRatio * 100 + banditUcbScore * 15 + (effectiveProb - base.breakEvenSurvivalProb) * 40;

      return {
        ...base,
        bayesianFloorProb,
        calibratedSurvivalProb: effectiveProb,
        expectedValue: evCalc.expectedValue,
        evRatio: evCalc.evRatio,
        banditUcbScore,
        compositeScore,
        vetoed,
        vetoReasons,
      };
    });

    evaluations.sort((a, b) => b.compositeScore - a.compositeScore);
    return evaluations;
  }

  // ---- Method 3 + 7: Counterfactual Full-Matrix Shadow Replay & Window Autopsy ----
  public processCompletedWindow(params: {
    symbol: string;
    windowId: number;
    ticks: TickPoint[];
    tradedCount?: number;
    agentVotesForWindow?: number[];
    stakeUsd?: number;
  }): WindowAutopsyReport {
    const { symbol, windowId, ticks, tradedCount = 0, agentVotesForWindow, stakeUsd } = params;
    const sorted = [...ticks].sort((a, b) => a.epochMs - b.epochMs);
    if (sorted.length < 4) {
      throw new Error(`Insufficient ticks (${sorted.length}) for counterfactual replay on ${symbol} window ${windowId}.`);
    }

    const windowStartMs = windowId * 1000;
    const reconCutoffMs = windowStartMs + appConfig.windowDoctrine.reconPhaseEndSeconds * 1000;
    const reconTicks = sorted.filter((t) => t.epochMs <= reconCutoffMs);
    const metrics = computeReconMetrics(
      symbol,
      windowId,
      reconTicks.length >= 2 ? reconTicks : sorted.slice(0, Math.max(2, Math.floor(sorted.length * 0.4))),
      reconCutoffMs,
    );

    let finalHigh = -Infinity;
    let finalLow = Infinity;
    for (const t of sorted) {
      if (t.quote > finalHigh) finalHigh = t.quote;
      if (t.quote < finalLow) finalLow = t.quote;
    }
    const closeSpot = sorted[sorted.length - 1].quote;
    const regimeLabel =
      metrics.volCompressionRatio < 0.85
        ? 'VOL_COMPRESSION'
        : metrics.volCompressionRatio > 1.25
          ? 'VOL_EXPANSION'
          : metrics.hurstExponent > 0.56
            ? 'TRENDING_DRIFT'
            : 'RANGE_EQUILIBRIUM';

    this.collector.upsertCompletedWindow({
      metrics,
      finalHigh,
      finalLow,
      closeSpot,
      finalSigma: metrics.sigmaLast60s,
      regimeLabel,
    });

    // Test every candidate entry second across the Last-3-Minutes zone (every 15s stride to cover Early/Mid/Ultra cleanly)
    const entrySeconds = [120, 135, 150, 165, 180, 195, 210, 225, 240, 255, 270, 285];
    const cfRows: CounterfactualReplayRow[] = [];
    const stake =
      stakeUsd ?? this.collector.getOperatorFixedStakeUsd(appConfig.windowDoctrine.fixedStakeUsd);

    let survivedCount = 0;
    let touchedCount = 0;

    for (const entrySec of entrySeconds) {
      const entryEpochMs = windowStartMs + entrySec * 1000;
      const entryTick =
        sorted.find((t) => t.epochMs >= entryEpochMs) ?? sorted[sorted.length - 1];
      const historyUpToEntry = sorted.filter((t) => t.epochMs <= entryTick.epochMs);
      if (historyUpToEntry.length < 2) continue;

      const entryMetrics = computeReconMetrics(symbol, windowId, historyUpToEntry, entryTick.epochMs);
      const clockAtEntry = {
        windowId,
        windowStartMs,
        windowCloseMs: windowStartMs + 300_000,
        nowMs: entryTick.epochMs,
        elapsedSec: entrySec,
        remainingSec: Math.max(15, 300 - entrySec),
        phase: (entrySec < 180
          ? 'EARLY_LAST_3M'
          : entrySec < 240
            ? 'MID_LAST_3M'
            : 'ULTRA_THETA_CRUSH') as 'EARLY_LAST_3M' | 'MID_LAST_3M' | 'ULTRA_THETA_CRUSH',
        sniperGateOpen: true,
        progressPct: (entrySec / 300) * 100,
      };

      const specs = buildLast3MinutesMatrixSpecs({
        symbol,
        clock: clockAtEntry,
        metrics: entryMetrics,
        stakeUsd: stake,
      }).filter((s) => s.exitPolicyId === 'BALANCED_70');

      for (const spec of specs) {
        const expiryMs = Math.min(
          windowStartMs + 300_000,
          entryTick.epochMs + spec.durationSec * 1000,
        );
        const pathTicks = sorted.filter(
          (t) => t.epochMs > entryTick.epochMs && t.epochMs <= expiryMs,
        );
        if (pathTicks.length === 0) continue;

        let touched = false;
        let minDistance = Infinity;
        let optimalExitSec = Math.min(300, Math.floor((expiryMs - windowStartMs) / 1000));

        for (const pt of pathTicks) {
          const dist =
            spec.direction === 'UPPER'
              ? spec.barrierPrice - pt.quote
              : pt.quote - spec.barrierPrice;
          if (dist < minDistance) {
            minDistance = dist;
          }
          if (dist <= 0) {
            touched = true;
            break;
          }
        }

        const survived = !touched;
        if (survived) survivedCount += 1;
        else touchedCount += 1;

        const sigma = Math.max(entryMetrics.sigmaLast60s, entryTick.quote * 0.00015, 1e-6);
        const fptProb = computeFptSurvivalProbability({
          spot: entryTick.quote,
          barrierPrice: spec.barrierPrice,
          sigmaPerSqrtSec: sigma,
          remainingSeconds: spec.durationSec,
          driftPerSec: entryMetrics.driftPerSec,
        });
        const quote = estimateSyntheticNotouchPayout({ fptSurvivalProb: fptProb, stake });
        const realizedPnl = survived ? quote.netProfit : -stake;

        const features = extractCellFeatures(spec, entryMetrics, fptProb);
        this.updateFtrlHazard(features, survived);
        this.updateBayesianPrior(spec, entryMetrics, survived, fptProb);
        this.updateBanditCell(spec.cellKey, features, realizedPnl / stake);

        if (!survived && this.state.lossEpisodes.length < 200) {
          this.state.lossEpisodes.push({
            windowId,
            symbol,
            direction: spec.direction,
            featureVec: featureVectorToArray(features),
            reason: `Counterfactual touch at ${spec.barrierOffset} (entry ${entrySec}s, regime ${regimeLabel})`,
            maeDistance: Math.max(0, minDistance),
            timestamp: Date.now(),
          });
        }

        cfRows.push({
          windowId,
          symbol,
          cellKey: spec.cellKey,
          entrySec,
          barrier: spec.barrierOffset,
          direction: spec.direction,
          durationSec: spec.durationSec,
          survived,
          maeDistance: Math.round(Math.max(0, minDistance) * 10000) / 10000,
          simulatedEv: Math.round(realizedPnl * 100) / 100,
          optimalExitSec,
        });
      }
    }

    this.collector.insertCounterfactualReplays(cfRows);

    const totalCf = cfRows.length;
    const cfWinRate = totalCf > 0 ? survivedCount / totalCf : 0;
    const sortedBest = [...cfRows].sort((a, b) => {
      if (a.survived !== b.survived) return a.survived ? -1 : 1;
      return b.simulatedEv - a.simulatedEv;
    });
    const bestCell = sortedBest[0];

    if (agentVotesForWindow && agentVotesForWindow.length === NUM_AGENTS) {
      this.updateAgentCredibilityWeights(agentVotesForWindow, cfWinRate >= 0.5);
    }

    this.state.windowsProcessed += 1;
    let evolutionRan = false;
    if (this.state.windowsProcessed % 25 === 0) {
      evolutionRan = this.runWalkForwardEvolutionIfDue();
    }

    const summaryText =
      `Window ${windowId} (${symbol}, ${regimeLabel}): Evaluated ${totalCf} Last-3-Min counterfactual cells ` +
      `(${(cfWinRate * 100).toFixed(1)}% survival). Best entry at t=${bestCell?.entrySec ?? 180}s ` +
      `(${bestCell?.barrier ?? 'N/A'}, EV=${bestCell?.simulatedEv.toFixed(2) ?? '0.00'}, MAE=${bestCell?.maeDistance.toFixed(2) ?? '0.00'}). ` +
      `Updated FTRL hazard (${this.state.ftrlUpdates} steps), Bayesian priors, LinUCB bandits, and loss memory.`;

    const lesson: WindowLessonRecord = {
      windowId,
      symbol,
      tradedCount,
      counterfactualCells: totalCf,
      counterfactualWinRate: Math.round(cfWinRate * 10000) / 10000,
      bestCellKey: bestCell?.cellKey ?? 'NONE',
      bestEntrySec: bestCell?.entrySec ?? 180,
      summaryText,
      ruleUpdatesJson: JSON.stringify({
        ftrlUpdates: this.state.ftrlUpdates,
        bayesianBucketCount: Object.keys(this.state.bayesianBuckets).length,
        banditArmCount: Object.keys(this.state.banditArms).length,
        evolutionRan,
      }),
      createdAt: Date.now(),
    };

    this.collector.saveWindowLesson(lesson);
    this.persist();

    return {
      lesson,
      counterfactualRowsCount: totalCf,
      survivedCount,
      touchedCount,
      topCounterfactualCells: sortedBest.slice(0, 8).map((r) => ({
        cellKey: r.cellKey,
        entrySec: r.entrySec,
        barrier: r.barrier,
        direction: r.direction,
        survived: r.survived,
        maeDistance: r.maeDistance,
        simulatedEv: r.simulatedEv,
      })),
      evolutionRan,
    };
  }

  // ---- Method 7: Constrained Walk-Forward Evolutionary Threshold Optimizer ----
  public runWalkForwardEvolutionIfDue(): boolean {
    const matches = this.collector.queryHistoricalMatrixMatches(undefined, 100);
    if (matches.length < 10) return false;

    const current = this.state.evolvedPolicy;
    const candidates: Array<Pick<EvolvedExitPolicy, 'takeProfitResalePct' | 'rescueProximityRatio' | 'minEvMargin'>> = [
      { takeProfitResalePct: 0.62, rescueProximityRatio: 0.30, minEvMargin: 0.025 },
      { takeProfitResalePct: 0.70, rescueProximityRatio: 0.25, minEvMargin: 0.020 },
      { takeProfitResalePct: 0.78, rescueProximityRatio: 0.20, minEvMargin: 0.030 },
    ];

    let bestCandidate = current;
    let bestScore = current.oosSharpeScore;

    for (const cand of candidates) {
      const filtered = matches.filter((m) => m.avgSimulatedEv >= cand.minEvMargin * 10);
      if (filtered.length < 5) continue;
      const meanEv = filtered.reduce((a, b) => a + b.avgSimulatedEv, 0) / filtered.length;
      const variance =
        filtered.reduce((a, b) => a + (b.avgSimulatedEv - meanEv) ** 2, 0) / filtered.length;
      const sharpe = meanEv / Math.max(0.1, Math.sqrt(variance));
      if (sharpe > bestScore) {
        bestScore = sharpe;
        bestCandidate = {
          ...cand,
          generation: current.generation + 1,
          oosSharpeScore: Math.round(sharpe * 1000) / 1000,
        };
      }
    }

    if (bestCandidate.generation > current.generation) {
      this.state.evolvedPolicy = bestCandidate;
      return true;
    }
    return false;
  }
}

function cosineSimilarity(a: number[], b: number[]): number {
  const len = Math.min(a.length, b.length);
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i += 1) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA <= 1e-12 || normB <= 1e-12) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}
