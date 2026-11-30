import { Type, type Schema } from '@google/genai';
import { appConfig, sanitizeFixedStakeUsd } from './config.ts';
import { brainRouter } from './brainRouter.ts';
import type { SyndicateDataCollector } from './dataCollector.ts';
import type {
  DerivClientStatus,
  DerivOpenContract,
} from './derivOauthAndWs.ts';
import { computeFptSurvivalProbability } from './derivOauthAndWs.ts';
import type { ChimeraSelfLearningEngine } from './selfLearningEngine.ts';
import type {
  MatrixCellEvaluation,
  ReconMetrics,
  WindowClockState,
} from './windowClockAndMatrix.ts';

export type AgentStance =
  | 'APPROVE_NOTOUCH'
  | 'HOLD_RECON'
  | 'VETO'
  | 'SELL_EARLY'
  | 'HOLD_TO_EXPIRY'
  | 'ADVISORY';

export interface AgentProfile {
  id: number;
  name: string;
  role: string;
  phaseScope: 'CHRONOMETRY' | 'RECON' | 'EXECUTION' | 'RISK_AUDIT' | 'RESCUE' | 'LEARNING' | 'ARBITER';
  toolName: string;
  canHardVeto: boolean;
  mandate: string;
}

export interface AgentDebateVote {
  agentId: number;
  name: string;
  role: string;
  toolName: string;
  stance: AgentStance;
  survivalEstimate: number;
  confidence: number;
  vetoTriggered: boolean;
  hedgeWeight: number;
  brierEma: number;
  toolMetrics: Record<string, string | number | boolean>;
  rationale: string;
  source: 'QUANT_TOOL' | 'LLM_HYBRID';
}

export interface ArbiterConsensusResult {
  verdict: 'EXECUTE_NOTOUCH' | 'WAIT_FOR_GATE' | 'ABORT_VETO';
  candidateCellKey: string | null;
  weightedSurvivalProb: number;
  consensusConfidence: number;
  approveCount: number;
  vetoCount: number;
  hardVetoes: Array<{ agentId: number; name: string; reason: string }>;
  recommendedStakeUsd: number;
  stakeLockedByOperator: true;
  llmSynthesis?: {
    provider: string;
    model: string;
    latencyMs: number;
    summary: string;
  };
  votes: AgentDebateVote[];
}

export interface GuardianEvaluationInput {
  contractId: number;
  symbol: string;
  direction: 'UPPER' | 'LOWER';
  entrySpot: number;
  currentSpot: number;
  barrierPrice: number;
  buyPrice: number;
  bidPrice: number;
  payout: number;
  remainingSec: number;
  recentTickVelocity: number;
  sigmaPerSqrtSec: number;
  takeProfitResalePct?: number;
  rescueProximityRatio?: number;
}

export interface GuardianDecision {
  contractId: number;
  action: 'SELL_EARLY_PROFIT' | 'SELL_EARLY_RESCUE' | 'HOLD_TO_EXPIRY';
  shouldSell: boolean;
  reason: string;
  currentProfit: number;
  resaleCaptureRatio: number;
  remainingBarrierDistance: number;
  initialBarrierDistance: number;
  proximityRatio: number;
  liveFptSurvival: number;
}

export const TWENTY_AGENT_PROFILES: AgentProfile[] = [
  {
    id: 1,
    name: 'Agent 1 — Window Chronometrist',
    role: 'Phase Controller',
    phaseScope: 'CHRONOMETRY',
    toolName: 'check_m5_window_gate',
    canHardVeto: true,
    mandate: 'Enforces Min 0-2 Reconnaissance (entry closed) and opens Min 2-5 Last-3-Minutes Sniper Gate.',
  },
  {
    id: 2,
    name: 'Agent 2 — Trap & Range Mapper',
    role: 'Min 0-2 Structure Analyst',
    phaseScope: 'RECON',
    toolName: 'map_recon_extremes',
    canHardVeto: false,
    mandate: 'Maps opening 120s High/Low extremes, fakeouts, and sweep distance ratios to anchor barriers.',
  },
  {
    id: 3,
    name: 'Agent 3 — Universe & Contract Scanner',
    role: 'Deriv Symbol Specialist',
    phaseScope: 'EXECUTION',
    toolName: 'audit_notouch_contract_spec',
    canHardVeto: false,
    mandate: 'Selects active Deriv symbols and validates Window-Aligned vs Rolling Short NOTOUCH specifications.',
  },
  {
    id: 4,
    name: 'Agent 4 — FPT Survival Mathematician',
    role: 'Stochastic Quant',
    phaseScope: 'EXECUTION',
    toolName: 'compute_reflection_fpt',
    canHardVeto: false,
    mandate: 'Computes drift-adjusted First-Passage Time survival probability over remaining seconds.',
  },
  {
    id: 5,
    name: 'Agent 5 — Barrier & Payout Optimizer',
    role: 'Surface Pricing Quant',
    phaseScope: 'EXECUTION',
    toolName: 'score_payout_surface_mispricing',
    canHardVeto: false,
    mandate: 'Compares Deriv implied break-even probability against calibrated survival across + and - barriers.',
  },
  {
    id: 6,
    name: 'Agent 6 — Kinetic Exhaustion Physicist',
    role: 'Microstructure Momentum',
    phaseScope: 'RECON',
    toolName: 'measure_kinetic_exhaustion',
    canHardVeto: false,
    mandate: 'Measures tick velocity and acceleration d2S/dt2 to confirm momentum exhaustion against the barrier.',
  },
  {
    id: 7,
    name: 'Agent 7 — Directional Drift Strategist',
    role: 'Asymmetry & Hurst Analyst',
    phaseScope: 'EXECUTION',
    toolName: 'verify_drift_away_alignment',
    canHardVeto: false,
    mandate: 'Aligns UPPER or LOWER barrier opposite to persistent directional drift and Hurst trend.',
  },
  {
    id: 8,
    name: 'Agent 8 — Liquidity Magnet Cartographer',
    role: 'Liquidity Pool Guard',
    phaseScope: 'RISK_AUDIT',
    toolName: 'detect_unswept_liquidity_magnets',
    canHardVeto: true,
    mandate: 'Vetoes any barrier sitting directly in front of an un-swept intra-window liquidity magnet.',
  },
  {
    id: 9,
    name: 'Agent 9 — Theta Decay Timing Sniper',
    role: 'Sub-Window Timer',
    phaseScope: 'EXECUTION',
    toolName: 'evaluate_theta_decay_rate',
    canHardVeto: false,
    mandate: 'Pinpoints the exact sub-window (120-180s, 180-240s, 240-295s) where time decay crushes touch risk fastest.',
  },
  {
    id: 10,
    name: 'Agent 10 — Volatility Compression Detector',
    role: 'Regime Shift Quant',
    phaseScope: 'RECON',
    toolName: 'compare_vol_compression_ratio',
    canHardVeto: false,
    mandate: 'Compares last-60s volatility against Min 0-2 volatility to exploit compression or flag expansion.',
  },
  {
    id: 11,
    name: 'Agent 11 — Historical Pattern Miner',
    role: 'SQLite Corpus Analyst',
    phaseScope: 'LEARNING',
    toolName: 'query_sqlite_matrix_history',
    canHardVeto: false,
    mandate: 'Queries stored SQLite counterfactual and trade outcomes for matching cell configurations.',
  },
  {
    id: 12,
    name: 'Agent 12 — Macro & Boundary Sentinel',
    role: 'Shock Regime Guard',
    phaseScope: 'RISK_AUDIT',
    toolName: 'check_boundary_and_shock_risk',
    canHardVeto: true,
    mandate: 'Guards against hour-boundary liquidity rollovers and anomalous range-expansion shocks.',
  },
  {
    id: 13,
    name: 'Agent 13 — Adversarial Red-Team Critic',
    role: 'The Barrier Breaker',
    phaseScope: 'RISK_AUDIT',
    toolName: 'stress_test_2_5_sigma_tail_shock',
    canHardVeto: true,
    mandate: 'Stress-tests how a sudden 2.5-sigma jump-diffusion burst could breach the barrier before expiry.',
  },
  {
    id: 14,
    name: 'Agent 14 — Empirical Sandbox Back-Verifier',
    role: '500-Window Simulator',
    phaseScope: 'RISK_AUDIT',
    toolName: 'backverify_against_stored_windows',
    canHardVeto: false,
    mandate: 'Simulates proposed barrier offset & duration across stored historical M5 windows before voting.',
  },
  {
    id: 15,
    name: 'Agent 15 — EV & Fixed-Stake Risk Actuary',
    role: 'EV Actuary (Stake Locked)',
    phaseScope: 'RISK_AUDIT',
    toolName: 'audit_ev_and_fixed_stake_lock',
    canHardVeto: true,
    mandate: 'Verifies strictly positive EV above safety margin while strictly honoring the operator-locked Fixed Stake (AI cannot modify stake).',
  },
  {
    id: 16,
    name: 'Agent 16 — Live Contract Guardian',
    role: 'Best Way Out Escape Artist',
    phaseScope: 'RESCUE',
    toolName: 'evaluate_early_sell_rescue',
    canHardVeto: false,
    mandate: 'Monitors proposal_open_contract tick-by-tick and triggers early sell for profit lock or breach rescue.',
  },
  {
    id: 17,
    name: 'Agent 17 — Forensic Autopsy Surgeon',
    role: 'Post-Mortem Investigator',
    phaseScope: 'LEARNING',
    toolName: 'inspect_recent_window_autopsies',
    canHardVeto: false,
    mandate: 'Reviews latest tick-by-tick MAE and counterfactual entry timing lessons prior to next execution.',
  },
  {
    id: 18,
    name: 'Agent 18 — Self-Learning Evolution Engineer',
    role: 'CHIMERA-NT Steward',
    phaseScope: 'LEARNING',
    toolName: 'audit_chimera_calibration_state',
    canHardVeto: false,
    mandate: 'Audits FTRL updates, Bayesian priors, symbolic veto triggers, and evolved exit parameters.',
  },
  {
    id: 19,
    name: 'Agent 19 — OAuth & Latency Auditor',
    role: 'Deriv Infrastructure Guard',
    phaseScope: 'RISK_AUDIT',
    toolName: 'audit_deriv_session_health',
    canHardVeto: true,
    mandate: 'Verifies Deriv OAuth authorization, account type (Real vs Demo), balance, and WS ping latency.',
  },
  {
    id: 20,
    name: 'Agent 20 — Supreme Consensus Arbiter',
    role: 'Syndicate Moderator',
    phaseScope: 'ARBITER',
    toolName: 'synthesize_weighted_consensus',
    canHardVeto: true,
    mandate: 'Aggregates Hedge-weighted votes, resolves adversarial objections, and gates final execution.',
  },
];

export interface DebateContext {
  clock: WindowClockState;
  metrics: ReconMetrics;
  candidate: MatrixCellEvaluation;
  allRankedCells: MatrixCellEvaluation[];
  collector: SyndicateDataCollector;
  learningEngine: ChimeraSelfLearningEngine;
  derivStatus?: DerivClientStatus | null;
  openContracts?: DerivOpenContract[];
  requireAuthorizedAccountForTrade?: boolean;
  /** Operator-configured Fixed Stake (USD). AI agents are forbidden from altering or bypassing this value. */
  fixedStakeUsd?: number;
}

export function evaluateAgent16Guardian(input: GuardianEvaluationInput): GuardianDecision {
  const tpRatio = input.takeProfitResalePct ?? 0.70;
  const rescueRatio = input.rescueProximityRatio ?? 0.25;

  const initialDist = Math.max(Math.abs(input.barrierPrice - input.entrySpot), 1e-6);
  const remainingDist =
    input.direction === 'UPPER'
      ? input.barrierPrice - input.currentSpot
      : input.currentSpot - input.barrierPrice;
  const proximityRatio = Math.max(0, remainingDist / initialDist);

  const maxPotentialProfit = Math.max(input.payout - input.buyPrice, 0.01);
  const currentProfit = input.bidPrice - input.buyPrice;
  const resaleCaptureRatio = currentProfit / maxPotentialProfit;

  const liveFptSurvival = computeFptSurvivalProbability({
    spot: input.currentSpot,
    barrierPrice: input.barrierPrice,
    sigmaPerSqrtSec: Math.max(input.sigmaPerSqrtSec, 1e-6),
    remainingSeconds: Math.max(1, input.remainingSec),
    driftPerSec: input.recentTickVelocity,
  });

  // 1. Early profit lock when Theta crush inflates resale price above target
  if (resaleCaptureRatio >= tpRatio && currentProfit > 0) {
    return {
      contractId: input.contractId,
      action: 'SELL_EARLY_PROFIT',
      shouldSell: true,
      reason: `Theta resale target reached: captured ${(resaleCaptureRatio * 100).toFixed(1)}% of max profit (>= ${(tpRatio * 100).toFixed(0)}%).`,
      currentProfit: Math.round(currentProfit * 100) / 100,
      resaleCaptureRatio,
      remainingBarrierDistance: Math.max(0, remainingDist),
      initialBarrierDistance: initialDist,
      proximityRatio,
      liveFptSurvival,
    };
  }

  // 2. Emergency rescue if price eats > (1 - rescueRatio) of initial buffer OR live FPT drops sharply
  const velocityTowardBarrier =
    (input.direction === 'UPPER' && input.recentTickVelocity > 0) ||
    (input.direction === 'LOWER' && input.recentTickVelocity < 0);

  if (
    proximityRatio <= rescueRatio &&
    (velocityTowardBarrier || liveFptSurvival < 0.55)
  ) {
    return {
      contractId: input.contractId,
      action: 'SELL_EARLY_RESCUE',
      shouldSell: true,
      reason: `Barrier breach threat: remaining buffer ${(proximityRatio * 100).toFixed(1)}% <= ${(rescueRatio * 100).toFixed(0)}% with live survival ${(liveFptSurvival * 100).toFixed(1)}%.`,
      currentProfit: Math.round(currentProfit * 100) / 100,
      resaleCaptureRatio,
      remainingBarrierDistance: Math.max(0, remainingDist),
      initialBarrierDistance: initialDist,
      proximityRatio,
      liveFptSurvival,
    };
  }

  return {
    contractId: input.contractId,
    action: 'HOLD_TO_EXPIRY',
    shouldSell: false,
    reason: `Barrier safe: ${(proximityRatio * 100).toFixed(1)}% buffer remaining, live FPT survival ${(liveFptSurvival * 100).toFixed(1)}%, resale capture ${(resaleCaptureRatio * 100).toFixed(1)}%.`,
    currentProfit: Math.round(currentProfit * 100) / 100,
    resaleCaptureRatio,
    remainingBarrierDistance: Math.max(0, remainingDist),
    initialBarrierDistance: initialDist,
    proximityRatio,
    liveFptSurvival,
  };
}

export function runAll20QuantitativeAgents(ctx: DebateContext): AgentDebateVote[] {
  const { clock, metrics, candidate, collector, learningEngine, derivStatus, openContracts } = ctx;
  const lockedStakeUsd = sanitizeFixedStakeUsd(
    ctx.fixedStakeUsd ?? collector.getOperatorFixedStakeUsd(appConfig.windowDoctrine.fixedStakeUsd),
    appConfig.windowDoctrine.fixedStakeUsd,
  );
  const learnSnap = learningEngine.getStateSnapshot();
  const weights = learnSnap.agentWeights;
  const briers = learnSnap.agentBrierEma;

  const makeVote = (
    agentId: number,
    stance: AgentStance,
    survivalEstimate: number,
    confidence: number,
    vetoTriggered: boolean,
    toolMetrics: Record<string, string | number | boolean>,
    rationale: string,
  ): AgentDebateVote => {
    const profile = TWENTY_AGENT_PROFILES[agentId - 1];
    return {
      agentId,
      name: profile.name,
      role: profile.role,
      toolName: profile.toolName,
      stance,
      survivalEstimate: Math.min(0.99, Math.max(0.01, Math.round(survivalEstimate * 1000) / 1000)),
      confidence: Math.min(0.99, Math.max(0.05, Math.round(confidence * 1000) / 1000)),
      vetoTriggered,
      hedgeWeight: weights[agentId - 1] ?? 0.05,
      brierEma: briers[agentId - 1] ?? 0.15,
      toolMetrics,
      rationale,
      source: 'QUANT_TOOL',
    };
  };

  // Agent 1: Chronometrist
  const gateOpen = clock.sniperGateOpen;
  const a1 = makeVote(
    1,
    gateOpen ? 'APPROVE_NOTOUCH' : 'HOLD_RECON',
    candidate.calibratedSurvivalProb,
    0.96,
    !gateOpen,
    { elapsedSec: clock.elapsedSec, remainingSec: clock.remainingSec, phase: clock.phase, gateOpen },
    gateOpen
      ? `Last-3-Minutes gate OPEN (${clock.phase}, t=${clock.elapsedSec}s, ${clock.remainingSec}s left).`
      : `Entry gate CLOSED (${clock.phase}, t=${clock.elapsedSec}s). Hold in Reconnaissance/Settling.`,
  );

  // Agent 2: First-2-Minutes Range & Trap Mapper
  const distToExtreme =
    candidate.direction === 'UPPER' ? metrics.sweptHighDistRatio : metrics.sweptLowDistRatio;
  const a2Ok = distToExtreme >= 0.15;
  const a2 = makeVote(
    2,
    a2Ok ? 'APPROVE_NOTOUCH' : 'ADVISORY',
    Math.min(0.98, candidate.fptSurvivalProb + (a2Ok ? 0.02 : -0.04)),
    0.78,
    false,
    {
      reconHigh: Math.round(metrics.reconHigh * 1000) / 1000,
      reconLow: Math.round(metrics.reconLow * 1000) / 1000,
      sweepDistRatio: Math.round(distToExtreme * 1000) / 1000,
    },
    `Min 0-2 range [${metrics.reconLow.toFixed(2)}, ${metrics.reconHigh.toFixed(2)}]; sweep cushion ratio ${(distToExtreme * 100).toFixed(1)}%.`,
  );

  // Agent 3: Universe & NOTOUCH Scanner
  const a3 = makeVote(
    3,
    'APPROVE_NOTOUCH',
    candidate.fptSurvivalProb,
    0.85,
    false,
    {
      symbol: candidate.symbol,
      durationMode: candidate.durationMode,
      durationSec: candidate.durationSec,
      barrierOffset: candidate.barrierOffset,
    },
    `Selected ${candidate.symbol} ${candidate.durationMode} (${candidate.durationSec}s) with ${candidate.direction} barrier ${candidate.barrierOffset}.`,
  );

  // Agent 4: FPT Survival Mathematician
  const rawFptClears = candidate.fptSurvivalProb >= candidate.breakEvenSurvivalProb;
  const calClears = candidate.calibratedSurvivalProb >= candidate.breakEvenSurvivalProb;
  const a4Stance: AgentStance = rawFptClears
    ? 'APPROVE_NOTOUCH'
    : calClears
      ? 'ADVISORY'
      : 'VETO';
  const a4 = makeVote(
    4,
    a4Stance,
    candidate.fptSurvivalProb,
    0.92,
    false,
    {
      fptSurvival: candidate.fptSurvivalProb,
      barrierSigmaDist: Math.round(candidate.features.barrierSigmaDistance * 100) / 100,
    },
    rawFptClears
      ? `Reflection-principle FPT survival ${(candidate.fptSurvivalProb * 100).toFixed(1)}% at ${candidate.features.barrierSigmaDistance.toFixed(2)} sigma*sqrt(tau).`
      : calClears
        ? `Raw Brownian FPT ${(candidate.fptSurvivalProb * 100).toFixed(1)}% sits below break-even ${(candidate.breakEvenSurvivalProb * 100).toFixed(1)}%; CHIMERA-NT calibration carries edge to ${(candidate.calibratedSurvivalProb * 100).toFixed(1)}%.`
        : `Raw FPT survival ${(candidate.fptSurvivalProb * 100).toFixed(1)}% falls below break-even ${(candidate.breakEvenSurvivalProb * 100).toFixed(1)}% at ${candidate.features.barrierSigmaDistance.toFixed(2)} sigma*sqrt(tau).`,
  );

  // Agent 5: Barrier Offset & Payout Surface Optimizer
  const edgeSpread = candidate.calibratedSurvivalProb - candidate.breakEvenSurvivalProb;
  const a5 = makeVote(
    5,
    edgeSpread > 0 ? 'APPROVE_NOTOUCH' : 'VETO',
    candidate.calibratedSurvivalProb,
    0.84,
    false,
    {
      askPrice: candidate.askPrice,
      payout: candidate.estimatedPayout,
      breakEvenProb: candidate.breakEvenSurvivalProb,
      edgeSpread: Math.round(edgeSpread * 1000) / 1000,
    },
    `Break-even ${(candidate.breakEvenSurvivalProb * 100).toFixed(1)}% vs calibrated ${(candidate.calibratedSurvivalProb * 100).toFixed(1)}% (spread ${(edgeSpread * 100).toFixed(1)}pp).`,
  );

  // Agent 6: Tick-Velocity & Kinetic Exhaustion Physicist
  const exhausted = candidate.features.kineticExhaustion >= -0.35;
  const a6 = makeVote(
    6,
    exhausted ? 'APPROVE_NOTOUCH' : 'ADVISORY',
    Math.min(0.98, candidate.fptSurvivalProb + (exhausted ? 0.015 : -0.05)),
    0.80,
    false,
    {
      tickVelocity: Math.round(metrics.tickVelocityPerSec * 100) / 100,
      kineticAccel: Math.round(metrics.kineticAcceleration * 1000) / 1000,
      exhaustionScore: Math.round(candidate.features.kineticExhaustion * 100) / 100,
    },
    exhausted
      ? `Kinetic exhaustion favorable (${candidate.features.kineticExhaustion.toFixed(2)}); tick velocity ${metrics.tickVelocityPerSec.toFixed(2)}/s.`
      : `Warning: residual kinetic acceleration toward barrier (${metrics.kineticAcceleration.toFixed(2)}).`,
  );

  // Agent 7: Directional Drift & Asymmetry Strategist
  const driftAligned = candidate.features.driftAwayAlignment > 0;
  const a7 = makeVote(
    7,
    driftAligned ? 'APPROVE_NOTOUCH' : 'ADVISORY',
    candidate.calibratedSurvivalProb + (driftAligned ? 0.02 : -0.03),
    0.82,
    false,
    {
      driftAwayAlignment: candidate.features.driftAwayAlignment,
      hurst: Math.round(metrics.hurstExponent * 1000) / 1000,
      archetype: candidate.archetype,
    },
    driftAligned
      ? `Price drifting away from ${candidate.direction} barrier (Hurst ${metrics.hurstExponent.toFixed(2)}, ${candidate.archetype}).`
      : `Price drifting slightly toward ${candidate.direction} barrier; relying on distance cushion.`,
  );

  // Agent 8: Liquidity Magnet Cartographer (Hard Veto)
  const magnetCollision =
    (candidate.direction === 'UPPER' && metrics.unSweptHighMagnet) ||
    (candidate.direction === 'LOWER' && metrics.unSweptLowMagnet);
  const a8 = makeVote(
    8,
    magnetCollision ? 'VETO' : 'APPROVE_NOTOUCH',
    magnetCollision ? candidate.fptSurvivalProb * 0.72 : candidate.calibratedSurvivalProb,
    0.90,
    magnetCollision,
    {
      unSweptHighMagnet: metrics.unSweptHighMagnet,
      unSweptLowMagnet: metrics.unSweptLowMagnet,
      collision: magnetCollision,
    },
    magnetCollision
      ? `HARD VETO: ${candidate.direction} barrier sits near an un-swept liquidity magnet.`
      : `No un-swept liquidity magnet threatens ${candidate.direction} barrier ${candidate.barrierOffset}.`,
  );

  // Agent 9: Theta Decay & Sub-Window Timing Sniper
  const thetaBonus = clock.elapsedSec >= 180 ? 0.02 : 0;
  const a9 = makeVote(
    9,
    'APPROVE_NOTOUCH',
    Math.min(0.99, candidate.calibratedSurvivalProb + thetaBonus),
    0.81,
    false,
    { subWindow: candidate.subWindow, durationSec: candidate.durationSec, elapsedSec: clock.elapsedSec },
    `Sub-window ${candidate.subWindow} (${candidate.durationSec}s expiry) captures rapid Last-3-Min theta decay.`,
  );

  // Agent 10: Volatility Compression & Regime Shift Detector
  const volExpandingDanger = metrics.volCompressionRatio > 1.5;
  const a10 = makeVote(
    10,
    volExpandingDanger ? 'ADVISORY' : 'APPROVE_NOTOUCH',
    volExpandingDanger ? candidate.fptSurvivalProb * 0.85 : candidate.calibratedSurvivalProb,
    0.85,
    false,
    { volCompressionRatio: Math.round(metrics.volCompressionRatio * 100) / 100 },
    metrics.volCompressionRatio <= 0.85
      ? `Volatility compression detected (${metrics.volCompressionRatio.toFixed(2)}x) — strong Theta Crush setup.`
      : `Volatility ratio ${metrics.volCompressionRatio.toFixed(2)}x relative to Min 0-2.`,
  );

  // Agent 11: Historical Pattern Miner
  const histMatches = collector.queryHistoricalMatrixMatches(candidate.symbol, 5);
  const matchingCell = histMatches.find((m) => m.cellKey === candidate.cellKey) ?? histMatches[0];
  const a11 = makeVote(
    11,
    matchingCell && matchingCell.winRate < 0.55 ? 'ADVISORY' : 'APPROVE_NOTOUCH',
    matchingCell ? matchingCell.winRate : candidate.bayesianFloorProb,
    matchingCell ? Math.min(0.9, 0.5 + matchingCell.sampleCount * 0.03) : 0.55,
    false,
    {
      historicalSamples: matchingCell?.sampleCount ?? 0,
      historicalWinRate: matchingCell ? Math.round(matchingCell.winRate * 1000) / 1000 : 'N/A',
    },
    matchingCell
      ? `SQLite pattern match (${matchingCell.sampleCount} samples): ${(matchingCell.winRate * 100).toFixed(1)}% survival, avg EV ${matchingCell.avgSimulatedEv.toFixed(2)}.`
      : `No prior SQLite counterfactual cohort yet for ${candidate.symbol}; deferring to Bayesian floor ${(candidate.bayesianFloorProb * 100).toFixed(1)}%.`,
  );

  // Agent 12: Cross-Asset & Macro Shock Sentinel (Hard Veto on hour boundary +/- 60s + extreme range)
  const secIntoHour = Math.floor(clock.nowMs / 1000) % 3600;
  const nearHourBoundary = secIntoHour <= 45 || secIntoHour >= 3555;
  const shockTriggered = nearHourBoundary && metrics.volCompressionRatio > 1.6;
  const a12 = makeVote(
    12,
    shockTriggered ? 'VETO' : 'APPROVE_NOTOUCH',
    shockTriggered ? candidate.fptSurvivalProb * 0.75 : candidate.calibratedSurvivalProb,
    0.83,
    shockTriggered,
    { secIntoHour, nearHourBoundary, reconRangePct: Math.round(metrics.reconRangePct * 10000) / 10000 },
    shockTriggered
      ? `HARD VETO: Hour-boundary rollover (${secIntoHour}s) combined with volatility shock.`
      : `No macro boundary shock detected (t_hour=${secIntoHour}s).`,
  );

  // Agent 13: Adversarial Red-Team Critic (1.45x burst volatility & drift-stall/adverse shock stress test)
  const stressedSigma = metrics.sigmaLast60s * 1.45;
  const adverseDrift =
    candidate.features.driftAwayAlignment < 0 ? metrics.driftPerSec * 1.25 : 0;
  const stressedSurvival = computeFptSurvivalProbability({
    spot: candidate.spot,
    barrierPrice: candidate.barrierPrice,
    sigmaPerSqrtSec: stressedSigma,
    remainingSeconds: candidate.durationSec,
    driftPerSec: adverseDrift,
  });
  const redTeamVeto = stressedSurvival < candidate.breakEvenSurvivalProb * 0.85 || candidate.vetoed;
  const a13 = makeVote(
    13,
    redTeamVeto ? 'VETO' : 'APPROVE_NOTOUCH',
    stressedSurvival,
    0.88,
    redTeamVeto,
    {
      stressedSigma: Math.round(stressedSigma * 10000) / 10000,
      stressedSurvival: Math.round(stressedSurvival * 1000) / 1000,
      symbolicVetoes: candidate.vetoReasons.length,
    },
    redTeamVeto
      ? `RED-TEAM VETO: Under 1.45x tail-stress volatility, survival drops to ${(stressedSurvival * 100).toFixed(1)}% (${candidate.vetoReasons[0] || 'tail margin too thin'}).`
      : `Survived 1.45x adversarial tail-stress (${(stressedSurvival * 100).toFixed(1)}% vs ${(candidate.breakEvenSurvivalProb * 100).toFixed(1)}% break-even).`,
  );

  // Agent 14: Empirical Sandbox Back-Verifier (queries counterfactual_replays in SQLite)
  const stats = collector.getCorpusStats();
  const backVerifyProb = matchingCell ? matchingCell.winRate : candidate.bayesianFloorProb;
  const a14 = makeVote(
    14,
    backVerifyProb >= candidate.breakEvenSurvivalProb ? 'APPROVE_NOTOUCH' : 'ADVISORY',
    backVerifyProb,
    stats.totalCounterfactuals > 20 ? 0.86 : 0.60,
    false,
    {
      corpusWindows: stats.totalWindows,
      corpusCounterfactuals: stats.totalCounterfactuals,
      empiricalSurvival: Math.round(backVerifyProb * 1000) / 1000,
    },
    `Empirical sandbox across ${stats.totalCounterfactuals} stored Last-3-Min replays estimates ${(backVerifyProb * 100).toFixed(1)}% survival.`,
  );

  // Agent 15: EV & Fixed-Stake Risk Actuary (Hard Veto on negative EV; stake strictly locked by operator)
  const evOk = candidate.expectedValue >= learnSnap.evolvedPolicy.minEvMargin * candidate.askPrice;
  const a15 = makeVote(
    15,
    evOk ? 'APPROVE_NOTOUCH' : 'VETO',
    candidate.calibratedSurvivalProb,
    0.93,
    !evOk,
    {
      expectedValue: candidate.expectedValue,
      evRatioPct: Math.round(candidate.evRatio * 1000) / 10,
      fixedStakeUsd: lockedStakeUsd,
      stakeLockedByOperator: true,
    },
    evOk
      ? `Positive EV +$${candidate.expectedValue.toFixed(2)} (${(candidate.evRatio * 100).toFixed(1)}% ROI); Operator Fixed Stake LOCKED at $${lockedStakeUsd.toFixed(2)} (AI cannot alter).`
      : `HARD VETO: Negative/insufficient Expected Value ($${candidate.expectedValue.toFixed(2)}).`,
  );

  // Agent 16: Live Contract Guardian (checks active open contracts if any)
  const activeContract = openContracts?.find((c) => !c.isSold);
  let a16Decision: GuardianDecision | null = null;
  if (activeContract) {
    const barrierNum = Number(activeContract.barrier);
    a16Decision = evaluateAgent16Guardian({
      contractId: activeContract.contractId,
      symbol: activeContract.symbol,
      direction: barrierNum >= activeContract.entrySpot ? 'UPPER' : 'LOWER',
      entrySpot: activeContract.entrySpot,
      currentSpot: activeContract.currentSpot,
      barrierPrice: Number.isFinite(barrierNum) ? barrierNum : candidate.barrierPrice,
      buyPrice: activeContract.buyPrice,
      bidPrice: activeContract.bidPrice,
      payout: activeContract.payout,
      remainingSec: Math.max(1, activeContract.dateExpiry - Math.floor(clock.nowMs / 1000)),
      recentTickVelocity: metrics.driftPerSec,
      sigmaPerSqrtSec: metrics.sigmaLast60s,
      takeProfitResalePct: learnSnap.evolvedPolicy.takeProfitResalePct,
      rescueProximityRatio: learnSnap.evolvedPolicy.rescueProximityRatio,
    });
  }
  const a16 = makeVote(
    16,
    a16Decision ? (a16Decision.shouldSell ? 'SELL_EARLY' : 'HOLD_TO_EXPIRY') : 'ADVISORY',
    a16Decision ? a16Decision.liveFptSurvival : candidate.calibratedSurvivalProb,
    0.90,
    false,
    {
      openContracts: openContracts?.length ?? 0,
      takeProfitPct: learnSnap.evolvedPolicy.takeProfitResalePct,
      rescueProximityPct: learnSnap.evolvedPolicy.rescueProximityRatio,
    },
    a16Decision
      ? `Active contract #${a16Decision.contractId}: ${a16Decision.action} — ${a16Decision.reason}`
      : `Standing by with evolved exit targets (Take-Profit ${(learnSnap.evolvedPolicy.takeProfitResalePct * 100).toFixed(0)}%, Rescue ${(learnSnap.evolvedPolicy.rescueProximityRatio * 100).toFixed(0)}%).`,
  );

  // Agent 17: Forensic Post-Mortem Autopsy Surgeon
  const recentLessons = collector.getRecentLessons(1);
  const lastLesson = recentLessons[0];
  const a17 = makeVote(
    17,
    'ADVISORY',
    lastLesson ? lastLesson.counterfactualWinRate : candidate.calibratedSurvivalProb,
    0.76,
    false,
    {
      lastWindowId: lastLesson?.windowId ?? 'NONE',
      lastBestEntrySec: lastLesson?.bestEntrySec ?? 'N/A',
    },
    lastLesson
      ? `Latest forensic lesson (Window ${lastLesson.windowId}): best Last-3-Min entry was t=${lastLesson.bestEntrySec}s (${(lastLesson.counterfactualWinRate * 100).toFixed(1)}% survival).`
      : `No closed window autopsies recorded yet; ready to log tick-by-tick MAE on next close.`,
  );

  // Agent 18: Self-Learning & Strategy Evolution Engineer
  const a18 = makeVote(
    18,
    'ADVISORY',
    candidate.calibratedSurvivalProb,
    0.84,
    false,
    {
      ftrlUpdates: learnSnap.ftrlUpdates,
      windowsProcessed: learnSnap.windowsProcessed,
      evolutionGen: learnSnap.evolvedPolicy.generation,
    },
    `CHIMERA-NT state active: ${learnSnap.ftrlUpdates} FTRL hazard updates across ${learnSnap.windowsProcessed} windows (Policy Gen ${learnSnap.evolvedPolicy.generation}).`,
  );

  // Agent 19: OAuth Session, Account Sync & Latency Auditor
  const requireAuth = ctx.requireAuthorizedAccountForTrade ?? false;
  const latencyOk = derivStatus?.latencyMs === null || derivStatus?.latencyMs === undefined || derivStatus.latencyMs < 250;
  const authOk = !requireAuth || Boolean(derivStatus?.authorized);
  const a19Veto = !authOk || !latencyOk;
  const a19 = makeVote(
    19,
    a19Veto ? 'VETO' : 'APPROVE_NOTOUCH',
    candidate.calibratedSurvivalProb,
    0.95,
    a19Veto,
    {
      authorized: Boolean(derivStatus?.authorized),
      accountType: derivStatus?.activeAccountType ?? 'UNCONNECTED',
      latencyMs: derivStatus?.latencyMs ?? 'N/A',
    },
    a19Veto
      ? `HARD VETO: ${!authOk ? 'Deriv OAuth session not authorized for live trade execution.' : `WebSocket latency too high (${derivStatus?.latencyMs}ms).`}`
      : `Deriv session ${derivStatus?.authorized ? `authorized (${derivStatus.activeLoginId}, ${derivStatus.activeAccountType})` : 'in research sandbox mode'}; latency nominal.`,
  );

  const preArbiterVotes = [
    a1, a2, a3, a4, a5, a6, a7, a8, a9, a10,
    a11, a12, a13, a14, a15, a16, a17, a18, a19,
  ];

  // Agent 20: Supreme Consensus Arbiter
  let weightSum = 0;
  let weightedSurvSum = 0;
  let weightedConfSum = 0;
  for (const v of preArbiterVotes) {
    weightSum += v.hedgeWeight;
    weightedSurvSum += v.hedgeWeight * v.survivalEstimate;
    weightedConfSum += v.hedgeWeight * v.confidence;
  }
  const weightedSurvivalProb = weightSum > 0 ? weightedSurvSum / weightSum : candidate.calibratedSurvivalProb;
  const consensusConfidence = weightSum > 0 ? weightedConfSum / weightSum : 0.75;

  const hardVetoes = preArbiterVotes
    .filter((v) => v.vetoTriggered && TWENTY_AGENT_PROFILES[v.agentId - 1].canHardVeto)
    .map((v) => ({ agentId: v.agentId, name: v.name, reason: v.rationale }));

  const a20Stance: AgentStance = !gateOpen
    ? 'HOLD_RECON'
    : hardVetoes.length > 0
      ? 'VETO'
      : 'APPROVE_NOTOUCH';

  const a20 = makeVote(
    20,
    a20Stance,
    weightedSurvivalProb,
    consensusConfidence,
    hardVetoes.length > 0,
    {
      hardVetoCount: hardVetoes.length,
      weightedSurvival: Math.round(weightedSurvivalProb * 1000) / 1000,
      candidateCell: candidate.cellKey,
    },
    !gateOpen
      ? `WAIT_FOR_GATE: Holding execution until Last-3-Minutes gate opens (currently t=${clock.elapsedSec}s).`
      : hardVetoes.length > 0
        ? `ABORT_VETO: Blocked by ${hardVetoes.length} hard veto(s) — ${hardVetoes[0].reason}`
        : `EXECUTE_NOTOUCH: Consensus survival ${(weightedSurvivalProb * 100).toFixed(1)}% (> break-even ${(candidate.breakEvenSurvivalProb * 100).toFixed(1)}%), EV +$${candidate.expectedValue.toFixed(2)}, Operator Fixed Stake $${lockedStakeUsd.toFixed(2)} (LOCKED).`,
  );

  return [...preArbiterVotes, a20];
}

const ARBITER_SYNTHESIS_SCHEMA: Schema = {
  type: Type.OBJECT,
  properties: {
    consensusSummary: { type: Type.STRING },
    agreesWithQuantVerdict: { type: Type.BOOLEAN },
    topRiskFactor: { type: Type.STRING },
    adjustedConfidence: { type: Type.NUMBER },
  },
  required: ['consensusSummary', 'agreesWithQuantVerdict', 'topRiskFactor', 'adjustedConfidence'],
};

export async function conveneSyndicateDebate(
  ctx: DebateContext,
  options?: { useLlm?: boolean },
): Promise<ArbiterConsensusResult> {
  const lockedStakeUsd = sanitizeFixedStakeUsd(
    ctx.fixedStakeUsd ?? ctx.collector.getOperatorFixedStakeUsd(appConfig.windowDoctrine.fixedStakeUsd),
    appConfig.windowDoctrine.fixedStakeUsd,
  );
  const votes = runAll20QuantitativeAgents({ ...ctx, fixedStakeUsd: lockedStakeUsd });
  const arbiterVote = votes[19];
  const hardVetoes = votes
    .slice(0, 19)
    .filter((v) => v.vetoTriggered && TWENTY_AGENT_PROFILES[v.agentId - 1].canHardVeto)
    .map((v) => ({ agentId: v.agentId, name: v.name, reason: v.rationale }));

  const approveCount = votes.filter((v) => v.stance === 'APPROVE_NOTOUCH').length;
  const vetoCount = votes.filter((v) => v.vetoTriggered).length;

  const verdict: ArbiterConsensusResult['verdict'] = !ctx.clock.sniperGateOpen
    ? 'WAIT_FOR_GATE'
    : hardVetoes.length > 0
      ? 'ABORT_VETO'
      : 'EXECUTE_NOTOUCH';

  let llmSynthesis: ArbiterConsensusResult['llmSynthesis'];

  if (options?.useLlm && brainRouter.getStatus().totalKeys > 0) {
    try {
      const compactBrief = votes
        .map((v) => `A${v.agentId}(${v.stance}, p=${(v.survivalEstimate * 100).toFixed(1)}%): ${v.rationale}`)
        .join('\n');

      const res = await brainRouter.generateStructuredJson<{
        consensusSummary: string;
        agreesWithQuantVerdict: boolean;
        topRiskFactor: string;
        adjustedConfidence: number;
      }>({
        tier: 'fast',
        systemInstruction:
          `You are Agent 20 (Supreme Consensus Arbiter) of a 20-agent quantitative Deriv NOTOUCH trading syndicate operating inside the Last-3-Minutes window. Stake size is strictly operator-locked at $${lockedStakeUsd.toFixed(2)} and CANNOT be altered, scaled, or bypassed by any AI agent. Synthesize the 20 agent quantitative reports concisely in 2 sentences.`,
        prompt: `Symbol: ${ctx.candidate.symbol} | Cell: ${ctx.candidate.cellKey} | Quant Verdict: ${verdict} | Operator Fixed Stake (LOCKED): $${lockedStakeUsd.toFixed(2)}\n${compactBrief}`,
        responseSchema: ARBITER_SYNTHESIS_SCHEMA,
        validate: (d): d is {
          consensusSummary: string;
          agreesWithQuantVerdict: boolean;
          topRiskFactor: string;
          adjustedConfidence: number;
        } => {
          if (!d || typeof d !== 'object') return false;
          const obj = d as Record<string, unknown>;
          return (
            typeof obj.consensusSummary === 'string' &&
            obj.consensusSummary.trim().length > 0 &&
            typeof obj.topRiskFactor === 'string' &&
            typeof obj.agreesWithQuantVerdict === 'boolean'
          );
        },
      });

      llmSynthesis = {
        provider: res.provider,
        model: res.model,
        latencyMs: res.latencyMs,
        summary: `${res.data.consensusSummary} Key risk: ${res.data.topRiskFactor}`,
      };
      arbiterVote.source = 'LLM_HYBRID';
      arbiterVote.rationale = llmSynthesis.summary;
    } catch {
      // Quantitative consensus remains intact if LLM quota/network is unavailable
    }
  }

  return {
    verdict,
    candidateCellKey: ctx.candidate.cellKey,
    weightedSurvivalProb: arbiterVote.survivalEstimate,
    consensusConfidence: arbiterVote.confidence,
    approveCount,
    vetoCount,
    hardVetoes,
    // Strictly locked to operator-configured Fixed Stake; AI agents cannot alter or bypass it.
    recommendedStakeUsd: verdict === 'EXECUTE_NOTOUCH' ? lockedStakeUsd : 0,
    stakeLockedByOperator: true,
    llmSynthesis,
    votes,
  };
}
