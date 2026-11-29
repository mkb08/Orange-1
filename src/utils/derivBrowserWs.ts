import type {
  AccountType,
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
  const res = await fetch('https://oauth.deriv.com/oauth2/token', {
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
    };
  }

  private emitUpdate(): void {
    if (this.onStateUpdate) {
      this.onStateUpdate(this.getSnapshot());
    }
  }

  public async connect(overrideUrl?: string): Promise<void> {
    const targetUrl = overrideUrl || this.currentWsUrl;
    if (this.ws && this.ws.readyState === WebSocket.OPEN && targetUrl === this.currentWsUrl) return;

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
      const bal = payload.balance as { balance?: number; currency?: string; loginid?: string };
      if (typeof bal.balance === 'number') this.activeBalance = bal.balance;
      if (typeof bal.currency === 'string') this.activeCurrency = bal.currency;
      if (bal.loginid && this.accounts.has(bal.loginid)) {
        this.accounts.get(bal.loginid)!.balance = bal.balance;
      }
      this.emitUpdate();
    } else if (msgType === 'transaction' && payload.transaction && typeof payload.transaction === 'object') {
      const txRaw = payload.transaction as Record<string, unknown>;
      if (typeof txRaw.transaction_id === 'number') {
        const tx: DerivTransaction = {
          transactionId: txRaw.transaction_id,
          action: String(txRaw.action || ''),
          amount: Number(txRaw.amount || 0),
          balanceAfter: Number(txRaw.balance_after || 0),
          contractId: typeof txRaw.contract_id === 'number' ? txRaw.contract_id : undefined,
          symbol: typeof txRaw.symbol === 'string' ? txRaw.symbol : undefined,
          transactionTime: Number(txRaw.transaction_time || Math.floor(Date.now() / 1000)),
          longcode: typeof txRaw.longcode === 'string' ? txRaw.longcode : undefined,
        };
        this.recentTransactions = [
          tx,
          ...this.recentTransactions.filter((t) => t.transactionId !== tx.transactionId),
        ].slice(0, 100);
        this.activeBalance = tx.balanceAfter;
        this.emitUpdate();
      }
    } else if (
      msgType === 'proposal_open_contract' &&
      payload.proposal_open_contract &&
      typeof payload.proposal_open_contract === 'object'
    ) {
      const poc = payload.proposal_open_contract as Record<string, unknown>;
      if (typeof poc.contract_id === 'number') {
        const contract: DerivOpenContract = {
          contractId: poc.contract_id,
          symbol: String(poc.underlying || poc.symbol || ''),
          contractType: String(poc.contract_type || 'NOTOUCH'),
          buyPrice: Number(poc.buy_price || 0),
          bidPrice: Number(poc.bid_price || 0),
          payout: Number(poc.payout || 0),
          profit: Number(poc.profit || 0),
          profitPercentage: Number(poc.profit_percentage || 0),
          entrySpot: Number(poc.entry_spot || 0),
          currentSpot: Number(poc.current_spot || 0),
          barrier: String(poc.barrier || ''),
          dateStart: Number(poc.date_start || 0),
          dateExpiry: Number(poc.date_expiry || 0),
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
        this.sendRequest({ balance: 1, subscribe: 1, account: 'current' }),
        this.sendRequest({ transaction: 1, subscribe: 1 }),
        this.syncOpenContracts(),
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

  public async getActiveSymbols(): Promise<DerivSymbolItem[]> {
    const resp = await this.sendRequest({ active_symbols: 'brief', product_type: 'basic' });
    const list = Array.isArray(resp.active_symbols) ? (resp.active_symbols as Array<Record<string, unknown>>) : [];
    return list
      .filter((s) => Number(s.exchange_is_open) === 1)
      .map((s) => ({
        symbol: String(s.symbol || ''),
        displayName: String(s.display_name || s.symbol || ''),
        market: String(s.market || ''),
        marketDisplayName: String(s.market_display_name || s.market || ''),
        submarket: String(s.submarket || ''),
        submarketDisplayName: String(s.submarket_display_name || s.submarket || ''),
        pip: Number(s.pip || 0.01),
        exchangeIsOpen: true,
      }))
      .slice(0, 40);
  }

  public async scanNotouchProposals(params: {
    symbol: string;
    duration: number;
    durationUnit: 't' | 's' | 'm';
    amount: number;
  }): Promise<{ proposals: NotouchProposalItem[]; note: string | null; latencyMs: number | null }> {
    const currency = this.activeCurrency || 'USD';
    const cfResp = await this.sendRequest({
      contracts_for: params.symbol,
      currency,
      product_type: 'basic',
    });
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
          if (typeof c.barrier === 'string') out.push(c.barrier);
          if (typeof c.high_barrier === 'string') out.push(c.high_barrier);
          if (typeof c.low_barrier === 'string') out.push(c.low_barrier);
          if (Array.isArray(c.barrier_choices)) {
            for (const b of c.barrier_choices) {
              if (typeof b === 'string') out.push(b);
            }
          }
          return out;
        }),
      ),
    ).slice(0, 6);

    const tauSec = params.durationUnit === 'm' ? params.duration * 60 : params.duration;
    const settled = await Promise.allSettled(
      barriers.map((barrier) =>
        this.sendRequest({
          proposal: 1,
          amount: params.amount,
          basis: 'stake',
          contract_type: 'NOTOUCH',
          currency,
          symbol: params.symbol,
          barrier,
          duration: params.duration,
          duration_unit: params.durationUnit,
        }),
      ),
    );

    const proposals: NotouchProposalItem[] = [];
    for (let i = 0; i < barriers.length; i += 1) {
      const outcome = settled[i];
      if (outcome.status !== 'fulfilled') continue;
      const prop = outcome.value.proposal as Record<string, unknown> | undefined;
      if (!prop || typeof prop.id !== 'string') continue;
      const askPrice = Number(prop.ask_price || params.amount);
      const payout = Number(prop.payout || 0);
      const spot = Number(prop.spot || 0);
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
        duration: params.duration,
        durationUnit: params.durationUnit,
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
    const resp = await this.sendRequest({ buy: proposalId, price: maxPrice });
    const buy = resp.buy as Record<string, unknown> | undefined;
    if (!buy || typeof buy.contract_id !== 'number') {
      throw new Error('Deriv buy response missing contract_id.');
    }
    await this.sendRequest({
      proposal_open_contract: 1,
      contract_id: buy.contract_id,
      subscribe: 1,
    }).catch(() => {});
    return this.getSnapshot();
  }

  public async sellEarly(contractId: number, minPrice = 0): Promise<BrowserBridgeState> {
    await this.sendRequest({ sell: contractId, price: minPrice });
    await this.syncOpenContracts().catch(() => {});
    return this.getSnapshot();
  }

  public close(): void {
    if (this.pingInterval !== null) {
      window.clearInterval(this.pingInterval);
      this.pingInterval = null;
    }
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }
}
