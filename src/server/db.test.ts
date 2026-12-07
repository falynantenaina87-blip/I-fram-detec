import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MovieStorage } from './db.ts';

function withTempStorage(fn: (storage: MovieStorage) => Promise<void> | void): Promise<void> | void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediaindex-db-test-'));
  const dbPath = path.join(dir, 'test.db');
  const prevUrl = process.env.SUPABASE_URL;
  const prevKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;

  const storage = new MovieStorage(dbPath);
  const cleanup = () => {
    if (prevUrl !== undefined) process.env.SUPABASE_URL = prevUrl;
    if (prevKey !== undefined) process.env.SUPABASE_SERVICE_ROLE_KEY = prevKey;
    fs.rmSync(dir, { recursive: true, force: true });
  };

  try {
    const res = fn(storage);
    if (res && typeof (res as Promise<void>).then === 'function') {
      return (res as Promise<void>).finally(cleanup);
    }
    cleanup();
  } catch (err) {
    cleanup();
    throw err;
  }
}

test('queryCatalogPaginated and queryLinksPaginated return exact pages and filtered totals', () => {
  return withTempStorage((storage) => {
    const p1 = storage.queryCatalogPaginated({ page: 1, pageSize: 3 });
    assert.equal(p1.totalFilms, 7);
    assert.equal(p1.totalPages, 3);
    assert.equal(p1.films.length, 3);
    assert.equal(p1.page, 1);

    const p3 = storage.queryCatalogPaginated({ page: 3, pageSize: 3 });
    assert.equal(p3.films.length, 1);
    assert.equal(p3.page, 3);

    const animeOnly = storage.queryCatalogPaginated({ mediaType: 'anime', page: 1, pageSize: 10 });
    assert.equal(animeOnly.totalFilms, 2);
    assert.equal(animeOnly.totalLecteurs, 3);

    const deadOnly = storage.queryCatalogPaginated({ statut: 'mort', page: 1, pageSize: 10 });
    assert.equal(deadOnly.totalFilms, 2);
    assert.equal(deadOnly.totalLecteurs, 2);
    assert.ok(deadOnly.films.every((f) => f.lecteurs.every((l) => l.statut === 'mort')));

    const linksP1 = storage.queryLinksPaginated({ page: 1, pageSize: 5 });
    assert.equal(linksP1.links.length, 5);
    assert.equal(linksP1.totalLecteurs, p1.totalLecteurs);
    assert.equal(linksP1.totalPages, Math.ceil(linksP1.totalLecteurs / 5));

    const bId = storage.upsertFilm(
      'Boruto: Naruto Next Generations — 01 VOSTFR',
      null,
      'https://source.example.test/anime/boruto-naruto-next-generations/ep-01-vostfr/',
      null,
    );
    storage.saveLecteurs(bId, [
      { nom_serveur: 'Serveur 1', langue: 'VOSTFR', url_iframe: 'https://cdn.example.test/b1', statut: 'actif' },
    ]);
    const nsId = storage.upsertFilm(
      'Naruto Shippuden — 01 VOSTFR',
      null,
      'https://source.example.test/anime/naruto-shippuden/ep-01-vostfr/',
      null,
    );
    storage.saveLecteurs(nsId, [
      { nom_serveur: 'Serveur 1', langue: 'VOSTFR', url_iframe: 'https://cdn.example.test/ns1', statut: 'actif' },
    ]);
    const nId = storage.upsertFilm(
      'Naruto — 01 VOSTFR',
      null,
      'https://source.example.test/anime/naruto/ep-01-vostfr/',
      null,
    );
    storage.saveLecteurs(nId, [
      { nom_serveur: 'Serveur 1', langue: 'VOSTFR', url_iframe: 'https://cdn.example.test/n1', statut: 'actif' },
    ]);

    const narutoSearch = storage.queryCatalogPaginated({ search: 'Naruto', page: 1, pageSize: 10 });
    assert.deepEqual(
      narutoSearch.films.map((f) => f.titre_serie),
      ['Naruto', 'Naruto Shippuden', 'Boruto: Naruto Next Generations'],
    );
  });
});

test('iterateJoinedRowChunks yields all rows identically to queryJoinedRows across multiple keyset chunks', () => {
  return withTempStorage((storage) => {
    for (let i = 0; i < 120; i += 1) {
      const filmId = storage.upsertFilm(
        `Film Keyset ${i % 15} (2025)`,
        String(9000 + i),
        `https://source.example.test/film/keyset-${i}/`,
        null,
      );
      storage.saveLecteurs(filmId, [
        {
          nom_serveur: 'Serveur 1 · Vidzy',
          langue: i % 2 === 0 ? 'VF' : 'VOSTFR',
          url_iframe: `https://cdn.example.test/keyset-${i}`,
          statut: 'actif',
        },
      ]);
    }

    const streamed: Array<Record<string, unknown>> = [];
    for (const chunk of storage.iterateJoinedRowChunks({}, 50)) {
      streamed.push(...chunk);
    }
    const all = storage.queryJoinedRows({});
    assert.equal(streamed.length, all.length);
    assert.deepEqual(streamed, all);
  });
});

test('getLecteursBatch iterates deterministically with keyset pagination', () => {
  return withTempStorage((storage) => {
    const collected: number[] = [];
    let afterId = 0;
    while (true) {
      const batch = storage.getLecteursBatch(false, afterId, 4);
      if (batch.length === 0) break;
      for (const row of batch) {
        collected.push(row.id);
      }
      afterId = batch[batch.length - 1].id;
    }
    assert.equal(collected.length, storage.countLecteurs(false));
    assert.equal(new Set(collected).size, collected.length);
  });
});

test('hydrateFromSupabase streams films and lecteurs into SQLite without truncation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediaindex-hydrate-test-'));
  const dbPath = path.join(dir, 'hydrate.db');
  const prevUrl = process.env.SUPABASE_URL;
  const prevKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const prevFetch = globalThis.fetch;

  process.env.SUPABASE_URL = 'https://mock-supabase.example.test';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock-service-role-key';

  const remoteFilms = [
    {
      id: 101,
      media_type: 'anime',
      titre: 'One Piece — S01E1001',
      titre_serie: 'One Piece',
      saison: 1,
      episode: 1001,
      code_episode: 'S01E1001',
      annee: null,
      slug: 'one-piece-s01e1001',
      cle_tri: '3_anime|one-piece|001|1001|0000',
      tmdb_id: '37854',
      url_source: 'https://source.example.test/anime/one-piece/one-piece-1001-vostfr/',
      lastmod: '2026-12-03T10:00:00+00:00',
      date_ajout: '2026-12-03 10:00:00',
    },
    {
      id: 102,
      media_type: 'film',
      titre: 'Test Film',
      titre_serie: null,
      saison: null,
      episode: null,
      code_episode: null,
      annee: 2025,
      slug: 'test-film-2025',
      cle_tri: '1_film|test-film|000|0000|2025',
      tmdb_id: '12345',
      url_source: 'https://source.example.test/film/test-film/',
      lastmod: '2026-12-03T10:05:00+00:00',
      date_ajout: '2026-12-03 10:05:00',
    },
  ];

  const remoteLecteurs = [
    {
      film_id: 101,
      nom_serveur: 'Serveur 1 · Vidzy',
      fournisseur: 'Vidzy',
      langue: 'VOSTFR',
      url_iframe: 'https://cdn.example.test/e/op1001',
      statut: 'actif',
      date_verification: '2026-12-03T10:00:00Z',
    },
    {
      film_id: 102,
      nom_serveur: 'Serveur 1 · MOON',
      fournisseur: 'MOON',
      langue: 'VF',
      url_iframe: 'https://cdn.example.test/e/tf2025',
      statut: 'actif',
      date_verification: '2026-12-03T10:05:00Z',
    },
  ];

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes('/rest/v1/films')) {
      return new Response(JSON.stringify(remoteFilms), { status: 200 });
    }
    if (url.includes('/rest/v1/lecteurs')) {
      return new Response(JSON.stringify(remoteLecteurs), { status: 200 });
    }
    return new Response('[]', { status: 404 });
  }) as typeof fetch;

  try {
    const storage = new MovieStorage(dbPath);
    const res = await storage.hydrateFromSupabase();
    assert.equal(res.hydrated, true);
    assert.equal(res.films, 2);
    assert.equal(res.lecteurs, 2);

    const stats = storage.getStats();
    assert.equal(stats.total_films, 2);
    assert.equal(stats.total_lecteurs, 2);
  } finally {
    globalThis.fetch = prevFetch;
    if (prevUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = prevUrl;
    if (prevKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = prevKey;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('saveDiscoveredSitemap persists entries and metadata across MovieStorage instances', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediaindex-sitemap-persist-'));
  const dbPath = path.join(dir, 'sitemap.db');
  const prevUrl = process.env.SUPABASE_URL;
  const prevKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;

  try {
    const first = new MovieStorage(dbPath);
    first.saveDiscoveredSitemap(
      [
        { url: 'https://source.example.test/film/a/', lastmod: '2026-12-01T10:00:00Z' },
        { url: 'https://source.example.test/anime/b/', lastmod: null },
      ],
      14,
      '2026-12-03T12:00:00.000Z',
    );

    const reopened = new MovieStorage(dbPath);
    const loaded = reopened.loadDiscoveredSitemap();
    assert.equal(loaded.subSitemapsCount, 14);
    assert.equal(loaded.lastDiscoveredAt, '2026-12-03T12:00:00.000Z');
    assert.equal(loaded.entries.length, 2);
    assert.equal(loaded.entries[0].url, 'https://source.example.test/anime/b/');
    assert.equal(loaded.entries[1].lastmod, '2026-12-01T10:00:00Z');
  } finally {
    if (prevUrl !== undefined) process.env.SUPABASE_URL = prevUrl;
    if (prevKey !== undefined) process.env.SUPABASE_SERVICE_ROLE_KEY = prevKey;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('hydrateFromSupabase restores sitemap_meta and sitemap_entries when present', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediaindex-sitemap-hydrate-'));
  const dbPath = path.join(dir, 'sitemap-hydrate.db');
  const prevUrl = process.env.SUPABASE_URL;
  const prevKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const prevFetch = globalThis.fetch;

  process.env.SUPABASE_URL = 'https://mock-supabase.example.test';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock-service-role-key';

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes('/rest/v1/films')) {
      return new Response('[]', { status: 200 });
    }
    if (url.includes('/rest/v1/lecteurs')) {
      return new Response('[]', { status: 200 });
    }
    if (url.includes('/rest/v1/sitemap_meta')) {
      return new Response(
        JSON.stringify([{ sub_sitemaps_count: 88, last_discovered_at: '2026-12-03T09:00:00Z' }]),
        { status: 200 },
      );
    }
    if (url.includes('/rest/v1/sitemap_entries')) {
      return new Response(
        JSON.stringify([
          { url: 'https://source.example.test/film/alpha/', lastmod: '2026-12-02T08:00:00Z' },
        ]),
        { status: 200 },
      );
    }
    return new Response('[]', { status: 404 });
  }) as typeof fetch;

  try {
    const storage = new MovieStorage(dbPath);
    const res = await storage.hydrateFromSupabase();
    assert.equal(res.hydrated, true);
    const loaded = storage.loadDiscoveredSitemap();
    assert.equal(loaded.subSitemapsCount, 88);
    assert.equal(loaded.lastDiscoveredAt, '2026-12-03T09:00:00Z');
    assert.equal(loaded.entries.length, 1);
    assert.equal(loaded.entries[0].url, 'https://source.example.test/film/alpha/');
  } finally {
    globalThis.fetch = prevFetch;
    if (prevUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = prevUrl;
    if (prevKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = prevKey;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('syncFilmsBatchToSupabase upserts multiple films and lecteurs in two bulk calls', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediaindex-batch-sync-'));
  const dbPath = path.join(dir, 'batch-sync.db');
  const prevUrl = process.env.SUPABASE_URL;
  const prevKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const prevFetch = globalThis.fetch;

  process.env.SUPABASE_URL = 'https://mock-supabase.example.test';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock-service-role-key';

  let filmRequests = 0;
  let lectRequests = 0;
  let uploadedLecteursCount = 0;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes('/rest/v1/films')) {
      filmRequests += 1;
      const body = JSON.parse(String(init?.body || '[]')) as Array<{ url_source: string }>;
      return new Response(
        JSON.stringify(body.map((item, idx) => ({ id: 500 + idx, url_source: item.url_source }))),
        { status: 201 },
      );
    }
    if (url.includes('/rest/v1/lecteurs')) {
      lectRequests += 1;
      const body = JSON.parse(String(init?.body || '[]')) as Array<unknown>;
      uploadedLecteursCount += body.length;
      return new Response('', { status: 201 });
    }
    return new Response('[]', { status: 404 });
  }) as typeof fetch;

  try {
    const storage = new MovieStorage(dbPath);
    const res = await storage.syncFilmsBatchToSupabase([
      {
        rawTitre: 'Film Un (2025)',
        tmdbId: '111',
        urlSource: 'https://source.example.test/film/film-un/',
        lastmod: null,
        lecteurs: [
          { nom_serveur: 'Serveur 1 · Vidzy', langue: 'VF', url_iframe: 'https://cdn.example.test/1', statut: 'actif' },
        ],
      },
      {
        rawTitre: 'Film Deux (2025)',
        tmdbId: '222',
        urlSource: 'https://source.example.test/film/film-deux/',
        lastmod: null,
        lecteurs: [
          { nom_serveur: 'Serveur 1 · MOON', langue: 'VOSTFR', url_iframe: 'https://cdn.example.test/2', statut: 'actif' },
          { nom_serveur: 'Serveur 2 · Vidmoly', langue: 'VF', url_iframe: 'https://cdn.example.test/3', statut: 'actif' },
        ],
      },
    ]);

    assert.equal(res.errors.length, 0);
    assert.equal(res.filmsSynced, 2);
    assert.equal(res.lecteursSynced, 3);
    assert.equal(filmRequests, 1);
    assert.equal(lectRequests, 1);
    assert.equal(uploadedLecteursCount, 3);
  } finally {
    globalThis.fetch = prevFetch;
    if (prevUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = prevUrl;
    if (prevKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = prevKey;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('syncLecteurStatusesBatchToSupabase bulk-patches unchanged statuses and updates changed statuses', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediaindex-health-sync-'));
  const dbPath = path.join(dir, 'health-sync.db');
  const prevUrl = process.env.SUPABASE_URL;
  const prevKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const prevFetch = globalThis.fetch;

  process.env.SUPABASE_URL = 'https://mock-supabase.example.test';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock-service-role-key';

  const requests: Array<{ url: string; method: string }> = [];

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    requests.push({ url, method: init?.method || 'GET' });
    if (url.includes('/rest/v1/films')) {
      return new Response(
        JSON.stringify([{ id: 77, url_source: 'https://source.example.test/film/a/' }]),
        { status: 200 },
      );
    }
    return new Response(null, { status: 204 });
  }) as typeof fetch;

  try {
    const storage = new MovieStorage(dbPath);
    await storage.syncLecteurStatusesBatchToSupabase([
      {
        urlSource: 'https://source.example.test/film/a/',
        urlIframe: 'https://cdn.example.test/dead-now',
        statut: 'mort',
        previousStatut: 'actif',
      },
      {
        urlSource: 'https://source.example.test/film/b/',
        urlIframe: 'https://cdn.example.test/still-ok-1',
        statut: 'actif',
        previousStatut: 'actif',
      },
      {
        urlSource: 'https://source.example.test/film/c/',
        urlIframe: 'https://cdn.example.test/still-ok-2',
        statut: 'actif',
        previousStatut: 'actif',
      },
    ]);

    const patchCalls = requests.filter((r) => r.method === 'PATCH');
    assert.equal(patchCalls.length, 2);
    assert.ok(patchCalls.some((r) => r.url.includes('film_id=eq.77')));
    assert.ok(patchCalls.some((r) => r.url.includes('url_iframe=in.') && r.url.includes('statut=eq.actif')));
  } finally {
    globalThis.fetch = prevFetch;
    if (prevUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = prevUrl;
    if (prevKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = prevKey;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('getUrlLastmodMap excludes 0-lecteur shells and enforces verifiedAfterIso deploy epoch', () => {
  return withTempStorage((storage) => {
    const emptyUrl = 'https://source.example.test/anime/boruto/boruto-48-vostfr/';
    storage.upsertFilm('Boruto — 48 VOSTFR', null, emptyUrl, '2026-12-04T00:00:00Z');

    const freshUrl = 'https://source.example.test/anime/naruto/naruto-01-vostfr/';
    const freshId = storage.upsertFilm('Naruto — 01 VOSTFR', null, freshUrl, '2026-12-04T11:00:00Z');
    storage.saveLecteurs(freshId, [
      { nom_serveur: 'Serveur 1 · Vidzy', langue: 'VOSTFR', url_iframe: 'https://cdn.example.test/naruto-1', statut: 'actif' },
    ]);

    const allMap = storage.getUrlLastmodMap();
    assert.equal(allMap.has(emptyUrl), false);
    assert.equal(allMap.has(freshUrl), true);

    const futureEpoch = new Date(Date.now() + 60_000).toISOString();
    const afterFutureMap = storage.getUrlLastmodMap(futureEpoch);
    assert.equal(afterFutureMap.has(freshUrl), false);

    const pastEpoch = '2020-01-01T00:00:00.000Z';
    const afterPastMap = storage.getUrlLastmodMap(pastEpoch);
    assert.equal(afterPastMap.has(freshUrl), true);
  });
});

test('listEmptyFilmUrls and purgeEmptyFilmsLocal remove 0-lecteur real films while keeping valid and demo films', () => {
  return withTempStorage((storage) => {
    const orphanRealUrl = 'https://voiranime.example.org/anime/boruto/boruto-49-vostfr/';
    const validRealUrl = 'https://voiranime.example.org/anime/naruto-shippuden/naruto-shippuden-01-vostfr/';
    const orphanDemoUrl = 'https://demo.example.test/anime/demo-empty/';

    storage.upsertFilm('Boruto — 49 VOSTFR', null, orphanRealUrl, null);
    storage.upsertFilm('Demo Empty', null, orphanDemoUrl, null);
    const validId = storage.upsertFilm('Naruto Shippuden — 01 VOSTFR', null, validRealUrl, null);
    storage.saveLecteurs(validId, [
      { nom_serveur: 'Serveur 1 · Vidmoly', langue: 'VOSTFR', url_iframe: 'https://cdn.example.org/ns-1', statut: 'actif' },
    ]);

    assert.deepEqual(storage.listEmptyFilmUrls(true), [orphanRealUrl]);
    const purged = storage.purgeEmptyFilmsLocal(true);
    assert.equal(purged, 1);
    assert.deepEqual(storage.listEmptyFilmUrls(true), []);

    const remainingCatalog = storage.queryCatalogPaginated({ page: 1, pageSize: 50 });
    assert.ok(remainingCatalog.films.some((f) => f.url_source === validRealUrl));
    assert.ok(remainingCatalog.films.some((f) => f.url_source === orphanDemoUrl));
    assert.ok(!remainingCatalog.films.some((f) => f.url_source === orphanRealUrl));
  });
});

test('quality tracking, keyset batching, and purgeDeadLecteurs work locally and with Supabase', async () => {
  await withTempStorage(async (storage) => {
    storage.clearAll();
    const activeFilmId = storage.upsertFilm(
      'Anime Test — 01 VOSTFR',
      null,
      'https://source.example.org/anime/test/01/',
      null,
    );
    storage.saveLecteurs(activeFilmId, [
      {
        nom_serveur: 'Serveur 6 · FHD1',
        fournisseur: 'FHD1',
        langue: 'VOSTFR',
        url_iframe: 'https://cdn.example.org/fhd1',
        statut: 'actif',
      },
      {
        nom_serveur: 'Serveur 2 · MOON',
        fournisseur: 'MOON',
        langue: 'VOSTFR',
        url_iframe: 'https://cdn.example.org/moon',
        statut: 'actif',
      },
      {
        nom_serveur: 'Serveur 3 · Dead',
        fournisseur: 'Dead',
        langue: 'VOSTFR',
        url_iframe: 'https://cdn.example.org/dead1',
        statut: 'mort',
      },
    ]);

    const deadOnlyFilmId = storage.upsertFilm(
      'Dead Only Film',
      null,
      'https://source.example.org/film/dead-only/',
      null,
    );
    storage.saveLecteurs(deadOnlyFilmId, [
      {
        nom_serveur: 'Serveur 1 · Dead',
        fournisseur: 'Dead',
        langue: 'VF',
        url_iframe: 'https://cdn.example.org/dead2',
        statut: 'mort',
      },
    ]);

    const statsBefore = storage.getStats();
    assert.equal(statsBefore.lecteurs_actifs, 2);
    assert.equal(statsBefore.lecteurs_morts, 2);
    assert.equal(statsBefore.lecteurs_qualite_connue, 1);
    assert.equal(statsBefore.lecteurs_hd_ou_plus, 1);
    assert.equal(storage.countLecteursForQuality(true), 1);

    const unknownBatch = storage.getLecteursBatchForQuality(true, 0, 10);
    assert.equal(unknownBatch.length, 1);
    assert.equal(unknownBatch[0].url_iframe, 'https://cdn.example.org/moon');

    storage.updateLecteurQuality(unknownBatch[0].id, '720p');
    const statsAfterQuality = storage.getStats();
    assert.equal(statsAfterQuality.lecteurs_qualite_connue, 2);
    assert.equal(statsAfterQuality.lecteurs_hd_ou_plus, 2);
    assert.equal(storage.countLecteursForQuality(true), 0);

    const purgeRes = await storage.purgeDeadLecteurs();
    assert.equal(purgeRes.localLecteursDeleted, 2);
    assert.equal(purgeRes.localEmptyFilmsDeleted, 1);
    const statsAfterPurge = storage.getStats();
    assert.equal(statsAfterPurge.lecteurs_morts, 0);
    assert.equal(statsAfterPurge.total_films, 1);
  });
});

test('syncLecteurQualitiesBatchToSupabase detects missing column gracefully and patches when ready', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediaindex-quality-sync-'));
  const dbPath = path.join(dir, 'quality-sync.db');
  const prevUrl = process.env.SUPABASE_URL;
  const prevKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const prevFetch = globalThis.fetch;

  process.env.SUPABASE_URL = 'https://mock-supabase.example.test';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock-service-role-key';

  let simulateMissing = true;
  const patchUrls: string[] = [];

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (simulateMissing && url.includes('qualite')) {
      return new Response('column lecteurs.qualite does not exist', { status: 400 });
    }
    if (url.includes('qualite')) {
      return new Response('[]', { status: 200 });
    }
    if (init?.method === 'PATCH') {
      patchUrls.push(url);
      return new Response(null, { status: 204 });
    }
    return new Response('[]', { status: 200 });
  }) as typeof fetch;

  try {
    const storage = new MovieStorage(dbPath);
    const missingRes = await storage.syncLecteurQualitiesBatchToSupabase([
      { urlIframe: 'https://cdn.example.org/v1', qualite: '1080p', statut: 'actif' },
    ]);
    assert.equal(missingRes.columnMissing, true);
    assert.equal(missingRes.synced, 0);

    simulateMissing = false;
    const conn = await storage.testSupabaseConnection();
    assert.equal(conn.qualiteColumnReady, true);

    const okRes = await storage.syncLecteurQualitiesBatchToSupabase([
      { urlIframe: 'https://cdn.example.org/v1', qualite: '1080p', statut: 'actif' },
      { urlIframe: 'https://cdn.example.org/v2', qualite: '1080p', statut: 'actif' },
    ]);
    assert.equal(okRes.columnMissing, false);
    assert.equal(okRes.synced, 2);
    assert.equal(patchUrls.length, 1);
  } finally {
    globalThis.fetch = prevFetch;
    if (prevUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = prevUrl;
    if (prevKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = prevKey;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});



test('getUrlLastmodMap excludes 0-lecteur shells and enforces verifiedAfterIso deploy epoch', () => {
  return withTempStorage((storage) => {
    const emptyUrl = 'https://source.example.test/anime/boruto/boruto-48-vostfr/';
    storage.upsertFilm('Boruto — 48 VOSTFR', null, emptyUrl, '2026-12-04T00:00:00Z');

    const freshUrl = 'https://source.example.test/anime/naruto/naruto-01-vostfr/';
    const freshId = storage.upsertFilm('Naruto — 01 VOSTFR', null, freshUrl, '2026-12-04T11:00:00Z');
    storage.saveLecteurs(freshId, [
      { nom_serveur: 'Serveur 1 · Vidzy', langue: 'VOSTFR', url_iframe: 'https://cdn.example.test/naruto-1', statut: 'actif' },
    ]);

    const allMap = storage.getUrlLastmodMap();
    assert.equal(allMap.has(emptyUrl), false);
    assert.equal(allMap.has(freshUrl), true);

    const futureEpoch = new Date(Date.now() + 60_000).toISOString();
    const afterFutureMap = storage.getUrlLastmodMap(futureEpoch);
    assert.equal(afterFutureMap.has(freshUrl), false);

    const pastEpoch = '2020-01-01T00:00:00.000Z';
    const afterPastMap = storage.getUrlLastmodMap(pastEpoch);
    assert.equal(afterPastMap.has(freshUrl), true);
  });
});

test('listEmptyFilmUrls and purgeEmptyFilmsLocal remove 0-lecteur real films while keeping valid and demo films', () => {
  return withTempStorage((storage) => {
    const orphanRealUrl = 'https://voiranime.example.org/anime/boruto/boruto-49-vostfr/';
    const validRealUrl = 'https://voiranime.example.org/anime/naruto-shippuden/naruto-shippuden-01-vostfr/';
    const orphanDemoUrl = 'https://demo.example.test/anime/demo-empty/';

    storage.upsertFilm('Boruto — 49 VOSTFR', null, orphanRealUrl, null);
    storage.upsertFilm('Demo Empty', null, orphanDemoUrl, null);
    const validId = storage.upsertFilm('Naruto Shippuden — 01 VOSTFR', null, validRealUrl, null);
    storage.saveLecteurs(validId, [
      { nom_serveur: 'Serveur 1 · Vidmoly', langue: 'VOSTFR', url_iframe: 'https://cdn.example.org/ns-1', statut: 'actif' },
    ]);

    assert.deepEqual(storage.listEmptyFilmUrls(true), [orphanRealUrl]);
    const purged = storage.purgeEmptyFilmsLocal(true);
    assert.equal(purged, 1);
    assert.deepEqual(storage.listEmptyFilmUrls(true), []);

    const remainingCatalog = storage.queryCatalogPaginated({ page: 1, pageSize: 50 });
    assert.ok(remainingCatalog.films.some((f) => f.url_source === validRealUrl));
    assert.ok(remainingCatalog.films.some((f) => f.url_source === orphanDemoUrl));
    assert.ok(!remainingCatalog.films.some((f) => f.url_source === orphanRealUrl));
  });
});

test('legacy database without run_quality_check or concurrency migrates seamlessly on startup', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediaindex-legacy-db-'));
  const dbPath = path.join(dir, 'legacy.db');

  try {
    // 1. Simuler une base SQLite Render préexistante avec l'ancien schéma sans run_quality_check ni concurrency
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE films (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        titre TEXT NOT NULL,
        url_source TEXT NOT NULL UNIQUE,
        tmdb_id TEXT,
        date_ajout TEXT NOT NULL
      );

      CREATE TABLE lecteurs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        film_id INTEGER NOT NULL,
        nom_serveur TEXT NOT NULL,
        langue TEXT NOT NULL DEFAULT 'Inconnue',
        url_iframe TEXT NOT NULL,
        statut TEXT NOT NULL DEFAULT 'actif',
        date_verification TEXT NOT NULL,
        UNIQUE (film_id, url_iframe)
      );

      CREATE TABLE autopilot_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        enabled INTEGER NOT NULL DEFAULT 1,
        interval_minutes INTEGER NOT NULL DEFAULT 360,
        run_health_check INTEGER NOT NULL DEFAULT 1,
        engine_mode TEXT NOT NULL DEFAULT 'playwright',
        delay_min_sec REAL NOT NULL DEFAULT 2,
        delay_max_sec REAL NOT NULL DEFAULT 4,
        last_run_at TEXT,
        next_run_at TEXT
      );

      INSERT INTO autopilot_config (id, enabled, interval_minutes, run_health_check, engine_mode, delay_min_sec, delay_max_sec)
      VALUES (1, 1, 360, 1, 'playwright', 2, 4);
    `);
    legacy.close();

    // 2. Ouvrir avec MovieStorage : cela ne doit pas lever l'erreur "table autopilot_config has no column named run_quality_check"
    const storage = new MovieStorage(dbPath);
    const cfg = storage.getAutopilotConfig();

    assert.equal(cfg.enabled, true);
    assert.equal(cfg.run_health_check, true);
    assert.equal(cfg.run_quality_check, true);
    assert.equal(cfg.concurrency, 3);

    // Vérifier que la colonne est bien présente dans la table
    const checkDb = new DatabaseSync(dbPath);
    const cols = (checkDb.prepare('PRAGMA table_info(autopilot_config)').all() as Array<{ name: string }>).map((c) => c.name);
    assert.ok(cols.includes('run_quality_check'));
    assert.ok(cols.includes('concurrency'));
    checkDb.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('MyTV players are always kept active, reactivated if previously marked dead, and queried per existing anime', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediaindex-mytv-test-'));
  const dbPath = path.join(dir, 'test.db');
  const prevUrl = process.env.SUPABASE_URL;
  const prevKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;

  try {
    const storage = new MovieStorage(dbPath);
    const filmId = storage.upsertFilm('Film Test', '100', 'https://source.org/film/film-test/', null, {
      media_type: 'film',
    });
    const anime1Id = storage.upsertFilm('Naruto 001 VOSTFR', null, 'https://source.org/anime/naruto/001/', null, {
      media_type: 'anime',
    });
    const anime2Id = storage.upsertFilm('Bleach 001 VOSTFR', null, 'https://source.org/anime/bleach/001/', null, {
      media_type: 'anime',
    });

    storage.saveLecteurs(filmId, [
      {
        nom_serveur: 'Serveur 1 · Vidzy',
        fournisseur: 'Vidzy',
        langue: 'VF',
        url_iframe: 'https://vidzy.org/e/film1',
        statut: 'actif',
      },
    ]);

    // Anime 1 a déjà Sibnet + un MyTV (passé avec statut 'mort' par erreur -> doit être sauvé 'actif')
    storage.saveLecteurs(anime1Id, [
      {
        nom_serveur: 'Serveur 1 · Sibnet',
        fournisseur: 'Sibnet',
        langue: 'VOSTFR',
        url_iframe: 'https://video.sibnet.ru/shell.php?videoid=1',
        statut: 'actif',
      },
      {
        nom_serveur: 'Serveur 2 · MYTV',
        fournisseur: 'MYTV',
        langue: 'VOSTFR',
        url_iframe: 'https://www.my.tv/embed/ep1',
        statut: 'mort',
      },
    ]);

    // Anime 2 n'a que Sendvid (pas encore de MyTV)
    storage.saveLecteurs(anime2Id, [
      {
        nom_serveur: 'Serveur 1 · Sendvid',
        fournisseur: 'Sendvid',
        langue: 'VOSTFR',
        url_iframe: 'https://sendvid.com/embed/ep2',
        statut: 'actif',
      },
    ]);

    // Simuler une ancienne base avec un MyTV marqué mort directement en SQL
    const rawDb = new DatabaseSync(dbPath);
    rawDb.prepare("UPDATE lecteurs SET statut = 'mort' WHERE url_iframe = ?").run('https://www.my.tv/embed/ep1');
    rawDb.close();

    const statsBefore = storage.getStats();
    assert.equal(statsBefore.mytv_morts, 1);
    assert.equal(statsBefore.mytv_actifs, 0);
    assert.equal(storage.countExistingAnimes(false), 2);
    assert.equal(storage.countExistingAnimes(true), 2);

    const reactivated = storage.reactivateMyTvLecteursLocal();
    assert.equal(reactivated.localReactivated, 1);

    const statsAfterReactivate = storage.getStats();
    assert.equal(statsAfterReactivate.mytv_actifs, 1);
    assert.equal(statsAfterReactivate.mytv_morts, 0);
    assert.equal(statsAfterReactivate.animes_avec_mytv, 1);
    assert.equal(storage.countExistingAnimes(false), 2);
    assert.equal(storage.countExistingAnimes(true), 1);

    const missingAnimes = storage.getExistingAnimesBatch(true, 0, 10);
    assert.equal(missingAnimes.length, 1);
    assert.equal(missingAnimes[0].id, anime2Id);

    // Intégrer uniquement MyTV sur anime2 sans toucher Sendvid
    storage.saveLecteurs(anime2Id, [
      {
        nom_serveur: 'Serveur 3 · MYTV',
        fournisseur: 'MYTV',
        langue: 'VOSTFR',
        url_iframe: 'https://www.my.tv/embed/ep2',
        statut: 'actif',
      },
    ]);

    const catalog = storage.queryCatalog({ mediaType: 'anime' });
    const bleach = catalog.find((f) => f.id === anime2Id);
    assert.ok(bleach);
    assert.equal(bleach.lecteurs.length, 2);
    assert.ok(bleach.lecteurs.some((l) => l.fournisseur === 'Sendvid' && l.statut === 'actif'));
    assert.ok(bleach.lecteurs.some((l) => l.fournisseur === 'MYTV' && l.statut === 'actif'));
    assert.equal(storage.countExistingAnimes(true), 0);

    const autoCfg = storage.getAutopilotConfig();
    assert.equal(autoCfg.mytv_focus_mode, true);
    const updatedCfg = storage.updateAutopilotConfig({ mytv_focus_mode: false });
    assert.equal(updatedCfg.mytv_focus_mode, false);
  } finally {
    if (prevUrl !== undefined) process.env.SUPABASE_URL = prevUrl;
    if (prevKey !== undefined) process.env.SUPABASE_SERVICE_ROLE_KEY = prevKey;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SQL-only sitemap helpers match getUrlLastmodMap parity and support keyset streaming', () => {
  return withTempStorage((storage) => {
    storage.clearAll();

    const upToDateUrl = 'https://source.example.test/anime/a-ok/';
    const staleLastmodUrl = 'https://source.example.test/anime/b-stale/';
    const emptyShellUrl = 'https://source.example.test/anime/c-empty/';
    const unseenUrl = 'https://source.example.test/anime/d-new/';

    const okId = storage.upsertFilm('Anime A', null, upToDateUrl, '2026-12-06T10:00:00Z');
    storage.saveLecteurs(okId, [
      { nom_serveur: 'Serveur 1 · Vidzy', langue: 'VOSTFR', url_iframe: 'https://cdn.example.test/a1', statut: 'actif' },
    ]);

    const staleId = storage.upsertFilm('Anime B', null, staleLastmodUrl, '2026-12-05T10:00:00Z');
    storage.saveLecteurs(staleId, [
      { nom_serveur: 'Serveur 1 · Vidzy', langue: 'VOSTFR', url_iframe: 'https://cdn.example.test/b1', statut: 'actif' },
    ]);

    storage.upsertFilm('Anime C Empty', null, emptyShellUrl, '2026-12-06T10:00:00Z');

    storage.saveDiscoveredSitemap(
      [
        { url: upToDateUrl, lastmod: '2026-12-06T10:00:00Z' },
        { url: staleLastmodUrl, lastmod: '2026-12-07T10:00:00Z' },
        { url: emptyShellUrl, lastmod: '2026-12-06T10:00:00Z' },
        { url: unseenUrl, lastmod: null },
      ],
      3,
      '2026-12-07T01:00:00.000Z',
    );

    const summary = storage.getDiscoveredSitemapSummary();
    assert.equal(summary.totalDiscovered, 4);
    assert.equal(summary.subSitemapsCount, 3);
    assert.equal(summary.lastDiscoveredAt, '2026-12-07T01:00:00.000Z');

    const slice = storage.getDiscoveredSitemapSlice(1, 2);
    assert.deepEqual(
      slice.map((s) => s.url),
      [staleLastmodUrl, emptyShellUrl],
    );

    // Parité avec getUrlLastmodMap sur epoch passé
    const pastEpoch = '2020-01-01T00:00:00.000Z';
    assert.equal(storage.countPendingSitemapUpdates(pastEpoch), 3);

    // Streaming keyset batch (limite 2 -> 2 pages)
    const batch1 = storage.getPendingSitemapBatch(null, 2, false, pastEpoch);
    assert.deepEqual(
      batch1.map((s) => s.url),
      [staleLastmodUrl, emptyShellUrl],
    );
    const batch2 = storage.getPendingSitemapBatch(batch1[batch1.length - 1].url, 2, false, pastEpoch);
    assert.deepEqual(
      batch2.map((s) => s.url),
      [unseenUrl],
    );

    // forceRescan doit retourner toutes les 4 fiches
    const fullBatch = storage.getPendingSitemapBatch(null, 10, true, pastEpoch);
    assert.equal(fullBatch.length, 4);

    // Échantillons preflight
    const samples = storage.getPendingSitemapSamples(false, pastEpoch, 3);
    assert.deepEqual(
      samples.map((s) => s.url),
      [staleLastmodUrl, emptyShellUrl],
    );

    // Avec un epoch futur, même Anime A redevient en attente
    const futureEpoch = new Date(Date.now() + 60_000).toISOString();
    assert.equal(storage.countPendingSitemapUpdates(futureEpoch), 4);
  });
});

test('hydrateFromSupabase skips re-downloading sitemap_entries when local meta and count match', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediaindex-hydrate-skip-'));
  const dbPath = path.join(dir, 'hydrate.db');
  const prevUrl = process.env.SUPABASE_URL;
  const prevKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const prevFetch = globalThis.fetch;

  process.env.SUPABASE_URL = 'https://mock-supabase.example.test';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock-service-role-key';

  const requestedUrls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    requestedUrls.push(url);
    if (url.includes('/rest/v1/sitemap_meta')) {
      return new Response(
        JSON.stringify([{ sub_sitemaps_count: 2, last_discovered_at: '2026-12-07T02:00:00.000Z' }]),
        { status: 200 },
      );
    }
    if (url.includes('/rest/v1/sitemap_entries?select=url&limit=1')) {
      return new Response('[{"url":"https://a.test/1"}]', {
        status: 200,
        headers: { 'content-range': '0-0/2' },
      });
    }
    if (url.includes('/rest/v1/sitemap_entries')) {
      throw new Error('Ne doit pas re-télécharger les lignes sitemap_entries quand le cache correspond');
    }
    return new Response('[]', { status: 200 });
  }) as typeof fetch;

  try {
    const storage = new MovieStorage(dbPath);
    storage.saveDiscoveredSitemap(
      [
        { url: 'https://source.example.test/1/', lastmod: null },
        { url: 'https://source.example.test/2/', lastmod: null },
      ],
      2,
      '2026-12-07T02:00:00.000Z',
    );

    const res = await storage.hydrateFromSupabase();
    assert.equal(res.hydrated, true);
    assert.equal(storage.getDiscoveredSitemapSummary().totalDiscovered, 2);
    assert.ok(requestedUrls.some((u) => u.includes('sitemap_meta')));
    assert.ok(!requestedUrls.some((u) => u.includes('order=url.asc')));
  } finally {
    globalThis.fetch = prevFetch;
    if (prevUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = prevUrl;
    if (prevKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = prevKey;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('getStats invalidates cache immediately on local mutations and hydrateFromSupabase conflict updates', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediaindex-stats-cache-'));
  const dbPath = path.join(dir, 'stats-cache.db');
  const prevUrl = process.env.SUPABASE_URL;
  const prevKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const prevFetch = globalThis.fetch;

  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;

  try {
    const storage = new MovieStorage(dbPath);
    const initialStats = storage.getStats();
    assert.equal(initialStats.total_films, 7);

    const existingId = storage.upsertFilm(
      'Horizons Parallèles (2024)',
      '845210',
      'https://catalog.example.test/film/horizons-paralleles/',
      '2026-12-07T00:00:00Z',
    );
    assert.ok(existingId > 0);
    assert.equal(storage.getStats().total_films, 7);

    const newFilmId = storage.upsertFilm(
      'Nouveau Film Cache Test (2025)',
      '999001',
      'https://source.example.test/film/cache-test/',
      '2026-12-07T00:00:00Z',
    );
    assert.ok(newFilmId > 0);
    assert.equal(storage.getStats().total_films, 8);

    storage.saveLecteurs(newFilmId, [
      {
        nom_serveur: 'LECTEUR myTV · VF',
        fournisseur: 'MyTV',
        langue: 'VF',
        url_iframe: 'https://voembed.net/embed-cachetest1.html',
        statut: 'actif',
      },
    ]);
    assert.equal(storage.getStats().mytv_actifs, 1);

    storage.clearAll();
    assert.equal(storage.getStats().total_films, 0);
    assert.equal(storage.getStats().total_lecteurs, 0);

    process.env.SUPABASE_URL = 'https://mock-supabase.example.test';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock-service-role-key';
    const authedStorage = new MovieStorage(dbPath);
    authedStorage.upsertFilm(
      'Existing Conflict Film',
      '111',
      'https://source.example.test/film/conflict-update/',
      null,
    );
    assert.equal(authedStorage.getStats().total_films, 1);

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/rest/v1/films')) {
        return new Response(
          JSON.stringify([
            {
              id: 500,
              media_type: 'anime',
              titre: 'Existing Conflict Film S01E01',
              titre_serie: 'Existing Conflict Film',
              saison: 1,
              episode: 1,
              code_episode: 'S01E01',
              annee: 2025,
              slug: 'existing-conflict-film-s01e01',
              cle_tri: '3_anime|existing-conflict-film|001|0001|2025',
              tmdb_id: '111',
              url_source: 'https://source.example.test/film/conflict-update/',
              lastmod: '2026-12-07T01:00:00Z',
            },
          ]),
          { status: 200 },
        );
      }
      if (url.includes('/rest/v1/lecteurs')) {
        return new Response(
          JSON.stringify([
            {
              id: 700,
              film_id: 500,
              nom_serveur: 'LECTEUR myTV · VOSTFR',
              fournisseur: 'MyTV',
              langue: 'VOSTFR',
              qualite: '1080p',
              url_iframe: 'https://voembed.net/embed-conflict700.html',
              statut: 'mort',
            },
          ]),
          { status: 200 },
        );
      }
      return new Response('[]', { status: 200 });
    }) as typeof fetch;

    const hydRes = await authedStorage.hydrateFromSupabase();
    assert.equal(hydRes.hydrated, true);
    assert.equal(hydRes.films, 1);
    assert.equal(hydRes.lecteurs, 1);
    const afterStats = authedStorage.getStats();
    assert.equal(afterStats.total_films, 1);
    assert.equal(afterStats.total_animes_episodes, 1);
    assert.equal(afterStats.mytv_actifs, 1);
  } finally {
    globalThis.fetch = prevFetch;
    if (prevUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = prevUrl;
    if (prevKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = prevKey;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


