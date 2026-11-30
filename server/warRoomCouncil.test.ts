import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { WebSocketServer } from 'ws';
import { createExpressApp } from '../server.ts';
import { SyndicateDataCollector } from './dataCollector.ts';
import { DerivOAuthAndWsClient } from './derivOauthAndWs.ts';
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

test('WarRoomCouncil executes LIVE_DERIV NOTOUCH order cleanly against strict Deriv Options API v1 server', async () => {
  const proposalPayloads: Array<Record<string, unknown>> = [];
  const buyPayloads: Array<Record<string, unknown>> = [];
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((resolve) => wss.once('listening', resolve));
  const addr = wss.address();
  assert.ok(addr && typeof addr === 'object');

  wss.on('connection', (socket) => {
    socket.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      const reqId = msg.req_id;

      if (msg.ping) {
        socket.send(JSON.stringify({ msg_type: 'ping', ping: 'pong', req_id: reqId }));
        return;
      }
      if (msg.contracts_for) {
        assert.equal('currency' in msg, false, 'Options API contracts_for must not send currency');
        assert.equal('product_type' in msg, false, 'Options API contracts_for must not send product_type');
        socket.send(
          JSON.stringify({
            msg_type: 'contracts_for',
            req_id: reqId,
            contracts_for: {
              available: [
                {
                  contract_type: 'NOTOUCH',
                  expiry_type: 'intraday',
                  min_contract_duration: '2m',
                  max_contract_duration: '1d',
                  barrier: '+2.50',
                },
              ],
            },
          }),
        );
        return;
      }
      if (msg.proposal) {
        proposalPayloads.push(msg);
        if ('symbol' in msg) {
          socket.send(
            JSON.stringify({
              msg_type: 'proposal',
              req_id: reqId,
              error: { code: 'InputValidationFailed', message: 'Input validation failed: symbol' },
            }),
          );
          return;
        }
        if (msg.duration_unit === 's') {
          socket.send(
            JSON.stringify({
              msg_type: 'proposal',
              req_id: reqId,
              error: { code: 'ContractCreationFailure', message: 'Trading is not offered for this duration' },
            }),
          );
          return;
        }
        socket.send(
          JSON.stringify({
            msg_type: 'proposal',
            req_id: reqId,
            proposal: {
              id: 'live-prop-99999999999999999999999999999999',
              ask_price: Number(msg.amount),
              payout: Number((Number(msg.amount) * 1.25).toFixed(2)),
              spot: 1001.5,
              date_expiry: Math.floor(Date.now() / 1000) + 120,
            },
          }),
        );
        return;
      }
      if (msg.buy) {
        buyPayloads.push(msg);
        socket.send(
          JSON.stringify({
            msg_type: 'buy',
            req_id: reqId,
            buy: {
              contract_id: 88123456,
              buy_price: Number(msg.price) > 10 ? 10 : Number(msg.price),
              payout: 12.5,
              balance_after: 9990,
              transaction_id: 990011,
            },
          }),
        );
        return;
      }
      if (msg.proposal_open_contract) {
        socket.send(
          JSON.stringify({
            msg_type: 'proposal_open_contract',
            req_id: reqId,
            proposal_open_contract: {
              contract_id: 88123456,
              underlying_symbol: 'R_100',
              contract_type: 'NOTOUCH',
              buy_price: '10.00',
              bid_price: '10.80',
              payout: '12.50',
              profit: '0.80',
              profit_percentage: 8.0,
              entry_spot: '1001.50',
              current_spot: '1001.40',
              barrier: '1004.00',
              date_start: Math.floor(Date.now() / 1000),
              date_expiry: Math.floor(Date.now() / 1000) + 120,
              is_sold: 0,
              is_valid_to_sell: 1,
              status: 'open',
            },
          }),
        );
      }
    });
  });

  const collector = new SyndicateDataCollector(':memory:');
  const engine = new ChimeraSelfLearningEngine(collector);
  const council = new WarRoomCouncilOrchestrator(collector, engine);
  const derivClient = new DerivOAuthAndWsClient({
    appId: '356cSmE88svIoFbsec3K5',
    wsUrl: `ws://127.0.0.1:${addr.port}/trading/v1/options/ws/demo`,
  });

  try {
    await derivClient.ensureConnected();
    (derivClient as unknown as { authorized: boolean }).authorized = true;
    (derivClient as unknown as { authMode: string }).authMode = 'oauth_bearer';
    (derivClient as unknown as { activeLoginId: string }).activeLoginId = 'DOT90004580';
    (derivClient as unknown as { activeCurrency: string }).activeCurrency = 'USD';

    council.configure({
      symbol: 'R_100',
      scenario: 'theta_compression',
      executionMode: 'LIVE_DERIV',
      sessionClient: derivClient,
    });

    // Step to t=135s so Last-3-Min consensus fires and executes live Deriv order
    for (let i = 0; i < 9; i += 1) {
      await council.stepCycle(15);
    }

    const snap = council.getSnapshot();
    assert.ok(snap.activePosition, 'Expected live Deriv position to be opened');
    assert.equal(snap.activePosition!.mode, 'LIVE_DERIV');
    assert.equal(snap.activePosition!.contractId, 88123456);
    assert.equal(proposalPayloads.length, 1);
    assert.equal('symbol' in proposalPayloads[0], false);
    assert.equal(proposalPayloads[0].underlying_symbol, 'R_100');
    assert.equal(proposalPayloads[0].duration_unit, 'm');
    assert.equal(buyPayloads.length, 1);
    assert.equal(buyPayloads[0].buy, 'live-prop-99999999999999999999999999999999');
  } finally {
    derivClient.disconnect();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  }
});

test('Operator Fixed Stake Lock enforces exact stake across matrix, 20-agent debate, and PAPER_SANDBOX even if AI/Kelly output is tampered', async () => {
  const collector = new SyndicateDataCollector(':memory:');
  const engine = new ChimeraSelfLearningEngine(collector);
  const council = new WarRoomCouncilOrchestrator(collector, engine);

  // Reject invalid stakes
  assert.throws(() => council.setOperatorFixedStakeUsd(0));
  assert.throws(() => council.setOperatorFixedStakeUsd(-15));
  assert.throws(() => council.setOperatorFixedStakeUsd(Number.NaN));
  assert.throws(() => council.setOperatorFixedStakeUsd(250_000));

  // Lock operator stake at $27.50
  const lockedSnap = council.setOperatorFixedStakeUsd(27.5);
  assert.equal(lockedSnap.fixedStakeUsd, 27.5);
  assert.equal(lockedSnap.stakeLockedByOperator, true);
  assert.equal(collector.getOperatorFixedStakeUsd(10), 27.5);

  // Run War Room cycle into Last-3-Min trade entry
  council.configure({ symbol: 'R_100', scenario: 'theta_compression', executionMode: 'PAPER_SANDBOX' });
  for (let i = 0; i < 9; i += 1) {
    await council.stepCycle(15);
  }

  const snap = council.getSnapshot();
  assert.ok(snap.activePosition, 'Expected active trade at t=135s');
  assert.equal(snap.activePosition!.stakeUsd, 27.5, 'Active trade stake must exactly equal operator fixed stake');
  assert.equal(snap.activePosition!.fixedStakeLocked, true);
  assert.equal(snap.lastConsensus?.recommendedStakeUsd, 27.5);
  assert.equal(snap.lastConsensus?.stakeLockedByOperator, true);
  assert.ok(snap.heatmapCells.every((c) => c.kellyStakeUsd === 27.5 && c.fixedStakeLocked === true));

  // Adversarially invoke openNotouchTrade with tampered AI/Kelly values ($999 / $500) -> MUST STILL USE $27.50
  const tamperedCandidate = {
    ...(await (async () => {
      const clock = getWindowClockState((snap.clock.windowId + 150) * 1000);
      const specs = buildLast3MinutesMatrixSpecs({
        symbol: 'R_100',
        clock,
        metrics: snap.metrics!,
      });
      return engine.evaluateAndRankMatrix({ specs, metrics: snap.metrics!, stakeUsd: 27.5 })[0];
    })()),
    kellyStakeUsd: 500,
  };
  const tamperedConsensus = {
    ...snap.lastConsensus!,
    recommendedStakeUsd: 999,
  };

  (council as unknown as { activePosition: unknown; tradesInCurrentWindow: number }).activePosition = null;
  (council as unknown as { tradesInCurrentWindow: number }).tradesInCurrentWindow = 0;
  await (
    council as unknown as {
      openNotouchTrade: (c: typeof tamperedCandidate, k: typeof tamperedConsensus) => Promise<void>;
    }
  ).openNotouchTrade(tamperedCandidate, tamperedConsensus);

  const afterTamper = council.getSnapshot();
  assert.equal(
    afterTamper.activePosition?.stakeUsd,
    27.5,
    'Hard execution gate must ignore tampered AI recommendedStakeUsd ($999) and kellyStakeUsd ($500)',
  );
});

test('Operator Fixed Stake Lock enforces exact stake on LIVE_DERIV and aborts if broker ask_price exceeds locked stake', async () => {
  const proposalPayloads: Array<Record<string, unknown>> = [];
  const buyPayloads: Array<Record<string, unknown>> = [];
  let inflateAskPrice = false;

  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((resolve) => wss.once('listening', resolve));
  const addr = wss.address();
  assert.ok(addr && typeof addr === 'object');

  wss.on('connection', (socket) => {
    socket.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      const reqId = msg.req_id;
      if (msg.ping) {
        socket.send(JSON.stringify({ msg_type: 'ping', ping: 'pong', req_id: reqId }));
        return;
      }
      if (msg.contracts_for) {
        socket.send(
          JSON.stringify({
            msg_type: 'contracts_for',
            req_id: reqId,
            contracts_for: {
              available: [
                {
                  contract_type: 'NOTOUCH',
                  expiry_type: 'intraday',
                  min_contract_duration: '2m',
                  max_contract_duration: '1d',
                  barrier: '+2.50',
                },
              ],
            },
          }),
        );
        return;
      }
      if (msg.proposal) {
        proposalPayloads.push(msg);
        const ask = inflateAskPrice ? 99.0 : Number(msg.amount);
        socket.send(
          JSON.stringify({
            msg_type: 'proposal',
            req_id: reqId,
            proposal: {
              id: 'live-prop-fixed-stake-test-00000001',
              ask_price: ask,
              payout: Number((ask * 1.24).toFixed(2)),
              spot: 1001.5,
              date_expiry: Math.floor(Date.now() / 1000) + 120,
            },
          }),
        );
        return;
      }
      if (msg.buy) {
        buyPayloads.push(msg);
        socket.send(
          JSON.stringify({
            msg_type: 'buy',
            req_id: reqId,
            buy: {
              contract_id: 99123456,
              buy_price: 33.25,
              payout: 41.23,
              balance_after: 9966.75,
              transaction_id: 990022,
            },
          }),
        );
        return;
      }
      if (msg.proposal_open_contract) {
        socket.send(
          JSON.stringify({
            msg_type: 'proposal_open_contract',
            req_id: reqId,
            proposal_open_contract: {
              contract_id: 99123456,
              underlying_symbol: 'R_100',
              contract_type: 'NOTOUCH',
              buy_price: '33.25',
              bid_price: '34.50',
              payout: '41.23',
              profit: '1.25',
              profit_percentage: 3.76,
              entry_spot: '1001.50',
              current_spot: '1001.40',
              barrier: '1004.00',
              date_start: Math.floor(Date.now() / 1000),
              date_expiry: Math.floor(Date.now() / 1000) + 120,
              is_sold: 0,
              is_valid_to_sell: 1,
              status: 'open',
            },
          }),
        );
      }
    });
  });

  const collector = new SyndicateDataCollector(':memory:');
  const engine = new ChimeraSelfLearningEngine(collector);
  const council = new WarRoomCouncilOrchestrator(collector, engine);
  const derivClient = new DerivOAuthAndWsClient({
    appId: '356cSmE88svIoFbsec3K5',
    wsUrl: `ws://127.0.0.1:${addr.port}/trading/v1/options/ws/demo`,
  });

  try {
    await derivClient.ensureConnected();
    (derivClient as unknown as { authorized: boolean }).authorized = true;
    (derivClient as unknown as { authMode: string }).authMode = 'oauth_bearer';
    (derivClient as unknown as { activeLoginId: string }).activeLoginId = 'DOT90004580';
    (derivClient as unknown as { activeCurrency: string }).activeCurrency = 'USD';

    council.setOperatorFixedStakeUsd(33.25);
    council.configure({
      symbol: 'R_100',
      scenario: 'theta_compression',
      executionMode: 'LIVE_DERIV',
      sessionClient: derivClient,
    });

    for (let i = 0; i < 9; i += 1) {
      await council.stepCycle(15);
    }

    assert.equal(proposalPayloads.length, 1);
    assert.equal(proposalPayloads[0].amount, 33.25, 'Deriv proposal amount must equal operator fixed stake');
    assert.equal(proposalPayloads[0].basis, 'stake');
    assert.equal(buyPayloads.length, 1);
    assert.ok(Number(buyPayloads[0].price) <= Math.round(33.25 * 1.02 * 100) / 100);
    assert.equal(council.getSnapshot().activePosition?.stakeUsd, 33.25);

    // Now test Fixed Stake Lock Guard: broker returns ask_price=$99 when locked stake is $33.25 -> MUST ABORT!
    inflateAskPrice = true;
    const snap = council.getSnapshot();
    const clock = getWindowClockState((snap.clock.windowId + 150) * 1000);
    const specs = buildLast3MinutesMatrixSpecs({ symbol: 'R_100', clock, metrics: snap.metrics! });
    const cand = engine.evaluateAndRankMatrix({ specs, metrics: snap.metrics!, stakeUsd: 33.25 })[0];
    (council as unknown as { activePosition: unknown; tradesInCurrentWindow: number }).activePosition = null;
    (council as unknown as { tradesInCurrentWindow: number }).tradesInCurrentWindow = 0;

    await assert.rejects(
      () =>
        (
          council as unknown as {
            openNotouchTrade: (c: typeof cand, k: NonNullable<typeof snap.lastConsensus>) => Promise<void>;
          }
        ).openNotouchTrade(cand, snap.lastConsensus!),
      /Fixed Stake Lock Guard/,
    );
    assert.equal(buyPayloads.length, 1, 'Buy must NOT be called when broker ask_price exceeds locked fixed stake');
  } finally {
    derivClient.disconnect();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  }
});

test('REST /api/config/stake locks operator Fixed Stake, rejects invalid stakes, and enforces it in /api/phase4/warroom/simulate-cycle', async () => {
  const app = createExpressApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Reject invalid stakes
    const badRes = await fetch(`${baseUrl}/api/config/stake`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fixedStakeUsd: 0.1 }),
    });
    assert.equal(badRes.status, 400);

    // 2. Lock operator stake to $42.75
    const setRes = await fetch(`${baseUrl}/api/config/stake`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fixedStakeUsd: 42.75 }),
    });
    assert.equal(setRes.status, 200);
    const setJson = (await setRes.json()) as {
      ok: boolean;
      fixedStakeUsd: number;
      stakeLockedByOperator: boolean;
    };
    assert.equal(setJson.ok, true);
    assert.equal(setJson.fixedStakeUsd, 42.75);
    assert.equal(setJson.stakeLockedByOperator, true);

    // 3. Verify GET /api/config/stake & /api/health report the locked stake
    const getRes = await fetch(`${baseUrl}/api/config/stake`);
    const getJson = (await getRes.json()) as { fixedStakeUsd: number; stakeLockedByOperator: boolean };
    assert.equal(getJson.fixedStakeUsd, 42.75);
    assert.equal(getJson.stakeLockedByOperator, true);

    const healthRes = await fetch(`${baseUrl}/api/health`);
    const healthJson = (await healthRes.json()) as { fixedStakeUsd: number; stakeLockedByOperator: boolean };
    assert.equal(healthJson.fixedStakeUsd, 42.75);
    assert.equal(healthJson.stakeLockedByOperator, true);

    // 4. Run full 5-min War Room simulation and verify trade executed at exact $42.75
    const simRes = await fetch(`${baseUrl}/api/phase4/warroom/simulate-cycle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        symbol: 'R_100',
        scenario: 'theta_compression',
        executionMode: 'PAPER_SANDBOX',
      }),
    });
    assert.equal(simRes.status, 200);
    const simJson = (await simRes.json()) as {
      fixedStakeUsd: number;
      stakeLockedByOperator: boolean;
      closedPositions: Array<{ stakeUsd: number; fixedStakeLocked: boolean }>;
    };
    assert.equal(simJson.fixedStakeUsd, 42.75);
    assert.equal(simJson.stakeLockedByOperator, true);
    assert.ok(simJson.closedPositions.length >= 1);
    assert.equal(simJson.closedPositions[0].stakeUsd, 42.75);
    assert.equal(simJson.closedPositions[0].fixedStakeLocked, true);
  } finally {
    // Restore default stake $10 cleanly
    await fetch(`${baseUrl}/api/config/stake`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fixedStakeUsd: 10 }),
    });
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

