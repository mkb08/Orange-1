import test from 'node:test';
import assert from 'node:assert/strict';
import {
  conveneSyndicateDebate,
  evaluateAgent16Guardian,
  runAll20QuantitativeAgents,
  TWENTY_AGENT_PROFILES,
} from './agentsNotouch.ts';
import { SyndicateDataCollector } from './dataCollector.ts';
import { ChimeraSelfLearningEngine } from './selfLearningEngine.ts';
import {
  buildLast3MinutesMatrixSpecs,
  computeReconMetrics,
  getWindowClockState,
  type TickPoint,
} from './windowClockAndMatrix.ts';

function buildTicks(windowId: number, mode: 'compression' | 'magnet_up', upToSec: number): TickPoint[] {
  const ticks: TickPoint[] = [];
  let spot = 1000;
  for (let s = 0; s <= upToSec; s += 2) {
    if (mode === 'compression') {
      spot += s < 120 ? Math.sin(s / 8) * 0.45 : Math.sin(s / 8) * 0.12;
    } else {
      // Sweeps up to 1005 at s=60, drops, then rushes back toward 1004.8 at s=150
      if (s < 60) spot += 0.16;
      else if (s < 110) spot -= 0.08;
      else spot += 0.13;
    }
    ticks.push({ epochMs: (windowId + s) * 1000, quote: Math.round(spot * 1000) / 1000 });
  }
  return ticks;
}

test('TWENTY_AGENT_PROFILES contains exactly 20 distinct specialized agents', () => {
  assert.equal(TWENTY_AGENT_PROFILES.length, 20);
  const ids = new Set(TWENTY_AGENT_PROFILES.map((a) => a.id));
  assert.equal(ids.size, 20);
});

test('Agent 1 enforces Min 0-2 Reconnaissance hold before t=120s', async () => {
  const collector = new SyndicateDataCollector(':memory:');
  const engine = new ChimeraSelfLearningEngine(collector);
  const windowId = 1_700_000_100 - (1_700_000_100 % 300);
  const ticks = buildTicks(windowId, 'compression', 75);
  const clock = getWindowClockState((windowId + 75) * 1000);
  const metrics = computeReconMetrics('R_100', windowId, ticks, clock.nowMs);
  const specs = buildLast3MinutesMatrixSpecs({ symbol: 'R_100', clock, metrics });
  const ranked = engine.evaluateAndRankMatrix({ specs, metrics });

  const result = await conveneSyndicateDebate({
    clock,
    metrics,
    candidate: ranked[0],
    allRankedCells: ranked,
    collector,
    learningEngine: engine,
  });

  assert.equal(result.votes.length, 20);
  assert.equal(result.verdict, 'WAIT_FOR_GATE');
  assert.equal(result.votes[0].stance, 'HOLD_RECON');
  assert.equal(result.recommendedStakeUsd, 0);
});

test('Last-3-Minutes compression setup achieves EXECUTE_NOTOUCH consensus across 20 agents', async () => {
  const collector = new SyndicateDataCollector(':memory:');
  const engine = new ChimeraSelfLearningEngine(collector);
  const windowId = 1_700_000_400 - (1_700_000_400 % 300);
  const ticks = buildTicks(windowId, 'compression', 165);
  const clock = getWindowClockState((windowId + 165) * 1000);
  const metrics = computeReconMetrics('R_100', windowId, ticks, clock.nowMs);
  const specs = buildLast3MinutesMatrixSpecs({ symbol: 'R_100', clock, metrics });
  const ranked = engine.evaluateAndRankMatrix({ specs, metrics });

  const result = await conveneSyndicateDebate({
    clock,
    metrics,
    candidate: ranked[0],
    allRankedCells: ranked,
    collector,
    learningEngine: engine,
  });

  assert.equal(result.votes.length, 20);
  assert.equal(result.verdict, 'EXECUTE_NOTOUCH');
  assert.ok(result.recommendedStakeUsd > 0);
  assert.ok(result.weightedSurvivalProb > 0.65);
});

test('Agent 8 vetoes barriers facing an un-swept liquidity magnet', () => {
  const collector = new SyndicateDataCollector(':memory:');
  const engine = new ChimeraSelfLearningEngine(collector);
  const windowId = 1_700_000_700 - (1_700_000_700 % 300);
  const ticks = buildTicks(windowId, 'magnet_up', 155);
  const clock = getWindowClockState((windowId + 155) * 1000);
  const metrics = computeReconMetrics('R_100', windowId, ticks, clock.nowMs);
  assert.equal(metrics.unSweptHighMagnet, true);

  const specs = buildLast3MinutesMatrixSpecs({ symbol: 'R_100', clock, metrics });
  const ranked = engine.evaluateAndRankMatrix({ specs, metrics });
  const upperCell = ranked.find((c) => c.direction === 'UPPER')!;

  const votes = runAll20QuantitativeAgents({
    clock,
    metrics,
    candidate: upperCell,
    allRankedCells: ranked,
    collector,
    learningEngine: engine,
  });
  const agent8 = votes.find((v) => v.agentId === 8)!;
  assert.equal(agent8.vetoTriggered, true);
  assert.equal(agent8.stance, 'VETO');
});

test('Agent 16 Guardian triggers early profit sell and emergency barrier rescue accurately', () => {
  const profitDecision = evaluateAgent16Guardian({
    contractId: 991,
    symbol: 'R_100',
    direction: 'UPPER',
    entrySpot: 1000,
    currentSpot: 999.5,
    barrierPrice: 1005,
    buyPrice: 10,
    bidPrice: 12.2,
    payout: 13.0,
    remainingSec: 25,
    recentTickVelocity: -0.02,
    sigmaPerSqrtSec: 0.1,
    takeProfitResalePct: 0.70,
  });
  assert.equal(profitDecision.shouldSell, true);
  assert.equal(profitDecision.action, 'SELL_EARLY_PROFIT');

  const rescueDecision = evaluateAgent16Guardian({
    contractId: 992,
    symbol: 'R_100',
    direction: 'UPPER',
    entrySpot: 1000,
    currentSpot: 1004.2,
    barrierPrice: 1005,
    buyPrice: 10,
    bidPrice: 4.1,
    payout: 13.0,
    remainingSec: 80,
    recentTickVelocity: 0.2,
    sigmaPerSqrtSec: 0.2,
    rescueProximityRatio: 0.25,
  });
  assert.equal(rescueDecision.shouldSell, true);
  assert.equal(rescueDecision.action, 'SELL_EARLY_RESCUE');
});
