import React from 'react';

export type WorkspaceTab = 'workspace' | 'scanner' | 'matrix' | 'agents' | 'warroom';

interface TopNavProps {
  activeTab: WorkspaceTab;
  onSelectTab: (tab: WorkspaceTab) => void;
  authorized: boolean;
  activeLoginId: string | null;
  onPrimaryAction: () => void;
  connectingOAuth: boolean;
}

const NAV_ITEMS: Array<{ id: WorkspaceTab; label: string }> = [
  { id: 'workspace', label: 'OAuth & Sync' },
  { id: 'scanner', label: 'NOTOUCH Scanner' },
  { id: 'matrix', label: 'Matrix & Council' },
  { id: 'agents', label: '20 Agents' },
  { id: 'warroom', label: 'War Room' },
];

export const TopNav: React.FC<TopNavProps> = ({
  activeTab,
  onSelectTab,
  authorized,
  activeLoginId,
  onPrimaryAction,
  connectingOAuth,
}) => {
  return (
    <header className="border-b border-slate-200 bg-white">
      <div className="mx-auto flex max-w-[1440px] items-center justify-between gap-8 px-6 py-4">
        <a
          href="#top"
          onClick={(e) => {
            e.preventDefault();
            onSelectTab('workspace');
          }}
          className="text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0"
        >
          NOTOUCH Syndicate
        </a>

        <nav aria-label="Primary navigation" className="hidden md:flex items-center gap-6">
          {NAV_ITEMS.map((item) => {
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onSelectTab(item.id)}
                className={`text-sm font-medium transition-colors whitespace-nowrap shrink-0 py-1 border-b-2 ${
                  active
                    ? 'border-blue-700 text-slate-900'
                    : 'border-transparent text-slate-600 hover:text-slate-900'
                }`}
              >
                {item.label}
              </button>
            );
          })}
        </nav>

        <div className="shrink-0">
          <button
            type="button"
            onClick={onPrimaryAction}
            className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-slate-800 whitespace-nowrap shrink-0"
          >
            {connectingOAuth
              ? 'Connecting (Cancel)'
              : authorized && activeLoginId
                ? `Account ${activeLoginId}`
                : 'Sign in with Deriv'}
          </button>
        </div>
      </div>

      <div className="flex md:hidden items-center gap-4 overflow-x-auto border-t border-slate-100 px-6 py-2">
        {NAV_ITEMS.map((item) => {
          const active = activeTab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onSelectTab(item.id)}
              className={`text-xs font-medium whitespace-nowrap shrink-0 py-1 ${
                active ? 'text-blue-700 underline underline-offset-4' : 'text-slate-600'
              }`}
            >
              {item.label}
            </button>
          );
        })}
      </div>
    </header>
  );
};
