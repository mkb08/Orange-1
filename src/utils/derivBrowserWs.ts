import type {
  AccountType,
  DerivClosedContract,
  DerivOpenContract,
  DerivStatusSnapshot,
  DerivSymbolItem,
  DerivTransaction,
  NotouchProposalItem,
} from '../types/deriv';

export type DerivAuthMode = 'oauth_bearer' | 'pat' | 'legacy';

export interface BridgeAccountCredential {
  loginId: string;
  token: string;
  currency: string;
  accountType: AccountType;
  isVirtual?: boolean;
  balance?: number;
  landingCompany?: string;
}

export interface PkceBrowserExchangeParams {
  code: string;
  codeVerifier: string;
  clientId: string;
  redirectUri: string;
}

export function isLegacyNumericAppId(appId: string): boolean {
  return /^\d+$/.test(appId.trim());
}

export async function browserExchangeDerivPkceToken(
  params: PkceBrowserExchangeParams,
): Promise<{ accessToken: string; expiresIn: number }> {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: params.clientId.trim(),
    code: params.code,
    code_verifier: params.codeVerifier,
    redirect_uri: params.redirectUri,
  });
  const res = await fetch('https://auth.deriv.com/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: body.toString(),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json?.access_token) {
    throw new Error(json?.error_description || json?.error || `Deriv token exchange HTTP ${res.status}`);
  }
  return {
    accessToken: String(json.access_token),
    expiresIn: Number(json.expires_in || 3600),
  };
}

export async function browserFetchOptionsAccounts(
  accessToken: string,
  patAppId?: string,
): Promise<BridgeAccountCredential[]> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
    Accept: 'application/json',
  };
  if (patAppId) headers['Deriv-App-ID'] = patAppId;
  const res = await fetch('https://api.derivws.com/trading/v1/options/accounts', { headers });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json) {
    throw new Error(json?.message || `Deriv accounts fetch HTTP ${res.status}`);
  }
  const rawData = json.data ?? json.accounts ?? json;
  const rows = Array.isArray(rawData)
    ? (rawData as Array<Record<string, unknown>>)
    : rawData && typeof rawData === 'object'
      ? [rawData as Record<string, unknown>]
      : [];

  return rows
    .map((row): BridgeAccountCredential | null => {
      const loginId = String(row.account_id || row.accountId || row.loginid || '').trim();
      if (!loginId) return null;
      const hint = String(row.account_type || row.accountType || '').toLowerCase();
      const accountType: AccountType = hint === 'demo' || hint === 'virtual' ? 'demo' : hint === 'real' ? 'real' : classifyAccountType(loginId);
      return {
        loginId,
        token: accessToken,
        currency: String(row.currency || 'USD').toUpperCase(),
        accountType,
        isVirtual: accountType === 'demo',
        balance: Number.isFinite(Number(row.balance)) ? Number(row.balance) : undefined,
        landingCompany: typeof row.group === 'string' ? row.group : undefined,
      };
    })
    .filter((item): item is BridgeAccountCredential => item !== null);
}

export async function browserRequestOtpWsUrl(
  accessToken: string,
  accountId: string,
  patAppId?: string,
  sessionId?: string | null,
): Promise<string> {
  if (sessionId) {
    const proxyRes = await fetch('/api/deriv/bridge/otp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${sessionId}`,
      },
      body: JSON.stringify({ loginId: accountId }),
    }).catch(() => null);
    if (proxyRes && proxyRes.ok) {
      const data = await proxyRes.json().catch(() => null);
      if (data?.wsUrl) return String(data.wsUrl);
    }
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
    Accept: 'application/json',
  };
  if (patAppId) headers['Deriv-App-ID'] = patAppId;

  const res = await fetch(
    `https://api.derivws.com/trading/v1/options/accounts/${encodeURIComponent(accountId)}/otp`,
    { method: 'POST', headers },
  );
  const json = await res.json().catch(() => null);
  const wsUrl = String(json?.data?.url || json?.url || '').trim();
  if (!res.ok || !wsUrl) {
    throw new Error(json?.message || `Deriv OTP request failed (HTTP ${res.status}).`);
  }
  return wsUrl;
}

export interface BrowserBridgeState {
  status: DerivStatusSnapshot;
  openContracts: DerivOpenContract[];
  recentTransactions: DerivTransaction[];
  /** Deriv's settled NOTOUCH contracts (profit_table), newest first — mirrors the Deriv "Closed" tab. */
  settledContracts: DerivClosedContract[];
}

function toDerivNumber(value: unknown): number {
  if (value === null || value === undefined || value === '') return 0;
  const num = Number(value);
  return Number.isFinite(num) ? num : 0;
}

function toDerivEpochSeconds(value: unknown): number {
  const num = Number(value);
  if (Number.isFinite(num) && num > 0) return num > 1e12 ? Math.floor(num / 1000) : Math.floor(num);
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : 0;
  }
  return 0;
}

/** Parses one `profit_table.transactions[]` row (field names vary slightly across Deriv API generations). */
export function parseDerivProfitTableTransaction(row: Record<string, unknown>): DerivClosedContract | null {
  const contractId = Number(row.contract_id);
  if (!Number.isFinite(contractId) || contractId <= 0) return null;
  const shortcode = String(row.shortcode || '');
  const sellTime =
    toDerivEpochSeconds(row.sell_time) ||
    toDerivEpochSeconds(row.sell_timestamp) ||
    toDerivEpochSeconds(row.exit_tick_time) ||
    toDerivEpochSeconds(row.exit_tick_timestamp);
  const purchaseTime =
    toDerivEpochSeconds(row.purchase_time) ||
    toDerivEpochSeconds(row.purchase_timestamp) ||
    toDerivEpochSeconds(row.purchase_datetime);
  const longcode = String(row.longcode || '');
  let barrier = String(row.barrier ?? '').trim();
  if (!barrier) {
    const shortcodeMatch = /^[A-Za-z0-9]+_.+?_\d{9,11}_\d+[a-zA-Z]_[SP]_([+-]?\d+(?:\.\d+)?)(?:_|$)/.exec(shortcode);
    const longcodeMatch = /touch\s+([+-]?\d+(?:\.\d+)?)/i.exec(longcode);
    barrier = shortcodeMatch ? shortcodeMatch[1] : longcodeMatch ? longcodeMatch[1] : '';
  }
  return {
    contractId,
    symbol: String(row.underlying_symbol || row.underlying || row.symbol || ''),
    contractType: String(row.contract_type || shortcode.split('_')[0] || ''),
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

type PendingCall = {
  resolve: (data: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: number;
};

function classifyAccountType(loginId: string): AccountType {
  const upper = loginId.trim().toUpperCase();
  return upper.startsWith('VRTC') || upper.startsWith('VRW') ? 'demo' : 'real';
}

function normalCdf(x: number): number {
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

function estimateFptSurvival(spot: number, barrierPrice: number, sigmaPerSqrtSec: number, tauSec: number): number {
  if (tauSec <= 0) return 1;
  const distance = Math.abs(barrierPrice - spot);
  if (distance <= 1e-9 || sigmaPerSqrtSec <= 0) return 1;
  const d = distance / (sigmaPerSqrtSec * Math.sqrt(tauSec));
  const touchProb = Math.min(1, Math.max(0, 2 * normalCdf(-d)));
  return Math.min(1, Math.max(0, 1 - touchProb));
}

export class DerivBrowserWsBridge {
  private ws: WebSocket | null = null;
  private reqId = 1;
  private pending = new Map<number, PendingCall>();
  private appId: string;
  private authMode: DerivAuthMode = 'oauth_bearer';
  private bearerToken: string | null = null;
  private sessionId: string | null = null;
  private currentWsUrl: string;
  private accounts = new Map<string, BridgeAccountCredential>();
  private activeLoginId: string | null = null;
  private activeCurrency: string | null = null;
  private activeBalance: number | null = null;
  private authorized = false;
  private latencyMs: number | null = null;
  private lastError: string | null = null;
  private openContracts = new Map<number, DerivOpenContract>();
  private recentTransactions: DerivTransaction[] = [];
  private settledContracts = new Map<number, DerivClosedContract>();
  private closedSyncTimer: number | null = null;
  private pingInterval: number | null = null;
  private onStateUpdate: ((state: BrowserBridgeState) => void) | null = null;

  constructor(appId: string, onStateUpdate?: (state: BrowserBridgeState) => void) {
    this.appId = appId.trim() || '1089';
    this.onStateUpdate = onStateUpdate ?? null;
    this.authMode = isLegacyNumericAppId(this.appId) ? 'legacy' : 'oauth_bearer';
    this.currentWsUrl = isLegacyNumericAppId(this.appId)
      ? `wss://ws.derivws.com/websockets/v3?app_id=${encodeURIComponent(this.appId)}`
      : 'wss://api.derivws.com/trading/v1/options/ws/public';
  }

  public setStateHandler(handler: ((state: BrowserBridgeState) => void) | null): void {
    this.onStateUpdate = handler;
  }

  public getAppId(): string {
    return this.appId;
  }

  private isOptionsApi(): boolean {
    return (
      this.authMode === 'oauth_bearer' ||
      this.authMode === 'pat' ||
      this.currentWsUrl.includes('api.derivws.com') ||
      this.currentWsUrl.includes('/trading/v1/options/')
    );
  }

  public getSnapshot(): BrowserBridgeState {
    const active = this.activeLoginId ? this.accounts.get(this.activeLoginId) : undefined;
    return {
      status: {
        connected: this.ws?.readyState === WebSocket.OPEN,
        connecting: false,
        authorized: this.authorized,
        connectionMode: this.ws?.readyState === WebSocket.OPEN ? 'browser_bridge' : 'disconnected',
        wsFallbackRequired: true,
        activeLoginId: this.activeLoginId,
        activeAccountType: active?.accountType ?? null,
        activeCurrency: this.activeCurrency ?? active?.currency ?? null,
        activeBalance: this.activeBalance ?? active?.balance ?? null,
        latencyMs: this.latencyMs,
        lastHeartbeatAt: this.latencyMs !== null ? Date.now() : null,
        reconnectAttempts: 0,
        lastError: this.lastError,
        accounts: Array.from(this.accounts.values()).map(({ token: _omit, ...rest }) => ({
          ...rest,
          isVirtual: rest.isVirtual ?? rest.accountType === 'demo',
        })),
      },
      openContracts: Array.from(this.openContracts.values()),
      recentTransactions: [...this.recentTransactions],
      settledContracts: Array.from(this.settledContracts.values()).sort((a, b) => b.sellTime - a.sellTime),
    };
  }

  private emitUpdate(): void {
    if (this.onStateUpdate) {
      this.onStateUpdate(this.getSnapshot());
    }
  }

  public async connect(overrideUrl?: string): Promise<void> {
    let targetUrl = overrideUrl || this.currentWsUrl;
    if (this.ws && this.ws.readyState === WebSocket.OPEN && targetUrl === this.currentWsUrl) return;

    // Mint a fresh single-use OTP URL before reconnecting an expired Options API socket
    if (
      !overrideUrl &&
      (this.authMode === 'oauth_bearer' || this.authMode === 'pat') &&
      this.activeLoginId &&
      targetUrl.includes('otp=')
    ) {
      const token = this.bearerToken || this.accounts.get(this.activeLoginId)?.token;
      if (token) {
        const patAppId = this.authMode === 'pat' ? this.appId : undefined;
        targetUrl = await browserRequestOtpWsUrl(token, this.activeLoginId, patAppId, this.sessionId);
      }
    }

    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    this.currentWsUrl = targetUrl;

    await new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(targetUrl);
      this.ws = socket;

      const timer = window.setTimeout(() => {
        socket.close();
        const err = new Error(`Timed out connecting browser WebSocket to Deriv (${targetUrl.split('?')[0]}).`);
        this.lastError = err.message;
        this.emitUpdate();
        reject(err);
      }, 10_000);

      socket.onopen = () => {
        window.clearTimeout(timer);
        this.lastError = null;
        this.startPingLoop();
        resolve();
      };

      socket.onerror = () => {
        window.clearTimeout(timer);
        const err = new Error(`Browser WebSocket connection to Deriv failed (Client ID ${this.appId}).`);
        this.lastError = err.message;
        this.emitUpdate();
        reject(err);
      };

      socket.onmessage = (event) => {
        this.handleMessage(String(event.data || ''));
      };

      socket.onclose = () => {
        if (this.pingInterval !== null) {
          window.clearInterval(this.pingInterval);
          this.pingInterval = null;
        }
        for (const [id, p] of this.pending.entries()) {
          window.clearTimeout(p.timer);
          p.reject(new Error('Deriv WebSocket connection closed.'));
          this.pending.delete(id);
        }
        this.emitUpdate();
      };
    });
  }

  private startPingLoop(): void {
    if (this.pingInterval !== null) {
      window.clearInterval(this.pingInterval);
    }
    const pingOnce = async () => {
      try {
        const t0 = performance.now();
        await this.sendRequest({ ping: 1 }, 6_000);
        this.latencyMs = Math.round((performance.now() - t0) * 10) / 10;
        this.emitUpdate();
      } catch {
        // Ignore transient ping miss
      }
    };
    void pingOnce();
    this.pingInterval = window.setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) {
        void pingOnce();
      }
    }, 25_000);
  }

  private handleMessage(raw: string): void {
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(raw);
    } catch {
      return;
    }

    const reqId = typeof payload.req_id === 'number' ? payload.req_id : undefined;
    const msgType = typeof payload.msg_type === 'string' ? payload.msg_type : undefined;

    if (msgType === 'balance' && payload.balance && typeof payload.balance === 'object') {
      const bal = payload.balance as { balance?: number | string; currency?: string; loginid?: string };
      const parsedBal = Number(bal.balance);
      if (bal.balance !== undefined && Number.isFinite(parsedBal)) this.activeBalance = parsedBal;
      if (typeof bal.currency === 'string') this.activeCurrency = bal.currency;
      if (bal.loginid && this.accounts.has(bal.loginid) && Number.isFinite(parsedBal)) {
        this.accounts.get(bal.loginid)!.balance = parsedBal;
      }
      this.emitUpdate();
    } else if (msgType === 'transaction' && payload.transaction && typeof payload.transaction === 'object') {
      const txRaw = payload.transaction as Record<string, unknown>;
      const txId = Number(txRaw.transaction_id);
      if (Number.isFinite(txId) && txId > 0) {
        const rawBalAfter = txRaw.balance_after ?? txRaw.balance;
        const parsedBalAfter = Number(rawBalAfter);
        const balanceAfter = Number.isFinite(parsedBalAfter)
          ? parsedBalAfter
          : (this.activeBalance ?? 0);
        const contractIdNum = Number(txRaw.contract_id);
        const symbolStr =
          typeof txRaw.underlying_symbol === 'string' && txRaw.underlying_symbol
            ? txRaw.underlying_symbol
            : typeof txRaw.symbol === 'string' && txRaw.symbol
              ? txRaw.symbol
              : undefined;
        const tx: DerivTransaction = {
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
          tx,
          ...this.recentTransactions.filter((t) => t.transactionId !== tx.transactionId),
        ].slice(0, 100);
        if (Number.isFinite(parsedBalAfter)) {
          this.activeBalance = parsedBalAfter;
        }
        this.emitUpdate();
        // Deriv credits every settlement (and early resale) as a 'sell' transaction: refresh the
        // closed-contract history shortly after so the ledger sees Deriv's final figures.
        if (tx.action === 'sell') {
          this.scheduleClosedContractsSync();
        }
      }
    } else if (
      msgType === 'proposal_open_contract' &&
      payload.proposal_open_contract &&
      typeof payload.proposal_open_contract === 'object'
    ) {
      const poc = payload.proposal_open_contract as Record<string, unknown>;
      const contractIdNum = Number(poc.contract_id);
      if (Number.isFinite(contractIdNum) && contractIdNum > 0) {
        const contract: DerivOpenContract = {
          contractId: contractIdNum,
          symbol: String(poc.underlying_symbol || poc.underlying || poc.symbol || ''),
          contractType: String(poc.contract_type || 'NOTOUCH'),
          buyPrice: Number(poc.buy_price ?? 0) || 0,
          bidPrice: Number(poc.bid_price ?? 0) || 0,
          payout: Number(poc.payout ?? 0) || 0,
          profit: Number(poc.profit ?? 0) || 0,
          profitPercentage: Number(poc.profit_percentage ?? 0) || 0,
          entrySpot: Number(poc.entry_spot ?? 0) || 0,
          currentSpot: Number(poc.current_spot ?? 0) || 0,
          barrier: String(poc.barrier ?? ''),
          dateStart: Number(poc.date_start ?? 0) || 0,
          dateExpiry: Number(poc.date_expiry ?? 0) || 0,
          isSold: Boolean(poc.is_sold),
          isValidToSell: Boolean(poc.is_valid_to_sell),
          status: String(poc.status || 'open'),
          longcode: String(poc.longcode || ''),
        };
        this.openContracts.set(contract.contractId, contract);
        this.emitUpdate();
      }
    }

    if (reqId !== undefined && this.pending.has(reqId)) {
      const call = this.pending.get(reqId)!;
      window.clearTimeout(call.timer);
      this.pending.delete(reqId);

      const errObj = payload.error as { code?: string; message?: string } | undefined;
      if (errObj) {
        const msg = `${errObj.code || 'DerivError'}: ${errObj.message || 'Unknown Deriv API error'}`;
        this.lastError = msg;
        call.reject(new Error(msg));
        return;
      }
      call.resolve(payload);
    }
  }

  public async sendRequest(body: Record<string, unknown>, timeoutMs = 12_000): Promise<Record<string, unknown>> {
    await this.connect();
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('Browser Deriv WebSocket is not open.');
    }
    const id = this.reqId++;
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Deriv request timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws!.send(JSON.stringify({ ...body, req_id: id }));
    });
  }

  public async initializeSession(params: {
    sessionId?: string | null;
    authMode?: DerivAuthMode;
    bearerToken?: string | null;
    accounts: BridgeAccountCredential[];
    pendingRawTokens: string[];
    activeLoginId: string | null;
  }): Promise<BrowserBridgeState> {
    this.sessionId = params.sessionId ?? null;
    this.authMode = params.authMode || (isLegacyNumericAppId(this.appId) ? 'legacy' : 'oauth_bearer');
    this.bearerToken = params.bearerToken || null;
    this.accounts.clear();
    for (const acct of params.accounts) {
      this.accounts.set(acct.loginId, acct);
    }

    if (params.pendingRawTokens.length > 0 && this.accounts.size === 0) {
      if (this.authMode === 'pat' || !isLegacyNumericAppId(this.appId)) {
        const token = params.pendingRawTokens[0];
        this.authMode = 'pat';
        this.bearerToken = token;
        const discovered = await browserFetchOptionsAccounts(token, this.appId);
        for (const acct of discovered) {
          this.accounts.set(acct.loginId, acct);
        }
      } else {
        for (const token of params.pendingRawTokens) {
          const resp = await this.sendRequest({ authorize: token });
          const auth = resp.authorize as Record<string, unknown> | undefined;
          if (!auth || typeof auth.loginid !== 'string') continue;
          const loginId = auth.loginid;
          const type = classifyAccountType(loginId);
          this.accounts.set(loginId, {
            loginId,
            token,
            currency: String(auth.currency || 'USD').toUpperCase(),
            accountType: type,
            isVirtual: Boolean(auth.is_virtual) || type === 'demo',
            balance: Number(auth.balance || 0),
            landingCompany: String(auth.landing_company_name || ''),
          });
        }
      }
    }

    const preferredId =
      params.activeLoginId && this.accounts.has(params.activeLoginId)
        ? params.activeLoginId
        : (Array.from(this.accounts.values()).find((a) => a.accountType === 'demo')?.loginId ||
          Array.from(this.accounts.keys())[0] ||
          null);

    if (!preferredId) {
      throw new Error('No authorized Deriv accounts available in Browser Bridge.');
    }

    return this.switchAccount(preferredId);
  }

  public async switchAccount(loginId: string): Promise<BrowserBridgeState> {
    const target = this.accounts.get(loginId);
    if (!target) {
      throw new Error(`Missing account metadata for ${loginId}.`);
    }

    if (this.authMode === 'oauth_bearer' || this.authMode === 'pat') {
      const token = this.bearerToken || target.token;
      if (!token) {
        throw new Error(`Missing OAuth Bearer token for account ${loginId}.`);
      }
      const patAppId = this.authMode === 'pat' ? this.appId : undefined;
      const otpWsUrl = await browserRequestOtpWsUrl(token, target.loginId, patAppId, this.sessionId);
      await this.connect(otpWsUrl);

      this.authorized = true;
      this.activeLoginId = target.loginId;
      this.activeCurrency = target.currency;
      if (typeof target.balance === 'number') {
        this.activeBalance = target.balance;
      }
      this.lastError = null;

      await Promise.allSettled([
        this.sendRequest({ balance: 1, subscribe: 1 }),
        this.sendRequest({ transaction: 1, subscribe: 1 }),
        this.syncOpenContracts(),
        this.syncClosedContracts(),
      ]);

      const snap = this.getSnapshot();
      this.emitUpdate();
      return snap;
    }

    if (!target.token) {
      throw new Error(`Missing OAuth token for account ${loginId}.`);
    }

    await this.connect(`wss://ws.derivws.com/websockets/v3?app_id=${encodeURIComponent(this.appId)}`);
    await Promise.allSettled([
      this.sendRequest({ forget_all: 'balance' }, 4_000),
      this.sendRequest({ forget_all: 'transaction' }, 4_000),
      this.sendRequest({ forget_all: 'proposal_open_contract' }, 4_000),
    ]);

    const authResp = await this.sendRequest({ authorize: target.token });
    const auth = authResp.authorize as Record<string, unknown> | undefined;
    if (!auth) {
      throw new Error('Deriv authorize failed in browser WebSocket.');
    }

    this.authorized = true;
    this.activeLoginId = String(auth.loginid || target.loginId);
    this.activeBalance = Number(auth.balance ?? target.balance ?? 0);
    this.activeCurrency = String(auth.currency || target.currency || 'USD').toUpperCase();
    this.lastError = null;

    if (Array.isArray(auth.account_list)) {
      for (const item of auth.account_list as Array<Record<string, unknown>>) {
        const lid = typeof item.loginid === 'string' ? item.loginid : '';
        if (!lid || !this.accounts.has(lid)) continue;
        const acct = this.accounts.get(lid)!;
        acct.currency = String(item.currency || acct.currency || 'USD').toUpperCase();
        acct.isVirtual = Boolean(item.is_virtual) || acct.accountType === 'demo';
        acct.landingCompany = String(item.landing_company_name || acct.landingCompany || '');
      }
    }

    await Promise.allSettled([
      this.sendRequest({ balance: 1, subscribe: 1, account: 'current' }),
      this.sendRequest({ transaction: 1, subscribe: 1 }),
      this.syncOpenContracts(),
      this.syncClosedContracts(),
    ]);

    const snap = this.getSnapshot();
    this.emitUpdate();
    return snap;
  }

  public async syncOpenContracts(): Promise<DerivOpenContract[]> {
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
    return Array.from(this.openContracts.values());
  }

  /**
   * Fetches Deriv's settled NOTOUCH contracts (`profit_table`, the Deriv "Closed" tab) and mirrors them
   * to the server so the War Room ledger can be reconciled with Deriv's real P&L in browser-bridge mode.
   */
  public async syncClosedContracts(limit = 100): Promise<DerivClosedContract[]> {
    if (!this.authorized) return [];
    const resp = await this.sendRequest({ profit_table: 1, description: 1, limit, offset: 0, sort: 'DESC' });
    const table = resp.profit_table as { transactions?: unknown } | undefined;
    const rows = Array.isArray(table?.transactions) ? (table!.transactions as Array<Record<string, unknown>>) : [];
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const typeHead = String(row.contract_type || String(row.shortcode || '').split('_')[0] || '')
        .trim()
        .split('_')[0]
        .toUpperCase();
      if (typeHead !== 'NOTOUCH') continue;
      const parsed = parseDerivProfitTableTransaction(row);
      if (parsed) this.settledContracts.set(parsed.contractId, parsed);
    }
    this.emitUpdate();
    return this.getSnapshot().settledContracts;
  }

  private scheduleClosedContractsSync(delayMs = 1500): void {
    if (this.closedSyncTimer !== null) window.clearTimeout(this.closedSyncTimer);
    this.closedSyncTimer = window.setTimeout(() => {
      this.closedSyncTimer = null;
      void this.syncClosedContracts().catch(() => {});
    }, delayMs);
  }

  public async getActiveSymbols(): Promise<DerivSymbolItem[]> {
    const reqBody: Record<string, unknown> = this.isOptionsApi()
      ? { active_symbols: 'brief' }
      : { active_symbols: 'brief', product_type: 'basic' };
    const resp = await this.sendRequest(reqBody);
    const list = Array.isArray(resp.active_symbols) ? (resp.active_symbols as Array<Record<string, unknown>>) : [];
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
          exchangeIsOpen: true,
        };
      })
      .filter((s) => s.symbol.length > 0)
      .slice(0, 40);
  }

  public async scanNotouchProposals(params: {
    symbol: string;
    duration: number;
    durationUnit: 't' | 's' | 'm';
    amount: number;
  }): Promise<{ proposals: NotouchProposalItem[]; note: string | null; latencyMs: number | null }> {
    const currency = this.activeCurrency || 'USD';
    const useOptionsApi = this.isOptionsApi();
    const cfResp = await this.sendRequest(
      useOptionsApi
        ? { contracts_for: params.symbol }
        : { contracts_for: params.symbol, currency, product_type: 'basic' },
    );
    const available =
      ((cfResp.contracts_for as { available?: Array<Record<string, unknown>> } | undefined)?.available || []).filter(
        (c) => String(c.contract_type || '').toUpperCase() === 'NOTOUCH',
      );

    if (available.length === 0) {
      return {
        proposals: [],
        note: `Deriv currently offers no active NOTOUCH contracts for ${params.symbol}. Try Volatility Indices (R_100, R_75, R_50, 1HZ100V).`,
        latencyMs: this.latencyMs,
      };
    }

    const barriers = Array.from(
      new Set(
        available.flatMap((c) => {
          const out: string[] = [];
          if (typeof c.barrier === 'string' && c.barrier.trim()) out.push(c.barrier.trim());
          if (typeof c.high_barrier === 'string' && c.high_barrier.trim()) out.push(c.high_barrier.trim());
          if (typeof c.low_barrier === 'string' && c.low_barrier.trim()) out.push(c.low_barrier.trim());
          for (const listCandidate of [c.available_barriers, c.barrier_choices]) {
            if (Array.isArray(listCandidate)) {
              for (const b of listCandidate) {
                if (typeof b === 'string' && b.trim()) out.push(b.trim());
              }
            }
          }
          return out;
        }),
      ),
    ).slice(0, 6);

    // Reconcile duration with intraday NOTOUCH min_contract_duration (e.g. 2m on synthetics)
    let durationToUse = Math.max(1, Math.round(params.duration));
    let durationUnitToUse: 't' | 's' | 'm' = params.durationUnit;
    const intraday = available.find((c) => String(c.expiry_type || '') === 'intraday') || available[0];
    const minMatch = /^(\d+)([tsmhd])$/i.exec(String(intraday?.min_contract_duration || ''));
    if (minMatch && durationUnitToUse !== 't') {
      const minVal = Number.parseInt(minMatch[1], 10);
      const minUnit = minMatch[2].toLowerCase();
      if (minUnit === 'm') {
        if (durationUnitToUse === 's') {
          durationToUse = Math.max(minVal, Math.ceil(durationToUse / 60));
          durationUnitToUse = 'm';
        } else if (durationUnitToUse === 'm' && durationToUse < minVal) {
          durationToUse = minVal;
        }
      }
    }

    const amountRounded = Math.round(Math.max(0.35, params.amount) * 100) / 100;
    const tauSec = durationUnitToUse === 'm' ? durationToUse * 60 : durationToUse;
    const settled = await Promise.allSettled(
      barriers.map((barrier) => {
        const req: Record<string, unknown> = {
          proposal: 1,
          amount: amountRounded,
          basis: 'stake',
          contract_type: 'NOTOUCH',
          currency,
          barrier,
          duration: durationToUse,
          duration_unit: durationUnitToUse,
        };
        if (useOptionsApi) {
          req.underlying_symbol = params.symbol;
        } else {
          req.symbol = params.symbol;
        }
        return this.sendRequest(req);
      }),
    );

    const proposals: NotouchProposalItem[] = [];
    for (let i = 0; i < barriers.length; i += 1) {
      const outcome = settled[i];
      if (outcome.status !== 'fulfilled') continue;
      const prop = outcome.value.proposal as Record<string, unknown> | undefined;
      if (!prop || typeof prop.id !== 'string') continue;
      const askPrice = Number(prop.ask_price ?? amountRounded);
      const payout = Number(prop.payout ?? 0);
      const spot = Number(prop.spot ?? 0);
      const netProfit = Math.max(0, payout - askPrice);
      const breakEven = payout > 0 ? askPrice / payout : 1;
      const rel = Number(barriers[i]);
      const barrierPrice = Number.isFinite(rel) && (barriers[i].startsWith('+') || barriers[i].startsWith('-')) ? spot + rel : Number(barriers[i]);
      const sigma = Math.max(spot * 0.00025, 1e-6);
      const fptSurvival = Number.isFinite(barrierPrice)
        ? estimateFptSurvival(spot, barrierPrice, sigma, tauSec)
        : breakEven;
      const expectedValue = fptSurvival * netProfit - (1 - fptSurvival) * askPrice;

      proposals.push({
        id: prop.id,
        symbol: params.symbol,
        barrier: barriers[i],
        barrierPrice: Number.isFinite(barrierPrice) ? barrierPrice : null,
        duration: durationToUse,
        durationUnit: durationUnitToUse,
        askPrice,
        payout,
        spot,
        netProfit,
        impliedNoTouchBreakEvenProb: breakEven,
        impliedTouchBreakEvenProb: 1 - breakEven,
        fptSurvivalProb: fptSurvival,
        expectedValue,
        evRatio: askPrice > 0 ? expectedValue / askPrice : 0,
        yieldRatio: askPrice > 0 ? netProfit / askPrice : 0,
        dateExpiry: Number(prop.date_expiry || 0),
        longcode: String(prop.longcode || ''),
      });
    }

    return { proposals, note: null, latencyMs: this.latencyMs };
  }

  public async buyNotouch(proposalId: string, maxPrice: number): Promise<BrowserBridgeState> {
    const priceRounded = Math.round(Math.max(0.01, maxPrice) * 100) / 100;
    const resp = await this.sendRequest({ buy: proposalId, price: priceRounded });
    const buy = resp.buy as Record<string, unknown> | undefined;
    const contractId = Number(buy?.contract_id);
    if (!buy || !Number.isFinite(contractId) || contractId <= 0) {
      throw new Error('Deriv buy response missing contract_id.');
    }
    const balAfter = Number(buy.balance_after);
    if (buy.balance_after !== undefined && Number.isFinite(balAfter)) {
      this.activeBalance = balAfter;
      this.emitUpdate();
    }
    await this.sendRequest({
      proposal_open_contract: 1,
      contract_id: contractId,
      subscribe: 1,
    }).catch(() => {});
    return this.getSnapshot();
  }

  public async sellEarly(contractId: number, minPrice = 0): Promise<BrowserBridgeState> {
    const priceRounded = minPrice > 0 ? Math.round(minPrice * 100) / 100 : 0;
    const resp = await this.sendRequest({ sell: contractId, price: priceRounded });
    const sell = resp.sell as Record<string, unknown> | undefined;
    const balAfter = Number(sell?.balance_after);
    if (sell && sell.balance_after !== undefined && Number.isFinite(balAfter)) {
      this.activeBalance = balAfter;
      this.emitUpdate();
    }
    await Promise.allSettled([this.syncOpenContracts(), this.syncClosedContracts()]);
    return this.getSnapshot();
  }

  public close(): void {
    if (this.pingInterval !== null) {
      window.clearInterval(this.pingInterval);
      this.pingInterval = null;
    }
    if (this.closedSyncTimer !== null) {
      window.clearTimeout(this.closedSyncTimer);
      this.closedSyncTimer = null;
    }
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }
}
