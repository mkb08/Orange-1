import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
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

// ---------------------------------------------------------------------------
// Deriv ledger fidelity — live contracts must be recorded exactly as Deriv settles them.
// ---------------------------------------------------------------------------

interface MockDerivServerState {
  /** proposal_open_contract payload the mock currently reports for the tracked contract (null = unknown contract). */
  openContract: Record<string, unknown> | null;
  /** Sold proposal_open_contract payloads served for read-only lookups (profit_table enrichment). */
  settledPoc: Record<number, Record<string, unknown>>;
  /** profit_table.transactions rows served by the mock. */
  profitTable: Array<Record<string, unknown>>;
  proposalPayoutMultiplier: number;
  received: Array<Record<string, unknown>>;
}

async function createMockDerivServer(state: MockDerivServerState): Promise<{
  wss: WebSocketServer;
  port: number;
  push: (payload: Record<string, unknown>) => void;
}> {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((resolve) => wss.once('listening', resolve));
  const addr = wss.address();
  assert.ok(addr && typeof addr === 'object');
  let latestSocket: WebSocket | null = null;

  wss.on('connection', (socket) => {
    latestSocket = socket;
    socket.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      const reqId = msg.req_id;
      state.received.push(msg);
      const send = (payload: Record<string, unknown>) => socket.send(JSON.stringify({ req_id: reqId, ...payload }));

      if (msg.ping) {
        send({ msg_type: 'ping', ping: 'pong' });
        return;
      }
      if (msg.contracts_for) {
        send({
          msg_type: 'contracts_for',
          contracts_for: {
            available: [
              { contract_type: 'NOTOUCH', expiry_type: 'intraday', min_contract_duration: '2m', max_contract_duration: '1d', barrier: '+2.50' },
            ],
          },
        });
        return;
      }
      if (msg.portfolio) {
        const open = state.openContract && !Number(state.openContract.is_sold) ? state.openContract : null;
        send({ msg_type: 'portfolio', portfolio: { contracts: open ? [{ contract_id: open.contract_id }] : [] } });
        return;
      }
      if (msg.proposal) {
        const ask = Number(msg.amount);
        send({
          msg_type: 'proposal',
          proposal: {
            id: `mock-prop-${ask}`,
            ask_price: ask,
            payout: Number((ask * state.proposalPayoutMultiplier).toFixed(2)),
            spot: 1134.624,
            date_expiry: Math.floor(Date.now() / 1000) + 120,
          },
        });
        return;
      }
      if (msg.buy) {
        send({
          msg_type: 'buy',
          buy: { contract_id: 22283469399, buy_price: 3, payout: 5.83, balance_after: 9927.36, transaction_id: 1 },
        });
        if (state.openContract) {
          send({
            msg_type: 'proposal_open_contract',
            subscription: { id: 'poc-sub-1' },
            proposal_open_contract: state.openContract,
          });
        }
        return;
      }
      if (msg.proposal_open_contract) {
        const contractId = Number(msg.contract_id);
        const poc =
          state.openContract && Number(state.openContract.contract_id) === contractId
            ? state.openContract
            : state.settledPoc[contractId];
        if (poc) {
          send({
            msg_type: 'proposal_open_contract',
            ...(msg.subscribe ? { subscription: { id: `poc-sub-${contractId}` } } : {}),
            proposal_open_contract: poc,
          });
        } else {
          send({ msg_type: 'proposal_open_contract', error: { code: 'InvalidContractId', message: 'Invalid contract id.' } });
        }
        return;
      }
      if (msg.sell) {
        // No early resale expected in these scenarios; reject fast instead of letting the request time out.
        send({ msg_type: 'sell', error: { code: 'SellError', message: 'Mock Deriv rejects early resale.' } });
        return;
      }
      if (msg.profit_table) {
        send({ msg_type: 'profit_table', profit_table: { count: state.profitTable.length, transactions: state.profitTable } });
        return;
      }
      if (msg.balance) {
        send({ msg_type: 'balance', balance: { balance: 9927.36, currency: 'USD', loginid: 'VRTC123' } });
        return;
      }
      if (msg.transaction) {
        send({ msg_type: 'transaction', transaction: { transaction_id: 0 } });
      }
    });
  });

  return {
    wss,
    port: addr.port,
    push: (payload) => latestSocket?.send(JSON.stringify(payload)),
  };
}

async function createAuthorizedMockClient(port: number): Promise<DerivOAuthAndWsClient> {
  const client = new DerivOAuthAndWsClient({
    appId: '356cSmE88svIoFbsec3K5',
    wsUrl: `ws://127.0.0.1:${port}/trading/v1/options/ws/demo`,
  });
  await client.ensureConnected();
  const priv = client as unknown as { authorized: boolean; authMode: string; activeLoginId: string; activeCurrency: string };
  priv.authorized = true;
  priv.authMode = 'oauth_bearer';
  priv.activeLoginId = 'VRTC123';
  priv.activeCurrency = 'USD';
  return client;
}

test('LIVE_DERIV: a contract still running on Deriv at window close is carried over (never fabricated as WON) and later recorded with Deriv\'s actual loss', async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const openPoc: Record<string, unknown> = {
    contract_id: 22283469399,
    underlying_symbol: 'R_100',
    contract_type: 'NOTOUCH',
    buy_price: '3.00',
    bid_price: '2.40',
    payout: '5.83',
    profit: '0.00',
    profit_percentage: 0,
    entry_spot: '1134.624',
    current_spot: '1134.624',
    barrier: '1133.514',
    date_start: nowSec,
    date_expiry: nowSec + 120,
    is_sold: 0,
    is_valid_to_sell: 1,
    status: 'open',
    longcode: 'Win payout if Volatility 100 Index does not touch 1133.514 over the next 2 minutes.',
  };
  const state: MockDerivServerState = {
    openContract: openPoc,
    settledPoc: {},
    profitTable: [],
    proposalPayoutMultiplier: 5.83 / 3,
    received: [],
  };
  const mock = await createMockDerivServer(state);
  const collector = new SyndicateDataCollector(':memory:');
  const engine = new ChimeraSelfLearningEngine(collector);
  const council = new WarRoomCouncilOrchestrator(collector, engine);
  const client = await createAuthorizedMockClient(mock.port);

  try {
    council.setOperatorFixedStakeUsd(3);
    council.configure({ symbol: 'R_100', scenario: 'theta_compression', executionMode: 'LIVE_DERIV', sessionClient: client });

    // t=135s: Last-3-Min consensus fires the live Deriv order (stake $3.00, payout $5.83).
    for (let i = 0; i < 9; i += 1) {
      await council.stepCycle(15);
    }
    const opened = council.getSnapshot();
    assert.equal(opened.activePosition?.contractId, 22283469399);
    assert.equal(opened.activePosition?.mode, 'LIVE_DERIV');
    assert.equal(opened.activePosition?.stakeUsd, 3);
    assert.equal(opened.activePosition?.payoutUsd, 5.83);
    assert.equal(collector.getOpenTrades('LIVE_DERIV').length, 1, 'OPEN live contract must be persisted for restart safety');

    // Run to the 300s window close while Deriv still reports the contract as running.
    for (let i = 0; i < 12; i += 1) {
      await council.stepCycle(15);
    }
    const atClose = council.getSnapshot();
    assert.ok(atClose.activePosition, 'live contract must remain tracked after window close');
    assert.equal(atClose.activePosition!.status, 'OPEN', 'outcome must never be assumed for a live Deriv contract');
    assert.equal(atClose.closedPositions.length, 0);
    assert.equal(atClose.cumulativePnlUsd, 0, 'no P&L may be booked before Deriv settles');
    assert.equal(atClose.winsCount, 0);
    assert.equal(atClose.lossesCount, 0);
    assert.ok(atClose.messages.some((m) => /still running on Deriv at window close/i.test(m.text)));

    // A restarted council resumes guarding the same live contract from the persisted ledger.
    const restarted = new WarRoomCouncilOrchestrator(collector, engine);
    restarted.configure({ symbol: 'R_100', scenario: 'theta_compression', executionMode: 'LIVE_DERIV' });
    assert.equal(restarted.getSnapshot().activePosition?.contractId, 22283469399);
    assert.equal(restarted.getSnapshot().activePosition?.status, 'OPEN');
    assert.equal(restarted.getSnapshot().cumulativePnlUsd, 0);

    // Deriv settles the contract as a LOSS — the real outcome that used to be booked as "+$2.83 WON".
    state.openContract = {
      ...openPoc,
      is_sold: 1,
      is_valid_to_sell: 0,
      status: 'lost',
      profit: '-3.00',
      profit_percentage: -100,
      bid_price: '0.00',
      current_spot: '1133.500',
    };
    const settlementPushed = new Promise<void>((resolve) => client.once('proposal_open_contract', () => resolve()));
    mock.push({ msg_type: 'proposal_open_contract', proposal_open_contract: state.openContract });
    await settlementPushed;
    await council.stepCycle(15);

    const settled = council.getSnapshot();
    assert.equal(settled.activePosition, null);
    assert.equal(settled.closedPositions.length, 1);
    assert.equal(settled.closedPositions[0].contractId, 22283469399);
    assert.equal(settled.closedPositions[0].status, 'LOST');
    assert.equal(settled.closedPositions[0].pnlUsd, -3);
    assert.equal(settled.cumulativePnlUsd, -3);
    assert.equal(settled.winsCount, 0);
    assert.equal(settled.lossesCount, 1);
    assert.equal(collector.getTrade(22283469399)?.outcome, 'LOST');
    assert.equal(collector.getTrade(22283469399)?.pnl, -3);
    assert.equal(collector.getOpenTrades('LIVE_DERIV').length, 0);

    // And the restarted council sees the identical Deriv-derived record.
    const restartedAfter = new WarRoomCouncilOrchestrator(collector, engine);
    restartedAfter.configure({ executionMode: 'LIVE_DERIV' });
    assert.equal(restartedAfter.getSnapshot().cumulativePnlUsd, -3);
    assert.equal(restartedAfter.getSnapshot().lossesCount, 1);
    assert.equal(restartedAfter.getSnapshot().closedPositions[0].status, 'LOST');
  } finally {
    client.disconnect();
    await new Promise<void>((resolve) => mock.wss.close(() => resolve()));
  }
});

test('LIVE_DERIV ledger reconciliation imports Deriv\'s settled NOTOUCH contracts (profit_table) with Deriv\'s exact P&L, without duplicating on repeat', async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const settledPoc = (contractId: number, status: 'won' | 'lost', profit: string, barrier: string, payout: string): Record<string, unknown> => ({
    contract_id: contractId,
    underlying_symbol: 'R_100',
    contract_type: 'NOTOUCH',
    buy_price: '3.00',
    bid_price: '0.00',
    payout: payout,
    profit: profit,
    profit_percentage: 0,
    entry_spot: '1134.624',
    current_spot: status === 'lost' ? '1133.500' : '1135.100',
    barrier,
    date_start: nowSec - 600,
    date_expiry: nowSec - 480,
    is_sold: 1,
    is_valid_to_sell: 0,
    status,
    longcode: `Win payout if Volatility 100 Index does not touch ${barrier} over the next 2 minutes.`,
  });
  const profitRow = (
    contractId: number,
    status: 'won' | 'lost',
    profit: string,
    payout: string,
    sellPrice: string,
    ageSec: number,
  ): Record<string, unknown> => ({
    contract_id: contractId,
    contract_type: 'notouch',
    underlying_symbol: 'R_100',
    buy_price: '3.00',
    sell_price: sellPrice,
    payout,
    profit,
    status,
    is_sold: 1,
    purchase_timestamp: nowSec - ageSec,
    sell_timestamp: nowSec - ageSec + 120,
    longcode: 'Win payout if Volatility 100 Index does not touch 1133.514 over the next 2 minutes.',
    shortcode: `NOTOUCH_R_100_${nowSec - ageSec}_2m_S_1133.514`,
  });

  // Deriv "Closed" tab from the operator's screenshot: one -$3.00 loss and three +$0.13 wins.
  const state: MockDerivServerState = {
    openContract: null,
    settledPoc: {
      22283469399: settledPoc(22283469399, 'lost', '-3.00', '1133.514', '5.83'),
      22283469120: settledPoc(22283469120, 'won', '0.13', '1136.000', '3.13'),
      22283469000: settledPoc(22283469000, 'won', '0.13', '1136.000', '3.13'),
      22283468800: settledPoc(22283468800, 'won', '0.13', '1136.000', '3.13'),
    },
    profitTable: [
      { ...profitRow(22283469500, 'won', '1.00', '6.00', '6.00', 60), contract_type: 'CALL', shortcode: 'CALL_R_100_x' }, // non-NOTOUCH → ignored
      profitRow(22283469399, 'lost', '-3.00', '5.83', '0.00', 600),
      profitRow(22283469120, 'won', '0.13', '3.13', '3.13', 900),
      profitRow(22283469000, 'won', '0.13', '3.13', '3.13', 1200),
      profitRow(22283468800, 'won', '0.13', '3.13', '3.13', 1500),
    ],
    proposalPayoutMultiplier: 1.04,
    received: [],
  };
  const mock = await createMockDerivServer(state);
  const collector = new SyndicateDataCollector(':memory:');
  const engine = new ChimeraSelfLearningEngine(collector);
  const council = new WarRoomCouncilOrchestrator(collector, engine);
  const client = await createAuthorizedMockClient(mock.port);

  try {
    council.configure({ symbol: 'R_100', scenario: 'theta_compression', executionMode: 'LIVE_DERIV', sessionClient: client });
    assert.equal(council.getSnapshot().cumulativePnlUsd, 0);

    const result = await council.reconcileLedgerWithDeriv();
    assert.deepEqual(result, { imported: 4, adopted: 0, settled: 0 });

    const snap = council.getSnapshot();
    assert.equal(snap.closedPositions.length, 4);
    assert.equal(snap.cumulativePnlUsd, -2.61, 'P&L must equal Deriv: -3.00 + 0.13 + 0.13 + 0.13');
    assert.equal(snap.winsCount, 3);
    assert.equal(snap.lossesCount, 1);
    assert.equal(snap.earlyProfitSaves, 0);
    assert.equal(snap.earlyRescueSaves, 0);
    assert.ok(snap.closedPositions.every((p) => p.source === 'DERIV_IMPORT' && p.mode === 'LIVE_DERIV'));
    assert.ok(snap.closedPositions.every((p) => p.stakeUsd === 3));

    // Newest first; the loss keeps Deriv's exact figures and derives LOWER -1.11 from Deriv's barrier/entry spot.
    assert.equal(snap.closedPositions[0].contractId, 22283469399);
    assert.equal(snap.closedPositions[0].status, 'LOST');
    assert.equal(snap.closedPositions[0].pnlUsd, -3);
    assert.equal(snap.closedPositions[0].payoutUsd, 5.83);
    assert.equal(snap.closedPositions[0].direction, 'LOWER');
    assert.equal(snap.closedPositions[0].barrierOffset, '-1.11');
    const wins = snap.closedPositions.filter((p) => p.status === 'WON');
    assert.equal(wins.length, 3);
    assert.ok(wins.every((p) => p.pnlUsd === 0.13 && p.payoutUsd === 3.13 && p.direction === 'UPPER'));
    assert.equal(collector.getTrade(22283469500), null, 'non-NOTOUCH contracts must not enter the ledger');
    assert.ok(snap.messages.some((m) => /Deriv ledger reconciliation/.test(m.text)));

    const profitTableReq = state.received.find((r) => r.profit_table === 1);
    assert.ok(profitTableReq);
    assert.equal(profitTableReq!.limit, 100);
    assert.equal(profitTableReq!.sort, 'DESC');
    assert.equal(typeof profitTableReq!.date_from, 'number');

    // Repeating reconciliation is idempotent (dedupe by contract_id) and keeps Deriv's totals.
    const again = await council.reconcileLedgerWithDeriv();
    assert.equal(again.imported, 0);
    const snapAgain = council.getSnapshot();
    assert.equal(snapAgain.closedPositions.length, 4);
    assert.equal(snapAgain.cumulativePnlUsd, -2.61);
    assert.equal(snapAgain.winsCount, 3);
    assert.equal(snapAgain.lossesCount, 1);

    // Paper simulations never pollute the live Deriv record (and vice versa).
    council.configure({ executionMode: 'PAPER_SANDBOX' });
    const paperSnap = council.getSnapshot();
    assert.equal(paperSnap.cumulativePnlUsd, 0);
    assert.equal(paperSnap.closedPositions.length, 0);
    assert.equal(paperSnap.winsCount, 0);
  } finally {
    client.disconnect();
    await new Promise<void>((resolve) => mock.wss.close(() => resolve()));
  }
});

test('LIVE_DERIV: an open Deriv contract the council did not open (Scanner/manual/previous process) is adopted and settled into the ledger', async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const foreignOpen: Record<string, unknown> = {
    contract_id: 22283470000,
    underlying_symbol: 'R_100',
    contract_type: 'NOTOUCH',
    buy_price: '3.00',
    bid_price: '2.70',
    payout: '3.13',
    profit: '-0.30',
    profit_percentage: -10,
    entry_spot: '1134.624',
    current_spot: '1134.700',
    barrier: '1136.000',
    date_start: nowSec - 30,
    date_expiry: nowSec + 90,
    is_sold: 0,
    is_valid_to_sell: 1,
    status: 'open',
    longcode: 'Win payout if Volatility 100 Index does not touch 1136.000 over the next 2 minutes.',
  };
  const state: MockDerivServerState = {
    openContract: foreignOpen,
    settledPoc: {},
    profitTable: [],
    proposalPayoutMultiplier: 1.04,
    received: [],
  };
  const mock = await createMockDerivServer(state);
  const collector = new SyndicateDataCollector(':memory:');
  const engine = new ChimeraSelfLearningEngine(collector);
  const council = new WarRoomCouncilOrchestrator(collector, engine);
  const client = await createAuthorizedMockClient(mock.port);

  try {
    council.configure({ symbol: 'R_100', scenario: 'theta_compression', executionMode: 'LIVE_DERIV', sessionClient: client });
    const result = await council.reconcileLedgerWithDeriv();
    assert.equal(result.adopted, 1);

    const adopted = council.getSnapshot().activePosition;
    assert.ok(adopted);
    assert.equal(adopted!.contractId, 22283470000);
    assert.equal(adopted!.source, 'DERIV_IMPORT');
    assert.equal(adopted!.status, 'OPEN');
    assert.equal(adopted!.direction, 'UPPER');
    assert.equal(adopted!.barrierOffset, '+1.376');
    assert.equal(adopted!.stakeUsd, 3);
    assert.equal(adopted!.payoutUsd, 3.13);
    assert.equal(adopted!.pnlUsd, -0.3, 'mark-to-market P&L comes from Deriv');
    assert.ok(council.getSnapshot().messages.some((m) => /Tracking open Deriv NOTOUCH contract #22283470000/.test(m.text)));

    // Deriv settles it as a win → recorded with Deriv's +$0.13, not an assumed payout.
    state.openContract = { ...foreignOpen, is_sold: 1, is_valid_to_sell: 0, status: 'won', profit: '0.13', bid_price: '3.13', current_spot: '1135.950' };
    const settlementPushed = new Promise<void>((resolve) => client.once('proposal_open_contract', () => resolve()));
    mock.push({ msg_type: 'proposal_open_contract', proposal_open_contract: state.openContract });
    await settlementPushed;
    await council.stepCycle(15);
    assert.ok(!state.received.some((r) => r.sell), 'Guardian must not have tried to resale a safe contract');

    const snap = council.getSnapshot();
    assert.equal(snap.activePosition, null);
    assert.equal(snap.closedPositions.length, 1);
    assert.equal(snap.closedPositions[0].status, 'WON');
    assert.equal(snap.closedPositions[0].pnlUsd, 0.13);
    assert.equal(snap.cumulativePnlUsd, 0.13);
    assert.equal(snap.winsCount, 1);
    assert.equal(snap.lossesCount, 0);
  } finally {
    client.disconnect();
    await new Promise<void>((resolve) => mock.wss.close(() => resolve()));
  }
});

test('LIVE_DERIV: when the settlement push is missed, the council re-queries Deriv after expiry and records the real result instead of a stale/assumed one', async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const staleOpenPoc: Record<string, unknown> = {
    contract_id: 22283469399,
    underlying_symbol: 'R_100',
    contract_type: 'NOTOUCH',
    buy_price: '3.00',
    bid_price: '2.40',
    payout: '5.83',
    profit: '-0.60',
    profit_percentage: -20,
    entry_spot: '1134.624',
    current_spot: '1134.100',
    barrier: '1133.514',
    date_start: nowSec - 240,
    date_expiry: nowSec - 60, // already expired: Deriv must have settled it by now
    is_sold: 0,
    is_valid_to_sell: 1,
    status: 'open',
    longcode: 'Win payout if Volatility 100 Index does not touch 1133.514 over the next 2 minutes.',
  };
  const state: MockDerivServerState = {
    openContract: staleOpenPoc,
    settledPoc: {},
    profitTable: [],
    proposalPayoutMultiplier: 5.83 / 3,
    received: [],
  };
  const mock = await createMockDerivServer(state);
  const collector = new SyndicateDataCollector(':memory:');
  const engine = new ChimeraSelfLearningEngine(collector);
  const council = new WarRoomCouncilOrchestrator(collector, engine);
  const client = await createAuthorizedMockClient(mock.port);

  try {
    council.setOperatorFixedStakeUsd(3);
    council.configure({ symbol: 'R_100', scenario: 'theta_compression', executionMode: 'LIVE_DERIV', sessionClient: client });
    for (let i = 0; i < 9; i += 1) {
      await council.stepCycle(15);
    }
    assert.equal(council.getSnapshot().activePosition?.contractId, 22283469399);

    // Deriv settles the contract (lost) but the proposal_open_contract push never reaches us.
    const lookupsBefore = state.received.filter((r) => r.proposal_open_contract === 1 && !r.subscribe).length;
    state.openContract = {
      ...staleOpenPoc,
      is_sold: 1,
      is_valid_to_sell: 0,
      status: 'lost',
      profit: '-3.00',
      profit_percentage: -100,
      bid_price: '0.00',
      current_spot: '1133.500',
    };
    // Model real step spacing (the council throttles direct settlement lookups to one per second).
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await council.stepCycle(15);

    const lookupsAfter = state.received.filter((r) => r.proposal_open_contract === 1 && !r.subscribe).length;
    assert.ok(lookupsAfter > lookupsBefore, 'council must actively re-query Deriv for the expired contract');
    const snap = council.getSnapshot();
    assert.equal(snap.activePosition, null);
    assert.equal(snap.closedPositions.length, 1);
    assert.equal(snap.closedPositions[0].status, 'LOST');
    assert.equal(snap.closedPositions[0].pnlUsd, -3);
    assert.equal(snap.cumulativePnlUsd, -3);
    assert.equal(snap.lossesCount, 1);
    assert.equal(snap.winsCount, 0);
  } finally {
    client.disconnect();
    await new Promise<void>((resolve) => mock.wss.close(() => resolve()));
  }
});
