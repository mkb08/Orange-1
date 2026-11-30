import React, { useCallback, useEffect, useState } from 'react';
import { Activity, Layers, Play, RefreshCw } from 'lucide-react';

interface WindowClockSnapshot {
  windowId: number;
  elapsedSec: number;
  remainingSec: number;
  phase: string;
  sniperGateOpen: boolean;
  progressPct: number;
}

interface ReconMetricsSnapshot {
  symbol: string;
  tickCount: number;
  openSpot: number;
  currentSpot: number;
  reconHigh: number;
  reconLow: number;
  volCompressionRatio: number;
  hurstExponent: number;
  kineticAcceleration: number;
  unSweptHighMagnet: boolean;
  unSweptLowMagnet: boolean;
}

interface RankedMatrixCell {
  cellKey: string;
  subWindow: string;
  durationMode: string;
  durationSec: number;
  direction: string;
  offsetTier: string;
  barrierOffset: string;
  exitPolicyId: string;
  archetype: string;
  askPrice: number;
  estimatedPayout: number;
  breakEvenSurvivalProb: number;
  fptSurvivalProb: number;
  bayesianFloorProb: number;
  calibratedSurvivalProb: number;
  expectedValue: number;
  banditUcbScore: number;
  compositeScore: number;
  kellyStakeUsd: number;
  vetoed: boolean;
  vetoReasons: string[];
}

interface WindowLessonItem {
  windowId: number;
  symbol: string;
  counterfactualCells: number;
  counterfactualWinRate: number;
  bestCellKey: string;
  bestEntrySec: number;
  summaryText: string;
  createdAt: number;
}

interface LearningStatePayload {
  corpusStats: {
    totalWindows: number;
    totalTicks: number;
    totalTrades: number;
    totalCounterfactuals: number;
    totalLessons: number;
  };
  learningState: {
    ftrlUpdates: number;
    windowsProcessed: number;
    bayesianBucketCount: number;
    banditArmCount: number;
    lossEpisodeCount: number;
    evolvedPolicy: {
      takeProfitResalePct: number;
      rescueProximityRatio: number;
      minEvMargin: number;
      generation: number;
      oosSharpeScore: number;
    };
    agentWeights: number[];
    vetoRules: Array<{
      id: string;
      name: string;
      enabled: boolean;
      triggerCount: number;
      threshold: number;
    }>;
  };
  recentLessons: WindowLessonItem[];
  topHistoricalMatches: Array<{
    cellKey: string;
    sampleCount: number;
    winRate: number;
    avgSimulatedEv: number;
    avgMaeDistance: number;
  }>;
}

type MarketRegimeScenario =
  | 'theta_compression'
  | 'post_sweep_exhaustion'
  | 'unilateral_drift_up'
  | 'vol_expansion_spike';

export const Phase2MatrixPanel: React.FC = () => {
  const [clock, setClock] = useState<WindowClockSnapshot | null>(null);
  const [symbol, setSymbol] = useState('R_100');
  const [scenario, setScenario] = useState<MarketRegimeScenario>('theta_compression');
  const [elapsedOverride, setElapsedOverride] = useState('165');

  const [evaluating, setEvaluating] = useState(false);
  const [metrics, setMetrics] = useState<ReconMetricsSnapshot | null>(null);
  const [rankedCells, setRankedCells] = useState<RankedMatrixCell[]>([]);

  const [replaying, setReplaying] = useState(false);
  const [learningData, setLearningData] = useState<LearningStatePayload | null>(null);
  const [error, setError] = useState<string | null>(null);

  const fetchClockAndState = useCallback(async () => {
    try {
      const [clockRes, stateRes] = await Promise.all([
        fetch('/api/phase2/clock'),
        fetch('/api/phase2/learning/state'),
      ]);
      if (clockRes.ok) setClock(await clockRes.json());
      if (stateRes.ok) setLearningData(await stateRes.json());
    } catch {
      // Ignore transient poll errors
    }
  }, []);

  useEffect(() => {
    void fetchClockAndState();
    const timer = setInterval(() => {
      void fetch('/api/phase2/clock')
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          if (d) setClock(d);
        })
        .catch(() => {});
    }, 1000);
    return () => clearInterval(timer);
  }, [fetchClockAndState]);

  const handleEvaluateMatrix = async () => {
    setEvaluating(true);
    setError(null);
    try {
      const res = await fetch('/api/phase2/matrix/evaluate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          symbol,
          scenario,
          elapsedSec: Number.parseInt(elapsedOverride, 10) || 165,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Matrix evaluation failed.');
      setMetrics(data.metrics);
      setRankedCells(Array.isArray(data.rankedCells) ? data.rankedCells : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to evaluate 8D Config Matrix.');
    } finally {
      setEvaluating(false);
    }
  };

  useEffect(() => {
    void handleEvaluateMatrix();
  }, []);

  const handleRunShadowReplay = async () => {
    setReplaying(true);
    setError(null);
    try {
      const res = await fetch('/api/phase2/learning/replay-window', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol, scenario }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Counterfactual shadow replay failed.');
      if (data.learningSnapshot) {
        setLearningData(data.learningSnapshot);
      } else {
        await fetchClockAndState();
      }
      await handleEvaluateMatrix();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Counterfactual replay error.');
    } finally {
      setReplaying(false);
    }
  };

  return (
    <div className="space-y-6">
      <section className="rounded-xl border border-slate-200 bg-white p-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <div className="flex items-center gap-2 text-xs text-slate-500">
              <span>5-Minute Window Chronometrist</span>
              <span aria-hidden="true">·</span>
              <span className="font-mono-tabular">
                Window {clock ? clock.windowId : '--'}
              </span>
            </div>
            <h2 className="mt-1 text-xl font-bold text-slate-900">
              {clock?.sniperGateOpen
                ? 'Last-3-Minutes Sniper Execution Zone Active'
                : clock?.phase === 'WINDOW_SETTLING'
                  ? 'Window Settling & Post-Window Autopsy Gate'
                  : 'Minutes 0–2 Reconnaissance & Trap-Mapping Phase'}
            </h2>
          </div>

          <div className="flex items-center gap-6 font-mono-tabular text-sm">
            <div>
              <div className="text-xs text-slate-500">Phase</div>
              <div className={clock?.sniperGateOpen ? 'font-semibold text-emerald-700' : 'font-semibold text-amber-700'}>
                {clock?.phase ?? '--'}
              </div>
            </div>
            <div>
              <div className="text-xs text-slate-500">Elapsed</div>
              <div className="font-semibold text-slate-900">{clock ? `${clock.elapsedSec}s` : '--'}</div>
            </div>
            <div>
              <div className="text-xs text-slate-500">Remaining</div>
              <div className="font-semibold text-slate-900">{clock ? `${clock.remainingSec}s` : '--'}</div>
            </div>
          </div>
        </div>

        <div className="mt-4">
          <div className="h-2.5 w-full overflow-hidden rounded-full bg-slate-100 flex">
            <div
              className="bg-amber-500 transition-all duration-300"
              style={{ width: `${Math.min(40, clock?.progressPct ?? 0)}%` }}
              title="Minutes 0-2 Reconnaissance (0-120s)"
            />
            <div
              className="bg-emerald-600 transition-all duration-300"
              style={{ width: `${Math.max(0, (clock?.progressPct ?? 0) - 40)}%` }}
              title="Last-3-Minutes Sniper Zone (120-295s)"
            />
          </div>
          <div className="mt-1.5 flex justify-between text-xs text-slate-500 font-mono-tabular">
            <span>0s Open</span>
            <span>120s Sniper Gate Opens</span>
            <span>180s Mid-3m</span>
            <span>240s Ultra Theta Crush</span>
            <span>300s Close</span>
          </div>
        </div>
      </section>

      <section className="rounded-xl border border-slate-200 bg-white p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <div className="text-xs text-slate-500">8-Dimensional Evaluation Tensor + CHIMERA-NT</div>
            <h3 className="mt-1 text-lg font-bold text-slate-900">
              Last-3-Minutes Exhaustive Config Matrix & Shadow Replay
            </h3>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={handleEvaluateMatrix}
              disabled={evaluating}
              className="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-medium text-slate-900 hover:bg-slate-50 disabled:opacity-60 whitespace-nowrap"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${evaluating ? 'animate-spin' : ''}`} aria-hidden="true" />
              <span>{evaluating ? 'Evaluating...' : 'Evaluate 8D Matrix'}</span>
            </button>
            <button
              type="button"
              onClick={handleRunShadowReplay}
              disabled={replaying}
              className="inline-flex items-center gap-2 rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-60 whitespace-nowrap"
            >
              <Play className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{replaying ? 'Replaying Window...' : 'Run Shadow Replay & Learn'}</span>
            </button>
          </div>
        </div>

        <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-3">
          <div>
            <label htmlFor="p2-symbol" className="block text-xs font-medium text-slate-700">
              Symbol
            </label>
            <select
              id="p2-symbol"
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
            <label htmlFor="p2-scenario" className="block text-xs font-medium text-slate-700">
              Window Microstructure Regime
            </label>
            <select
              id="p2-scenario"
              value={scenario}
              onChange={(e) => setScenario(e.target.value as MarketRegimeScenario)}
              className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
            >
              <option value="theta_compression">Theta Crush & Vol Compression</option>
              <option value="post_sweep_exhaustion">Post-Sweep Exhaustion Reversal</option>
              <option value="unilateral_drift_up">Unilateral Drift-Away Trend</option>
              <option value="vol_expansion_spike">Volatility Expansion Spike (Veto Test)</option>
            </select>
          </div>
          <div>
            <label htmlFor="p2-elapsed" className="block text-xs font-medium text-slate-700">
              Entry Second in Window (120–295s)
            </label>
            <input
              id="p2-elapsed"
              type="number"
              min={120}
              max={295}
              value={elapsedOverride}
              onChange={(e) => setElapsedOverride(e.target.value)}
              className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-mono-tabular"
            />
          </div>
        </div>

        {error && (
          <div role="alert" className="mt-4 rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-800">
            {error}
          </div>
        )}

        {metrics && (
          <div className="mt-5 grid grid-cols-2 gap-4 rounded-lg border border-slate-200 bg-slate-50 p-4 text-xs sm:grid-cols-5">
            <div>
              <div className="text-slate-500">Current Spot</div>
              <div className="mt-0.5 font-mono-tabular font-semibold text-slate-900">
                {metrics.currentSpot.toFixed(3)}
              </div>
            </div>
            <div>
              <div className="text-slate-500">Min 0–2 Range</div>
              <div className="mt-0.5 font-mono-tabular font-semibold text-slate-900">
                {metrics.reconLow.toFixed(2)} – {metrics.reconHigh.toFixed(2)}
              </div>
            </div>
            <div>
              <div className="text-slate-500">Vol Ratio (60s / 120s)</div>
              <div className="mt-0.5 font-mono-tabular font-semibold text-slate-900">
                {metrics.volCompressionRatio.toFixed(2)}x
              </div>
            </div>
            <div>
              <div className="text-slate-500">Hurst Exponent</div>
              <div className="mt-0.5 font-mono-tabular font-semibold text-slate-900">
                {metrics.hurstExponent.toFixed(3)}
              </div>
            </div>
            <div>
              <div className="text-slate-500">Magnet Alert</div>
              <div className="mt-0.5 font-medium text-slate-900">
                {metrics.unSweptHighMagnet
                  ? 'High Magnet'
                  : metrics.unSweptLowMagnet
                    ? 'Low Magnet'
                    : 'Clear'}
              </div>
            </div>
          </div>
        )}

        <div className="mt-5 overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-slate-500">
                <th className="py-2 pr-3 font-medium">Sub-Window & Dur</th>
                <th className="py-2 pr-3 font-medium">Barrier</th>
                <th className="py-2 pr-3 font-medium">Archetype</th>
                <th className="py-2 pr-3 font-medium text-right">FPT</th>
                <th className="py-2 pr-3 font-medium text-right">Bayes Floor</th>
                <th className="py-2 pr-3 font-medium text-right">Calibrated</th>
                <th className="py-2 pr-3 font-medium text-right">Est. EV</th>
                <th className="py-2 pr-3 font-medium text-right">Fixed Stake (Locked)</th>
                <th className="py-2 font-medium text-right">Gate</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {rankedCells.slice(0, 12).map((cell) => (
                <tr key={cell.cellKey} className="hover:bg-slate-50/70">
                  <td className="py-2.5 pr-3 font-mono-tabular text-slate-900">
                    {cell.subWindow} · {cell.durationSec}s ({cell.exitPolicyId})
                  </td>
                  <td className="py-2.5 pr-3 font-mono-tabular font-medium text-slate-900">
                    {cell.direction} {cell.barrierOffset}
                  </td>
                  <td className="py-2.5 pr-3 text-slate-600">{cell.archetype}</td>
                  <td className="py-2.5 pr-3 font-mono-tabular text-right text-slate-700">
                    {(cell.fptSurvivalProb * 100).toFixed(1)}%
                  </td>
                  <td className="py-2.5 pr-3 font-mono-tabular text-right text-slate-700">
                    {(cell.bayesianFloorProb * 100).toFixed(1)}%
                  </td>
                  <td className="py-2.5 pr-3 font-mono-tabular text-right font-medium text-slate-900">
                    {(cell.calibratedSurvivalProb * 100).toFixed(1)}%
                  </td>
                  <td
                    className={`py-2.5 pr-3 font-mono-tabular text-right font-medium ${
                      cell.expectedValue >= 0 ? 'text-emerald-700' : 'text-red-700'
                    }`}
                  >
                    {cell.expectedValue >= 0 ? '+' : ''}
                    {cell.expectedValue.toFixed(2)}
                  </td>
                  <td className="py-2.5 pr-3 font-mono-tabular text-right text-slate-800">
                    ${cell.kellyStakeUsd.toFixed(2)}
                  </td>
                  <td className="py-2.5 text-right">
                    {cell.vetoed ? (
                      <span className="font-medium text-red-700" title={cell.vetoReasons.join('; ')}>
                        VETOED
                      </span>
                    ) : (
                      <span className="font-medium text-emerald-700">ELIGIBLE</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        <div className="lg:col-span-5 rounded-xl border border-slate-200 bg-white p-6">
          <div className="flex items-center gap-2 text-xs text-slate-500">
            <Layers className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Postgres Persistent Corpus &amp; CHIMERA-NT State</span>
          </div>
          <h3 className="mt-1 text-base font-semibold text-slate-900">
            Self-Learning Engine Telemetry
          </h3>

          {!learningData ? (
            <p className="mt-4 text-xs text-slate-500">Loading CHIMERA-NT telemetry...</p>
          ) : (
            <div className="mt-4 space-y-4 text-xs">
              <div className="grid grid-cols-2 gap-3 border-b border-slate-100 pb-4">
                <div>
                  <div className="text-slate-500">Windows Processed</div>
                  <div className="mt-0.5 font-mono-tabular text-base font-semibold text-slate-900">
                    {learningData.learningState.windowsProcessed}
                  </div>
                </div>
                <div>
                  <div className="text-slate-500">Counterfactual Observations</div>
                  <div className="mt-0.5 font-mono-tabular text-base font-semibold text-slate-900">
                    {learningData.corpusStats.totalCounterfactuals}
                  </div>
                </div>
                <div>
                  <div className="text-slate-500">FTRL Hazard Updates</div>
                  <div className="mt-0.5 font-mono-tabular text-base font-semibold text-slate-900">
                    {learningData.learningState.ftrlUpdates}
                  </div>
                </div>
                <div>
                  <div className="text-slate-500">Bayesian / Bandit Arms</div>
                  <div className="mt-0.5 font-mono-tabular text-base font-semibold text-slate-900">
                    {learningData.learningState.bayesianBucketCount} / {learningData.learningState.banditArmCount}
                  </div>
                </div>
              </div>

              <div>
                <div className="font-medium text-slate-800 mb-1.5">
                  Evolved Agent 16 Policy (Gen {learningData.learningState.evolvedPolicy.generation})
                </div>
                <div className="font-mono-tabular text-slate-600">
                  Take-Profit Resale: {(learningData.learningState.evolvedPolicy.takeProfitResalePct * 100).toFixed(0)}% · Rescue Proximity: {(learningData.learningState.evolvedPolicy.rescueProximityRatio * 100).toFixed(0)}%
                </div>
              </div>

              <div>
                <div className="font-medium text-slate-800 mb-1.5">Symbolic Veto Guard Triggers</div>
                <ul className="space-y-1 text-slate-600">
                  {learningData.learningState.vetoRules.map((r) => (
                    <li key={r.id} className="flex justify-between">
                      <span>{r.name}</span>
                      <span className="font-mono-tabular text-slate-900">{r.triggerCount} hits</span>
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          )}
        </div>

        <div className="lg:col-span-7 rounded-xl border border-slate-200 bg-white p-6">
          <div className="flex items-center gap-2 text-xs text-slate-500">
            <Activity className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Piece-by-Piece Window Lessons Broadcast to 20 Agents</span>
          </div>
          <h3 className="mt-1 text-base font-semibold text-slate-900">
            Post-Window Forensic & Counterfactual Lessons
          </h3>

          {!learningData || learningData.recentLessons.length === 0 ? (
            <p className="mt-4 text-sm text-slate-500">
              No completed window lessons recorded yet. Click <strong>Run Shadow Replay & Learn</strong> above to execute a full Last-3-Minutes counterfactual replay and persist the learned lesson into the Postgres ledger.
            </p>
          ) : (
            <div className="mt-4 space-y-3">
              {learningData.recentLessons.slice(0, 5).map((lesson) => (
                <div
                  key={`${lesson.windowId}-${lesson.symbol}`}
                  className="rounded-lg border border-slate-200 bg-slate-50 p-3.5 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 text-slate-500">
                    <span className="font-mono-tabular font-semibold text-slate-900">
                      Window {lesson.windowId} · {lesson.symbol}
                    </span>
                    <span className="font-mono-tabular">
                      {lesson.counterfactualCells} cells · {(lesson.counterfactualWinRate * 100).toFixed(1)}% survival · Best t={lesson.bestEntrySec}s
                    </span>
                  </div>
                  <p className="mt-1.5 leading-relaxed text-slate-700">{lesson.summaryText}</p>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>
    </div>
  );
};
