export type AppTab = 'robots' | 'catalog' | 'deploy';

export type MediaType = 'film' | 'serie' | 'anime';

export interface RuntimeConfigStatus {
  sourceConfigured: boolean;
  sourceHost: string | null;
  cookieConfigured: boolean;
  cookieCount: number;
  supabaseConfigured: boolean;
  chromiumAvailable: boolean;
}

export interface CatalogStats {
  total_films: number;
  total_films_cinema: number;
  total_series_episodes: number;
  total_animes_episodes: number;
  total_lecteurs: number;
  lecteurs_actifs: number;
  lecteurs_morts: number;
}

export interface LecteurItem {
  id: number;
  film_id: number;
  nom_serveur: string;
  fournisseur: string;
  langue: string;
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

export interface RobotStatusSnapshot {
  activeRobot: 'idle' | 'sitemap' | 'extractor' | 'health_check';
  status: 'idle' | 'running' | 'paused' | 'completed' | 'stopped' | 'error';
  current: number;
  total: number;
  skipped: number;
  errors: number;
  playersSaved: number;
  deadDetected: number;
  currentUrl: string;
  sitemapSummary: {
    subSitemapsCount: number;
    totalDiscovered: number;
    pendingUpdateCount: number;
    lastDiscoveredAt: string | null;
  };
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
    url_iframe: string;
    statut: 'actif' | 'mort';
    detail: string;
  }>;
  supabaseSynced: boolean;
}
