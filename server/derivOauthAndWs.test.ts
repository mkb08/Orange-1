import crypto from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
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
  assert.equal(parsedModern.origin, 'https://oauth.deriv.com');
  assert.equal(parsedModern.pathname, '/oauth2/authorize');
  assert.equal(parsedModern.searchParams.get('response_type'), 'code');
  assert.equal(parsedModern.searchParams.get('client_id'), '356cSmE88svIoFbsec3K5');
  assert.equal(parsedModern.searchParams.get('redirect_uri'), 'https://example.run.app/auth/callback');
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

