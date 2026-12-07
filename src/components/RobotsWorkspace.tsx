import { useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Bell,
  Bot,
  CheckCircle2,
  Download,
  FileSearch,
  Pause,
  Play,
  RefreshCw,
  Sparkles,
  Square,
  Terminal,
  Trash2,
  Tv,
  Upload,
} from 'lucide-react';
import { SupabaseStatusBar } from './SupabaseStatusWindow';
import { formatDurationFr, formatSpeedFr } from '../utils/progress';
import type {
  CatalogStats,
  RobotNotificationItem,
  RobotStatusSnapshot,
  RuntimeConfigStatus,
  SingleMovieTestResult,
  SupabaseStatusSnapshot,
} from '../types';

interface RobotsWorkspaceProps {
  stats: CatalogStats;
  config: RuntimeConfigStatus;
  robotStatus: RobotStatusSnapshot;
  notifications: RobotNotificationItem[];
  supabaseStatus: SupabaseStatusSnapshot | null;
  supabaseChecking: boolean;
  onRefreshSupabase: () => Promise<void>;
  onOpenSupabaseWindow: () => void;
  engineMode: 'playwright' | 'http';
  onEngineModeChange: (mode: 'playwright' | 'http') => void;
  concurrency: number;
  onConcurrencyChange: (workers: number) => void;
  verifyDeadLinks: boolean;
  onVerifyDeadLinksChange: (val: boolean) => void;
  forceRescan: boolean;
  onForceRescanChange: (val: boolean) => void;
  delayMinSec: number;
  delayMaxSec: number;
  onDelayChange: (minVal: number, maxVal: number) => void;
  onDiscoverSitemap: () => Promise<void>;
  onImportSitemap: (file: File) => Promise<void>;
  onStartBatch: () => Promise<void>;
  onPauseBatch: () => Promise<void>;
  onResumeBatch: () => Promise<void>;
  onStopBatch: () => Promise<void>;
  onStartHealthCheck: (onlyActive: boolean) => Promise<void>;
  onStartQualityCheck: (onlyUnknown: boolean) => Promise<void>;
  onStartMyTvAnime: (onlyMissing: boolean) => Promise<void>;
  onReactivateMyTv: () => Promise<void>;
  onPurgeDeadLinks: () => Promise<void>;
  onTestSingleMovie: (url: string) => Promise<SingleMovieTestResult | null>;
  onUpdateAutopilot: (partial: {
    enabled?: boolean;
    interval_minutes?: number;
    run_health_check?: boolean;
    run_quality_check?: boolean;
    mytv_focus_mode?: boolean;
    engine_mode?: 'playwright' | 'http';
    concurrency?: number;
    delay_min_sec?: number;
    delay_max_sec?: number;
  }) => Promise<void>;
  onRunAutopilotNow: () => Promise<void>;
  onReanalyzeAll: () => Promise<void>;
  onMarkNotificationsRead: () => Promise<void>;
  onClearNotifications: () => Promise<void>;
}

const STATUS_LABELS: Record<RobotStatusSnapshot['status'], string> = {
  idle: 'Prêt',
  running: 'En cours',
  paused: 'En pause',
  completed: 'Terminé',
  stopped: 'Arrêté',
  error: 'Erreur',
};

const INTERVAL_OPTIONS = [
  { value: 30, label: 'Toutes les 30 min' },
  { value: 60, label: 'Toutes les heures' },
  { value: 180, label: 'Toutes les 3 heures' },
  { value: 360, label: 'Toutes les 6 heures' },
  { value: 720, label: 'Toutes les 12 heures' },
  { value: 1440, label: 'Une fois par jour (24 h)' },
];

function formatDateTimeFr(iso: string | null): string {
  if (!iso) return '—';
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return '—';
  return parsed.toLocaleString('fr-FR', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function RobotsWorkspace({
  stats,
  config,
  robotStatus,
  notifications,
  supabaseStatus,
  supabaseChecking,
  onRefreshSupabase,
  onOpenSupabaseWindow,
  engineMode,
  onEngineModeChange,
  concurrency,
  onConcurrencyChange,
  verifyDeadLinks,
  onVerifyDeadLinksChange,
  forceRescan,
  onForceRescanChange,
  delayMinSec,
  delayMaxSec,
  onDelayChange,
  onDiscoverSitemap,
  onImportSitemap,
  onStartBatch,
  onPauseBatch,
  onResumeBatch,
  onStopBatch,
  onStartHealthCheck,
  onStartQualityCheck,
  onStartMyTvAnime,
  onReactivateMyTv,
  onPurgeDeadLinks,
  onTestSingleMovie,
  onUpdateAutopilot,
  onRunAutopilotNow,
  onReanalyzeAll,
  onMarkNotificationsRead,
  onClearNotifications,
}: RobotsWorkspaceProps) {
  const [singleUrl, setSingleUrl] = useState('');
  const [singleLoading, setSingleLoading] = useState(false);
  const [singleResult, setSingleResult] = useState<SingleMovieTestResult | null>(null);
  const [discoverLoading, setDiscoverLoading] = useState(false);
  const [importLoading, setImportLoading] = useState(false);
  const [autopilotBusy, setAutopilotBusy] = useState(false);
  const [confirmPurgeDead, setConfirmPurgeDead] = useState(false);
  const [purgeBusy, setPurgeBusy] = useState(false);
  const [reactivateMyTvBusy, setReactivateMyTvBusy] = useState(false);
  const sitemapFileInputRef = useRef<HTMLInputElement | null>(null);
  const [browserNotifPermission, setBrowserNotifPermission] = useState<string>(() =>
    typeof window !== 'undefined' && 'Notification' in window
      ? window.Notification.permission
      : 'unsupported',
  );

  const isHydrating = Boolean(robotStatus.hydrating);
  const isBusy =
    isHydrating ||
    robotStatus.status === 'running' ||
    robotStatus.status === 'paused' ||
    robotStatus.autopilot.runningCycle;
  const progressPct =
    robotStatus.total > 0
      ? Math.min(100, Math.round((robotStatus.current / robotStatus.total) * 100))
      : 0;

  const { autopilot, unreadNotificationsCount, timing, hydrationProgress } = robotStatus;
  const unitLabel = timing?.unitLabel || 'éléments';
  const speedText = formatSpeedFr(timing?.ratePerSec, unitLabel);
  const elapsedText = timing && timing.elapsedMs > 0 ? formatDurationFr(timing.elapsedMs / 1000) : '—';
  const etaText =
    robotStatus.status === 'running'
      ? timing?.etaSeconds !== null && timing?.etaSeconds !== undefined
        ? `~${formatDurationFr(timing.etaSeconds)}`
        : 'Calcul...'
      : robotStatus.status === 'paused'
        ? timing?.etaSeconds !== null && timing?.etaSeconds !== undefined
          ? `En pause (~${formatDurationFr(timing.etaSeconds)})`
          : 'En pause'
        : robotStatus.status === 'completed'
          ? 'Terminé'
          : robotStatus.status === 'stopped'
            ? 'Arrêté'
            : '—';

  const hydrationPct =
    hydrationProgress && hydrationProgress.total > 0
      ? Math.min(100, Math.round((hydrationProgress.current / hydrationProgress.total) * 100))
      : 0;
  const hydrationPhaseLabel =
    hydrationProgress?.phase === 'lecteurs'
      ? 'Lecteurs'
      : hydrationProgress?.phase === 'sitemap'
        ? 'Sitemap'
        : 'Fiches';

  const handleDiscover = async () => {
    setDiscoverLoading(true);
    try {
      await onDiscoverSitemap();
    } finally {
      setDiscoverLoading(false);
    }
  };

  const handleSitemapFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setImportLoading(true);
    try {
      await onImportSitemap(file);
    } finally {
      setImportLoading(false);
    }
  };

  const handleToggleAutopilot = async () => {
    setAutopilotBusy(true);
    try {
      await onUpdateAutopilot({ enabled: !autopilot.enabled });
    } finally {
      setAutopilotBusy(false);
    }
  };

  const handleRunCycleNow = async () => {
    setAutopilotBusy(true);
    try {
      await onRunAutopilotNow();
    } finally {
      setAutopilotBusy(false);
    }
  };

  const handleReanalyzeAllClick = async () => {
    setAutopilotBusy(true);
    try {
      await onReanalyzeAll();
    } finally {
      setAutopilotBusy(false);
    }
  };

  const handleEnableBrowserNotifications = async () => {
    if (typeof window === 'undefined' || !('Notification' in window)) return;
    try {
      const result = await window.Notification.requestPermission();
      setBrowserNotifPermission(result);
    } catch {
      // Ignore permission rejection
    }
  };

  const handleTestSingle = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!singleUrl.trim()) return;
    setSingleLoading(true);
    try {
      const res = await onTestSingleMovie(singleUrl.trim());
      if (res) {
        setSingleResult(res);
      }
    } finally {
      setSingleLoading(false);
    }
  };

  return (
    <div className="space-y-8">
      {/* En-tête de section + état environnement */}
      <div className="flex flex-col gap-3 border-b border-slate-200 pb-6 md:flex-row md:items-end md:justify-between">
        <div>
          <h1 className="font-display text-2xl font-bold tracking-tight text-slate-900">
            Poste de pilotage des robots
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Autopilote 24/7 avec test automatique sur une fiche avant extraction complète et surveillance des liens vidéo.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3 text-xs text-slate-600">
          <span>
            Source :{' '}
            <strong className={config.sourceConfigured ? 'text-emerald-700' : 'text-amber-700'}>
              {config.sourceConfigured ? config.sourceHost : 'Variable manquante'}
            </strong>
          </span>
          <span aria-hidden="true">·</span>
          <span>
            Cookie :{' '}
            <strong className={config.cookieConfigured ? 'text-emerald-700' : 'text-slate-700'}>
              {config.cookieConfigured
                ? `Configuré (${config.cookieCount})`
                : 'Absent'}
            </strong>
          </span>
          <span aria-hidden="true">·</span>
          <span>
            Stockage :{' '}
            <strong className="text-slate-900">
              {config.supabaseConfigured ? 'SQLite + Supabase' : 'SQLite local'}
            </strong>
          </span>
        </div>
      </div>

      {/* Bandeau KPI (4 colonnes tabulaires) */}
      <section aria-label="Indicateurs de la base">
        <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
          <div className="rounded-xl border border-slate-200 bg-white p-5">
            <p className="text-xs font-medium text-slate-500">Fiches indexées</p>
            <p className="mt-2 font-mono text-3xl font-semibold tabular-nums text-slate-900">
              {stats.total_films}
            </p>
            <p className="mt-1 truncate font-mono text-[11px] tabular-nums text-slate-500">
              {stats.total_films_cinema} films · {stats.total_series_episodes} séries ·{' '}
              {stats.total_animes_episodes} animés
            </p>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-5">
            <p className="text-xs font-medium text-slate-500">Lecteurs extraits</p>
            <p className="mt-2 font-mono text-3xl font-semibold tabular-nums text-slate-900">
              {stats.total_lecteurs}
            </p>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-5">
            <p className="text-xs font-medium text-slate-500">Lecteurs actifs</p>
            <p className="mt-2 font-mono text-3xl font-semibold tabular-nums text-emerald-700">
              {stats.lecteurs_actifs}
            </p>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-5">
            <p className="text-xs font-medium text-slate-500">Liens morts détectés</p>
            <p className="mt-2 font-mono text-3xl font-semibold tabular-nums text-red-700">
              {stats.lecteurs_morts}
            </p>
          </div>
        </div>
      </section>

      <SupabaseStatusBar
        status={supabaseStatus}
        checking={supabaseChecking}
        onRefresh={onRefreshSupabase}
        onOpenWindow={onOpenSupabaseWindow}
      />

      {isHydrating && (
        <div
          role="status"
          className="rounded-xl border border-blue-200 bg-blue-50 px-4 py-3 text-sm text-blue-950"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2.5">
              <RefreshCw className="h-4 w-4 shrink-0 animate-spin text-blue-700" aria-hidden="true" />
              <span>
                Restauration depuis Supabase en cours ({hydrationPhaseLabel}) — les robots démarreront dès la fin du chargement.
              </span>
            </div>
            {hydrationProgress && hydrationProgress.total > 0 && (
              <div className="flex flex-wrap items-center gap-3 font-mono text-xs tabular-nums text-blue-900">
                <span>
                  {hydrationProgress.current}/{hydrationProgress.total} ({hydrationPct}%)
                </span>
                <span>Vitesse : {formatSpeedFr(hydrationProgress.ratePerSec, 'lignes')}</span>
                <span className="font-semibold">
                  Restant : {hydrationProgress.etaSeconds !== null ? `~${formatDurationFr(hydrationProgress.etaSeconds)}` : 'Calcul...'}
                </span>
              </div>
            )}
          </div>
          {hydrationProgress && hydrationProgress.total > 0 && (
            <div className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-blue-200">
              <div
                className="h-full bg-blue-600 transition-all duration-300"
                style={{ width: `${hydrationPct}%` }}
              />
            </div>
          )}
        </div>
      )}

      {/* Autopilote autonome 24/7 + Test initial automatique & Notifications */}
      <section aria-label="Autopilote et notifications">
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          {/* Panneau gauche : Pilotage Autonome 24/7 */}
          <article className="flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-6">
            <div>
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-center gap-2.5">
                  <Bot className="h-5 w-5 text-blue-600 shrink-0" aria-hidden="true" />
                  <div>
                    <h2 className="font-display text-base font-semibold text-slate-900">
                      Mode Autonome 24/7
                    </h2>
                    <p className="mt-0.5 text-xs font-medium">
                      {autopilot.runningCycle ? (
                        <span className="text-blue-700">
                          Cycle autonome en cours
                          {robotStatus.activeRobot !== 'idle' && (
                            <span className="font-mono tabular-nums">
                              {' '}
                              · Restant : {etaText}
                            </span>
                          )}
                        </span>
                      ) : autopilot.enabled ? (
                        <span className="text-emerald-700">Autopilote actif</span>
                      ) : (
                        <span className="text-slate-500">Autopilote en pause</span>
                      )}
                    </p>
                  </div>
                </div>

                {(browserNotifPermission === 'default' || browserNotifPermission === 'granted') && (
                  <button
                    type="button"
                    onClick={handleEnableBrowserNotifications}
                    disabled={browserNotifPermission === 'granted'}
                    className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:cursor-default disabled:text-emerald-700 whitespace-nowrap shrink-0"
                  >
                    {browserNotifPermission === 'granted'
                      ? 'Alertes navigateur actives'
                      : 'Activer alertes navigateur'}
                  </button>
                )}
              </div>

              <p className="mt-3 text-sm leading-relaxed text-slate-600">
                Le serveur enchaîne automatiquement le Sitemap, teste d’abord une fiche pour valider l’accès, puis extrait les nouveautés et contrôle les liens morts selon la fréquence choisie.
              </p>

              <div className="mt-4 space-y-3 border-t border-slate-100 pt-4 text-xs">
                <div className="flex items-center justify-between gap-3">
                  <label htmlFor="autopilot-interval" className="font-medium text-slate-700">
                    Fréquence des cycles
                  </label>
                  <select
                    id="autopilot-interval"
                    value={autopilot.intervalMinutes}
                    disabled={autopilotBusy}
                    onChange={(e) => {
                      const val = Number(e.target.value);
                      void onUpdateAutopilot({ interval_minutes: val });
                    }}
                    className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-800"
                  >
                    {INTERVAL_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>

                <label className="flex items-center gap-2 text-slate-700">
                  <input
                    type="checkbox"
                    checked={autopilot.mytvFocusMode !== false}
                    disabled={autopilotBusy}
                    onChange={(e) => {
                      void onUpdateAutopilot({ mytv_focus_mode: e.target.checked });
                    }}
                    className="h-4 w-4 rounded border-slate-300 text-blue-600"
                  />
                  <span className="font-medium text-slate-900">
                    Focus 100% MyTV (mobiliser le max ×8 ouvriers sur les animés existants)
                  </span>
                </label>

                <label className="flex items-center gap-2 text-slate-700">
                  <input
                    type="checkbox"
                    checked={autopilot.runHealthCheck}
                    disabled={autopilotBusy || autopilot.mytvFocusMode !== false}
                    onChange={(e) => {
                      void onUpdateAutopilot({ run_health_check: e.target.checked });
                    }}
                    className="h-4 w-4 rounded border-slate-300 text-blue-600"
                  />
                  <span>Vérifier automatiquement les liens actifs après l’extraction</span>
                </label>

                <label className="flex items-center gap-2 text-slate-700">
                  <input
                    type="checkbox"
                    checked={autopilot.runQualityCheck}
                    disabled={autopilotBusy || autopilot.mytvFocusMode !== false}
                    onChange={(e) => {
                      void onUpdateAutopilot({ run_quality_check: e.target.checked });
                    }}
                    className="h-4 w-4 rounded border-slate-300 text-blue-600"
                  />
                  <span>Détecter la qualité vidéo (1080p/720p) après le sitemap et l’extraction</span>
                </label>

                <dl className="grid grid-cols-2 gap-3 pt-1">
                  <div>
                    <dt className="text-slate-500">Dernier cycle</dt>
                    <dd className="mt-0.5 font-mono text-xs font-semibold tabular-nums text-slate-900">
                      {formatDateTimeFr(autopilot.lastRunAt)}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-slate-500">Prochain cycle</dt>
                    <dd className="mt-0.5 font-mono text-xs font-semibold tabular-nums text-blue-700">
                      {autopilot.enabled ? formatDateTimeFr(autopilot.nextRunAt) : 'En pause'}
                    </dd>
                  </div>
                </dl>
              </div>
            </div>

            <div className="mt-6 space-y-2">
              <div className="flex flex-col gap-2 sm:flex-row">
                <button
                  type="button"
                  onClick={handleToggleAutopilot}
                  disabled={autopilotBusy}
                  className="inline-flex items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white px-3.5 py-2.5 text-sm font-medium text-slate-900 transition-colors hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap"
                >
                  {autopilot.enabled ? 'Mettre en pause' : 'Activer 24/7'}
                </button>
                <button
                  type="button"
                  onClick={handleRunCycleNow}
                  disabled={isBusy || autopilotBusy}
                  className="inline-flex flex-1 items-center justify-center gap-2 rounded-lg bg-slate-900 px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50 whitespace-nowrap"
                >
                  <RefreshCw
                    className={`h-4 w-4 ${autopilot.runningCycle ? 'animate-spin' : ''}`}
                    aria-hidden="true"
                  />
                  <span>
                    {autopilot.runningCycle
                      ? 'Cycle autonome en cours...'
                      : 'Exécuter un cycle maintenant'}
                  </span>
                </button>
              </div>
              <button
                type="button"
                onClick={handleReanalyzeAllClick}
                disabled={isBusy || autopilotBusy}
                className="inline-flex w-full items-center justify-center gap-2 rounded-lg border border-blue-200 bg-blue-50/70 px-3.5 py-2 text-xs font-medium text-blue-900 transition-colors hover:bg-blue-100 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Tout réanalyser depuis zéro (Sitemaps + Catalogue complet)</span>
              </button>
            </div>
          </article>

          {/* Panneau droit : Test initial automatique & Notifications */}
          <article className="flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-6">
            <div>
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                  <Bell className="h-4 w-4 text-slate-500" aria-hidden="true" />
                  <h2 className="font-display text-base font-semibold text-slate-900">
                    Test automatique &amp; Notifications
                  </h2>
                </div>
                <span className="font-mono text-xs font-medium tabular-nums text-slate-600">
                  {unreadNotificationsCount > 0
                    ? `${unreadNotificationsCount} non lue(s)`
                    : 'À jour'}
                </span>
              </div>

              {/* Résultat du dernier test automatique sur la 1ère fiche */}
              <div className="mt-4">
                {autopilot.preflight ? (
                  <div
                    className={`rounded-lg border p-3.5 text-xs ${
                      autopilot.preflight.ok
                        ? 'border-emerald-200 bg-emerald-50 text-emerald-950'
                        : 'border-amber-200 bg-amber-50 text-amber-950'
                    }`}
                  >
                    <div className="flex items-start gap-2">
                      {autopilot.preflight.ok ? (
                        <CheckCircle2
                          className="mt-0.5 h-4 w-4 shrink-0 text-emerald-700"
                          aria-hidden="true"
                        />
                      ) : (
                        <AlertTriangle
                          className="mt-0.5 h-4 w-4 shrink-0 text-amber-700"
                          aria-hidden="true"
                        />
                      )}
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-2">
                          <p className="font-semibold">{autopilot.preflight.title}</p>
                          <span className="font-mono text-[11px] tabular-nums opacity-75">
                            {formatDateTimeFr(autopilot.preflight.testedAt)}
                          </span>
                        </div>
                        <p className="mt-1 leading-relaxed">{autopilot.preflight.message}</p>
                        {autopilot.preflight.url && (
                          <p className="mt-1 truncate font-mono text-[11px] opacity-80">
                            Fiche testée : {autopilot.preflight.url}
                          </p>
                        )}
                        {!autopilot.preflight.ok && autopilot.preflight.actionHint && (
                          <p className="mt-2 border-t border-amber-200/80 pt-2 font-medium text-amber-950">
                            À régler : {autopilot.preflight.actionHint}
                          </p>
                        )}
                      </div>
                    </div>
                  </div>
                ) : (
                  <div className="rounded-lg border border-slate-200 bg-slate-50 p-3.5 text-xs text-slate-600">
                    Avant chaque lot, le robot teste automatiquement la 1ère fiche : s’il capture les lecteurs il poursuit, sinon il s’arrête et vous indique quoi corriger.
                  </div>
                )}
              </div>

              {/* Historique persistant des notifications */}
              <div className="mt-4">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-slate-700">
                    Alertes récentes
                  </span>
                  <div className="flex items-center gap-3 text-xs">
                    {unreadNotificationsCount > 0 && (
                      <button
                        type="button"
                        onClick={() => void onMarkNotificationsRead()}
                        className="font-medium text-blue-700 hover:underline"
                      >
                        Tout marquer lu
                      </button>
                    )}
                    {notifications.length > 0 && (
                      <button
                        type="button"
                        onClick={() => void onClearNotifications()}
                        className="text-slate-500 hover:text-slate-800 hover:underline"
                      >
                        Effacer
                      </button>
                    )}
                  </div>
                </div>

                {notifications.length === 0 ? (
                  <p className="rounded-lg border border-slate-100 bg-slate-50 px-3 py-4 text-center text-xs text-slate-500">
                    Aucune notification enregistrée pour le moment.
                  </p>
                ) : (
                  <ul className="max-h-48 space-y-2 overflow-y-auto pr-1">
                    {notifications.slice(0, 8).map((item) => {
                      const levelClass =
                        item.level === 'success'
                          ? 'text-emerald-700'
                          : item.level === 'error'
                            ? 'text-red-700'
                            : item.level === 'warning'
                              ? 'text-amber-700'
                              : 'text-blue-700';
                      const levelLabel =
                        item.level === 'success'
                          ? 'Succès'
                          : item.level === 'error'
                            ? 'Échec'
                            : item.level === 'warning'
                              ? 'À régler'
                              : 'Info';
                      return (
                        <li
                          key={item.id}
                          className={`rounded-lg border px-3 py-2.5 text-xs ${
                            item.read
                              ? 'border-slate-200 bg-white'
                              : 'border-blue-200 bg-blue-50/40'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-2 min-w-0">
                              <span className={`font-semibold shrink-0 ${levelClass}`}>
                                {levelLabel}
                              </span>
                              <span className="truncate font-medium text-slate-900">
                                {item.title}
                              </span>
                            </div>
                            <span className="font-mono text-[11px] tabular-nums text-slate-400 shrink-0">
                              {formatDateTimeFr(item.created_at)}
                            </span>
                          </div>
                          <p className="mt-1 text-slate-600">{item.message}</p>
                          {item.action_hint && (
                            <p className="mt-1 font-medium text-slate-800">
                              À régler : {item.action_hint}
                            </p>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            </div>
          </article>
        </div>
      </section>

      {/* Les 4 robots prêts à l'emploi */}
      <section aria-label="Robots disponibles">
        <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
          {/* Robot 1 : Sitemap XML */}
          <article className="flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-6">
            <div>
              <div className="flex items-center justify-between gap-3">
                <h2 className="font-display text-base font-semibold text-slate-900">
                  01. Robot Sitemap XML
                </h2>
                <FileSearch className="h-4 w-4 text-slate-400" aria-hidden="true" />
              </div>
              <p className="mt-2 text-sm leading-relaxed text-slate-600">
                Explore <code className="font-mono text-xs text-slate-800">/sitemap_index.xml</code> et{' '}
                <code className="font-mono text-xs text-slate-800">/sitemap.xml</code> en parallèle (x6), indexe films, séries et animés via{' '}
                <code className="font-mono text-xs text-slate-800">&lt;lastmod&gt;</code>.
              </p>

              <dl className="mt-5 grid grid-cols-2 gap-3 border-t border-slate-100 pt-4 text-xs">
                <div>
                  <dt className="text-slate-500">Sous-sitemaps</dt>
                  <dd className="mt-0.5 font-mono text-sm font-semibold tabular-nums text-slate-900">
                    {robotStatus.sitemapSummary.subSitemapsCount}
                  </dd>
                </div>
                <div>
                  <dt className="text-slate-500">À mettre à jour</dt>
                  <dd className="mt-0.5 font-mono text-sm font-semibold tabular-nums text-blue-700">
                    {robotStatus.sitemapSummary.pendingUpdateCount} /{' '}
                    {robotStatus.sitemapSummary.totalDiscovered}
                  </dd>
                </div>
              </dl>

              {robotStatus.activeRobot === 'sitemap' && (
                <div className="mt-4 rounded-lg border border-blue-100 bg-blue-50/70 px-3 py-2 text-xs">
                  <div className="flex items-center justify-between gap-2 font-mono tabular-nums text-blue-900">
                    <span>
                      {robotStatus.current}/{robotStatus.total} ({progressPct}%)
                    </span>
                    <span className="font-semibold">Restant : {etaText}</span>
                  </div>
                  <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-blue-200">
                    <div
                      className="h-full bg-blue-600 transition-all duration-300"
                      style={{ width: `${progressPct}%` }}
                    />
                  </div>
                  <p className="mt-1 font-mono text-[11px] tabular-nums text-blue-700">
                    Vitesse : {speedText}
                  </p>
                </div>
              )}
            </div>

            <div className="mt-6 space-y-2">
              <button
                type="button"
                onClick={handleDiscover}
                disabled={isBusy || discoverLoading || importLoading}
                className="inline-flex w-full items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-2.5 text-sm font-medium text-slate-900 transition-colors hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <RefreshCw
                  className={`h-4 w-4 ${discoverLoading ? 'animate-spin' : ''}`}
                  aria-hidden="true"
                />
                <span>{discoverLoading ? 'Analyse en cours...' : 'Analyser le Sitemap'}</span>
              </button>

              <div className="grid grid-cols-2 gap-2">
                {robotStatus.sitemapSummary.totalDiscovered > 0 ? (
                  <a
                    href="/api/robots/sitemap/export"
                    download="sitemap_cache.json"
                    className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-100 whitespace-nowrap"
                  >
                    <Download className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Exporter (.json)</span>
                  </a>
                ) : (
                  <button
                    type="button"
                    disabled
                    className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-medium text-slate-400 cursor-not-allowed opacity-60 whitespace-nowrap"
                  >
                    <Download className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Exporter (.json)</span>
                  </button>
                )}

                <input
                  ref={sitemapFileInputRef}
                  type="file"
                  accept=".json,application/json"
                  onChange={handleSitemapFileChange}
                  className="hidden"
                  aria-label="Importer un fichier Sitemap JSON"
                />
                <button
                  type="button"
                  onClick={() => sitemapFileInputRef.current?.click()}
                  disabled={isBusy || discoverLoading || importLoading}
                  className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-50 whitespace-nowrap"
                >
                  <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{importLoading ? 'Import...' : 'Importer (.json)'}</span>
                </button>
              </div>
            </div>
          </article>

          {/* Robot 2 : Extracteur Multi-Lecteurs */}
          <article className="flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-6">
            <div>
              <div className="flex items-center justify-between gap-3">
                <h2 className="font-display text-base font-semibold text-slate-900">
                  02. Robot Extracteur Vidéo
                </h2>
                <Play className="h-4 w-4 text-slate-400" aria-hidden="true" />
              </div>
              <p className="mt-2 text-sm leading-relaxed text-slate-600">
                Parcourt les sélecteurs <code className="font-mono text-xs text-slate-800">&lt;select&gt;</code> et menus serveurs, détecte VO/VF/VOSTFR et bloque les pop-ups.
              </p>

              <div className="mt-4 space-y-3 border-t border-slate-100 pt-4 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="engine-mode-select" className="text-slate-600">
                    Moteur
                  </label>
                  <select
                    id="engine-mode-select"
                    value={engineMode}
                    onChange={(e) =>
                      onEngineModeChange(e.target.value === 'http' ? 'http' : 'playwright')
                    }
                    disabled={isBusy}
                    className="rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-800"
                  >
                    <option value="playwright">
                      Auto-Hybride HTTP + Playwright {config.chromiumAvailable ? '(Prêt)' : '(HTTP seul)'}
                    </option>
                    <option value="http">HTTP / API Rapide (0 RAM Chrome)</option>
                  </select>
                </div>

                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="worker-concurrency-select" className="text-slate-600">
                    Renfort parallèle
                  </label>
                  <select
                    id="worker-concurrency-select"
                    value={concurrency}
                    onChange={(e) => onConcurrencyChange(Number(e.target.value))}
                    disabled={isBusy}
                    className="rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-800"
                  >
                    <option value={1}>1 ouvrier (Prudent)</option>
                    <option value={2}>2 ouvriers (Équilibré)</option>
                    <option value={3}>3 ouvriers (Standard)</option>
                    <option value={4}>4 ouvriers (Rapide)</option>
                    <option value={5}>5 ouvriers (Tous les robots)</option>
                    <option value={6}>6 ouvriers (Turbo · Recommandé Render)</option>
                    <option value={8}>8 ouvriers (Max · Ultra-rapide)</option>
                  </select>
                </div>

                {engineMode === 'playwright' && config.chromiumAvailable && (
                  <p className="text-[11px] leading-snug text-slate-500">
                    Les {concurrency} ouvriers extraient d’abord en HTTP ultra-rapide et n’ouvrent Chromium (1 onglet sécurisé) que si une fiche exige JavaScript.
                  </p>
                )}

                <div className="flex items-center justify-between gap-2">
                  <span className="text-slate-600">Délai aléatoire (sec)</span>
                  <div className="flex items-center gap-1.5 font-mono tabular-nums">
                    <input
                      type="number"
                      aria-label="Délai minimum en secondes"
                      min={0}
                      max={15}
                      step={0.1}
                      value={delayMinSec}
                      disabled={isBusy}
                      onChange={(e) => onDelayChange(Number(e.target.value), delayMaxSec)}
                      className="w-14 rounded-md border border-slate-300 px-2 py-1 text-right text-xs"
                    />
                    <span className="text-slate-400">-</span>
                    <input
                      type="number"
                      aria-label="Délai maximum en secondes"
                      min={0}
                      max={30}
                      step={0.1}
                      value={delayMaxSec}
                      disabled={isBusy}
                      onChange={(e) => onDelayChange(delayMinSec, Number(e.target.value))}
                      className="w-14 rounded-md border border-slate-300 px-2 py-1 text-right text-xs"
                    />
                  </div>
                </div>

                <label className="flex items-center gap-2 text-slate-700">
                  <input
                    type="checkbox"
                    checked={verifyDeadLinks}
                    disabled={isBusy}
                    onChange={(e) => onVerifyDeadLinksChange(e.target.checked)}
                    className="h-4 w-4 rounded border-slate-300 text-blue-600"
                  />
                  <span>Filtrer les liens morts (404/410)</span>
                </label>

                <label className="flex items-center gap-2 text-slate-700">
                  <input
                    type="checkbox"
                    checked={forceRescan}
                    disabled={isBusy}
                    onChange={(e) => onForceRescanChange(e.target.checked)}
                    className="h-4 w-4 rounded border-slate-300 text-blue-600"
                  />
                  <span>Ignorer le cache &lt;lastmod&gt;</span>
                </label>

                {robotStatus.activeRobot === 'extractor' && (
                  <div className="rounded-lg border border-blue-100 bg-blue-50/70 px-3 py-2 text-xs">
                    <div className="flex items-center justify-between gap-2 font-mono tabular-nums text-blue-900">
                      <span>
                        {robotStatus.current}/{robotStatus.total} ({progressPct}%)
                      </span>
                      <span className="font-semibold">Restant : {etaText}</span>
                    </div>
                    <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-blue-200">
                      <div
                        className="h-full bg-blue-600 transition-all duration-300"
                        style={{ width: `${progressPct}%` }}
                      />
                    </div>
                    <p className="mt-1 font-mono text-[11px] tabular-nums text-blue-700">
                      Vitesse : {speedText} · Écoulé : {elapsedText}
                    </p>
                  </div>
                )}
              </div>
            </div>

            <div className="mt-6 flex items-center gap-2">
              {!isBusy || isHydrating ? (
                <button
                  type="button"
                  onClick={onStartBatch}
                  disabled={isHydrating || robotStatus.sitemapSummary.totalDiscovered === 0}
                  className="inline-flex flex-1 items-center justify-center gap-2 rounded-lg bg-blue-600 px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-slate-200 disabled:text-slate-500"
                >
                  <Play className="h-4 w-4" aria-hidden="true" />
                  <span>Démarrer l’extraction</span>
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={robotStatus.status === 'paused' ? onResumeBatch : onPauseBatch}
                    className="inline-flex flex-1 items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white px-3 py-2.5 text-sm font-medium text-slate-900 hover:bg-slate-50"
                  >
                    {robotStatus.status === 'paused' ? (
                      <>
                        <Play className="h-4 w-4" aria-hidden="true" />
                        <span>Reprendre</span>
                      </>
                    ) : (
                      <>
                        <Pause className="h-4 w-4" aria-hidden="true" />
                        <span>Pause</span>
                      </>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={onStopBatch}
                    className="inline-flex items-center justify-center gap-2 rounded-lg bg-red-600 px-3 py-2.5 text-sm font-medium text-white hover:bg-red-700"
                  >
                    <Square className="h-4 w-4" aria-hidden="true" />
                    <span>Arrêter</span>
                  </button>
                </>
              )}
            </div>
          </article>

          {/* Robot 3 : Vérificateur de Liens Morts */}
          <article className="flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-6">
            <div>
              <div className="flex items-center justify-between gap-3">
                <h2 className="font-display text-base font-semibold text-slate-900">
                  03. Robot Contrôle Santé
                </h2>
                <Activity className="h-4 w-4 text-slate-400" aria-hidden="true" />
              </div>
              <p className="mt-2 text-sm leading-relaxed text-slate-600">
                Audite les iframes stockées en base pour détecter les erreurs HTTP 404/410 et les
                lecteurs expirés (« File is no longer available »).
              </p>

              <dl className="mt-5 grid grid-cols-2 gap-3 border-t border-slate-100 pt-4 text-xs">
                <div>
                  <dt className="text-slate-500">À vérifier</dt>
                  <dd className="mt-0.5 font-mono text-sm font-semibold tabular-nums text-slate-900">
                    {stats.total_lecteurs}
                  </dd>
                </div>
                <div>
                  <dt className="text-slate-500">Taux actif</dt>
                  <dd className="mt-0.5 font-mono text-sm font-semibold tabular-nums text-emerald-700">
                    {stats.total_lecteurs > 0
                      ? `${Math.round((stats.lecteurs_actifs / stats.total_lecteurs) * 100)}%`
                      : '—'}
                  </dd>
                </div>
              </dl>

              {robotStatus.activeRobot === 'health_check' && (
                <div className="mt-4 rounded-lg border border-blue-100 bg-blue-50/70 px-3 py-2 text-xs">
                  <div className="flex items-center justify-between gap-2 font-mono tabular-nums text-blue-900">
                    <span>
                      {robotStatus.current}/{robotStatus.total} ({progressPct}%)
                    </span>
                    <span className="font-semibold">Restant : {etaText}</span>
                  </div>
                  <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-blue-200">
                    <div
                      className="h-full bg-blue-600 transition-all duration-300"
                      style={{ width: `${progressPct}%` }}
                    />
                  </div>
                  <p className="mt-1 font-mono text-[11px] tabular-nums text-blue-700">
                    Vitesse : {speedText}
                  </p>
                </div>
              )}
            </div>

            <div className="mt-6 space-y-2.5">
              <div className="flex flex-col gap-2 sm:flex-row">
                <button
                  type="button"
                  onClick={() => onStartHealthCheck(true)}
                  disabled={isBusy || stats.lecteurs_actifs === 0}
                  className="inline-flex flex-1 items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white px-3 py-2.5 text-sm font-medium text-slate-900 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <span>Vérifier actifs</span>
                </button>
                <button
                  type="button"
                  onClick={() => onStartHealthCheck(false)}
                  disabled={isBusy || stats.total_lecteurs === 0}
                  className="inline-flex flex-1 items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white px-3 py-2.5 text-sm font-medium text-slate-900 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <span>Tout auditer</span>
                </button>
              </div>

              {stats.lecteurs_morts > 0 && (
                confirmPurgeDead ? (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-900">
                    <span className="font-medium">
                      Supprimer {stats.lecteurs_morts} lien(s) mort(s) ?
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={isBusy || purgeBusy}
                        onClick={async () => {
                          setPurgeBusy(true);
                          try {
                            await onPurgeDeadLinks();
                          } finally {
                            setPurgeBusy(false);
                            setConfirmPurgeDead(false);
                          }
                        }}
                        className="rounded-md bg-red-600 px-2.5 py-1 font-medium text-white hover:bg-red-700 disabled:opacity-50"
                      >
                        {purgeBusy ? 'Suppression...' : 'Confirmer'}
                      </button>
                      <button
                        type="button"
                        disabled={purgeBusy}
                        onClick={() => setConfirmPurgeDead(false)}
                        className="rounded-md border border-slate-300 bg-white px-2.5 py-1 font-medium text-slate-700 hover:bg-slate-50"
                      >
                        Annuler
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmPurgeDead(true)}
                    disabled={isBusy || purgeBusy}
                    className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-red-200 bg-red-50/60 px-3 py-2 text-xs font-medium text-red-700 transition-colors hover:bg-red-100 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Purger {stats.lecteurs_morts} lien(s) mort(s) (libère Supabase)</span>
                  </button>
                )
              )}
            </div>
          </article>

          {/* Robot 4 : Détecteur de Qualité Vidéo */}
          <article className="flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-6">
            <div>
              <div className="flex items-center justify-between gap-3">
                <h2 className="font-display text-base font-semibold text-slate-900">
                  04. Robot Détecteur de Qualité
                </h2>
                <Sparkles className="h-4 w-4 text-slate-400" aria-hidden="true" />
              </div>
              <p className="mt-2 text-sm leading-relaxed text-slate-600">
                Analyse les lecteurs actifs déjà en base (tags + manifestes <code className="font-mono text-xs text-slate-800">.m3u8</code> en parallèle x14) sans ré-analyser les 99k fiches.
              </p>

              <dl className="mt-5 grid grid-cols-2 gap-3 border-t border-slate-100 pt-4 text-xs">
                <div>
                  <dt className="text-slate-500">Résolution vérifiée</dt>
                  <dd className="mt-0.5 font-mono text-sm font-semibold tabular-nums text-slate-900">
                    {stats.lecteurs_qualite_connue} / {stats.lecteurs_actifs}
                  </dd>
                </div>
                <div>
                  <dt className="text-slate-500">Flux HD+ (720p/1080p/4K)</dt>
                  <dd className="mt-0.5 font-mono text-sm font-semibold tabular-nums text-blue-700">
                    {stats.lecteurs_hd_ou_plus}
                  </dd>
                </div>
              </dl>

              {robotStatus.activeRobot === 'quality_check' && (
                <div className="mt-4 rounded-lg border border-blue-100 bg-blue-50/70 px-3 py-2 text-xs">
                  <div className="flex items-center justify-between gap-2 font-mono tabular-nums text-blue-900">
                    <span>
                      {robotStatus.current}/{robotStatus.total} ({progressPct}%)
                    </span>
                    <span className="font-semibold">Restant : {etaText}</span>
                  </div>
                  <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-blue-200">
                    <div
                      className="h-full bg-blue-600 transition-all duration-300"
                      style={{ width: `${progressPct}%` }}
                    />
                  </div>
                  <p className="mt-1 font-mono text-[11px] tabular-nums text-blue-700">
                    Vitesse : {speedText} · Identifiées : {robotStatus.playersSaved}
                  </p>
                </div>
              )}
            </div>

            <div className="mt-6 flex flex-col gap-2 sm:flex-row">
              {robotStatus.activeRobot === 'quality_check' &&
              (robotStatus.status === 'running' || robotStatus.status === 'paused') ? (
                <>
                  <button
                    type="button"
                    onClick={robotStatus.status === 'paused' ? onResumeBatch : onPauseBatch}
                    className="inline-flex flex-1 items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white px-3 py-2.5 text-sm font-medium text-slate-900 hover:bg-slate-50"
                  >
                    {robotStatus.status === 'paused' ? (
                      <>
                        <Play className="h-4 w-4" aria-hidden="true" />
                        <span>Reprendre</span>
                      </>
                    ) : (
                      <>
                        <Pause className="h-4 w-4" aria-hidden="true" />
                        <span>Pause</span>
                      </>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={onStopBatch}
                    className="inline-flex items-center justify-center gap-2 rounded-lg bg-red-600 px-3 py-2.5 text-sm font-medium text-white hover:bg-red-700"
                  >
                    <Square className="h-4 w-4" aria-hidden="true" />
                    <span>Arrêter</span>
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => onStartQualityCheck(true)}
                    disabled={
                      isBusy ||
                      stats.lecteurs_actifs === 0 ||
                      stats.lecteurs_qualite_connue >= stats.lecteurs_actifs
                    }
                    className="inline-flex flex-1 items-center justify-center gap-2 rounded-lg bg-slate-900 px-3 py-2.5 text-sm font-medium text-white hover:bg-slate-800 disabled:cursor-not-allowed disabled:bg-slate-200 disabled:text-slate-500"
                  >
                    <span>Analyser inconnus</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => onStartQualityCheck(false)}
                    disabled={isBusy || stats.lecteurs_actifs === 0}
                    className="inline-flex flex-1 items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white px-3 py-2.5 text-sm font-medium text-slate-900 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <span>Tout ré-analyser</span>
                  </button>
                </>
              )}
            </div>
          </article>

          {/* Robot 5 : Récupération ciblée MyTV (Animés existants uniquement) */}
          <article className="flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-6 md:col-span-2">
            <div>
              <div className="flex items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2.5">
                  <h2 className="font-display text-base font-semibold text-slate-900">
                    05. Robot MyTV Animés (Existants uniquement)
                  </h2>
                  {autopilot.mytvFocusMode !== false && (
                    <span className="rounded-md bg-blue-50 px-2 py-0.5 font-mono text-[11px] font-semibold text-blue-800">
                      Focus actif · Max ×8 ouvriers
                    </span>
                  )}
                </div>
                <Tv className="h-4 w-4 text-slate-400" aria-hidden="true" />
              </div>
              <p className="mt-2 text-sm leading-relaxed text-slate-600">
                Extrait uniquement le lecteur <strong>MyTV</strong> sur les animés déjà présents en base sans retraiter le sitemap et sans toucher aux autres lecteurs ni aux titres. Les liens MyTV restent toujours actifs (protection anti-pub et double-clic automatique sur les redirections).
              </p>

              <dl className="mt-5 grid grid-cols-2 gap-3 border-t border-slate-100 pt-4 text-xs sm:grid-cols-3">
                <div>
                  <dt className="text-slate-500">Animés avec MyTV</dt>
                  <dd className="mt-0.5 font-mono text-sm font-semibold tabular-nums text-slate-900">
                    {stats.animes_avec_mytv ?? 0} / {stats.total_animes_episodes}
                  </dd>
                </div>
                <div>
                  <dt className="text-slate-500">Lecteurs MyTV actifs</dt>
                  <dd className="mt-0.5 font-mono text-sm font-semibold tabular-nums text-emerald-700">
                    {stats.mytv_actifs ?? 0}
                  </dd>
                </div>
                <div>
                  <dt className="text-slate-500">MyTV marqués morts</dt>
                  <dd className="mt-0.5 font-mono text-sm font-semibold tabular-nums text-slate-700">
                    {stats.mytv_morts ?? 0}
                  </dd>
                </div>
              </dl>

              {robotStatus.activeRobot === 'mytv_anime' && (
                <div className="mt-4 rounded-lg border border-blue-100 bg-blue-50/70 px-3 py-2 text-xs">
                  <div className="flex items-center justify-between gap-2 font-mono tabular-nums text-blue-900">
                    <span>
                      {robotStatus.current}/{robotStatus.total} ({progressPct}%)
                    </span>
                    <span className="font-semibold">Restant : {etaText}</span>
                  </div>
                  <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-blue-200">
                    <div
                      className="h-full bg-blue-600 transition-all duration-300"
                      style={{ width: `${progressPct}%` }}
                    />
                  </div>
                  <p className="mt-1 font-mono text-[11px] tabular-nums text-blue-700">
                    Vitesse : {speedText} · Écoulé : {elapsedText} · MyTV sauvés : {robotStatus.playersSaved}
                  </p>
                </div>
              )}
            </div>

            <div className="mt-6 space-y-2.5">
              {robotStatus.activeRobot === 'mytv_anime' &&
              (robotStatus.status === 'running' || robotStatus.status === 'paused') ? (
                <div className="flex flex-col gap-2 sm:flex-row">
                  <button
                    type="button"
                    onClick={robotStatus.status === 'paused' ? onResumeBatch : onPauseBatch}
                    className="inline-flex flex-1 items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white px-3 py-2.5 text-sm font-medium text-slate-900 hover:bg-slate-50"
                  >
                    {robotStatus.status === 'paused' ? (
                      <>
                        <Play className="h-4 w-4" aria-hidden="true" />
                        <span>Reprendre</span>
                      </>
                    ) : (
                      <>
                        <Pause className="h-4 w-4" aria-hidden="true" />
                        <span>Pause</span>
                      </>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={onStopBatch}
                    className="inline-flex items-center justify-center gap-2 rounded-lg bg-red-600 px-3 py-2.5 text-sm font-medium text-white hover:bg-red-700"
                  >
                    <Square className="h-4 w-4" aria-hidden="true" />
                    <span>Arrêter</span>
                  </button>
                </div>
              ) : (
                <div className="flex flex-col gap-2 sm:flex-row">
                  <button
                    type="button"
                    onClick={() => onStartMyTvAnime(true)}
                    disabled={
                      isBusy ||
                      stats.total_animes_episodes === 0 ||
                      (stats.animes_avec_mytv ?? 0) >= stats.total_animes_episodes
                    }
                    className="inline-flex flex-1 items-center justify-center gap-2 rounded-lg bg-slate-900 px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-slate-800 disabled:cursor-not-allowed disabled:bg-slate-200 disabled:text-slate-500"
                  >
                    <Tv className="h-4 w-4" aria-hidden="true" />
                    <span>
                      {autopilot.mytvFocusMode !== false
                        ? 'Compléter animés sans MyTV (Max ×8)'
                        : 'Compléter animés sans MyTV'}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => onStartMyTvAnime(false)}
                    disabled={isBusy || stats.total_animes_episodes === 0}
                    className="inline-flex flex-1 items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-2.5 text-sm font-medium text-slate-900 transition-colors hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <span>
                      {autopilot.mytvFocusMode !== false
                        ? 'Scanner tous les animés existants (Max ×8)'
                        : 'Scanner tous les animés existants'}
                    </span>
                  </button>
                </div>
              )}

              {(stats.mytv_morts ?? 0) > 0 && (
                <button
                  type="button"
                  disabled={isBusy || reactivateMyTvBusy}
                  onClick={async () => {
                    setReactivateMyTvBusy(true);
                    try {
                      await onReactivateMyTv();
                    } finally {
                      setReactivateMyTvBusy(false);
                    }
                  }}
                  className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-emerald-200 bg-emerald-50/70 px-3 py-2 text-xs font-medium text-emerald-800 transition-colors hover:bg-emerald-100 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>
                    {reactivateMyTvBusy
                      ? 'Réactivation en cours...'
                      : `Réactiver ${stats.mytv_morts} lecteur(s) MyTV marqué(s) mort(s)`}
                  </span>
                </button>
              )}
            </div>
          </article>
        </div>
      </section>

      {/* Test unitaire sur un seul film */}
      <section className="rounded-xl border border-slate-200 bg-white p-6">
        <h2 className="font-display text-base font-semibold text-slate-900">
          Test rapide sur une fiche média
        </h2>
        <p className="mt-1 text-sm text-slate-600">
          Validez le robot sur une URL <code className="font-mono text-xs">/anime/...</code> ou{' '}
          <code className="font-mono text-xs">/film/...</code> avant de lancer un traitement complet sur tout le sitemap.
        </p>

        <form onSubmit={handleTestSingle} className="mt-4 flex flex-col gap-3 sm:flex-row">
          <label htmlFor="single-movie-url" className="sr-only">
            URL de la fiche média à tester
          </label>
          <input
            id="single-movie-url"
            type="url"
            value={singleUrl}
            onChange={(e) => setSingleUrl(e.target.value)}
            placeholder="https://votre-source.example/anime/nom/episode-01-vostfr/"
            className="flex-1 rounded-lg border border-slate-300 px-3.5 py-2.5 font-mono text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none"
          />
          <button
            type="submit"
            disabled={singleLoading || isBusy || !singleUrl.trim()}
            className="rounded-lg bg-slate-900 px-5 py-2.5 text-sm font-medium text-white transition-colors hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            {singleLoading ? 'Extraction...' : 'Tester cette fiche'}
          </button>
        </form>

        {singleResult && (
          <div className="mt-6 border-t border-slate-200 pt-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="font-display text-sm font-semibold text-slate-900">
                  {singleResult.titre}
                </h3>
                <p className="mt-0.5 text-xs text-slate-500">
                  TMDB : <span className="font-mono">{singleResult.tmdbId || 'N/A'}</span>
                  <span className="mx-2" aria-hidden="true">·</span>
                  <span>{singleResult.lecteurs.length} lecteur(s) capturé(s)</span>
                </p>
              </div>
            </div>

            {singleResult.lecteurs.length > 0 ? (
              <div className="mt-4 overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 text-slate-500">
                      <th className="py-2 pr-4 font-medium">Serveur</th>
                      <th className="py-2 pr-4 font-medium">Langue</th>
                      <th className="py-2 pr-4 font-medium">Qualité</th>
                      <th className="py-2 pr-4 font-medium">URL Iframe</th>
                      <th className="py-2 font-medium">Statut</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {singleResult.lecteurs.map((l) => (
                      <tr key={l.url_iframe}>
                        <td className="py-2.5 pr-4 font-medium text-slate-900">{l.nom_serveur}</td>
                        <td className="py-2.5 pr-4 font-mono text-slate-700">{l.langue}</td>
                        <td className="py-2.5 pr-4 font-mono font-medium text-blue-700">
                          {l.qualite || 'Inconnue'}
                        </td>
                        <td className="max-w-md truncate py-2.5 pr-4 font-mono text-slate-600">
                          {l.url_iframe}
                        </td>
                        <td className="py-2.5">
                          <span
                            className={`font-medium ${
                              l.statut === 'actif' ? 'text-emerald-700' : 'text-red-700'
                            }`}
                          >
                            {l.statut === 'actif' ? 'Actif' : `Mort (${l.detail})`}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="mt-3 text-xs text-slate-500">
                Aucun lecteur détecté sur cette fiche.
              </p>
            )}
          </div>
        )}
      </section>

      {/* Progression et Console en direct */}
      <section className="rounded-xl border border-slate-200 bg-white p-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-2.5">
            <Terminal className="h-4 w-4 text-slate-500" aria-hidden="true" />
            <h2 className="font-display text-base font-semibold text-slate-900">
              Suivi d’exécution en direct
            </h2>
          </div>
          <div className="flex flex-wrap items-center gap-4 text-xs text-slate-600 font-mono tabular-nums">
            <span>
              État : <strong className="text-slate-900">{STATUS_LABELS[robotStatus.status]}</strong>
            </span>
            {robotStatus.workersActive > 0 && (
              <span className="text-blue-700">
                Renfort : x{robotStatus.workersActive}
              </span>
            )}
            <span>
              Progression : {robotStatus.current}/{robotStatus.total} ({progressPct}%)
            </span>
            <span>Vitesse : {speedText}</span>
            <span>Écoulé : {elapsedText}</span>
            <span className="font-semibold text-blue-700">Restant estimé : {etaText}</span>
            <span>Ignorés : {robotStatus.skipped}</span>
            <span>Sauvés : {robotStatus.playersSaved}</span>
            <span>Erreurs : {robotStatus.errors}</span>
          </div>
        </div>

        <div className="mt-4 h-2 w-full overflow-hidden rounded-full bg-slate-100">
          <div
            className="h-full bg-blue-600 transition-all duration-300"
            style={{ width: `${progressPct}%` }}
          />
        </div>

        {robotStatus.currentUrl && (
          <p className="mt-2 truncate font-mono text-xs text-slate-500">
            Cible courante : {robotStatus.currentUrl}
          </p>
        )}

        <div
          role="log"
          aria-live="polite"
          className="mt-4 h-56 overflow-y-auto rounded-lg border border-slate-200 bg-slate-950 p-4 font-mono text-xs leading-relaxed text-slate-200"
        >
          {robotStatus.logs.length === 0 ? (
            <span className="text-slate-500">Aucun événement enregistré.</span>
          ) : (
            robotStatus.logs.map((line, index) => (
              <div key={`${index}-${line.slice(0, 16)}`} className="whitespace-pre-wrap">
                {line}
              </div>
            ))
          )}
        </div>
      </section>
    </div>
  );
}
