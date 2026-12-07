import { useCallback, useEffect, useRef, useState } from 'react';
import { TopBar } from './components/TopBar';
import { RobotsWorkspace } from './components/RobotsWorkspace';
import { CatalogExplorer } from './components/CatalogExplorer';
import { DeployConfigView } from './components/DeployConfigView';
import { SupabaseStatusDialog } from './components/SupabaseStatusWindow';
import type {
  AppTab,
  CatalogLinkRow,
  CatalogStats,
  FilmWithLecteurs,
  RobotNotificationItem,
  RobotStatusSnapshot,
  RuntimeConfigStatus,
  SingleMovieTestResult,
  SupabaseStatusSnapshot,
} from './types';

const INITIAL_STATS: CatalogStats = {
  total_films: 0,
  total_films_cinema: 0,
  total_series_episodes: 0,
  total_animes_episodes: 0,
  total_lecteurs: 0,
  lecteurs_actifs: 0,
  lecteurs_morts: 0,
  lecteurs_qualite_connue: 0,
  lecteurs_hd_ou_plus: 0,
  mytv_actifs: 0,
  mytv_morts: 0,
  animes_avec_mytv: 0,
};

const INITIAL_CONFIG: RuntimeConfigStatus = {
  sourceConfigured: false,
  sourceHost: null,
  cookieConfigured: false,
  cookieCount: 0,
  supabaseConfigured: false,
  chromiumAvailable: false,
  webhookConfigured: false,
};

const INITIAL_ROBOT_STATUS: RobotStatusSnapshot = {
  activeRobot: 'idle',
  status: 'idle',
  hydrating: false,
  current: 0,
  total: 0,
  skipped: 0,
  errors: 0,
  playersSaved: 0,
  deadDetected: 0,
  workersActive: 0,
  workersConfigured: 3,
  currentUrl: '',
  timing: {
    elapsedMs: 0,
    ratePerSec: null,
    etaSeconds: null,
    unitLabel: 'éléments',
  },
  sitemapSummary: {
    subSitemapsCount: 0,
    totalDiscovered: 0,
    pendingUpdateCount: 0,
    lastDiscoveredAt: null,
  },
  autopilot: {
    enabled: true,
    runningCycle: false,
    intervalMinutes: 360,
    runHealthCheck: true,
    runQualityCheck: true,
    mytvFocusMode: true,
    engineMode: 'playwright',
    concurrency: 3,
    delayMinSec: 2,
    delayMaxSec: 4,
    lastRunAt: null,
    nextRunAt: null,
    preflight: null,
  },
  unreadNotificationsCount: 0,
  logs: [],
};

export default function App() {
  const [activeTab, setActiveTab] = useState<AppTab>('robots');
  const [stats, setStats] = useState<CatalogStats>(INITIAL_STATS);
  const [config, setConfig] = useState<RuntimeConfigStatus>(INITIAL_CONFIG);
  const [robotStatus, setRobotStatus] = useState<RobotStatusSnapshot>(INITIAL_ROBOT_STATUS);
  const [notifications, setNotifications] = useState<RobotNotificationItem[]>([]);

  const [films, setFilms] = useState<FilmWithLecteurs[]>([]);
  const [links, setLinks] = useState<CatalogLinkRow[]>([]);
  const [catalogTotalFilms, setCatalogTotalFilms] = useState(0);
  const [catalogTotalLecteurs, setCatalogTotalLecteurs] = useState(0);
  const [catalogPage, setCatalogPage] = useState(1);
  const [catalogTotalPages, setCatalogTotalPages] = useState(1);
  const [catalogViewMode, setCatalogViewMode] = useState<'films' | 'links'>('films');
  const [languages, setLanguages] = useState<string[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(false);

  const [search, setSearch] = useState('');
  const [mediaType, setMediaType] = useState('Tous');
  const [langue, setLangue] = useState('Toutes');
  const [statut, setStatut] = useState('Tous');

  const [engineMode, setEngineMode] = useState<'playwright' | 'http'>('playwright');
  const [concurrency, setConcurrency] = useState(3);
  const [verifyDeadLinks, setVerifyDeadLinks] = useState(true);
  const [forceRescan, setForceRescan] = useState(false);
  const [delayMinSec, setDelayMinSec] = useState(2);
  const [delayMaxSec, setDelayMaxSec] = useState(4);

  const [banner, setBanner] = useState<{ kind: 'error' | 'info'; message: string } | null>(null);
  const [supabaseStatus, setSupabaseStatus] = useState<SupabaseStatusSnapshot | null>(null);
  const [supabaseChecking, setSupabaseChecking] = useState(false);
  const [supabaseModalOpen, setSupabaseModalOpen] = useState(false);
  const [supabaseSyncing, setSupabaseSyncing] = useState(false);
  const [supabaseSyncFeedback, setSupabaseSyncFeedback] = useState<string | null>(null);

  const lastSeenNotifIdRef = useRef<number | null>(null);
  const hydratedSettingsRef = useRef(false);

  const checkSupabaseStatus = useCallback(async (): Promise<SupabaseStatusSnapshot> => {
    setSupabaseChecking(true);
    try {
      const res = await fetch('/api/config/test-supabase');
      const data = (await res.json()) as SupabaseStatusSnapshot;
      setSupabaseStatus(data);
      return data;
    } catch {
      const fallback: SupabaseStatusSnapshot = {
        ok: false,
        configured: false,
        projectHost: null,
        filmsCount: 0,
        lecteursCount: 0,
        activeLecteursCount: 0,
        checkedAt: new Date().toISOString(),
        error: 'Impossible de contacter le serveur.',
      };
      setSupabaseStatus(fallback);
      return fallback;
    } finally {
      setSupabaseChecking(false);
    }
  }, []);

  const syncSupabaseNow = useCallback(async () => {
    setSupabaseSyncing(true);
    setSupabaseSyncFeedback(null);
    try {
      const res = await fetch('/api/catalog/sync-supabase', { method: 'POST' });
      const data = (await res.json()) as {
        filmsSynced: number;
        lecteursSynced: number;
        errors: string[];
      };
      if (data.errors.length === 0) {
        setSupabaseSyncFeedback(
          `Synchronisation terminée : ${data.filmsSynced} fiche(s) et ${data.lecteursSynced} flux envoyés.`,
        );
      } else {
        setSupabaseSyncFeedback(`Synchronisation partielle : ${data.errors[0]}`);
      }
      await checkSupabaseStatus();
      return data;
    } finally {
      setSupabaseSyncing(false);
    }
  }, [checkSupabaseStatus]);

  const fetchConfigAndRobotStatus = useCallback(async () => {
    try {
      const [cfgRes, robotRes, notifRes] = await Promise.all([
        fetch('/api/config/status'),
        fetch('/api/robots/status'),
        fetch('/api/notifications'),
      ]);
      if (cfgRes.ok) {
        setConfig((await cfgRes.json()) as RuntimeConfigStatus);
      }
      if (robotRes.ok) {
        const snap = (await robotRes.json()) as RobotStatusSnapshot;
        setRobotStatus(snap);
        if (!hydratedSettingsRef.current) {
          hydratedSettingsRef.current = true;
          setEngineMode(snap.autopilot.engineMode);
          setConcurrency(snap.autopilot.concurrency);
          setDelayMinSec(snap.autopilot.delayMinSec);
          setDelayMaxSec(snap.autopilot.delayMaxSec);
        }
      }
      if (notifRes.ok) {
        const notifData = (await notifRes.json()) as { notifications?: RobotNotificationItem[] };
        const items = notifData.notifications || [];
        setNotifications(items);

        if (items.length > 0) {
          const newest = items[0];
          if (
            lastSeenNotifIdRef.current !== null &&
            newest.id > lastSeenNotifIdRef.current &&
            !newest.read &&
            typeof window !== 'undefined' &&
            'Notification' in window &&
            window.Notification.permission === 'granted'
          ) {
            try {
              const body = newest.action_hint
                ? `${newest.message} — À régler : ${newest.action_hint}`
                : newest.message;
              new window.Notification(`MediaIndex : ${newest.title}`, { body });
            } catch {
              // Ignore restricted notification contexts
            }
          }
          lastSeenNotifIdRef.current = newest.id;
        }
      }
    } catch {
      // Ignore transient polling hiccup
    }
  }, []);

  const fetchStatsOnly = useCallback(async () => {
    try {
      const res = await fetch('/api/stats');
      if (res.ok) {
        const data = (await res.json()) as { stats: CatalogStats; languages: string[] };
        setStats(data.stats);
        setLanguages(data.languages);
      }
    } catch {
      // Ignore transient polling hiccup
    }
  }, []);

  const fetchCatalog = useCallback(async () => {
    setCatalogLoading(true);
    try {
      const params = new URLSearchParams({
        search,
        langue,
        statut,
        type: mediaType,
        mode: catalogViewMode,
        page: String(catalogPage),
        pageSize: '100',
      });
      const res = await fetch(`/api/catalog?${params.toString()}`);
      if (res.ok) {
        const data = (await res.json()) as {
          films: FilmWithLecteurs[];
          links: CatalogLinkRow[];
          totalFilms: number;
          totalLecteurs: number;
          page: number;
          totalPages: number;
          stats: CatalogStats;
          languages: string[];
        };
        setFilms(data.films || []);
        setLinks(data.links || []);
        setCatalogTotalFilms(Number(data.totalFilms) || 0);
        setCatalogTotalLecteurs(Number(data.totalLecteurs) || 0);
        setCatalogTotalPages(Math.max(1, Number(data.totalPages) || 1));
        setStats(data.stats);
        setLanguages(data.languages);
      }
    } finally {
      setCatalogLoading(false);
    }
  }, [search, langue, statut, mediaType, catalogViewMode, catalogPage]);

  useEffect(() => {
    void fetchConfigAndRobotStatus();
    void checkSupabaseStatus();
    void fetchStatsOnly();
  }, [fetchConfigAndRobotStatus, checkSupabaseStatus, fetchStatsOnly]);

  useEffect(() => {
    if (activeTab === 'catalog') {
      void fetchCatalog();
    }
  }, [activeTab, fetchCatalog]);

  const fetchRobotStatusOnly = useCallback(async () => {
    try {
      const robotRes = await fetch('/api/robots/status');
      if (robotRes.ok) {
        const snap = (await robotRes.json()) as RobotStatusSnapshot;
        setRobotStatus(snap);
      }
    } catch {
      // Ignore transient polling hiccup
    }
  }, []);

  // Polling temps réel léger pendant exécution (évite de re-télécharger tout le catalogue chaque seconde)
  const prevRunningRef = useRef(false);
  useEffect(() => {
    const robotBusy =
      robotStatus.status === 'running' ||
      robotStatus.status === 'paused' ||
      robotStatus.autopilot.runningCycle ||
      supabaseSyncing;
    const active = robotBusy || Boolean(robotStatus.hydrating);
    if (!active) {
      if (prevRunningRef.current) {
        prevRunningRef.current = false;
        void fetchConfigAndRobotStatus();
        void fetchStatsOnly();
        if (activeTab === 'catalog') {
          void fetchCatalog();
        }
      }
      return;
    }
    prevRunningRef.current = true;
    const onlyHydrating = Boolean(robotStatus.hydrating) && !robotBusy;
    const pollIntervalMs = onlyHydrating ? 3000 : 1500;
    const timer = window.setInterval(() => {
      if (onlyHydrating) {
        void fetchRobotStatusOnly();
        return;
      }
      void fetchConfigAndRobotStatus();
      if (activeTab === 'catalog') {
        void fetchCatalog();
      } else {
        void fetchStatsOnly();
      }
    }, pollIntervalMs);
    return () => window.clearInterval(timer);
  }, [
    robotStatus.status,
    robotStatus.autopilot.runningCycle,
    robotStatus.hydrating,
    supabaseSyncing,
    activeTab,
    fetchRobotStatusOnly,
    fetchConfigAndRobotStatus,
    fetchStatsOnly,
    fetchCatalog,
  ]);

  const postAction = async (url: string, body?: Record<string, unknown>) => {
    setBanner(null);
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      error?: string;
      status?: RobotStatusSnapshot;
    };
    if (!res.ok || data.ok === false) {
      setBanner({
        kind: 'error',
        message: data.error || 'Action impossible pour le moment.',
      });
      await fetchConfigAndRobotStatus();
      return null;
    }
    await fetchConfigAndRobotStatus();
    await fetchStatsOnly();
    if (activeTab === 'catalog') {
      await fetchCatalog();
    }
    return data;
  };

  const handleDiscoverSitemap = async () => {
    const res = await postAction('/api/robots/sitemap/discover');
    if (res) {
      setBanner({ kind: 'info', message: 'Analyse du Sitemap XML terminée.' });
    }
  };

  const handleImportSitemapFile = async (file: File) => {
    setBanner(null);
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as unknown;
      const res = await fetch('/api/robots/sitemap/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(parsed),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        summary?: { totalDiscovered: number; pendingUpdateCount: number };
      };
      if (!res.ok || data.ok === false) {
        setBanner({
          kind: 'error',
          message: data.error || 'Fichier Sitemap JSON invalide.',
        });
        return;
      }
      await fetchConfigAndRobotStatus();
      setBanner({
        kind: 'info',
        message: data.summary
          ? `Sitemap restauré : ${data.summary.totalDiscovered} fiche(s) chargée(s), ${data.summary.pendingUpdateCount} restante(s) à extraire.`
          : 'Sitemap restauré avec succès.',
      });
    } catch {
      setBanner({
        kind: 'error',
        message: 'Impossible de lire ce fichier JSON de sitemap.',
      });
    }
  };

  const handleStartBatch = async () => {
    const res = await postAction('/api/robots/scrape/start', {
      engineMode,
      concurrency,
      verifyDeadLinks,
      forceRescan,
      delayMinSec,
      delayMaxSec,
    });
    if (res) {
      setBanner({
        kind: 'info',
        message: 'Test initial automatique + extraction parallèle démarrés.',
      });
    }
  };

  const handleEngineModeChange = (mode: 'playwright' | 'http') => {
    setEngineMode(mode);
    void fetch('/api/robots/autopilot/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ engine_mode: mode }),
    }).then(() => fetchConfigAndRobotStatus());
  };

  const handleConcurrencyChange = (workers: number) => {
    setConcurrency(workers);
    void fetch('/api/robots/autopilot/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ concurrency: workers }),
    }).then(() => fetchConfigAndRobotStatus());
  };

  const handlePauseBatch = async () => {
    await postAction('/api/robots/scrape/pause');
  };

  const handleResumeBatch = async () => {
    await postAction('/api/robots/scrape/resume');
  };

  const handleStopBatch = async () => {
    await postAction('/api/robots/scrape/stop');
  };

  const handleStartHealthCheck = async (onlyActive: boolean) => {
    const res = await postAction('/api/robots/health-check/start', { onlyActive });
    if (res) {
      setBanner({ kind: 'info', message: 'Robot Contrôle Santé démarré.' });
    }
  };

  const handleStartQualityCheck = async (onlyUnknown: boolean) => {
    const res = await postAction('/api/robots/quality-check/start', { onlyUnknown });
    if (res) {
      setBanner({ kind: 'info', message: 'Robot Détecteur de Qualité démarré.' });
    }
  };

  const handleStartMyTvAnime = async (onlyMissing: boolean) => {
    const focusActive = robotStatus.autopilot.mytvFocusMode !== false;
    const res = await postAction('/api/robots/mytv-anime/start', {
      onlyMissing,
      engineMode,
      concurrency: focusActive ? 8 : concurrency,
      delayMinSec: focusActive ? Math.min(delayMinSec, 0.15) : delayMinSec,
      delayMaxSec: focusActive ? Math.min(delayMaxSec, 0.45) : delayMaxSec,
      useMaxWorkers: focusActive,
    });
    if (res) {
      setBanner({
        kind: 'info',
        message: onlyMissing
          ? 'Robot MyTV Animés démarré (capacité max x8 ouvriers · animés sans MyTV).'
          : 'Robot MyTV Animés démarré sur tous les animés existants (capacité max x8 ouvriers).',
      });
    }
  };

  const handleReactivateMyTv = async () => {
    setBanner(null);
    const res = await fetch('/api/robots/mytv-anime/reactivate', { method: 'POST' });
    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      error?: string;
      result?: { localReactivated: number; supabaseReactivated: number };
    };
    await fetchConfigAndRobotStatus();
    await fetchStatsOnly();
    await checkSupabaseStatus();
    if (activeTab === 'catalog') {
      await fetchCatalog();
    }
    if (!res.ok || data.ok === false) {
      setBanner({
        kind: 'error',
        message: data.error || 'Impossible de réactiver les liens MyTV.',
      });
      return;
    }
    const r = data.result;
    setBanner({
      kind: 'info',
      message: r
        ? `Lecteurs MyTV réactivés : ${r.localReactivated} en local SQLite, ${r.supabaseReactivated} sur Supabase.`
        : 'Lecteurs MyTV réactivés.',
    });
  };

  const handlePurgeDeadLinks = async () => {
    setBanner(null);
    const res = await fetch('/api/catalog/purge-dead-links', { method: 'POST' });
    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      error?: string;
      result?: {
        localLecteursDeleted: number;
        localEmptyFilmsDeleted: number;
        supabaseLecteursDeleted: number;
      };
    };
    await fetchConfigAndRobotStatus();
    await fetchStatsOnly();
    await checkSupabaseStatus();
    if (activeTab === 'catalog') {
      await fetchCatalog();
    }
    if (!res.ok || data.ok === false) {
      setBanner({
        kind: 'error',
        message: data.error || 'Échec de la suppression des liens morts.',
      });
      return;
    }
    const r = data.result;
    setBanner({
      kind: 'info',
      message: r
        ? `Purge terminée : ${r.localLecteursDeleted} lien(s) mort(s) supprimé(s) (${r.supabaseLecteursDeleted} sur Supabase), ${r.localEmptyFilmsDeleted} fiche(s) vide(s) retirée(s).`
        : 'Liens morts supprimés.',
    });
  };

  const handleUpdateAutopilot = async (partial: {
    enabled?: boolean;
    interval_minutes?: number;
    run_health_check?: boolean;
    run_quality_check?: boolean;
    mytv_focus_mode?: boolean;
    engine_mode?: 'playwright' | 'http';
    concurrency?: number;
    delay_min_sec?: number;
    delay_max_sec?: number;
  }) => {
    const res = await postAction('/api/robots/autopilot/config', partial);
    if (res) {
      setBanner({
        kind: 'info',
        message: 'Paramètres de l’autopilote enregistrés.',
      });
    }
  };

  const handleRunAutopilotNow = async () => {
    const res = await postAction('/api/robots/autopilot/run-now');
    if (res) {
      setBanner({
        kind: 'info',
        message:
          robotStatus.autopilot.mytvFocusMode !== false
            ? 'Cycle Focus MyTV lancé (capacité max x8 ouvriers dédiés à MyTV).'
            : 'Cycle autonome complet lancé (Sitemap → Test 1 fiche → Extraction).',
      });
    }
  };

  const handleReanalyzeAll = async () => {
    const res = await postAction('/api/robots/reanalyze-all');
    if (res) {
      setBanner({
        kind: 'info',
        message: 'Ré-analyse complète depuis zéro lancée (Sitemaps + tout le catalogue).',
      });
    }
  };

  const handleMarkNotificationsRead = async () => {
    await fetch('/api/notifications/read-all', { method: 'POST' });
    await fetchConfigAndRobotStatus();
  };

  const handleClearNotifications = async () => {
    await fetch('/api/notifications', { method: 'DELETE' });
    await fetchConfigAndRobotStatus();
  };

  const handleTestSingleMovie = async (url: string): Promise<SingleMovieTestResult | null> => {
    setBanner(null);
    const res = await fetch('/api/robots/scrape/test-one', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, engineMode, verifyDeadLinks }),
    });
    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      error?: string;
      result?: SingleMovieTestResult;
    };
    if (!res.ok || !data.ok || !data.result) {
      setBanner({
        kind: 'error',
        message: data.error || 'Échec du test sur cette fiche film.',
      });
      return null;
    }
    await fetchStatsOnly();
    if (activeTab === 'catalog') {
      await fetchCatalog();
    }
    await fetchConfigAndRobotStatus();
    setBanner({
      kind: 'info',
      message: `Fiche "${data.result.titre}" enregistrée avec ${data.result.lecteurs.length} lecteur(s).`,
    });
    return data.result;
  };

  const handleSeedDemo = async () => {
    await postAction('/api/catalog/seed-demo');
    setBanner({ kind: 'info', message: 'Jeu de données de démonstration chargé.' });
  };

  const handleClearAll = async () => {
    setBanner(null);
    const res = await fetch('/api/catalog/clear', { method: 'DELETE' });
    if (res.ok) {
      await fetchStatsOnly();
      if (activeTab === 'catalog') {
        await fetchCatalog();
      }
      setBanner({ kind: 'info', message: 'Base locale vidée.' });
    }
  };

  const handlePrimaryTopAction = () => {
    const isBusy = robotStatus.status === 'running' || robotStatus.status === 'paused';
    if (isBusy) {
      void handleStopBatch();
      return;
    }
    setActiveTab('robots');
    if (robotStatus.autopilot.mytvFocusMode !== false) {
      void handleStartMyTvAnime(true);
      return;
    }
    if (robotStatus.sitemapSummary.totalDiscovered > 0) {
      void handleStartBatch();
    } else {
      void handleDiscoverSitemap();
    }
  };

  return (
    <div id="top" className="min-h-screen bg-slate-50 text-slate-900">
      <TopBar
        activeTab={activeTab}
        onSelectTab={(tab) => {
          setActiveTab(tab);
          setBanner(null);
        }}
        robotStatus={robotStatus}
        supabaseStatus={supabaseStatus}
        onOpenSupabaseWindow={() => {
          setSupabaseSyncFeedback(null);
          setSupabaseModalOpen(true);
          void checkSupabaseStatus();
        }}
        onPrimaryAction={handlePrimaryTopAction}
      />

      <main className="mx-auto max-w-7xl px-6 py-8">
        {banner && (
          <div
            role={banner.kind === 'error' ? 'alert' : 'status'}
            className={`mb-6 flex items-center justify-between gap-4 rounded-xl border px-4 py-3 text-sm ${
              banner.kind === 'error'
                ? 'border-red-200 bg-red-50 text-red-900'
                : 'border-blue-200 bg-blue-50 text-blue-900'
            }`}
          >
            <span>{banner.message}</span>
            <button
              type="button"
              onClick={() => setBanner(null)}
              className="text-xs font-semibold underline hover:no-underline whitespace-nowrap shrink-0"
            >
              Fermer
            </button>
          </div>
        )}

        {activeTab === 'robots' && (
          <RobotsWorkspace
            stats={stats}
            config={config}
            robotStatus={robotStatus}
            notifications={notifications}
            supabaseStatus={supabaseStatus}
            supabaseChecking={supabaseChecking}
            onRefreshSupabase={async () => {
              await checkSupabaseStatus();
            }}
            onOpenSupabaseWindow={() => {
              setSupabaseSyncFeedback(null);
              setSupabaseModalOpen(true);
              void checkSupabaseStatus();
            }}
            engineMode={engineMode}
            onEngineModeChange={handleEngineModeChange}
            concurrency={concurrency}
            onConcurrencyChange={handleConcurrencyChange}
            verifyDeadLinks={verifyDeadLinks}
            onVerifyDeadLinksChange={setVerifyDeadLinks}
            forceRescan={forceRescan}
            onForceRescanChange={setForceRescan}
            delayMinSec={delayMinSec}
            delayMaxSec={delayMaxSec}
            onDelayChange={(minVal, maxVal) => {
              const safeMin = Math.max(0, Number.isFinite(minVal) ? minVal : 0);
              const safeMax = Math.max(safeMin, Number.isFinite(maxVal) ? maxVal : safeMin);
              setDelayMinSec(safeMin);
              setDelayMaxSec(safeMax);
              void fetch('/api/robots/autopilot/config', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ delay_min_sec: safeMin, delay_max_sec: safeMax }),
              }).then(() => fetchConfigAndRobotStatus());
            }}
            onDiscoverSitemap={handleDiscoverSitemap}
            onImportSitemap={handleImportSitemapFile}
            onStartBatch={handleStartBatch}
            onPauseBatch={handlePauseBatch}
            onResumeBatch={handleResumeBatch}
            onStopBatch={handleStopBatch}
            onStartHealthCheck={handleStartHealthCheck}
            onStartQualityCheck={handleStartQualityCheck}
            onStartMyTvAnime={handleStartMyTvAnime}
            onReactivateMyTv={handleReactivateMyTv}
            onPurgeDeadLinks={handlePurgeDeadLinks}
            onTestSingleMovie={handleTestSingleMovie}
            onUpdateAutopilot={handleUpdateAutopilot}
            onRunAutopilotNow={handleRunAutopilotNow}
            onReanalyzeAll={handleReanalyzeAll}
            onMarkNotificationsRead={handleMarkNotificationsRead}
            onClearNotifications={handleClearNotifications}
          />
        )}

        {activeTab === 'catalog' && (
          <CatalogExplorer
            films={films}
            links={links}
            totalFilms={catalogTotalFilms}
            totalLecteurs={catalogTotalLecteurs}
            page={catalogPage}
            totalPages={catalogTotalPages}
            viewMode={catalogViewMode}
            languages={languages}
            loading={catalogLoading}
            search={search}
            mediaType={mediaType}
            langue={langue}
            statut={statut}
            onSearchChange={(val) => {
              setSearch(val);
              setCatalogPage(1);
            }}
            onMediaTypeChange={(val) => {
              setMediaType(val);
              setCatalogPage(1);
            }}
            onLangueChange={(val) => {
              setLangue(val);
              setCatalogPage(1);
            }}
            onStatutChange={(val) => {
              setStatut(val);
              setCatalogPage(1);
            }}
            onPageChange={setCatalogPage}
            onViewModeChange={(mode) => {
              setCatalogViewMode(mode);
              setCatalogPage(1);
            }}
            onSeedDemo={handleSeedDemo}
            onClearAll={handleClearAll}
          />
        )}

        {activeTab === 'deploy' && (
          <DeployConfigView
            config={config}
            syncProgress={robotStatus.supabaseSyncProgress}
            onTestSupabase={checkSupabaseStatus}
            onSyncSupabase={syncSupabaseNow}
          />
        )}
      </main>

      <SupabaseStatusDialog
        open={supabaseModalOpen}
        status={supabaseStatus}
        checking={supabaseChecking}
        syncing={supabaseSyncing}
        syncProgress={robotStatus.supabaseSyncProgress}
        syncFeedback={supabaseSyncFeedback}
        onClose={() => setSupabaseModalOpen(false)}
        onRefresh={async () => {
          await checkSupabaseStatus();
        }}
        onSyncNow={async () => {
          await syncSupabaseNow();
        }}
        onOpenDeployTab={() => setActiveTab('deploy')}
      />
    </div>
  );
}
