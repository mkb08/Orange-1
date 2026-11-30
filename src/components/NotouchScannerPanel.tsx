import React, { useEffect, useState } from 'react';
import { RefreshCw, ShieldAlert } from 'lucide-react';
import type { DerivSymbolItem, NotouchProposalItem } from '../types/deriv';
import { DerivBrowserWsBridge } from '../utils/derivBrowserWs';

interface NotouchScannerPanelProps {
  sessionId: string | null;
  authorized: boolean;
  appId?: string;
  browserBridge?: DerivBrowserWsBridge | null;
  onBuyProposal: (proposalId: string, maxPrice: number) => Promise<void>;
}

const DEFAULT_SYMBOLS = ['R_100', 'R_75', 'R_50', 'R_25', 'R_10', '1HZ100V', '1HZ75V', '1HZ50V'];
const OPERATOR_STAKE_STORAGE_KEY = 'notouch_operator_fixed_stake_usd';

export const NotouchScannerPanel: React.FC<NotouchScannerPanelProps> = ({
  sessionId,
  authorized,
  appId,
  browserBridge,
  onBuyProposal,
}) => {
  const [symbols, setSymbols] = useState<DerivSymbolItem[]>([]);
  const [selectedSymbol, setSelectedSymbol] = useState('R_100');
  const [duration, setDuration] = useState('3');
  const [durationUnit, setDurationUnit] = useState<'m' | 's' | 't'>('m');
  const [stake, setStake] = useState(() => {
    try {
      const saved = window.localStorage.getItem(OPERATOR_STAKE_STORAGE_KEY);
      if (saved && Number.isFinite(Number(saved)) && Number(saved) >= 0.35) {
        return String(Math.round(Number(saved) * 100) / 100);
      }
    } catch {
      // ignore storage error
    }
    return '10';
  });

  const [loading, setLoading] = useState(false);
  const [proposals, setProposals] = useState<NotouchProposalItem[]>([]);
  const [scanNote, setScanNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [latencyMs, setLatencyMs] = useState<number | null>(null);
  const [buyingId, setBuyingId] = useState<string | null>(null);
  const [buyFeedback, setBuyFeedback] = useState<string | null>(null);

  useEffect(() => {
    const headers: Record<string, string> = {};
    if (sessionId) headers.Authorization = `Bearer ${sessionId}`;
    fetch('/api/deriv/notouch/symbols', { headers })
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error('Failed to load active symbols'))))
      .then(async (data) => {
        if (Array.isArray(data.symbols) && data.symbols.length > 0) {
          setSymbols(data.symbols);
        } else if (data.reachable === false && browserBridge) {
          const direct = await browserBridge.getActiveSymbols().catch(() => []);
          if (direct.length > 0) setSymbols(direct);
        }
      })
      .catch(() => {
        // Keep curated Volatility Index symbol defaults if offline
      });
  }, [browserBridge, sessionId]);

  const runScan = async () => {
    setLoading(true);
    setError(null);
    setScanNote(null);
    setBuyFeedback(null);
    try {
      const headers: Record<string, string> = {};
      if (sessionId) headers.Authorization = `Bearer ${sessionId}`;
      const params = new URLSearchParams({
        symbol: selectedSymbol,
        duration,
        durationUnit,
        amount: stake,
      });
      const res = await fetch(`/api/deriv/notouch/scan?${params.toString()}`, { headers });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Failed to scan NOTOUCH contracts.');
      }
      if (data.reachable === false) {
        // Fallback to Browser-Direct Deriv WS when server container egress hits Cloudflare 520
        const directClient = browserBridge || new DerivBrowserWsBridge(appId || '1089');
        try {
          const directRes = await directClient.scanNotouchProposals({
            symbol: selectedSymbol,
            duration: Math.max(1, Number.parseInt(duration, 10) || 3),
            durationUnit,
            amount: Math.max(1, Number(stake) || 10),
          });
          setProposals(directRes.proposals);
          setScanNote(directRes.note);
          setLatencyMs(directRes.latencyMs);
          if (!browserBridge) directClient.close();
          return;
        } catch (bridgeErr) {
          if (!browserBridge) directClient.close();
          setError(bridgeErr instanceof Error ? bridgeErr.message : data.error || 'Deriv WebSocket unreachable.');
          setProposals([]);
        }
      } else {
        setProposals(Array.isArray(data.proposals) ? data.proposals : []);
        setScanNote(data.note || null);
      }
      setLatencyMs(typeof data.latencyMs === 'number' ? data.latencyMs : null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to reach Deriv WebSocket scanner.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void runScan();
  }, []);

  const handleBuy = async (item: NotouchProposalItem) => {
    setBuyingId(item.id);
    setBuyFeedback(null);
    setError(null);
    try {
      await onBuyProposal(item.id, item.askPrice);
      setBuyFeedback(`Executed NOTOUCH buy for ${item.symbol} (${item.barrier}) at ${item.askPrice.toFixed(2)}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Trade execution failed.');
    } finally {
      setBuyingId(null);
    }
  };

  const symbolOptions =
    symbols.length > 0
      ? symbols
      : DEFAULT_SYMBOLS.map((s) => ({
          symbol: s,
          displayName: s,
          market: 'synthetic_index',
          marketDisplayName: 'Derived',
          submarket: 'random_index',
          submarketDisplayName: 'Continuous Indices',
          pip: 0.01,
          exchangeIsOpen: true,
        }));

  return (
    <div className="space-y-6">
      <section className="rounded-xl border border-slate-200 bg-white p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <div className="flex items-center gap-2 text-xs text-slate-500">
              <span>Live Deriv API v3 Scanner</span>
              <span aria-hidden="true">·</span>
              <span>Last-3-Minutes Contract Probe</span>
              {latencyMs !== null && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono-tabular">WS RTT {latencyMs} ms</span>
                </>
              )}
            </div>
            <h2 className="mt-1 text-xl font-bold text-slate-900">
              Concurrent NOTOUCH Barrier & Proposal Surface
            </h2>
          </div>

          <button
            type="button"
            onClick={runScan}
            disabled={loading}
            className="inline-flex items-center gap-2 rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800 disabled:opacity-60 whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
            <span>{loading ? 'Scanning Proposals...' : 'Scan Live Proposals'}</span>
          </button>
        </div>

        <div className="mt-5 grid grid-cols-1 gap-4 sm:grid-cols-4">
          <div>
            <label htmlFor="scan-symbol" className="block text-xs font-medium text-slate-700">
              Deriv Symbol
            </label>
            <select
              id="scan-symbol"
              value={selectedSymbol}
              onChange={(e) => setSelectedSymbol(e.target.value)}
              className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
            >
              {symbolOptions.map((s) => (
                <option key={s.symbol} value={s.symbol}>
                  {s.displayName} ({s.symbol})
                </option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor="scan-duration" className="block text-xs font-medium text-slate-700">
              Remaining Duration
            </label>
            <input
              id="scan-duration"
              type="number"
              min={1}
              max={180}
              value={duration}
              onChange={(e) => setDuration(e.target.value)}
              className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-mono-tabular text-slate-900"
            />
          </div>

          <div>
            <label htmlFor="scan-unit" className="block text-xs font-medium text-slate-700">
              Duration Unit
            </label>
            <select
              id="scan-unit"
              value={durationUnit}
              onChange={(e) => setDurationUnit(e.target.value as 'm' | 's' | 't')}
              className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
            >
              <option value="m">Minutes (m) — Last 3m</option>
              <option value="s">Seconds (s)</option>
              <option value="t">Ticks (t)</option>
            </select>
          </div>

          <div>
            <label htmlFor="scan-stake" className="block text-xs font-medium text-slate-700">
              Stake Amount
            </label>
            <input
              id="scan-stake"
              type="number"
              min={1}
              max={1000}
              value={stake}
              onChange={(e) => setStake(e.target.value)}
              className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-mono-tabular text-slate-900"
            />
          </div>
        </div>

        {error && (
          <div role="alert" className="mt-4 flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-800">
            <ShieldAlert className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
            <span>{error}</span>
          </div>
        )}

        {scanNote && (
          <div className="mt-4 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
            {scanNote}
          </div>
        )}

        {buyFeedback && (
          <div className="mt-4 rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-xs text-emerald-900">
            {buyFeedback}
          </div>
        )}

        <div className="mt-6 overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-slate-500">
                <th className="py-2.5 pr-4 font-medium">Barrier Offset</th>
                <th className="py-2.5 pr-4 font-medium text-right">Live Spot</th>
                <th className="py-2.5 pr-4 font-medium text-right">Ask Stake</th>
                <th className="py-2.5 pr-4 font-medium text-right">Payout</th>
                <th className="py-2.5 pr-4 font-medium text-right">Yield %</th>
                <th className="py-2.5 pr-4 font-medium text-right">Break-Even P(NoTouch)</th>
                <th className="py-2.5 pr-4 font-medium text-right">FPT Est. P(Survival)</th>
                <th className="py-2.5 pr-4 font-medium text-right">Est. EV</th>
                <th className="py-2.5 font-medium text-right">Execution</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loading && proposals.length === 0 ? (
                <tr>
                  <td colSpan={9} className="py-6 text-center text-slate-500">
                    Streaming live contracts_for & concurrent NOTOUCH proposals from Deriv...
                  </td>
                </tr>
              ) : proposals.length === 0 ? (
                <tr>
                  <td colSpan={9} className="py-6 text-center text-slate-500">
                    No active proposals returned for the selected parameters. Adjust symbol or duration and scan again.
                  </td>
                </tr>
              ) : (
                proposals.map((p) => (
                  <tr key={p.id} className="hover:bg-slate-50/70">
                    <td className="py-3 pr-4 font-mono-tabular font-semibold text-slate-900">
                      {p.barrier}
                    </td>
                    <td className="py-3 pr-4 font-mono-tabular text-right text-slate-700">
                      {p.spot.toFixed(4)}
                    </td>
                    <td className="py-3 pr-4 font-mono-tabular text-right text-slate-900">
                      {p.askPrice.toFixed(2)}
                    </td>
                    <td className="py-3 pr-4 font-mono-tabular text-right text-slate-900">
                      {p.payout.toFixed(2)}
                    </td>
                    <td className="py-3 pr-4 font-mono-tabular text-right text-blue-700 font-medium">
                      {(p.yieldRatio * 100).toFixed(1)}%
                    </td>
                    <td className="py-3 pr-4 font-mono-tabular text-right text-slate-700">
                      {(p.impliedNoTouchBreakEvenProb * 100).toFixed(1)}%
                    </td>
                    <td className="py-3 pr-4 font-mono-tabular text-right text-slate-900">
                      {(p.fptSurvivalProb * 100).toFixed(1)}%
                    </td>
                    <td
                      className={`py-3 pr-4 font-mono-tabular text-right font-medium ${
                        p.expectedValue >= 0 ? 'text-emerald-700' : 'text-red-700'
                      }`}
                    >
                      {p.expectedValue >= 0 ? '+' : ''}
                      {p.expectedValue.toFixed(2)}
                    </td>
                    <td className="py-3 text-right">
                      <button
                        type="button"
                        disabled={!authorized || buyingId === p.id}
                        onClick={() => handleBuy(p)}
                        className="rounded-md bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800 disabled:bg-slate-200 disabled:text-slate-500 whitespace-nowrap"
                      >
                        {buyingId === p.id ? 'Buying...' : authorized ? 'Buy NOTOUCH' : 'Sign in to Buy'}
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
};
