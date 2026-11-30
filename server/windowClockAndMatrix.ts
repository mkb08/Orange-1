import { appConfig, sanitizeFixedStakeUsd } from './config.ts';
import {
  computeFptSurvivalProbability,
  computeNotouchExpectedValue,
} from './derivOauthAndWs.ts';

export type WindowPhase =
  | 'RECONNAISSANCE'
  | 'EARLY_LAST_3M'
  | 'MID_LAST_3M'
  | 'ULTRA_THETA_CRUSH'
  | 'WINDOW_SETTLING';

export type TacticalArchetype =
  | 'POST_SWEEP_EXHAUSTION_SHIELD'
  | 'UNILATERAL_DRIFT_AWAY_SHIELD'
  | 'THETA_CRUSH_VOL_COMPRESSION'
  | 'BALANCED_SURVIVAL';

export type DurationMode = 'WINDOW_ALIGNED' | 'ROLLING_SHORT';
export type BarrierDirection = 'UPPER' | 'LOWER';

export interface TickPoint {
  epochMs: number;
  quote: number;
}

export interface WindowClockState {
  windowId: number;
  windowStartMs: number;
  windowCloseMs: number;
  nowMs: number;
  elapsedSec: number;
  remainingSec: number;
  phase: WindowPhase;
  sniperGateOpen: boolean;
  progressPct: number;
}

export interface ReconMetrics {
  symbol: string;
  windowId: number;
  tickCount: number;
  openSpot: number;
  currentSpot: number;
  reconHigh: number;
  reconLow: number;
  reconRange: number;
  reconRangePct: number;
  sigmaFirst120s: number;
  sigmaLast60s: number;
  volCompressionRatio: number; // sigmaLast60s / sigmaFirst120s
  tickVelocityPerSec: number;
  kineticAcceleration: number; // d2S/dt2 normalized
  driftPerSec: number;
  hurstExponent: number;
  sweptHighDistRatio: number; // (reconHigh - currentSpot) / max(reconRange, eps)
  sweptLowDistRatio: number;  // (currentSpot - reconLow) / max(reconRange, eps)
  unSweptHighMagnet: boolean;
  unSweptLowMagnet: boolean;
}

export interface MatrixCellSpec {
  cellKey: string;
  symbol: string;
  subWindow: 'EARLY_LAST_3M' | 'MID_LAST_3M' | 'ULTRA_THETA_CRUSH';
  elapsedSec: number;
  durationMode: DurationMode;
  durationSec: number;
  durationUnit: 's' | 'm';
  durationValue: number;
  direction: BarrierDirection;
  offsetTier: 'TIGHT' | 'MEDIUM' | 'WIDE';
  barrierOffset: string;
  barrierPrice: number;
  exitPolicyId: 'SCALP_55' | 'BALANCED_70' | 'HOLD_82';
  takeProfitResalePct: number;
  rescueProximityRatio: number;
}

export interface MatrixFeatureVector {
  logitFpt: number;
  volCompressionRatio: number;
  absNormalizedDrift: number;
  driftAwayAlignment: number; // +1 drifting away from barrier, -1 drifting toward barrier
  kineticExhaustion: number;
  hurstCentered: number;      // H - 0.5
  tauNormalized: number;      // remainingSec / 180
  barrierSigmaDistance: number;
  sweepShieldScore: number;
}

export interface MatrixCellEvaluation extends MatrixCellSpec {
  archetype: TacticalArchetype;
  spot: number;
  askPrice: number;
  estimatedPayout: number;
  estimatedNetProfit: number;
  breakEvenSurvivalProb: number;
  fptSurvivalProb: number;
  bayesianFloorProb: number;
  calibratedSurvivalProb: number;
  expectedValue: number;
  evRatio: number;
  banditUcbScore: number;
  compositeScore: number;
  kellyStakeUsd: number;
  fixedStakeLocked: true;
  vetoed: boolean;
  vetoReasons: string[];
  features: MatrixFeatureVector;
}

export function getWindowClockState(nowMs: number = Date.now()): WindowClockState {
  const windowSec = appConfig.windowDoctrine.windowSeconds;
  const nowSec = Math.floor(nowMs / 1000);
  const windowId = Math.floor(nowSec / windowSec) * windowSec;
  const elapsedSec = Math.max(0, nowSec - windowId);
  const remainingSec = Math.max(0, windowSec - elapsedSec);

  let phase: WindowPhase = 'RECONNAISSANCE';
  if (elapsedSec < appConfig.windowDoctrine.reconPhaseEndSeconds) {
    phase = 'RECONNAISSANCE';
  } else if (elapsedSec < 180) {
    phase = 'EARLY_LAST_3M';
  } else if (elapsedSec < 240) {
    phase = 'MID_LAST_3M';
  } else if (elapsedSec <= appConfig.windowDoctrine.lastEntryCutoffSeconds) {
    phase = 'ULTRA_THETA_CRUSH';
  } else {
    phase = 'WINDOW_SETTLING';
  }

  return {
    windowId,
    windowStartMs: windowId * 1000,
    windowCloseMs: (windowId + windowSec) * 1000,
    nowMs,
    elapsedSec,
    remainingSec,
    phase,
    sniperGateOpen:
      elapsedSec >= appConfig.windowDoctrine.sniperPhaseStartSeconds &&
      elapsedSec <= appConfig.windowDoctrine.lastEntryCutoffSeconds,
    progressPct: Math.min(100, Math.round((elapsedSec / windowSec) * 1000) / 10),
  };
}

/**
 * Multi-lag structure-function Hurst Exponent estimator over log-prices.
 * H < 0.5 indicates mean-reversion (supports Post-Sweep Exhaustion),
 * H > 0.5 indicates persistent directional drift (supports Drift-Away Shield).
 */
export function computeHurstExponent(prices: number[]): number {
  if (prices.length < 16) return 0.5;
  const logPrices = prices.filter((p) => p > 0).map((p) => Math.log(p));
  if (logPrices.length < 16) return 0.5;

  const lags = [1, 2, 4, 8, 16].filter((q) => q < Math.floor(logPrices.length / 2));
  if (lags.length < 2) return 0.5;

  const logQ: number[] = [];
  const logF: number[] = [];

  for (const q of lags) {
    let sqSum = 0;
    let count = 0;
    for (let i = 0; i + q < logPrices.length; i += 1) {
      const diff = logPrices[i + q] - logPrices[i];
      sqSum += diff * diff;
      count += 1;
    }
    if (count > 0) {
      const rms = Math.sqrt(sqSum / count);
      logQ.push(Math.log(q));
      logF.push(Math.log(Math.max(rms, 1e-12)));
    }
  }

  if (logQ.length < 2) return 0.5;
  const meanX = logQ.reduce((a, b) => a + b, 0) / logQ.length;
  const meanY = logF.reduce((a, b) => a + b, 0) / logF.length;
  let num = 0;
  let den = 0;
  for (let i = 0; i < logQ.length; i += 1) {
    num += (logQ[i] - meanX) * (logF[i] - meanY);
    den += (logQ[i] - meanX) ** 2;
  }
  if (den <= 1e-12) return 0.5;
  return Math.min(0.95, Math.max(0.05, num / den));
}

export function computeRealizedSigmaPerSqrtSec(ticks: TickPoint[]): number {
  if (ticks.length < 3) return 0;
  let sqReturnPerSecSum = 0;
  let count = 0;
  for (let i = 1; i < ticks.length; i += 1) {
    const dtSec = Math.max(0.25, (ticks[i].epochMs - ticks[i - 1].epochMs) / 1000);
    const diff = ticks[i].quote - ticks[i - 1].quote;
    sqReturnPerSecSum += (diff * diff) / dtSec;
    count += 1;
  }
  return count > 0 ? Math.sqrt(sqReturnPerSecSum / count) : 0;
}

export function computeReconMetrics(
  symbol: string,
  windowId: number,
  ticks: TickPoint[],
  nowMs?: number,
): ReconMetrics {
  const sorted = [...ticks].sort((a, b) => a.epochMs - b.epochMs);
  if (sorted.length === 0) {
    return {
      symbol,
      windowId,
      tickCount: 0,
      openSpot: 0,
      currentSpot: 0,
      reconHigh: 0,
      reconLow: 0,
      reconRange: 0,
      reconRangePct: 0,
      sigmaFirst120s: 0,
      sigmaLast60s: 0,
      volCompressionRatio: 1,
      tickVelocityPerSec: 0,
      kineticAcceleration: 0,
      driftPerSec: 0,
      hurstExponent: 0.5,
      sweptHighDistRatio: 0.5,
      sweptLowDistRatio: 0.5,
      unSweptHighMagnet: false,
      unSweptLowMagnet: false,
    };
  }

  const windowStartMs = windowId * 1000;
  const reconCutoffMs = windowStartMs + appConfig.windowDoctrine.reconPhaseEndSeconds * 1000;
  const latestMs = nowMs ?? sorted[sorted.length - 1].epochMs;

  const reconTicks = sorted.filter((t) => t.epochMs <= reconCutoffMs);
  const effectiveRecon = reconTicks.length >= 2 ? reconTicks : sorted;
  const last60Ticks = sorted.filter((t) => t.epochMs >= latestMs - 60_000);

  const openSpot = sorted[0].quote;
  const currentSpot = sorted[sorted.length - 1].quote;

  let reconHigh = -Infinity;
  let reconLow = Infinity;
  for (const t of effectiveRecon) {
    if (t.quote > reconHigh) reconHigh = t.quote;
    if (t.quote < reconLow) reconLow = t.quote;
  }
  const reconRange = Math.max(0, reconHigh - reconLow);
  const eps = Math.max(openSpot * 1e-6, 1e-8);

  const sigmaFirst120s = Math.max(computeRealizedSigmaPerSqrtSec(effectiveRecon), eps);
  const sigmaLast60s = Math.max(
    computeRealizedSigmaPerSqrtSec(last60Ticks.length >= 3 ? last60Ticks : sorted),
    eps,
  );
  const volCompressionRatio = sigmaLast60s / sigmaFirst120s;

  const elapsedWindowSec = Math.max(1, (sorted[sorted.length - 1].epochMs - sorted[0].epochMs) / 1000);
  const tickVelocityPerSec = sorted.length / elapsedWindowSec;

  // Drift & kinetic acceleration across recent thirds
  const driftPerSec = (currentSpot - openSpot) / elapsedWindowSec;
  let kineticAcceleration = 0;
  if (sorted.length >= 9) {
    const midIdx = Math.floor(sorted.length / 2);
    const dt1 = Math.max(1, (sorted[midIdx].epochMs - sorted[0].epochMs) / 1000);
    const dt2 = Math.max(1, (sorted[sorted.length - 1].epochMs - sorted[midIdx].epochMs) / 1000);
    const v1 = (sorted[midIdx].quote - sorted[0].quote) / dt1;
    const v2 = (sorted[sorted.length - 1].quote - sorted[midIdx].quote) / dt2;
    kineticAcceleration = (v2 - v1) / ((dt1 + dt2) * 0.5) / sigmaFirst120s;
  }

  const hurstExponent = computeHurstExponent(sorted.map((t) => t.quote));
  const denomRange = Math.max(reconRange, eps);
  const sweptHighDistRatio = Math.max(0, (reconHigh - currentSpot) / denomRange);
  const sweptLowDistRatio = Math.max(0, (currentSpot - reconLow) / denomRange);

  // Un-swept magnet heuristic: price hugging tightly (< 12% of range) below reconHigh or above reconLow with rising velocity
  const unSweptHighMagnet = sweptHighDistRatio < 0.12 && driftPerSec > 0;
  const unSweptLowMagnet = sweptLowDistRatio < 0.12 && driftPerSec < 0;

  return {
    symbol,
    windowId,
    tickCount: sorted.length,
    openSpot,
    currentSpot,
    reconHigh,
    reconLow,
    reconRange,
    reconRangePct: openSpot > 0 ? reconRange / openSpot : 0,
    sigmaFirst120s,
    sigmaLast60s,
    volCompressionRatio,
    tickVelocityPerSec,
    kineticAcceleration,
    driftPerSec,
    hurstExponent,
    sweptHighDistRatio,
    sweptLowDistRatio,
    unSweptHighMagnet,
    unSweptLowMagnet,
  };
}

export function classifyTacticalArchetype(
  metrics: ReconMetrics,
  direction: BarrierDirection,
): TacticalArchetype {
  const driftingUp = metrics.driftPerSec > 0;
  if (
    (direction === 'LOWER' && driftingUp && metrics.hurstExponent >= 0.52) ||
    (direction === 'UPPER' && !driftingUp && metrics.hurstExponent >= 0.52)
  ) {
    return 'UNILATERAL_DRIFT_AWAY_SHIELD';
  }
  if (metrics.volCompressionRatio <= 0.85) {
    return 'THETA_CRUSH_VOL_COMPRESSION';
  }
  if (
    (direction === 'UPPER' && metrics.sweptHighDistRatio > 0.25 && metrics.kineticAcceleration < 0) ||
    (direction === 'LOWER' && metrics.sweptLowDistRatio > 0.25 && metrics.kineticAcceleration > 0)
  ) {
    return 'POST_SWEEP_EXHAUSTION_SHIELD';
  }
  return 'BALANCED_SURVIVAL';
}

export function estimateSyntheticNotouchPayout(params: {
  fptSurvivalProb: number;
  stake: number;
  houseMargin?: number;
}): { payout: number; netProfit: number } {
  const { fptSurvivalProb, stake, houseMargin = 0.045 } = params;
  // Deriv prices NOTOUCH inversely to survival probability minus house edge
  const fairSurvival = Math.min(0.96, Math.max(0.25, fptSurvivalProb));
  const impliedPriceProb = Math.min(0.985, fairSurvival + houseMargin * (1 - fairSurvival * 0.5));
  const payout = Math.round((stake / impliedPriceProb) * 100) / 100;
  return {
    payout: Math.max(stake + 0.1, payout),
    netProfit: Math.max(0.1, Math.round((payout - stake) * 100) / 100),
  };
}

export interface MatrixGenerationOptions {
  symbol: string;
  clock: WindowClockState;
  metrics: ReconMetrics;
  stakeUsd?: number;
  liveBarrierQuotes?: Array<{
    barrier: string;
    durationSec: number;
    askPrice: number;
    payout: number;
    spot: number;
  }>;
}

export function buildLast3MinutesMatrixSpecs(options: MatrixGenerationOptions): MatrixCellSpec[] {
  const { symbol, clock, metrics } = options;
  const spot = metrics.currentSpot || 1000;
  const sigma = Math.max(metrics.sigmaLast60s || spot * 0.00025, spot * 0.0001);

  const subWindow: MatrixCellSpec['subWindow'] =
    clock.elapsedSec < 180
      ? 'EARLY_LAST_3M'
      : clock.elapsedSec < 240
        ? 'MID_LAST_3M'
        : 'ULTRA_THETA_CRUSH';

  const remainingWindowSec = Math.max(30, Math.min(180, clock.remainingSec));
  const durationCandidates: Array<{
    mode: DurationMode;
    durationSec: number;
    unit: 's' | 'm';
    value: number;
  }> = [
    {
      mode: 'WINDOW_ALIGNED',
      durationSec: remainingWindowSec,
      unit: 's',
      value: remainingWindowSec,
    },
  ];

  for (const mins of [1, 2, 3]) {
    const sec = mins * 60;
    if (sec <= remainingWindowSec + 15) {
      durationCandidates.push({
        mode: 'ROLLING_SHORT',
        durationSec: sec,
        unit: 'm',
        value: mins,
      });
    }
  }

  const offsetTiers: Array<{ tier: 'TIGHT' | 'MEDIUM' | 'WIDE'; sigmaMult: number }> = [
    { tier: 'TIGHT', sigmaMult: 1.65 },
    { tier: 'MEDIUM', sigmaMult: 2.25 },
    { tier: 'WIDE', sigmaMult: 3.0 },
  ];

  const exitPolicies: Array<{
    id: MatrixCellSpec['exitPolicyId'];
    takeProfitResalePct: number;
    rescueProximityRatio: number;
  }> = [
    { id: 'SCALP_55', takeProfitResalePct: 0.55, rescueProximityRatio: 0.35 },
    { id: 'BALANCED_70', takeProfitResalePct: 0.70, rescueProximityRatio: 0.25 },
    { id: 'HOLD_82', takeProfitResalePct: 0.82, rescueProximityRatio: 0.18 },
  ];

  const specs: MatrixCellSpec[] = [];
  const directions: BarrierDirection[] = ['UPPER', 'LOWER'];

  for (const dur of durationCandidates) {
    const sqrtTau = Math.sqrt(Math.max(15, dur.durationSec));
    for (const direction of directions) {
      for (const offset of offsetTiers) {
        const rawDist = Math.round(sigma * sqrtTau * offset.sigmaMult * 100) / 100;
        const absDist = Math.max(spot * 0.0005, rawDist);
        const signedOffset =
          direction === 'UPPER' ? `+${absDist.toFixed(2)}` : `-${absDist.toFixed(2)}`;
        const barrierPrice = direction === 'UPPER' ? spot + absDist : spot - absDist;

        for (const exitPolicy of exitPolicies) {
          const cellKey = `${symbol}|${subWindow}|${dur.mode}:${dur.value}${dur.unit}|${direction}:${offset.tier}|${exitPolicy.id}`;
          specs.push({
            cellKey,
            symbol,
            subWindow,
            elapsedSec: clock.elapsedSec,
            durationMode: dur.mode,
            durationSec: dur.durationSec,
            durationUnit: dur.unit,
            durationValue: dur.value,
            direction,
            offsetTier: offset.tier,
            barrierOffset: signedOffset,
            barrierPrice,
            exitPolicyId: exitPolicy.id,
            takeProfitResalePct: exitPolicy.takeProfitResalePct,
            rescueProximityRatio: exitPolicy.rescueProximityRatio,
          });
        }
      }
    }
  }

  return specs;
}

export function extractCellFeatures(
  spec: MatrixCellSpec,
  metrics: ReconMetrics,
  fptSurvivalProb: number,
): MatrixFeatureVector {
  const clippedP = Math.min(0.995, Math.max(0.005, fptSurvivalProb));
  const logitFpt = Math.log(clippedP / (1 - clippedP));
  const sigma = Math.max(metrics.sigmaLast60s, metrics.currentSpot * 1e-5, 1e-6);
  const absOffset = Math.abs(spec.barrierPrice - metrics.currentSpot);
  const barrierSigmaDistance = absOffset / (sigma * Math.sqrt(Math.max(10, spec.durationSec)));

  const driftSign = metrics.driftPerSec >= 0 ? 1 : -1;
  // Drifting upward (driftSign = +1) is aligned AWAY from LOWER barrier (-1 direction)
  const driftAwayAlignment =
    spec.direction === 'LOWER' ? driftSign : -driftSign;

  const absNormalizedDrift = Math.min(3, Math.abs(metrics.driftPerSec) / sigma);

  const kineticExhaustion =
    spec.direction === 'UPPER'
      ? Math.max(-2, Math.min(2, -metrics.kineticAcceleration))
      : Math.max(-2, Math.min(2, metrics.kineticAcceleration));

  const sweepShieldScore =
    spec.direction === 'UPPER'
      ? metrics.sweptHighDistRatio
      : metrics.sweptLowDistRatio;

  return {
    logitFpt,
    volCompressionRatio: Math.min(3, metrics.volCompressionRatio),
    absNormalizedDrift,
    driftAwayAlignment,
    kineticExhaustion,
    hurstCentered: metrics.hurstExponent - 0.5,
    tauNormalized: Math.min(1, spec.durationSec / 180),
    barrierSigmaDistance: Math.min(6, barrierSigmaDistance),
    sweepShieldScore: Math.min(2, sweepShieldScore),
  };
}

export function evaluateBaselineCell(params: {
  spec: MatrixCellSpec;
  metrics: ReconMetrics;
  stakeUsd?: number;
  liveQuote?: { askPrice: number; payout: number; spot: number };
}): Omit<
  MatrixCellEvaluation,
  'bayesianFloorProb' | 'calibratedSurvivalProb' | 'banditUcbScore' | 'compositeScore' | 'vetoed' | 'vetoReasons'
> {
  const { spec, metrics, stakeUsd = appConfig.windowDoctrine.defaultStakeUsd, liveQuote } = params;
  const spot = liveQuote?.spot || metrics.currentSpot || 1000;
  const sigma = Math.max(metrics.sigmaLast60s, spot * 0.00015, 1e-6);
  const marketImpliedSigma = Math.max(metrics.sigmaFirst120s * 0.9, sigma);

  const fptSurvivalProb = computeFptSurvivalProbability({
    spot,
    barrierPrice: spec.barrierPrice,
    sigmaPerSqrtSec: sigma,
    remainingSeconds: spec.durationSec,
    driftPerSec: metrics.driftPerSec,
  });

  const marketImpliedSurvival = computeFptSurvivalProbability({
    spot,
    barrierPrice: spec.barrierPrice,
    sigmaPerSqrtSec: marketImpliedSigma,
    remainingSeconds: spec.durationSec,
    driftPerSec: 0,
  });

  const lockedStakeUsd = sanitizeFixedStakeUsd(stakeUsd, appConfig.windowDoctrine.fixedStakeUsd);
  const askPrice = liveQuote?.askPrice ?? lockedStakeUsd;
  const estimatedPayout =
    liveQuote?.payout ??
    estimateSyntheticNotouchPayout({ fptSurvivalProb: marketImpliedSurvival, stake: askPrice }).payout;

  const ev = computeNotouchExpectedValue({
    survivalProb: fptSurvivalProb,
    askPrice,
    payout: estimatedPayout,
  });

  const features = extractCellFeatures(spec, metrics, fptSurvivalProb);
  const archetype = classifyTacticalArchetype(metrics, spec.direction);

  // Stake is strictly locked to the operator-configured Fixed Stake.
  // AI agents and Kelly formulas are forbidden from altering or bypassing it.
  const kellyStakeUsd = lockedStakeUsd;

  return {
    ...spec,
    archetype,
    spot,
    askPrice,
    estimatedPayout,
    estimatedNetProfit: ev.netProfit,
    breakEvenSurvivalProb: ev.breakEvenSurvivalProb,
    fptSurvivalProb,
    expectedValue: ev.expectedValue,
    evRatio: ev.evRatio,
    kellyStakeUsd,
    fixedStakeLocked: true,
    features,
  };
}
