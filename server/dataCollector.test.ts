import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { SyndicateDataCollector, type StoredTradeRecord } from './dataCollector.ts';
import { makeTestCollector, sharedPglite } from './testUtils.ts';

const NOW = 1_760_000_000_000;
/** Ticks are pruned by wall-clock age, so tick fixtures must be "recent" relative to Date.now(). */
const RECENT_WINDOW = Math.floor((Date.now() - 60_000) / 1000 / 300) * 300;

function paperTrade(contractId: number, overrides: Partial<StoredTradeRecord> = {}): StoredTradeRecord {
  return {
    contractId,
    windowId: 1_760_000_000,
    symbol: 'R_100',
    accountLoginId: 'VRTC123',
    accountType: 'demo',
    barrier: '+0.0035',
    direction: 'UPPER',
    entryElapsedSec: 150,
    durationSpec: '5t',
    stake: 10,
    payout: 0,
    entrySpot: 1120.25,
    exitSpot: 1120.25,
    outcome: 'WON',
    pnl: 8.2,
    maeDistance: 0.0012,
    maeRatio: 0.34,
    bestEntrySec: 160,
    autopsySummary: 'won',
    createdAt: NOW - 300_000,
    closedAt: NOW,
    ...overrides,
  };
}

function liveTrade(contractId: number, overrides: Partial<StoredTradeRecord> = {}): StoredTradeRecord & { source: 'DERIV_IMPORT' } {
  return {
    ...paperTrade(contractId, overrides),
    mode: 'LIVE_DERIV',
    source: 'DERIV_IMPORT',
    ...overrides,
  } as StoredTradeRecord & { source: 'DERIV_IMPORT' };
}

/** A second collector over the same database: everything it reports comes from SQL, not from A's mirror. */
async function reopen(schema: string, t: { after: (fn: () => unknown) => void }, options: { flushIntervalMs?: number } = {}) {
  const collector = new SyndicateDataCollector({ pgliteInstance: await sharedPglite(), schema, ...options });
  await collector.init();
  t.after(() => collector.dispose());
  return collector;
}

test('dataCollector: ledger upsert keeps one row per contract and applies the COALESCE(position_json) rule', async (t) => {
  const db = await sharedPglite();
  await db.exec('DROP SCHEMA IF EXISTS upsert CASCADE');
  const collector = new SyndicateDataCollector({ pgliteInstance: db, schema: 'upsert' });
  await collector.init();
  t.after(() => collector.dispose());

  collector.recordTradeAutopsy(paperTrade(70001, { outcome: 'OPEN', pnl: 0, positionJson: '{"a":1}', closedAt: 0 }));
  collector.recordTradeAutopsy(paperTrade(70001, { outcome: 'LOST', pnl: -10, positionJson: null, closedAt: NOW }));
  collector.recordTradeAutopsy(paperTrade(70001, { outcome: 'LOST', pnl: -10, positionJson: '{"a":2}', closedAt: NOW }));
  await collector.flush();

  for (const c of [collector, await reopen('upsert', t)]) {
    const rows = c.getTrades({ includeOpen: true });
    assert.equal(rows.length, 1, 'one row per contract');
    assert.equal(rows[0].outcome, 'LOST');
    assert.equal(rows[0].pnl, -10);
    assert.equal(rows[0].positionJson, '{"a":2}', 'a later non-null snapshot replaces the stored one');
    assert.equal(rows[0].mode, 'PAPER_SANDBOX');
    assert.equal(rows[0].source, 'WARROOM');
  }
});

test('dataCollector: Deriv settlement is authoritative for LIVE rows but preserves War Room metadata', async (t) => {
  const collector = await makeTestCollector(t);

  // War Room opened and closed the live contract with its own (estimated) figures.
  collector.recordTradeAutopsy(
    paperTrade(22283469399, { mode: 'LIVE_DERIV', source: 'WARROOM', outcome: 'WON', pnl: 7.95, payout: 17.95, autopsySummary: 'WR autopsy', cellKey: 'U+0.0035/5t', positionJson: '{"wr":true}' }),
  );
  // Deriv's profit_table disagrees on the numbers: Deriv wins, War Room narrative survives.
  collector.recordDerivSettledContract(
    liveTrade(22283469399, { pnl: 8.05, payout: 18.05, stake: 10, outcome: 'WON', autopsySummary: 'deriv import', positionJson: null, symbol: 'R_100' }),
  );
  // A contract Deriv knows about but the War Room never opened.
  collector.recordDerivSettledContract(liveTrade(22283469400, { pnl: -10, outcome: 'LOST', stake: 10, payout: 0, autopsySummary: 'deriv import' }));

  const tracked = collector.getTrade(22283469399);
  assert.ok(tracked);
  assert.equal(tracked.pnl, 8.05, 'Deriv profit overrides the estimate');
  assert.equal(tracked.payout, 18.05);
  assert.equal(tracked.source, 'WARROOM', 'origin is not rewritten');
  assert.equal(tracked.mode, 'LIVE_DERIV');
  assert.equal(tracked.autopsySummary, 'WR autopsy', 'War Room autopsy preserved');
  assert.equal(tracked.positionJson, '{"wr":true}', 'War Room position snapshot preserved');
  assert.equal(tracked.cellKey, 'U+0.0035/5t');

  const imported = collector.getTrade(22283469400);
  assert.ok(imported);
  assert.equal(imported.source, 'DERIV_IMPORT');
  assert.equal(imported.mode, 'LIVE_DERIV');
  assert.equal(imported.pnl, -10);
  assert.equal(imported.autopsySummary, 'deriv import');

  const totals = collector.getTradeTotals('LIVE_DERIV');
  assert.deepEqual(totals, { count: 2, pnlUsd: 8.05 - 10, wins: 1, losses: 1, earlyProfitSaves: 0, earlyRescueSaves: 0 });
  assert.deepEqual(collector.getTradeTotals('PAPER_SANDBOX'), { count: 0, pnlUsd: 0, wins: 0, losses: 0, earlyProfitSaves: 0, earlyRescueSaves: 0 });
});

test('dataCollector: totals exclude OPEN rows, count early sells only for War Room rows, and paper ids ignore live ids', async (t) => {
  const collector = await makeTestCollector(t);
  collector.recordTradeAutopsy(paperTrade(70001, { outcome: 'EARLY_SELL_PROFIT', pnl: 3.5 }));
  collector.recordTradeAutopsy(paperTrade(70002, { outcome: 'EARLY_SELL_RESCUE', pnl: -2 }));
  collector.recordTradeAutopsy(paperTrade(70003, { outcome: 'OPEN', pnl: 0 }));
  collector.recordDerivSettledContract(liveTrade(22283469399, { outcome: 'EARLY_SELL_PROFIT', pnl: 1 }));
  collector.recordTradeAutopsy(paperTrade(1_500_000_000, { outcome: 'WON', pnl: 1 }));

  const totals = collector.getTradeTotals('PAPER_SANDBOX');
  assert.equal(totals.count, 3, 'open rows are excluded');
  assert.equal(totals.earlyProfitSaves, 1);
  assert.equal(totals.earlyRescueSaves, 1);
  assert.equal(collector.getTradeTotals('LIVE_DERIV').earlyProfitSaves, 0, 'Deriv imports are not Agent 16 saves');
  assert.equal(collector.getOpenTrades('PAPER_SANDBOX').length, 1);
  assert.equal(collector.getOpenTrades('LIVE_DERIV').length, 0);
  assert.equal(collector.getMaxPaperContractId(), 70003, 'ids >= 1e9 and live contracts never seed the paper sequence');
  assert.deepEqual(collector.getTrades({ mode: 'PAPER_SANDBOX', limit: 3 }).map((r) => r.contractId), [1_500_000_000, 70002, 70001], 'closed_at DESC, contract_id DESC');
  assert.deepEqual(collector.getTrades({ mode: 'PAPER_SANDBOX', includeOpen: true, limit: 500 }).map((r) => r.contractId), [1_500_000_000, 70003, 70002, 70001], 'ORDER BY closed_at DESC, contract_id DESC (ties on closed_at break by id)');
});

test('dataCollector: operator stake falls back to env value until the operator saves one, then persists', async (t) => {
  const db = await sharedPglite();
  await db.exec('DROP SCHEMA IF EXISTS stake CASCADE');
  const collector = new SyndicateDataCollector({ pgliteInstance: db, schema: 'stake', flushIntervalMs: 3_600_000 });
  await collector.init();
  t.after(() => collector.dispose());
  assert.equal(collector.getOperatorFixedStakeUsd(27.5), 27.5, 'no saved stake -> caller fallback (env FIXED_STAKE_USD)');
  assert.equal(collector.getOperatorFixedStakeUsd(10), 10);
  assert.equal(collector.setOperatorFixedStakeUsd(27.5), 27.5);
  assert.equal(collector.getOperatorFixedStakeUsd(10), 27.5);
  assert.equal(collector.pendingWrites, 0, 'operator config commits immediately (urgent)');

  const reopened = await reopen('stake', t);
  assert.equal(reopened.getOperatorFixedStakeUsd(10), 27.5, 'persisted across restarts');
});

test('dataCollector: in-memory mirror agrees with a collector re-opened from the database', async (t) => {
  const db = await sharedPglite();
  await db.exec('DROP SCHEMA IF EXISTS parity CASCADE');
  const a = new SyndicateDataCollector({ pgliteInstance: db, schema: 'parity' });
  await a.init();
  t.after(() => a.dispose());

  a.upsertCompletedWindow({ metrics: { windowId: 1_760_000_000, symbol: 'R_100', openSpot: 1120, reconHigh: 1121, reconLow: 1119, sigmaFirst120s: 0.4, hurstExponent: 0.5 } as never, finalHigh: 1122, finalLow: 1118, closeSpot: 1120.5, finalSigma: 0.45, regimeLabel: 'theta_compression' });
  a.upsertCompletedWindow({ metrics: { windowId: 1_760_000_000, symbol: 'R_100', openSpot: 1120, reconHigh: 1121, reconLow: 1119, sigmaFirst120s: 0.4, hurstExponent: 0.5 } as never, finalHigh: 1123, finalLow: 1118, closeSpot: 1120.5, finalSigma: 0.45, regimeLabel: 'theta_compression' });
  a.recordTradeAutopsy(paperTrade(70001, { outcome: 'WON', pnl: 8.2 }));
  a.recordTradeAutopsy(paperTrade(70002, { outcome: 'LOST', pnl: -10, windowId: 1_760_000_300 }));
  a.recordDerivSettledContract(liveTrade(22283469399, { outcome: 'WON', pnl: 8.05, windowId: 1_760_000_300 }));
  a.insertTick('R_100', { epochMs: RECENT_WINDOW * 1000, quote: 1120.25 }, RECENT_WINDOW - 300, 0);
  a.insertTicksBatch('R_100', RECENT_WINDOW, [
    { epochMs: (RECENT_WINDOW + 1) * 1000, quote: 1120.3 },
    { epochMs: (RECENT_WINDOW + 2) * 1000, quote: 1120.4 },
  ]);
  a.insertCounterfactualReplays([
    { windowId: 1_760_000_000, symbol: 'R_100', cellKey: 'U+0.0035/5t', entrySec: 150, barrier: '+0.0035', direction: 'UPPER', durationSec: 300, survived: true, maeDistance: 0.001, simulatedEv: 0.2, optimalExitSec: 200 },
    { windowId: 1_760_000_000, symbol: 'R_100', cellKey: 'U+0.0035/5t', entrySec: 160, barrier: '+0.0035', direction: 'UPPER', durationSec: 300, survived: false, maeDistance: 0.003, simulatedEv: -0.4, optimalExitSec: 160 },
    { windowId: 1_760_000_000, symbol: 'R_100', cellKey: 'L-0.0040/5t', entrySec: 150, barrier: '-0.0040', direction: 'LOWER', durationSec: 300, survived: true, maeDistance: 0.0005, simulatedEv: 0.5, optimalExitSec: 200 },
    { windowId: 1_760_000_000, symbol: 'R_75', cellKey: 'U+0.0035/5t', entrySec: 150, barrier: '+0.0035', direction: 'UPPER', durationSec: 300, survived: false, maeDistance: 0.006, simulatedEv: -0.9, optimalExitSec: 150 },
  ]);
  a.saveWindowLesson({ windowId: 1_760_000_000, symbol: 'R_100', tradedCount: 1, counterfactualCells: 3, counterfactualWinRate: 0.6667, bestCellKey: 'L-0.0040/5t', bestEntrySec: 150, summaryText: 'lower side held', ruleUpdatesJson: '[]', createdAt: NOW });
  a.saveWindowLesson({ windowId: 1_760_000_000, symbol: 'R_100', tradedCount: 1, counterfactualCells: 3, counterfactualWinRate: 0.6667, bestCellKey: 'L-0.0040/5t', bestEntrySec: 150, summaryText: 'lower side held (revised)', ruleUpdatesJson: '[]', createdAt: NOW + 1 });
  a.saveWindowLesson({ windowId: 1_760_000_300, symbol: 'R_100', tradedCount: 2, counterfactualCells: 0, counterfactualWinRate: 0, bestCellKey: '', bestEntrySec: 0, summaryText: 'older', ruleUpdatesJson: '[]', createdAt: NOW - 1000 });
  a.saveLearningState('chimera_nt_v1', { windowsProcessed: 7, nested: { ok: true } });
  a.recordMatrixEvaluation({ windowId: 1, symbol: 'R_100', elapsedSec: 150, cellKey: 'x', archetype: 'a', barrier: '+0.0035', durationSpec: '5t', askPrice: 0.4, payout: 1, fptProb: 0.6, calibratedProb: 0.55, ev: 0.1, wasTraded: false, vetoReason: null });
  await a.flush();

  const b = await reopen('parity', t);
  assert.deepEqual(b.getTrades({ includeOpen: true, limit: 500 }), a.getTrades({ includeOpen: true, limit: 500 }));
  assert.deepEqual(b.getTradeTotals('PAPER_SANDBOX'), a.getTradeTotals('PAPER_SANDBOX'));
  assert.deepEqual(b.getTradeTotals('LIVE_DERIV'), a.getTradeTotals('LIVE_DERIV'));
  assert.equal(b.getMaxPaperContractId(), a.getMaxPaperContractId());
  assert.deepEqual(b.getTrade(22283469399), a.getTrade(22283469399));
  assert.deepEqual(b.getRecentLessons(12), a.getRecentLessons(12));
  assert.deepEqual(b.getRecentLessons(12).map((l) => l.summaryText), ['lower side held (revised)', 'older']);
  assert.deepEqual(b.getCorpusStats(), { totalWindows: 1, totalTicks: 3, totalTrades: 3, totalCounterfactuals: 4, totalLessons: 2 });
  assert.deepEqual(a.getCorpusStats(), b.getCorpusStats());

  // Per-cell statistics: SQL GROUP BY (B) vs incremental sums (A).
  const near = (x: number, y: number) => Math.abs(x - y) < 1e-9;
  for (const symbol of [undefined, 'R_100', 'R_75']) {
    const fromSql = b.queryHistoricalMatrixMatches(symbol, 100);
    const fromMirror = a.queryHistoricalMatrixMatches(symbol, 100);
    assert.equal(fromSql.length, fromMirror.length);
    fromSql.forEach((row, i) => {
      assert.equal(row.cellKey, fromMirror[i].cellKey);
      assert.equal(row.sampleCount, fromMirror[i].sampleCount);
      assert.ok(near(row.winRate, fromMirror[i].winRate) && near(row.avgSimulatedEv, fromMirror[i].avgSimulatedEv) && near(row.avgMaeDistance, fromMirror[i].avgMaeDistance));
    });
  }
  const r100 = b.queryHistoricalMatrixMatches('R_100', 5);
  assert.deepEqual(r100.map((r) => [r.cellKey, r.sampleCount]), [['L-0.0040/5t', 1], ['U+0.0035/5t', 2]], 'best average simulated EV first');
  assert.equal(b.queryHistoricalMatrixMatches(undefined, 5).find((r) => r.cellKey === 'U+0.0035/5t')?.sampleCount, 3, 'overall = all symbols');

  assert.deepEqual(await b.loadLearningState('chimera_nt_v1'), { windowsProcessed: 7, nested: { ok: true } });
  assert.deepEqual(await a.getWindowTicks('R_100', RECENT_WINDOW), [
    { epochMs: (RECENT_WINDOW + 1) * 1000, quote: 1120.3 },
    { epochMs: (RECENT_WINDOW + 2) * 1000, quote: 1120.4 },
  ]);
  assert.equal(a.getCorpusStats().totalTicks, 3, 'reading ticks from the database does not disturb the mirror');
  assert.equal(a.pendingWrites, 0);
});

test('dataCollector: periodic flush batches paper writes while live Deriv rows commit immediately', async (t) => {
  const db = await sharedPglite();
  await db.exec('DROP SCHEMA IF EXISTS periodic CASCADE');
  const a = new SyndicateDataCollector({ pgliteInstance: db, schema: 'periodic', flushIntervalMs: 3_600_000 });
  await a.init();
  t.after(() => a.dispose());

  a.insertTick('R_100', { epochMs: NOW, quote: 1 }, 1_760_000_000, 0);
  a.recordTradeAutopsy(paperTrade(70001, { outcome: 'WON', pnl: 8.2 }));
  assert.equal(a.pendingWrites, 2, 'paper writes wait for the periodic flush (or the next read/shutdown)');
  assert.equal(a.getTrade(70001)?.pnl, 8.2, 'reads observe queued writes immediately (mirror)');
  assert.equal(a.getCorpusStats().totalTicks, 1);

  a.recordDerivSettledContract(liveTrade(22283469399, { outcome: 'WON', pnl: 8.05 }));
  await a.flush();
  assert.equal(a.pendingWrites, 0);

  const b = await reopen('periodic', t, { flushIntervalMs: 3_600_000 });
  assert.equal(b.getTrade(70001)?.pnl, 8.2);
  assert.equal(b.getTrade(22283469399)?.pnl, 8.05);
});

test('dataCollector: retention prunes old ticks and matrix evaluations but never learning data', async (t) => {
  const db: PGlite = await sharedPglite();
  await db.exec('DROP SCHEMA IF EXISTS retention CASCADE');
  const a = new SyndicateDataCollector({ pgliteInstance: db, schema: 'retention', tickRetentionDays: 7, matrixEvalRetentionDays: 30 });
  await a.init();
  t.after(() => a.dispose());
  const eightDays = 8 * 24 * 60 * 60 * 1000;
  a.insertTick('R_100', { epochMs: Date.now() - eightDays, quote: 1 }, 1, 0);
  a.insertTick('R_100', { epochMs: RECENT_WINDOW * 1000, quote: 2 }, RECENT_WINDOW, 0);
  a.recordMatrixEvaluation({ windowId: 1, symbol: 'R_100', elapsedSec: 1, cellKey: 'x', archetype: 'a', barrier: 'b', durationSpec: '5t', askPrice: 0.4, payout: 1, fptProb: 0.5, calibratedProb: 0.5, ev: 0, wasTraded: false });
  a.saveWindowLesson({ windowId: 1, symbol: 'R_100', tradedCount: 0, counterfactualCells: 0, counterfactualWinRate: 0, bestCellKey: '', bestEntrySec: 0, summaryText: 'old lesson', ruleUpdatesJson: '[]', createdAt: NOW - eightDays });
  await a.flush();
  assert.equal(a.getCorpusStats().totalTicks, 2);

  const b = await reopen('retention', t);
  assert.deepEqual(await b.getWindowTicks('R_100', 1), [], 'tick older than the retention window is gone');
  assert.equal((await b.getWindowTicks('R_100', RECENT_WINDOW)).length, 1);
  assert.equal(b.getCorpusStats().totalTicks, 1);
  assert.equal(b.getCorpusStats().totalTicks, 1, 'counter follows the prune');
  assert.equal(b.getCorpusStats().totalLessons, 1, 'lessons are never pruned');
  const evals = (await db.query(`SELECT COUNT(*)::int AS c FROM signals_and_matrix_evals`)).rows[0] as { c: number };
  assert.equal(Number(evals?.c ?? -1), 1, 'matrix evaluations within the retention window are kept');
});

// ------------------------------------------------------------------------------------------------------
// Wire-level check of the production driver path: the `pg` pool talking the Postgres wire protocol
// (PGlite's socket server stands in for Neon). Everything above runs in-process; this proves the SQL,
// the BIGINT/numeric string coercions and the pooled transaction path behave identically over TCP.
// ------------------------------------------------------------------------------------------------------
let wireServerPromise: Promise<string> | null = null;

/** One PGlite behind a Postgres wire-protocol socket server for the whole test process. */
async function wireConnectionString(): Promise<string> {
  if (!wireServerPromise) {
    wireServerPromise = (async () => {
      const { PGLiteSocketServer } = await import('@electric-sql/pglite-socket');
      const db = new PGlite();
      await db.waitReady;
      const port = 20000 + Math.floor(Math.random() * 20000);
      const server = new PGLiteSocketServer({ db, port, host: '127.0.0.1', maxConnections: 4 });
      await server.start();
      after(async () => {
        await server.stop();
        await db.close();
      });
      return `postgres://postgres:postgres@127.0.0.1:${port}/postgres`;
    })().catch((err) => {
      wireServerPromise = null;
      throw err;
    });
  }
  return wireServerPromise;
}

test('dataCollector: production `pg` driver path (pooled Postgres over TCP) persists and reloads the ledger', { timeout: 60_000 }, async () => {
  const connectionString = await wireConnectionString();
  const a = new SyndicateDataCollector({ connectionString, schema: 'wire', flushIntervalMs: 3_600_000 });
  await a.init();
  assert.equal(a.storageKind, 'postgres');
  assert.ok(!a.storageLabel.includes('postgres:postgres'), 'credentials never appear in the label');

  a.recordTradeAutopsy(paperTrade(70001, { outcome: 'WON', pnl: 8.2 }));
  a.recordDerivSettledContract(liveTrade(22283469399, { outcome: 'WON', pnl: 8.05 }));
  a.insertTick('R_100', { epochMs: RECENT_WINDOW * 1000, quote: 1120.25 }, RECENT_WINDOW, 0);
  a.insertCounterfactualReplays([
    { windowId: 1, symbol: 'R_100', cellKey: 'U+0.0035/5t', entrySec: 150, barrier: '+0.0035', direction: 'UPPER', durationSec: 300, survived: true, maeDistance: 0.001, simulatedEv: 0.2, optimalExitSec: 200 },
    { windowId: 2, symbol: 'R_100', cellKey: 'U+0.0035/5t', entrySec: 150, barrier: '+0.0035', direction: 'UPPER', durationSec: 300, survived: false, maeDistance: 0.002, simulatedEv: 0.4, optimalExitSec: 200 },
  ]);
  a.saveLearningState('chimera_nt_v1', { windowsProcessed: 3 });
  a.setOperatorFixedStakeUsd(25);
  await a.flush();
  assert.equal(a.pendingWrites, 0);

  await a.close(); // release the pool before re-opening from the same database

  const b = new SyndicateDataCollector({ connectionString, schema: 'wire', flushIntervalMs: 3_600_000 });
  await b.init();
  assert.deepEqual(b.getTrades({ includeOpen: true }).map((r) => [r.contractId, r.pnl, r.mode, r.source]), [
    [22283469399, 8.05, 'LIVE_DERIV', 'DERIV_IMPORT'],
    [70001, 8.2, 'PAPER_SANDBOX', 'WARROOM'],
  ]);
  assert.deepEqual(b.getTradeTotals('PAPER_SANDBOX'), a.getTradeTotals('PAPER_SANDBOX'));
  assert.deepEqual(b.queryHistoricalMatrixMatches('R_100', 5), a.queryHistoricalMatrixMatches('R_100', 5));
  assert.equal(b.queryHistoricalMatrixMatches('R_100', 5)[0].winRate, 0.5, 'AVG(survived) arrives as a numeric string and is coerced');
  assert.deepEqual(await b.getWindowTicks('R_100', RECENT_WINDOW), [{ epochMs: RECENT_WINDOW * 1000, quote: 1120.25 }], 'BIGINT epoch_ms coerced');
  assert.deepEqual(await b.loadLearningState('chimera_nt_v1'), { windowsProcessed: 3 });
  assert.equal(b.getOperatorFixedStakeUsd(10), 25);
  assert.deepEqual(b.getCorpusStats(), { totalWindows: 0, totalTicks: 1, totalTrades: 2, totalCounterfactuals: 2, totalLessons: 0 });
  assert.equal(a.getMaxPaperContractId(), b.getMaxPaperContractId());
  await b.close();
});
