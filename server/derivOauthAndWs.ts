import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { appConfig } from './config.ts';

export type AccountType = 'real' | 'demo';
export type DerivAuthMode = 'oauth_bearer' | 'pat' | 'legacy';

export interface DerivLinkedAccount {
  loginId: string;
  token: string;
  currency: string;
  accountType: AccountType;
  isVirtual: boolean;
  balance?: number;
  landingCompany?: string;
}

export interface PkcePair {
  codeVerifier: string;
  codeChallenge: string;
  codeChallengeMethod: 'S256';
}

export interface DerivProposalSpec {
  symbol: string;
  barrier: string;
  duration: number;
  durationUnit: 't' | 's' | 'm' | 'h' | 'd';
  amount: number;
  basis?: 'stake' | 'payout';
  currency?: string;
  dateExpiry?: number;
}

export interface DerivProposalQuote {
  id: string;
  symbol: string;
  barrier: string;
  duration: number;
  durationUnit: string;
  askPrice: number;
  payout: number;
  spot: number;
  netProfit: number;
  impliedTouchBreakEvenProb: number;
  impliedNoTouchBreakEvenProb: number;
  yieldRatio: number;
  dateExpiry: number;
  longcode: string;
}

export interface DerivNotouchContractOffer {
  symbol: string;
  displayName: string;
  market: string;
  submarket: string;
  contractType: 'NOTOUCH';
  barrierCategory: string;
  barriers: number;
  minDuration: string;
  maxDuration: string;
  availableBarriers: string[];
  expiryType: string;
}

export interface DerivOpenContract {
  contractId: number;
  symbol: string;
  contractType: string;
  buyPrice: number;
  bidPrice: number;
  payout: number;
  profit: number;
  profitPercentage: number;
  entrySpot: number;
  currentSpot: number;
  barrier: string;
  dateStart: number;
  dateExpiry: number;
  isSold: boolean;
  isValidToSell: boolean;
  status: string;
  longcode: string;
}

export interface DerivTransactionRecord {
  transactionId: number;
  action: string;
  amount: number;
  balanceAfter: number;
  contractId?: number;
  symbol?: string;
  transactionTime: number;
  longcode?: string;
}

/**
 * A NOTOUCH contract Deriv has already settled (profit_table row, optionally enriched with
 * proposal_open_contract telemetry). This is Deriv's authoritative record of a closed position.
 */
export interface DerivClosedContract {
  contractId: number;
  symbol: string;
  contractType: string;
  buyPrice: number;
  sellPrice: number;
  payout: number;
  profit: number;
  /** Deriv settlement status: 'won' | 'lost' | 'sold' (early resale). */
  status: string;
  barrier: string;
  entrySpot: number;
  exitSpot: number;
  /** Epoch seconds. */
  purchaseTime: number;
  /** Epoch seconds. */
  sellTime: number;
  dateExpiry: number;
  longcode: string;
  shortcode: string;
}

export interface DerivActiveSymbol {
  symbol: string;
  displayName: string;
  market: string;
  marketDisplayName: string;
  submarket: string;
  submarketDisplayName: string;
  pip: number;
  exchangeIsOpen: boolean;
}

export function isLegacyNumericAppId(appId: string): boolean {
  return /^\d+$/.test(appId.trim());
}

export function classifyDerivAccountType(loginId: string, accountTypeHint?: string): AccountType {
  const hint = (accountTypeHint || '').trim().toLowerCase();
  if (hint === 'demo' || hint === 'virtual') return 'demo';
  if (hint === 'real') return 'real';
  const upper = loginId.trim().toUpperCase();
  if (upper.startsWith('VRTC') || upper.startsWith('VRW')) {
    return 'demo';
  }
  return 'real';
}

export function generatePkcePair(): PkcePair {
  const codeVerifier = crypto.randomBytes(48).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  return {
    codeVerifier,
    codeChallenge,
    codeChallengeMethod: 'S256',
  };
}

export function buildDerivPkceOAuthUrl(options: {
  clientId?: string;
  redirectUri: string;
  scope?: string;
  state: string;
  codeChallenge: string;
  codeChallengeMethod?: 'S256';
}): string {
  const clientId = (options.clientId || appConfig.deriv.oauthClientId || appConfig.deriv.appId).trim();
  const scope = (options.scope || appConfig.deriv.oauthScopes).trim();
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: options.redirectUri,
    scope,
    state: options.state,
    code_challenge: options.codeChallenge,
    code_challenge_method: options.codeChallengeMethod || 'S256',
  });
  return `${appConfig.deriv.oauthAuthorizeUrl}?${params.toString()}`;
}

export function buildDerivLegacyOAuthUrl(options?: {
  appId?: string;
  redirectUri?: string;
  language?: string;
  brand?: string;
}): string {
  const appId = (options?.appId || appConfig.deriv.appId).trim();
  const language = (options?.language || appConfig.deriv.defaultLanguage).trim();
  const brand = (options?.brand || appConfig.deriv.brand).trim();
  const params = new URLSearchParams({
    app_id: appId,
    l: language,
    brand,
  });
  if (options?.redirectUri) {
    params.set('redirect_uri', options.redirectUri);
  }
  return `${appConfig.deriv.oauthBaseUrl}?${params.toString()}`;
}

export function buildDerivOAuthUrl(options?: {
  appId?: string;
  redirectUri?: string;
  language?: string;
  brand?: string;
  scope?: string;
  state?: string;
  codeChallenge?: string;
  legacy?: boolean;
}): string {
  const appId = (options?.appId || appConfig.deriv.appId).trim();
  if (options?.legacy) {
    return buildDerivLegacyOAuthUrl({
      appId,
      redirectUri: options?.redirectUri,
      language: options?.language,
      brand: options?.brand,
    });
  }
  if (options?.codeChallenge && options?.state && options?.redirectUri) {
    return buildDerivPkceOAuthUrl({
      clientId: appId,
      redirectUri: options.redirectUri,
      scope: options.scope,
      state: options.state,
      codeChallenge: options.codeChallenge,
    });
  }
  if (isLegacyNumericAppId(appId)) {
    return buildDerivLegacyOAuthUrl({
      appId,
      redirectUri: options?.redirectUri,
      language: options?.language,
      brand: options?.brand,
    });
  }
  const pkce = generatePkcePair();
  const state = options?.state || crypto.randomBytes(16).toString('hex');
  return buildDerivPkceOAuthUrl({
    clientId: appId,
    redirectUri: options?.redirectUri || appConfig.deriv.redirectUri,
    scope: options?.scope,
    state,
    codeChallenge: pkce.codeChallenge,
  });
}

async function readDerivRestJson(res: Response, contextLabel: string): Promise<Record<string, unknown>> {
  const text = await res.text();
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = null;
  }

  if (!res.ok) {
    if (res.status === 520 || res.status === 403 || text.includes('<html') || text.includes('Cloudflare')) {
      throw new Error(
        `Deriv REST edge returned HTTP ${res.status} (${contextLabel} blocked at container egress / Cloudflare WAF).`,
      );
    }
    const apiErr =
      (json?.error_description as string | undefined) ||
      (json?.error as string | undefined) ||
      (json?.message as string | undefined) ||
      (Array.isArray(json?.errors) && json.errors[0] && typeof (json.errors[0] as Record<string, unknown>).message === 'string'
        ? String((json.errors[0] as Record<string, unknown>).message)
        : undefined) ||
      `HTTP ${res.status}`;
    throw new Error(`Deriv ${contextLabel} failed: ${apiErr}`);
  }

  if (!json) {
    throw new Error(`Deriv ${contextLabel} returned a non-JSON response.`);
  }
  return json;
}

export async function exchangeDerivPkceToken(params: {
  code: string;
  codeVerifier: string;
  clientId?: string;
  clientSecret?: string;
  redirectUri: string;
}): Promise<{ accessToken: string; tokenType: string; expiresIn: number; scope?: string }> {
  const clientId = (params.clientId || appConfig.deriv.oauthClientId || appConfig.deriv.appId).trim();
  const clientSecret = (params.clientSecret ?? appConfig.deriv.oauthClientSecret ?? '').trim();
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: clientId,
    code: params.code,
    code_verifier: params.codeVerifier,
    redirect_uri: params.redirectUri,
  });
  if (clientSecret) {
    body.set('client_secret', clientSecret);
  }

  const res = await fetch(appConfig.deriv.oauthTokenUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: body.toString(),
  });

  const json = await readDerivRestJson(res, 'oauth2/token');
  const accessToken = typeof json.access_token === 'string' ? json.access_token.trim() : '';
  if (!accessToken) {
    throw new Error('Deriv oauth2/token response did not contain an access_token.');
  }

  return {
    accessToken,
    tokenType: String(json.token_type || 'Bearer'),
    expiresIn: Number(json.expires_in || 3600),
    scope: typeof json.scope === 'string' ? json.scope : undefined,
  };
}

export function normalizeDerivOptionsAccountsPayload(
  json: Record<string, unknown>,
  accessToken: string,
): DerivLinkedAccount[] {
  const rawData = json.data ?? json.accounts ?? json;
  const rows = Array.isArray(rawData)
    ? (rawData as Array<Record<string, unknown>>)
    : rawData && typeof rawData === 'object' && ('account_id' in rawData || 'accountId' in rawData || 'loginid' in rawData)
      ? [rawData as Record<string, unknown>]
      : [];

  const accounts: DerivLinkedAccount[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const loginId = String(row.account_id || row.accountId || row.loginid || '').trim();
    if (!loginId || seen.has(loginId)) continue;
    seen.add(loginId);
    const accountType = classifyDerivAccountType(
      loginId,
      typeof row.account_type === 'string'
        ? row.account_type
        : typeof row.accountType === 'string'
          ? row.accountType
          : undefined,
    );
    accounts.push({
      loginId,
      token: accessToken,
      currency: String(row.currency || 'USD').trim().toUpperCase(),
      accountType,
      isVirtual: accountType === 'demo',
      balance: typeof row.balance === 'number' ? row.balance : Number.isFinite(Number(row.balance)) ? Number(row.balance) : undefined,
      landingCompany: typeof row.group === 'string' ? row.group : typeof row.landing_company === 'string' ? row.landing_company : undefined,
    });
  }
  return accounts;
}

export async function fetchDerivOptionsAccounts(
  accessToken: string,
  appIdForPat?: string,
): Promise<DerivLinkedAccount[]> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
    Accept: 'application/json',
  };
  if (appIdForPat) {
    headers['Deriv-App-ID'] = appIdForPat;
  }
  const res = await fetch(`${appConfig.deriv.restBaseUrl}/trading/v1/options/accounts`, {
    method: 'GET',
    headers,
  });
  const json = await readDerivRestJson(res, 'GET /trading/v1/options/accounts');
  return normalizeDerivOptionsAccountsPayload(json, accessToken);
}

export async function requestDerivWsOtp(
  accessToken: string,
  accountId: string,
  appIdForPat?: string,
): Promise<{ wsUrl: string }> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
    Accept: 'application/json',
  };
  if (appIdForPat) {
    headers['Deriv-App-ID'] = appIdForPat;
  }
  const res = await fetch(
    `${appConfig.deriv.restBaseUrl}/trading/v1/options/accounts/${encodeURIComponent(accountId)}/otp`,
    {
      method: 'POST',
      headers,
    },
  );
  const json = await readDerivRestJson(res, 'POST /trading/v1/options/accounts/{accountId}/otp');
  const dataObj = (json.data && typeof json.data === 'object' ? json.data : json) as Record<string, unknown>;
  const wsUrl = typeof dataObj.url === 'string' ? dataObj.url.trim() : '';
  if (!wsUrl) {
    throw new Error('Deriv OTP endpoint did not return a WebSocket URL.');
  }
  return { wsUrl };
}

export function parseDerivOAuthParams(
  paramsInput: URLSearchParams | Record<string, unknown>,
): DerivLinkedAccount[] {
  const entries = new Map<string, string>();
  if (paramsInput instanceof URLSearchParams) {
    for (const [key, value] of paramsInput.entries()) {
      entries.set(key.trim(), value.trim());
    }
  } else {
    for (const [key, value] of Object.entries(paramsInput)) {
      if (typeof value === 'string') {
        entries.set(key.trim(), value.trim());
      } else if (Array.isArray(value) && typeof value[0] === 'string') {
        entries.set(key.trim(), value[0].trim());
      }
    }
  }

  const accounts: DerivLinkedAccount[] = [];
  const seenLoginIds = new Set<string>();

  for (let index = 1; index <= 25; index += 1) {
    const acct = entries.get(`acct${index}`);
    const token = entries.get(`token${index}`);
    const cur = entries.get(`cur${index}`) || 'USD';
    if (!acct && !token) {
      if (index > 1) break;
      continue;
    }
    if (acct && token && !seenLoginIds.has(acct)) {
      seenLoginIds.add(acct);
      const accountType = classifyDerivAccountType(acct);
      accounts.push({
        loginId: acct,
        token,
        currency: cur.toUpperCase(),
        accountType,
        isVirtual: accountType === 'demo',
      });
    }
  }

  return accounts;
}

export interface ParsedFallbackResult {
  accounts: DerivLinkedAccount[];
  rawTokens: string[];
  pkceCode?: string;
  pkceState?: string;
  mode: 'pkce_callback' | 'redirect_params' | 'raw_tokens';
}

export function parseDerivOAuthFallbackInput(rawInput: string): ParsedFallbackResult {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new Error('OAuth redirect URL or token input cannot be empty.');
  }

  // Case 1: Modern OAuth 2.0 PKCE callback URL (?code=...&state=...)
  if (trimmed.includes('code=')) {
    let queryString = trimmed;
    if (trimmed.includes('://')) {
      const parsed = new URL(trimmed);
      queryString = parsed.search ? parsed.search.slice(1) : parsed.hash.replace(/^#/, '');
    } else if (trimmed.includes('?')) {
      queryString = trimmed.split('?').slice(1).join('?');
    } else if (trimmed.startsWith('#')) {
      queryString = trimmed.slice(1);
    }
    const searchParams = new URLSearchParams(queryString);
    const pkceCode = searchParams.get('code')?.trim();
    const pkceState = searchParams.get('state')?.trim() || undefined;
    if (pkceCode) {
      return {
        accounts: [],
        rawTokens: [],
        pkceCode,
        pkceState,
        mode: 'pkce_callback',
      };
    }
  }

  // Case 2: Legacy redirect URL with acctN/tokenN query or hash parameters
  if (trimmed.includes('acct1=') || trimmed.includes('token1=')) {
    let queryString = trimmed;
    if (trimmed.includes('://')) {
      const parsed = new URL(trimmed);
      queryString = parsed.search
        ? parsed.search.slice(1)
        : parsed.hash.replace(/^#/, '');
    } else if (trimmed.includes('?')) {
      queryString = trimmed.split('?').slice(1).join('?');
    } else if (trimmed.startsWith('#')) {
      queryString = trimmed.slice(1);
    }

    const searchParams = new URLSearchParams(queryString);
    const accounts = parseDerivOAuthParams(searchParams);
    if (accounts.length === 0) {
      throw new Error('Could not extract valid acctN/tokenN pairs from the pasted redirect URL.');
    }
    return {
      accounts,
      rawTokens: accounts.map((a) => a.token),
      mode: 'redirect_params',
    };
  }

  // Case 3: Raw Deriv Personal Access Token (PAT), Bearer JWT, or legacy API token(s)
  const tokens = trimmed
    .split(/[\s,;]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 8 && /^[A-Za-z0-9._-]+$/.test(t));

  if (tokens.length === 0) {
    throw new Error(
      'Invalid input. Paste the full Deriv OAuth callback URL (?code=...&state=... or ?acct1=...&token1=...) or a valid Deriv API token.',
    );
  }

  return {
    accounts: [],
    rawTokens: Array.from(new Set(tokens)),
    mode: 'raw_tokens',
  };
}

/**
 * First-Passage Time (reflection principle) survival probability for a NOTOUCH barrier.
 * Computes P(max_{u in [0, tau]} |W_u| < distance) or one-sided barrier survival with drift.
 */
export function computeFptSurvivalProbability(params: {
  spot: number;
  barrierPrice: number;
  sigmaPerSqrtSec: number;
  remainingSeconds: number;
  driftPerSec?: number;
}): number {
  const { spot, barrierPrice, sigmaPerSqrtSec, remainingSeconds, driftPerSec = 0 } = params;
  if (remainingSeconds <= 0) return 1;
  if (sigmaPerSqrtSec <= 0) {
    return Math.abs(barrierPrice - spot) > 0 ? 1 : 0;
  }

  const isUpper = barrierPrice > spot;
  const distance = Math.abs(barrierPrice - spot);
  if (distance <= 1e-12) return 0;

  // Drift directed toward the barrier increases touch probability
  const signedDrift = isUpper ? driftPerSec : -driftPerSec;
  const sqrtT = Math.sqrt(remainingSeconds);
  const denom = sigmaPerSqrtSec * sqrtT;

  const d1 = (distance - signedDrift * remainingSeconds) / denom;
  const d2 = (-distance - signedDrift * remainingSeconds) / denom;

  const expArg = Math.min(40, Math.max(-40, (2 * signedDrift * distance) / (sigmaPerSqrtSec * sigmaPerSqrtSec)));
  const touchProb = Math.min(
    1,
    Math.max(0, normalCdf(-d1) + Math.exp(expArg) * normalCdf(d2)),
  );
  return Math.min(1, Math.max(0, 1 - touchProb));
}

export function normalCdf(x: number): number {
  // Abramowitz & Stegun 7.1.26 high-precision erf approximation
  const sign = x < 0 ? -1 : 1;
  const absX = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * absX);
  const y =
    1 -
    (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t) *
      Math.exp(-absX * absX);
  return 0.5 * (1 + sign * y);
}

export function computeNotouchExpectedValue(params: {
  survivalProb: number;
  askPrice: number;
  payout: number;
}): {
  netProfit: number;
  expectedValue: number;
  evRatio: number;
  breakEvenSurvivalProb: number;
} {
  const { survivalProb, askPrice, payout } = params;
  if (askPrice <= 0 || payout <= 0) {
    return { netProfit: 0, expectedValue: 0, evRatio: 0, breakEvenSurvivalProb: 1 };
  }
  const netProfit = payout - askPrice;
  const p = Math.min(1, Math.max(0, survivalProb));
  const expectedValue = p * netProfit - (1 - p) * askPrice;
  const evRatio = expectedValue / askPrice;
  const breakEvenSurvivalProb = askPrice / payout;
  return { netProfit, expectedValue, evRatio, breakEvenSurvivalProb };
}

interface PendingRequest {
  resolve: (value: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  msgType?: string;
}

export interface DerivClientStatus {
  connected: boolean;
  connecting: boolean;
  authorized: boolean;
  connectionMode: 'server_ws' | 'browser_bridge' | 'disconnected';
  wsFallbackRequired: boolean;
  activeLoginId: string | null;
  activeAccountType: AccountType | null;
  activeCurrency: string | null;
  activeBalance: number | null;
  latencyMs: number | null;
  lastHeartbeatAt: number | null;
  reconnectAttempts: number;
  lastError: string | null;
  accounts: Array<Omit<DerivLinkedAccount, 'token'>>;
}

export function parseDerivDurationSpec(raw: string): {
  value: number;
  unit: 't' | 's' | 'm' | 'h' | 'd';
  seconds: number;
} | null {
  const match = /^(\d+)([tsmhd])$/i.exec(raw.trim());
  if (!match) return null;
  const value = Number.parseInt(match[1], 10);
  const unit = match[2].toLowerCase() as 't' | 's' | 'm' | 'h' | 'd';
  if (!Number.isFinite(value) || value <= 0) return null;
  const mult = unit === 'd' ? 86400 : unit === 'h' ? 3600 : unit === 'm' ? 60 : unit === 's' ? 1 : 2;
  return { value, unit, seconds: value * mult };
}

function roundDerivAmount(value: number, minValue = 0.01): number {
  const safe = Number.isFinite(value) ? Math.max(minValue, value) : minValue;
  return Math.round(safe * 100) / 100;
}

function formatBarrierWithSign(rawBarrier: string, wantPositive: boolean): string {
  const cleaned = rawBarrier.trim();
  if (/^[+-]\d+(\.\d+)?$/.test(cleaned)) {
    const magnitude = cleaned.slice(1);
    return `${wantPositive ? '+' : '-'}${magnitude}`;
  }
  const num = Number(cleaned);
  if (Number.isFinite(num)) {
    return `${wantPositive ? '+' : '-'}${Math.abs(num)}`;
  }
  return cleaned;
}

function toDerivNumber(value: unknown): number {
  if (value === null || value === undefined || value === '') return 0;
  const num = Number(value);
  return Number.isFinite(num) ? num : 0;
}

function toDerivEpochSeconds(value: unknown): number {
  const num = Number(value);
  if (Number.isFinite(num) && num > 0) {
    // Some Deriv payloads use milliseconds; normalise anything that looks like ms down to seconds.
    return num > 1e12 ? Math.floor(num / 1000) : Math.floor(num);
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : 0;
  }
  return 0;
}

/** True when a Deriv contract_type / shortcode prefix (e.g. 'NOTOUCH', 'notouch', 'NOTOUCH_R_100_...') is NOTOUCH. */
function isNotouchContractType(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  return raw.trim().split('_')[0].toUpperCase() === 'NOTOUCH';
}

/**
 * Parses a Deriv `proposal_open_contract` payload (stream push or direct lookup) into the
 * normalised contract shape. Returns null when the payload does not describe a contract.
 */
export function parseDerivOpenContract(poc: Record<string, unknown>): DerivOpenContract | null {
  const contractIdNum = Number(poc.contract_id);
  if (!Number.isFinite(contractIdNum) || contractIdNum <= 0) return null;
  return {
    contractId: contractIdNum,
    symbol: String(poc.underlying_symbol || poc.underlying || poc.symbol || ''),
    contractType: String(poc.contract_type || 'NOTOUCH'),
    buyPrice: toDerivNumber(poc.buy_price),
    bidPrice: toDerivNumber(poc.bid_price),
    payout: toDerivNumber(poc.payout),
    profit: toDerivNumber(poc.profit),
    profitPercentage: toDerivNumber(poc.profit_percentage),
    entrySpot: toDerivNumber(poc.entry_spot ?? poc.entry_tick),
    currentSpot: toDerivNumber(poc.current_spot ?? poc.exit_spot ?? poc.exit_tick),
    barrier: String(poc.barrier ?? ''),
    dateStart: toDerivEpochSeconds(poc.date_start),
    dateExpiry: toDerivEpochSeconds(poc.date_expiry),
    isSold: Boolean(poc.is_sold) || ['won', 'lost', 'sold'].includes(String(poc.status || '').toLowerCase()),
    isValidToSell: Boolean(poc.is_valid_to_sell),
    status: String(poc.status || 'open'),
    longcode: String(poc.longcode || ''),
  };
}

/**
 * Parses one `profit_table.transactions[]` row into a DerivClosedContract. Field names differ
 * slightly between Deriv API generations (purchase_time / purchase_timestamp, sell_time /
 * sell_timestamp / exit_tick_time ...), so every field is resolved defensively.
 */
export function parseDerivProfitTableTransaction(row: Record<string, unknown>): DerivClosedContract | null {
  const contractIdNum = Number(row.contract_id);
  if (!Number.isFinite(contractIdNum) || contractIdNum <= 0) return null;
  const shortcode = String(row.shortcode || '');
  const contractType = String(row.contract_type || shortcode.split('_')[0] || '');
  const longcode = String(row.longcode || '');
  const sellTime =
    toDerivEpochSeconds(row.sell_time) ||
    toDerivEpochSeconds(row.sell_timestamp) ||
    toDerivEpochSeconds(row.exit_tick_time) ||
    toDerivEpochSeconds(row.exit_tick_timestamp) ||
    toDerivEpochSeconds(row.date_settlement);
  const purchaseTime =
    toDerivEpochSeconds(row.purchase_time) ||
    toDerivEpochSeconds(row.purchase_timestamp) ||
    toDerivEpochSeconds(row.purchase_datetime) ||
    toDerivEpochSeconds(row.purchase_date) ||
    toDerivEpochSeconds(row.date_start);

  // Barrier: prefer an explicit field, then the shortcode (<TYPE>_<SYMBOL>_<START>_<DURATION><UNIT>_<S|P>_<BARRIER>...),
  // then the human longcode ("... does not touch 1133.51 ...").
  let barrier = String(row.barrier ?? '').trim();
  if (!barrier) {
    const shortcodeMatch = /^[A-Za-z0-9]+_.+?_\d{9,11}_\d+[a-zA-Z]_[SP]_([+-]?\d+(?:\.\d+)?)(?:_|$)/.exec(shortcode);
    if (shortcodeMatch) {
      barrier = shortcodeMatch[1];
    } else {
      const longcodeMatch = /touch\s+([+-]?\d+(?:\.\d+)?)/i.exec(longcode);
      if (longcodeMatch) barrier = longcodeMatch[1];
    }
  }

  return {
    contractId: contractIdNum,
    symbol: String(row.underlying_symbol || row.underlying || row.symbol || ''),
    contractType,
    buyPrice: toDerivNumber(row.buy_price),
    sellPrice: toDerivNumber(row.sell_price),
    payout: toDerivNumber(row.payout),
    profit: toDerivNumber(row.profit),
    status: String(row.status || (Number(row.profit) >= 0 ? 'won' : 'lost')).toLowerCase(),
    barrier,
    entrySpot: toDerivNumber(row.entry_spot ?? row.entry_tick),
    exitSpot: toDerivNumber(row.exit_spot ?? row.exit_tick),
    purchaseTime,
    sellTime: sellTime || purchaseTime,
    dateExpiry: toDerivEpochSeconds(row.date_expiry),
    longcode,
    shortcode,
  };
}

export class DerivOAuthAndWsClient extends EventEmitter {
  private ws: WebSocket | null = null;
  private reqIdCounter = 1;
  private pending = new Map<number, PendingRequest>();
  private pingTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private connectPromise: Promise<void> | null = null;
  private destroyed = false;

  private accounts = new Map<string, DerivLinkedAccount>();
  private pendingRawTokens: string[] = [];
  private authMode: DerivAuthMode = 'legacy';
  private bearerToken: string | null = null;
  private patAppId: string | null = appConfig.deriv.patAppId || null;
  private activeLoginId: string | null = null;
  private activeBalance: number | null = null;
  private activeCurrency: string | null = null;
  private authorized = false;
  private connecting = false;
  private wsFallbackRequired = false;
  private reconnectAttempts = 0;
  private latencyMs: number | null = null;
  private lastHeartbeatAt: number | null = null;
  private lastError: string | null = null;
  private suppressAutoReconnect = false;

  private activeSubscriptions = new Map<string, string>(); // key -> subscription_id
  private openContracts = new Map<number, DerivOpenContract>();
  private recentTransactions: DerivTransactionRecord[] = [];
  private settledContracts = new Map<number, DerivClosedContract>();

  public readonly appId: string;
  public wsUrl: string;
  private readonly defaultWsUrl: string;
  private readonly hasCustomWsUrl: boolean;

  constructor(options?: { appId?: string; wsUrl?: string }) {
    super();
    this.appId = (options?.appId || appConfig.deriv.appId).trim();
    this.hasCustomWsUrl = Boolean(options?.wsUrl);
    if (options?.wsUrl) {
      const base = options.wsUrl.trim();
      this.wsUrl = base.includes('api.derivws.com') || base.includes('?')
        ? base
        : `${base}?app_id=${encodeURIComponent(this.appId)}`;
    } else if (!isLegacyNumericAppId(this.appId)) {
      this.wsUrl = appConfig.deriv.wsPublicUrl;
    } else {
      this.wsUrl = `${appConfig.deriv.wsBaseUrl}?app_id=${encodeURIComponent(this.appId)}`;
    }
    this.defaultWsUrl = this.wsUrl;
  }

  public isOptionsApi(): boolean {
    return (
      this.authMode === 'oauth_bearer' ||
      this.authMode === 'pat' ||
      this.wsUrl.includes('api.derivws.com') ||
      this.wsUrl.includes('/trading/v1/options/')
    );
  }

  public getStatus(): DerivClientStatus {
    const active = this.activeLoginId ? this.accounts.get(this.activeLoginId) : undefined;
    const serverConnected = this.ws?.readyState === WebSocket.OPEN;
    const connectionMode: DerivClientStatus['connectionMode'] = serverConnected
      ? 'server_ws'
      : this.wsFallbackRequired && (this.authorized || this.pendingRawTokens.length > 0 || Boolean(this.bearerToken))
        ? 'browser_bridge'
        : 'disconnected';

    return {
      connected: serverConnected || (this.wsFallbackRequired && this.authorized),
      connecting: this.connecting,
      authorized: this.authorized,
      connectionMode,
      wsFallbackRequired: this.wsFallbackRequired,
      activeLoginId: this.activeLoginId,
      activeAccountType: active?.accountType ?? null,
      activeCurrency: this.activeCurrency ?? active?.currency ?? null,
      activeBalance: this.activeBalance ?? active?.balance ?? null,
      latencyMs: this.latencyMs,
      lastHeartbeatAt: this.lastHeartbeatAt,
      reconnectAttempts: this.reconnectAttempts,
      lastError: this.lastError,
      accounts: Array.from(this.accounts.values()).map(({ token: _omit, ...rest }) => rest),
    };
  }

  public getPendingRawTokens(): string[] {
    return [...this.pendingRawTokens];
  }

  private getEffectivePatAppId(): string {
    return (this.patAppId || appConfig.deriv.patAppId || this.appId).trim();
  }

  public getBridgeCredentials(): {
    appId: string;
    patAppId: string | null;
    authMode: DerivAuthMode;
    bearerToken: string | null;
    activeLoginId: string | null;
    accounts: DerivLinkedAccount[];
    pendingRawTokens: string[];
  } {
    return {
      appId: this.authMode === 'pat' ? this.getEffectivePatAppId() : this.appId,
      patAppId: this.patAppId,
      authMode: this.authMode,
      bearerToken: this.bearerToken,
      activeLoginId: this.activeLoginId,
      accounts: Array.from(this.accounts.values()),
      pendingRawTokens: [...this.pendingRawTokens],
    };
  }

  public restoreStatelessSession(snapshot: {
    authMode: DerivAuthMode;
    bearerToken: string | null;
    patAppId?: string | null;
    activeLoginId: string | null;
    activeCurrency: string | null;
    activeBalance: number | null;
    accounts: DerivLinkedAccount[];
    wsFallbackRequired?: boolean;
  }): void {
    this.authMode = snapshot.authMode;
    this.bearerToken = snapshot.bearerToken;
    this.patAppId = snapshot.patAppId?.trim() || appConfig.deriv.patAppId || null;
    this.activeLoginId = snapshot.activeLoginId;
    this.activeCurrency = snapshot.activeCurrency;
    this.activeBalance = snapshot.activeBalance;
    this.wsFallbackRequired = Boolean(snapshot.wsFallbackRequired);
    this.accounts.clear();
    for (const acct of snapshot.accounts) {
      this.accounts.set(acct.loginId, acct);
    }
    this.authorized = Boolean(snapshot.activeLoginId && (snapshot.bearerToken || this.accounts.size > 0));
  }

  public async getAccountOtpWsUrl(loginId?: string): Promise<{ wsUrl: string; accountId: string }> {
    const accountId = (loginId || this.activeLoginId || '').trim();
    if (!accountId) {
      throw new Error('No active Deriv account selected for OTP WebSocket.');
    }
    const token = this.bearerToken || this.accounts.get(accountId)?.token;
    if (!token) {
      throw new Error('No OAuth Bearer token or PAT available to generate Deriv WebSocket OTP.');
    }
    const patAppId = this.authMode === 'pat' ? this.getEffectivePatAppId() : undefined;
    const { wsUrl } = await requestDerivWsOtp(token, accountId, patAppId);
    return { wsUrl, accountId };
  }

  public getOpenContracts(): DerivOpenContract[] {
    return Array.from(this.openContracts.values());
  }

  public getRecentTransactions(): DerivTransactionRecord[] {
    return [...this.recentTransactions];
  }

  /** Closed NOTOUCH contracts known from Deriv (profit_table import or browser-bridge sync), newest first. */
  public getSettledContracts(): DerivClosedContract[] {
    return Array.from(this.settledContracts.values()).sort((a, b) => b.sellTime - a.sellTime);
  }

  /**
   * Whether this client can issue Deriv requests itself. In Browser-Direct Bridge mode the browser
   * owns the WebSocket and pushes mirrors to us, so direct requests must not be attempted.
   */
  public supportsDirectRequests(): boolean {
    return this.ws?.readyState === WebSocket.OPEN || (!this.wsFallbackRequired && !this.destroyed);
  }

  public async ensureConnected(overrideWsUrl?: string): Promise<void> {
    if (this.destroyed) {
      throw new Error('Deriv WebSocket client has been closed.');
    }
    if (overrideWsUrl && overrideWsUrl !== this.wsUrl) {
      this.wsUrl = overrideWsUrl;
      if (this.ws) {
        this.suppressAutoReconnect = true;
        if (this.ws.readyState === WebSocket.CONNECTING) {
          this.ws.terminate();
        } else {
          this.ws.close();
        }
        this.ws = null;
      }
    }
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      return;
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }

    // Deriv OTP WebSocket URLs are single-use and expire in 120s.
    // Mint a fresh OTP automatically before connecting/reconnecting an Options API session.
    let reauthenticatedViaOtp = false;
    if (
      !overrideWsUrl &&
      !this.hasCustomWsUrl &&
      (this.authMode === 'oauth_bearer' || this.authMode === 'pat') &&
      this.activeLoginId
    ) {
      const token = this.bearerToken || this.accounts.get(this.activeLoginId)?.token;
      if (token) {
        const patAppId = this.authMode === 'pat' ? this.getEffectivePatAppId() : undefined;
        const { wsUrl: freshOtpUrl } = await requestDerivWsOtp(token, this.activeLoginId, patAppId);
        this.wsUrl = freshOtpUrl;
        reauthenticatedViaOtp = true;
      }
    }

    this.connecting = true;
    this.connectPromise = new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(this.wsUrl, {
        headers: {
          Origin: 'https://app.deriv.com',
          'User-Agent': 'Mozilla/5.0 (compatible; DerivNotouchSyndicate/1.0)',
        },
        handshakeTimeout: 6_000,
      });
      // Prevent unhandled async 'error' events if socket is terminated/closed mid-handshake
      socket.on('error', () => {});
      this.ws = socket;

      const handshakeTimer = setTimeout(() => {
        cleanupListeners();
        this.connecting = false;
        const msg = `Deriv WebSocket handshake timed out connecting to ${this.wsUrl}.`;
        this.lastError = msg;
        socket.terminate();
        reject(new Error(msg));
      }, 6_500);

      const onOpen = () => {
        clearTimeout(handshakeTimer);
        cleanupListeners();
        this.connecting = false;
        this.reconnectAttempts = 0;
        this.lastError = null;
        if (reauthenticatedViaOtp) {
          this.authorized = true;
        }
        this.startHeartbeat();
        this.emit('connected', { wsUrl: this.wsUrl });
        resolve();
      };

      const onUnexpected = (_req: unknown, res: { statusCode?: number }) => {
        clearTimeout(handshakeTimer);
        cleanupListeners();
        this.connecting = false;
        const code = res.statusCode || 0;
        const msg =
          code === 520
            ? 'Deriv WebSocket edge returned HTTP 520 (Cloudflare blocked server egress or unverified App ID).'
            : `Deriv WebSocket handshake rejected with HTTP ${code}.`;
        this.lastError = msg;
        this.emit('error_event', { message: msg });
        reject(new Error(msg));
      };

      const onError = (err: Error) => {
        clearTimeout(handshakeTimer);
        cleanupListeners();
        this.connecting = false;
        this.lastError = err.message;
        this.emit('error_event', { message: err.message });
        reject(err);
      };

      const cleanupListeners = () => {
        socket.off('open', onOpen);
        socket.off('error', onError);
        socket.off('unexpected-response', onUnexpected);
      };

      socket.once('open', onOpen);
      socket.once('error', onError);
      socket.once('unexpected-response', onUnexpected);
      socket.on('message', (data) => this.handleMessage(data));
      socket.on('close', (code, reason) => {
        this.handleClose(code, reason.toString());
      });
    }).finally(() => {
      this.connectPromise = null;
    });

    return this.connectPromise;
  }

  private startHeartbeat(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
    }
    void this.measurePingLatency().catch(() => {});
    this.pingTimer = setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) {
        void this.measurePingLatency().catch(() => {});
      }
    }, appConfig.deriv.pingIntervalMs);
  }

  public async measurePingLatency(): Promise<number> {
    const start = performance.now();
    await this.sendRequest({ ping: 1 }, 6_000);
    const rtt = Math.round((performance.now() - start) * 10) / 10;
    this.latencyMs = rtt;
    this.lastHeartbeatAt = Date.now();
    this.emit('latency', { latencyMs: rtt, timestamp: this.lastHeartbeatAt });
    return rtt;
  }

  private handleClose(code: number, reason: string): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    this.authorized = false;
    this.activeSubscriptions.clear();

    for (const [reqId, pendingReq] of this.pending.entries()) {
      clearTimeout(pendingReq.timer);
      pendingReq.reject(new Error(`Deriv WebSocket closed (${code}: ${reason || 'disconnected'}).`));
      this.pending.delete(reqId);
    }

    this.emit('disconnected', { code, reason });

    const shouldReconnect = !this.destroyed && !this.suppressAutoReconnect && Boolean(this.activeLoginId);
    this.suppressAutoReconnect = false;

    if (shouldReconnect) {
      const delay = Math.min(
        appConfig.deriv.maxReconnectDelayMs,
        1000 * Math.pow(2, Math.min(this.reconnectAttempts, 5)),
      );
      this.reconnectAttempts += 1;
      if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
      this.reconnectTimer = setTimeout(() => {
        void this.reconnectAndReauthorize().catch((err) => {
          this.lastError = err instanceof Error ? err.message : String(err);
        });
      }, delay);
    }
  }

  private async reconnectAndReauthorize(): Promise<void> {
    if (this.activeLoginId && this.accounts.has(this.activeLoginId)) {
      await this.switchAccount(this.activeLoginId);
    } else {
      await this.ensureConnected(this.defaultWsUrl);
    }
  }

  private handleMessage(rawData: WebSocket.RawData): void {
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(rawData.toString());
    } catch {
      return;
    }

    const reqId = typeof payload.req_id === 'number' ? payload.req_id : undefined;
    const subscription = payload.subscription as { id?: string } | undefined;
    const msgType = typeof payload.msg_type === 'string' ? payload.msg_type : undefined;

    if (subscription?.id && msgType) {
      this.activeSubscriptions.set(msgType, subscription.id);
    }

    // Handle streaming updates even if req_id matched an initial call
    if (msgType === 'balance' && payload.balance && typeof payload.balance === 'object') {
      const bal = payload.balance as { balance?: number | string; currency?: string; loginid?: string };
      const parsedBal = Number(bal.balance);
      if (bal.balance !== undefined && Number.isFinite(parsedBal)) {
        this.activeBalance = parsedBal;
      }
      if (typeof bal.currency === 'string') {
        this.activeCurrency = bal.currency;
      }
      if (bal.loginid && this.accounts.has(bal.loginid) && Number.isFinite(parsedBal)) {
        const acct = this.accounts.get(bal.loginid)!;
        acct.balance = parsedBal;
      }
      this.emit('balance', {
        ...bal,
        balance: Number.isFinite(parsedBal) ? parsedBal : this.activeBalance,
      });
    } else if (msgType === 'transaction' && payload.transaction && typeof payload.transaction === 'object') {
      const txRaw = payload.transaction as Record<string, unknown>;
      const txId = Number(txRaw.transaction_id);
      if (Number.isFinite(txId) && txId > 0) {
        const rawBalanceAfter = txRaw.balance_after ?? txRaw.balance;
        const parsedBalanceAfter = Number(rawBalanceAfter);
        const balanceAfter = Number.isFinite(parsedBalanceAfter)
          ? parsedBalanceAfter
          : (this.activeBalance ?? 0);
        const contractIdNum = Number(txRaw.contract_id);
        const symbolStr =
          typeof txRaw.underlying_symbol === 'string' && txRaw.underlying_symbol
            ? txRaw.underlying_symbol
            : typeof txRaw.symbol === 'string' && txRaw.symbol
              ? txRaw.symbol
              : undefined;
        const record: DerivTransactionRecord = {
          transactionId: txId,
          action: String(txRaw.action || ''),
          amount: Number(txRaw.amount || 0),
          balanceAfter,
          contractId: Number.isFinite(contractIdNum) && contractIdNum > 0 ? contractIdNum : undefined,
          symbol: symbolStr,
          transactionTime: Number(txRaw.transaction_time || Math.floor(Date.now() / 1000)),
          longcode: typeof txRaw.longcode === 'string' ? txRaw.longcode : undefined,
        };
        this.recentTransactions = [
          record,
          ...this.recentTransactions.filter((t) => t.transactionId !== record.transactionId),
        ].slice(0, 100);
        if (Number.isFinite(parsedBalanceAfter)) {
          this.activeBalance = parsedBalanceAfter;
        }
        this.emit('transaction', record);
      }
    } else if (
      msgType === 'proposal_open_contract' &&
      payload.proposal_open_contract &&
      typeof payload.proposal_open_contract === 'object'
    ) {
      const contract = parseDerivOpenContract(payload.proposal_open_contract as Record<string, unknown>);
      if (contract) {
        this.openContracts.set(contract.contractId, contract);
        this.emit('proposal_open_contract', contract);
      }
    } else if (msgType === 'tick' && payload.tick) {
      this.emit('tick', payload.tick);
    }

    if (reqId !== undefined && this.pending.has(reqId)) {
      const pendingReq = this.pending.get(reqId)!;
      clearTimeout(pendingReq.timer);
      this.pending.delete(reqId);

      const errObj = payload.error as { code?: string; message?: string } | undefined;
      if (errObj) {
        const msg = `${errObj.code || 'DerivError'}: ${errObj.message || 'Unknown Deriv API error'}`;
        this.lastError = msg;
        pendingReq.reject(new Error(msg));
        return;
      }
      pendingReq.resolve(payload);
    }
  }

  public async sendRequest(
    body: Record<string, unknown>,
    timeoutMs: number = appConfig.deriv.requestTimeoutMs,
  ): Promise<Record<string, unknown>> {
    await this.ensureConnected();
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('Deriv WebSocket is not open.');
    }

    const reqId = this.reqIdCounter++;
    const payload = { ...body, req_id: reqId };

    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(new Error(`Deriv WebSocket request timed out after ${timeoutMs}ms (req_id=${reqId}).`));
      }, timeoutMs);

      this.pending.set(reqId, { resolve, reject, timer });
      this.ws!.send(JSON.stringify(payload), (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(reqId);
          reject(err);
        }
      });
    });
  }

  public async ingestOAuthBearerToken(
    accessToken: string,
    preloadedAccounts?: DerivLinkedAccount[],
    mode: 'oauth_bearer' | 'pat' = 'oauth_bearer',
    patAppIdOverride?: string,
  ): Promise<DerivClientStatus> {
    const cleanToken = accessToken.trim();
    if (!cleanToken) {
      throw new Error('OAuth access token cannot be empty.');
    }

    this.authMode = mode;
    this.bearerToken = cleanToken;
    if (patAppIdOverride && patAppIdOverride.trim()) {
      this.patAppId = patAppIdOverride.trim();
    }

    const patAppId = mode === 'pat' ? this.getEffectivePatAppId() : undefined;
    const discoveredAccounts =
      preloadedAccounts && preloadedAccounts.length > 0
        ? preloadedAccounts
        : await fetchDerivOptionsAccounts(cleanToken, patAppId);

    if (discoveredAccounts.length === 0) {
      throw new Error('No trading accounts returned by Deriv /trading/v1/options/accounts.');
    }

    for (const acct of discoveredAccounts) {
      this.accounts.set(acct.loginId, { ...acct, token: cleanToken });
    }

    const preferred =
      discoveredAccounts.find((a) => a.accountType === 'demo') || discoveredAccounts[0];
    this.activeLoginId = preferred.loginId;
    this.activeCurrency = preferred.currency;
    if (typeof preferred.balance === 'number') {
      this.activeBalance = preferred.balance;
    }
    this.authorized = true;

    try {
      const status = await this.switchAccount(preferred.loginId);
      this.wsFallbackRequired = false;
      return status;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (this.isTransportFailure(msg)) {
        this.wsFallbackRequired = true;
        this.connecting = false;
        this.authorized = true;
        this.lastError = `${msg} Switched to Browser Direct WebSocket Bridge.`;
        return this.getStatus();
      }
      throw err;
    }
  }

  public async ingestOAuthAccounts(accounts: DerivLinkedAccount[]): Promise<DerivClientStatus> {
    if (accounts.length === 0) {
      throw new Error('No Deriv accounts provided.');
    }
    this.authMode = 'legacy';
    for (const acct of accounts) {
      this.accounts.set(acct.loginId, acct);
    }
    // Prefer Demo account first on initial connect for safety if available, else first account
    const preferred =
      accounts.find((a) => a.accountType === 'demo') || accounts[0];
    this.activeLoginId = preferred.loginId;
    this.activeCurrency = preferred.currency;
    this.authorized = true;

    try {
      const status = await this.switchAccount(preferred.loginId);
      this.wsFallbackRequired = false;
      return status;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // If server WS egress is blocked (HTTP 520 / timeout / network), preserve OAuth accounts
      // and activate Browser-Direct WS Bridge mode instead of discarding valid credentials.
      if (this.isTransportFailure(msg)) {
        this.wsFallbackRequired = true;
        this.connecting = false;
        this.authorized = true;
        this.lastError = `${msg} Switched to Browser Direct WebSocket Bridge.`;
        return this.getStatus();
      }
      throw err;
    }
  }

  public async ingestRawTokens(tokens: string[], patAppIdOverride?: string): Promise<DerivClientStatus> {
    if (tokens.length === 0) {
      throw new Error('No Deriv tokens provided.');
    }
    if (patAppIdOverride && patAppIdOverride.trim()) {
      this.patAppId = patAppIdOverride.trim();
    }

    // Modern PAT / OAuth Bearer token flow via api.derivws.com
    const firstToken = tokens[0];
    const isExplicitOAuthBearer = firstToken.startsWith('ory_at_') || firstToken.startsWith('eyJ');
    const isExplicitPat = firstToken.startsWith('pat_');
    const shouldTryModern =
      isExplicitOAuthBearer ||
      isExplicitPat ||
      Boolean(patAppIdOverride?.trim()) ||
      Boolean(this.patAppId) ||
      !isLegacyNumericAppId(this.appId) ||
      !firstToken.startsWith('a1-');

    if (shouldTryModern) {
      const detectedMode: 'oauth_bearer' | 'pat' = isExplicitOAuthBearer ? 'oauth_bearer' : 'pat';
      try {
        return await this.ingestOAuthBearerToken(firstToken, undefined, detectedMode, patAppIdOverride);
      } catch (modernErr) {
        const modernMsg = modernErr instanceof Error ? modernErr.message : String(modernErr);
        if (this.isTransportFailure(modernMsg)) {
          this.authMode = detectedMode;
          this.bearerToken = firstToken;
          this.pendingRawTokens = Array.from(new Set([...this.pendingRawTokens, ...tokens]));
          this.wsFallbackRequired = true;
          this.connecting = false;
          this.authorized = false;
          this.lastError = `${modernMsg} Browser Direct Bridge will authorize via Deriv Options API.`;
          return this.getStatus();
        }
        // Only throw immediately for tokens that are unequivocally modern PAT/OAuth Bearer tokens;
        // otherwise allow falling through to legacy WS authorize (e.g. 15-char legacy API tokens).
        if (isExplicitPat || isExplicitOAuthBearer || Boolean(patAppIdOverride?.trim())) {
          throw modernErr;
        }
      }
    }

    this.authMode = 'legacy';
    try {
      const legacyWsUrl = this.hasCustomWsUrl
        ? this.defaultWsUrl
        : `${appConfig.deriv.wsBaseUrl}?app_id=${encodeURIComponent(this.appId)}`;
      await this.ensureConnected(legacyWsUrl);
      for (const token of tokens) {
        const authResp = await this.sendRequest({ authorize: token });
        const authData = authResp.authorize as Record<string, unknown> | undefined;
        if (!authData || typeof authData.loginid !== 'string') {
          continue;
        }
        const loginId = authData.loginid;
        const accountType = classifyDerivAccountType(loginId);
        this.accounts.set(loginId, {
          loginId,
          token,
          currency: String(authData.currency || 'USD').toUpperCase(),
          accountType,
          isVirtual: Boolean(authData.is_virtual) || accountType === 'demo',
          balance: Number(authData.balance || 0),
          landingCompany: String(authData.landing_company_name || ''),
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (this.isTransportFailure(msg)) {
        this.pendingRawTokens = Array.from(new Set([...this.pendingRawTokens, ...tokens]));
        this.wsFallbackRequired = true;
        this.connecting = false;
        this.authorized = false;
        this.lastError = `${msg} Browser Direct WebSocket Bridge will authorize token(s).`;
        return this.getStatus();
      }
      throw err;
    }

    if (this.accounts.size === 0) {
      throw new Error('Failed to authorize any of the supplied Deriv tokens.');
    }

    const all = Array.from(this.accounts.values());
    const preferred = all.find((a) => a.accountType === 'demo') || all[0];
    this.wsFallbackRequired = false;
    return this.switchAccount(preferred.loginId);
  }

  private isTransportFailure(msg: string): boolean {
    const lower = msg.toLowerCase();
    return (
      lower.includes('520') ||
      lower.includes('403') ||
      lower.includes('cloudflare') ||
      lower.includes('timed out') ||
      lower.includes('handshake') ||
      lower.includes('econn') ||
      lower.includes('enotfound') ||
      lower.includes('fetch failed') ||
      lower.includes('socket') ||
      lower.includes('unexpected-response')
    );
  }

  public applyBrowserBridgeSync(payload: {
    activeLoginId?: string | null;
    activeCurrency?: string | null;
    activeBalance?: number | null;
    latencyMs?: number | null;
    authorized?: boolean;
    lastError?: string | null;
    accounts?: Array<{
      loginId: string;
      token?: string;
      currency?: string;
      accountType?: AccountType;
      isVirtual?: boolean;
      balance?: number;
      landingCompany?: string;
    }>;
    openContracts?: DerivOpenContract[];
    recentTransactions?: DerivTransactionRecord[];
    settledContracts?: DerivClosedContract[];
  }): DerivClientStatus {
    this.wsFallbackRequired = true;
    this.connecting = false;
    if (typeof payload.authorized === 'boolean') {
      this.authorized = payload.authorized;
    }
    if (payload.lastError !== undefined) {
      this.lastError = payload.lastError;
    }
    if (Array.isArray(payload.accounts)) {
      for (const item of payload.accounts) {
        if (!item.loginId) continue;
        const existing = this.accounts.get(item.loginId);
        const type = item.accountType || classifyDerivAccountType(item.loginId);
        this.accounts.set(item.loginId, {
          loginId: item.loginId,
          token: item.token || existing?.token || this.pendingRawTokens[0] || '',
          currency: String(item.currency || existing?.currency || 'USD').toUpperCase(),
          accountType: type,
          isVirtual: item.isVirtual ?? (existing?.isVirtual ?? type === 'demo'),
          balance: typeof item.balance === 'number' ? item.balance : existing?.balance,
          landingCompany: item.landingCompany ?? existing?.landingCompany,
        });
      }
    }
    if (payload.activeLoginId) {
      this.activeLoginId = payload.activeLoginId;
    }
    if (payload.activeCurrency) {
      this.activeCurrency = payload.activeCurrency.toUpperCase();
    }
    if (typeof payload.activeBalance === 'number') {
      this.activeBalance = payload.activeBalance;
    }
    if (typeof payload.latencyMs === 'number') {
      this.latencyMs = payload.latencyMs;
      this.lastHeartbeatAt = Date.now();
    }
    if (Array.isArray(payload.openContracts)) {
      this.openContracts.clear();
      for (const c of payload.openContracts) {
        if (typeof c.contractId === 'number') {
          this.openContracts.set(c.contractId, c);
        }
      }
    }
    if (Array.isArray(payload.recentTransactions)) {
      this.recentTransactions = payload.recentTransactions.slice(0, 100);
    }
    if (Array.isArray(payload.settledContracts)) {
      for (const c of payload.settledContracts) {
        if (c && typeof c.contractId === 'number' && Number.isFinite(c.contractId)) {
          this.settledContracts.set(c.contractId, c);
        }
      }
    }

    const status = this.getStatus();
    this.emit('account_switched', status);
    return status;
  }

  public async switchAccount(loginId: string): Promise<DerivClientStatus> {
    const target = this.accounts.get(loginId);
    if (!target) {
      throw new Error(`Account ${loginId} is not linked in the current session.`);
    }

    if (this.wsFallbackRequired && (!this.ws || this.ws.readyState !== WebSocket.OPEN)) {
      this.activeLoginId = target.loginId;
      this.activeCurrency = target.currency;
      if (typeof target.balance === 'number') {
        this.activeBalance = target.balance;
      }
      this.authorized = true;
      const status = this.getStatus();
      this.emit('account_switched', status);
      return status;
    }

    if (this.authMode === 'oauth_bearer' || this.authMode === 'pat') {
      const token = this.bearerToken || target.token;
      const patAppId = this.authMode === 'pat' ? this.getEffectivePatAppId() : undefined;
      const { wsUrl } = await requestDerivWsOtp(token, target.loginId, patAppId);
      await this.ensureConnected(wsUrl);

      this.authorized = true;
      this.wsFallbackRequired = false;
      this.activeLoginId = target.loginId;
      this.activeCurrency = target.currency;
      if (typeof target.balance === 'number') {
        this.activeBalance = target.balance;
      }

      await Promise.allSettled([
        this.sendRequest({ balance: 1, subscribe: 1 }),
        this.sendRequest({ transaction: 1, subscribe: 1 }),
        this.syncOpenPositionsFromDeriv(),
      ]);

      const status = this.getStatus();
      this.emit('account_switched', status);
      return status;
    }

    const legacyWsUrl = this.hasCustomWsUrl
      ? this.defaultWsUrl
      : `${appConfig.deriv.wsBaseUrl}?app_id=${encodeURIComponent(this.appId)}`;
    await this.ensureConnected(legacyWsUrl);
    await this.forgetAllStreams(['balance', 'transaction', 'proposal_open_contract']);

    const authResp = await this.sendRequest({ authorize: target.token });
    const authData = authResp.authorize as Record<string, unknown> | undefined;
    if (!authData) {
      throw new Error('Deriv authorize response did not return account metadata.');
    }

    this.authorized = true;
    this.wsFallbackRequired = false;
    this.activeLoginId = String(authData.loginid || target.loginId);
    this.activeBalance = Number(authData.balance ?? target.balance ?? 0);
    this.activeCurrency = String(authData.currency || target.currency || 'USD').toUpperCase();

    // Update account metadata from Deriv's authoritative account_list
    if (Array.isArray(authData.account_list)) {
      for (const item of authData.account_list as Array<Record<string, unknown>>) {
        const lid = typeof item.loginid === 'string' ? item.loginid : '';
        if (!lid) continue;
        const existing = this.accounts.get(lid);
        const type = classifyDerivAccountType(lid);
        if (existing) {
          existing.currency = String(item.currency || existing.currency || 'USD').toUpperCase();
          existing.isVirtual = Boolean(item.is_virtual) || type === 'demo';
          existing.landingCompany = String(item.landing_company_name || existing.landingCompany || '');
        }
      }
    }

    // Also explicitly query account_list if supported, and subscribe to live balance & transaction streams
    await Promise.allSettled([
      this.sendRequest({ account_list: 1 }),
      this.sendRequest({ balance: 1, subscribe: 1, account: 'current' }),
      this.sendRequest({ transaction: 1, subscribe: 1 }),
      this.syncOpenPositionsFromDeriv(),
    ]);

    const status = this.getStatus();
    this.emit('account_switched', status);
    return status;
  }

  public async syncOpenPositionsFromDeriv(): Promise<DerivOpenContract[]> {
    if (!this.authorized) return [];
    const portfolioResp = await this.sendRequest({ portfolio: 1, contract_type: ['NOTOUCH'] });
    const portfolio = portfolioResp.portfolio as { contracts?: Array<{ contract_id?: number }> } | undefined;
    const contracts = portfolio?.contracts || [];
    for (const c of contracts) {
      if (typeof c.contract_id === 'number') {
        await this.sendRequest({
          proposal_open_contract: 1,
          contract_id: c.contract_id,
          subscribe: 1,
        }).catch(() => {});
      }
    }
    return this.getOpenContracts();
  }

  /**
   * Asks Deriv directly for the current/final state of one contract (no subscription). Used by the
   * War Room to confirm settlement when the `proposal_open_contract` stream may have been missed
   * (WebSocket drop, serverless cold start) — Deriv's answer is authoritative for is_sold / status / profit.
   */
  public async getContractSettlement(
    contractId: number,
    options: { mirror?: boolean } = {},
  ): Promise<DerivOpenContract | null> {
    if (!this.authorized || !this.supportsDirectRequests()) return null;
    const resp = await this.sendRequest({ proposal_open_contract: 1, contract_id: contractId });
    const poc = resp.proposal_open_contract;
    if (!poc || typeof poc !== 'object') return null;
    const contract = parseDerivOpenContract(poc as Record<string, unknown>);
    if (!contract || contract.contractId !== contractId) return null;
    if (options.mirror === false) return contract; // read-only enrichment lookup (profit_table import)
    this.openContracts.set(contract.contractId, contract);
    this.emit('proposal_open_contract', contract);
    if (contract.isSold) {
      this.settledContracts.set(contract.contractId, {
        contractId: contract.contractId,
        symbol: contract.symbol,
        contractType: contract.contractType,
        buyPrice: contract.buyPrice,
        sellPrice: Math.round((contract.buyPrice + contract.profit) * 100) / 100,
        payout: contract.payout,
        profit: contract.profit,
        status: contract.status.toLowerCase(),
        barrier: contract.barrier,
        entrySpot: contract.entrySpot,
        exitSpot: contract.currentSpot,
        purchaseTime: contract.dateStart,
        sellTime: Math.floor(Date.now() / 1000),
        dateExpiry: contract.dateExpiry,
        longcode: contract.longcode,
        shortcode: '',
      });
    }
    return contract;
  }

  /**
   * Imports Deriv's own closed-contract history (`profit_table`, i.e. the "Closed" tab on Deriv)
   * for the authorized account and returns the NOTOUCH entries, newest first. Errors are surfaced
   * to the caller so the ledger can treat the import as "no data" rather than guessing.
   */
  public async fetchClosedNotouchContracts(options?: {
    limit?: number;
    /** Epoch seconds; only contracts sold on/after this instant are returned. */
    dateFrom?: number;
  }): Promise<DerivClosedContract[]> {
    if (!this.authorized || !this.supportsDirectRequests()) return [];
    const limit = Math.min(100, Math.max(1, Math.floor(options?.limit ?? 100)));
    const body: Record<string, unknown> = { profit_table: 1, description: 1, limit, offset: 0, sort: 'DESC' };
    if (options?.dateFrom && options.dateFrom > 0) {
      body.date_from = Math.floor(options.dateFrom);
    }
    const resp = await this.sendRequest(body);
    const table = resp.profit_table as { transactions?: unknown } | undefined;
    const rows = Array.isArray(table?.transactions) ? (table!.transactions as Array<Record<string, unknown>>) : [];
    const closed: DerivClosedContract[] = [];
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      if (!isNotouchContractType(row.contract_type) && !isNotouchContractType(String(row.shortcode || ''))) continue;
      const parsed = parseDerivProfitTableTransaction(row);
      if (!parsed) continue;
      if (options?.dateFrom && options.dateFrom > 0 && parsed.sellTime > 0 && parsed.sellTime < options.dateFrom) continue;
      this.settledContracts.set(parsed.contractId, parsed);
      closed.push(parsed);
    }
    return closed.sort((a, b) => b.sellTime - a.sellTime);
  }

  public async forgetAllStreams(types: string[]): Promise<void> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    await Promise.allSettled(
      types.map((t) => this.sendRequest({ forget_all: t }, 4_000)),
    );
  }

  public async getActiveNotouchSymbols(limit = 30): Promise<DerivActiveSymbol[]> {
    const reqBody: Record<string, unknown> = this.isOptionsApi()
      ? { active_symbols: 'brief' }
      : { active_symbols: 'brief', product_type: 'basic' };
    const resp = await this.sendRequest(reqBody);
    const list = Array.isArray(resp.active_symbols)
      ? (resp.active_symbols as Array<Record<string, unknown>>)
      : [];

    return list
      .filter((s) => Number(s.exchange_is_open) === 1 && Number(s.is_trading_suspended || 0) !== 1)
      .map((s) => {
        const sym = String(s.underlying_symbol || s.symbol || '');
        return {
          symbol: sym,
          displayName: String(s.underlying_symbol_name || s.display_name || sym),
          market: String(s.market || ''),
          marketDisplayName: String(s.market_display_name || s.market || ''),
          submarket: String(s.submarket || ''),
          submarketDisplayName: String(s.submarket_display_name || s.submarket || ''),
          pip: Number(s.pip_size ?? s.pip ?? 0.01),
          exchangeIsOpen: Number(s.exchange_is_open) === 1,
        };
      })
      .filter((s) => s.symbol.length > 0)
      .slice(0, limit);
  }

  public async getContractsForNotouch(
    symbol: string,
    currency = 'USD',
  ): Promise<DerivNotouchContractOffer[]> {
    const reqBody: Record<string, unknown> = this.isOptionsApi()
      ? { contracts_for: symbol }
      : { contracts_for: symbol, currency, product_type: 'basic' };
    const resp = await this.sendRequest(reqBody);
    const contractsFor = resp.contracts_for as { available?: Array<Record<string, unknown>> } | undefined;
    const available = contractsFor?.available || [];

    return available
      .filter((c) => String(c.contract_type || '').toUpperCase() === 'NOTOUCH')
      .map((c) => {
        const availableBarriers: string[] = [];
        if (typeof c.barrier === 'string' && c.barrier.trim()) availableBarriers.push(c.barrier.trim());
        if (typeof c.high_barrier === 'string' && c.high_barrier.trim()) availableBarriers.push(c.high_barrier.trim());
        if (typeof c.low_barrier === 'string' && c.low_barrier.trim()) availableBarriers.push(c.low_barrier.trim());
        for (const listCandidate of [c.available_barriers, c.barrier_choices]) {
          if (Array.isArray(listCandidate)) {
            for (const b of listCandidate) {
              if (typeof b === 'string' && b.trim() && !availableBarriers.includes(b.trim())) {
                availableBarriers.push(b.trim());
              }
            }
          }
        }
        return {
          symbol,
          displayName: String(c.contract_display || 'Does Not Touch'),
          market: String(c.market || ''),
          submarket: String(c.submarket || ''),
          contractType: 'NOTOUCH' as const,
          barrierCategory: String(c.barrier_category || ''),
          barriers: Number(c.barriers || 1),
          minDuration: String(c.min_contract_duration || '2m'),
          maxDuration: String(c.max_contract_duration || '365d'),
          availableBarriers,
          expiryType: String(c.expiry_type || 'intraday'),
        };
      });
  }

  public async getNotouchProposal(spec: DerivProposalSpec): Promise<DerivProposalQuote> {
    let offers: DerivNotouchContractOffer[] = [];
    try {
      offers = await this.getContractsForNotouch(spec.symbol, spec.currency || this.activeCurrency || 'USD');
    } catch {
      // Proceed with requested parameters if contracts_for lookup fails
    }

    const intradayOffer =
      offers.find((o) => o.expiryType === 'intraday') ||
      offers.find((o) => o.availableBarriers.length > 0) ||
      offers[0];

    const wantPositive = !spec.barrier.trim().startsWith('-');
    let barrierToUse = spec.barrier.trim();
    const fallbackOfferBarrier = (() => {
      if (!intradayOffer || intradayOffer.availableBarriers.length === 0) return null;
      const sameSign = intradayOffer.availableBarriers.find((b) =>
        wantPositive ? b.startsWith('+') || !b.startsWith('-') : b.startsWith('-'),
      );
      if (sameSign) return sameSign;
      return formatBarrierWithSign(intradayOffer.availableBarriers[0], wantPositive);
    })();

    if (!barrierToUse && fallbackOfferBarrier) {
      barrierToUse = fallbackOfferBarrier;
    }

    // Reconcile duration with Deriv's live NOTOUCH contract rules:
    // Deriv synthetic intraday NOTOUCH contracts enforce minute resolution & min_contract_duration (typically 2m).
    let durationToUse = Math.max(1, Math.round(spec.duration));
    let durationUnitToUse: DerivProposalSpec['durationUnit'] = spec.durationUnit;
    const minParsed = intradayOffer ? parseDerivDurationSpec(intradayOffer.minDuration) : null;
    if (!spec.dateExpiry && durationUnitToUse !== 't') {
      if (minParsed && minParsed.unit === 'm') {
        if (durationUnitToUse === 's') {
          durationToUse = Math.max(minParsed.value, Math.ceil(durationToUse / 60));
          durationUnitToUse = 'm';
        } else if (durationUnitToUse === 'm' && durationToUse < minParsed.value) {
          durationToUse = minParsed.value;
        }
      } else if (minParsed && minParsed.unit === 's' && durationUnitToUse === 's' && durationToUse < minParsed.value) {
        durationToUse = minParsed.value;
      }
    }

    const useOptionsApi = this.isOptionsApi();
    const amountRounded = roundDerivAmount(spec.amount, 0.35);

    const buildRequest = (opts: {
      optionsApi: boolean;
      barrier: string;
      duration: number;
      durationUnit: DerivProposalSpec['durationUnit'];
    }): Record<string, unknown> => {
      const payload: Record<string, unknown> = {
        proposal: 1,
        amount: amountRounded,
        basis: spec.basis || 'stake',
        contract_type: 'NOTOUCH',
        currency: spec.currency || this.activeCurrency || 'USD',
        barrier: opts.barrier,
      };
      if (opts.optionsApi) {
        payload.underlying_symbol = spec.symbol;
      } else {
        payload.symbol = spec.symbol;
      }
      if (spec.dateExpiry) {
        payload.date_expiry = spec.dateExpiry;
      } else {
        payload.duration = opts.duration;
        payload.duration_unit = opts.durationUnit;
      }
      return payload;
    };

    let currentOptionsApi = useOptionsApi;
    let resp: Record<string, unknown> | null = null;
    let lastErr: unknown = null;

    for (let attempt = 0; attempt < 4; attempt += 1) {
      const req = buildRequest({
        optionsApi: currentOptionsApi,
        barrier: barrierToUse,
        duration: durationToUse,
        durationUnit: durationUnitToUse,
      });
      try {
        resp = await this.sendRequest(req);
        break;
      } catch (err) {
        lastErr = err;
        const msg = err instanceof Error ? err.message : String(err);
        const lower = msg.toLowerCase();

        // 1. Endpoint schema mismatch between Options API (underlying_symbol) and Legacy v3 (symbol)
        if (
          lower.includes('inputvalidationfailed') &&
          (lower.includes('underlying_symbol') || lower.includes('symbol')) &&
          attempt === 0
        ) {
          currentOptionsApi = !currentOptionsApi;
          continue;
        }

        // 2. Duration rejected (e.g. seconds or <2m not offered for NOTOUCH on synthetics)
        if (
          !spec.dateExpiry &&
          (lower.includes('duration') || lower.includes('not offered for this')) &&
          (durationUnitToUse === 's' || (durationUnitToUse === 'm' && durationToUse < Math.max(2, minParsed?.unit === 'm' ? minParsed.value : 2)))
        ) {
          const minMins = Math.max(2, minParsed?.unit === 'm' ? minParsed.value : 2);
          durationToUse =
            durationUnitToUse === 's'
              ? Math.max(minMins, Math.ceil(durationToUse / 60))
              : minMins;
          durationUnitToUse = 'm';
          continue;
        }

        // 3. Barrier rejected (e.g. too close to spot or unsupported offset) -> retry with matching-sign Deriv offer barrier
        if (
          fallbackOfferBarrier &&
          barrierToUse !== fallbackOfferBarrier &&
          (lower.includes('barrier') || lower.includes('offset') || lower.includes('close to spot'))
        ) {
          barrierToUse = fallbackOfferBarrier;
          continue;
        }

        throw err;
      }
    }

    if (!resp) {
      throw lastErr instanceof Error ? lastErr : new Error('Deriv proposal request failed.');
    }

    const prop = resp.proposal as Record<string, unknown> | undefined;
    if (!prop || typeof prop.id !== 'string') {
      throw new Error('Deriv proposal response missing proposal ID.');
    }

    const askPrice = Number(prop.ask_price ?? amountRounded);
    const payout = Number(prop.payout ?? 0);
    const netProfit = Math.max(0, payout - askPrice);
    const breakEvenNoTouch = payout > 0 ? askPrice / payout : 1;

    return {
      id: prop.id,
      symbol: spec.symbol,
      barrier: barrierToUse,
      duration: durationToUse,
      durationUnit: durationUnitToUse,
      askPrice,
      payout,
      spot: Number(prop.spot ?? 0),
      netProfit,
      impliedNoTouchBreakEvenProb: breakEvenNoTouch,
      impliedTouchBreakEvenProb: 1 - breakEvenNoTouch,
      yieldRatio: askPrice > 0 ? netProfit / askPrice : 0,
      dateExpiry: Number(prop.date_expiry ?? 0),
      longcode: String(prop.longcode || ''),
    };
  }

  public async getConcurrentProposals(
    specs: DerivProposalSpec[],
  ): Promise<Array<{ spec: DerivProposalSpec; quote?: DerivProposalQuote; error?: string }>> {
    const concurrency = appConfig.windowDoctrine.maxConcurrentProposals;
    const results: Array<{ spec: DerivProposalSpec; quote?: DerivProposalQuote; error?: string }> = [];

    for (let i = 0; i < specs.length; i += concurrency) {
      const batch = specs.slice(i, i + concurrency);
      const settled = await Promise.allSettled(
        batch.map((spec) => this.getNotouchProposal(spec)),
      );
      for (let j = 0; j < batch.length; j += 1) {
        const outcome = settled[j];
        if (outcome.status === 'fulfilled') {
          results.push({ spec: batch[j], quote: outcome.value });
        } else {
          results.push({
            spec: batch[j],
            error: outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason),
          });
        }
      }
    }
    return results;
  }

  public async buyNotouchContract(
    proposalId: string,
    maxPrice: number,
  ): Promise<{ contractId: number; buyPrice: number; payout: number; transactionId: number }> {
    if (!this.authorized) {
      throw new Error('Cannot execute buy: no Deriv account is currently authorized.');
    }
    const priceRounded = roundDerivAmount(maxPrice, 0.01);
    const resp = await this.sendRequest({
      buy: proposalId,
      price: priceRounded,
    });
    const buy = resp.buy as Record<string, unknown> | undefined;
    const contractId = Number(buy?.contract_id);
    if (!buy || !Number.isFinite(contractId) || contractId <= 0) {
      throw new Error('Deriv buy response missing contract_id.');
    }
    const balanceAfter = Number(buy.balance_after);
    if (buy.balance_after !== undefined && Number.isFinite(balanceAfter)) {
      this.activeBalance = balanceAfter;
      this.emit('balance', {
        balance: balanceAfter,
        currency: this.activeCurrency || 'USD',
        loginid: this.activeLoginId || undefined,
      });
    }
    // Subscribe immediately to live tick-by-tick contract telemetry for Agent 16
    await this.sendRequest({
      proposal_open_contract: 1,
      contract_id: contractId,
      subscribe: 1,
    }).catch(() => {});

    return {
      contractId,
      buyPrice: Number(buy.buy_price ?? priceRounded),
      payout: Number(buy.payout ?? 0),
      transactionId: Number(buy.transaction_id ?? 0),
    };
  }

  public async sellContractEarly(
    contractId: number,
    minPrice = 0,
  ): Promise<{ contractId: number; soldFor: number; transactionId: number }> {
    if (!this.authorized) {
      throw new Error('Cannot execute sell: no Deriv account is currently authorized.');
    }
    const priceRounded = minPrice > 0 ? roundDerivAmount(minPrice, 0.01) : 0;
    const resp = await this.sendRequest({
      sell: contractId,
      price: priceRounded,
    });
    const sell = resp.sell as Record<string, unknown> | undefined;
    if (!sell) {
      throw new Error('Deriv sell response missing confirmation.');
    }
    const balanceAfter = Number(sell.balance_after);
    if (sell.balance_after !== undefined && Number.isFinite(balanceAfter)) {
      this.activeBalance = balanceAfter;
      this.emit('balance', {
        balance: balanceAfter,
        currency: this.activeCurrency || 'USD',
        loginid: this.activeLoginId || undefined,
      });
    }
    return {
      contractId,
      soldFor: Number(sell.sold_for ?? 0),
      transactionId: Number(sell.transaction_id ?? 0),
    };
  }

  public disconnect(): void {
    this.destroyed = true;
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.ws) {
      this.ws.on('error', () => {});
      if (this.ws.readyState === WebSocket.CONNECTING) {
        this.ws.terminate();
      } else {
        this.ws.close();
      }
      this.ws = null;
    }
  }
}
