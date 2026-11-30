import React, { useCallback, useEffect, useState } from 'react';
import { Brain, Play, ShieldAlert, ShieldCheck, Users } from 'lucide-react';

interface AgentProfileWithWeight {
  id: number;
  name: string;
  role: string;
  phaseScope: string;
  toolName: string;
  canHardVeto: boolean;
  mandate: string;
  hedgeWeight: number;
  brierEma: number;
}

interface AgentDebateVoteItem {
  agentId: number;
  name: string;
  role: string;
  toolName: string;
  stance: string;
  survivalEstimate: number;
  confidence: number;
  vetoTriggered: boolean;
  hedgeWeight: number;
  brierEma: number;
  toolMetrics: Record<string, string | number | boolean>;
  rationale: string;
  source: 'QUANT_TOOL' | 'LLM_HYBRID';
}

interface DebateResponsePayload {
  clock: {
    windowId: number;
    elapsedSec: number;
    remainingSec: number;
    phase: string;
    sniperGateOpen: boolean;
  };
  metrics: {
    currentSpot: number;
    volCompressionRatio: number;
    hurstExponent: number;
    unSweptHighMagnet: boolean;
    unSweptLowMagnet: boolean;
  };
  candidate: {
    cellKey: string;
    direction: 'UPPER' | 'LOWER';
    barrierOffset: string;
    barrierPrice: number;
    durationSec: number;
    calibratedSurvivalProb: number;
    breakEvenSurvivalProb: number;
    expectedValue: number;
    kellyStakeUsd: number;
    archetype: string;
  };
  consensus: {
    verdict: 'EXECUTE_NOTOUCH' | 'WAIT_FOR_GATE' | 'ABORT_VETO';
    candidateCellKey: string | null;
    weightedSurvivalProb: number;
    consensusConfidence: number;
    approveCount: number;
    vetoCount: number;
    hardVetoes: Array<{ agentId: number; name: string; reason: string }>;
    recommendedStakeUsd: number;
    llmSynthesis?: {
      provider: string;
      model: string;
      latencyMs: number;
      summary: string;
    };
    votes: AgentDebateVoteItem[];
  };
}

interface GuardianDecisionResult {
  contractId: number;
  action: 'SELL_EARLY_PROFIT' | 'SELL_EARLY_RESCUE' | 'HOLD_TO_EXPIRY';
  shouldSell: boolean;
  reason: string;
  currentProfit: number;
  resaleCaptureRatio: number;
  remainingBarrierDistance: number;
  initialBarrierDistance: number;
  proximityRatio: number;
  liveFptSurvival: number;
}

interface Phase3AgentsPanelProps {
  sessionId: string | null;
  authorized: boolean;
}

type ScenarioOption =
  | 'theta_compression'
  | 'post_sweep_exhaustion'
  | 'unilateral_drift_up'
  | 'vol_expansion_spike';

export const Phase3AgentsPanel: React.FC<Phase3AgentsPanelProps> = ({
  sessionId,
  authorized,
}) => {
  const [profiles, setProfiles] = useState<AgentProfileWithWeight[]>([]);
  const [symbol, setSymbol] = useState('R_100');
  const [scenario, setScenario] = useState<ScenarioOption>('theta_compression');
  const [elapsedSec, setElapsedSec] = useState('165');
  const [useLlm, setUseLlm] = useState(false);
  const [requireAuth, setRequireAuth] = useState(false);

  const [debating, setDebating] = useState(false);
  const [debateResult, setDebateResult] = useState<DebateResponsePayload | null>(null);
  const [debateError, setDebateError] = useState<string | null>(null);

  // Agent 16 Live Contract Guardian Evaluator state
  const [gDirection, setGDirection] = useState<'UPPER' | 'LOWER'>('UPPER');
  const [gEntrySpot, setGEntrySpot] = useState('1000');
  const [gCurrentSpot, setGCurrentSpot] = useState('999.5');
  const [gBarrierPrice, setGBarrierPrice] = useState('1005');
  const [gBuyPrice, setGBuyPrice] = useState('10');
  const [gBidPrice, setGBidPrice] = useState('12.2');
  const [gPayout, setGPayout] = useState('13');
  const [gRemainingSec, setGRemainingSec] = useState('25');
  const [gVelocity, setGVelocity] = useState('-0.02');
  const [gSigma, setGSigma] = useState('0.1');
  const [guardianLoading, setGuardianLoading] = useState(false);
  const [guardianDecision, setGuardianDecision] = useState<GuardianDecisionResult | null>(null);
  const [guardianError, setGuardianError] = useState<string | null>(null);

  const fetchProfiles = useCallback(async () => {
    try {
      const headers: Record<string, string> = {};
      if (sessionId) headers.Authorization = `Bearer ${sessionId}`;
      const res = await fetch('/api/phase3/agents', { headers });
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.agents)) setProfiles(data.agents);
      }
    } catch {
      // Ignore transient error
    }
  }, [sessionId]);

  const handleConveneDebate = useCallback(
    async (overrides?: { scenario?: ScenarioOption; elapsedSec?: string }) => {
      setDebating(true);
      setDebateError(null);
      try {
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (sessionId) headers.Authorization = `Bearer ${sessionId}`;

        const effectiveScenario = overrides?.scenario ?? scenario;
        const effectiveElapsed = overrides?.elapsedSec ?? elapsedSec;

        const res = await fetch('/api/phase3/debate', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            symbol,
            scenario: effectiveScenario,
            elapsedSec: Number.parseInt(effectiveElapsed, 10) || 165,
            useLlm,
            requireAuth,
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || '20-agent debate failed.');
        setDebateResult(data);
      } catch (err) {
        setDebateError(err instanceof Error ? err.message : 'Unable to convene 20-agent debate.');
      } finally {
        setDebating(false);
      }
    },
    [elapsedSec, requireAuth, scenario, sessionId, symbol, useLlm],
  );

  const handleEvaluateGuardian = useCallback(
    async (preset?: {
      currentSpot: string;
      bidPrice: string;
      remainingSec: string;
      velocity: string;
      sigma: string;
    }) => {
      setGuardianLoading(true);
      setGuardianError(null);
      try {
        const curSpot = preset?.currentSpot ?? gCurrentSpot;
        const bid = preset?.bidPrice ?? gBidPrice;
        const rem = preset?.remainingSec ?? gRemainingSec;
        const vel = preset?.velocity ?? gVelocity;
        const sig = preset?.sigma ?? gSigma;

        const res = await fetch('/api/phase3/guardian/evaluate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contractId: 9001,
            symbol,
            direction: gDirection,
            entrySpot: Number(gEntrySpot),
            currentSpot: Number(curSpot),
            barrierPrice: Number(gBarrierPrice),
            buyPrice: Number(gBuyPrice),
            bidPrice: Number(bid),
            payout: Number(gPayout),
            remainingSec: Number(rem),
            recentTickVelocity: Number(vel),
            sigmaPerSqrtSec: Number(sig),
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Agent 16 evaluation failed.');
        setGuardianDecision(data.decision);
      } catch (err) {
        setGuardianError(err instanceof Error ? err.message : 'Guardian evaluation failed.');
      } finally {
        setGuardianLoading(false);
      }
    },
    [gBarrierPrice, gBidPrice, gBuyPrice, gCurrentSpot, gDirection, gEntrySpot, gPayout, gRemainingSec, gSigma, gVelocity, symbol],
  );

  useEffect(() => {
    void fetchProfiles();
    void handleConveneDebate();
    void handleEvaluateGuardian();
  }, []);

  const applyGuardianPreset = (kind: 'profit' | 'rescue' | 'hold') => {
    if (kind === 'profit') {
      const p = { currentSpot: '999.5', bidPrice: '12.2', remainingSec: '25', velocity: '-0.02', sigma: '0.1' };
      setGCurrentSpot(p.currentSpot);
      setGBidPrice(p.bidPrice);
      setGRemainingSec(p.remainingSec);
      setGVelocity(p.velocity);
      setGSigma(p.sigma);
      void handleEvaluateGuardian(p);
    } else if (kind === 'rescue') {
      const p = { currentSpot: '1004.2', bidPrice: '4.1', remainingSec: '80', velocity: '0.20', sigma: '0.2' };
      setGCurrentSpot(p.currentSpot);
      setGBidPrice(p.bidPrice);
      setGRemainingSec(p.remainingSec);
      setGVelocity(p.velocity);
      setGSigma(p.sigma);
      void handleEvaluateGuardian(p);
    } else {
      const p = { currentSpot: '1000.4', bidPrice: '10.9', remainingSec: '95', velocity: '0.0', sigma: '0.1' };
      setGCurrentSpot(p.currentSpot);
      setGBidPrice(p.bidPrice);
      setGRemainingSec(p.remainingSec);
      setGVelocity(p.velocity);
      setGSigma(p.sigma);
      void handleEvaluateGuardian(p);
    }
  };

  const consensus = debateResult?.consensus;
  const verdictColor =
    consensus?.verdict === 'EXECUTE_NOTOUCH'
      ? 'text-emerald-700'
      : consensus?.verdict === 'WAIT_FOR_GATE'
        ? 'text-amber-700'
        : 'text-red-700';

  const votesById = new Map<number, AgentDebateVoteItem>(
    (consensus?.votes ?? []).map((v) => [v.agentId, v]),
  );

  const displayRoster = profiles.length > 0
    ? profiles
    : (consensus?.votes ?? []).map((v) => ({
        id: v.agentId,
        name: v.name,
        role: v.role,
        phaseScope: 'QUANT',
        toolName: v.toolName,
        canHardVeto: false,
        mandate: v.rationale,
        hedgeWeight: v.hedgeWeight,
        brierEma: v.brierEma,
      }));

  return (
    <div className="space-y-6">
      <section className="rounded-xl border border-slate-200 bg-white p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500">
              <Users className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>Phase 3 Quantitative Syndicate</span>
              <span aria-hidden="true">·</span>
              <span>20 Specialized Agents</span>
              <span aria-hidden="true">·</span>
              <span>{authorized ? 'Live Deriv Account Synced' : 'Research Sandbox Mode'}</span>
            </div>
            <h2 className="mt-1 text-xl font-bold text-slate-900">
              20-Agent NOTOUCH Debate & Supreme Consensus Arbiter
            </h2>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setElapsedSec('75');
                void handleConveneDebate({ elapsedSec: '75' });
              }}
              disabled={debating}
              className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-60 whitespace-nowrap"
            >
              Test Recon Hold (t=75s)
            </button>
            <button
              type="button"
              onClick={() => handleConveneDebate()}
              disabled={debating}
              className="inline-flex items-center gap-2 rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-60 whitespace-nowrap"
            >
              <Play className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{debating ? 'Convening 20 Agents...' : 'Convene 20-Agent Debate'}</span>
            </button>
          </div>
        </div>

        <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-4">
          <div>
            <label htmlFor="p3-symbol" className="block text-xs font-medium text-slate-700">
              Deriv Symbol
            </label>
            <select
              id="p3-symbol"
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
            <label htmlFor="p3-scenario" className="block text-xs font-medium text-slate-700">
              Market Microstructure Scenario
            </label>
            <select
              id="p3-scenario"
              value={scenario}
              onChange={(e) => setScenario(e.target.value as ScenarioOption)}
              className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
            >
              <option value="theta_compression">Theta Crush & Vol Compression</option>
              <option value="post_sweep_exhaustion">Post-Sweep Exhaustion Reversal</option>
              <option value="unilateral_drift_up">Unilateral Drift-Away Trend</option>
              <option value="vol_expansion_spike">Volatility Expansion Spike (Veto Test)</option>
            </select>
          </div>

          <div>
            <label htmlFor="p3-elapsed" className="block text-xs font-medium text-slate-700">
              Window Second (0–299s)
            </label>
            <input
              id="p3-elapsed"
              type="number"
              min={5}
              max={299}
              value={elapsedSec}
              onChange={(e) => setElapsedSec(e.target.value)}
              className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-mono-tabular"
            />
          </div>

          <div className="flex flex-col justify-end gap-2 pb-1 text-xs text-slate-700">
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={useLlm}
                onChange={(e) => setUseLlm(e.target.checked)}
                className="rounded border-slate-300"
              />
              <span>Agent 20 Gemini Synthesis</span>
            </label>
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={requireAuth}
                onChange={(e) => setRequireAuth(e.target.checked)}
                className="rounded border-slate-300"
              />
              <span>Require Deriv OAuth (Agent 19)</span>
            </label>
          </div>
        </div>

        {debateError && (
          <div role="alert" className="mt-4 rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-800">
            {debateError}
          </div>
        )}

        {debateResult && consensus && (
          <div className="mt-5 rounded-xl border border-slate-200 bg-slate-50 p-5">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div className="min-w-0 max-w-full">
                <div className="text-xs text-slate-500 break-words">
                  Agent 20 Supreme Consensus Arbiter Verdict · {debateResult.clock.phase} (t={debateResult.clock.elapsedSec}s)
                </div>
                <div className={`mt-1 text-2xl font-bold tracking-tight font-mono-tabular ${verdictColor}`}>
                  {consensus.verdict}
                </div>
                <div className="mt-1 font-mono-tabular text-xs text-slate-600 break-all">
                  Candidate: {consensus.candidateCellKey}
                </div>
              </div>

              <div className="grid grid-cols-2 gap-6 sm:grid-cols-4 font-mono-tabular text-xs">
                <div>
                  <div className="text-slate-500">Hedge Survival</div>
                  <div className="mt-0.5 text-base font-semibold text-slate-900">
                    {(consensus.weightedSurvivalProb * 100).toFixed(1)}%
                  </div>
                </div>
                <div>
                  <div className="text-slate-500">Approvals / Vetoes</div>
                  <div className="mt-0.5 text-base font-semibold text-slate-900">
                    {consensus.approveCount} / {consensus.vetoCount}
                  </div>
                </div>
                <div>
                  <div className="text-slate-500">Est. EV</div>
                  <div
                    className={`mt-0.5 text-base font-semibold ${
                      debateResult.candidate.expectedValue >= 0 ? 'text-emerald-700' : 'text-red-700'
                    }`}
                  >
                    {debateResult.candidate.expectedValue >= 0 ? '+' : ''}
                    ${debateResult.candidate.expectedValue.toFixed(2)}
                  </div>
                </div>
                <div>
                  <div className="text-slate-500">Fixed Stake (Locked)</div>
                  <div className="mt-0.5 text-base font-semibold text-slate-900">
                    ${consensus.recommendedStakeUsd.toFixed(2)}
                  </div>
                </div>
              </div>
            </div>

            {consensus.hardVetoes.length > 0 && (
              <div className="mt-4 rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-900">
                <div className="font-semibold flex items-center gap-1.5">
                  <ShieldAlert className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Hard Veto Blockers ({consensus.hardVetoes.length})</span>
                </div>
                <ul className="mt-1.5 space-y-1">
                  {consensus.hardVetoes.map((hv) => (
                    <li key={hv.agentId}>
                      <strong>{hv.name}:</strong> {hv.reason}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {consensus.llmSynthesis && (
              <div className="mt-4 rounded-lg border border-blue-200 bg-blue-50/60 p-3 text-xs text-slate-800">
                <div className="flex items-center gap-1.5 font-semibold text-blue-900">
                  <Brain className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>
                    Agent 20 LLM Synthesis ({consensus.llmSynthesis.provider} · {consensus.llmSynthesis.model} · {consensus.llmSynthesis.latencyMs}ms)
                  </span>
                </div>
                <p className="mt-1 leading-relaxed">{consensus.llmSynthesis.summary}</p>
              </div>
            )}
          </div>
        )}
      </section>

      <section className="rounded-xl border border-slate-200 bg-white p-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <div className="text-xs text-slate-500">
              Full Syndicate Roster · Discounted Hedge Weights & Quantitative Tool Signals
            </div>
            <h3 className="mt-1 text-base font-semibold text-slate-900">
              All 20 Specialized Agents — Live Vote Breakdown
            </h3>
          </div>
          <div className="text-xs font-mono-tabular text-slate-500">
            20 Active Agents · Last-3-Minutes Doctrine
          </div>
        </div>

        <div className="mt-4 overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-slate-500">
                <th className="py-2 pr-3 font-medium">Agent & Role</th>
                <th className="py-2 pr-3 font-medium">Quant Tool</th>
                <th className="py-2 pr-3 font-medium">Stance</th>
                <th className="py-2 pr-3 font-medium text-right">Survival</th>
                <th className="py-2 pr-3 font-medium text-right">Weight</th>
                <th className="py-2 pr-3 font-medium text-right">Brier</th>
                <th className="py-2 font-medium">Rationale & Audit Output</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {displayRoster.map((agent) => {
                const vote = votesById.get(agent.id);
                const stance = vote?.stance ?? 'STANDBY';
                const stanceClass =
                  stance === 'APPROVE_NOTOUCH' || stance === 'HOLD_TO_EXPIRY'
                    ? 'text-emerald-700 font-semibold'
                    : stance === 'VETO' || stance === 'SELL_EARLY'
                      ? 'text-red-700 font-semibold'
                      : stance === 'HOLD_RECON'
                        ? 'text-amber-700 font-semibold'
                        : 'text-slate-600 font-medium';

                return (
                  <tr key={agent.id} className="hover:bg-slate-50/70 align-top">
                    <td className="py-2.5 pr-3">
                      <div className="font-semibold text-slate-900">{agent.name}</div>
                      <div className="text-slate-500">
                        {agent.role}
                        {agent.canHardVeto ? ' · Hard-Veto Authority' : ''}
                      </div>
                    </td>
                    <td className="py-2.5 pr-3 font-mono-tabular text-slate-700">
                      {agent.toolName}
                    </td>
                    <td className={`py-2.5 pr-3 font-mono-tabular whitespace-nowrap ${stanceClass}`}>
                      {stance}
                    </td>
                    <td className="py-2.5 pr-3 font-mono-tabular text-right text-slate-900">
                      {vote ? `${(vote.survivalEstimate * 100).toFixed(1)}%` : '--'}
                    </td>
                    <td className="py-2.5 pr-3 font-mono-tabular text-right text-slate-700">
                      {((vote?.hedgeWeight ?? agent.hedgeWeight) * 100).toFixed(2)}%
                    </td>
                    <td className="py-2.5 pr-3 font-mono-tabular text-right text-slate-600">
                      {(vote?.brierEma ?? agent.brierEma).toFixed(3)}
                    </td>
                    <td className="py-2.5 text-slate-700 leading-relaxed max-w-md">
                      {vote ? vote.rationale : agent.mandate}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      <section className="rounded-xl border border-slate-200 bg-white p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <div className="flex items-center gap-2 text-xs text-slate-500">
              <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Agent 16 — Best Way Out Escape Artist</span>
            </div>
            <h3 className="mt-1 text-base font-semibold text-slate-900">
              Live Contract Guardian: Early Profit-Lock & Breach Rescue Evaluator
            </h3>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => applyGuardianPreset('profit')}
              className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-800 hover:bg-slate-50 whitespace-nowrap"
            >
              Preset: Theta Profit-Lock
            </button>
            <button
              type="button"
              onClick={() => applyGuardianPreset('rescue')}
              className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-800 hover:bg-slate-50 whitespace-nowrap"
            >
              Preset: Breach Rescue
            </button>
            <button
              type="button"
              onClick={() => applyGuardianPreset('hold')}
              className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-800 hover:bg-slate-50 whitespace-nowrap"
            >
              Preset: Hold Safe
            </button>
            <button
              type="button"
              onClick={() => handleEvaluateGuardian()}
              disabled={guardianLoading}
              className="rounded-lg bg-slate-900 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-60 whitespace-nowrap"
            >
              {guardianLoading ? 'Evaluating...' : 'Evaluate Agent 16 Action'}
            </button>
          </div>
        </div>

        <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-5">
          <div>
            <label htmlFor="g-dir" className="block text-xs font-medium text-slate-700">
              Barrier Side
            </label>
            <select
              id="g-dir"
              value={gDirection}
              onChange={(e) => setGDirection(e.target.value as 'UPPER' | 'LOWER')}
              className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
            >
              <option value="UPPER">UPPER (+Barrier)</option>
              <option value="LOWER">LOWER (-Barrier)</option>
            </select>
          </div>
          <div>
            <label htmlFor="g-spot" className="block text-xs font-medium text-slate-700">
              Current Spot
            </label>
            <input
              id="g-spot"
              type="number"
              step="0.01"
              value={gCurrentSpot}
              onChange={(e) => setGCurrentSpot(e.target.value)}
              className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-mono-tabular"
            />
          </div>
          <div>
            <label htmlFor="g-barrier" className="block text-xs font-medium text-slate-700">
              Barrier Price
            </label>
            <input
              id="g-barrier"
              type="number"
              step="0.01"
              value={gBarrierPrice}
              onChange={(e) => setGBarrierPrice(e.target.value)}
              className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-mono-tabular"
            />
          </div>
          <div>
            <label htmlFor="g-bid" className="block text-xs font-medium text-slate-700">
              Resale Bid ($)
            </label>
            <input
              id="g-bid"
              type="number"
              step="0.05"
              value={gBidPrice}
              onChange={(e) => setGBidPrice(e.target.value)}
              className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-mono-tabular"
            />
          </div>
          <div>
            <label htmlFor="g-rem" className="block text-xs font-medium text-slate-700">
              Remaining Sec
            </label>
            <input
              id="g-rem"
              type="number"
              value={gRemainingSec}
              onChange={(e) => setGRemainingSec(e.target.value)}
              className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-mono-tabular"
            />
          </div>
        </div>

        {guardianError && (
          <div role="alert" className="mt-3 rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-800">
            {guardianError}
          </div>
        )}

        {guardianDecision && (
          <div className="mt-4 rounded-lg border border-slate-200 bg-slate-50 p-4 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <span className="text-slate-500">Agent 16 Action: </span>
                <span
                  className={`font-mono-tabular text-sm font-bold ${
                    guardianDecision.action === 'SELL_EARLY_PROFIT'
                      ? 'text-emerald-700'
                      : guardianDecision.action === 'SELL_EARLY_RESCUE'
                        ? 'text-red-700'
                        : 'text-slate-900'
                  }`}
                >
                  {guardianDecision.action}
                </span>
              </div>
              <div className="flex flex-wrap gap-5 font-mono-tabular text-slate-700">
                <span>P&L: {guardianDecision.currentProfit >= 0 ? '+' : ''}${guardianDecision.currentProfit.toFixed(2)}</span>
                <span>Resale Capture: {(guardianDecision.resaleCaptureRatio * 100).toFixed(1)}%</span>
                <span>Buffer Left: {(guardianDecision.proximityRatio * 100).toFixed(1)}%</span>
                <span>Live FPT: {(guardianDecision.liveFptSurvival * 100).toFixed(1)}%</span>
              </div>
            </div>
            <p className="mt-2 text-slate-700">{guardianDecision.reason}</p>
          </div>
        )}
      </section>
    </div>
  );
};
