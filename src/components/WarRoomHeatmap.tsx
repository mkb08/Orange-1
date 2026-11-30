import React, { useMemo, useState } from 'react';

export interface HeatmapCellItem {
  cellKey: string;
  direction: 'UPPER' | 'LOWER';
  offsetTier: 'TIGHT' | 'MEDIUM' | 'WIDE';
  durationLabel: string;
  durationSec: number;
  barrierOffset: string;
  calibratedSurvivalProb: number;
  breakEvenSurvivalProb: number;
  expectedValue: number;
  evRatio: number;
  kellyStakeUsd: number;
  vetoed: boolean;
  vetoReason: string | null;
}

interface WarRoomHeatmapProps {
  cells: HeatmapCellItem[];
}

const ROW_ORDER: Array<{ direction: 'UPPER' | 'LOWER'; tier: 'TIGHT' | 'MEDIUM' | 'WIDE' }> = [
  { direction: 'UPPER', tier: 'WIDE' },
  { direction: 'UPPER', tier: 'MEDIUM' },
  { direction: 'UPPER', tier: 'TIGHT' },
  { direction: 'LOWER', tier: 'TIGHT' },
  { direction: 'LOWER', tier: 'MEDIUM' },
  { direction: 'LOWER', tier: 'WIDE' },
];

export const WarRoomHeatmap: React.FC<WarRoomHeatmapProps> = ({ cells }) => {
  const [selectedCell, setSelectedCell] = useState<HeatmapCellItem | null>(null);

  const columns = useMemo(() => {
    const unique = new Map<string, number>();
    for (const c of cells) {
      if (!unique.has(c.durationLabel)) {
        unique.set(c.durationLabel, c.durationSec);
      }
    }
    return Array.from(unique.entries())
      .sort((a, b) => a[1] - b[1])
      .map(([label]) => label);
  }, [cells]);

  const cellMap = useMemo(() => {
    const map = new Map<string, HeatmapCellItem>();
    for (const c of cells) {
      map.set(`${c.direction}|${c.offsetTier}|${c.durationLabel}`, c);
    }
    return map;
  }, [cells]);

  if (cells.length === 0) {
    return (
      <div className="rounded-xl border border-slate-200 bg-white p-6">
        <div className="text-xs text-slate-500">Live Config Matrix Heatmap</div>
        <h3 className="mt-1 text-base font-semibold text-slate-900">
          Last-3-Minutes Barrier & Duration Surface
        </h3>
        <p className="mt-3 text-sm text-slate-500">
          Heatmap populates as soon as the window enters the Last-3-Minutes Sniper Gate (t ≥ 120s). Step forward or simulate a 5-minute cycle to inspect live cell valuations.
        </p>
      </div>
    );
  }

  return (
    <section className="rounded-xl border border-slate-200 bg-white p-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <div className="text-xs text-slate-500">
            8D Config Matrix Projection · Direction × Offset Tier × Duration Mode
          </div>
          <h3 className="mt-1 text-base font-semibold text-slate-900">
            Live Last-3-Minutes Config Matrix Heatmap
          </h3>
        </div>
        <div className="flex flex-wrap items-center gap-4 text-xs text-slate-600">
          <span className="font-medium text-emerald-700">Strong +EV</span>
          <span aria-hidden="true">·</span>
          <span className="font-medium text-amber-700">Marginal / Neutral</span>
          <span aria-hidden="true">·</span>
          <span className="font-medium text-red-700">Vetoed / Negative EV</span>
        </div>
      </div>

      <div className="mt-4 overflow-x-auto">
        <table className="w-full border-collapse text-xs">
          <thead>
            <tr className="border-b border-slate-200 text-slate-500">
              <th className="py-2 pr-3 text-left font-medium">Barrier Tier</th>
              {columns.map((col) => (
                <th key={col} className="px-2 py-2 text-center font-medium font-mono-tabular">
                  {col}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {ROW_ORDER.map(({ direction, tier }) => {
              const rowKey = `${direction}-${tier}`;
              return (
                <tr key={rowKey}>
                  <td className="py-2 pr-3 font-mono-tabular font-semibold text-slate-800 whitespace-nowrap">
                    {direction} · {tier}
                  </td>
                  {columns.map((col) => {
                    const cell = cellMap.get(`${direction}|${tier}|${col}`);
                    if (!cell) {
                      return (
                        <td key={col} className="p-1 text-center font-mono-tabular text-slate-300">
                          --
                        </td>
                      );
                    }

                    const isSelected = selectedCell?.cellKey === cell.cellKey;
                    let surfaceClass = 'border-slate-200 bg-slate-50 text-slate-800';
                    if (cell.vetoed || cell.expectedValue < 0) {
                      surfaceClass = 'border-red-200 bg-red-50/70 text-red-900';
                    } else if (cell.evRatio >= 0.08) {
                      surfaceClass = 'border-emerald-300 bg-emerald-50 text-emerald-950';
                    } else if (cell.evRatio >= 0.02) {
                      surfaceClass = 'border-emerald-200 bg-emerald-50/40 text-emerald-900';
                    } else {
                      surfaceClass = 'border-amber-200 bg-amber-50/50 text-amber-900';
                    }

                    return (
                      <td key={col} className="p-1">
                        <button
                          type="button"
                          onClick={() => setSelectedCell(cell)}
                          className={`w-full rounded-lg border px-2.5 py-2 text-left transition-colors font-mono-tabular ${surfaceClass} ${
                            isSelected ? 'ring-2 ring-slate-900' : 'hover:border-slate-400'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2 font-semibold">
                            <span>{(cell.calibratedSurvivalProb * 100).toFixed(1)}%</span>
                            <span>{cell.vetoed ? 'VETO' : `${cell.expectedValue >= 0 ? '+' : ''}${cell.expectedValue.toFixed(2)}`}</span>
                          </div>
                          <div className="mt-0.5 text-[11px] opacity-80">
                            {cell.barrierOffset}
                          </div>
                        </button>
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {selectedCell && (
        <div className="mt-4 rounded-lg border border-slate-200 bg-slate-50 p-3.5 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-mono-tabular font-semibold text-slate-900 break-all">
              {selectedCell.cellKey}
            </span>
            <span className="font-mono-tabular text-slate-600">
              Break-even {(selectedCell.breakEvenSurvivalProb * 100).toFixed(1)}% · Fixed Stake ${selectedCell.kellyStakeUsd.toFixed(2)} (Locked)
            </span>
          </div>
          {selectedCell.vetoed && selectedCell.vetoReason && (
            <div className="mt-1.5 text-red-700 font-medium">
              Veto Guard: {selectedCell.vetoReason}
            </div>
          )}
        </div>
      )}
    </section>
  );
};
