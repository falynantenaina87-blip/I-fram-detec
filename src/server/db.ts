import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import {
  classifyAndNormalizeMedia,
  normalizeLanguage,
  normalizePlayerInfo,
  sortLecteursDeterministically,
  type MediaType,
} from './parser.ts';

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
}

export interface PlayerUpsertInput {
  nom_serveur: string;
  fournisseur?: string;
  langue: string;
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

  constructor(dbFilePath?: string) {
    const resolvedPath = dbFilePath || path.resolve(process.cwd(), 'movies_database.db');
    this.db = new DatabaseSync(resolvedPath);
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA journal_mode = WAL;');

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
        url_iframe TEXT NOT NULL,
        statut TEXT NOT NULL DEFAULT 'actif' CHECK (statut IN ('actif', 'mort')),
        date_verification TEXT NOT NULL,
        FOREIGN KEY (film_id) REFERENCES films(id) ON DELETE CASCADE,
        UNIQUE (film_id, url_iframe)
      );

      CREATE INDEX IF NOT EXISTS idx_films_url_source ON films(url_source);
      CREATE INDEX IF NOT EXISTS idx_lecteurs_film_id ON lecteurs(film_id);
      CREATE INDEX IF NOT EXISTS idx_lecteurs_statut ON lecteurs(statut);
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

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_films_media_type ON films(media_type);
      CREATE INDEX IF NOT EXISTS idx_films_cle_tri ON films(cle_tri);
    `);

    // Backfill normalisé des fiches existantes sans cle_tri / slug
    const unnormalizedFilms = this.db
      .prepare("SELECT id, titre, url_source, annee FROM films WHERE cle_tri IS NULL OR cle_tri = '' OR slug IS NULL OR slug = ''")
      .all() as Array<{ id: number; titre: string; url_source: string; annee: number | null }>;

    if (unnormalizedFilms.length > 0) {
      const updateFilmStmt = this.db.prepare(`
        UPDATE films
        SET media_type = ?, titre = ?, titre_serie = ?, saison = ?, episode = ?,
            code_episode = ?, annee = ?, slug = ?, cle_tri = ?
        WHERE id = ?
      `);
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
    }

    // Backfill normalisé des lecteurs existants sans fournisseur
    const unnormalizedLects = this.db
      .prepare("SELECT id, nom_serveur, langue, url_iframe FROM lecteurs WHERE fournisseur = 'Iframe' OR nom_serveur LIKE '% - %'")
      .all() as Array<{ id: number; nom_serveur: string; langue: string; url_iframe: string }>;

    if (unnormalizedLects.length > 0) {
      const updateLectStmt = this.db.prepare(`
        UPDATE lecteurs SET nom_serveur = ?, fournisseur = ?, langue = ? WHERE id = ?
      `);
      for (const l of unnormalizedLects) {
        const normP = normalizePlayerInfo({
          rawServerLabel: l.nom_serveur,
          urlIframe: l.url_iframe,
        });
        const lang = l.langue && l.langue !== 'Inconnue' ? normalizeLanguage(l.langue) : normP.langue;
        updateLectStmt.run(normP.nom_serveur, normP.fournisseur, lang, l.id);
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
  }

  isSupabaseConfigured(): boolean {
    return Boolean(this.supabaseUrl && this.supabaseKey);
  }

  private nowIso(): string {
    return new Date().toISOString().replace('T', ' ').slice(0, 19);
  }

  needsUpdate(urlSource: string, lastmod: string | null): boolean {
    const stmt = this.db.prepare('SELECT id, lastmod FROM films WHERE url_source = ?');
    const row = stmt.get(urlSource) as { id: number; lastmod: string | null } | undefined;
    if (!row) return true;
    if (lastmod && row.lastmod !== lastmod) return true;
    return false;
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
    `);
    stmt.run(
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
    );

    const row = this.db
      .prepare('SELECT id FROM films WHERE url_source = ?')
      .get(urlSource) as { id: number };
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
        const statut: 'actif' | 'mort' = item.statut === 'mort' ? 'mort' : 'actif';

        return {
          nom_serveur,
          fournisseur,
          langue,
          url_iframe: cleanUrl,
          statut,
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);

    const ordered = sortLecteursDeterministically(normalizedInputs);

    const stmt = this.db.prepare(`
      INSERT INTO lecteurs (film_id, nom_serveur, fournisseur, langue, url_iframe, statut, date_verification)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(film_id, url_iframe) DO UPDATE SET
        nom_serveur = excluded.nom_serveur,
        fournisseur = excluded.fournisseur,
        langue = excluded.langue,
        statut = excluded.statut,
        date_verification = excluded.date_verification
    `);

    let count = 0;
    for (const item of ordered) {
      stmt.run(
        filmId,
        item.nom_serveur,
        item.fournisseur,
        item.langue,
        item.url_iframe,
        item.statut,
        now,
      );
      count += 1;
    }
    return count;
  }

  updateLecteurStatus(lecteurId: number, statut: 'actif' | 'mort'): void {
    const now = this.nowIso();
    this.db
      .prepare('UPDATE lecteurs SET statut = ?, date_verification = ? WHERE id = ?')
      .run(statut, now, lecteurId);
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

  async testSupabaseConnection(): Promise<{ ok: boolean; filmsCount?: number; error?: string }> {
    if (!this.supabaseUrl || !this.supabaseKey) {
      return { ok: false, error: 'SUPABASE_URL ou SUPABASE_SERVICE_ROLE_KEY non configuré.' };
    }
    try {
      const resp = await fetch(`${this.supabaseUrl}/rest/v1/films?select=id&limit=1`, {
        headers: this.supabaseHeaders('count=exact'),
      });
      if (!resp.ok) {
        const errText = await resp.text().catch(() => '');
        return { ok: false, error: `HTTP ${resp.status} ${errText.slice(0, 140)}`.trim() };
      }
      const range = resp.headers.get('content-range') || '';
      const totalPart = range.split('/')[1];
      const filmsCount = totalPart && /^\d+$/.test(totalPart) ? Number(totalPart) : undefined;
      return { ok: true, filmsCount };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Erreur réseau Supabase',
      };
    }
  }

  async hydrateFromSupabase(): Promise<{ hydrated: boolean; films: number; lecteurs: number; error?: string }> {
    if (!this.supabaseUrl || !this.supabaseKey) {
      return { hydrated: false, films: 0, lecteurs: 0 };
    }
    try {
      const filmsResp = await fetch(
        `${this.supabaseUrl}/rest/v1/films?select=id,media_type,titre,titre_serie,saison,episode,code_episode,annee,slug,cle_tri,tmdb_id,url_source,lastmod,date_ajout&order=id.asc&limit=5000`,
        { headers: this.supabaseHeaders() },
      );
      if (!filmsResp.ok) {
        return {
          hydrated: false,
          films: 0,
          lecteurs: 0,
          error: `Supabase films HTTP ${filmsResp.status}`,
        };
      }
      const remoteFilms = (await filmsResp.json()) as Array<{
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
      }>;

      const lectResp = await fetch(
        `${this.supabaseUrl}/rest/v1/lecteurs?select=film_id,nom_serveur,fournisseur,langue,url_iframe,statut&order=id.asc&limit=20000`,
        { headers: this.supabaseHeaders() },
      );
      const remoteLecteurs = lectResp.ok
        ? ((await lectResp.json()) as Array<{
            film_id: number;
            nom_serveur: string;
            fournisseur?: string | null;
            langue: string | null;
            url_iframe: string;
            statut: 'actif' | 'mort';
          }>)
        : [];

      const lectByRemoteFilmId = new Map<number, PlayerUpsertInput[]>();
      for (const l of remoteLecteurs) {
        const list = lectByRemoteFilmId.get(l.film_id) || [];
        list.push({
          nom_serveur: l.nom_serveur,
          fournisseur: l.fournisseur || undefined,
          langue: l.langue || 'Inconnue',
          url_iframe: l.url_iframe,
          statut: l.statut === 'mort' ? 'mort' : 'actif',
        });
        lectByRemoteFilmId.set(l.film_id, list);
      }

      let savedLecteurs = 0;
      for (const f of remoteFilms) {
        const localFilmId = this.upsertFilm(f.titre, f.tmdb_id, f.url_source, f.lastmod, {
          media_type: f.media_type,
          titre_serie: f.titre_serie,
          saison: f.saison,
          episode: f.episode,
          code_episode: f.code_episode,
          annee: f.annee,
          slug: f.slug,
          cle_tri: f.cle_tri,
        });
        const players = lectByRemoteFilmId.get(f.id) || [];
        if (players.length > 0) {
          savedLecteurs += this.saveLecteurs(localFilmId, players);
        }
      }

      return { hydrated: true, films: remoteFilms.length, lecteurs: savedLecteurs };
    } catch (err) {
      return {
        hydrated: false,
        films: 0,
        lecteurs: 0,
        error: err instanceof Error ? err.message : 'Erreur hydratation Supabase',
      };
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
          return {
            nom_serveur: l.nom_serveur.includes(' · ') ? l.nom_serveur : np.nom_serveur,
            fournisseur: l.fournisseur || np.fournisseur,
            langue: l.langue !== 'Inconnue' ? normalizeLanguage(l.langue) : np.langue,
            url_iframe: l.url_iframe,
            statut: l.statut,
          };
        }),
      );

      const payload = ordered.map((l) => ({
        film_id: remoteFilmId,
        nom_serveur: l.nom_serveur,
        fournisseur: l.fournisseur,
        langue: l.langue,
        url_iframe: l.url_iframe,
        statut: l.statut,
        date_verification: nowIso,
      }));

      const lectResp = await fetch(
        `${this.supabaseUrl}/rest/v1/lecteurs?on_conflict=film_id,url_iframe`,
        {
          method: 'POST',
          headers: upsertHeaders,
          body: JSON.stringify(payload),
        },
      );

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
    const all = this.queryCatalog({});
    let filmsSynced = 0;
    let lecteursSynced = 0;
    const errors: string[] = [];

    for (const film of all) {
      if (film.url_source.includes('.example.test')) continue;
      const res = await this.syncFilmToSupabase(
        film.titre,
        film.tmdb_id,
        film.url_source,
        film.lastmod,
        film.lecteurs.map((l) => ({
          nom_serveur: l.nom_serveur,
          fournisseur: l.fournisseur,
          langue: l.langue,
          url_iframe: l.url_iframe,
          statut: l.statut,
        })),
        {
          media_type: film.media_type,
          titre_serie: film.titre_serie,
          saison: film.saison,
          episode: film.episode,
          code_episode: film.code_episode,
          annee: film.annee,
          slug: film.slug,
          cle_tri: film.cle_tri,
        },
      );
      if (res.synced) {
        filmsSynced += 1;
        lecteursSynced += res.savedLecteurs;
      } else if (res.error) {
        errors.push(`${film.titre}: ${res.error}`);
      }
    }

    return { filmsSynced, lecteursSynced, errors };
  }

  getStats(): CatalogStats {
    const filmsRow = this.db.prepare('SELECT COUNT(*) AS c FROM films').get() as { c: number };
    const cinemaRow = this.db
      .prepare("SELECT COUNT(*) AS c FROM films WHERE media_type = 'film'")
      .get() as { c: number };
    const seriesRow = this.db
      .prepare("SELECT COUNT(*) AS c FROM films WHERE media_type = 'serie'")
      .get() as { c: number };
    const animeRow = this.db
      .prepare("SELECT COUNT(*) AS c FROM films WHERE media_type = 'anime'")
      .get() as { c: number };

    const lectRow = this.db.prepare('SELECT COUNT(*) AS c FROM lecteurs').get() as { c: number };
    const actRow = this.db
      .prepare("SELECT COUNT(*) AS c FROM lecteurs WHERE statut = 'actif'")
      .get() as { c: number };
    const deadRow = this.db
      .prepare("SELECT COUNT(*) AS c FROM lecteurs WHERE statut = 'mort'")
      .get() as { c: number };

    return {
      total_films: Number(filmsRow.c),
      total_films_cinema: Number(cinemaRow.c),
      total_series_episodes: Number(seriesRow.c),
      total_animes_episodes: Number(animeRow.c),
      total_lecteurs: Number(lectRow.c),
      lecteurs_actifs: Number(actRow.c),
      lecteurs_morts: Number(deadRow.c),
    };
  }

  getDistinctLanguages(): string[] {
    const rows = this.db
      .prepare("SELECT DISTINCT langue FROM lecteurs WHERE langue != '' ORDER BY langue ASC")
      .all() as Array<{ langue: string }>;
    return rows.map((r) => r.langue);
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

    const results: FilmWithLecteurs[] = [];
    for (const film of films) {
      let lectSql = 'SELECT * FROM lecteurs WHERE film_id = ?';
      const lectParams: Array<string | number> = [film.id];

      if (langue !== 'Toutes') {
        lectSql += ' AND langue = ?';
        lectParams.push(langue);
      }
      if (statut !== 'Tous') {
        lectSql += ' AND statut = ?';
        lectParams.push(statut);
      }

      const rawLecteurs = this.db
        .prepare(lectSql)
        .all(...lectParams) as unknown as LecteurRecord[];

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
    const catalog = this.queryCatalog(options);
    const flat: Array<Record<string, unknown>> = [];
    for (const film of catalog) {
      if (film.lecteurs.length === 0) {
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
          url_iframe: null,
          statut: null,
          date_verification: null,
        });
      } else {
        for (const l of film.lecteurs) {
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
            url_iframe: l.url_iframe,
            statut: l.statut,
            date_verification: l.date_verification,
          });
        }
      }
    }
    return flat;
  }

  clearAll(): void {
    this.db.exec('DELETE FROM lecteurs; DELETE FROM films;');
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
}
