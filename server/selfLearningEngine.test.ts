import test from 'node:test';
import assert from 'node:assert/strict';
import { makeTestCollector } from './testUtils.ts';
import { ChimeraSelfLearningEngine } from './selfLearningEngine.ts';
import {
  buildLast3MinutesMatrixSpecs,
  computeReconMetrics,
  getWindowClockState,
  type TickPoint,
} from './windowClockAndMatrix.ts';

function generateSyntheticM5Ticks(windowId: number, mode: 'calm' | 'spike_up'): TickPoint[] {
  const ticks: TickPoint[] = [];
  let price = 1000;
  for (let s = 0; s <= 300; s += 1) {
    if (mode === 'calm') {
      price += Math.sin(s / 10) * 0.05;
    } else {
      // Calm recon, then violent upward spike in last 3 minutes
      price += s < 120 ? Math.sin(s / 10) * 0.05 : 0.25;
    }
    ticks.push({ epochMs: (windowId + s) * 1000, quote: Math.round(price * 1000) / 1000 });
  }
  return ticks;
}

test('ChimeraSelfLearningEngine runs Counterfactual Shadow Replay and persists lessons to the ledger', async (t) => {
  const collector = await makeTestCollector(t);
  const engine = new ChimeraSelfLearningEngine(collector);
  await engine.init();

  const windowId = 1_700_000_100 - (1_700_000_100 % 300);
  const calmTicks = generateSyntheticM5Ticks(windowId, 'calm');
  collector.insertTicksBatch('R_100', windowId, calmTicks);

  const votes = Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? 0.92 : 0.55));
  const report = engine.processCompletedWindow({
    symbol: 'R_100',
    windowId,
    ticks: calmTicks,
    tradedCount: 0,
    agentVotesForWindow: votes,
  });

  assert.ok(report.counterfactualRowsCount > 40);
  assert.ok(report.survivedCount > 0);
  assert.equal(report.lesson.windowId, windowId);

  const stats = collector.getCorpusStats();
  assert.equal(stats.totalWindows, 1);
  assert.equal(stats.totalLessons, 1);
  assert.equal(stats.totalCounterfactuals, report.counterfactualRowsCount);

  // Verify persistence across reload
  const reloaded = new ChimeraSelfLearningEngine(collector);
  await reloaded.init();
  const snap = reloaded.getStateSnapshot();
  assert.equal(snap.windowsProcessed, 1);
  assert.ok(snap.ftrlUpdates > 0);
  assert.ok(Object.keys(snap.bayesianBuckets).length > 0);
  assert.ok(Object.keys(snap.banditArms).length > 0);
});

test('Counterfactual replay catches barrier touches during upward spike and updates Hedge weights', async (t) => {
  const collector = await makeTestCollector(t);
  const engine = new ChimeraSelfLearningEngine(collector);

  const windowId = 1_700_000_400 - (1_700_000_400 % 300);
  const spikeTicks = generateSyntheticM5Ticks(windowId, 'spike_up');

  const report = engine.processCompletedWindow({
    symbol: 'R_100',
    windowId,
    ticks: spikeTicks,
  });

  // Violent upward spike must breach UPPER barriers
  assert.ok(report.touchedCount > 0, 'Expected some UPPER counterfactual barriers to be touched during spike');

  // Agent 0 predicts survival accurately (0.95 when outcome=true), Agent 1 predicts wrong (0.10)
  const before = engine.getStateSnapshot().agentWeights;
  const votes = Array.from({ length: 20 }, (_, i) => (i === 0 ? 0.95 : i === 1 ? 0.1 : 0.6));
  const after = engine.updateAgentCredibilityWeights(votes, true);
  assert.ok(after[0] > after[1], `Accurate agent weight (${after[0]}) must exceed inaccurate (${after[1]})`);
  assert.notEqual(before[0], after[0]);
});

test('evaluateAndRankMatrix enforces Symbolic Veto rules on vol expansion spikes', async (t) => {
  const collector = await makeTestCollector(t);
  const engine = new ChimeraSelfLearningEngine(collector);

  const windowId = 1_700_000_700 - (1_700_000_700 % 300);
  const ticks: TickPoint[] = [];
  let spot = 1000;
  for (let s = 0; s <= 150; s += 1) {
    // Ultra quiet first 120s, then sudden 3x volatility burst at 121-150s
    spot += s <= 120 ? (s % 2 === 0 ? 0.02 : -0.02) : (s % 2 === 0 ? 0.8 : -0.75);
    ticks.push({ epochMs: (windowId + s) * 1000, quote: spot });
  }

  const clock = getWindowClockState((windowId + 150) * 1000);
  const metrics = computeReconMetrics('R_100', windowId, ticks, clock.nowMs);
  assert.ok(metrics.volCompressionRatio > 1.75, `Expected vol ratio > 1.75, got ${metrics.volCompressionRatio}`);

  const specs = buildLast3MinutesMatrixSpecs({ symbol: 'R_100', clock, metrics });
  const ranked = engine.evaluateAndRankMatrix({ specs, metrics });
  const tightCells = ranked.filter((r) => r.offsetTier === 'TIGHT');
  assert.ok(tightCells.every((c) => c.vetoed), 'Expected TIGHT cells to be vetoed during vol expansion spike');
});
