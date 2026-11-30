import crypto from 'node:crypto';
import http from 'node:http';
import test from 'node:test';
import assert from 'node:assert/strict';
import { WebSocketServer } from 'ws';
import { createExpressApp } from '../server.ts';
import {
  buildDerivOAuthUrl,
  buildDerivPkceOAuthUrl,
  classifyDerivAccountType,
  computeFptSurvivalProbability,
  computeNotouchExpectedValue,
  DerivOAuthAndWsClient,
  generatePkcePair,
  isLegacyNumericAppId,
  normalizeDerivOptionsAccountsPayload,
  parseDerivDurationSpec,
  parseDerivOAuthFallbackInput,
  parseDerivOAuthParams,
} from './derivOauthAndWs.ts';

test('classifyDerivAccountType distinguishes Real vs Demo accounts including account_type hints', () => {
  assert.equal(classifyDerivAccountType('CR123456'), 'real');
  assert.equal(classifyDerivAccountType('MF998877'), 'real');
  assert.equal(classifyDerivAccountType('VRTC456789'), 'demo');
  assert.equal(classifyDerivAccountType('vrtc112233'), 'demo');
  assert.equal(classifyDerivAccountType('DOT90004580', 'demo'), 'demo');
  assert.equal(classifyDerivAccountType('DOT90004581', 'real'), 'real');
});

test('generatePkcePair produces valid RFC 7636 S256 verifier and challenge', () => {
  const pair = generatePkcePair();
  assert.ok(pair.codeVerifier.length >= 43 && pair.codeVerifier.length <= 128);
  assert.equal(pair.codeChallengeMethod, 'S256');
  const expectedChallenge = crypto.createHash('sha256').update(pair.codeVerifier).digest('base64url');
  assert.equal(pair.codeChallenge, expectedChallenge);
});

test('buildDerivOAuthUrl uses modern PKCE endpoint for alphanumeric Client IDs and preserves legacy numeric option', () => {
  assert.equal(isLegacyNumericAppId('356cSmE88svIoFbsec3K5'), false);
  assert.equal(isLegacyNumericAppId('1089'), true);

  const pkce = generatePkcePair();
  const modernUrl = buildDerivPkceOAuthUrl({
    clientId: '356cSmE88svIoFbsec3K5',
    redirectUri: 'https://example.run.app/auth/callback',
    state: 'nonce-123',
    codeChallenge: pkce.codeChallenge,
  });
  const parsedModern = new URL(modernUrl);
  assert.equal(parsedModern.origin, 'https://auth.deriv.com');
  assert.equal(parsedModern.pathname, '/oauth2/auth');
  assert.equal(parsedModern.searchParams.get('response_type'), 'code');
  assert.equal(parsedModern.searchParams.get('client_id'), '356cSmE88svIoFbsec3K5');
  assert.equal(parsedModern.searchParams.get('redirect_uri'), 'https://example.run.app/auth/callback');
  assert.equal(parsedModern.searchParams.get('scope'), 'trade');
  assert.equal(parsedModern.searchParams.get('code_challenge'), pkce.codeChallenge);
  assert.equal(parsedModern.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(parsedModern.searchParams.get('state'), 'nonce-123');

  const legacyUrl = buildDerivOAuthUrl({
    appId: '1089',
    redirectUri: 'https://example.run.app/auth/callback',
    legacy: true,
  });
  const parsedLegacy = new URL(legacyUrl);
  assert.equal(parsedLegacy.origin, 'https://oauth.deriv.com');
  assert.equal(parsedLegacy.pathname, '/oauth2/authorize');
  assert.equal(parsedLegacy.searchParams.get('app_id'), '1089');
});

test('normalizeDerivOptionsAccountsPayload parses both array and single-object Responses', () => {
  const accounts = normalizeDerivOptionsAccountsPayload(
    {
      data: [
        { account_id: 'DOT90004580', account_type: 'demo', balance: 10000, currency: 'usd', status: 'active' },
        { account_id: 'DOT90004581', account_type: 'real', balance: 250.5, currency: 'USD', status: 'active' },
      ],
    },
    'bearer-jwt-token',
  );
  assert.equal(accounts.length, 2);
  assert.equal(accounts[0].loginId, 'DOT90004580');
  assert.equal(accounts[0].accountType, 'demo');
  assert.equal(accounts[0].currency, 'USD');
  assert.equal(accounts[0].balance, 10000);
  assert.equal(accounts[1].accountType, 'real');
  assert.equal(accounts[1].balance, 250.5);
});

test('parseDerivOAuthParams extracts multi-account CR and VRTC accounts', () => {
  const params = new URLSearchParams(
    'acct1=CR1001&token1=a1-real-token&cur1=USD&acct2=VRTC2002&token2=a1-demo-token&cur2=eur',
  );
  const accounts = parseDerivOAuthParams(params);
  assert.equal(accounts.length, 2);
  assert.equal(accounts[0].loginId, 'CR1001');
  assert.equal(accounts[0].accountType, 'real');
  assert.equal(accounts[0].isVirtual, false);
  assert.equal(accounts[0].currency, 'USD');

  assert.equal(accounts[1].loginId, 'VRTC2002');
  assert.equal(accounts[1].accountType, 'demo');
  assert.equal(accounts[1].isVirtual, true);
  assert.equal(accounts[1].currency, 'EUR');
});

test('parseDerivOAuthFallbackInput handles PKCE callback URL, legacy redirect URL, raw PAT/JWT tokens, and rejects empty input', () => {
  assert.throws(() => parseDerivOAuthFallbackInput('   '), /cannot be empty/i);

  const pkceParsed = parseDerivOAuthFallbackInput(
    'https://ais-dev-example.run.app/auth/callback?code=authcode_xyz123&state=nonce_abc',
  );
  assert.equal(pkceParsed.mode, 'pkce_callback');
  assert.equal(pkceParsed.pkceCode, 'authcode_xyz123');
  assert.equal(pkceParsed.pkceState, 'nonce_abc');

  const urlParsed = parseDerivOAuthFallbackInput(
    'https://app.deriv.com/?acct1=CR555&token1=a1-tok-1&cur1=USD&acct2=VRTC666&token2=a1-tok-2&cur2=USD',
  );
  assert.equal(urlParsed.mode, 'redirect_params');
  assert.equal(urlParsed.accounts.length, 2);

  const tokenParsed = parseDerivOAuthFallbackInput('eyJhbGciOiJSUzI1NiJ9.payload.sig, a1-xyz987654321');
  assert.equal(tokenParsed.mode, 'raw_tokens');
  assert.deepEqual(tokenParsed.rawTokens, ['eyJhbGciOiJSUzI1NiJ9.payload.sig', 'a1-xyz987654321']);
});

test('computeFptSurvivalProbability shrinks touch risk as remaining time drops', () => {
  const pAt180s = computeFptSurvivalProbability({
    spot: 1000,
    barrierPrice: 1005,
    sigmaPerSqrtSec: 0.2,
    remainingSeconds: 180,
    driftPerSec: 0,
  });
  const pAt30s = computeFptSurvivalProbability({
    spot: 1000,
    barrierPrice: 1005,
    sigmaPerSqrtSec: 0.2,
    remainingSeconds: 30,
    driftPerSec: 0,
  });
  assert.ok(pAt30s > pAt180s, `Expected 30s survival (${pAt30s}) > 180s survival (${pAt180s})`);
  assert.ok(pAt30s > 0.9 && pAt30s <= 1);
});

test('computeNotouchExpectedValue computes exact break-even and positive EV', () => {
  const res = computeNotouchExpectedValue({
    survivalProb: 0.9,
    askPrice: 10,
    payout: 12.5,
  });
  assert.equal(res.netProfit, 2.5);
  assert.ok(Math.abs(res.breakEvenSurvivalProb - 0.8) < 1e-9);
  // EV = 0.9 * 2.5 - 0.1 * 10 = 2.25 - 1.0 = 1.25
  assert.ok(Math.abs(res.expectedValue - 1.25) < 1e-9);
});

test('DerivOAuthAndWsClient preserves accounts and switches via browser_bridge when server WS transport fails', async () => {
  const client = new DerivOAuthAndWsClient({
    appId: '1089',
    wsUrl: 'ws://127.0.0.1:1/unreachable',
  });
  const accounts = parseDerivOAuthParams(
    new URLSearchParams('acct1=CR9001&token1=a1-real&cur1=USD&acct2=VRTC9002&token2=a1-demo&cur2=USD'),
  );

  const status = await client.ingestOAuthAccounts(accounts);
  assert.equal(status.authorized, true);
  assert.equal(status.wsFallbackRequired, true);
  assert.equal(status.connectionMode, 'browser_bridge');
  assert.equal(status.activeLoginId, 'VRTC9002');
  assert.equal(status.accounts.length, 2);

  const synced = client.applyBrowserBridgeSync({
    activeLoginId: 'VRTC9002',
    activeBalance: 9850.5,
    activeCurrency: 'USD',
    latencyMs: 42.3,
    authorized: true,
    accounts: [
      { loginId: 'CR9001', currency: 'USD', accountType: 'real', isVirtual: false, balance: 250 },
      { loginId: 'VRTC9002', currency: 'USD', accountType: 'demo', isVirtual: true, balance: 9850.5 },
    ],
  });
  assert.equal(synced.activeBalance, 9850.5);
  assert.equal(synced.latencyMs, 42.3);

  const switched = await client.switchAccount('CR9001');
  assert.equal(switched.activeLoginId, 'CR9001');
  assert.equal(switched.activeAccountType, 'real');
  assert.equal(switched.activeBalance, 250);
  client.disconnect();
});

test('DerivOAuthAndWsClient queues pendingRawTokens for browser bridge when server WS transport fails', async () => {
  const client = new DerivOAuthAndWsClient({
    appId: '1089',
    wsUrl: 'ws://127.0.0.1:1/unreachable',
  });
  const status = await client.ingestRawTokens(['a1-sample-token-12345']);
  assert.equal(status.wsFallbackRequired, true);
  assert.equal(status.connectionMode, 'browser_bridge');
  assert.deepEqual(client.getPendingRawTokens(), ['a1-sample-token-12345']);
  client.disconnect();
});

test('parseDerivDurationSpec parses Deriv min/max contract duration strings', () => {
  assert.deepEqual(parseDerivDurationSpec('2m'), { value: 2, unit: 'm', seconds: 120 });
  assert.deepEqual(parseDerivDurationSpec('15s'), { value: 15, unit: 's', seconds: 15 });
  assert.deepEqual(parseDerivDurationSpec('5t'), { value: 5, unit: 't', seconds: 10 });
  assert.equal(parseDerivDurationSpec('invalid'), null);
});

test('DerivOAuthAndWsClient strictly complies with Deriv Options API v1 schemas for active_symbols, contracts_for, proposal, buy, open_contract, transaction, and sell', async () => {
  const receivedRequests: Array<Record<string, unknown>> = [];
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((resolve) => wss.once('listening', resolve));
  const addr = wss.address();
  assert.ok(addr && typeof addr === 'object');

  wss.on('connection', (socket) => {
    socket.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      receivedRequests.push(msg);
      const reqId = msg.req_id;

      if (msg.ping) {
        socket.send(JSON.stringify({ msg_type: 'ping', ping: 'pong', req_id: reqId }));
        return;
      }

      if (msg.active_symbols) {
        if ('product_type' in msg) {
          socket.send(
            JSON.stringify({
              msg_type: 'active_symbols',
              req_id: reqId,
              error: { code: 'InputValidationFailed', message: 'Input validation failed: product_type' },
            }),
          );
          return;
        }
        socket.send(
          JSON.stringify({
            msg_type: 'active_symbols',
            req_id: reqId,
            active_symbols: [
              {
                underlying_symbol: 'R_100',
                underlying_symbol_name: 'Volatility 100 Index',
                market: 'synthetic_index',
                submarket: 'random_index',
                pip_size: 0.01,
                exchange_is_open: 1,
                is_trading_suspended: 0,
              },
            ],
          }),
        );
        return;
      }

      if (msg.contracts_for) {
        if ('currency' in msg || 'product_type' in msg) {
          socket.send(
            JSON.stringify({
              msg_type: 'contracts_for',
              req_id: reqId,
              error: { code: 'InputValidationFailed', message: 'Input validation failed: currency, product_type' },
            }),
          );
          return;
        }
        socket.send(
          JSON.stringify({
            msg_type: 'contracts_for',
            req_id: reqId,
            contracts_for: {
              available: [
                {
                  contract_type: 'NOTOUCH',
                  contract_display: 'Does Not Touch',
                  expiry_type: 'intraday',
                  min_contract_duration: '2m',
                  max_contract_duration: '1d',
                  barrier: '+2.50',
                  market: 'synthetic_index',
                  submarket: 'random_index',
                },
              ],
            },
          }),
        );
        return;
      }

      if (msg.proposal) {
        // Strict Options API v1 schema enforcement: symbol is forbidden; underlying_symbol is required.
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
        if (!('underlying_symbol' in msg)) {
          socket.send(
            JSON.stringify({
              msg_type: 'proposal',
              req_id: reqId,
              error: { code: 'InputValidationFailed', message: 'Input validation failed: underlying_symbol' },
            }),
          );
          return;
        }
        if (msg.duration_unit === 's') {
          socket.send(
            JSON.stringify({
              msg_type: 'proposal',
              req_id: reqId,
              error: { code: 'ContractCreationFailure', message: 'Trading is not offered for this duration.' },
            }),
          );
          return;
        }
        // Reject too-tight barrier to verify matching-sign fallback (preserves LOWER '-' direction!)
        if (msg.barrier === '-0.10') {
          socket.send(
            JSON.stringify({
              msg_type: 'proposal',
              req_id: reqId,
              error: { code: 'ContractCreationFailure', message: 'Barrier is too close to spot.' },
            }),
          );
          return;
        }
        socket.send(
          JSON.stringify({
            msg_type: 'proposal',
            req_id: reqId,
            proposal: {
              id: 'prop-v1-abc12345678901234567890123456789',
              ask_price: Number(msg.amount),
              payout: Number((Number(msg.amount) * 1.24).toFixed(2)),
              spot: 1125.4,
              date_expiry: Math.floor(Date.now() / 1000) + 120,
              longcode: 'Win payout if Volatility 100 Index does not touch spot - 2.50.',
            },
          }),
        );
        return;
      }

      if (msg.buy) {
        socket.send(
          JSON.stringify({
            msg_type: 'buy',
            req_id: reqId,
            buy: {
              contract_id: 77889901,
              buy_price: 10.5,
              payout: 13.02,
              balance_after: 9989.5,
              transaction_id: 55112233,
            },
          }),
        );
        socket.send(
          JSON.stringify({
            msg_type: 'transaction',
            transaction: {
              transaction_id: 55112233,
              action: 'buy',
              amount: -10.5,
              balance: 9989.5,
              contract_id: 77889901,
              underlying_symbol: 'R_100',
              transaction_time: Math.floor(Date.now() / 1000),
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
              contract_id: 77889901,
              underlying_symbol: 'R_100',
              contract_type: 'NOTOUCH',
              buy_price: '10.50',
              bid_price: '11.40',
              payout: '13.02',
              profit: '0.90',
              profit_percentage: 8.57,
              entry_spot: '1125.40',
              current_spot: '1126.10',
              barrier: '1122.90',
              date_start: Math.floor(Date.now() / 1000),
              date_expiry: Math.floor(Date.now() / 1000) + 120,
              is_sold: 0,
              is_valid_to_sell: 1,
              status: 'open',
              longcode: 'Does not touch 1122.90',
            },
          }),
        );
        return;
      }

      if (msg.sell) {
        socket.send(
          JSON.stringify({
            msg_type: 'sell',
            req_id: reqId,
            sell: {
              contract_id: 77889901,
              sold_for: 11.4,
              balance_after: 10000.9,
              transaction_id: 55112244,
            },
          }),
        );
      }
    });
  });

  const client = new DerivOAuthAndWsClient({
    appId: '356cSmE88svIoFbsec3K5',
    wsUrl: `ws://127.0.0.1:${addr.port}/trading/v1/options/ws/demo`,
  });

  try {
    // Mark client authorized as an Options API session
    await client.ensureConnected();
    (client as unknown as { authorized: boolean; authMode: string; activeLoginId: string; activeCurrency: string }).authorized = true;
    (client as unknown as { authMode: string }).authMode = 'oauth_bearer';
    (client as unknown as { activeLoginId: string }).activeLoginId = 'DOT90004580';
    (client as unknown as { activeCurrency: string }).activeCurrency = 'USD';

    const symbols = await client.getActiveNotouchSymbols(10);
    assert.equal(symbols.length, 1);
    assert.equal(symbols[0].symbol, 'R_100');
    assert.equal(symbols[0].displayName, 'Volatility 100 Index');
    assert.equal(symbols[0].pip, 0.01);

    // Request with 60s (sub-minimum seconds!) and tight LOWER barrier -0.10:
    // Client must send underlying_symbol (no symbol), convert 60s -> 2m per contracts_for,
    // and preserve LOWER '-' sign (-2.50) when retrying barrier!
    const quote = await client.getNotouchProposal({
      symbol: 'R_100',
      barrier: '-0.10',
      duration: 60,
      durationUnit: 's',
      amount: 10.504,
      basis: 'stake',
    });

    assert.equal(quote.id, 'prop-v1-abc12345678901234567890123456789');
    assert.equal(quote.duration, 2);
    assert.equal(quote.durationUnit, 'm');
    assert.equal(quote.barrier, '-2.50');
    assert.equal(quote.askPrice, 10.5);

    const proposalReqs = receivedRequests.filter((r) => r.proposal === 1);
    assert.ok(proposalReqs.length >= 1);
    for (const pr of proposalReqs) {
      assert.equal('symbol' in pr, false, 'Options API proposal must NEVER include symbol');
      assert.equal(pr.underlying_symbol, 'R_100');
    }

    const bought = await client.buyNotouchContract(quote.id, quote.askPrice * 1.0234);
    assert.equal(bought.contractId, 77889901);
    assert.equal(bought.buyPrice, 10.5);
    assert.equal(bought.payout, 13.02);
    assert.equal(client.getStatus().activeBalance, 9989.5);

    // Buy request price must be rounded to 2 decimal places
    const buyReq = receivedRequests.find((r) => r.buy === quote.id);
    assert.equal(buyReq?.price, 10.75);

    // Open contract and transaction from Options API v1 fields must be parsed cleanly
    const open = client.getOpenContracts();
    assert.equal(open.length, 1);
    assert.equal(open[0].symbol, 'R_100');
    assert.equal(open[0].bidPrice, 11.4);
    assert.equal(open[0].currentSpot, 1126.1);

    const txs = client.getRecentTransactions();
    assert.equal(txs.length, 1);
    assert.equal(txs[0].symbol, 'R_100');
    assert.equal(txs[0].balanceAfter, 9989.5);

    const sold = await client.sellContractEarly(77889901, 0);
    assert.equal(sold.soldFor, 11.4);
    assert.equal(client.getStatus().activeBalance, 10000.9);
  } finally {
    client.disconnect();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  }
});

test('DerivOAuthAndWsClient sends legacy symbol (not underlying_symbol) on Legacy v3 WebSocket', async () => {
  const receivedProposals: Array<Record<string, unknown>> = [];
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
        socket.send(JSON.stringify({ msg_type: 'contracts_for', req_id: reqId, contracts_for: { available: [] } }));
        return;
      }
      if (msg.proposal) {
        receivedProposals.push(msg);
        if ('underlying_symbol' in msg) {
          socket.send(
            JSON.stringify({
              msg_type: 'proposal',
              req_id: reqId,
              error: { code: 'InputValidationFailed', message: 'Input validation failed: underlying_symbol' },
            }),
          );
          return;
        }
        socket.send(
          JSON.stringify({
            msg_type: 'proposal',
            req_id: reqId,
            proposal: { id: 'legacy-prop-1', ask_price: 10, payout: 12.2, spot: 1000, date_expiry: 1_900_000_000 },
          }),
        );
      }
    });
  });

  const client = new DerivOAuthAndWsClient({
    appId: '1089',
    wsUrl: `ws://127.0.0.1:${addr.port}/websockets/v3`,
  });

  try {
    const quote = await client.getNotouchProposal({
      symbol: 'R_100',
      barrier: '+3.00',
      duration: 2,
      durationUnit: 'm',
      amount: 10,
    });
    assert.equal(quote.id, 'legacy-prop-1');
    assert.equal(receivedProposals.length, 1);
    assert.equal(receivedProposals[0].symbol, 'R_100');
    assert.equal('underlying_symbol' in receivedProposals[0], false);
  } finally {
    client.disconnect();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  }
});

test('Serverless Deriv OAuth PKCE uses 32-char hex state + HttpOnly cookie and compact #deriv_session across cold instances', async () => {
  const prevVercel = process.env.VERCEL;
  process.env.VERCEL = '1';

  const appA = createExpressApp();
  const appB = createExpressApp();
  const appC = createExpressApp();
  const srvA = http.createServer(appA);
  const srvB = http.createServer(appB);
  const srvC = http.createServer(appC);

  await Promise.all([
    new Promise<void>((r) => srvA.listen(0, '127.0.0.1', r)),
    new Promise<void>((r) => srvB.listen(0, '127.0.0.1', r)),
    new Promise<void>((r) => srvC.listen(0, '127.0.0.1', r)),
  ]);

  const portA = (srvA.address() as { port: number }).port;
  const portB = (srvB.address() as { port: number }).port;
  const portC = (srvC.address() as { port: number }).port;

  const origFetch = globalThis.fetch;
  const fakeJwt = `eyJhbGciOiJSUzI1NiJ9.${'a'.repeat(900)}.sig`;
  let capturedVerifier = '';

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes('/oauth2/token')) {
      const bodyStr = typeof init?.body === 'string' ? init.body : '';
      const params = new URLSearchParams(bodyStr);
      capturedVerifier = params.get('code_verifier') || '';
      return new Response(
        JSON.stringify({ access_token: fakeJwt, token_type: 'bearer', expires_in: 3600, scope: 'trade' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.includes('/options/accounts') && !url.includes('/otp')) {
      return new Response(
        JSON.stringify({
          data: [
            { account_id: 'VRTC90001', account_type: 'demo', currency: 'USD', balance: 10000 },
            { account_id: 'CR90002', account_type: 'real', currency: 'USD', balance: 250 },
            { account_id: 'CR90003', account_type: 'real', currency: 'USDC', balance: 100 },
            { account_id: 'CR90004', account_type: 'real', currency: 'EUR', balance: 50 },
            { account_id: 'CR90005', account_type: 'real', currency: 'GBP', balance: 25 },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.includes('/otp')) {
      return new Response(JSON.stringify({ data: { url: 'ws://127.0.0.1:1/websockets/v3' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return origFetch(input, init);
  }) as typeof fetch;

  try {
    // 1. Instance A generates OAuth URL with 32-char lowercase hex state + deriv_pkce_ctx cookie
    const authRes = await origFetch(`http://127.0.0.1:${portA}/api/deriv/auth/url?origin=https://orange-notouch-syndicate.vercel.app`);
    assert.equal(authRes.status, 200);
    const setCookie = authRes.headers.get('set-cookie') || '';
    assert.match(setCookie, /deriv_pkce_ctx=[^;]+/);
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Lax/i);
    assert.match(setCookie, /Path=\//i);
    const cookiePair = setCookie.split(';')[0];

    const authBody = (await authRes.json()) as { url: string };
    const authUrl = new URL(authBody.url);
    const state = authUrl.searchParams.get('state') || '';
    const challenge = authUrl.searchParams.get('code_challenge') || '';
    assert.match(state, /^[0-9a-f]{32}$/, 'OAuth state must be a standard 32-char lowercase hex string');
    assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');

    // 2. Instance B rejects mismatched state even when valid deriv_pkce_ctx cookie is presented
    const badRes = await origFetch(
      `http://127.0.0.1:${portB}/auth/callback?code=code_123&state=${'0'.repeat(32)}`,
      { headers: { Cookie: cookiePair } },
    );
    assert.equal(badRes.status, 400);

    // 3. Instance B accepts matching state + cookie across cold instance boundary
    const cbRes = await origFetch(
      `http://127.0.0.1:${portB}/auth/callback?code=code_123&state=${encodeURIComponent(state)}`,
      { headers: { Cookie: cookiePair } },
    );
    assert.equal(cbRes.status, 200);
    const clearCookie = cbRes.headers.get('set-cookie') || '';
    assert.match(clearCookie, /deriv_pkce_ctx=.*Max-Age=0/i);

    // Verify PKCE code_verifier decrypted from cookie matches original SHA-256 code_challenge
    const expectedChallenge = crypto.createHash('sha256').update(capturedVerifier).digest('base64url');
    assert.equal(expectedChallenge, challenge);

    const html = await cbRes.text();
    assert.ok(html.includes('/#deriv_session='), 'Callback must return session via hash fragment');
    assert.equal(html.includes('/?deriv_session='), false, 'Callback must not leak session token into query string');

    const match = html.match(/\/#deriv_session=([^"'&<>\s]+)/);
    assert.ok(match && match[1]);
    const sessionToken = decodeURIComponent(match[1]);
    assert.ok(sessionToken.startsWith('sess1.'));
    // With 5 accounts sharing a ~925-byte JWT, deduplicated sess1 token must stay compact (<3.5KB instead of >6.5KB)
    assert.ok(sessionToken.length < 3500, `Expected compact sess1 token (<3500 chars), got ${sessionToken.length}`);

    // 4. Instance C restores full session + all 5 accounts purely from the compact sess1 token
    const statusRes = await origFetch(`http://127.0.0.1:${portC}/api/deriv/status`, {
      headers: { Authorization: `Bearer ${sessionToken}` },
    });
    assert.equal(statusRes.status, 200);
    const statusBody = (await statusRes.json()) as { status: { accounts: Array<{ loginId: string }> } };
    assert.equal(statusBody.status.accounts.length, 5);
    assert.equal(statusBody.status.accounts[0].loginId, 'VRTC90001');
  } finally {
    globalThis.fetch = origFetch;
    if (prevVercel === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = prevVercel;
    await Promise.all([
      new Promise<void>((r) => srvA.close(() => r())),
      new Promise<void>((r) => srvB.close(() => r())),
      new Promise<void>((r) => srvC.close(() => r())),
    ]);
  }
});

test('PAT sign-in sends dedicated patAppId via Deriv-App-ID header and preserves it in stateless sess1 token', async () => {
  const prevVercel = process.env.VERCEL;
  process.env.VERCEL = '1';

  const app = createExpressApp();
  const srv = http.createServer(app);
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as { port: number }).port;

  const origFetch = globalThis.fetch;
  const seenAppIds: string[] = [];

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const hdrs = new Headers(init?.headers);
    if (url.includes('/options/accounts') && !url.includes('/otp')) {
      seenAppIds.push(hdrs.get('Deriv-App-ID') || '');
      return new Response(
        JSON.stringify({
          data: [{ account_id: 'VRTC77777', account_type: 'demo', currency: 'USD', balance: 10000 }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.includes('/otp')) {
      seenAppIds.push(hdrs.get('Deriv-App-ID') || '');
      return new Response(JSON.stringify({ data: { url: 'ws://127.0.0.1:1/websockets/v3' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return origFetch(input, init);
  }) as typeof fetch;

  try {
    const res = await origFetch(`http://127.0.0.1:${port}/api/deriv/auth/fallback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ input: 'pat_test_token_abcdef1234', patAppId: 'PAT_APP_XYZ99' }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { sessionId: string; appId: string; status: { activeLoginId: string } };
    assert.equal(body.appId, 'PAT_APP_XYZ99');
    assert.equal(body.status.activeLoginId, 'VRTC77777');
    assert.ok(body.sessionId.startsWith('sess1.'));
    assert.ok(seenAppIds.length >= 2);
    assert.ok(seenAppIds.every((id) => id === 'PAT_APP_XYZ99'), `Expected Deriv-App-ID PAT_APP_XYZ99, got ${JSON.stringify(seenAppIds)}`);
  } finally {
    globalThis.fetch = origFetch;
    if (prevVercel === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = prevVercel;
    await new Promise<void>((r) => srv.close(() => r()));
  }
});



test('DerivOAuthAndWsClient fetchClosedNotouchContracts parses profit_table generations, filters non-NOTOUCH, honours date_from, and getContractSettlement mirrors Deriv\'s final state', async () => {
  const received: Array<Record<string, unknown>> = [];
  const nowSec = Math.floor(Date.now() / 1000);
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((resolve) => wss.once('listening', resolve));
  const addr = wss.address();
  assert.ok(addr && typeof addr === 'object');

  wss.on('connection', (socket) => {
    socket.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      const reqId = msg.req_id;
      received.push(msg);
      if (msg.ping) {
        socket.send(JSON.stringify({ msg_type: 'ping', ping: 'pong', req_id: reqId }));
        return;
      }
      if (msg.profit_table) {
        socket.send(
          JSON.stringify({
            msg_type: 'profit_table',
            req_id: reqId,
            profit_table: {
              count: 4,
              transactions: [
                {
                  contract_id: 22283469399,
                  contract_type: 'notouch',
                  underlying_symbol: 'R_100',
                  buy_price: '3.00',
                  sell_price: '0.00',
                  payout: '5.83',
                  profit: '-3.00',
                  status: 'lost',
                  is_sold: 1,
                  purchase_timestamp: nowSec - 600,
                  sell_timestamp: nowSec - 480,
                  longcode: 'Win payout if Volatility 100 Index does not touch 1133.514 over the next 2 minutes.',
                  shortcode: `NOTOUCH_R_100_${nowSec - 600}_2m_S_1133.514`,
                },
                {
                  // Legacy field names (purchase_time / sell_time) + lowercase type only in shortcode
                  contract_id: 22283469120,
                  underlying: 'R_100',
                  buy_price: '3.00',
                  sell_price: '3.13',
                  payout: '3.13',
                  profit: '0.13',
                  status: 'won',
                  purchase_time: nowSec - 3600 * 30,
                  sell_time: nowSec - 3600 * 30 + 120,
                  longcode: 'Win payout if Volatility 100 Index does not touch 1136.000 over the next 2 minutes.',
                  shortcode: 'notouch_R_100_legacy',
                },
                {
                  contract_id: 22283469000,
                  contract_type: 'CALL',
                  underlying_symbol: 'R_100',
                  buy_price: '3.00',
                  payout: '6.00',
                  profit: '3.00',
                  status: 'won',
                  purchase_time: nowSec - 100,
                  sell_time: nowSec - 50,
                },
              ],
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
              contract_id: Number(msg.contract_id),
              underlying_symbol: 'R_100',
              contract_type: 'NOTOUCH',
              buy_price: '3.00',
              bid_price: '0.00',
              payout: '5.83',
              profit: '-3.00',
              profit_percentage: -100,
              entry_spot: '1134.624',
              current_spot: '1133.500',
              barrier: '1133.514',
              date_start: nowSec - 600,
              date_expiry: nowSec - 480,
              is_sold: 1,
              is_valid_to_sell: 0,
              status: 'lost',
              longcode: 'x',
            },
          }),
        );
      }
    });
  });

  const client = new DerivOAuthAndWsClient({
    appId: '356cSmE88svIoFbsec3K5',
    wsUrl: `ws://127.0.0.1:${addr.port}/trading/v1/options/ws/demo`,
  });

  try {
    await client.ensureConnected();
    (client as unknown as { authorized: boolean }).authorized = true;
    (client as unknown as { authMode: string }).authMode = 'oauth_bearer';
    assert.equal(client.supportsDirectRequests(), true);

    const closed = await client.fetchClosedNotouchContracts({ limit: 50, dateFrom: nowSec - 3600 * 24 });
    const ptReq = received.find((r) => r.profit_table === 1);
    assert.ok(ptReq);
    assert.equal(ptReq!.limit, 50);
    assert.equal(ptReq!.date_from, nowSec - 3600 * 24);
    assert.equal(ptReq!.sort, 'DESC');

    // The 30h-old NOTOUCH row is outside the 24h lookback; the CALL row is never a NOTOUCH contract.
    assert.deepEqual(closed.map((c) => c.contractId), [22283469399]);
    assert.equal(closed[0].profit, -3);
    assert.equal(closed[0].status, 'lost');
    assert.equal(closed[0].purchaseTime, nowSec - 600);
    assert.equal(closed[0].sellTime, nowSec - 480);
    assert.equal(closed[0].barrier, '1133.514', 'barrier is recovered from the shortcode');

    // Without a lookback, the legacy-named NOTOUCH row is parsed too (type inferred from its shortcode prefix).
    const all = await client.fetchClosedNotouchContracts({ limit: 50 });
    assert.deepEqual(all.map((c) => c.contractId).sort(), [22283469120, 22283469399]);
    const legacy = all.find((c) => c.contractId === 22283469120)!;
    assert.equal(legacy.profit, 0.13);
    assert.equal(legacy.status, 'won');
    assert.equal(legacy.barrier, '1136.000', 'barrier falls back to the longcode when the shortcode has no barrier token');
    assert.equal(client.getSettledContracts().length, 2);

    // Read-only settlement lookup mirrors Deriv's final state for the contract.
    const settled = await client.getContractSettlement(22283469399);
    assert.ok(settled);
    assert.equal(settled!.isSold, true);
    assert.equal(settled!.status, 'lost');
    assert.equal(settled!.profit, -3);
    assert.ok(client.getOpenContracts().some((c) => c.contractId === 22283469399 && c.isSold));
    assert.equal(client.getSettledContracts().find((c) => c.contractId === 22283469399)?.profit, -3);
    const lookup = received.filter((r) => r.proposal_open_contract === 1).pop()!;
    assert.equal(lookup.contract_id, 22283469399);
    assert.equal('subscribe' in lookup, false, 'settlement lookup must not subscribe');

    // Browser-bridge mode: no direct Deriv requests may be attempted; mirrored settled contracts are exposed instead.
    client.applyBrowserBridgeSync({
      authorized: true,
      activeLoginId: 'VRTC123',
      openContracts: [],
      settledContracts: [
        {
          contractId: 1,
          symbol: 'R_100',
          contractType: 'NOTOUCH',
          buyPrice: 3,
          sellPrice: 3.13,
          payout: 3.13,
          profit: 0.13,
          status: 'won',
          barrier: '1136.000',
          entrySpot: 1134.624,
          exitSpot: 1135.1,
          purchaseTime: nowSec - 100,
          sellTime: nowSec - 50,
          dateExpiry: 0,
          longcode: '',
          shortcode: '',
        },
      ],
    });
    (client as unknown as { wsFallbackRequired: boolean }).wsFallbackRequired = true;
    client.disconnect();
    assert.equal(client.supportsDirectRequests(), false);
    assert.equal((await client.getContractSettlement(1)) === null, true);
    assert.deepEqual(await client.fetchClosedNotouchContracts(), []);
    assert.equal(client.getSettledContracts().find((c) => c.contractId === 1)?.profit, 0.13);
  } finally {
    client.disconnect();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  }
});
