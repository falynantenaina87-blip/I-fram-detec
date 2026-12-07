import type { AppTab, RobotStatusSnapshot, SupabaseStatusSnapshot } from '../types';

interface TopBarProps {
  activeTab: AppTab;
  onSelectTab: (tab: AppTab) => void;
  robotStatus: RobotStatusSnapshot;
  supabaseStatus: SupabaseStatusSnapshot | null;
  onOpenSupabaseWindow: () => void;
  onPrimaryAction: () => void;
}

export function TopBar({
  activeTab,
  onSelectTab,
  robotStatus,
  supabaseStatus,
  onOpenSupabaseWindow,
  onPrimaryAction,
}: TopBarProps) {
  const isBusy = robotStatus.status === 'running' || robotStatus.status === 'paused';

  const navItems: Array<{ id: AppTab; label: string }> = [
    { id: 'robots', label: 'Robots' },
    { id: 'catalog', label: 'Catalogue' },
    { id: 'deploy', label: 'Déploiement' },
  ];

  const supaLabel = supabaseStatus?.ok
    ? `Supabase (${supabaseStatus.lecteursCount})`
    : 'Supabase';

  return (
    <header className="sticky top-0 z-30 border-b border-slate-200 bg-white/95 backdrop-blur-sm">
      <div className="mx-auto flex max-w-7xl items-center justify-between gap-4 px-4 py-3 sm:gap-8 sm:px-6 sm:py-3.5">
        <a
          href="#top"
          onClick={(e) => {
            e.preventDefault();
            onSelectTab('robots');
          }}
          className="font-display text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0"
        >
          MediaIndex
        </a>

        <nav
          aria-label="Navigation principale"
          className="hidden items-center gap-6 md:flex"
        >
          {navItems.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => onSelectTab(item.id)}
              className={`border-b-2 py-1.5 text-sm font-medium transition-colors whitespace-nowrap shrink-0 ${
                activeTab === item.id
                  ? 'border-blue-600 text-slate-900'
                  : 'border-transparent text-slate-600 hover:text-slate-900'
              }`}
            >
              {item.label}
            </button>
          ))}
        </nav>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={onOpenSupabaseWindow}
            className="rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs font-medium tabular-nums text-slate-800 transition-colors hover:bg-slate-50 whitespace-nowrap shrink-0"
          >
            <span
              className={
                supabaseStatus?.ok
                  ? 'text-emerald-700'
                  : supabaseStatus?.configured
                    ? 'text-red-700'
                    : 'text-slate-700'
              }
            >
              {supaLabel}
            </span>
          </button>

          <button
            type="button"
            onClick={onPrimaryAction}
            className={`rounded-lg px-3.5 py-2 text-xs font-medium transition-colors sm:px-4 sm:text-sm whitespace-nowrap shrink-0 ${
              isBusy
                ? 'bg-red-600 text-white hover:bg-red-700'
                : 'bg-blue-600 text-white hover:bg-blue-700'
            }`}
          >
            {isBusy
              ? 'Arrêter le robot'
              : robotStatus.autopilot.mytvFocusMode !== false
                ? 'Lancer MyTV (Max)'
                : 'Lancer le robot'}
          </button>
        </div>
      </div>

      <nav
        aria-label="Navigation mobile"
        className="flex items-center justify-around border-t border-slate-100 px-4 md:hidden"
      >
        {navItems.map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => onSelectTab(item.id)}
            className={`border-b-2 py-2 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
              activeTab === item.id
                ? 'border-blue-600 text-slate-900'
                : 'border-transparent text-slate-600 hover:text-slate-900'
            }`}
          >
            {item.label}
          </button>
        ))}
      </nav>
    </header>
  );
}
