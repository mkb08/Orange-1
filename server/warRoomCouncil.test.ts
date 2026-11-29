import test from 'node:test';
import assert from 'node:assert/strict';
import { SyndicateDataCollector } from './dataCollector.ts';
import { ChimeraSelfLearningEngine } from './selfLearningEngine.ts';
import { buildMatrixHeatmapCells, WarRoomCouncilOrchestrator } from './warRoomCouncil.ts';
import {
  buildLast3MinutesMatrixSpecs,
  computeReconMetrics,
  getWindowClockState,
  type TickPoint,
} from './windowClockAndMatrix.ts';

test('WarRoomCouncil holds during Min 0-2 Recon, enters in Last-3-Min, and completes CHIMERA-NT autopsy at window close', async () => {
  const collector = new SyndicateDataCollector(':memory:');
  const engine = new ChimeraSelfLearningEngine(collector);
  const council = new WarRoomCouncilOrchestrator(collector, engine);

  council.configure({ symbol: 'R_100', scenario: 'theta_compression', executionMode: 'PAPER_SANDBOX' });

  // Advance to t=90s (still inside Min 0-2 Reconnaissance)
  const reconSnap = await council.stepCycle(90);
  assert.equal(reconSnap.clock.sniperGateOpen, false);
  assert.equal(reconSnap.activePosition, null);
  assert.equal(reconSnap.closedPositions.length, 0);

  // Advance through the rest of the 300s window
  for (let i = 0; i < 14; i += 1) {
    await council.stepCycle(15);
  }

  const postSnap = council.getSnapshot();
  assert.ok(postSnap.learningSummary.windowsProcessed >= 1);
  assert.ok(postSnap.lastAutopsy !== null);
  assert.ok(postSnap.closedPositions.length >= 1, 'Should have executed and settled a Last-3-Min trade');
  assert.ok(postSnap.heatmapCells.length > 0, 'Should populate Config Matrix Heatmap cells');
});

test('Agent 16 active guardian loop executes emergency rescue on sudden spike toward UPPER barrier', async () => {
  const collector = new SyndicateDataCollector(':memory:');
  const engine = new ChimeraSelfLearningEngine(collector);
  const council = new WarRoomCouncilOrchestrator(collector, engine);

  council.configure({ symbol: 'R_100', scenario: 'theta_compression', executionMode: 'PAPER_SANDBOX' });

  // Step to t=135s where Last-3-Min gate opens and trade is placed
  for (let i = 0; i < 9; i += 1) {
    await council.stepCycle(15);
  }
  const midSnap = council.getSnapshot();
  assert.ok(midSnap.activePosition, 'Expected an open NOTOUCH position after t=135s');

  const pos = midSnap.activePosition!;
  // Inject a sudden tick moving 85% of the way toward the barrier (without breaching)
  const nearBarrierSpot =
    pos.direction === 'UPPER'
      ? pos.barrierPrice - Math.abs(pos.barrierPrice - pos.entrySpot) * 0.14
      : pos.barrierPrice + Math.abs(pos.entrySpot - pos.barrierPrice) * 0.14;

  const afterShock = await council.stepCycle(2, nearBarrierSpot);
  assert.equal(afterShock.activePosition, null, 'Agent 16 should have closed the threatened contract');
  assert.equal(afterShock.closedPositions[0].status, 'EARLY_SELL_RESCUE');
  assert.ok(afterShock.earlyRescueSaves >= 1);
});

test('buildMatrixHeatmapCells deduplicates into crisp directional/offset/duration grid', () => {
  const collector = new SyndicateDataCollector(':memory:');
  const engine = new ChimeraSelfLearningEngine(collector);
  const windowId = 1_700_000_400;
  const ticks: TickPoint[] = [];
  let spot = 1000;
  for (let s = 0; s <= 165; s += 2) {
    spot += s < 120 ? Math.sin(s / 8) * 0.45 : Math.sin(s / 8) * 0.12;
    ticks.push({ epochMs: (windowId + s) * 1000, quote: Math.round(spot * 1000) / 1000 });
  }
  const clock = getWindowClockState((windowId + 165) * 1000);
  const metrics = computeReconMetrics('R_100', windowId, ticks, clock.nowMs);
  const specs = buildLast3MinutesMatrixSpecs({ symbol: 'R_100', clock, metrics });
  const ranked = engine.evaluateAndRankMatrix({ specs, metrics });
  const cells = buildMatrixHeatmapCells(ranked);

  assert.ok(cells.length >= 12);
  assert.ok(cells.some((c) => c.direction === 'UPPER'));
  assert.ok(cells.some((c) => c.direction === 'LOWER'));
});
