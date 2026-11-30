import React, { useState } from 'react';
import { ArrowRightLeft, Check, Copy, ExternalLink, RefreshCw, ShieldAlert } from 'lucide-react';
import type {
  BrainStatusSnapshot,
  DerivOpenContract,
  DerivStatusSnapshot,
  DerivTransaction,
} from '../types/deriv';

interface OAuthWorkspaceProps {
  sessionId: string | null;
  status: DerivStatusSnapshot | null;
  openContracts: DerivOpenContract[];
  recentTransactions: DerivTransaction[];
  brainStatus: BrainStatusSnapshot | null;
  redirectUri: string;
  appId: string;
  patAppId: string;
  oauthError: string | null;
  connectingOAuth: boolean;
  onStartOAuth: () => void;
  onCancelOAuth: () => void;
  onSubmitFallback: (rawInput: string, patAppId?: string) => Promise<void>;
  onSwitchAccount: (loginId: string) => Promise<void>;
  onSyncPositions: () => Promise<void>;
  onSellEarly: (contractId: number) => Promise<void>;
  onLogout: () => Promise<void>;
  onVerifyBrain: () => Promise<void>;
  brainVerifyOutput: string | null;
  brainVerifying: boolean;
}

export const OAuthWorkspace: React.FC<OAuthWorkspaceProps> = ({
  sessionId,
  status,
  openContracts,
  recentTransactions,
  brainStatus,
  redirectUri,
  appId,
  patAppId,
  oauthError,
  connectingOAuth,
  onStartOAuth,
  onCancelOAuth,
  onSubmitFallback,
  onSwitchAccount,
  onSyncPositions,
  onSellEarly,
  onLogout,
  onVerifyBrain,
  brainVerifyOutput,
  brainVerifying,
}) => {
  const [fallbackInput, setFallbackInput] = useState('');
  const [patAppIdInput, setPatAppIdInput] = useState(() => {
    try {
      return localStorage.getItem('notouch_deriv_pat_app_id') || '';
    } catch {
      return '';
    }
  });
  const [submittingFallback, setSubmittingFallback] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [sellingContractId, setSellingContractId] = useState<number | null>(null);
  const [copiedUri, setCopiedUri] = useState(false);

  const effectivePatAppId = (patAppIdInput.trim() || patAppId.trim());

  const handleFallbackSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLocalError(null);
    const trimmed = fallbackInput.trim();
    if (!trimmed) {
      setLocalError('Paste a valid Deriv Personal Access Token (PAT) or OAuth callback URL first.');
      return;
    }
    if (patAppIdInput.trim()) {
      try {
        localStorage.setItem('notouch_deriv_pat_app_id', patAppIdInput.trim());
      } catch {}
    }
    setSubmittingFallback(true);
    try {
      await onSubmitFallback(trimmed, effectivePatAppId || undefined);
      setFallbackInput('');
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'Failed to parse Deriv OAuth fallback.');
    } finally {
      setSubmittingFallback(false);
    }
  };

  const handleSwitch = async (loginId: string) => {
    setSwitchingId(loginId);
    setLocalError(null);
    try {
      await onSwitchAccount(loginId);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'Account switch failed.');
    } finally {
      setSwitchingId(null);
    }
  };

  const handleSync = async () => {
    setSyncing(true);
    try {
      await onSyncPositions();
    } finally {
      setSyncing(false);
    }
  };

  const handleSell = async (contractId: number) => {
    setSellingContractId(contractId);
    try {
      await onSellEarly(contractId);
    } finally {
      setSellingContractId(null);
    }
  };

  const displayError = localError || oauthError;

  return (
    <div className="space-y-8">
      <section className="grid grid-cols-1 gap-6 lg:grid-cols-12 items-stretch">
        <div className="lg:col-span-7 rounded-xl border border-slate-200 bg-white p-6 flex flex-col justify-between">
          <div>
            <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
              <span>Phase 1 Foundation</span>
              <span aria-hidden="true">·</span>
              <span>Deriv OAuth 2.0 PKCE & Options API</span>
              <span aria-hidden="true">·</span>
              <span className="font-mono-tabular">Client ID {appId}</span>
            </div>
            <h1 className="mt-2 text-2xl font-bold tracking-tight text-slate-900">
              Official Deriv Authentication & Live Real/Demo Sync
            </h1>
            <p className="mt-2 text-sm leading-relaxed text-slate-600">
              Connect via official Deriv OAuth 2.0 PKCE to discover linked Real and Demo accounts, switch active sessions dynamically via OTP WebSockets, and mirror <span className="font-mono-tabular">NOTOUCH</span> contracts in real time.
            </p>

            <div className="mt-5 flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={onStartOAuth}
                disabled={connectingOAuth}
                className="inline-flex items-center gap-2 rounded-lg bg-blue-700 px-5 py-2.5 text-sm font-medium text-white transition-colors hover:bg-blue-800 disabled:opacity-60 whitespace-nowrap shrink-0"
              >
                <span>{connectingOAuth ? 'Waiting for Deriv Sign-In...' : 'Sign in with Deriv'}</span>
                <ExternalLink className="h-4 w-4" aria-hidden="true" />
              </button>

              {connectingOAuth && (
                <button
                  type="button"
                  onClick={onCancelOAuth}
                  className="rounded-lg border border-slate-300 bg-white px-4 py-2.5 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap shrink-0"
                >
                  Cancel
                </button>
              )}

              {sessionId && status?.authorized && (
                <button
                  type="button"
                  onClick={onLogout}
                  className="rounded-lg border border-slate-300 bg-white px-4 py-2.5 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap shrink-0"
                >
                  Disconnect Session
                </button>
              )}
            </div>

            <div className="mt-4 flex flex-wrap items-center gap-2 text-xs text-slate-500">
              <span>Registered Callback URI: </span>
              <code className="font-mono-tabular text-slate-700 break-all">{redirectUri}</code>
              <button
                type="button"
                onClick={() => {
                  void navigator.clipboard?.writeText(redirectUri).then(() => {
                    setCopiedUri(true);
                    window.setTimeout(() => setCopiedUri(false), 1800);
                  });
                }}
                className="inline-flex items-center gap-1 rounded border border-slate-200 bg-slate-50 px-2 py-0.5 text-[11px] font-medium text-slate-700 hover:bg-slate-100 whitespace-nowrap"
              >
                {copiedUri ? <Check className="h-3 w-3 text-emerald-700" aria-hidden="true" /> : <Copy className="h-3 w-3" aria-hidden="true" />}
                <span>{copiedUri ? 'Copied' : 'Copy URI'}</span>
              </button>
            </div>
          </div>

          <form onSubmit={handleFallbackSubmit} className="mt-6 border-t border-slate-200 pt-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label htmlFor="oauth-fallback-input" className="block text-sm font-medium text-slate-900">
                Direct Deriv Personal Access Token (PAT) Sign-In
              </label>
              <span className="text-xs text-slate-500 font-mono-tabular">developers.deriv.com → PAT App</span>
            </div>
            <p className="mt-1 text-xs text-slate-500">
              Deriv requires a custom domain to verify OAuth 2.0 Redirect URLs. On <span className="font-mono-tabular">*.vercel.app</span>, register a <span className="font-semibold text-slate-700">PAT-type app</span> with <span className="font-semibold text-slate-700">Trade</span> scope on <span className="font-mono-tabular">developers.deriv.com</span>, then enter its PAT App ID and Personal Access Token below:
            </p>
            <div className="mt-3 space-y-2.5">
              <div className="flex flex-col gap-1">
                <label htmlFor="pat-app-id-input" className="text-xs font-medium text-slate-700">
                  PAT App ID {patAppId ? `(server default: ${patAppId})` : '(from your PAT-type app on developers.deriv.com)'}
                </label>
                <input
                  id="pat-app-id-input"
                  type="text"
                  value={patAppIdInput}
                  onChange={(e) => setPatAppIdInput(e.target.value)}
                  placeholder={patAppId || 'e.g. your PAT App ID (required for Deriv-App-ID header)'}
                  className="rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm font-mono-tabular text-slate-900 placeholder:text-slate-400 focus:border-blue-700 focus:outline-none focus:ring-2 focus:ring-blue-700/20"
                />
              </div>
              <div className="flex flex-col gap-3 sm:flex-row">
                <input
                  id="oauth-fallback-input"
                  type="password"
                  value={fallbackInput}
                  onChange={(e) => setFallbackInput(e.target.value)}
                  placeholder="Paste Deriv Personal Access Token (PAT)..."
                  className="flex-1 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm font-mono-tabular text-slate-900 placeholder:text-slate-400 focus:border-blue-700 focus:outline-none focus:ring-2 focus:ring-blue-700/20"
                />
                <button
                  type="submit"
                  disabled={submittingFallback}
                  className="rounded-lg bg-blue-700 px-5 py-2 text-sm font-medium text-white transition-colors hover:bg-blue-800 disabled:opacity-60 whitespace-nowrap shrink-0"
                >
                  {submittingFallback ? 'Authenticating PAT...' : 'Connect PAT Token'}
                </button>
              </div>
            </div>
            {displayError && (
              <div role="alert" className="mt-3 flex items-start gap-2 text-xs text-red-700">
                <ShieldAlert className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
                <span>{displayError}</span>
              </div>
            )}
          </form>
        </div>

        <div className="lg:col-span-5 rounded-xl border border-slate-200 bg-white p-6 flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between gap-4">
              <h2 className="text-base font-semibold text-slate-900">Active Session & Account Switcher</h2>
              {status?.authorized && (
                <button
                  type="button"
                  onClick={handleSync}
                  disabled={syncing}
                  className="inline-flex items-center gap-1.5 text-xs font-medium text-blue-700 hover:text-blue-800 whitespace-nowrap shrink-0"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${syncing ? 'animate-spin' : ''}`} aria-hidden="true" />
                  <span>{syncing ? 'Syncing' : 'Sync Deriv'}</span>
                </button>
              )}
            </div>

            {!status || !status.authorized ? (
              <div className="mt-6 rounded-lg border border-dashed border-slate-200 bg-slate-50 p-5 text-sm text-slate-600">
                No Deriv account connected yet. Sign in with Deriv or paste a callback URL to synchronize Real (<span className="font-mono-tabular">CR/MF</span>) and Demo (<span className="font-mono-tabular">VRTC</span>) accounts.
              </div>
            ) : (
              <div className="mt-4 space-y-4">
                <div className="grid grid-cols-2 gap-4 border-b border-slate-100 pb-4">
                  <div>
                    <div className="text-xs text-slate-500">Active Account</div>
                    <div className="mt-1 flex items-center gap-2">
                      <span className="font-mono-tabular text-base font-semibold text-slate-900">
                        {status.activeLoginId}
                      </span>
                      <span
                        className={`text-xs font-medium ${
                          status.activeAccountType === 'real' ? 'text-amber-700' : 'text-emerald-700'
                        }`}
                      >
                        {status.activeAccountType === 'real' ? 'REAL' : 'DEMO'}
                      </span>
                    </div>
                  </div>
                  <div className="text-right">
                    <div className="text-xs text-slate-500">Live Balance</div>
                    <div className="mt-1 font-mono-tabular text-base font-semibold text-slate-900">
                      {status.activeBalance !== null
                        ? `${status.activeBalance.toFixed(2)} ${status.activeCurrency || 'USD'}`
                        : '--'}
                    </div>
                  </div>
                </div>

                <div className="flex items-center justify-between text-xs text-slate-500">
                  <span>
                    WebSocket:{' '}
                    {status.connectionMode === 'browser_bridge'
                      ? 'Browser Direct Bridge'
                      : status.connected
                        ? 'Server WS Connected'
                        : 'Reconnecting'}
                  </span>
                  <span className="font-mono-tabular">
                    RTT: {status.latencyMs !== null ? `${status.latencyMs} ms` : 'Measuring'}
                  </span>
                </div>

                <div>
                  <div className="text-xs font-medium text-slate-700 mb-2">
                    Linked Accounts ({status.accounts.length})
                  </div>
                  <div className="divide-y divide-slate-100 border border-slate-200 rounded-lg">
                    {status.accounts.map((acct) => {
                      const isActive = acct.loginId === status.activeLoginId;
                      return (
                        <div
                          key={acct.loginId}
                          className="flex items-center justify-between px-3 py-2.5 text-sm"
                        >
                          <div>
                            <div className="font-mono-tabular font-medium text-slate-900">
                              {acct.loginId}
                            </div>
                            <div className="text-xs text-slate-500">
                              {acct.accountType === 'real' ? 'Real Account' : 'Demo Account'} · {acct.currency}
                              {typeof acct.balance === 'number' ? ` · ${acct.balance.toFixed(2)}` : ''}
                            </div>
                          </div>
                          <button
                            type="button"
                            disabled={isActive || switchingId === acct.loginId}
                            onClick={() => handleSwitch(acct.loginId)}
                            className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                              isActive
                                ? 'bg-slate-100 text-slate-500 cursor-default'
                                : 'bg-slate-900 text-white hover:bg-slate-800'
                            }`}
                          >
                            <ArrowRightLeft className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>
                              {isActive
                                ? 'Active'
                                : switchingId === acct.loginId
                                  ? 'Switching...'
                                  : 'Switch'}
                            </span>
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            )}
          </div>

          <div className="mt-6 border-t border-slate-200 pt-4">
            <div className="flex items-center justify-between gap-4">
              <div>
                <div className="text-sm font-medium text-slate-900">Multi-Key Brain Router</div>
                <div className="text-xs text-slate-500">
                  {brainStatus
                    ? `${brainStatus.totalKeys} key slot(s) configured · Providers: ${
                        brainStatus.configuredProviders.join(', ') || 'None'
                      }`
                    : 'Loading router pool...'}
                </div>
              </div>
              <button
                type="button"
                onClick={onVerifyBrain}
                disabled={brainVerifying}
                className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-60 whitespace-nowrap shrink-0"
              >
                {brainVerifying ? 'Testing...' : 'Verify Brain Router'}
              </button>
            </div>
            {brainVerifyOutput && (
              <div className="mt-2 rounded-lg bg-slate-50 border border-slate-200 p-2.5 text-xs font-mono-tabular text-slate-700 break-words">
                {brainVerifyOutput}
              </div>
            )}
          </div>
        </div>
      </section>

      <section className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <div className="rounded-xl border border-slate-200 bg-white p-6">
          <div className="flex items-center justify-between">
            <h2 className="text-base font-semibold text-slate-900">Official Deriv Open NOTOUCH Mirror</h2>
            <span className="text-xs font-mono-tabular text-slate-500">
              {openContracts.length} open
            </span>
          </div>
          {openContracts.length === 0 ? (
            <p className="mt-4 text-sm text-slate-500">
              No active NOTOUCH contracts mirrored on the connected account. Any contract opened on Deriv.com or via the Scanner will stream tick-by-tick here.
            </p>
          ) : (
            <div className="mt-4 overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-200 text-slate-500">
                    <th className="py-2 pr-3 font-medium">Contract</th>
                    <th className="py-2 pr-3 font-medium">Barrier</th>
                    <th className="py-2 pr-3 font-medium text-right">Spot</th>
                    <th className="py-2 pr-3 font-medium text-right">P&L</th>
                    <th className="py-2 font-medium text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {openContracts.map((c) => (
                    <tr key={c.contractId}>
                      <td className="py-2.5 pr-3 font-mono-tabular text-slate-900">
                        {c.symbol} · #{c.contractId}
                      </td>
                      <td className="py-2.5 pr-3 font-mono-tabular text-slate-700">{c.barrier}</td>
                      <td className="py-2.5 pr-3 font-mono-tabular text-right text-slate-900">
                        {c.currentSpot.toFixed(4)}
                      </td>
                      <td
                        className={`py-2.5 pr-3 font-mono-tabular text-right font-medium ${
                          c.profit >= 0 ? 'text-emerald-700' : 'text-red-700'
                        }`}
                      >
                        {c.profit >= 0 ? '+' : ''}
                        {c.profit.toFixed(2)}
                      </td>
                      <td className="py-2.5 text-right">
                        {c.isValidToSell && !c.isSold ? (
                          <button
                            type="button"
                            disabled={sellingContractId === c.contractId}
                            onClick={() => handleSell(c.contractId)}
                            className="rounded border border-slate-300 px-2.5 py-1 text-xs font-medium text-slate-800 hover:bg-slate-50"
                          >
                            {sellingContractId === c.contractId ? 'Selling...' : 'Sell Early'}
                          </button>
                        ) : (
                          <span className="text-slate-400">{c.status}</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-6">
          <div className="flex items-center justify-between">
            <h2 className="text-base font-semibold text-slate-900">Live Deriv Transaction Stream</h2>
            <span className="text-xs font-mono-tabular text-slate-500">
              {recentTransactions.length} events
            </span>
          </div>
          {recentTransactions.length === 0 ? (
            <p className="mt-4 text-sm text-slate-500">
              Real-time buy, sell, and deposit/withdrawal events from Deriv (<span className="font-mono-tabular">transaction: subscribe</span>) will appear here automatically.
            </p>
          ) : (
            <div className="mt-4 overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-200 text-slate-500">
                    <th className="py-2 pr-3 font-medium">Action</th>
                    <th className="py-2 pr-3 font-medium">Symbol</th>
                    <th className="py-2 pr-3 font-medium text-right">Amount</th>
                    <th className="py-2 font-medium text-right">Balance After</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {recentTransactions.slice(0, 8).map((tx) => (
                    <tr key={tx.transactionId}>
                      <td className="py-2.5 pr-3 font-medium uppercase text-slate-800">{tx.action}</td>
                      <td className="py-2.5 pr-3 font-mono-tabular text-slate-600">
                        {tx.symbol || '--'}
                      </td>
                      <td
                        className={`py-2.5 pr-3 font-mono-tabular text-right ${
                          tx.amount >= 0 ? 'text-emerald-700' : 'text-slate-900'
                        }`}
                      >
                        {tx.amount >= 0 ? '+' : ''}
                        {tx.amount.toFixed(2)}
                      </td>
                      <td className="py-2.5 font-mono-tabular text-right text-slate-900">
                        {tx.balanceAfter.toFixed(2)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>
    </div>
  );
};
