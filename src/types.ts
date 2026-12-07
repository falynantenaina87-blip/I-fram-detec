export type AppTab = 'robots' | 'catalog' | 'deploy';

export type MediaType = 'film' | 'serie' | 'anime';

export interface RuntimeConfigStatus {
  sourceConfigured: boolean;
  sourceHost: string | null;
  cookieConfigured: boolean;
  cookieCount: number;
  supabaseConfigured: boolean;
  chromiumAvailable: boolean;
  webhookConfigured: boolean;
}

export interface SupabaseStatusSnapshot {
  ok: boolean;
  configured: boolean;
  projectHost: string | null;
  filmsCount: number;
  lecteursCount: number;
  activeLecteursCount: number;
  qualiteColumnReady?: boolean;
  checkedAt: string | null;
  error?: string;
}

export interface CatalogStats {
  total_films: number;
  total_films_cinema: number;
  total_series_episodes: number;
  total_animes_episodes: number;
  total_lecteurs: number;
  lecteurs_actifs: number;
  lecteurs_morts: number;
  lecteurs_qualite_connue: number;
  lecteurs_hd_ou_plus: number;
  mytv_actifs?: number;
  mytv_morts?: number;
  animes_avec_mytv?: number;
}

export interface LecteurItem {
  id: number;
  film_id: number;
  nom_serveur: string;
  fournisseur: string;
  langue: string;
  qualite?: string;
  url_iframe: string;
  statut: 'actif' | 'mort';
  date_verification: string;
}

export interface FilmWithLecteurs {
  id: number;
  media_type: MediaType;
  titre: string;
  titre_serie: string | null;
  saison: number | null;
  episode: number | null;
  code_episode: string | null;
  annee: number | null;
  slug: string;
  cle_tri: string;
  tmdb_id: string | null;
  url_source: string;
  lastmod: string | null;
  date_ajout: string;
  lecteurs: LecteurItem[];
}

export interface CatalogLinkRow {
  film: Omit<FilmWithLecteurs, 'lecteurs'>;
  lecteur: LecteurItem;
}

export interface PreflightTestSnapshot {
  ok: boolean;
  titre?: string;
  url?: string;
  playersCount: number;
  title: string;
  message: string;
  actionHint?: string;
  testedAt: string;
}

export interface AutopilotStatusSnapshot {
  enabled: boolean;
  runningCycle: boolean;
  intervalMinutes: number;
  runHealthCheck: boolean;
  runQualityCheck: boolean;
  mytvFocusMode?: boolean;
  engineMode: 'playwright' | 'http';
  concurrency: number;
  delayMinSec: number;
  delayMaxSec: number;
  lastRunAt: string | null;
  nextRunAt: string | null;
  preflight: PreflightTestSnapshot | null;
}

export interface RobotNotificationItem {
  id: number;
  level: 'success' | 'warning' | 'error' | 'info';
  stage: string;
  title: string;
  message: string;
  action_hint: string | null;
  tested_url: string | null;
  players_found: number | null;
  read: boolean;
  created_at: string;
}

export interface ProgressTimingSnapshot {
  elapsedMs: number;
  ratePerSec: number | null;
  etaSeconds: number | null;
  unitLabel: string;
}

export interface BackgroundSyncSnapshot {
  active: boolean;
  phase: 'films' | 'lecteurs' | 'sitemap' | 'sync' | 'idle';
  current: number;
  total: number;
  elapsedMs: number;
  ratePerSec: number | null;
  etaSeconds: number | null;
}

export interface RobotStatusSnapshot {
  activeRobot: 'idle' | 'sitemap' | 'extractor' | 'health_check' | 'quality_check' | 'mytv_anime';
  status: 'idle' | 'running' | 'paused' | 'completed' | 'stopped' | 'error';
  hydrating?: boolean;
  current: number;
  total: number;
  skipped: number;
  errors: number;
  playersSaved: number;
  deadDetected: number;
  workersActive: number;
  workersConfigured: number;
  currentUrl: string;
  timing?: ProgressTimingSnapshot;
  hydrationProgress?: BackgroundSyncSnapshot;
  supabaseSyncProgress?: BackgroundSyncSnapshot;
  sitemapSummary: {
    subSitemapsCount: number;
    totalDiscovered: number;
    pendingUpdateCount: number;
    lastDiscoveredAt: string | null;
  };
  autopilot: AutopilotStatusSnapshot;
  unreadNotificationsCount: number;
  logs: string[];
}

export interface SingleMovieTestResult {
  media_type: MediaType;
  titre: string;
  titre_serie: string | null;
  code_episode: string | null;
  annee: number | null;
  tmdbId: string | null;
  urlSource: string;
  lecteurs: Array<{
    nom_serveur: string;
    fournisseur?: string;
    langue: string;
    qualite?: string;
    url_iframe: string;
    statut: 'actif' | 'mort';
    detail: string;
  }>;
  supabaseSynced: boolean;
}
