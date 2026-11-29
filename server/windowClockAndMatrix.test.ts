import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildLast3MinutesMatrixSpecs,
  computeHurstExponent,
  computeReconMetrics,
  evaluateBaselineCell,
  getWindowClockState,
  type TickPoint,
} from './windowClockAndMatrix.ts';

test('getWindowClockState enforces Min 0-2 Recon vs Min 2-5 Last-3-Minutes Sniper Gate', () => {
  const baseSec = 1_700_000_100; // divisible by 300? Let's compute exact multiple
  const windowStartSec = Math.floor(baseSec / 300) * 300;

  const recon = getWindowClockState((windowStartSec + 45) * 1000);
  assert.equal(recon.phase, 'RECONNAISSANCE');
  assert.equal(recon.sniperGateOpen, false);
  assert.equal(recon.elapsedSec, 45);
  assert.equal(recon.remainingSec, 255);

  const early = getWindowClockState((windowStartSec + 120) * 1000);
  assert.equal(early.phase, 'EARLY_LAST_3M');
  assert.equal(early.sniperGateOpen, true);

  const mid = getWindowClockState((windowStartSec + 195) * 1000);
  assert.equal(mid.phase, 'MID_LAST_3M');
  assert.equal(mid.sniperGateOpen, true);

  const ultra = getWindowClockState((windowStartSec + 265) * 1000);
  assert.equal(ultra.phase, 'ULTRA_THETA_CRUSH');
  assert.equal(ultra.sniperGateOpen, true);

  const settling = getWindowClockState((windowStartSec + 298) * 1000);
  assert.equal(settling.phase, 'WINDOW_SETTLING');
  assert.equal(settling.sniperGateOpen, false);
});

test('computeHurstExponent separates trending from mean-reverting series', () => {
  const trending: number[] = [];
  const meanReverting: number[] = [];
  let p = 1000;
  for (let i = 0; i < 80; i += 1) {
    p += 0.35 + (i % 3 === 0 ? 0.1 : 0.05);
    trending.push(p);
    meanReverting.push(1000 + (i % 2 === 0 ? 0.6 : -0.6));
  }
  const hTrend = computeHurstExponent(trending);
  const hMeanRev = computeHurstExponent(meanReverting);
  assert.ok(hTrend > 0.65, `Expected trending Hurst > 0.65, got ${hTrend}`);
  assert.ok(hMeanRev < 0.35, `Expected mean-reverting Hurst < 0.35, got ${hMeanRev}`);
});

test('buildLast3MinutesMatrixSpecs and evaluateBaselineCell produce full 8D matrix', () => {
  const windowId = 1_700_000_100 - (1_700_000_100 % 300);
  const ticks: TickPoint[] = [];
  for (let s = 0; s <= 150; s += 2) {
    ticks.push({
      epochMs: (windowId + s) * 1000,
      quote: 1000 + Math.sin(s / 15) * 0.8 + s * 0.01,
    });
  }

  const clock = getWindowClockState((windowId + 150) * 1000);
  const metrics = computeReconMetrics('R_100', windowId, ticks, clock.nowMs);
  assert.ok(metrics.reconHigh > metrics.reconLow);
  assert.ok(metrics.sigmaFirst120s > 0);

  const specs = buildLast3MinutesMatrixSpecs({ symbol: 'R_100', clock, metrics, stakeUsd: 10 });
  assert.ok(specs.length >= 36, `Expected >= 36 matrix cells, got ${specs.length}`);

  const evalCell = evaluateBaselineCell({ spec: specs[0], metrics, stakeUsd: 10 });
  assert.ok(evalCell.fptSurvivalProb > 0 && evalCell.fptSurvivalProb <= 1);
  assert.ok(evalCell.estimatedPayout > evalCell.askPrice);
});
