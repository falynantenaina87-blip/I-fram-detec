import { useCallback, useEffect, useState } from 'react';
import { TopBar } from './components/TopBar';
import { RobotsWorkspace } from './components/RobotsWorkspace';
import { CatalogExplorer } from './components/CatalogExplorer';
import { DeployConfigView } from './components/DeployConfigView';
import type {
  AppTab,
  CatalogStats,
  FilmWithLecteurs,
  RobotStatusSnapshot,
  RuntimeConfigStatus,
  SingleMovieTestResult,
} from './types';

const INITIAL_STATS: CatalogStats = {
  total_films: 0,
  total_films_cinema: 0,
  total_series_episodes: 0,
  total_animes_episodes: 0,
  total_lecteurs: 0,
  lecteurs_actifs: 0,
  lecteurs_morts: 0,
};

const INITIAL_CONFIG: RuntimeConfigStatus = {
  sourceConfigured: false,
  sourceHost: null,
  cookieConfigured: false,
  cookieCount: 0,
  supabaseConfigured: false,
  chromiumAvailable: false,
};

const INITIAL_ROBOT_STATUS: RobotStatusSnapshot = {
  activeRobot: 'idle',
  status: 'idle',
  current: 0,
  total: 0,
  skipped: 0,
  errors: 0,
  playersSaved: 0,
  deadDetected: 0,
  currentUrl: '',
  sitemapSummary: {
    subSitemapsCount: 0,
    totalDiscovered: 0,
    pendingUpdateCount: 0,
    lastDiscoveredAt: null,
  },
  logs: [],
};

export default function App() {
  const [activeTab, setActiveTab] = useState<AppTab>('robots');
  const [stats, setStats] = useState<CatalogStats>(INITIAL_STATS);
  const [config, setConfig] = useState<RuntimeConfigStatus>(INITIAL_CONFIG);
  const [robotStatus, setRobotStatus] = useState<RobotStatusSnapshot>(INITIAL_ROBOT_STATUS);

  const [films, setFilms] = useState<FilmWithLecteurs[]>([]);
  const [languages, setLanguages] = useState<string[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(false);

  const [search, setSearch] = useState('');
  const [mediaType, setMediaType] = useState('Tous');
  const [langue, setLangue] = useState('Toutes');
  const [statut, setStatut] = useState('Tous');

  const [engineMode, setEngineMode] = useState<'playwright' | 'http'>('playwright');
  const [verifyDeadLinks, setVerifyDeadLinks] = useState(true);
  const [forceRescan, setForceRescan] = useState(false);
  const [delayMinSec, setDelayMinSec] = useState(2);
  const [delayMaxSec, setDelayMaxSec] = useState(4);

  const [banner, setBanner] = useState<{ kind: 'error' | 'info'; message: string } | null>(null);

  const fetchConfigAndRobotStatus = useCallback(async () => {
    try {
      const [cfgRes, robotRes] = await Promise.all([
        fetch('/api/config/status'),
        fetch('/api/robots/status'),
      ]);
      if (cfgRes.ok) {
        setConfig((await cfgRes.json()) as RuntimeConfigStatus);
      }
      if (robotRes.ok) {
        setRobotStatus((await robotRes.json()) as RobotStatusSnapshot);
      }
    } catch {
      // Ignore transient polling hiccup
    }
  }, []);

  const fetchCatalog = useCallback(async () => {
    setCatalogLoading(true);
    try {
      const params = new URLSearchParams({ search, langue, statut, type: mediaType });
      const res = await fetch(`/api/catalog?${params.toString()}`);
      if (res.ok) {
        const data = (await res.json()) as {
          films: FilmWithLecteurs[];
          stats: CatalogStats;
          languages: string[];
        };
        setFilms(data.films);
        setStats(data.stats);
        setLanguages(data.languages);
      }
    } finally {
      setCatalogLoading(false);
    }
  }, [search, langue, statut, mediaType]);

  useEffect(() => {
    void fetchConfigAndRobotStatus();
  }, [fetchConfigAndRobotStatus]);

  useEffect(() => {
    void fetchCatalog();
  }, [fetchCatalog]);

  // Polling temps réel tant qu'un robot est actif
  useEffect(() => {
    if (robotStatus.status !== 'running' && robotStatus.status !== 'paused') {
      return;
    }
    const timer = window.setInterval(() => {
      void fetchConfigAndRobotStatus();
      void fetchCatalog();
    }, 1200);
    return () => window.clearInterval(timer);
  }, [robotStatus.status, fetchConfigAndRobotStatus, fetchCatalog]);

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
    if (data.status) {
      setRobotStatus(data.status);
    } else {
      await fetchConfigAndRobotStatus();
    }
    await fetchCatalog();
    return data;
  };

  const handleDiscoverSitemap = async () => {
    const res = await postAction('/api/robots/sitemap/discover');
    if (res) {
      setBanner({ kind: 'info', message: 'Analyse du Sitemap XML terminée.' });
    }
  };

  const handleStartBatch = async () => {
    const res = await postAction('/api/robots/scrape/start', {
      engineMode,
      verifyDeadLinks,
      forceRescan,
      delayMinSec,
      delayMaxSec,
    });
    if (res) {
      setBanner({ kind: 'info', message: 'Robot Extracteur démarré.' });
    }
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
    await fetchCatalog();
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
      await fetchCatalog();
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
            engineMode={engineMode}
            onEngineModeChange={setEngineMode}
            verifyDeadLinks={verifyDeadLinks}
            onVerifyDeadLinksChange={setVerifyDeadLinks}
            forceRescan={forceRescan}
            onForceRescanChange={setForceRescan}
            delayMinSec={delayMinSec}
            delayMaxSec={delayMaxSec}
            onDelayChange={(minVal, maxVal) => {
              setDelayMinSec(minVal);
              setDelayMaxSec(Math.max(minVal, maxVal));
            }}
            onDiscoverSitemap={handleDiscoverSitemap}
            onStartBatch={handleStartBatch}
            onPauseBatch={handlePauseBatch}
            onResumeBatch={handleResumeBatch}
            onStopBatch={handleStopBatch}
            onStartHealthCheck={handleStartHealthCheck}
            onTestSingleMovie={handleTestSingleMovie}
          />
        )}

        {activeTab === 'catalog' && (
          <CatalogExplorer
            films={films}
            languages={languages}
            loading={catalogLoading}
            search={search}
            mediaType={mediaType}
            langue={langue}
            statut={statut}
            onSearchChange={setSearch}
            onMediaTypeChange={setMediaType}
            onLangueChange={setLangue}
            onStatutChange={setStatut}
            onSeedDemo={handleSeedDemo}
            onClearAll={handleClearAll}
          />
        )}

        {activeTab === 'deploy' && (
          <DeployConfigView
            config={config}
            onTestSupabase={async () => {
              const res = await fetch('/api/config/test-supabase');
              return (await res.json()) as {
                ok: boolean;
                filmsCount?: number;
                error?: string;
              };
            }}
            onSyncSupabase={async () => {
              const res = await fetch('/api/catalog/sync-supabase', { method: 'POST' });
              return (await res.json()) as {
                filmsSynced: number;
                lecteursSynced: number;
                errors: string[];
              };
            }}
          />
        )}
      </main>
    </div>
  );
}
