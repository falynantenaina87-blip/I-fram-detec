import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import {
  classifyAndNormalizeMedia,
  inferQualityFromLabels,
  isMyTvPlayer,
  normalizeLanguage,
  normalizePlayerInfo,
  normalizeQuality,
  parseUtcTimestampMs,
  pickBestQuality,
  sortLecteursDeterministically,
  type MediaType,
  type SitemapEntry,
  type VideoQuality,
} from './parser.ts';
import { ProgressTracker } from '../utils/progress.ts';

export interface BackgroundSyncSnapshot {
  active: boolean;
  phase: 'films' | 'lecteurs' | 'sitemap' | 'sync' | 'idle';
  current: number;
  total: number;
  elapsedMs: number;
  ratePerSec: number | null;
  etaSeconds: number | null;
}

export interface FilmRecord {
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
}

export interface LecteurRecord {
  id: number;
  film_id: number;
  nom_serveur: string;
  fournisseur: string;
  langue: string;
  qualite: VideoQuality;
  url_iframe: string;
  statut: 'actif' | 'mort';
  date_verification: string;
}

export interface FilmWithLecteurs extends FilmRecord {
  lecteurs: LecteurRecord[];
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

export interface SupabaseConnectionStatus {
  ok: boolean;
  configured: boolean;
  projectHost: string | null;
  filmsCount: number;
  lecteursCount: number;
  activeLecteursCount: number;
  qualiteColumnReady?: boolean;
  checkedAt: string;
  error?: string;
}

export interface AutopilotConfigRecord {
  enabled: boolean;
  interval_minutes: number;
  run_health_check: boolean;
  run_quality_check: boolean;
  mytv_focus_mode: boolean;
  engine_mode: 'playwright' | 'http';
  concurrency: number;
  delay_min_sec: number;
  delay_max_sec: number;
  last_run_at: string | null;
  next_run_at: string | null;
}

export interface RobotNotificationRecord {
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

export interface PlayerUpsertInput {
  nom_serveur: string;
  fournisseur?: string;
  langue: string;
  qualite?: VideoQuality;
  url_iframe: string;
  statut: 'actif' | 'mort';
}

export interface FilmUpsertMetadata {
  media_type?: MediaType;
  titre_serie?: string | null;
  saison?: number | null;
  episode?: number | null;
  code_episode?: string | null;
  annee?: number | null;
  slug?: string | null;
  cle_tri?: string | null;
}

export class MovieStorage {
  private db: DatabaseSync;
  private supabaseUrl: string | null;
  private supabaseKey: string | null;
  private supabaseSupportsQualite: boolean | null = null;
  private hydrationTracker = new ProgressTracker('lignes');
  private hydrationActive = false;
  private hydrationPhase: BackgroundSyncSnapshot['phase'] = 'idle';
  private hydrationCurrent = 0;
  private hydrationTotal = 0;
  private syncTracker = new ProgressTracker('fiches');
  private syncActive = false;
  private syncCurrent = 0;
  private syncTotal = 0;
  private statsCache: { value: CatalogStats; expiresAt: number } | null = null;

  constructor(dbFilePath?: string) {
    const envDbPath = (process.env.DB_PATH || '').trim();
    const resolvedPath = dbFilePath || envDbPath || path.resolve(process.cwd(), 'movies_database.db');
    fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
    this.db = new DatabaseSync(resolvedPath);
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA wal_autocheckpoint = 500;');
    this.db.exec(process.env.RENDER ? 'PRAGMA cache_size = -2000;' : 'PRAGMA cache_size = -8000;');
    this.db.exec(process.env.RENDER ? 'PRAGMA temp_store = FILE;' : 'PRAGMA temp_store = MEMORY;');

    const rawUrl = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
    const rawKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
    this.supabaseUrl = rawUrl || null;
    this.supabaseKey = rawKey || null;

    this.initSchema();
    this.runMigrationsAndNormalizeExisting();

    if (!this.isSupabaseConfigured()) {
      this.seedDemoDataIfEmpty();
    }
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS films (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        media_type TEXT NOT NULL DEFAULT 'film' CHECK (media_type IN ('film', 'serie', 'anime')),
        titre TEXT NOT NULL,
        titre_serie TEXT,
        saison INTEGER,
        episode INTEGER,
        code_episode TEXT,
        annee INTEGER,
        slug TEXT,
        cle_tri TEXT,
        tmdb_id TEXT,
        url_source TEXT NOT NULL UNIQUE,
        lastmod TEXT,
        date_ajout TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS lecteurs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        film_id INTEGER NOT NULL,
        nom_serveur TEXT NOT NULL,
        fournisseur TEXT NOT NULL DEFAULT 'Iframe',
        langue TEXT NOT NULL DEFAULT 'Inconnue',
        qualite TEXT NOT NULL DEFAULT 'Inconnue',
        url_iframe TEXT NOT NULL,
        statut TEXT NOT NULL DEFAULT 'actif' CHECK (statut IN ('actif', 'mort')),
        date_verification TEXT NOT NULL,
        FOREIGN KEY (film_id) REFERENCES films(id) ON DELETE CASCADE,
        UNIQUE (film_id, url_iframe)
      );

      CREATE TABLE IF NOT EXISTS autopilot_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        enabled INTEGER NOT NULL DEFAULT 1,
        interval_minutes INTEGER NOT NULL DEFAULT 360,
        run_health_check INTEGER NOT NULL DEFAULT 1,
        run_quality_check INTEGER NOT NULL DEFAULT 1,
        mytv_focus_mode INTEGER NOT NULL DEFAULT 1,
        engine_mode TEXT NOT NULL DEFAULT 'playwright',
        concurrency INTEGER NOT NULL DEFAULT 3,
        delay_min_sec REAL NOT NULL DEFAULT 2,
        delay_max_sec REAL NOT NULL DEFAULT 4,
        last_run_at TEXT,
        next_run_at TEXT
      );

      CREATE TABLE IF NOT EXISTS robot_notifications (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        level TEXT NOT NULL CHECK (level IN ('success', 'warning', 'error', 'info')),
        stage TEXT NOT NULL,
        title TEXT NOT NULL,
        message TEXT NOT NULL,
        action_hint TEXT,
        tested_url TEXT,
        players_found INTEGER,
        read INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sitemap_entries (
        url TEXT PRIMARY KEY,
        lastmod TEXT
      );

      CREATE TABLE IF NOT EXISTS sitemap_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        sub_sitemaps_count INTEGER NOT NULL DEFAULT 0,
        last_discovered_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_films_url_source ON films(url_source);
      CREATE INDEX IF NOT EXISTS idx_lecteurs_film_id ON lecteurs(film_id);
      CREATE INDEX IF NOT EXISTS idx_lecteurs_statut ON lecteurs(statut);
      CREATE INDEX IF NOT EXISTS idx_notifications_created_at ON robot_notifications(created_at DESC);
    `);

  }

  private runMigrationsAndNormalizeExisting(): void {
    const filmCols = (
      this.db.prepare('PRAGMA table_info(films)').all() as Array<{ name: string }>
    ).map((c) => c.name);

    const filmAlterStatements: Array<[string, string]> = [
      ['media_type', "ALTER TABLE films ADD COLUMN media_type TEXT NOT NULL DEFAULT 'film'"],
      ['titre_serie', 'ALTER TABLE films ADD COLUMN titre_serie TEXT'],
      ['saison', 'ALTER TABLE films ADD COLUMN saison INTEGER'],
      ['episode', 'ALTER TABLE films ADD COLUMN episode INTEGER'],
      ['code_episode', 'ALTER TABLE films ADD COLUMN code_episode TEXT'],
      ['annee', 'ALTER TABLE films ADD COLUMN annee INTEGER'],
      ['slug', 'ALTER TABLE films ADD COLUMN slug TEXT'],
      ['cle_tri', 'ALTER TABLE films ADD COLUMN cle_tri TEXT'],
      ['tmdb_id', 'ALTER TABLE films ADD COLUMN tmdb_id TEXT'],
      ['lastmod', 'ALTER TABLE films ADD COLUMN lastmod TEXT'],
    ];

    for (const [col, sql] of filmAlterStatements) {
      if (!filmCols.includes(col)) {
        this.db.exec(sql);
      }
    }

    const lectCols = (
      this.db.prepare('PRAGMA table_info(lecteurs)').all() as Array<{ name: string }>
    ).map((c) => c.name);
    if (!lectCols.includes('fournisseur')) {
      this.db.exec("ALTER TABLE lecteurs ADD COLUMN fournisseur TEXT NOT NULL DEFAULT 'Iframe'");
    }
    if (!lectCols.includes('langue')) {
      this.db.exec("ALTER TABLE lecteurs ADD COLUMN langue TEXT NOT NULL DEFAULT 'Inconnue'");
    }
    if (!lectCols.includes('qualite')) {
      this.db.exec("ALTER TABLE lecteurs ADD COLUMN qualite TEXT NOT NULL DEFAULT 'Inconnue'");
    }

    const autoCols = (
      this.db.prepare('PRAGMA table_info(autopilot_config)').all() as Array<{ name: string }>
    ).map((c) => c.name);
    if (!autoCols.includes('concurrency')) {
      this.db.exec('ALTER TABLE autopilot_config ADD COLUMN concurrency INTEGER NOT NULL DEFAULT 3');
    }
    if (!autoCols.includes('run_health_check')) {
      this.db.exec('ALTER TABLE autopilot_config ADD COLUMN run_health_check INTEGER NOT NULL DEFAULT 1');
    }
    if (!autoCols.includes('run_quality_check')) {
      this.db.exec('ALTER TABLE autopilot_config ADD COLUMN run_quality_check INTEGER NOT NULL DEFAULT 1');
    }
    if (!autoCols.includes('mytv_focus_mode')) {
      this.db.exec('ALTER TABLE autopilot_config ADD COLUMN mytv_focus_mode INTEGER NOT NULL DEFAULT 1');
    }

    const defaultEnabled = process.env.AUTO_PILOT_ENABLED === 'false' ? 0 : 1;
    const rawInterval = Number(process.env.AUTO_PILOT_INTERVAL_MINUTES || 360);
    const defaultInterval = Number.isFinite(rawInterval) && rawInterval >= 5 ? Math.round(rawInterval) : 360;
    const isRender = Boolean(process.env.RENDER);
    const defaultEngine = isRender ? 'http' : 'playwright';
    const defaultConcurrency = isRender ? 6 : 3;
    const defaultDelayMin = isRender ? 0.15 : 2;
    const defaultDelayMax = isRender ? 0.5 : 4;

    this.db
      .prepare(
        `INSERT OR IGNORE INTO autopilot_config (
          id, enabled, interval_minutes, run_health_check, run_quality_check, mytv_focus_mode, engine_mode, concurrency, delay_min_sec, delay_max_sec
        ) VALUES (1, ?, ?, 1, 1, 1, ?, ?, ?, ?)`,
      )
      .run(defaultEnabled, defaultInterval, defaultEngine, defaultConcurrency, defaultDelayMin, defaultDelayMax);

    this.db.exec(`
      UPDATE autopilot_config
      SET run_quality_check = COALESCE(run_quality_check, 1),
          run_health_check = COALESCE(run_health_check, 1),
          mytv_focus_mode = COALESCE(mytv_focus_mode, 1),
          concurrency = COALESCE(concurrency, 3)
      WHERE id = 1;
    `);

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_films_media_type ON films(media_type);
      CREATE INDEX IF NOT EXISTS idx_films_media_type_id ON films(media_type, id);
      CREATE INDEX IF NOT EXISTS idx_films_cle_tri ON films(cle_tri);
      CREATE INDEX IF NOT EXISTS idx_films_sort_key_id ON films(COALESCE(cle_tri, titre), id);
      CREATE INDEX IF NOT EXISTS idx_lecteurs_qualite ON lecteurs(qualite);
      CREATE INDEX IF NOT EXISTS idx_lecteurs_film_statut ON lecteurs(film_id, statut);
      CREATE INDEX IF NOT EXISTS idx_lecteurs_film_verif ON lecteurs(film_id, date_verification);
    `);

    // Backfill normalisé des fiches existantes sans cle_tri / slug, avec ancien padding 3 chiffres, ou titres pollués SEO
    const unnormalizedFilms = this.db
      .prepare(
        `SELECT id, titre, url_source, annee FROM films
         WHERE cle_tri IS NULL OR cle_tri = '' OR slug IS NULL OR slug = ''
            OR cle_tri GLOB '*|*|???|???|????'
            OR LOWER(titre) LIKE '%gratuitement%'
            OR LOWER(titre) LIKE '%voiranime%'
            OR LOWER(titre) LIKE '%en hd%'`,
      )
      .all() as Array<{ id: number; titre: string; url_source: string; annee: number | null }>;

    if (unnormalizedFilms.length > 0) {
      const updateFilmStmt = this.db.prepare(`
        UPDATE films
        SET media_type = ?, titre = ?, titre_serie = ?, saison = ?, episode = ?,
            code_episode = ?, annee = ?, slug = ?, cle_tri = ?
        WHERE id = ?
      `);
      this.db.exec('BEGIN');
      try {
        for (const row of unnormalizedFilms) {
          const norm = classifyAndNormalizeMedia({
            rawTitle: row.titre,
            url: row.url_source,
            yearHint: row.annee,
          });
          updateFilmStmt.run(
            norm.media_type,
            norm.titre,
            norm.titre_serie,
            norm.saison,
            norm.episode,
            norm.code_episode,
            norm.annee,
            norm.slug,
            norm.cle_tri,
            row.id,
          );
        }
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }

    // Backfill normalisé des lecteurs existants sans fournisseur
    const unnormalizedLects = this.db
      .prepare("SELECT id, nom_serveur, langue, url_iframe FROM lecteurs WHERE fournisseur = 'Iframe' OR nom_serveur LIKE '% - %'")
      .all() as Array<{ id: number; nom_serveur: string; langue: string; url_iframe: string }>;

    if (unnormalizedLects.length > 0) {
      const updateLectStmt = this.db.prepare(`
        UPDATE lecteurs SET nom_serveur = ?, fournisseur = ?, langue = ? WHERE id = ?
      `);
      this.db.exec('BEGIN');
      try {
        for (const l of unnormalizedLects) {
          const normP = normalizePlayerInfo({
            rawServerLabel: l.nom_serveur,
            urlIframe: l.url_iframe,
          });
          const lang = l.langue && l.langue !== 'Inconnue' ? normalizeLanguage(l.langue) : normP.langue;
          updateLectStmt.run(normP.nom_serveur, normP.fournisseur, lang, l.id);
        }
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }

    // Si la base locale ne contient que l'ancien jeu de démo (3 films uniquement), enrichir avec séries & animés
    const counts = this.db
      .prepare(
        "SELECT COUNT(*) AS total, SUM(CASE WHEN url_source NOT LIKE '%.example.test%' THEN 1 ELSE 0 END) AS real_count FROM films",
      )
      .get() as { total: number; real_count: number | null };
    if (Number(counts.real_count || 0) === 0 && Number(counts.total) > 0 && Number(counts.total) < 5) {
      this.seedDemoData();
    }

    if (process.env.RENDER) {
      this.db
        .prepare(
          `UPDATE autopilot_config
           SET engine_mode = 'http', concurrency = 6, delay_min_sec = 0.15, delay_max_sec = 0.5
           WHERE id = 1
             AND engine_mode = 'playwright'
             AND concurrency = 3
             AND delay_min_sec = 2
             AND delay_max_sec = 4
             AND last_run_at IS NULL`,
        )
        .run();
    }

    // Restaure automatiquement les lecteurs MyTV déjà présents mais signalés morts à tort (publicités)
    this.reactivateMyTvLecteursLocal();
  }

  private myTvSqlWhereClause(alias = 'l'): string {
    return `(
      LOWER(${alias}.fournisseur) LIKE '%mytv%'
      OR LOWER(${alias}.fournisseur) LIKE '%my tv%'
      OR LOWER(${alias}.fournisseur) LIKE '%my.tv%'
      OR LOWER(${alias}.nom_serveur) LIKE '%mytv%'
      OR LOWER(${alias}.nom_serveur) LIKE '%my tv%'
      OR LOWER(${alias}.nom_serveur) LIKE '%my.tv%'
      OR LOWER(${alias}.url_iframe) LIKE '%mytv%'
      OR LOWER(${alias}.url_iframe) LIKE '%my.tv%'
      OR LOWER(${alias}.url_iframe) LIKE '%voembed.net%'
    )`;
  }

  reactivateMyTvLecteursLocal(): {
    localReactivated: number;
    reactivatedItems: Array<{
      urlSource: string;
      urlIframe: string;
      statut: 'actif';
      previousStatut: 'mort';
    }>;
  } {
    const candidates = this.db
      .prepare(
        `SELECT l.id, l.url_iframe, l.fournisseur, l.nom_serveur, f.url_source
         FROM lecteurs l
         JOIN films f ON f.id = l.film_id
         WHERE l.statut = 'mort' AND ${this.myTvSqlWhereClause('l')}`,
      )
      .all() as Array<{
      id: number;
      url_iframe: string;
      fournisseur: string;
      nom_serveur: string;
      url_source: string;
    }>;

    const matched = candidates.filter((row) =>
      isMyTvPlayer({
        urlIframe: row.url_iframe,
        fournisseur: row.fournisseur,
        nomServeur: row.nom_serveur,
      }),
    );

    if (matched.length === 0) {
      return { localReactivated: 0, reactivatedItems: [] };
    }

    const now = this.nowIso();
    const updateStmt = this.db.prepare(
      "UPDATE lecteurs SET statut = 'actif', date_verification = ? WHERE id = ?",
    );
    this.db.exec('BEGIN');
    try {
      for (const row of matched) {
        updateStmt.run(now, row.id);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    this.statsCache = null;

    return {
      localReactivated: matched.length,
      reactivatedItems: matched.map((row) => ({
        urlSource: row.url_source,
        urlIframe: row.url_iframe,
        statut: 'actif' as const,
        previousStatut: 'mort' as const,
      })),
    };
  }

  async reactivateMyTvLecteurs(): Promise<{
    localReactivated: number;
    supabaseReactivated: number;
  }> {
    const localRes = this.reactivateMyTvLecteursLocal();
    let supabaseReactivated = 0;

    if (this.isSupabaseConfigured()) {
      if (localRes.reactivatedItems.length > 0) {
        for (let i = 0; i < localRes.reactivatedItems.length; i += 25) {
          await this.syncLecteurStatusesBatchToSupabase(
            localRes.reactivatedItems.slice(i, i + 25),
          );
        }
        supabaseReactivated += localRes.reactivatedItems.length;
      }

      // Réactiver aussi directement sur Supabase d'éventuels MyTV marqués morts non encore en base locale
      try {
        const nowIso = this.nowIso();
        const orFilter =
          '(fournisseur.ilike.*mytv*,fournisseur.ilike.*my tv*,fournisseur.ilike.*my.tv*,nom_serveur.ilike.*mytv*,nom_serveur.ilike.*my tv*,nom_serveur.ilike.*my.tv*,url_iframe.ilike.*mytv*,url_iframe.ilike.*my.tv*,url_iframe.ilike.*voembed.net*)';
        for (let iter = 0; iter < 50; iter += 1) {
          const resp = await fetch(
            `${this.supabaseUrl}/rest/v1/lecteurs?select=id,fournisseur,nom_serveur,url_iframe&statut=eq.mort&or=${encodeURIComponent(
              orFilter,
            )}&limit=500`,
            { headers: this.supabaseHeaders(), signal: AbortSignal.timeout(15000) },
          );
          if (!resp.ok) break;
          const rows = (await resp.json().catch(() => [])) as Array<{
            id: number;
            fournisseur?: string | null;
            nom_serveur?: string | null;
            url_iframe?: string | null;
          }>;
          if (!Array.isArray(rows) || rows.length === 0) break;

          const idsToReactivate = rows
            .filter((r) =>
              isMyTvPlayer({
                urlIframe: r.url_iframe,
                fournisseur: r.fournisseur,
                nomServeur: r.nom_serveur,
              }),
            )
            .map((r) => r.id)
            .filter((id) => Number.isFinite(id));

          if (idsToReactivate.length === 0) break;

          const patchResp = await fetch(
            `${this.supabaseUrl}/rest/v1/lecteurs?id=in.(${idsToReactivate.join(',')})`,
            {
              method: 'PATCH',
              headers: this.supabaseHeaders(),
              body: JSON.stringify({ statut: 'actif', date_verification: nowIso }),
              signal: AbortSignal.timeout(20000),
            },
          );
          if (!patchResp.ok) break;
          supabaseReactivated += idsToReactivate.length;
          if (rows.length < 500) break;
        }
      } catch {
        // Non-bloquant
      }
    }

    return {
      localReactivated: localRes.localReactivated,
      supabaseReactivated,
    };
  }

  isSupabaseConfigured(): boolean {
    return Boolean(this.supabaseUrl && this.supabaseKey);
  }

  private nowIso(): string {
    return new Date().toISOString();
  }

  needsUpdate(urlSource: string, lastmod: string | null): boolean {
    const stmt = this.db.prepare(
      `SELECT f.id, f.lastmod
       FROM films f
       WHERE f.url_source = ?
         AND EXISTS (SELECT 1 FROM lecteurs l WHERE l.film_id = f.id)`,
    );
    const row = stmt.get(urlSource) as { id: number; lastmod: string | null } | undefined;
    if (!row) return true;
    if (lastmod && row.lastmod !== lastmod) return true;
    return false;
  }

  getUrlLastmodMap(verifiedAfterIso?: string | null): Map<string, string | null> {
    const cutoffMs = verifiedAfterIso ? parseUtcTimestampMs(verifiedAfterIso) : null;
    const rows = this.db
      .prepare(
        `SELECT f.url_source, f.lastmod, MAX(l.date_verification) AS max_verif
         FROM films f
         JOIN lecteurs l ON l.film_id = f.id
         GROUP BY f.id`,
      )
      .all() as Array<{ url_source: string; lastmod: string | null; max_verif: string | null }>;
    const map = new Map<string, string | null>();
    for (const r of rows) {
      if (cutoffMs !== null) {
        const verifMs = parseUtcTimestampMs(r.max_verif);
        if (verifMs === null || verifMs < cutoffMs) {
          continue;
        }
      }
      map.set(r.url_source, r.lastmod);
    }
    return map;
  }

  listEmptyFilmUrls(excludeDemo = true): string[] {
    const demoCond = excludeDemo ? "AND f.url_source NOT LIKE '%.example.test%'" : '';
    const rows = this.db
      .prepare(
        `SELECT f.url_source
         FROM films f
         WHERE NOT EXISTS (SELECT 1 FROM lecteurs l WHERE l.film_id = f.id) ${demoCond}`,
      )
      .all() as Array<{ url_source: string }>;
    return rows.map((r) => r.url_source);
  }

  purgeEmptyFilmsLocal(excludeDemo = true): number {
    const demoCond = excludeDemo ? "AND films.url_source NOT LIKE '%.example.test%'" : '';
    const res = this.db
      .prepare(
        `DELETE FROM films
         WHERE NOT EXISTS (SELECT 1 FROM lecteurs l WHERE l.film_id = films.id) ${demoCond}`,
      )
      .run();
    this.statsCache = null;
    return Number(res.changes || 0);
  }

  async deleteFilmsByUrlSourcesFromSupabase(urlSources: string[]): Promise<number> {
    if (!this.supabaseUrl || !this.supabaseKey || urlSources.length === 0) return 0;
    let deletedCount = 0;
    for (let i = 0; i < urlSources.length; i += 25) {
      const slice = urlSources.slice(i, i + 25).filter(Boolean);
      if (slice.length === 0) continue;
      const inList = slice.map((u) => `"${u.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`).join(',');
      try {
        const resp = await fetch(
          `${this.supabaseUrl}/rest/v1/films?url_source=in.(${encodeURIComponent(inList)})`,
          {
            method: 'DELETE',
            headers: this.supabaseHeaders('return=minimal'),
            signal: AbortSignal.timeout(15000),
          },
        );
        if (resp.ok) {
          deletedCount += slice.length;
        }
      } catch {
        // Non-bloquant
      }
    }
    return deletedCount;
  }

  upsertFilm(
    rawTitre: string,
    tmdbId: string | null,
    urlSource: string,
    lastmod: string | null,
    metadata?: FilmUpsertMetadata,
  ): number {
    const computed = classifyAndNormalizeMedia({
      rawTitle: rawTitre,
      url: urlSource,
      mediaHint: metadata?.media_type ?? null,
      yearHint: metadata?.annee ?? null,
      episodeHint: metadata?.episode ?? null,
    });

    const media_type: MediaType = metadata?.media_type ?? computed.media_type;
    const titre_serie =
      metadata?.titre_serie !== undefined ? metadata.titre_serie : computed.titre_serie;
    const saison = metadata?.saison !== undefined ? metadata.saison : computed.saison;
    const episode = metadata?.episode !== undefined ? metadata.episode : computed.episode;
    const code_episode =
      metadata?.code_episode !== undefined ? metadata.code_episode : computed.code_episode;
    const annee = metadata?.annee !== undefined ? metadata.annee : computed.annee;
    const slug = metadata?.slug || computed.slug;
    const cle_tri = metadata?.cle_tri || computed.cle_tri;
    const titre = computed.titre;

    const now = this.nowIso();
    const stmt = this.db.prepare(`
      INSERT INTO films (
        media_type, titre, titre_serie, saison, episode, code_episode,
        annee, slug, cle_tri, tmdb_id, url_source, lastmod, date_ajout
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(url_source) DO UPDATE SET
        media_type = excluded.media_type,
        titre = excluded.titre,
        titre_serie = excluded.titre_serie,
        saison = excluded.saison,
        episode = excluded.episode,
        code_episode = excluded.code_episode,
        annee = COALESCE(excluded.annee, films.annee),
        slug = excluded.slug,
        cle_tri = excluded.cle_tri,
        tmdb_id = COALESCE(excluded.tmdb_id, films.tmdb_id),
        lastmod = COALESCE(excluded.lastmod, films.lastmod)
      RETURNING id
    `);
    const row = stmt.get(
      media_type,
      titre,
      titre_serie,
      saison,
      episode,
      code_episode,
      annee,
      slug,
      cle_tri,
      tmdbId,
      urlSource,
      lastmod,
      now,
    ) as { id: number };
    this.statsCache = null;
    return Number(row.id);
  }

  saveLecteurs(filmId: number, lecteurs: PlayerUpsertInput[]): number {
    const now = this.nowIso();
    const normalizedInputs = lecteurs
      .map((item) => {
        const cleanUrl = (item.url_iframe || '').trim();
        if (!cleanUrl) return null;
        const normP = normalizePlayerInfo({
          rawServerLabel: item.nom_serveur || 'Serveur',
          urlIframe: cleanUrl,
        });
        const fournisseur = (item.fournisseur || normP.fournisseur).trim() || 'Iframe';
        const langue =
          item.langue && item.langue !== 'Inconnue'
            ? normalizeLanguage(item.langue)
            : normP.langue;
        const nom_serveur =
          item.nom_serveur && item.nom_serveur.includes(' · ')
            ? item.nom_serveur.trim()
            : normP.nom_serveur;
        const qualite = pickBestQuality([
          item.qualite,
          inferQualityFromLabels({
            nomServeur: nom_serveur,
            fournisseur,
            urlIframe: cleanUrl,
            rawLabel: item.nom_serveur,
          }),
        ]);
        const isMyTv = isMyTvPlayer({
          urlIframe: cleanUrl,
          fournisseur,
          nomServeur: nom_serveur,
          rawLabel: item.nom_serveur,
        });
        const statut: 'actif' | 'mort' = isMyTv
          ? 'actif'
          : item.statut === 'mort'
            ? 'mort'
            : 'actif';

        return {
          nom_serveur,
          fournisseur,
          langue,
          qualite,
          url_iframe: cleanUrl,
          statut,
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);

    const ordered = sortLecteursDeterministically(normalizedInputs);

    const stmt = this.db.prepare(`
      INSERT INTO lecteurs (film_id, nom_serveur, fournisseur, langue, qualite, url_iframe, statut, date_verification)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(film_id, url_iframe) DO UPDATE SET
        nom_serveur = excluded.nom_serveur,
        fournisseur = excluded.fournisseur,
        langue = excluded.langue,
        qualite = CASE
          WHEN excluded.qualite != 'Inconnue' THEN excluded.qualite
          ELSE lecteurs.qualite
        END,
        statut = excluded.statut,
        date_verification = excluded.date_verification
    `);

    let count = 0;
    this.db.exec('BEGIN');
    try {
      for (const item of ordered) {
        stmt.run(
          filmId,
          item.nom_serveur,
          item.fournisseur,
          item.langue,
          item.qualite,
          item.url_iframe,
          item.statut,
          now,
        );
        count += 1;
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    this.statsCache = null;
    return count;
  }

  updateLecteurStatus(lecteurId: number, statut: 'actif' | 'mort'): void {
    const now = this.nowIso();
    this.db
      .prepare('UPDATE lecteurs SET statut = ?, date_verification = ? WHERE id = ?')
      .run(statut, now, lecteurId);
    this.statsCache = null;
  }

  updateLecteurQuality(lecteurId: number, qualite: VideoQuality): void {
    const normalized = normalizeQuality(qualite);
    const now = this.nowIso();
    this.db
      .prepare('UPDATE lecteurs SET qualite = ?, date_verification = ? WHERE id = ?')
      .run(normalized, now, lecteurId);
    this.statsCache = null;
  }

  updateLecteurStatusAndQuality(
    lecteurId: number,
    statut: 'actif' | 'mort',
    qualite?: VideoQuality | null,
  ): void {
    const now = this.nowIso();
    const normalized = qualite ? normalizeQuality(qualite) : 'Inconnue';
    if (normalized !== 'Inconnue') {
      this.db
        .prepare('UPDATE lecteurs SET statut = ?, qualite = ?, date_verification = ? WHERE id = ?')
        .run(statut, normalized, now, lecteurId);
    } else {
      this.db
        .prepare('UPDATE lecteurs SET statut = ?, date_verification = ? WHERE id = ?')
        .run(statut, now, lecteurId);
    }
    this.statsCache = null;
  }

  private supabaseHeaders(prefer?: string): Record<string, string> {
    const key = this.supabaseKey || '';
    const headers: Record<string, string> = {
      apikey: key,
      Authorization: `Bearer ${key}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
    };
    if (prefer) {
      headers.Prefer = prefer;
    }
    return headers;
  }

  private parseExactCount(resp: Response): number {
    const range = resp.headers.get('content-range') || '';
    const totalPart = range.split('/')[1];
    return totalPart && /^\d+$/.test(totalPart) ? Number(totalPart) : 0;
  }

  private isMissingQualiteColumnError(status: number, bodyText: string): boolean {
    if (status !== 400 && status !== 404) return false;
    const lower = (bodyText || '').toLowerCase();
    return (
      lower.includes('qualite') &&
      (lower.includes('pgrst204') ||
        lower.includes('42703') ||
        lower.includes('does not exist') ||
        lower.includes('could not find'))
    );
  }

  private async detectSupabaseQualiteSupport(): Promise<boolean> {
    if (this.supabaseSupportsQualite !== null) {
      return this.supabaseSupportsQualite;
    }
    if (!this.supabaseUrl || !this.supabaseKey) {
      return false;
    }
    try {
      const resp = await fetch(`${this.supabaseUrl}/rest/v1/lecteurs?select=id,qualite&limit=1`, {
        headers: this.supabaseHeaders(),
        signal: AbortSignal.timeout(12000),
      });
      if (resp.ok) {
        this.supabaseSupportsQualite = true;
        return true;
      }
      const errText = await resp.text().catch(() => '');
      if (this.isMissingQualiteColumnError(resp.status, errText)) {
        this.supabaseSupportsQualite = false;
        return false;
      }
      return true;
    } catch {
      return true;
    }
  }

  async testSupabaseConnection(): Promise<SupabaseConnectionStatus> {
    const checkedAt = new Date().toISOString();
    let projectHost: string | null = null;
    if (this.supabaseUrl) {
      try {
        projectHost = new URL(this.supabaseUrl).host;
      } catch {
        projectHost = null;
      }
    }

    if (!this.supabaseUrl || !this.supabaseKey) {
      return {
        ok: false,
        configured: false,
        projectHost,
        filmsCount: 0,
        lecteursCount: 0,
        activeLecteursCount: 0,
        checkedAt,
        error: 'Variables SUPABASE_URL ou SUPABASE_SERVICE_ROLE_KEY non configurées.',
      };
    }

    try {
      this.supabaseSupportsQualite = null;
      const [filmsResp, lectResp, activeResp, qualiteReady] = await Promise.all([
        fetch(`${this.supabaseUrl}/rest/v1/films?select=id&limit=1`, {
          headers: this.supabaseHeaders('count=exact'),
          signal: AbortSignal.timeout(15000),
        }),
        fetch(`${this.supabaseUrl}/rest/v1/lecteurs?select=id&limit=1`, {
          headers: this.supabaseHeaders('count=exact'),
          signal: AbortSignal.timeout(15000),
        }),
        fetch(`${this.supabaseUrl}/rest/v1/lecteurs?select=id&statut=eq.actif&limit=1`, {
          headers: this.supabaseHeaders('count=exact'),
          signal: AbortSignal.timeout(15000),
        }),
        this.detectSupabaseQualiteSupport(),
      ]);

      if (!filmsResp.ok) {
        const errText = await filmsResp.text().catch(() => '');
        return {
          ok: false,
          configured: true,
          projectHost,
          filmsCount: 0,
          lecteursCount: 0,
          activeLecteursCount: 0,
          checkedAt,
          error: `Table films HTTP ${filmsResp.status} ${errText.slice(0, 140)}`.trim(),
        };
      }
      if (!lectResp.ok) {
        const errText = await lectResp.text().catch(() => '');
        return {
          ok: false,
          configured: true,
          projectHost,
          filmsCount: this.parseExactCount(filmsResp),
          lecteursCount: 0,
          activeLecteursCount: 0,
          checkedAt,
          error: `Table lecteurs HTTP ${lectResp.status} ${errText.slice(0, 140)}`.trim(),
        };
      }

      return {
        ok: true,
        configured: true,
        projectHost,
        filmsCount: this.parseExactCount(filmsResp),
        lecteursCount: this.parseExactCount(lectResp),
        activeLecteursCount: activeResp.ok ? this.parseExactCount(activeResp) : 0,
        qualiteColumnReady: qualiteReady,
        checkedAt,
      };
    } catch (err) {
      return {
        ok: false,
        configured: true,
        projectHost,
        filmsCount: 0,
        lecteursCount: 0,
        activeLecteursCount: 0,
        checkedAt,
        error: err instanceof Error ? err.message : 'Erreur réseau Supabase',
      };
    }
  }

  getHydrationProgress(): BackgroundSyncSnapshot {
    const snap = this.hydrationTracker.getSnapshot();
    return {
      active: this.hydrationActive,
      phase: this.hydrationPhase,
      current: this.hydrationCurrent,
      total: this.hydrationTotal,
      elapsedMs: snap.elapsedMs,
      ratePerSec: snap.ratePerSec,
      etaSeconds: snap.etaSeconds,
    };
  }

  getSupabaseSyncProgress(): BackgroundSyncSnapshot {
    const snap = this.syncTracker.getSnapshot();
    return {
      active: this.syncActive,
      phase: this.syncActive ? 'sync' : 'idle',
      current: this.syncCurrent,
      total: this.syncTotal,
      elapsedMs: snap.elapsedMs,
      ratePerSec: snap.ratePerSec,
      etaSeconds: snap.etaSeconds,
    };
  }

  async hydrateFromSupabase(): Promise<{ hydrated: boolean; films: number; lecteurs: number; partial?: boolean; error?: string }> {
    if (!this.supabaseUrl || !this.supabaseKey) {
      return { hydrated: false, films: 0, lecteurs: 0 };
    }
    const isRender = Boolean(process.env.RENDER);
    const pageSize = isRender ? 500 : 1000;
    const maxPages = 15000; // jusqu'à 2 000 000+ lignes sans accumulation en RAM
    const now = this.nowIso();
    const runGcIfAvailable = () => {
      const gcFn = (globalThis as { gc?: () => void }).gc;
      if (typeof gcFn === 'function') gcFn();
    };
    const isRenderRssCritical = (): boolean => {
      if (!isRender) return false;
      const rss = process.memoryUsage().rss;
      if (rss > 280 * 1024 * 1024) {
        this.checkpointWal(true);
        runGcIfAvailable();
        return process.memoryUsage().rss > 390 * 1024 * 1024;
      }
      return false;
    };
    const yieldBetweenPages = async (pageIndex: number): Promise<void> => {
      if (isRender && (pageIndex + 1) % 10 === 0 && process.memoryUsage().rss > 200 * 1024 * 1024) {
        runGcIfAvailable();
      }
      await new Promise((resolve) => setImmediate(resolve));
    };

    this.hydrationActive = true;
    this.hydrationPhase = 'films';
    this.hydrationCurrent = 0;
    this.hydrationTotal = 0;
    this.hydrationTracker.start(0, 'lignes');

    try {
      const [filmsCountResp, lectCountResp] = await Promise.all([
        fetch(`${this.supabaseUrl}/rest/v1/films?select=id&limit=1`, {
          headers: { ...this.supabaseHeaders(), Prefer: 'count=exact', Range: '0-0' },
          signal: AbortSignal.timeout(10000),
        }).catch(() => null),
        fetch(`${this.supabaseUrl}/rest/v1/lecteurs?select=id&limit=1`, {
          headers: { ...this.supabaseHeaders(), Prefer: 'count=exact', Range: '0-0' },
          signal: AbortSignal.timeout(10000),
        }).catch(() => null),
      ]);
      const estFilms = filmsCountResp?.ok ? this.parseExactCount(filmsCountResp) : 0;
      const estLecteurs = lectCountResp?.ok ? this.parseExactCount(lectCountResp) : 0;
      await Promise.all([
        filmsCountResp?.body?.cancel().catch(() => undefined),
        lectCountResp?.body?.cancel().catch(() => undefined),
      ]);
      const initialTotal = estFilms + estLecteurs;
      if (initialTotal > 0) {
        this.hydrationTotal = initialTotal;
        this.hydrationTracker.setTotal(initialTotal);
      }

      const fetchSupabaseJsonPage = async <T>(url: string): Promise<T[]> => {
        const backoffMs = [400, 1200, 2500];
        let lastErr: unknown = null;
        for (let attempt = 0; attempt < backoffMs.length; attempt += 1) {
          try {
            const resp = await fetch(url, {
              headers: this.supabaseHeaders(),
              signal: AbortSignal.timeout(25000),
            });
            if (resp.ok) {
              const data = (await resp.json().catch(() => [])) as T[];
              return Array.isArray(data) ? data : [];
            }
            await resp.body?.cancel().catch(() => undefined);
            lastErr = new Error(`HTTP ${resp.status}`);
          } catch (err) {
            lastErr = err;
          }
          if (attempt < backoffMs.length - 1) {
            await new Promise((r) => setTimeout(r, backoffMs[attempt]));
          }
        }
        throw lastErr instanceof Error ? lastErr : new Error('Erreur réseau Supabase');
      };

      const localFilmCountRow = this.db
        .prepare("SELECT COUNT(*) AS c FROM films WHERE url_source NOT LIKE '%.example.test%'")
        .get() as { c: number };
      const localLecteurCountRow = this.db
        .prepare("SELECT COUNT(*) AS c FROM lecteurs WHERE url_iframe NOT LIKE '%.example.test%'")
        .get() as { c: number };
      const localFilmsCount = Number(localFilmCountRow?.c || 0);
      const localLecteursCount = Number(localLecteurCountRow?.c || 0);
      const canSkipCatalogHydration =
        process.env.FORCE_FULL_HYDRATION !== 'true' &&
        estFilms > 0 &&
        estLecteurs > 0 &&
        localFilmsCount === estFilms &&
        localLecteursCount === estLecteurs;

      let hydratedFilms = 0;
      let savedLecteurs = 0;
      let partial = false;

      if (canSkipCatalogHydration) {
        hydratedFilms = localFilmsCount;
        savedLecteurs = localLecteursCount;
        this.hydrationCurrent = hydratedFilms + savedLecteurs;
        this.hydrationTotal = Math.max(this.hydrationTotal, this.hydrationCurrent);
        this.hydrationTracker.update(this.hydrationCurrent, this.hydrationTotal);
      } else {
        this.db.exec(`
          DROP TABLE IF EXISTS temp._hydrate_film_map;
          CREATE TEMP TABLE _hydrate_film_map (
            remote_id INTEGER PRIMARY KEY,
            local_id INTEGER NOT NULL
          );
        `);
        const insertRemoteMapStmt = this.db.prepare(
          'INSERT OR REPLACE INTO temp._hydrate_film_map (remote_id, local_id) VALUES (?, ?)',
        );
        const selectRemoteMapStmt = this.db.prepare(
          'SELECT local_id FROM temp._hydrate_film_map WHERE remote_id = ?',
        );

        const filmUpsertStmt = this.db.prepare(`
          INSERT INTO films (
            media_type, titre, titre_serie, saison, episode, code_episode,
            annee, slug, cle_tri, tmdb_id, url_source, lastmod, date_ajout
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(url_source) DO UPDATE SET
            media_type = excluded.media_type,
            titre = excluded.titre,
            titre_serie = excluded.titre_serie,
            saison = excluded.saison,
            episode = excluded.episode,
            code_episode = excluded.code_episode,
            annee = COALESCE(excluded.annee, films.annee),
            slug = excluded.slug,
            cle_tri = excluded.cle_tri,
            tmdb_id = COALESCE(excluded.tmdb_id, films.tmdb_id),
            lastmod = COALESCE(excluded.lastmod, films.lastmod)
          RETURNING id
        `);

        type RemoteFilmRow = {
          id: number;
          media_type?: MediaType;
          titre: string;
          titre_serie?: string | null;
          saison?: number | null;
          episode?: number | null;
          code_episode?: string | null;
          annee?: number | null;
          slug?: string | null;
          cle_tri?: string | null;
          tmdb_id: string | null;
          url_source: string;
          lastmod: string | null;
          date_ajout?: string | null;
        };

        const processFilmPage = async (
          lastId: number,
        ): Promise<{ count: number; tailId: number | null }> => {
          const filterPart = lastId > 0 ? `id=gt.${lastId}&` : '';
          const filmsFetchUrl = `${this.supabaseUrl}/rest/v1/films?${filterPart}select=id,media_type,titre,titre_serie,saison,episode,code_episode,annee,slug,cle_tri,tmdb_id,url_source,lastmod,date_ajout&order=id.asc&limit=${pageSize}`;
          const batch = await fetchSupabaseJsonPage<RemoteFilmRow>(filmsFetchUrl);
          if (batch.length === 0) {
            return { count: 0, tailId: null };
          }

          this.db.exec('BEGIN');
          try {
            for (const f of batch) {
              let media_type: MediaType =
                f.media_type === 'film' || f.media_type === 'serie' || f.media_type === 'anime'
                  ? f.media_type
                  : 'film';
              let titre = f.titre;
              let titre_serie = f.titre_serie ?? null;
              let saison = f.saison ?? null;
              let episode = f.episode ?? null;
              let code_episode = f.code_episode ?? null;
              let annee = f.annee ?? null;
              let slug = f.slug || '';
              let cle_tri = f.cle_tri || '';

              if (!slug || !cle_tri) {
                const computed = classifyAndNormalizeMedia({
                  rawTitle: f.titre,
                  url: f.url_source,
                  mediaHint: f.media_type ?? null,
                  yearHint: f.annee ?? null,
                });
                media_type = f.media_type ?? computed.media_type;
                titre = computed.titre;
                titre_serie = f.titre_serie !== undefined ? f.titre_serie : computed.titre_serie;
                saison = f.saison !== undefined ? f.saison : computed.saison;
                episode = f.episode !== undefined ? f.episode : computed.episode;
                code_episode = f.code_episode !== undefined ? f.code_episode : computed.code_episode;
                annee = f.annee !== undefined ? f.annee : computed.annee;
                slug = f.slug || computed.slug;
                cle_tri = f.cle_tri || computed.cle_tri;
              }

              const row = filmUpsertStmt.get(
                media_type,
                titre,
                titre_serie,
                saison,
                episode,
                code_episode,
                annee,
                slug,
                cle_tri,
                f.tmdb_id,
                f.url_source,
                f.lastmod,
                f.date_ajout || now,
              ) as { id: number } | undefined;
              if (row) {
                insertRemoteMapStmt.run(f.id, Number(row.id));
              }
              hydratedFilms += 1;
            }
            this.db.exec('COMMIT');
          } catch (innerErr) {
            this.db.exec('ROLLBACK');
            throw innerErr;
          }

          const tailFilm = batch[batch.length - 1];
          const count = batch.length;
          const tailId = typeof tailFilm?.id === 'number' ? tailFilm.id : null;
          batch.length = 0;
          return { count, tailId };
        };

        let lastFilmRemoteId = 0;
        for (let page = 0; page < maxPages; page += 1) {
          const { count, tailId } = await processFilmPage(lastFilmRemoteId);
          if (count === 0) {
            break;
          }

          this.hydrationCurrent = hydratedFilms + savedLecteurs;
          this.hydrationTotal = Math.max(this.hydrationTotal, this.hydrationCurrent);
          this.hydrationTracker.update(this.hydrationCurrent, this.hydrationTotal);

          if ((page + 1) % 25 === 0) {
            this.checkpointWal(isRender);
          }

          if (isRenderRssCritical()) {
            partial = true;
            break;
          }

          if (count < pageSize || tailId === null) {
            break;
          }
          lastFilmRemoteId = tailId;
          await yieldBetweenPages(page);
        }

        this.checkpointWal(true);
        this.hydrationPhase = 'lecteurs';
        const lectUpsertStmt = this.db.prepare(`
          INSERT INTO lecteurs (film_id, nom_serveur, fournisseur, langue, qualite, url_iframe, statut, date_verification)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(film_id, url_iframe) DO UPDATE SET
            nom_serveur = excluded.nom_serveur,
            fournisseur = excluded.fournisseur,
            langue = excluded.langue,
            qualite = CASE
              WHEN excluded.qualite != 'Inconnue' THEN excluded.qualite
              ELSE lecteurs.qualite
            END,
            statut = excluded.statut,
            date_verification = excluded.date_verification
        `);

        let includeQualiteSelect = await this.detectSupabaseQualiteSupport();
        type RemoteLecteurRow = {
          id?: number;
          film_id: number;
          nom_serveur: string;
          fournisseur?: string | null;
          langue: string | null;
          qualite?: string | null;
          url_iframe: string;
          statut: 'actif' | 'mort';
          date_verification?: string | null;
        };

        const processLecteurPage = async (
          lastId: number,
        ): Promise<{ count: number; tailId: number | null }> => {
          const filterPart = lastId > 0 ? `id=gt.${lastId}&` : '';
          const selectCols = includeQualiteSelect
            ? 'id,film_id,nom_serveur,fournisseur,langue,qualite,url_iframe,statut,date_verification'
            : 'id,film_id,nom_serveur,fournisseur,langue,url_iframe,statut,date_verification';
          const lectFetchUrl = `${this.supabaseUrl}/rest/v1/lecteurs?${filterPart}select=${selectCols}&order=id.asc&limit=${pageSize}`;
          let batch: RemoteLecteurRow[];
          try {
            batch = await fetchSupabaseJsonPage<RemoteLecteurRow>(lectFetchUrl);
          } catch (err) {
            if (includeQualiteSelect && err instanceof Error && err.message.includes('HTTP 400')) {
              includeQualiteSelect = false;
              this.supabaseSupportsQualite = false;
              const fallbackUrl = `${this.supabaseUrl}/rest/v1/lecteurs?${filterPart}select=id,film_id,nom_serveur,fournisseur,langue,url_iframe,statut,date_verification&order=id.asc&limit=${pageSize}`;
              batch = await fetchSupabaseJsonPage<RemoteLecteurRow>(fallbackUrl);
            } else {
              throw err;
            }
          }
          if (batch.length === 0) {
            return { count: 0, tailId: null };
          }

          this.db.exec('BEGIN');
          try {
            for (const l of batch) {
              const mapRow = selectRemoteMapStmt.get(l.film_id) as { local_id: number } | undefined;
              const localFilmId = mapRow ? Number(mapRow.local_id) : 0;
              const cleanUrl = (l.url_iframe || '').trim();
              if (!localFilmId || !cleanUrl) continue;

              let nom_serveur = (l.nom_serveur || '').trim();
              let fournisseur = (l.fournisseur || '').trim();
              let langue = (l.langue || '').trim();

              if (!fournisseur || !nom_serveur.includes(' · ') || !langue || langue === 'Inconnue') {
                const normP = normalizePlayerInfo({
                  rawServerLabel: nom_serveur || 'Serveur',
                  urlIframe: cleanUrl,
                });
                fournisseur = fournisseur || normP.fournisseur;
                nom_serveur = nom_serveur.includes(' · ') ? nom_serveur : normP.nom_serveur;
                langue = langue && langue !== 'Inconnue' ? normalizeLanguage(langue) : normP.langue;
              }

              const directQualite = l.qualite ? normalizeQuality(l.qualite) : 'Inconnue';
              const qualite =
                directQualite !== 'Inconnue'
                  ? directQualite
                  : inferQualityFromLabels({
                      nomServeur: nom_serveur,
                      fournisseur: fournisseur || 'Iframe',
                      urlIframe: cleanUrl,
                    });

              const statut: 'actif' | 'mort' =
                l.statut === 'mort'
                  ? isMyTvPlayer({
                      urlIframe: cleanUrl,
                      fournisseur: fournisseur || 'Iframe',
                      nomServeur: nom_serveur,
                    })
                    ? 'actif'
                    : 'mort'
                  : 'actif';
              lectUpsertStmt.run(
                localFilmId,
                nom_serveur,
                fournisseur || 'Iframe',
                langue || 'Inconnue',
                qualite,
                cleanUrl,
                statut,
                l.date_verification || now,
              );
              savedLecteurs += 1;
            }
            this.db.exec('COMMIT');
          } catch (innerErr) {
            this.db.exec('ROLLBACK');
            throw innerErr;
          }

          const tailLecteur = batch[batch.length - 1];
          const count = batch.length;
          const tailId = typeof tailLecteur?.id === 'number' ? tailLecteur.id : null;
          batch.length = 0;
          return { count, tailId };
        };

        let lastLecteurRemoteId = 0;
        for (let page = 0; page < maxPages; page += 1) {
          const { count, tailId } = await processLecteurPage(lastLecteurRemoteId);
          if (count === 0) {
            break;
          }

          this.hydrationCurrent = hydratedFilms + savedLecteurs;
          this.hydrationTotal = Math.max(this.hydrationTotal, this.hydrationCurrent);
          this.hydrationTracker.update(this.hydrationCurrent, this.hydrationTotal);

          if ((page + 1) % 25 === 0) {
            this.checkpointWal(isRender);
          }

          if (isRenderRssCritical()) {
            partial = true;
            break;
          }

          if (count < pageSize || tailId === null) {
            break;
          }
          lastLecteurRemoteId = tailId;
          await yieldBetweenPages(page);
        }

        this.db.exec('DROP TABLE IF EXISTS temp._hydrate_film_map;');
        this.checkpointWal(true);
      }
      this.hydrationPhase = 'sitemap';
      // Restauration optionnelle du cache sitemap depuis Supabase en streaming pur (0 rétention V8)
      try {
        const [metaResp, smCountResp] = await Promise.all([
          fetch(
            `${this.supabaseUrl}/rest/v1/sitemap_meta?id=eq.1&select=sub_sitemaps_count,last_discovered_at&limit=1`,
            { headers: this.supabaseHeaders(), signal: AbortSignal.timeout(10000) },
          ).catch(() => null),
          fetch(`${this.supabaseUrl}/rest/v1/sitemap_entries?select=url&limit=1`, {
            headers: { ...this.supabaseHeaders(), Prefer: 'count=exact', Range: '0-0' },
            signal: AbortSignal.timeout(10000),
          }).catch(() => null),
        ]);

        const remoteSitemapCount = smCountResp?.ok ? this.parseExactCount(smCountResp) : 0;
        await smCountResp?.body?.cancel().catch(() => undefined);

        if (metaResp?.ok) {
          const metaRows = (await metaResp.json().catch(() => [])) as Array<{
            sub_sitemaps_count?: number;
            last_discovered_at?: string | null;
          }>;
          const meta = metaRows[0];
          const localSummary = this.getDiscoveredSitemapSummary();
          const alreadyFreshLocally =
            Boolean(meta) &&
            localSummary.totalDiscovered > 0 &&
            localSummary.lastDiscoveredAt === (meta?.last_discovered_at ?? null) &&
            (remoteSitemapCount === 0 || localSummary.totalDiscovered === remoteSitemapCount);

          if (!alreadyFreshLocally) {
            if (remoteSitemapCount > 0) {
              this.hydrationTotal = Math.max(
                this.hydrationTotal,
                hydratedFilms + savedLecteurs + remoteSitemapCount,
              );
              this.hydrationTracker.setTotal(this.hydrationTotal);
            }

            let restoredSitemaps = 0;
            const upsertSmStmt = this.db.prepare(
              'INSERT OR REPLACE INTO sitemap_entries (url, lastmod) VALUES (?, ?)',
            );

            const processSitemapPage = async (
              lastUrl: string | null,
              isFirstPage: boolean,
            ): Promise<{ count: number; tailUrl: string | null }> => {
              const filterPart = lastUrl ? `url=gt.${encodeURIComponent(lastUrl)}&` : '';
              let smBatch: Array<{ url: string; lastmod: string | null }>;
              try {
                smBatch = await fetchSupabaseJsonPage<{ url: string; lastmod: string | null }>(
                  `${this.supabaseUrl}/rest/v1/sitemap_entries?${filterPart}select=url,lastmod&order=url.asc&limit=${pageSize}`,
                );
              } catch {
                return { count: 0, tailUrl: null };
              }
              if (smBatch.length === 0) return { count: 0, tailUrl: null };

              if (isFirstPage) {
                this.db.exec('DELETE FROM sitemap_entries;');
              }
              this.db.exec('BEGIN');
              try {
                for (const entry of smBatch) {
                  if (!entry.url) continue;
                  upsertSmStmt.run(entry.url, entry.lastmod ?? null);
                  restoredSitemaps += 1;
                }
                this.db.exec('COMMIT');
              } catch (innerErr) {
                this.db.exec('ROLLBACK');
                throw innerErr;
              }

              const tailSm = smBatch[smBatch.length - 1];
              const count = smBatch.length;
              const tailUrl = tailSm?.url || null;
              smBatch.length = 0;
              return { count, tailUrl };
            };

            let lastSitemapUrl: string | null = null;
            for (let page = 0; page < maxPages; page += 1) {
              const { count, tailUrl } = await processSitemapPage(lastSitemapUrl, page === 0);
              if (count === 0) break;

              this.hydrationCurrent = hydratedFilms + savedLecteurs + restoredSitemaps;
              this.hydrationTotal = Math.max(this.hydrationTotal, this.hydrationCurrent);
              this.hydrationTracker.update(this.hydrationCurrent, this.hydrationTotal);

              if ((page + 1) % 25 === 0) {
                this.checkpointWal(isRender);
              }

              if (isRenderRssCritical()) {
                partial = true;
                break;
              }

              if (count < pageSize || !tailUrl) break;
              lastSitemapUrl = tailUrl;
              await yieldBetweenPages(page);
            }

            if (restoredSitemaps > 0 && meta) {
              this.db
                .prepare(
                  `INSERT INTO sitemap_meta (id, sub_sitemaps_count, last_discovered_at)
                   VALUES (1, ?, ?)
                   ON CONFLICT(id) DO UPDATE SET
                     sub_sitemaps_count = excluded.sub_sitemaps_count,
                     last_discovered_at = excluded.last_discovered_at`,
                )
                .run(Number(meta.sub_sitemaps_count) || 0, meta.last_discovered_at ?? null);
            }
            this.checkpointWal(true);
          }
        } else {
          await metaResp?.body?.cancel().catch(() => undefined);
        }
      } catch {
        // Optionnel : ne bloque jamais l'hydratation films/lecteurs si sitemap_entries n'est pas encore créé
      }

      return { hydrated: true, films: hydratedFilms, lecteurs: savedLecteurs, partial };
    } catch (err) {
      return {
        hydrated: false,
        films: 0,
        lecteurs: 0,
        error: err instanceof Error ? err.message : 'Erreur hydratation Supabase',
      };
    } finally {
      try {
        this.db.exec('DROP TABLE IF EXISTS temp._hydrate_film_map;');
      } catch {
        // Ignorer
      }
      this.statsCache = null;
      this.hydrationTracker.finish();
      this.hydrationActive = false;
      this.hydrationPhase = 'idle';
    }
  }

  async syncFilmToSupabase(
    rawTitre: string,
    tmdbId: string | null,
    urlSource: string,
    lastmod: string | null,
    lecteurs: PlayerUpsertInput[],
    metadata?: FilmUpsertMetadata,
  ): Promise<{ synced: boolean; savedLecteurs: number; error?: string }> {
    if (!this.supabaseUrl || !this.supabaseKey) {
      return { synced: false, savedLecteurs: 0 };
    }

    const norm = classifyAndNormalizeMedia({
      rawTitle: rawTitre,
      url: urlSource,
      mediaHint: metadata?.media_type ?? null,
      yearHint: metadata?.annee ?? null,
    });

    const upsertHeaders = this.supabaseHeaders('resolution=merge-duplicates,return=representation');

    try {
      const filmResp = await fetch(`${this.supabaseUrl}/rest/v1/films?on_conflict=url_source`, {
        method: 'POST',
        headers: upsertHeaders,
        body: JSON.stringify([
          {
            media_type: metadata?.media_type ?? norm.media_type,
            titre: norm.titre,
            titre_serie: metadata?.titre_serie !== undefined ? metadata.titre_serie : norm.titre_serie,
            saison: metadata?.saison !== undefined ? metadata.saison : norm.saison,
            episode: metadata?.episode !== undefined ? metadata.episode : norm.episode,
            code_episode: metadata?.code_episode !== undefined ? metadata.code_episode : norm.code_episode,
            annee: metadata?.annee !== undefined ? metadata.annee : norm.annee,
            slug: metadata?.slug || norm.slug,
            cle_tri: metadata?.cle_tri || norm.cle_tri,
            tmdb_id: tmdbId,
            url_source: urlSource,
            lastmod,
          },
        ]),
      });

      if (!filmResp.ok) {
        const errBody = await filmResp.text().catch(() => '');
        return {
          synced: false,
          savedLecteurs: 0,
          error: `Supabase films HTTP ${filmResp.status} ${errBody.slice(0, 140)}`.trim(),
        };
      }

      const filmRows = (await filmResp.json().catch(() => [])) as Array<{ id: number }>;
      let remoteFilmId = filmRows[0]?.id;

      if (!remoteFilmId) {
        const lookupResp = await fetch(
          `${this.supabaseUrl}/rest/v1/films?url_source=eq.${encodeURIComponent(urlSource)}&select=id&limit=1`,
          { headers: this.supabaseHeaders() },
        );
        if (lookupResp.ok) {
          const lookupRows = (await lookupResp.json().catch(() => [])) as Array<{ id: number }>;
          remoteFilmId = lookupRows[0]?.id;
        }
      }

      if (!remoteFilmId) {
        return { synced: false, savedLecteurs: 0, error: 'ID film Supabase introuvable après upsert' };
      }

      if (lecteurs.length === 0) {
        return { synced: true, savedLecteurs: 0 };
      }

      const nowIso = new Date().toISOString();
      const ordered = sortLecteursDeterministically(
        lecteurs.map((l) => {
          const np = normalizePlayerInfo({
            rawServerLabel: l.nom_serveur,
            urlIframe: l.url_iframe,
          });
          const nomServeur = l.nom_serveur.includes(' · ') ? l.nom_serveur : np.nom_serveur;
          const fournisseur = l.fournisseur || np.fournisseur;
          return {
            nom_serveur: nomServeur,
            fournisseur,
            langue: l.langue !== 'Inconnue' ? normalizeLanguage(l.langue) : np.langue,
            qualite: pickBestQuality([
              l.qualite,
              inferQualityFromLabels({
                nomServeur,
                fournisseur,
                urlIframe: l.url_iframe,
                rawLabel: l.nom_serveur,
              }),
            ]),
            url_iframe: l.url_iframe,
            statut: l.statut,
          };
        }),
      );

      const includeQualite = this.supabaseSupportsQualite !== false;
      const buildPayload = (withQualite: boolean) =>
        ordered.map((l) => ({
          film_id: remoteFilmId,
          nom_serveur: l.nom_serveur,
          fournisseur: l.fournisseur,
          langue: l.langue,
          ...(withQualite ? { qualite: l.qualite } : {}),
          url_iframe: l.url_iframe,
          statut: l.statut,
          date_verification: nowIso,
        }));

      let payload = buildPayload(includeQualite);
      let lectResp = await fetch(
        `${this.supabaseUrl}/rest/v1/lecteurs?on_conflict=film_id,url_iframe`,
        {
          method: 'POST',
          headers: upsertHeaders,
          body: JSON.stringify(payload),
        },
      );

      if (!lectResp.ok && includeQualite) {
        const errBody = await lectResp.text().catch(() => '');
        if (this.isMissingQualiteColumnError(lectResp.status, errBody)) {
          this.supabaseSupportsQualite = false;
          payload = buildPayload(false);
          lectResp = await fetch(
            `${this.supabaseUrl}/rest/v1/lecteurs?on_conflict=film_id,url_iframe`,
            {
              method: 'POST',
              headers: upsertHeaders,
              body: JSON.stringify(payload),
            },
          );
        } else {
          return {
            synced: false,
            savedLecteurs: 0,
            error: `Supabase lecteurs HTTP ${lectResp.status} ${errBody.slice(0, 140)}`.trim(),
          };
        }
      }

      if (!lectResp.ok) {
        const errBody = await lectResp.text().catch(() => '');
        return {
          synced: false,
          savedLecteurs: 0,
          error: `Supabase lecteurs HTTP ${lectResp.status} ${errBody.slice(0, 140)}`.trim(),
        };
      }
      return { synced: true, savedLecteurs: payload.length };
    } catch (err) {
      return {
        synced: false,
        savedLecteurs: 0,
        error: err instanceof Error ? err.message : 'Erreur réseau Supabase',
      };
    }
  }

  async syncLecteurStatusToSupabase(
    urlSource: string,
    urlIframe: string,
    statut: 'actif' | 'mort',
  ): Promise<void> {
    if (!this.supabaseUrl || !this.supabaseKey) return;
    try {
      const lookupResp = await fetch(
        `${this.supabaseUrl}/rest/v1/films?url_source=eq.${encodeURIComponent(urlSource)}&select=id&limit=1`,
        { headers: this.supabaseHeaders() },
      );
      if (!lookupResp.ok) return;
      const rows = (await lookupResp.json().catch(() => [])) as Array<{ id: number }>;
      const remoteFilmId = rows[0]?.id;
      if (!remoteFilmId) return;

      await fetch(
        `${this.supabaseUrl}/rest/v1/lecteurs?film_id=eq.${remoteFilmId}&url_iframe=eq.${encodeURIComponent(
          urlIframe,
        )}`,
        {
          method: 'PATCH',
          headers: this.supabaseHeaders(),
          body: JSON.stringify({
            statut,
            date_verification: new Date().toISOString(),
          }),
        },
      );
    } catch {
      // Non-bloquant
    }
  }

  checkpointWal(truncate = false): void {
    try {
      this.db.exec(truncate ? 'PRAGMA wal_checkpoint(TRUNCATE);' : 'PRAGMA wal_checkpoint(PASSIVE);');
    } catch {
      try {
        this.db.exec('PRAGMA wal_checkpoint(PASSIVE);');
      } catch {
        // Non-bloquant
      }
    }
  }

  async syncLecteurStatusesBatchToSupabase(
    updates: Array<{
      urlSource: string;
      urlIframe: string;
      statut: 'actif' | 'mort';
      previousStatut?: 'actif' | 'mort';
    }>,
  ): Promise<void> {
    if (!this.supabaseUrl || !this.supabaseKey || updates.length === 0) return;
    try {
      const nowIso = new Date().toISOString();
      const changed = updates.filter(
        (u) => u.previousStatut === undefined || u.previousStatut !== u.statut,
      );
      const unchanged = updates.filter(
        (u) => u.previousStatut !== undefined && u.previousStatut === u.statut,
      );

      if (changed.length > 0) {
        const uniqueSources = Array.from(new Set(changed.map((u) => u.urlSource).filter(Boolean)));
        if (uniqueSources.length > 0) {
          const inList = uniqueSources.map((u) => `"${u.replace(/"/g, '\\"')}"`).join(',');
          const lookupResp = await fetch(
            `${this.supabaseUrl}/rest/v1/films?url_source=in.(${encodeURIComponent(inList)})&select=id,url_source`,
            { headers: this.supabaseHeaders(), signal: AbortSignal.timeout(15000) },
          );
          if (lookupResp.ok) {
            const rows = (await lookupResp.json().catch(() => [])) as Array<{
              id: number;
              url_source: string;
            }>;
            const idByUrl = new Map<string, number>();
            for (const r of rows) {
              idByUrl.set(r.url_source, r.id);
            }

            await Promise.all(
              changed.map(async (u) => {
                const remoteFilmId = idByUrl.get(u.urlSource);
                if (!remoteFilmId) return;
                await fetch(
                  `${this.supabaseUrl}/rest/v1/lecteurs?film_id=eq.${remoteFilmId}&url_iframe=eq.${encodeURIComponent(
                    u.urlIframe,
                  )}`,
                  {
                    method: 'PATCH',
                    headers: this.supabaseHeaders(),
                    body: JSON.stringify({
                      statut: u.statut,
                      date_verification: nowIso,
                    }),
                    signal: AbortSignal.timeout(15000),
                  },
                ).catch(() => undefined);
              }),
            );
          }
        }
      }

      if (unchanged.length > 0) {
        for (const statusGroup of ['actif', 'mort'] as const) {
          const groupUrls = Array.from(
            new Set(
              unchanged
                .filter((u) => u.statut === statusGroup && u.urlIframe)
                .map((u) => u.urlIframe),
            ),
          );
          if (groupUrls.length === 0) continue;

          for (let i = 0; i < groupUrls.length; i += 12) {
            const slice = groupUrls.slice(i, i + 12);
            const inList = slice.map((u) => `"${u.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`).join(',');
            await fetch(
              `${this.supabaseUrl}/rest/v1/lecteurs?url_iframe=in.(${encodeURIComponent(inList)})&statut=eq.${statusGroup}`,
              {
                method: 'PATCH',
                headers: this.supabaseHeaders(),
                body: JSON.stringify({ date_verification: nowIso }),
                signal: AbortSignal.timeout(15000),
              },
            ).catch(() => undefined);
          }
        }
      }
    } catch {
      // Non-bloquant
    }
  }

  async syncFilmsBatchToSupabase(
    items: Array<{
      rawTitre: string;
      tmdbId: string | null;
      urlSource: string;
      lastmod: string | null;
      lecteurs: PlayerUpsertInput[];
      metadata?: FilmUpsertMetadata;
    }>,
  ): Promise<{ filmsSynced: number; lecteursSynced: number; errors: string[] }> {
    if (!this.supabaseUrl || !this.supabaseKey || items.length === 0) {
      return { filmsSynced: 0, lecteursSynced: 0, errors: [] };
    }

    const upsertHeaders = this.supabaseHeaders('resolution=merge-duplicates,return=representation');
    const upsertMinimalHeaders = this.supabaseHeaders('resolution=merge-duplicates,return=minimal');
    const nowIso = new Date().toISOString();

    const filmPayloads = items.map((item) => {
      const norm = classifyAndNormalizeMedia({
        rawTitle: item.rawTitre,
        url: item.urlSource,
        mediaHint: item.metadata?.media_type ?? null,
        yearHint: item.metadata?.annee ?? null,
        episodeHint: item.metadata?.episode ?? null,
      });
      return {
        media_type: item.metadata?.media_type ?? norm.media_type,
        titre: norm.titre,
        titre_serie:
          item.metadata?.titre_serie !== undefined ? item.metadata.titre_serie : norm.titre_serie,
        saison: item.metadata?.saison !== undefined ? item.metadata.saison : norm.saison,
        episode: item.metadata?.episode !== undefined ? item.metadata.episode : norm.episode,
        code_episode:
          item.metadata?.code_episode !== undefined
            ? item.metadata.code_episode
            : norm.code_episode,
        annee: item.metadata?.annee !== undefined ? item.metadata.annee : norm.annee,
        slug: item.metadata?.slug || norm.slug,
        cle_tri: item.metadata?.cle_tri || norm.cle_tri,
        tmdb_id: item.tmdbId,
        url_source: item.urlSource,
        lastmod: item.lastmod,
      };
    });

    const postWithRetry = async (url: string, headers: Record<string, string>, body: string): Promise<Response> => {
      const backoffMs = [400, 1200];
      let lastResp: Response | null = null;
      let lastErr: unknown = null;
      for (let attempt = 0; attempt <= backoffMs.length; attempt += 1) {
        try {
          const resp = await fetch(url, {
            method: 'POST',
            headers,
            body,
            signal: AbortSignal.timeout(20000),
          });
          if (resp.ok) return resp;
          lastResp = resp;
          const retryable = resp.status === 408 || resp.status === 429 || resp.status >= 500;
          if (!retryable) return resp;
          if (attempt < backoffMs.length) {
            await resp.body?.cancel().catch(() => undefined);
          }
        } catch (err) {
          lastErr = err;
        }
        if (attempt < backoffMs.length) {
          await new Promise((r) => setTimeout(r, backoffMs[attempt]));
        }
      }
      if (lastResp) return lastResp;
      throw lastErr instanceof Error ? lastErr : new Error('Erreur réseau Supabase batch');
    };

    try {
      const filmResp = await postWithRetry(
        `${this.supabaseUrl}/rest/v1/films?on_conflict=url_source`,
        upsertHeaders,
        JSON.stringify(filmPayloads),
      );

      if (!filmResp.ok) {
        const errBody = await filmResp.text().catch(() => '');
        return {
          filmsSynced: 0,
          lecteursSynced: 0,
          errors: [`Supabase films batch HTTP ${filmResp.status} ${errBody.slice(0, 140)}`.trim()],
        };
      }

      const returnedFilms = (await filmResp.json().catch(() => [])) as Array<{
        id: number;
        url_source: string;
      }>;
      const remoteIdByUrl = new Map<string, number>();
      for (const rf of returnedFilms) {
        if (rf?.id && rf?.url_source) {
          remoteIdByUrl.set(rf.url_source, rf.id);
        }
      }

      const missingUrls = items
        .map((i) => i.urlSource)
        .filter((u) => Boolean(u) && !remoteIdByUrl.has(u));
      if (missingUrls.length > 0) {
        for (let i = 0; i < missingUrls.length; i += 25) {
          const slice = missingUrls.slice(i, i + 25);
          const inList = slice.map((u) => `"${u.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`).join(',');
          const lookupResp = await fetch(
            `${this.supabaseUrl}/rest/v1/films?url_source=in.(${encodeURIComponent(inList)})&select=id,url_source`,
            { headers: this.supabaseHeaders(), signal: AbortSignal.timeout(15000) },
          ).catch(() => null);
          if (lookupResp?.ok) {
            const lookupRows = (await lookupResp.json().catch(() => [])) as Array<{
              id: number;
              url_source: string;
            }>;
            for (const rf of lookupRows) {
              if (rf?.id && rf?.url_source) {
                remoteIdByUrl.set(rf.url_source, rf.id);
              }
            }
          }
        }
      }

      const lectPayload: Array<{
        film_id: number;
        nom_serveur: string;
        fournisseur: string;
        langue: string;
        qualite?: VideoQuality;
        url_iframe: string;
        statut: 'actif' | 'mort';
        date_verification: string;
      }> = [];
      const seenPair = new Set<string>();
      const includeQualite = this.supabaseSupportsQualite !== false;

      for (const item of items) {
        const remoteFilmId = remoteIdByUrl.get(item.urlSource);
        if (!remoteFilmId || item.lecteurs.length === 0) continue;

        const ordered = sortLecteursDeterministically(
          item.lecteurs.map((l) => {
            const np = normalizePlayerInfo({
              rawServerLabel: l.nom_serveur,
              urlIframe: l.url_iframe,
            });
            const nomServeur = l.nom_serveur.includes(' · ') ? l.nom_serveur : np.nom_serveur;
            const fournisseur = l.fournisseur || np.fournisseur;
            return {
              nom_serveur: nomServeur,
              fournisseur,
              langue: l.langue !== 'Inconnue' ? normalizeLanguage(l.langue) : np.langue,
              qualite: pickBestQuality([
                l.qualite,
                inferQualityFromLabels({
                  nomServeur,
                  fournisseur,
                  urlIframe: l.url_iframe,
                  rawLabel: l.nom_serveur,
                }),
              ]),
              url_iframe: l.url_iframe,
              statut: l.statut,
            };
          }),
        );

        for (const l of ordered) {
          const pairKey = `${remoteFilmId}|${l.url_iframe}`;
          if (seenPair.has(pairKey)) continue;
          seenPair.add(pairKey);
          lectPayload.push({
            film_id: remoteFilmId,
            nom_serveur: l.nom_serveur,
            fournisseur: l.fournisseur,
            langue: l.langue,
            ...(includeQualite ? { qualite: l.qualite } : {}),
            url_iframe: l.url_iframe,
            statut: l.statut,
            date_verification: nowIso,
          });
        }
      }

      let lecteursSynced = 0;
      const errors: string[] = [];
      const lectChunkSize = 500;
      for (let i = 0; i < lectPayload.length; i += lectChunkSize) {
        let slice = lectPayload.slice(i, i + lectChunkSize);
        let lectResp = await postWithRetry(
          `${this.supabaseUrl}/rest/v1/lecteurs?on_conflict=film_id,url_iframe`,
          upsertMinimalHeaders,
          JSON.stringify(slice),
        );
        if (!lectResp.ok && includeQualite) {
          const errBody = await lectResp.text().catch(() => '');
          if (this.isMissingQualiteColumnError(lectResp.status, errBody)) {
            this.supabaseSupportsQualite = false;
            slice = slice.map(({ qualite: _ignored, ...rest }) => rest);
            lectResp = await postWithRetry(
              `${this.supabaseUrl}/rest/v1/lecteurs?on_conflict=film_id,url_iframe`,
              upsertMinimalHeaders,
              JSON.stringify(slice),
            );
          } else {
            errors.push(`Supabase lecteurs batch HTTP ${lectResp.status} ${errBody.slice(0, 140)}`.trim());
            continue;
          }
        }
        if (!lectResp.ok) {
          const errBody = await lectResp.text().catch(() => '');
          errors.push(`Supabase lecteurs batch HTTP ${lectResp.status} ${errBody.slice(0, 140)}`.trim());
        } else {
          lecteursSynced += slice.length;
        }
      }

      return {
        filmsSynced: remoteIdByUrl.size || items.length,
        lecteursSynced,
        errors,
      };
    } catch (err) {
      return {
        filmsSynced: 0,
        lecteursSynced: 0,
        errors: [err instanceof Error ? err.message : 'Erreur réseau Supabase batch'],
      };
    }
  }

  async syncLecteursOnlyBatchToSupabase(
    items: Array<{
      film: FilmRecord;
      lecteurs: PlayerUpsertInput[];
    }>,
  ): Promise<{ filmsMatched: number; lecteursSynced: number; errors: string[] }> {
    if (!this.supabaseUrl || !this.supabaseKey || items.length === 0) {
      return { filmsMatched: 0, lecteursSynced: 0, errors: [] };
    }

    const validItems = items.filter((i) => i.film?.url_source && i.lecteurs.length > 0);
    if (validItems.length === 0) {
      return { filmsMatched: 0, lecteursSynced: 0, errors: [] };
    }

    try {
      const remoteIdByUrl = new Map<string, number>();
      const uniqueUrls = Array.from(new Set(validItems.map((i) => i.film.url_source)));
      for (let i = 0; i < uniqueUrls.length; i += 25) {
        const slice = uniqueUrls.slice(i, i + 25);
        const inList = slice.map((u) => `"${u.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`).join(',');
        const lookupResp = await fetch(
          `${this.supabaseUrl}/rest/v1/films?url_source=in.(${encodeURIComponent(inList)})&select=id,url_source`,
          { headers: this.supabaseHeaders(), signal: AbortSignal.timeout(15000) },
        ).catch(() => null);
        if (lookupResp?.ok) {
          const rows = (await lookupResp.json().catch(() => [])) as Array<{
            id: number;
            url_source: string;
          }>;
          for (const r of rows) {
            if (r?.id && r?.url_source) {
              remoteIdByUrl.set(r.url_source, r.id);
            }
          }
        }
      }

      // Si certains animés locaux n'étaient pas encore sur Supabase, les insérer sans toucher ceux déjà présents
      const missingItems = validItems.filter((i) => !remoteIdByUrl.has(i.film.url_source));
      if (missingItems.length > 0) {
        const missingRes = await this.syncFilmsBatchToSupabase(
          missingItems.map((i) => ({
            rawTitre: i.film.titre,
            tmdbId: i.film.tmdb_id,
            urlSource: i.film.url_source,
            lastmod: i.film.lastmod,
            lecteurs: i.lecteurs,
            metadata: {
              media_type: i.film.media_type,
              titre_serie: i.film.titre_serie,
              saison: i.film.saison,
              episode: i.film.episode,
              code_episode: i.film.code_episode,
              annee: i.film.annee,
              slug: i.film.slug,
              cle_tri: i.film.cle_tri,
            },
          })),
        );
        const matchedItems = validItems.filter((i) => remoteIdByUrl.has(i.film.url_source));
        if (matchedItems.length === 0) {
          return {
            filmsMatched: missingRes.filmsSynced,
            lecteursSynced: missingRes.lecteursSynced,
            errors: missingRes.errors,
          };
        }
      }

      const nowIso = new Date().toISOString();
      const includeQualite = this.supabaseSupportsQualite !== false;
      const upsertMinimalHeaders = this.supabaseHeaders('resolution=merge-duplicates,return=minimal');
      const lectPayload: Array<{
        film_id: number;
        nom_serveur: string;
        fournisseur: string;
        langue: string;
        qualite?: VideoQuality;
        url_iframe: string;
        statut: 'actif' | 'mort';
        date_verification: string;
      }> = [];
      const seenPair = new Set<string>();

      for (const item of validItems) {
        const remoteFilmId = remoteIdByUrl.get(item.film.url_source);
        if (!remoteFilmId) continue;

        for (const l of item.lecteurs) {
          const np = normalizePlayerInfo({
            rawServerLabel: l.nom_serveur,
            urlIframe: l.url_iframe,
          });
          const nomServeur = l.nom_serveur.includes(' · ') ? l.nom_serveur : np.nom_serveur;
          const fournisseur = l.fournisseur || np.fournisseur;
          const pairKey = `${remoteFilmId}|${l.url_iframe}`;
          if (seenPair.has(pairKey)) continue;
          seenPair.add(pairKey);

          const isMyTv = isMyTvPlayer({
            urlIframe: l.url_iframe,
            fournisseur,
            nomServeur,
          });
          const qualite = pickBestQuality([
            l.qualite,
            inferQualityFromLabels({
              nomServeur,
              fournisseur,
              urlIframe: l.url_iframe,
              rawLabel: l.nom_serveur,
            }),
          ]);
          lectPayload.push({
            film_id: remoteFilmId,
            nom_serveur: nomServeur,
            fournisseur,
            langue: l.langue !== 'Inconnue' ? normalizeLanguage(l.langue) : np.langue,
            ...(includeQualite ? { qualite } : {}),
            url_iframe: l.url_iframe,
            statut: isMyTv ? 'actif' : l.statut,
            date_verification: nowIso,
          });
        }
      }

      let lecteursSynced = 0;
      const errors: string[] = [];
      for (let i = 0; i < lectPayload.length; i += 500) {
        let slice = lectPayload.slice(i, i + 500);
        let resp = await fetch(`${this.supabaseUrl}/rest/v1/lecteurs?on_conflict=film_id,url_iframe`, {
          method: 'POST',
          headers: upsertMinimalHeaders,
          body: JSON.stringify(slice),
          signal: AbortSignal.timeout(20000),
        });
        if (!resp.ok && includeQualite) {
          const errBody = await resp.text().catch(() => '');
          if (this.isMissingQualiteColumnError(resp.status, errBody)) {
            this.supabaseSupportsQualite = false;
            slice = slice.map(({ qualite: _ignored, ...rest }) => rest);
            resp = await fetch(`${this.supabaseUrl}/rest/v1/lecteurs?on_conflict=film_id,url_iframe`, {
              method: 'POST',
              headers: upsertMinimalHeaders,
              body: JSON.stringify(slice),
              signal: AbortSignal.timeout(20000),
            });
          } else {
            errors.push(`Supabase lecteurs MyTV HTTP ${resp.status} ${errBody.slice(0, 140)}`.trim());
            continue;
          }
        }
        if (!resp.ok) {
          const errBody = await resp.text().catch(() => '');
          errors.push(`Supabase lecteurs MyTV HTTP ${resp.status} ${errBody.slice(0, 140)}`.trim());
        } else {
          lecteursSynced += slice.length;
        }
      }

      return {
        filmsMatched: remoteIdByUrl.size,
        lecteursSynced,
        errors,
      };
    } catch (err) {
      return {
        filmsMatched: 0,
        lecteursSynced: 0,
        errors: [err instanceof Error ? err.message : 'Erreur réseau Supabase MyTV'],
      };
    }
  }

  async syncAllLocalToSupabase(): Promise<{
    filmsSynced: number;
    lecteursSynced: number;
    errors: string[];
  }> {
    if (!this.isSupabaseConfigured()) {
      return {
        filmsSynced: 0,
        lecteursSynced: 0,
        errors: ['Variables SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY absentes.'],
      };
    }

    const totalRow = this.db
      .prepare("SELECT COUNT(*) AS c FROM films WHERE url_source NOT LIKE '%.example.test%'")
      .get() as { c: number };
    const totalToSync = Number(totalRow.c);

    this.syncActive = true;
    this.syncCurrent = 0;
    this.syncTotal = totalToSync;
    this.syncTracker.start(totalToSync, 'fiches');

    let filmsSynced = 0;
    let lecteursSynced = 0;
    const errors: string[] = [];

    try {
      let lastId = 0;
      const chunkSize = 100;

      let chunkIndex = 0;
      while (true) {
        const batch = this.db
          .prepare(
            "SELECT * FROM films WHERE id > ? AND url_source NOT LIKE '%.example.test%' ORDER BY id ASC LIMIT ?",
          )
          .all(lastId, chunkSize) as unknown as FilmRecord[];

        if (batch.length === 0) {
          break;
        }
        lastId = Number(batch[batch.length - 1].id);

        const placeholders = batch.map(() => '?').join(', ');
        const filmIds = batch.map((f) => f.id);
        const batchLecteurs = this.db
          .prepare(
            `SELECT film_id, nom_serveur, fournisseur, langue, qualite, url_iframe, statut
             FROM lecteurs WHERE film_id IN (${placeholders}) ORDER BY id ASC`,
          )
          .all(...filmIds) as unknown as Array<{
          film_id: number;
          nom_serveur: string;
          fournisseur: string;
          langue: string;
          qualite: VideoQuality;
          url_iframe: string;
          statut: 'actif' | 'mort';
        }>;

        const lectByFilmId = new Map<number, PlayerUpsertInput[]>();
        for (const l of batchLecteurs) {
          const list = lectByFilmId.get(l.film_id);
          if (list) list.push(l);
          else lectByFilmId.set(l.film_id, [l]);
        }

        const res = await this.syncFilmsBatchToSupabase(
          batch.map((film) => ({
            rawTitre: film.titre,
            tmdbId: film.tmdb_id,
            urlSource: film.url_source,
            lastmod: film.lastmod,
            lecteurs: lectByFilmId.get(film.id) || [],
            metadata: {
              media_type: film.media_type,
              titre_serie: film.titre_serie,
              saison: film.saison,
              episode: film.episode,
              code_episode: film.code_episode,
              annee: film.annee,
              slug: film.slug,
              cle_tri: film.cle_tri,
            },
          })),
        );

        filmsSynced += res.filmsSynced;
        lecteursSynced += res.lecteursSynced;
        if (res.errors.length > 0) {
          errors.push(...res.errors);
        }

        this.syncCurrent += batch.length;
        this.syncTracker.update(this.syncCurrent, this.syncTotal);

        if (batch.length < chunkSize) {
          break;
        }
        chunkIndex += 1;
        if (process.env.RENDER) {
          await new Promise((resolve) => setTimeout(resolve, 15));
          if (chunkIndex % 10 === 0) {
            const gcFn = (globalThis as { gc?: () => void }).gc;
            if (typeof gcFn === 'function') gcFn();
          }
        } else {
          await new Promise((resolve) => setImmediate(resolve));
        }
      }

      return { filmsSynced, lecteursSynced, errors };
    } finally {
      this.syncTracker.finish();
      this.syncActive = false;
    }
  }

  async syncLecteurQualitiesBatchToSupabase(
    updates: Array<{
      urlIframe: string;
      qualite: VideoQuality;
      statut?: 'actif' | 'mort';
    }>,
  ): Promise<{ synced: number; columnMissing: boolean }> {
    if (!this.supabaseUrl || !this.supabaseKey || updates.length === 0) {
      return { synced: 0, columnMissing: false };
    }
    const qualiteReady = await this.detectSupabaseQualiteSupport();
    if (!qualiteReady) {
      return { synced: 0, columnMissing: true };
    }

    const nowIso = new Date().toISOString();
    const byQualityAndStatus = new Map<string, string[]>();
    for (const u of updates) {
      if (!u.urlIframe || u.qualite === 'Inconnue') continue;
      const statusPart = u.statut || 'any';
      const key = `${u.qualite}|${statusPart}`;
      const list = byQualityAndStatus.get(key);
      if (list) list.push(u.urlIframe);
      else byQualityAndStatus.set(key, [u.urlIframe]);
    }

    let synced = 0;
    for (const [key, urls] of byQualityAndStatus.entries()) {
      const [qualite, statusPart] = key.split('|');
      const uniqueUrls = Array.from(new Set(urls));
      for (let i = 0; i < uniqueUrls.length; i += 12) {
        const slice = uniqueUrls.slice(i, i + 12);
        const inList = slice.map((u) => `"${u.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`).join(',');
        const patchBody: Record<string, string> = {
          qualite,
          date_verification: nowIso,
        };
        if (statusPart === 'actif' || statusPart === 'mort') {
          patchBody.statut = statusPart;
        }
        try {
          const resp = await fetch(
            `${this.supabaseUrl}/rest/v1/lecteurs?url_iframe=in.(${encodeURIComponent(inList)})`,
            {
              method: 'PATCH',
              headers: this.supabaseHeaders(),
              body: JSON.stringify(patchBody),
              signal: AbortSignal.timeout(15000),
            },
          );
          if (!resp.ok) {
            const errText = await resp.text().catch(() => '');
            if (this.isMissingQualiteColumnError(resp.status, errText)) {
              this.supabaseSupportsQualite = false;
              return { synced, columnMissing: true };
            }
          } else {
            synced += slice.length;
          }
        } catch {
          // Non-bloquant
        }
      }
    }

    return { synced, columnMissing: false };
  }

  async purgeDeadLecteurs(): Promise<{
    localLecteursDeleted: number;
    localEmptyFilmsDeleted: number;
    supabaseLecteursDeleted: number;
    error?: string;
  }> {
    const localDelRes = this.db
      .prepare("DELETE FROM lecteurs WHERE statut = 'mort' AND url_iframe NOT LIKE '%.example.test%'")
      .run();
    const localLecteursDeleted = Number(localDelRes.changes || 0);
    const emptyFilmUrls = this.listEmptyFilmUrls(true);
    const localEmptyFilmsDeleted = this.purgeEmptyFilmsLocal(true);

    let supabaseLecteursDeleted = 0;
    let error: string | undefined;

    if (this.supabaseUrl && this.supabaseKey) {
      try {
        for (let iter = 0; iter < 1500; iter += 1) {
          const fetchResp = await fetch(
            `${this.supabaseUrl}/rest/v1/lecteurs?select=id&statut=eq.mort&limit=500`,
            { headers: this.supabaseHeaders(), signal: AbortSignal.timeout(15000) },
          );
          if (!fetchResp.ok) {
            const errBody = await fetchResp.text().catch(() => '');
            error = `Supabase lecture liens morts HTTP ${fetchResp.status} ${errBody.slice(0, 120)}`.trim();
            break;
          }
          const rows = (await fetchResp.json().catch(() => [])) as Array<{ id: number }>;
          if (!Array.isArray(rows) || rows.length === 0) {
            break;
          }
          const idList = rows.map((r) => r.id).filter((id) => Number.isFinite(id));
          if (idList.length === 0) break;

          const delResp = await fetch(
            `${this.supabaseUrl}/rest/v1/lecteurs?id=in.(${idList.join(',')})`,
            {
              method: 'DELETE',
              headers: this.supabaseHeaders('return=minimal'),
              signal: AbortSignal.timeout(20000),
            },
          );
          if (!delResp.ok) {
            const errBody = await delResp.text().catch(() => '');
            error = `Supabase suppression liens morts HTTP ${delResp.status} ${errBody.slice(0, 120)}`.trim();
            break;
          }
          supabaseLecteursDeleted += idList.length;
          if (rows.length < 500) break;
        }

        if (emptyFilmUrls.length > 0) {
          await this.deleteFilmsByUrlSourcesFromSupabase(emptyFilmUrls);
        }
      } catch (err) {
        error = err instanceof Error ? err.message : 'Erreur suppression Supabase';
      }
    }

    this.statsCache = null;
    this.checkpointWal();
    return {
      localLecteursDeleted,
      localEmptyFilmsDeleted,
      supabaseLecteursDeleted,
      error,
    };
  }

  getStats(): CatalogStats {
    const nowMs = Date.now();
    if (this.statsCache && nowMs < this.statsCache.expiresAt) {
      return this.statsCache.value;
    }

    const filmsAgg = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total_films,
           SUM(CASE WHEN media_type = 'film' THEN 1 ELSE 0 END) AS total_films_cinema,
           SUM(CASE WHEN media_type = 'serie' THEN 1 ELSE 0 END) AS total_series_episodes,
           SUM(CASE WHEN media_type = 'anime' THEN 1 ELSE 0 END) AS total_animes_episodes
         FROM films`,
      )
      .get() as {
      total_films: number;
      total_films_cinema: number | null;
      total_series_episodes: number | null;
      total_animes_episodes: number | null;
    };

    const myTvCond = this.myTvSqlWhereClause('l');
    const lectAgg = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total_lecteurs,
           SUM(CASE WHEN l.statut = 'actif' THEN 1 ELSE 0 END) AS lecteurs_actifs,
           SUM(CASE WHEN l.statut = 'mort' THEN 1 ELSE 0 END) AS lecteurs_morts,
           SUM(CASE WHEN l.statut = 'actif' AND COALESCE(l.qualite, 'Inconnue') NOT IN ('Inconnue', 'HD', 'SD') THEN 1 ELSE 0 END) AS lecteurs_qualite_connue,
           SUM(CASE WHEN l.statut = 'actif' AND l.qualite IN ('4K', '1080p', '720p') THEN 1 ELSE 0 END) AS lecteurs_hd_ou_plus,
           SUM(CASE WHEN l.statut = 'actif' AND ${myTvCond} THEN 1 ELSE 0 END) AS mytv_actifs,
           SUM(CASE WHEN l.statut = 'mort' AND ${myTvCond} THEN 1 ELSE 0 END) AS mytv_morts
         FROM lecteurs l`,
      )
      .get() as {
      total_lecteurs: number;
      lecteurs_actifs: number | null;
      lecteurs_morts: number | null;
      lecteurs_qualite_connue: number | null;
      lecteurs_hd_ou_plus: number | null;
      mytv_actifs: number | null;
      mytv_morts: number | null;
    };

    const animesWithMyTvRow =
      !this.hydrationActive &&
      Number(lectAgg.mytv_actifs || 0) > 0 &&
      Number(filmsAgg.total_animes_episodes || 0) > 0
        ? (this.db
            .prepare(
              `SELECT COUNT(*) AS c FROM films f
               WHERE f.media_type = 'anime'
                 AND EXISTS (
                   SELECT 1 FROM lecteurs l
                   WHERE l.film_id = f.id AND l.statut = 'actif' AND ${myTvCond}
                 )`,
            )
            .get() as { c: number })
        : { c: 0 };

    const result: CatalogStats = {
      total_films: Number(filmsAgg.total_films || 0),
      total_films_cinema: Number(filmsAgg.total_films_cinema || 0),
      total_series_episodes: Number(filmsAgg.total_series_episodes || 0),
      total_animes_episodes: Number(filmsAgg.total_animes_episodes || 0),
      total_lecteurs: Number(lectAgg.total_lecteurs || 0),
      lecteurs_actifs: Number(lectAgg.lecteurs_actifs || 0),
      lecteurs_morts: Number(lectAgg.lecteurs_morts || 0),
      lecteurs_qualite_connue: Number(lectAgg.lecteurs_qualite_connue || 0),
      lecteurs_hd_ou_plus: Number(lectAgg.lecteurs_hd_ou_plus || 0),
      mytv_actifs: Number(lectAgg.mytv_actifs || 0),
      mytv_morts: Number(lectAgg.mytv_morts || 0),
      animes_avec_mytv: Number(animesWithMyTvRow.c || 0),
    };

    const ttlMs = this.hydrationActive
      ? 15000
      : process.env.RENDER
        ? 8000
        : this.syncActive
          ? 5000
          : 1200;
    this.statsCache = { value: result, expiresAt: nowMs + ttlMs };
    return result;
  }

  countExistingAnimes(onlyMissingMyTv = false): number {
    const missingClause = onlyMissingMyTv
      ? `AND NOT EXISTS (
           SELECT 1 FROM lecteurs l
           WHERE l.film_id = f.id AND l.statut = 'actif' AND ${this.myTvSqlWhereClause('l')}
         )`
      : '';
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS c
         FROM films f
         WHERE f.media_type = 'anime'
           AND f.url_source NOT LIKE '%.example.test%'
           ${missingClause}`,
      )
      .get() as { c: number };
    return Number(row.c);
  }

  getExistingAnimesBatch(onlyMissingMyTv: boolean, afterId: number, limit: number): FilmRecord[] {
    const safeLimit = Math.max(1, Math.min(1000, Math.round(limit)));
    const missingClause = onlyMissingMyTv
      ? `AND NOT EXISTS (
           SELECT 1 FROM lecteurs l
           WHERE l.film_id = f.id AND l.statut = 'actif' AND ${this.myTvSqlWhereClause('l')}
         )`
      : '';
    const rows = this.db
      .prepare(
        `SELECT f.*
         FROM films f
         WHERE f.id > ?
           AND f.media_type = 'anime'
           AND f.url_source NOT LIKE '%.example.test%'
           ${missingClause}
         ORDER BY f.id ASC
         LIMIT ?`,
      )
      .all(afterId, safeLimit);
    return rows as unknown as FilmRecord[];
  }

  getDistinctLanguages(): string[] {
    const rows = this.db
      .prepare("SELECT DISTINCT langue FROM lecteurs WHERE langue != '' ORDER BY langue ASC")
      .all() as Array<{ langue: string }>;
    return rows.map((r) => r.langue);
  }

  countLecteurs(onlyActive = false): number {
    const row = (
      onlyActive
        ? this.db
            .prepare("SELECT COUNT(*) AS c FROM lecteurs WHERE statut = 'actif' AND url_iframe NOT LIKE '%.example.test%'")
            .get()
        : this.db.prepare('SELECT COUNT(*) AS c FROM lecteurs').get()
    ) as { c: number };
    return Number(row.c);
  }

  countLecteursForQuality(onlyUnknown = true): number {
    const cond = onlyUnknown
      ? "statut = 'actif' AND COALESCE(qualite, 'Inconnue') IN ('Inconnue', 'HD', 'SD') AND url_iframe NOT LIKE '%.example.test%'"
      : "statut = 'actif' AND url_iframe NOT LIKE '%.example.test%'";
    const row = this.db.prepare(`SELECT COUNT(*) AS c FROM lecteurs WHERE ${cond}`).get() as {
      c: number;
    };
    return Number(row.c);
  }

  getLecteursBatchForQuality(
    onlyUnknown: boolean,
    afterId: number,
    limit: number,
  ): Array<LecteurRecord & { url_source: string; titre: string }> {
    const safeLimit = Math.max(1, Math.min(2000, Math.round(limit)));
    const qualCond = onlyUnknown ? "AND COALESCE(l.qualite, 'Inconnue') IN ('Inconnue', 'HD', 'SD')" : '';
    const rows = this.db
      .prepare(
        `SELECT l.*, f.url_source, f.titre
         FROM lecteurs l
         JOIN films f ON f.id = l.film_id
         WHERE l.id > ? AND l.statut = 'actif' AND l.url_iframe NOT LIKE '%.example.test%' ${qualCond}
         ORDER BY l.id ASC
         LIMIT ?`,
      )
      .all(afterId, safeLimit);
    return rows as unknown as Array<LecteurRecord & { url_source: string; titre: string }>;
  }

  getLecteursBatch(
    onlyActive: boolean,
    afterId: number,
    limit: number,
  ): Array<LecteurRecord & { url_source: string; titre: string }> {
    const safeLimit = Math.max(1, Math.min(2000, Math.round(limit)));
    const whereExtra = onlyActive
      ? "AND l.statut = 'actif' AND l.url_iframe NOT LIKE '%.example.test%'"
      : '';
    const rows = this.db
      .prepare(
        `SELECT l.*, f.url_source, f.titre
         FROM lecteurs l
         JOIN films f ON f.id = l.film_id
         WHERE l.id > ? ${whereExtra}
         ORDER BY l.id ASC
         LIMIT ?`,
      )
      .all(afterId, safeLimit);
    return rows as unknown as Array<LecteurRecord & { url_source: string; titre: string }>;
  }

  getAllLecteurs(): Array<LecteurRecord & { url_source: string; titre: string }> {
    const rows = this.db
      .prepare(
        `SELECT l.*, f.url_source, f.titre
         FROM lecteurs l
         JOIN films f ON f.id = l.film_id
         ORDER BY f.cle_tri ASC, l.id ASC`,
      )
      .all();
    return rows as unknown as Array<LecteurRecord & { url_source: string; titre: string }>;
  }

  private buildCatalogFilterSql(options: {
    search?: string;
    langue?: string;
    statut?: string;
    mediaType?: string;
  }): {
    filmWhereSql: string;
    filmParams: string[];
    lectWhereSql: string;
    lectParams: string[];
    search: string;
    langue: string;
    statut: string;
    mediaType: string;
  } {
    const search = (options.search || '').trim();
    const langue = (options.langue || 'Toutes').trim();
    const statut = (options.statut || 'Tous').trim();
    const mediaType = (options.mediaType || 'Tous').trim();

    let filmWhereSql = '1=1';
    const filmParams: string[] = [];

    if (mediaType === 'film' || mediaType === 'serie' || mediaType === 'anime') {
      filmWhereSql += ' AND f.media_type = ?';
      filmParams.push(mediaType);
    }

    if (search) {
      filmWhereSql +=
        " AND (f.titre LIKE ? OR COALESCE(f.titre_serie, '') LIKE ? OR COALESCE(f.code_episode, '') LIKE ? OR COALESCE(f.tmdb_id, '') LIKE ? OR COALESCE(f.slug, '') LIKE ? OR EXISTS (SELECT 1 FROM lecteurs ls WHERE ls.film_id = f.id AND (ls.nom_serveur LIKE ? OR ls.fournisseur LIKE ?)))";
      const pattern = `%${search}%`;
      filmParams.push(pattern, pattern, pattern, pattern, pattern, pattern, pattern);
    }

    let lectWhereSql = '1=1';
    const lectParams: string[] = [];
    if (langue !== 'Toutes') {
      lectWhereSql += ' AND l.langue = ?';
      lectParams.push(langue);
    }
    if (statut !== 'Tous') {
      lectWhereSql += ' AND l.statut = ?';
      lectParams.push(statut);
    }

    if (langue !== 'Toutes' || statut !== 'Tous') {
      const subConds: string[] = ['lx.film_id = f.id'];
      if (langue !== 'Toutes') {
        subConds.push('lx.langue = ?');
        filmParams.push(langue);
      }
      if (statut !== 'Tous') {
        subConds.push('lx.statut = ?');
        filmParams.push(statut);
      }
      filmWhereSql += ` AND EXISTS (SELECT 1 FROM lecteurs lx WHERE ${subConds.join(' AND ')})`;
    }

    return { filmWhereSql, filmParams, lectWhereSql, lectParams, search, langue, statut, mediaType };
  }

  queryCatalogPaginated(options: {
    search?: string;
    langue?: string;
    statut?: string;
    mediaType?: string;
    page?: number;
    pageSize?: number;
  }): {
    films: FilmWithLecteurs[];
    totalFilms: number;
    totalLecteurs: number;
    page: number;
    pageSize: number;
    totalPages: number;
  } {
    const safePageSize = Math.max(1, Math.min(500, Math.round(Number(options.pageSize) || 100)));
    const requestedPage = Math.max(1, Math.round(Number(options.page) || 1));
    const { filmWhereSql, filmParams, lectWhereSql, lectParams, search } =
      this.buildCatalogFilterSql(options);

    const totalFilmsRow = this.db
      .prepare(`SELECT COUNT(*) AS c FROM films f WHERE ${filmWhereSql}`)
      .get(...filmParams) as { c: number };
    const totalFilms = Number(totalFilmsRow.c);

    const totalLecteursRow = this.db
      .prepare(
        `SELECT COUNT(*) AS c
         FROM lecteurs l
         JOIN films f ON f.id = l.film_id
         WHERE ${filmWhereSql} AND ${lectWhereSql}`,
      )
      .get(...filmParams, ...lectParams) as { c: number };
    const totalLecteurs = Number(totalLecteursRow.c);

    const totalPages = Math.max(1, Math.ceil(totalFilms / safePageSize));
    const page = Math.min(requestedPage, totalPages);
    const offset = (page - 1) * safePageSize;

    if (totalFilms === 0) {
      return { films: [], totalFilms: 0, totalLecteurs: 0, page: 1, pageSize: safePageSize, totalPages: 1 };
    }

    const orderClause = search
      ? `CASE
           WHEN LOWER(COALESCE(f.titre_serie, f.titre)) = LOWER(?) THEN 0
           WHEN LOWER(COALESCE(f.titre_serie, f.titre)) LIKE LOWER(?) THEN 1
           WHEN LOWER(f.titre) LIKE LOWER(?) THEN 2
           ELSE 3
         END ASC, COALESCE(f.cle_tri, f.titre) ASC, f.id ASC`
      : 'COALESCE(f.cle_tri, f.titre) ASC, f.id ASC';
    const orderParams = search ? [search, `${search}%`, `%${search}%`] : [];

    const films = this.db
      .prepare(
        `SELECT f.* FROM films f
         WHERE ${filmWhereSql}
         ORDER BY ${orderClause}
         LIMIT ? OFFSET ?`,
      )
      .all(...filmParams, ...orderParams, safePageSize, offset) as unknown as FilmRecord[];

    if (films.length === 0) {
      return { films: [], totalFilms, totalLecteurs, page, pageSize: safePageSize, totalPages };
    }

    const placeholders = films.map(() => '?').join(', ');
    const filmIds = films.map((f) => f.id);
    const pageLecteurs = this.db
      .prepare(
        `SELECT l.* FROM lecteurs l
         WHERE l.film_id IN (${placeholders}) AND ${lectWhereSql}
         ORDER BY l.id ASC`,
      )
      .all(...filmIds, ...lectParams) as unknown as LecteurRecord[];

    const lectByFilmId = new Map<number, LecteurRecord[]>();
    for (const l of pageLecteurs) {
      const list = lectByFilmId.get(l.film_id);
      if (list) {
        list.push(l);
      } else {
        lectByFilmId.set(l.film_id, [l]);
      }
    }

    const results: FilmWithLecteurs[] = films.map((film) => ({
      ...film,
      lecteurs: sortLecteursDeterministically(lectByFilmId.get(film.id) || []),
    }));

    return {
      films: results,
      totalFilms,
      totalLecteurs,
      page,
      pageSize: safePageSize,
      totalPages,
    };
  }

  queryLinksPaginated(options: {
    search?: string;
    langue?: string;
    statut?: string;
    mediaType?: string;
    page?: number;
    pageSize?: number;
  }): {
    links: Array<{ film: FilmRecord; lecteur: LecteurRecord }>;
    totalFilms: number;
    totalLecteurs: number;
    page: number;
    pageSize: number;
    totalPages: number;
  } {
    const safePageSize = Math.max(1, Math.min(500, Math.round(Number(options.pageSize) || 100)));
    const requestedPage = Math.max(1, Math.round(Number(options.page) || 1));
    const { filmWhereSql, filmParams, lectWhereSql, lectParams, search } =
      this.buildCatalogFilterSql(options);

    const totalFilmsRow = this.db
      .prepare(`SELECT COUNT(*) AS c FROM films f WHERE ${filmWhereSql}`)
      .get(...filmParams) as { c: number };
    const totalFilms = Number(totalFilmsRow.c);

    const totalLecteursRow = this.db
      .prepare(
        `SELECT COUNT(*) AS c
         FROM lecteurs l
         JOIN films f ON f.id = l.film_id
         WHERE ${filmWhereSql} AND ${lectWhereSql}`,
      )
      .get(...filmParams, ...lectParams) as { c: number };
    const totalLecteurs = Number(totalLecteursRow.c);

    const totalPages = Math.max(1, Math.ceil(totalLecteurs / safePageSize));
    const page = Math.min(requestedPage, totalPages);
    const offset = (page - 1) * safePageSize;

    if (totalLecteurs === 0) {
      return { links: [], totalFilms, totalLecteurs: 0, page: 1, pageSize: safePageSize, totalPages: 1 };
    }

    const linkOrderPrefix = search
      ? `CASE
           WHEN LOWER(COALESCE(f.titre_serie, f.titre)) = LOWER(?) THEN 0
           WHEN LOWER(COALESCE(f.titre_serie, f.titre)) LIKE LOWER(?) THEN 1
           WHEN LOWER(f.titre) LIKE LOWER(?) THEN 2
           ELSE 3
         END ASC, `
      : '';
    const linkOrderParams = search ? [search, `${search}%`, `%${search}%`] : [];

    const joinedRows = this.db
      .prepare(
        `SELECT
           f.id AS f_id, f.media_type AS f_media_type, f.titre AS f_titre,
           f.titre_serie AS f_titre_serie, f.saison AS f_saison, f.episode AS f_episode,
           f.code_episode AS f_code_episode, f.annee AS f_annee, f.slug AS f_slug,
           f.cle_tri AS f_cle_tri, f.tmdb_id AS f_tmdb_id, f.url_source AS f_url_source,
           f.lastmod AS f_lastmod, f.date_ajout AS f_date_ajout,
           l.id AS l_id, l.film_id AS l_film_id, l.nom_serveur AS l_nom_serveur,
           l.fournisseur AS l_fournisseur, l.langue AS l_langue,
           COALESCE(l.qualite, 'Inconnue') AS l_qualite,
           l.url_iframe AS l_url_iframe, l.statut AS l_statut,
           l.date_verification AS l_date_verification
         FROM lecteurs l
         JOIN films f ON f.id = l.film_id
         WHERE ${filmWhereSql} AND ${lectWhereSql}
         ORDER BY ${linkOrderPrefix}COALESCE(f.cle_tri, f.titre) ASC, f.id ASC,
           CASE WHEN l.statut = 'actif' THEN 0 ELSE 1 END ASC, l.id ASC
         LIMIT ? OFFSET ?`,
      )
      .all(...filmParams, ...lectParams, ...linkOrderParams, safePageSize, offset) as Array<Record<string, unknown>>;

    const links = joinedRows.map((r) => ({
      film: {
        id: Number(r.f_id),
        media_type: r.f_media_type as MediaType,
        titre: String(r.f_titre),
        titre_serie: (r.f_titre_serie as string | null) ?? null,
        saison: r.f_saison == null ? null : Number(r.f_saison),
        episode: r.f_episode == null ? null : Number(r.f_episode),
        code_episode: (r.f_code_episode as string | null) ?? null,
        annee: r.f_annee == null ? null : Number(r.f_annee),
        slug: String(r.f_slug || ''),
        cle_tri: String(r.f_cle_tri || ''),
        tmdb_id: (r.f_tmdb_id as string | null) ?? null,
        url_source: String(r.f_url_source),
        lastmod: (r.f_lastmod as string | null) ?? null,
        date_ajout: String(r.f_date_ajout),
      },
      lecteur: {
        id: Number(r.l_id),
        film_id: Number(r.l_film_id),
        nom_serveur: String(r.l_nom_serveur),
        fournisseur: String(r.l_fournisseur),
        langue: String(r.l_langue),
        qualite: normalizeQuality(String(r.l_qualite || 'Inconnue')),
        url_iframe: String(r.l_url_iframe),
        statut: r.l_statut === 'mort' ? ('mort' as const) : ('actif' as const),
        date_verification: String(r.l_date_verification),
      },
    }));

    return { links, totalFilms, totalLecteurs, page, pageSize: safePageSize, totalPages };
  }

  *iterateJoinedRowChunks(
    options: {
      search?: string;
      langue?: string;
      statut?: string;
      mediaType?: string;
    },
    chunkSize = 500,
  ): Generator<Array<Record<string, unknown>>> {
    const safeChunk = Math.max(50, Math.min(2000, Math.round(chunkSize)));
    const { filmWhereSql, filmParams, lectWhereSql, lectParams, langue, statut } =
      this.buildCatalogFilterSql(options);

    let lastSortKey: string | null = null;
    let lastId = 0;

    while (true) {
      const hasCursor = lastSortKey !== null;
      const films = (
        hasCursor
          ? this.db
              .prepare(
                `SELECT f.* FROM films f
                 WHERE ${filmWhereSql}
                   AND (COALESCE(f.cle_tri, f.titre), f.id) > (?, ?)
                 ORDER BY COALESCE(f.cle_tri, f.titre) ASC, f.id ASC
                 LIMIT ?`,
              )
              .all(...filmParams, lastSortKey, lastId, safeChunk)
          : this.db
              .prepare(
                `SELECT f.* FROM films f
                 WHERE ${filmWhereSql}
                 ORDER BY COALESCE(f.cle_tri, f.titre) ASC, f.id ASC
                 LIMIT ?`,
              )
              .all(...filmParams, safeChunk)
      ) as unknown as FilmRecord[];

      if (films.length === 0) break;

      const placeholders = films.map(() => '?').join(', ');
      const filmIds = films.map((f) => f.id);
      const chunkLecteurs = this.db
        .prepare(
          `SELECT l.* FROM lecteurs l
           WHERE l.film_id IN (${placeholders}) AND ${lectWhereSql}
           ORDER BY l.id ASC`,
        )
        .all(...filmIds, ...lectParams) as unknown as LecteurRecord[];

      const lectByFilmId = new Map<number, LecteurRecord[]>();
      for (const l of chunkLecteurs) {
        const list = lectByFilmId.get(l.film_id);
        if (list) list.push(l);
        else lectByFilmId.set(l.film_id, [l]);
      }

      const flat: Array<Record<string, unknown>> = [];
      for (const film of films) {
        const lecteurs = sortLecteursDeterministically(lectByFilmId.get(film.id) || []);
        if ((langue !== 'Toutes' || statut !== 'Tous') && lecteurs.length === 0) {
          continue;
        }
        if (lecteurs.length === 0) {
          flat.push({
            film_id: film.id,
            media_type: film.media_type,
            titre: film.titre,
            titre_serie: film.titre_serie,
            saison: film.saison,
            episode: film.episode,
            code_episode: film.code_episode,
            annee: film.annee,
            slug: film.slug,
            cle_tri: film.cle_tri,
            tmdb_id: film.tmdb_id,
            url_source: film.url_source,
            lastmod: film.lastmod,
            date_ajout: film.date_ajout,
            nom_serveur: null,
            fournisseur: null,
            langue: null,
            qualite: null,
            url_iframe: null,
            statut: null,
            date_verification: null,
          });
        } else {
          for (const l of lecteurs) {
            flat.push({
              film_id: film.id,
              media_type: film.media_type,
              titre: film.titre,
              titre_serie: film.titre_serie,
              saison: film.saison,
              episode: film.episode,
              code_episode: film.code_episode,
              annee: film.annee,
              slug: film.slug,
              cle_tri: film.cle_tri,
              tmdb_id: film.tmdb_id,
              url_source: film.url_source,
              lastmod: film.lastmod,
              date_ajout: film.date_ajout,
              nom_serveur: l.nom_serveur,
              fournisseur: l.fournisseur,
              langue: l.langue,
              qualite: l.qualite || 'Inconnue',
              url_iframe: l.url_iframe,
              statut: l.statut,
              date_verification: l.date_verification,
            });
          }
        }
      }

      if (flat.length > 0) {
        yield flat;
      }

      if (films.length < safeChunk) break;
      const tailFilm = films[films.length - 1];
      lastSortKey = tailFilm.cle_tri ?? tailFilm.titre;
      lastId = tailFilm.id;
    }
  }

  queryCatalog(options: {
    search?: string;
    langue?: string;
    statut?: string;
    mediaType?: string;
  }): FilmWithLecteurs[] {
    const search = (options.search || '').trim();
    const langue = (options.langue || 'Toutes').trim();
    const statut = (options.statut || 'Tous').trim();
    const mediaType = (options.mediaType || 'Tous').trim();

    let filmSql = 'SELECT * FROM films WHERE 1=1';
    const filmParams: string[] = [];

    if (mediaType === 'film' || mediaType === 'serie' || mediaType === 'anime') {
      filmSql += ' AND media_type = ?';
      filmParams.push(mediaType);
    }

    if (search) {
      filmSql +=
        " AND (titre LIKE ? OR COALESCE(titre_serie, '') LIKE ? OR COALESCE(code_episode, '') LIKE ? OR COALESCE(tmdb_id, '') LIKE ? OR COALESCE(slug, '') LIKE ? OR id IN (SELECT film_id FROM lecteurs WHERE nom_serveur LIKE ? OR fournisseur LIKE ?))";
      const pattern = `%${search}%`;
      filmParams.push(pattern, pattern, pattern, pattern, pattern, pattern, pattern);
    }

    filmSql += ' ORDER BY COALESCE(cle_tri, titre) ASC, id ASC';
    const films = this.db.prepare(filmSql).all(...filmParams) as unknown as FilmRecord[];
    if (films.length === 0) {
      return [];
    }

    let lectSql = 'SELECT * FROM lecteurs WHERE 1=1';
    const lectParams: string[] = [];
    if (langue !== 'Toutes') {
      lectSql += ' AND langue = ?';
      lectParams.push(langue);
    }
    if (statut !== 'Tous') {
      lectSql += ' AND statut = ?';
      lectParams.push(statut);
    }

    const allLecteurs = this.db.prepare(lectSql).all(...lectParams) as unknown as LecteurRecord[];
    const lectByFilmId = new Map<number, LecteurRecord[]>();
    for (const l of allLecteurs) {
      const list = lectByFilmId.get(l.film_id);
      if (list) {
        list.push(l);
      } else {
        lectByFilmId.set(l.film_id, [l]);
      }
    }

    const results: FilmWithLecteurs[] = [];
    for (const film of films) {
      const rawLecteurs = lectByFilmId.get(film.id) || [];
      const lecteurs = sortLecteursDeterministically(rawLecteurs);

      if ((langue !== 'Toutes' || statut !== 'Tous') && lecteurs.length === 0) {
        continue;
      }

      results.push({
        ...film,
        lecteurs,
      });
    }

    return results;
  }

  queryJoinedRows(options: {
    search?: string;
    langue?: string;
    statut?: string;
    mediaType?: string;
  }): Array<Record<string, unknown>> {
    const flat: Array<Record<string, unknown>> = [];
    for (const chunk of this.iterateJoinedRowChunks(options, 500)) {
      flat.push(...chunk);
    }
    return flat;
  }

  clearAll(): void {
    this.db.exec('DELETE FROM lecteurs; DELETE FROM films;');
    this.statsCache = null;
  }

  seedDemoDataIfEmpty(): void {
    const row = this.db.prepare('SELECT COUNT(*) AS c FROM films').get() as { c: number };
    if (Number(row.c) > 0) return;
    this.seedDemoData();
  }

  seedDemoData(): void {
    const demoCatalog: Array<{
      titre: string;
      tmdb_id: string;
      url_source: string;
      lastmod: string;
      metadata?: FilmUpsertMetadata;
      lecteurs: PlayerUpsertInput[];
    }> = [
      {
        titre: 'Horizons Parallèles (2024)',
        tmdb_id: '845210',
        url_source: 'https://catalog.example.test/film/horizons-paralleles/',
        lastmod: '2026-11-28T14:22:00+00:00',
        lecteurs: [
          {
            nom_serveur: 'Serveur 1 · Vidzy',
            fournisseur: 'Vidzy',
            langue: 'VF',
            url_iframe: 'https://cdn1.example.test/embed/hp-vf-01',
            statut: 'actif',
          },
          {
            nom_serveur: 'Serveur 2 · Lecteurvideo',
            fournisseur: 'Lecteurvideo',
            langue: 'VF',
            url_iframe: 'https://player2.example.test/e/hp-vf-02',
            statut: 'actif',
          },
          {
            nom_serveur: 'Serveur 3 · Vidmoly',
            fournisseur: 'Vidmoly',
            langue: 'VOSTFR',
            url_iframe: 'https://embed.example.test/embed-hp-vostfr.html',
            statut: 'mort',
          },
        ],
      },
      {
        titre: 'Les Chroniques de Méridia (2023)',
        tmdb_id: '712049',
        url_source: 'https://catalog.example.test/film/chroniques-de-meridia/',
        lastmod: '2026-11-25T09:10:00+00:00',
        lecteurs: [
          {
            nom_serveur: 'Serveur 1 · Uqload',
            fournisseur: 'Uqload',
            langue: 'VF',
            url_iframe: 'https://cdn2.example.test/embed-meridia-vf.html',
            statut: 'actif',
          },
          {
            nom_serveur: 'Serveur 2 · Trakx',
            fournisseur: 'Trakx',
            langue: 'VOSTFR',
            url_iframe: 'https://player3.example.test/e/meridia-vostfr',
            statut: 'actif',
          },
        ],
      },
      {
        titre: 'Signal Zéro (2025)',
        tmdb_id: '930118',
        url_source: 'https://catalog.example.test/film/signal-zero/',
        lastmod: '2026-11-30T19:45:00+00:00',
        lecteurs: [
          {
            nom_serveur: 'Serveur 1 · Vidzy',
            fournisseur: 'Vidzy',
            langue: 'MULTI',
            url_iframe: 'https://cdn1.example.test/embed/signal-zero-multi',
            statut: 'actif',
          },
          {
            nom_serveur: 'Serveur 2 · Lecteurvideo',
            fournisseur: 'Lecteurvideo',
            langue: 'VF',
            url_iframe: 'https://player2.example.test/e/signal-zero-dead',
            statut: 'mort',
          },
        ],
      },
      {
        titre: 'Les Ombres du Nord S01E01',
        tmdb_id: '604120',
        url_source: 'https://catalog.example.test/series/les-ombres-du-nord-s01e01/',
        lastmod: '2026-11-29T10:00:00+00:00',
        metadata: { media_type: 'serie', annee: 2024 },
        lecteurs: [
          {
            nom_serveur: 'Serveur 1 · Vidzy',
            fournisseur: 'Vidzy',
            langue: 'VF',
            url_iframe: 'https://cdn1.example.test/embed/ombres-s01e01-vf',
            statut: 'actif',
          },
          {
            nom_serveur: 'Serveur 2 · Vidmoly',
            fournisseur: 'Vidmoly',
            langue: 'VOSTFR',
            url_iframe: 'https://embed.example.test/embed/ombres-s01e01-vostfr',
            statut: 'actif',
          },
        ],
      },
      {
        titre: 'Les Ombres du Nord 1x2',
        tmdb_id: '604120',
        url_source: 'https://catalog.example.test/series/les-ombres-du-nord-s01e02/',
        lastmod: '2026-11-29T10:05:00+00:00',
        metadata: { media_type: 'serie', annee: 2024 },
        lecteurs: [
          {
            nom_serveur: 'Serveur 1 · Vidzy',
            fournisseur: 'Vidzy',
            langue: 'VF',
            url_iframe: 'https://cdn1.example.test/embed/ombres-s01e02-vf',
            statut: 'actif',
          },
          {
            nom_serveur: 'Serveur 2 · Uqload',
            fournisseur: 'Uqload',
            langue: 'VOSTFR',
            url_iframe: 'https://cdn2.example.test/embed/ombres-s01e02-vostfr',
            statut: 'actif',
          },
        ],
      },
      {
        titre: 'Lame d’Éther S01E01',
        tmdb_id: '519084',
        url_source: 'https://catalog.example.test/animes/lame-d-ether-s01e01/',
        lastmod: '2026-12-01T08:15:00+00:00',
        metadata: { media_type: 'anime', annee: 2025 },
        lecteurs: [
          {
            nom_serveur: 'Serveur 1 · Lulustream',
            fournisseur: 'Lulustream',
            langue: 'VOSTFR',
            url_iframe: 'https://cdn3.example.test/e/lame-ether-s01e01-vostfr',
            statut: 'actif',
          },
          {
            nom_serveur: 'Serveur 2 · Vidzy',
            fournisseur: 'Vidzy',
            langue: 'VF',
            url_iframe: 'https://cdn1.example.test/embed/lame-ether-s01e01-vf',
            statut: 'actif',
          },
        ],
      },
      {
        titre: 'Lame d’Éther Saison 1 Episode 2',
        tmdb_id: '519084',
        url_source: 'https://catalog.example.test/animes/lame-d-ether-s01e02/',
        lastmod: '2026-12-01T08:20:00+00:00',
        metadata: { media_type: 'anime', annee: 2025 },
        lecteurs: [
          {
            nom_serveur: 'Serveur 1 · Lulustream',
            fournisseur: 'Lulustream',
            langue: 'VOSTFR',
            url_iframe: 'https://cdn3.example.test/e/lame-ether-s01e02-vostfr',
            statut: 'actif',
          },
        ],
      },
    ];

    for (const entry of demoCatalog) {
      const filmId = this.upsertFilm(
        entry.titre,
        entry.tmdb_id,
        entry.url_source,
        entry.lastmod,
        entry.metadata,
      );
      this.saveLecteurs(filmId, entry.lecteurs);
    }
  }

  getAutopilotConfig(): AutopilotConfigRecord {
    const row = this.db
      .prepare('SELECT * FROM autopilot_config WHERE id = 1')
      .get() as {
      enabled: number;
      interval_minutes: number;
      run_health_check: number;
      run_quality_check?: number | null;
      mytv_focus_mode?: number | null;
      engine_mode: string;
      concurrency: number | null;
      delay_min_sec: number;
      delay_max_sec: number;
      last_run_at: string | null;
      next_run_at: string | null;
    };

    const rawConc = Number(row.concurrency);
    const concurrency = Number.isFinite(rawConc) && rawConc >= 1 ? Math.min(8, Math.round(rawConc)) : 4;
    const rawMin = Number(row.delay_min_sec);
    const rawMax = Number(row.delay_max_sec);

    return {
      enabled: Boolean(row.enabled),
      interval_minutes: Number(row.interval_minutes) || 360,
      run_health_check: Boolean(row.run_health_check),
      run_quality_check: row.run_quality_check == null ? true : Boolean(row.run_quality_check),
      mytv_focus_mode: row.mytv_focus_mode == null ? true : Boolean(row.mytv_focus_mode),
      engine_mode: row.engine_mode === 'http' ? 'http' : 'playwright',
      concurrency,
      delay_min_sec: Number.isFinite(rawMin) && rawMin >= 0 ? rawMin : 2,
      delay_max_sec: Number.isFinite(rawMax) && rawMax >= 0 ? rawMax : 4,
      last_run_at: row.last_run_at || null,
      next_run_at: row.next_run_at || null,
    };
  }

  updateAutopilotConfig(partial: Partial<AutopilotConfigRecord>): AutopilotConfigRecord {
    const curr = this.getAutopilotConfig();
    const enabled = partial.enabled !== undefined ? (partial.enabled ? 1 : 0) : curr.enabled ? 1 : 0;
    const interval =
      partial.interval_minutes !== undefined
        ? Math.max(5, Math.min(10080, Math.round(Number(partial.interval_minutes) || 360)))
        : curr.interval_minutes;
    const runHealthCheck =
      partial.run_health_check !== undefined
        ? partial.run_health_check
          ? 1
          : 0
        : curr.run_health_check
          ? 1
          : 0;
    const runQualityCheck =
      partial.run_quality_check !== undefined
        ? partial.run_quality_check
          ? 1
          : 0
        : curr.run_quality_check
          ? 1
          : 0;
    const mytvFocusMode =
      partial.mytv_focus_mode !== undefined
        ? partial.mytv_focus_mode
          ? 1
          : 0
        : curr.mytv_focus_mode
          ? 1
          : 0;
    const engineMode =
      partial.engine_mode === 'http' || partial.engine_mode === 'playwright'
        ? partial.engine_mode
        : curr.engine_mode;
    const concurrency =
      partial.concurrency !== undefined
        ? Math.max(1, Math.min(8, Math.round(Number(partial.concurrency) || 4)))
        : curr.concurrency;
    const delayMin =
      partial.delay_min_sec !== undefined
        ? Math.max(0, Number.isFinite(Number(partial.delay_min_sec)) ? Number(partial.delay_min_sec) : 2)
        : curr.delay_min_sec;
    const delayMax =
      partial.delay_max_sec !== undefined
        ? Math.max(delayMin, Number.isFinite(Number(partial.delay_max_sec)) ? Number(partial.delay_max_sec) : 4)
        : Math.max(delayMin, curr.delay_max_sec);
    const lastRunAt = partial.last_run_at !== undefined ? partial.last_run_at : curr.last_run_at;
    const nextRunAt = partial.next_run_at !== undefined ? partial.next_run_at : curr.next_run_at;

    this.db
      .prepare(
        `UPDATE autopilot_config
         SET enabled = ?, interval_minutes = ?, run_health_check = ?, run_quality_check = ?, mytv_focus_mode = ?,
             engine_mode = ?, concurrency = ?, delay_min_sec = ?, delay_max_sec = ?,
             last_run_at = ?, next_run_at = ?
         WHERE id = 1`,
      )
      .run(
        enabled,
        interval,
        runHealthCheck,
        runQualityCheck,
        mytvFocusMode,
        engineMode,
        concurrency,
        delayMin,
        delayMax,
        lastRunAt,
        nextRunAt,
      );

    return this.getAutopilotConfig();
  }

  addNotification(input: {
    level: 'success' | 'warning' | 'error' | 'info';
    stage: string;
    title: string;
    message: string;
    action_hint?: string | null;
    tested_url?: string | null;
    players_found?: number | null;
  }): RobotNotificationRecord {
    const nowIso = new Date().toISOString();
    const res = this.db
      .prepare(
        `INSERT INTO robot_notifications (
          level, stage, title, message, action_hint, tested_url, players_found, read, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      )
      .run(
        input.level,
        input.stage,
        input.title,
        input.message,
        input.action_hint ?? null,
        input.tested_url ?? null,
        input.players_found ?? null,
        nowIso,
      );

    // Conserver les 100 dernières notifications max
    this.db.exec(
      `DELETE FROM robot_notifications WHERE id NOT IN (
        SELECT id FROM robot_notifications ORDER BY id DESC LIMIT 100
      )`,
    );

    const insertedId = Number(res.lastInsertRowid);
    const row = this.db
      .prepare('SELECT * FROM robot_notifications WHERE id = ?')
      .get(insertedId) as {
      id: number;
      level: 'success' | 'warning' | 'error' | 'info';
      stage: string;
      title: string;
      message: string;
      action_hint: string | null;
      tested_url: string | null;
      players_found: number | null;
      read: number;
      created_at: string;
    };

    return {
      ...row,
      read: Boolean(row.read),
    };
  }

  listNotifications(limit = 30): RobotNotificationRecord[] {
    const safeLimit = Math.max(1, Math.min(100, Math.round(limit)));
    const rows = this.db
      .prepare('SELECT * FROM robot_notifications ORDER BY id DESC LIMIT ?')
      .all(safeLimit) as Array<{
      id: number;
      level: 'success' | 'warning' | 'error' | 'info';
      stage: string;
      title: string;
      message: string;
      action_hint: string | null;
      tested_url: string | null;
      players_found: number | null;
      read: number;
      created_at: string;
    }>;

    return rows.map((r) => ({
      ...r,
      read: Boolean(r.read),
    }));
  }

  markAllNotificationsRead(): void {
    this.db.exec('UPDATE robot_notifications SET read = 1 WHERE read = 0');
  }

  clearNotifications(): void {
    this.db.exec('DELETE FROM robot_notifications');
  }

  saveDiscoveredSitemap(
    entries: SitemapEntry[],
    subSitemapsCount: number,
    lastDiscoveredAt: string | null,
  ): void {
    const insertStmt = this.db.prepare(
      'INSERT OR REPLACE INTO sitemap_entries (url, lastmod) VALUES (?, ?)',
    );
    this.db.exec('BEGIN');
    try {
      this.db.exec('DELETE FROM sitemap_entries;');
      for (const entry of entries) {
        if (!entry.url) continue;
        insertStmt.run(entry.url, entry.lastmod ?? null);
      }
      this.db
        .prepare(
          `INSERT INTO sitemap_meta (id, sub_sitemaps_count, last_discovered_at)
           VALUES (1, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             sub_sitemaps_count = excluded.sub_sitemaps_count,
             last_discovered_at = excluded.last_discovered_at`,
        )
        .run(Math.max(0, Math.round(subSitemapsCount)), lastDiscoveredAt);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  loadDiscoveredSitemap(): {
    entries: SitemapEntry[];
    subSitemapsCount: number;
    lastDiscoveredAt: string | null;
  } {
    const meta = this.db
      .prepare('SELECT sub_sitemaps_count, last_discovered_at FROM sitemap_meta WHERE id = 1')
      .get() as { sub_sitemaps_count: number; last_discovered_at: string | null } | undefined;
    const rows = this.db
      .prepare('SELECT url, lastmod FROM sitemap_entries ORDER BY url ASC')
      .all() as Array<{ url: string; lastmod: string | null }>;
    return {
      entries: rows.map((r) => ({ url: r.url, lastmod: r.lastmod ?? null })),
      subSitemapsCount: Number(meta?.sub_sitemaps_count || 0),
      lastDiscoveredAt: meta?.last_discovered_at ?? null,
    };
  }

  getDiscoveredSitemapSummary(): {
    totalDiscovered: number;
    subSitemapsCount: number;
    lastDiscoveredAt: string | null;
  } {
    const countRow = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM sitemap_entries')
      .get() as { cnt: number } | undefined;
    const meta = this.db
      .prepare('SELECT sub_sitemaps_count, last_discovered_at FROM sitemap_meta WHERE id = 1')
      .get() as { sub_sitemaps_count: number; last_discovered_at: string | null } | undefined;
    const totalDiscovered = Number(countRow?.cnt || 0);
    return {
      totalDiscovered,
      subSitemapsCount: totalDiscovered > 0 ? Number(meta?.sub_sitemaps_count || 1) : 0,
      lastDiscoveredAt: meta?.last_discovered_at ?? null,
    };
  }

  getDiscoveredSitemapSlice(offset: number, limit: number): SitemapEntry[] {
    const safeOffset = Math.max(0, Math.floor(offset));
    const safeLimit = Math.max(1, Math.min(5000, Math.floor(limit)));
    const rows = this.db
      .prepare('SELECT url, lastmod FROM sitemap_entries ORDER BY url ASC LIMIT ? OFFSET ?')
      .all(safeLimit, safeOffset) as Array<{ url: string; lastmod: string | null }>;
    return rows.map((r) => ({ url: r.url, lastmod: r.lastmod ?? null }));
  }

  private normalizeVerifiedAfterIso(verifiedAfterIso?: string | null): string | null {
    if (!verifiedAfterIso) return null;
    const ms = parseUtcTimestampMs(verifiedAfterIso);
    if (ms === null) return null;
    return new Date(ms).toISOString();
  }

  countPendingSitemapUpdates(verifiedAfterIso?: string | null): number {
    const cutoffIso = this.normalizeVerifiedAfterIso(verifiedAfterIso);
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM sitemap_entries s
         LEFT JOIN films f ON f.url_source = s.url
         WHERE f.id IS NULL
            OR NOT EXISTS (
              SELECT 1
              FROM lecteurs l
              WHERE l.film_id = f.id
                AND (? IS NULL OR julianday(l.date_verification) >= julianday(?))
            )
            OR (s.lastmod IS NOT NULL AND s.lastmod != '' AND (f.lastmod IS NULL OR f.lastmod != s.lastmod))`,
      )
      .get(cutoffIso, cutoffIso) as { cnt: number } | undefined;
    return Number(row?.cnt || 0);
  }

  getPendingSitemapBatch(
    afterUrl: string | null,
    limit: number,
    forceRescan: boolean,
    verifiedAfterIso?: string | null,
  ): SitemapEntry[] {
    const safeLimit = Math.max(1, Math.min(2000, Math.floor(limit)));
    if (forceRescan) {
      const rows = (afterUrl
        ? this.db
            .prepare('SELECT url, lastmod FROM sitemap_entries WHERE url > ? ORDER BY url ASC LIMIT ?')
            .all(afterUrl, safeLimit)
        : this.db
            .prepare('SELECT url, lastmod FROM sitemap_entries ORDER BY url ASC LIMIT ?')
            .all(safeLimit)) as Array<{ url: string; lastmod: string | null }>;
      return rows.map((r) => ({ url: r.url, lastmod: r.lastmod ?? null }));
    }

    const cutoffIso = this.normalizeVerifiedAfterIso(verifiedAfterIso);
    const sql = afterUrl
      ? `SELECT s.url, s.lastmod
         FROM sitemap_entries s
         LEFT JOIN films f ON f.url_source = s.url
         WHERE s.url > ?
           AND (
             f.id IS NULL
             OR NOT EXISTS (
               SELECT 1
               FROM lecteurs l
               WHERE l.film_id = f.id
                 AND (? IS NULL OR julianday(l.date_verification) >= julianday(?))
             )
             OR (s.lastmod IS NOT NULL AND s.lastmod != '' AND (f.lastmod IS NULL OR f.lastmod != s.lastmod))
           )
         ORDER BY s.url ASC
         LIMIT ?`
      : `SELECT s.url, s.lastmod
         FROM sitemap_entries s
         LEFT JOIN films f ON f.url_source = s.url
         WHERE (
           f.id IS NULL
           OR NOT EXISTS (
             SELECT 1
             FROM lecteurs l
             WHERE l.film_id = f.id
               AND (? IS NULL OR julianday(l.date_verification) >= julianday(?))
           )
           OR (s.lastmod IS NOT NULL AND s.lastmod != '' AND (f.lastmod IS NULL OR f.lastmod != s.lastmod))
         )
         ORDER BY s.url ASC
         LIMIT ?`;

    const rows = (afterUrl
      ? this.db.prepare(sql).all(afterUrl, cutoffIso, cutoffIso, safeLimit)
      : this.db.prepare(sql).all(cutoffIso, cutoffIso, safeLimit)) as Array<{
      url: string;
      lastmod: string | null;
    }>;
    return rows.map((r) => ({ url: r.url, lastmod: r.lastmod ?? null }));
  }

  getPendingSitemapSamples(
    forceRescan: boolean,
    verifiedAfterIso: string | null | undefined,
    totalPending: number,
  ): SitemapEntry[] {
    if (totalPending <= 0) return [];
    const offsets = Array.from(
      new Set([0, Math.min(1, totalPending - 1), Math.floor(totalPending / 2)]),
    );
    const cutoffIso = this.normalizeVerifiedAfterIso(verifiedAfterIso);
    const stmt = forceRescan
      ? this.db.prepare('SELECT url, lastmod FROM sitemap_entries ORDER BY url ASC LIMIT 1 OFFSET ?')
      : this.db.prepare(
          `SELECT s.url, s.lastmod
           FROM sitemap_entries s
           LEFT JOIN films f ON f.url_source = s.url
           WHERE (
             f.id IS NULL
             OR NOT EXISTS (
               SELECT 1
               FROM lecteurs l
               WHERE l.film_id = f.id
                 AND (? IS NULL OR julianday(l.date_verification) >= julianday(?))
             )
             OR (s.lastmod IS NOT NULL AND s.lastmod != '' AND (f.lastmod IS NULL OR f.lastmod != s.lastmod))
           )
           ORDER BY s.url ASC
           LIMIT 1 OFFSET ?`,
        );

    const results: SitemapEntry[] = [];
    for (const off of offsets) {
      const row = (forceRescan ? stmt.get(off) : stmt.get(cutoffIso, cutoffIso, off)) as
        | { url: string; lastmod: string | null }
        | undefined;
      if (row) {
        results.push({ url: row.url, lastmod: row.lastmod ?? null });
      }
    }
    return results;
  }

  async syncLocalSitemapToSupabase(
    subSitemapsCount: number,
    lastDiscoveredAt: string | null,
  ): Promise<{ synced: boolean; count: number; missingTable?: boolean; error?: string }> {
    if (!this.supabaseUrl || !this.supabaseKey) {
      return { synced: false, count: 0 };
    }
    try {
      const upsertHeaders = this.supabaseHeaders('resolution=merge-duplicates,return=minimal');
      const chunkSize = 1000;
      let syncedCount = 0;
      let lastUrl: string | null = null;
      const firstStmt = this.db.prepare(
        'SELECT url, lastmod FROM sitemap_entries ORDER BY url ASC LIMIT ?',
      );
      const nextStmt = this.db.prepare(
        'SELECT url, lastmod FROM sitemap_entries WHERE url > ? ORDER BY url ASC LIMIT ?',
      );

      while (true) {
        const rows = (lastUrl ? nextStmt.all(lastUrl, chunkSize) : firstStmt.all(chunkSize)) as Array<{
          url: string;
          lastmod: string | null;
        }>;
        if (rows.length === 0) break;

        const slice = rows.map((e) => ({
          url: e.url,
          lastmod: e.lastmod ?? null,
        }));
        let resp: Response | null = null;
        for (let attempt = 0; attempt < 2; attempt += 1) {
          resp = await fetch(`${this.supabaseUrl}/rest/v1/sitemap_entries?on_conflict=url`, {
            method: 'POST',
            headers: upsertHeaders,
            body: JSON.stringify(slice),
            signal: AbortSignal.timeout(25000),
          }).catch(() => null);
          if (resp?.ok) break;
          if (attempt === 0) await new Promise((r) => setTimeout(r, 400));
        }
        if (!resp || !resp.ok) {
          const body = resp ? await resp.text().catch(() => '') : '';
          const status = resp?.status ?? 0;
          const missingTable = status === 404 || body.includes('PGRST205');
          return {
            synced: false,
            count: syncedCount,
            missingTable,
            error: `Supabase sitemap_entries HTTP ${status || 'Network'}`,
          };
        }
        syncedCount += slice.length;
        lastUrl = rows[rows.length - 1].url;
        if (rows.length < chunkSize) break;
        await new Promise((r) => setImmediate(r));
      }

      const metaResp = await fetch(`${this.supabaseUrl}/rest/v1/sitemap_meta?on_conflict=id`, {
        method: 'POST',
        headers: upsertHeaders,
        body: JSON.stringify([
          {
            id: 1,
            sub_sitemaps_count: Math.max(0, Math.round(subSitemapsCount)),
            last_discovered_at: lastDiscoveredAt,
          },
        ]),
        signal: AbortSignal.timeout(15000),
      });
      if (!metaResp.ok) {
        const body = await metaResp.text().catch(() => '');
        const missingTable = metaResp.status === 404 || body.includes('PGRST205');
        return {
          synced: false,
          count: syncedCount,
          missingTable,
          error: `Supabase sitemap_meta HTTP ${metaResp.status}`,
        };
      }

      return { synced: true, count: syncedCount };
    } catch (err) {
      return {
        synced: false,
        count: 0,
        error: err instanceof Error ? err.message : 'Erreur réseau Supabase sitemap',
      };
    }
  }

  async syncSitemapToSupabase(
    entries: SitemapEntry[],
    subSitemapsCount: number,
    lastDiscoveredAt: string | null,
  ): Promise<{ synced: boolean; count: number; missingTable?: boolean; error?: string }> {
    if (!this.supabaseUrl || !this.supabaseKey) {
      return { synced: false, count: 0 };
    }
    try {
      const upsertHeaders = this.supabaseHeaders('resolution=merge-duplicates,return=minimal');
      const chunkSize = 1000;
      let syncedCount = 0;
      for (let i = 0; i < entries.length; i += chunkSize) {
        const slice = entries.slice(i, i + chunkSize).map((e) => ({
          url: e.url,
          lastmod: e.lastmod ?? null,
        }));
        let resp: Response | null = null;
        for (let attempt = 0; attempt < 2; attempt += 1) {
          resp = await fetch(`${this.supabaseUrl}/rest/v1/sitemap_entries?on_conflict=url`, {
            method: 'POST',
            headers: upsertHeaders,
            body: JSON.stringify(slice),
            signal: AbortSignal.timeout(25000),
          }).catch(() => null);
          if (resp?.ok) break;
          if (attempt === 0) await new Promise((r) => setTimeout(r, 400));
        }
        if (!resp || !resp.ok) {
          const body = resp ? await resp.text().catch(() => '') : '';
          const status = resp?.status ?? 0;
          const missingTable = status === 404 || body.includes('PGRST205');
          return {
            synced: false,
            count: syncedCount,
            missingTable,
            error: `Supabase sitemap_entries HTTP ${status || 'Network'}`,
          };
        }
        syncedCount += slice.length;
        await new Promise((r) => setImmediate(r));
      }

      const metaResp = await fetch(`${this.supabaseUrl}/rest/v1/sitemap_meta?on_conflict=id`, {
        method: 'POST',
        headers: upsertHeaders,
        body: JSON.stringify([
          {
            id: 1,
            sub_sitemaps_count: Math.max(0, Math.round(subSitemapsCount)),
            last_discovered_at: lastDiscoveredAt,
          },
        ]),
        signal: AbortSignal.timeout(15000),
      });
      if (!metaResp.ok) {
        const body = await metaResp.text().catch(() => '');
        const missingTable = metaResp.status === 404 || body.includes('PGRST205');
        return {
          synced: false,
          count: syncedCount,
          missingTable,
          error: `Supabase sitemap_meta HTTP ${metaResp.status}`,
        };
      }

      return { synced: true, count: syncedCount };
    } catch (err) {
      return {
        synced: false,
        count: 0,
        error: err instanceof Error ? err.message : 'Erreur réseau Supabase sitemap',
      };
    }
  }
}
