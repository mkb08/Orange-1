import React, { useCallback, useEffect, useRef, useState } from 'react';
import { getRealtimeWsBase, sameOriginWsBase } from '../utils/realtimeUrl';
import { FastForward, Lock, Pause, Play, ShieldAlert, SkipForward, TrendingUp } from 'lucide-react';
import { WarRoomHeatmap, type HeatmapCellItem } from './WarRoomHeatmap';

const OPERATOR_STAKE_STORAGE_KEY = 'notouch_operator_fixed_stake_usd';

interface WarRoomMessageItem {
  id: string;
  timestamp: number;
  windowId: number;
  elapsedSec: number;
  speaker: string;
  category: 'CHRONOMETRY' | 'RECON' | 'DEBATE' | 'EXECUTION' | 'GUARDIAN' | 'AUTOPSY';
  severity: 'info' | 'positive' | 'warning' | 'alert';
  text: string;
}

interface WarRoomPositionItem {
  contractId: number;
  windowId: number;
  symbol: string;
  mode: 'PAPER_SANDBOX' | 'LIVE_DERIV';
  cellKey: string;
  direction: 'UPPER' | 'LOWER';
  barrierOffset: string;
  barrierPrice: number;
  entryElapsedSec: number;
  durationSec: number;
  expirySecInWindow: number;
  stakeUsd: number;
  payoutUsd: number;
  entrySpot: number;
  currentSpot: number;
  bidPrice: number;
  maeDistance: number;
  status: 'OPEN' | 'WON' | 'LOST' | 'EARLY_SELL_PROFIT' | 'EARLY_SELL_RESCUE';
  pnlUsd: number;
  /** DERIV_IMPORT = contract adopted/imported from Deriv's own record (not opened by the council). */
  source?: 'WARROOM' | 'DERIV_IMPORT';
  /** Deriv epoch expiry (seconds) for LIVE_DERIV contracts. */
  dateExpiry?: number;
  lastGuardianDecision?: {
    action: string;
    reason: string;
    proximityRatio: number;
    resaleCaptureRatio: number;
    liveFptSurvival: number;
  };
}

interface WarRoomStatePayload {
  running: boolean;
  symbol: string;
  scenario: 'theta_compression' | 'post_sweep_exhaustion' | 'unilateral_drift_up' | 'vol_expansion_spike';
  executionMode: 'PAPER_SANDBOX' | 'LIVE_DERIV';
  useLlm: boolean;
  fixedStakeUsd?: number;
  stakeLockedByOperator?: boolean;
  clock: {
    windowId: number;
    elapsedSec: number;
    remainingSec: number;
    phase: string;
    sniperGateOpen: boolean;
    progressPct: number;
  };
  metrics: {
    currentSpot: number;
    reconLow: number;
    reconHigh: number;
    volCompressionRatio: number;
    hurstExponent: number;
  } | null;
  activePosition: WarRoomPositionItem | null;
  closedPositions: WarRoomPositionItem[];
  lastConsensus: {
    verdict: string;
    weightedSurvivalProb: number;
    approveCount: number;
    vetoCount: number;
    candidateCellKey: string | null;
  } | null;
  lastAutopsy: {
    lesson: {
      windowId: number;
      counterfactualCells: number;
      counterfactualWinRate: number;
      bestEntrySec: number;
      summaryText: string;
    };
  } | null;
  heatmapCells: HeatmapCellItem[];
  messages: WarRoomMessageItem[];
  learningSummary: {
    windowsProcessed: number;
    ftrlUpdates: number;
    evolvedPolicy: {
      takeProfitResalePct: number;
      rescueProximityRatio: number;
      generation: number;
    };
    agentWeights: number[];
    agentBrierEma: number[];
    totalTrades: number;
    totalCounterfactuals: number;
  };
  cumulativePnlUsd: number;
  winsCount: number;
  lossesCount: number;
  earlyProfitSaves: number;
  earlyRescueSaves: number;
}

interface Phase4WarRoomPanelProps {
  sessionId: string | null;
  authorized: boolean;
}

export const Phase4WarRoomPanel: React.FC<Phase4WarRoomPanelProps> = ({
  sessionId,
  authorized,
}) => {
  const [state, setState] = useState<WarRoomStatePayload | null>(null);
  const [symbol, setSymbol] = useState('R_100');
  const [scenario, setScenario] = useState<WarRoomStatePayload['scenario']>('theta_compression');
  const [executionMode, setExecutionMode] = useState<'PAPER_SANDBOX' | 'LIVE_DERIV'>('PAPER_SANDBOX');
  const [useLlm, setUseLlm] = useState(false);
  const [fixedStakeInput, setFixedStakeInput] = useState<string>(() => {
    try {
      const saved = window.localStorage.getItem(OPERATOR_STAKE_STORAGE_KEY);
      if (saved && Number.isFinite(Number(saved)) && Number(saved) >= 0.35) {
        return String(Math.round(Number(saved) * 100) / 100);
      }
    } catch {
      // ignore storage failure
    }
    return '10';
  });
  const [lockedStakeUsd, setLockedStakeUsd] = useState<number>(() => {
    try {
      const saved = window.localStorage.getItem(OPERATOR_STAKE_STORAGE_KEY);
      if (saved && Number.isFinite(Number(saved)) && Number(saved) >= 0.35) {
        return Math.round(Number(saved) * 100) / 100;
      }
    } catch {
      // ignore storage failure
    }
    return 10;
  });
  const [savingStake, setSavingStake] = useState(false);
  const [stakeSavedMsg, setStakeSavedMsg] = useState<string | null>(null);
  const [streamFilter, setStreamFilter] = useState<'ALL' | 'TRADES' | 'AUTOPSY'>('ALL');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [wsSupported, setWsSupported] = useState(true);
  // War Room WebSocket base reported by the backend (`/api/health`, see utils/realtimeUrl.ts). Behind the
  // Vercel -> Render proxy the page origin cannot serve WebSockets, so the feed is opened on the Render
  // host directly; null = same origin as the page (local dev / single host); undefined = not resolved yet.
  const [realtimeUrl, setRealtimeUrl] = useState<string | null | undefined>(undefined);

  const wsRef = useRef<WebSocket | null>(null);
  const steppingRef = useRef(false);

  const loadState = useCallback(async () => {
    try {
      const [stateRes, stakeRes] = await Promise.all([
        fetch('/api/phase4/warroom/state'),
        fetch('/api/config/stake'),
      ]);
      let serverStake: number | null = null;
      if (stakeRes.ok) {
        const stakeData = await stakeRes.json();
        if (typeof stakeData.fixedStakeUsd === 'number' && Number.isFinite(stakeData.fixedStakeUsd)) {
          serverStake = stakeData.fixedStakeUsd;
        }
      }
      if (stateRes.ok) {
        const snap = (await stateRes.json()) as WarRoomStatePayload;
        setState(snap);
        setSymbol(snap.symbol);
        setScenario(snap.scenario);
        setExecutionMode(snap.executionMode);
        setUseLlm(snap.useLlm);
        if (typeof snap.fixedStakeUsd === 'number' && Number.isFinite(snap.fixedStakeUsd)) {
          serverStake = snap.fixedStakeUsd;
        }
      }

      // If operator saved a custom Fixed Stake locally, re-sync it to the server (handles serverless cold starts)
      let localSaved: number | null = null;
      try {
        const rawLocal = window.localStorage.getItem(OPERATOR_STAKE_STORAGE_KEY);
        if (rawLocal !== null && rawLocal.trim() !== '') {
          const parsed = Number(rawLocal);
          if (Number.isFinite(parsed) && parsed >= 0.35 && parsed <= 100000) {
            localSaved = Math.round(parsed * 100) / 100;
          }
        }
      } catch {
        // ignore storage errors
      }

      if (localSaved !== null && serverStake !== null && Math.abs(localSaved - serverStake) > 0.001) {
        const syncRes = await fetch('/api/config/stake', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ fixedStakeUsd: localSaved }),
        });
        if (syncRes.ok) {
          const synced = await syncRes.json();
          setLockedStakeUsd(synced.fixedStakeUsd);
          setFixedStakeInput(String(synced.fixedStakeUsd));
          if (synced.warRoomState) setState(synced.warRoomState);
          return;
        }
      }

      if (serverStake !== null) {
        setLockedStakeUsd(serverStake);
        setFixedStakeInput(String(serverStake));
      }
    } catch {
      // Ignore transient load error
    }
  }, []);

  const saveOperatorFixedStake = async () => {
    setError(null);
    setStakeSavedMsg(null);
    const parsed = Number(fixedStakeInput.trim());
    if (!Number.isFinite(parsed) || parsed < 0.35 || parsed > 100000) {
      setError('Fixed Stake must be a valid USD amount between $0.35 and $100,000.');
      return;
    }
    const normalized = Math.round(parsed * 100) / 100;
    setSavingStake(true);
    try {
      const res = await fetch('/api/config/stake', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fixedStakeUsd: normalized }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to lock fixed stake.');
      setLockedStakeUsd(data.fixedStakeUsd);
      setFixedStakeInput(String(data.fixedStakeUsd));
      if (data.warRoomState) setState(data.warRoomState);
      try {
        window.localStorage.setItem(OPERATOR_STAKE_STORAGE_KEY, String(data.fixedStakeUsd));
      } catch {
        // ignore storage failure
      }
      setStakeSavedMsg(`Locked at $${Number(data.fixedStakeUsd).toFixed(2)} — AI agents cannot alter or bypass.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save fixed stake.');
    } finally {
      setSavingStake(false);
    }
  };

  useEffect(() => {
    void loadState();
  }, [loadState]);

  // Resolve where the real-time feed lives before opening the socket (one /api/health request;
  // a failed socket falls back to the HTTP step loop below exactly as before).
  useEffect(() => {
    let cancelled = false;
    void getRealtimeWsBase().then((base) => {
      if (!cancelled) setRealtimeUrl(base);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (realtimeUrl === undefined) return;

    let closed = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let failedWithoutOpen = 0;

    const connectWs = () => {
      if (closed) return;
      const wsUrl = `${realtimeUrl ?? sameOriginWsBase()}/ws?channel=warroom`;
      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;
      let opened = false;

      ws.onopen = () => {
        opened = true;
        failedWithoutOpen = 0;
        setWsSupported(true);
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data);
          if (msg.event === 'warroom:state' && msg.data) {
            setState(msg.data);
            if (typeof msg.data.fixedStakeUsd === 'number' && Number.isFinite(msg.data.fixedStakeUsd)) {
              setLockedStakeUsd(msg.data.fixedStakeUsd);
            }
          } else if (msg.event === 'warroom:message' && msg.data) {
            setState((prev) =>
              prev
                ? {
                    ...prev,
                    messages: [msg.data, ...prev.messages.filter((m) => m.id !== msg.data.id)].slice(0, 60),
                  }
                : prev,
            );
          }
        } catch {
          // Ignore malformed WS message
        }
      };

      ws.onclose = () => {
        if (closed) return;
        if (!opened) {
          failedWithoutOpen += 1;
          if (failedWithoutOpen >= 2) {
            // Serverless deployment (e.g. Vercel): switch cleanly to HTTP stepping/polling
            setWsSupported(false);
            return;
          }
        }
        reconnectTimer = setTimeout(connectWs, 2000);
      };
    };

    connectWs();

    return () => {
      closed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
    };
  }, [realtimeUrl]);

  // Serverless HTTP step loop fallback when inbound /ws is unavailable (e.g. Vercel)
  useEffect(() => {
    if (wsSupported || !state?.running) return;
    const timer = window.setInterval(async () => {
      if (steppingRef.current) return;
      steppingRef.current = true;
      try {
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (sessionId) headers.Authorization = `Bearer ${sessionId}`;
        const res = await fetch('/api/phase4/warroom/step', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            symbol,
            scenario,
            executionMode,
            useLlm,
            fixedStakeUsd: lockedStakeUsd,
            deltaSec: 15,
          }),
        });
        const data = await res.json();
        if (res.ok) {
          setState(data);
        } else if (data?.error) {
          setError(data.error);
        }
      } catch {
        // Ignore transient network blip
      } finally {
        steppingRef.current = false;
      }
    }, 2500);
    return () => window.clearInterval(timer);
  }, [wsSupported, state?.running, sessionId, symbol, scenario, executionMode, useLlm, lockedStakeUsd]);

  const callAction = async (endpoint: string, body?: Record<string, unknown>) => {
    setBusy(true);
    setError(null);
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (sessionId) headers.Authorization = `Bearer ${sessionId}`;
      const res = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body ?? {}),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'War Room action failed.');
      setState(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'War Room request error.');
    } finally {
      setBusy(false);
    }
  };

  const filteredMessages = (state?.messages ?? []).filter((m) => {
    if (streamFilter === 'TRADES') {
      return m.category === 'EXECUTION' || m.category === 'GUARDIAN' || m.category === 'DEBATE';
    }
    if (streamFilter === 'AUTOPSY') {
      return m.category === 'AUTOPSY';
    }
    return true;
  });

  const sortedAgentRanks = (state?.learningSummary.agentWeights ?? [])
    .map((weight, idx) => ({
      agentId: idx + 1,
      weight,
      brier: state?.learningSummary.agentBrierEma[idx] ?? 0.15,
    }))
    .sort((a, b) => b.weight - a.weight)
    .slice(0, 6);

  return (
    <div className="space-y-6">
      <section className="rounded-xl border border-slate-200 bg-white p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500">
              <span>Phase 4 Autonomous Operations</span>
              <span aria-hidden="true">·</span>
              <span>{state?.running ? 'Live Council Running' : 'Council Standby'}</span>
              <span aria-hidden="true">·</span>
              <span>{authorized && executionMode === 'LIVE_DERIV' ? 'Live Deriv Mirrored' : 'Paper / Sandbox Stream'}</span>
              <span aria-hidden="true">·</span>
              <span className="inline-flex items-center gap-1 font-medium text-emerald-700 font-mono-tabular">
                <Lock className="h-3 w-3" aria-hidden="true" />
                <span>Fixed Stake ${lockedStakeUsd.toFixed(2)} LOCKED</span>
              </span>
            </div>
            <h2 className="mt-1 text-xl font-bold text-slate-900">
              Live 20-Agent War Room & Agent 16 Active Guardian
            </h2>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {state?.running ? (
              <button
                type="button"
                onClick={() => callAction('/api/phase4/warroom/stop')}
                disabled={busy}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-medium text-slate-900 hover:bg-slate-50 disabled:opacity-60 whitespace-nowrap"
              >
                <Pause className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Pause Council</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={() =>
                  callAction('/api/phase4/warroom/start', {
                    symbol,
                    scenario,
                    executionMode,
                    useLlm,
                    fixedStakeUsd: lockedStakeUsd,
                  })
                }
                disabled={busy}
                className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-60 whitespace-nowrap"
              >
                <Play className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Start Live Council</span>
              </button>
            )}

            <button
              type="button"
              onClick={() =>
                callAction('/api/phase4/warroom/step', {
                  symbol,
                  scenario,
                  executionMode,
                  useLlm,
                  fixedStakeUsd: lockedStakeUsd,
                  deltaSec: 20,
                })
              }
              disabled={busy}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-60 whitespace-nowrap"
            >
              <SkipForward className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Step +20s</span>
            </button>

            <button
              type="button"
              onClick={() =>
                callAction('/api/phase4/warroom/simulate-cycle', {
                  symbol,
                  scenario,
                  executionMode,
                  useLlm,
                  fixedStakeUsd: lockedStakeUsd,
                })
              }
              disabled={busy}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-900 hover:bg-slate-50 disabled:opacity-60 whitespace-nowrap"
            >
              <FastForward className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{busy ? 'Running Cycle...' : 'Simulate Full 5-Min Cycle'}</span>
            </button>
          </div>
        </div>

        <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-4">
          <div>
            <label htmlFor="wr-symbol" className="block text-xs font-medium text-slate-700">
              Symbol
            </label>
            <select
              id="wr-symbol"
              value={symbol}
              onChange={(e) => setSymbol(e.target.value)}
              className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
            >
              <option value="R_100">Volatility 100 (R_100)</option>
              <option value="R_75">Volatility 75 (R_75)</option>
              <option value="1HZ100V">Volatility 100 1s (1HZ100V)</option>
              <option value="R_50">Volatility 50 (R_50)</option>
            </select>
          </div>

          <div>
            <label htmlFor="wr-scenario" className="block text-xs font-medium text-slate-700">
              Market Regime
            </label>
            <select
              id="wr-scenario"
              value={scenario}
              onChange={(e) => setScenario(e.target.value as WarRoomStatePayload['scenario'])}
              className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
            >
              <option value="theta_compression">Theta Crush & Vol Compression</option>
              <option value="post_sweep_exhaustion">Post-Sweep Exhaustion Reversal</option>
              <option value="unilateral_drift_up">Unilateral Drift-Away Trend</option>
              <option value="vol_expansion_spike">Volatility Expansion Spike (Veto Test)</option>
            </select>
          </div>

          <div>
            <label htmlFor="wr-mode" className="block text-xs font-medium text-slate-700">
              Execution Mode
            </label>
            <select
              id="wr-mode"
              value={executionMode}
              onChange={(e) => setExecutionMode(e.target.value as 'PAPER_SANDBOX' | 'LIVE_DERIV')}
              className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
            >
              <option value="PAPER_SANDBOX">Paper / Shadow Sandbox</option>
              <option value="LIVE_DERIV">Live Deriv OAuth Mirror</option>
            </select>
          </div>

          <div className="flex items-end pb-2 text-xs text-slate-700">
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={useLlm}
                onChange={(e) => setUseLlm(e.target.checked)}
                className="rounded border-slate-300"
              />
              <span>Enable Agent 20 LLM Synthesis</span>
            </label>
          </div>
        </div>

        <div className="mt-4 rounded-lg border border-emerald-200 bg-emerald-50/50 p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-emerald-900">
                <Lock className="h-3.5 w-3.5 text-emerald-700" aria-hidden="true" />
                <span>Operator Fixed Stake Lock (Hard-Enforced)</span>
                <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[11px] font-medium text-emerald-800">
                  AI Cannot Change or Bypass
                </span>
              </div>
              <p className="mt-0.5 text-xs text-slate-600">
                Every autonomous trade (Paper Sandbox &amp; Live Deriv) strictly uses this exact fixed stake. Kelly sizing, Agent 15/20, LLMs, and CHIMERA-NT are blocked from altering it.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <label htmlFor="wr-fixed-stake" className="sr-only">
                Fixed Stake (USD)
              </label>
              <div className="relative flex items-center">
                <span className="pointer-events-none absolute left-3 text-xs font-semibold text-slate-500">$</span>
                <input
                  id="wr-fixed-stake"
                  type="number"
                  min={0.35}
                  max={100000}
                  step={0.5}
                  value={fixedStakeInput}
                  onChange={(e) => {
                    setFixedStakeInput(e.target.value);
                    setStakeSavedMsg(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void saveOperatorFixedStake();
                    }
                  }}
                  className="w-32 rounded-lg border border-emerald-300 bg-white pl-7 pr-3 py-1.5 text-sm font-mono-tabular font-semibold text-slate-900 focus:border-emerald-600 focus:outline-none"
                />
              </div>
              <button
                type="button"
                onClick={() => void saveOperatorFixedStake()}
                disabled={savingStake}
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-700 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-800 disabled:opacity-60 whitespace-nowrap"
              >
                <Lock className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{savingStake ? 'Locking...' : 'Lock Fixed Stake'}</span>
              </button>
            </div>
          </div>

          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="font-mono-tabular text-emerald-900">
              Active Locked Stake: <strong>${lockedStakeUsd.toFixed(2)} USD</strong> (min $0.35 · max $100,000)
            </span>
            {stakeSavedMsg && (
              <span className="font-medium text-emerald-800">{stakeSavedMsg}</span>
            )}
          </div>
        </div>

        {error && (
          <div role="alert" className="mt-4 rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-800">
            {error}
          </div>
        )}

        {state && (
          <>
            <div className="mt-5">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-mono-tabular text-slate-600 mb-1.5">
                <span>
                  Window {state.clock.windowId} · {state.clock.phase} (t={state.clock.elapsedSec}s / 300s)
                </span>
                <span className={state.clock.sniperGateOpen ? 'font-semibold text-emerald-700' : 'font-semibold text-amber-700'}>
                  {state.clock.sniperGateOpen ? 'LAST-3-MIN SNIPER GATE OPEN' : 'MIN 0-2 RECONNAISSANCE / SETTLING'}
                </span>
              </div>
              <div className="h-2.5 w-full overflow-hidden rounded-full bg-slate-100 flex">
                <div
                  className="bg-amber-500 transition-all duration-200"
                  style={{ width: `${Math.min(40, state.clock.progressPct)}%` }}
                />
                <div
                  className="bg-emerald-600 transition-all duration-200"
                  style={{ width: `${Math.max(0, state.clock.progressPct - 40)}%` }}
                />
              </div>
            </div>

            <div className="mt-5 grid grid-cols-2 gap-4 rounded-lg border border-slate-200 bg-slate-50 p-4 text-xs sm:grid-cols-6 font-mono-tabular">
              <div>
                <div className="text-slate-500">Live Spot</div>
                <div className="mt-0.5 text-sm font-semibold text-slate-900">
                  {state.metrics ? state.metrics.currentSpot.toFixed(3) : '--'}
                </div>
              </div>
              <div>
                <div className="text-slate-500">Vol Ratio</div>
                <div className="mt-0.5 text-sm font-semibold text-slate-900">
                  {state.metrics ? `${state.metrics.volCompressionRatio.toFixed(2)}x` : '--'}
                </div>
              </div>
              <div>
                <div className="text-slate-500">Syndicate P&L</div>
                <div
                  className={`mt-0.5 text-sm font-semibold ${
                    state.cumulativePnlUsd >= 0 ? 'text-emerald-700' : 'text-red-700'
                  }`}
                >
                  {state.cumulativePnlUsd >= 0 ? '+' : ''}${state.cumulativePnlUsd.toFixed(2)}
                </div>
              </div>
              <div>
                <div className="text-slate-500">Record (W / L)</div>
                <div className="mt-0.5 text-sm font-semibold text-slate-900">
                  {state.winsCount} / {state.lossesCount}
                </div>
              </div>
              <div>
                <div className="text-slate-500">Agent 16 Saves</div>
                <div className="mt-0.5 text-sm font-semibold text-slate-900">
                  {state.earlyProfitSaves} TP · {state.earlyRescueSaves} Rescue
                </div>
              </div>
              <div>
                <div className="text-slate-500">CHIMERA Windows</div>
                <div className="mt-0.5 text-sm font-semibold text-slate-900">
                  {state.learningSummary.windowsProcessed} ({state.learningSummary.ftrlUpdates} FTRL)
                </div>
              </div>
            </div>
          </>
        )}
      </section>

      <WarRoomHeatmap cells={state?.heatmapCells ?? []} />

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        <section className="lg:col-span-6 rounded-xl border border-slate-200 bg-white p-6">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="text-xs text-slate-500">Real-Time WebSocket Council Feed</div>
              <h3 className="mt-0.5 text-base font-semibold text-slate-900">
                20-Agent War Room Stream
              </h3>
            </div>
            <div className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-1 text-xs">
              {(['ALL', 'TRADES', 'AUTOPSY'] as const).map((f) => (
                <button
                  key={f}
                  type="button"
                  onClick={() => setStreamFilter(f)}
                  className={`rounded-md px-2.5 py-1 font-medium whitespace-nowrap ${
                    streamFilter === f ? 'bg-slate-900 text-white' : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {f === 'ALL' ? 'All' : f === 'TRADES' ? 'Debate & Trades' : 'Autopsy'}
                </button>
              ))}
            </div>
          </div>

          {filteredMessages.length === 0 ? (
            <p className="mt-4 text-sm text-slate-500">
              No War Room broadcasts yet. Click <strong>Start Live Council</strong>, <strong>Step +20s</strong>, or <strong>Simulate Full 5-Min Cycle</strong> above to stream live agent deliberations.
            </p>
          ) : (
            <div className="mt-4 max-h-[420px] space-y-2.5 overflow-y-auto pr-1 text-xs">
              {filteredMessages.map((m) => {
                const borderTone =
                  m.severity === 'positive'
                    ? 'border-emerald-200 bg-emerald-50/40'
                    : m.severity === 'warning' || m.severity === 'alert'
                      ? 'border-red-200 bg-red-50/40'
                      : 'border-slate-200 bg-slate-50';
                return (
                  <div key={m.id} className={`rounded-lg border p-3 ${borderTone}`}>
                    <div className="flex flex-wrap items-center justify-between gap-2 text-slate-500">
                      <span className="font-semibold text-slate-900">{m.speaker}</span>
                      <span className="font-mono-tabular">
                        {m.category} · t={m.elapsedSec}s
                      </span>
                    </div>
                    <p className="mt-1 leading-relaxed text-slate-700">{m.text}</p>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        <div className="lg:col-span-6 space-y-6">
          <section className="rounded-xl border border-slate-200 bg-white p-6">
            <div className="flex items-center gap-2 text-xs text-slate-500">
              <ShieldAlert className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Agent 16 Active Guardian & Trade Ledger</span>
            </div>
            <h3 className="mt-1 text-base font-semibold text-slate-900">
              Active Position & Settled Last-3-Min Trades
            </h3>

            {state?.activePosition ? (
              <div className="mt-4 rounded-lg border border-blue-200 bg-blue-50/40 p-4 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-mono-tabular font-semibold text-slate-900">
                    OPEN #{state.activePosition.contractId} · {state.activePosition.symbol} {state.activePosition.direction} {state.activePosition.barrierOffset}
                  </span>
                  <span
                    className={`font-mono-tabular font-semibold ${
                      state.activePosition.pnlUsd >= 0 ? 'text-emerald-700' : 'text-red-700'
                    }`}
                  >
                    Live P&L: {state.activePosition.pnlUsd >= 0 ? '+' : ''}${state.activePosition.pnlUsd.toFixed(2)}
                  </span>
                </div>
                <div className="mt-2 grid grid-cols-2 gap-2 font-mono-tabular text-slate-700 sm:grid-cols-4">
                  <span>Spot: {state.activePosition.currentSpot.toFixed(2)}</span>
                  <span>Barrier: {state.activePosition.barrierPrice.toFixed(2)}</span>
                  <span>Bid: ${state.activePosition.bidPrice.toFixed(2)}</span>
                  <span>
                    {state.activePosition.mode === 'LIVE_DERIV' && state.activePosition.dateExpiry
                      ? `Deriv expiry: in ${Math.max(0, state.activePosition.dateExpiry - Math.floor(Date.now() / 1000))}s`
                      : `Expiry: t=${state.activePosition.expirySecInWindow}s`}
                  </span>
                </div>
                {state.activePosition.lastGuardianDecision && (
                  <p className="mt-2 text-slate-700">
                    <strong>Agent 16 ({state.activePosition.lastGuardianDecision.action}):</strong>{' '}
                    {state.activePosition.lastGuardianDecision.reason}
                  </p>
                )}
              </div>
            ) : (
              <p className="mt-3 text-xs text-slate-500">
                No contract currently open in this window. Entries trigger only inside the Last-3-Minutes gate (t ≥ 120s) when Agent 20 issues EXECUTE_NOTOUCH.
              </p>
            )}

            {state && state.closedPositions.length > 0 && (
              <div className="mt-4 overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 text-slate-500">
                      <th className="py-1.5 pr-2 font-medium">Contract</th>
                      <th className="py-1.5 pr-2 font-medium">Barrier</th>
                      <th className="py-1.5 pr-2 font-medium">Outcome</th>
                      <th className="py-1.5 font-medium text-right">P&L</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 font-mono-tabular">
                    {state.closedPositions.slice(0, 6).map((p) => (
                      <tr key={p.contractId}>
                        <td className="py-1.5 pr-2 text-slate-900">
                          #{p.contractId} · {p.symbol} (t={p.entryElapsedSec}s)
                          {p.source === 'DERIV_IMPORT' && (
                            <span
                              title="Settled on Deriv outside the council (Scanner / manual / previous process); imported from Deriv's record"
                              className="ml-1.5 rounded bg-slate-100 px-1 py-0.5 text-[10px] font-medium text-slate-600"
                            >
                              Deriv
                            </span>
                          )}
                        </td>
                        <td className="py-1.5 pr-2 text-slate-700">
                          {p.direction} {p.barrierOffset}
                        </td>
                        <td className="py-1.5 pr-2 font-semibold text-slate-800">{p.status}</td>
                        <td
                          className={`py-1.5 text-right font-semibold ${
                            p.pnlUsd >= 0 ? 'text-emerald-700' : 'text-red-700'
                          }`}
                        >
                          {p.pnlUsd >= 0 ? '+' : ''}${p.pnlUsd.toFixed(2)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="rounded-xl border border-slate-200 bg-white p-6">
            <div className="flex items-center gap-2 text-xs text-slate-500">
              <TrendingUp className="h-3.5 w-3.5" aria-hidden="true" />
              <span>CHIMERA-NT Evolution Analytics</span>
            </div>
            <h3 className="mt-1 text-base font-semibold text-slate-900">
              Top Hedge-Weighted Agents & Exit Policy Gen {state?.learningSummary.evolvedPolicy.generation ?? 1}
            </h3>

            {state && (
              <div className="mt-3 space-y-3 text-xs">
                <div className="font-mono-tabular text-slate-700">
                  Evolved Agent 16 Policy: Take-Profit {(state.learningSummary.evolvedPolicy.takeProfitResalePct * 100).toFixed(0)}% · Rescue Proximity {(state.learningSummary.evolvedPolicy.rescueProximityRatio * 100).toFixed(0)}% · Counterfactuals: {state.learningSummary.totalCounterfactuals}
                </div>

                <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                  {sortedAgentRanks.map((a) => (
                    <div
                      key={a.agentId}
                      className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 font-mono-tabular"
                    >
                      <div className="font-semibold text-slate-900">Agent {a.agentId}</div>
                      <div className="text-slate-600">
                        W {(a.weight * 100).toFixed(2)}% · Brier {a.brier.toFixed(3)}
                      </div>
                    </div>
                  ))}
                </div>

                {state.lastAutopsy && (
                  <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-slate-700 leading-relaxed">
                    <div className="font-semibold text-slate-900">
                      Latest Window {state.lastAutopsy.lesson.windowId} Forensic Lesson
                    </div>
                    <p className="mt-1">{state.lastAutopsy.lesson.summaryText}</p>
                  </div>
                )}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
};
