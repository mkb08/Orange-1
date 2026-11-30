import React, { useState } from 'react';
import {
  CHIMERA_HYBRID_SPEC,
  PHASE_ROADMAP,
  SELF_LEARNING_METHODS,
} from '../data/learningBlueprint';

interface LearningBlueprintPanelProps {
  defaultMode?: 'council' | 'roadmap';
}

export const LearningBlueprintPanel: React.FC<LearningBlueprintPanelProps> = ({
  defaultMode = 'council',
}) => {
  const [viewMode, setViewMode] = useState<'council' | 'roadmap'>(defaultMode);
  const [selectedMethodId, setSelectedMethodId] = useState(SELF_LEARNING_METHODS[0].id);
  const selectedMethod =
    SELF_LEARNING_METHODS.find((m) => m.id === selectedMethodId) || SELF_LEARNING_METHODS[0];

  const modeSwitcher = (
    <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-slate-200 bg-white px-6 py-4">
      <div>
        <div className="text-xs text-slate-500">Architecture & Research Documentation</div>
        <h2 className="text-base font-bold text-slate-900">
          {viewMode === 'council'
            ? 'CHIMERA-NT 7-Method Self-Learning Council'
            : '4-Phase Build Roadmap (All 4 Phases Active)'}
        </h2>
      </div>
      <div className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-1">
        <button
          type="button"
          onClick={() => setViewMode('council')}
          className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
            viewMode === 'council'
              ? 'bg-slate-900 text-white'
              : 'text-slate-600 hover:text-slate-900'
          }`}
        >
          Learning Council
        </button>
        <button
          type="button"
          onClick={() => setViewMode('roadmap')}
          className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
            viewMode === 'roadmap'
              ? 'bg-slate-900 text-white'
              : 'text-slate-600 hover:text-slate-900'
          }`}
        >
          4-Phase Roadmap
        </button>
      </div>
    </div>
  );

  if (viewMode === 'roadmap') {
    return (
      <div className="space-y-6">
        {modeSwitcher}
        <section className="rounded-xl border border-slate-200 bg-white p-6">
          <div className="text-xs text-slate-500">4-Phase Production Build Architecture</div>
          <h2 className="mt-1 text-xl font-bold text-slate-900">
            20-Agent NOTOUCH Syndicate — Full-Stack TypeScript Implementation Map
          </h2>
          <p className="mt-2 text-sm text-slate-600">
            All 4 phases are implemented and live on this runtime: Deriv OAuth + WS multiplexer, 8D Matrix + CHIMERA-NT corpus replay, all 20 specialized NOTOUCH quantitative agents, and the live War Room Council with Agent 16 early-sell guardian and Config Matrix heatmap.
          </p>

          <div className="mt-6 grid grid-cols-1 gap-4 md:grid-cols-2">
            {PHASE_ROADMAP.map((item) => (
              <div
                key={item.phase}
                className={`rounded-lg border p-5 ${
                  item.status === 'active'
                    ? 'border-blue-700 bg-blue-50/30'
                    : 'border-slate-200 bg-white'
                }`}
              >
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="font-semibold text-slate-900">Phase {item.phase}</span>
                  <span
                    className={
                      item.status === 'active' ? 'font-medium text-blue-700' : 'text-slate-500'
                    }
                  >
                    {item.status === 'active' ? 'Implemented & Active' : 'Queued Next'}
                  </span>
                </div>
                <h3 className="mt-2 text-base font-semibold text-slate-900">{item.title}</h3>
                <div className="mt-3 text-xs text-slate-500">
                  Modules:{' '}
                  <span className="font-mono-tabular text-slate-700">
                    {item.modules.join(' · ')}
                  </span>
                </div>
                <ul className="mt-3 space-y-1.5 text-xs text-slate-700">
                  {item.deliverables.map((d) => (
                    <li key={d}>• {d}</li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </section>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {modeSwitcher}
      <section className="rounded-xl border border-slate-200 bg-white p-6">
        <div className="text-xs text-slate-500">Self-Learning Architecture Council</div>
        <h2 className="mt-1 text-xl font-bold text-slate-900">
          {CHIMERA_HYBRID_SPEC.codename}
        </h2>
        <p className="mt-2 text-sm leading-relaxed text-slate-600">{CHIMERA_HYBRID_SPEC.thesis}</p>

        <div className="mt-6 grid grid-cols-1 gap-6 lg:grid-cols-2">
          <div className="rounded-lg border border-slate-200 bg-slate-50 p-5">
            <h3 className="text-sm font-semibold text-slate-900">
              Online Fast Loop (Inside Last-3-Minutes Window)
            </h3>
            <ol className="mt-3 space-y-2 text-xs leading-relaxed text-slate-700">
              {CHIMERA_HYBRID_SPEC.fastLoop.map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ol>
          </div>
          <div className="rounded-lg border border-slate-200 bg-slate-50 p-5">
            <h3 className="text-sm font-semibold text-slate-900">
              Post-Window Counterfactual & Slow Evolution Loop
            </h3>
            <ol className="mt-3 space-y-2 text-xs leading-relaxed text-slate-700">
              {CHIMERA_HYBRID_SPEC.slowAndCounterfactualLoop.map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ol>
          </div>
        </div>
      </section>

      <section className="rounded-xl border border-slate-200 bg-white p-6">
        <h3 className="text-base font-semibold text-slate-900">
          Comparative Evaluation of 7 Self-Learning Architectures
        </h3>
        <p className="mt-1 text-xs text-slate-500">
          Select any method below to inspect its exact mathematical formulation, latency profile, sample efficiency, and trade-offs.
        </p>

        <div className="mt-4 flex flex-wrap gap-2">
          {SELF_LEARNING_METHODS.map((m, idx) => (
            <button
              key={m.id}
              type="button"
              onClick={() => setSelectedMethodId(m.id)}
              className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                selectedMethodId === m.id
                  ? 'bg-slate-900 text-white'
                  : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
              }`}
            >
              Method {idx + 1}: {m.category}
            </button>
          ))}
        </div>

        <div className="mt-5 rounded-lg border border-slate-200 p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="text-base font-semibold text-slate-900">{selectedMethod.name}</h4>
            <span className="text-xs font-medium text-blue-700">{selectedMethod.roleInHybrid}</span>
          </div>

          <div className="mt-3 rounded bg-slate-50 border border-slate-200 px-3 py-2 font-mono-tabular text-xs text-slate-800">
            {selectedMethod.formula}
          </div>

          <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2">
            <div>
              <div className="text-xs font-semibold text-emerald-800">Mathematical & Engineering Strengths</div>
              <ul className="mt-2 space-y-1 text-xs text-slate-700">
                {selectedMethod.pros.map((p) => (
                  <li key={p}>• {p}</li>
                ))}
              </ul>
            </div>
            <div>
              <div className="text-xs font-semibold text-amber-800">Known Limitations & Trade-Offs</div>
              <ul className="mt-2 space-y-1 text-xs text-slate-700">
                {selectedMethod.cons.map((c) => (
                  <li key={c}>• {c}</li>
                ))}
              </ul>
            </div>
          </div>

          <div className="mt-4 flex flex-wrap gap-6 border-t border-slate-100 pt-3 text-xs text-slate-600">
            <span>
              <strong className="text-slate-900">Latency:</strong> {selectedMethod.latencyImpact}
            </span>
            <span>
              <strong className="text-slate-900">Sample Efficiency:</strong>{' '}
              {selectedMethod.sampleEfficiency}
            </span>
          </div>
        </div>
      </section>
    </div>
  );
};
