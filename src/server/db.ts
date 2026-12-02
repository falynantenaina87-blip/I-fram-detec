import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';

export interface FilmRecord {
  id: number;
  titre: string;
  tmdb_id: string | null;
  url_source: string;
  lastmod: string | null;
  date_ajout: string;
}

export interface LecteurRecord {
  id: number;
  film_id: number;
  nom_serveur: string;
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
  total_lecteurs: number;
  lecteurs_actifs: number;
  lecteurs_morts: number;
}

export interface PlayerUpsertInput {
  nom_serveur: string;
  langue: string;
  url_iframe: string;
  statut: 'actif' | 'mort';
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
    if (!this.isSupabaseConfigured()) {
      this.seedDemoDataIfEmpty();
    }
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS films (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        titre TEXT NOT NULL,
        tmdb_id TEXT,
        url_source TEXT NOT NULL UNIQUE,
        lastmod TEXT,
        date_ajout TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS lecteurs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        film_id INTEGER NOT NULL,
        nom_serveur TEXT NOT NULL,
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
    titre: string,
    tmdbId: string | null,
    urlSource: string,
    lastmod: string | null,
  ): number {
    const now = this.nowIso();
    const stmt = this.db.prepare(`
      INSERT INTO films (titre, tmdb_id, url_source, lastmod, date_ajout)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(url_source) DO UPDATE SET
        titre = excluded.titre,
        tmdb_id = COALESCE(excluded.tmdb_id, films.tmdb_id),
        lastmod = COALESCE(excluded.lastmod, films.lastmod)
    `);
    stmt.run(titre, tmdbId, urlSource, lastmod, now);

    const row = this.db
      .prepare('SELECT id FROM films WHERE url_source = ?')
      .get(urlSource) as { id: number };
    return Number(row.id);
  }

  saveLecteurs(filmId: number, lecteurs: PlayerUpsertInput[]): number {
    const now = this.nowIso();
    const stmt = this.db.prepare(`
      INSERT INTO lecteurs (film_id, nom_serveur, langue, url_iframe, statut, date_verification)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(film_id, url_iframe) DO UPDATE SET
        nom_serveur = excluded.nom_serveur,
        langue = excluded.langue,
        statut = excluded.statut,
        date_verification = excluded.date_verification
    `);

    let count = 0;
    for (const item of lecteurs) {
      const cleanUrl = (item.url_iframe || '').trim();
      if (!cleanUrl) continue;
      const statut: 'actif' | 'mort' = item.statut === 'mort' ? 'mort' : 'actif';
      stmt.run(
        filmId,
        (item.nom_serveur || 'Serveur').trim(),
        (item.langue || 'Inconnue').trim(),
        cleanUrl,
        statut,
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
        `${this.supabaseUrl}/rest/v1/films?select=id,titre,tmdb_id,url_source,lastmod,date_ajout&order=id.asc&limit=5000`,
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
        titre: string;
        tmdb_id: string | null;
        url_source: string;
        lastmod: string | null;
      }>;

      const lectResp = await fetch(
        `${this.supabaseUrl}/rest/v1/lecteurs?select=film_id,nom_serveur,langue,url_iframe,statut&order=id.asc&limit=20000`,
        { headers: this.supabaseHeaders() },
      );
      const remoteLecteurs = lectResp.ok
        ? ((await lectResp.json()) as Array<{
            film_id: number;
            nom_serveur: string;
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
          langue: l.langue || 'Inconnue',
          url_iframe: l.url_iframe,
          statut: l.statut === 'mort' ? 'mort' : 'actif',
        });
        lectByRemoteFilmId.set(l.film_id, list);
      }

      let savedLecteurs = 0;
      for (const f of remoteFilms) {
        const localFilmId = this.upsertFilm(f.titre, f.tmdb_id, f.url_source, f.lastmod);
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
    titre: string,
    tmdbId: string | null,
    urlSource: string,
    lastmod: string | null,
    lecteurs: PlayerUpsertInput[],
  ): Promise<{ synced: boolean; savedLecteurs: number; error?: string }> {
    if (!this.supabaseUrl || !this.supabaseKey) {
      return { synced: false, savedLecteurs: 0 };
    }

    const upsertHeaders = this.supabaseHeaders('resolution=merge-duplicates,return=representation');

    try {
      const filmResp = await fetch(`${this.supabaseUrl}/rest/v1/films?on_conflict=url_source`, {
        method: 'POST',
        headers: upsertHeaders,
        body: JSON.stringify([
          {
            titre,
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
      const payload = lecteurs.map((l) => ({
        film_id: remoteFilmId,
        nom_serveur: l.nom_serveur,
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
          langue: l.langue,
          url_iframe: l.url_iframe,
          statut: l.statut,
        })),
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
    const lectRow = this.db.prepare('SELECT COUNT(*) AS c FROM lecteurs').get() as { c: number };
    const actRow = this.db
      .prepare("SELECT COUNT(*) AS c FROM lecteurs WHERE statut = 'actif'")
      .get() as { c: number };
    const deadRow = this.db
      .prepare("SELECT COUNT(*) AS c FROM lecteurs WHERE statut = 'mort'")
      .get() as { c: number };

    return {
      total_films: Number(filmsRow.c),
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
         ORDER BY l.id ASC`,
      )
      .all();
    return rows as unknown as Array<LecteurRecord & { url_source: string; titre: string }>;
  }

  queryCatalog(options: {
    search?: string;
    langue?: string;
    statut?: string;
  }): FilmWithLecteurs[] {
    const search = (options.search || '').trim();
    const langue = (options.langue || 'Toutes').trim();
    const statut = (options.statut || 'Tous').trim();

    let filmSql = 'SELECT * FROM films WHERE 1=1';
    const filmParams: string[] = [];

    if (search) {
      filmSql +=
        ' AND (titre LIKE ? OR COALESCE(tmdb_id, \'\') LIKE ? OR id IN (SELECT film_id FROM lecteurs WHERE nom_serveur LIKE ?))';
      const pattern = `%${search}%`;
      filmParams.push(pattern, pattern, pattern);
    }

    filmSql += ' ORDER BY id DESC';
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
      lectSql += ' ORDER BY id ASC';

      const lecteurs = this.db
        .prepare(lectSql)
        .all(...lectParams) as unknown as LecteurRecord[];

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

  queryJoinedRows(options: { search?: string; langue?: string; statut?: string }): Array<Record<string, unknown>> {
    const catalog = this.queryCatalog(options);
    const flat: Array<Record<string, unknown>> = [];
    for (const film of catalog) {
      if (film.lecteurs.length === 0) {
        flat.push({
          film_id: film.id,
          titre: film.titre,
          tmdb_id: film.tmdb_id,
          url_source: film.url_source,
          lastmod: film.lastmod,
          date_ajout: film.date_ajout,
          nom_serveur: null,
          langue: null,
          url_iframe: null,
          statut: null,
          date_verification: null,
        });
      } else {
        for (const l of film.lecteurs) {
          flat.push({
            film_id: film.id,
            titre: film.titre,
            tmdb_id: film.tmdb_id,
            url_source: film.url_source,
            lastmod: film.lastmod,
            date_ajout: film.date_ajout,
            nom_serveur: l.nom_serveur,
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
    const demoMovies: Array<{
      titre: string;
      tmdb_id: string;
      url_source: string;
      lastmod: string;
      lecteurs: PlayerUpsertInput[];
    }> = [
      {
        titre: 'Horizons Parallèles (2024)',
        tmdb_id: '845210',
        url_source: 'https://catalog.example.test/film/horizons-paralleles/',
        lastmod: '2026-11-28T14:22:00+00:00',
        lecteurs: [
          {
            nom_serveur: 'Serveur 1 - Vidzy Direct',
            langue: 'VF',
            url_iframe: 'https://cdn1.example.test/embed/hp-vf-01',
            statut: 'actif',
          },
          {
            nom_serveur: 'Serveur 2 - Lecteurvideo',
            langue: 'VF',
            url_iframe: 'https://player2.example.test/e/hp-vf-02',
            statut: 'actif',
          },
          {
            nom_serveur: 'Serveur 2 - Vidmoly',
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
            nom_serveur: 'Serveur 1 - Uqload Direct',
            langue: 'VF',
            url_iframe: 'https://cdn2.example.test/embed-meridia-vf.html',
            statut: 'actif',
          },
          {
            nom_serveur: 'Serveur 2 - Trakx Lecteur',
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
            nom_serveur: 'Serveur 1 - Vidzy Direct',
            langue: 'MULTI',
            url_iframe: 'https://cdn1.example.test/embed/signal-zero-multi',
            statut: 'actif',
          },
          {
            nom_serveur: 'Serveur 2 - Lecteurvideo',
            langue: 'VF',
            url_iframe: 'https://player2.example.test/e/signal-zero-dead',
            statut: 'mort',
          },
        ],
      },
    ];

    for (const movie of demoMovies) {
      const filmId = this.upsertFilm(movie.titre, movie.tmdb_id, movie.url_source, movie.lastmod);
      this.saveLecteurs(filmId, movie.lecteurs);
    }
  }
}
