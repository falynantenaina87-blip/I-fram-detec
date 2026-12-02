import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyAndNormalizeMedia,
  detectLanguage,
  diagnosePreflightFailure,
  evaluateDeadLinkResponse,
  extractIframeFromPayload,
  extractResolveParamsFromUrl,
  extractTmdbIdFromUrl,
  isContainerIframeUrl,
  isIgnoredIframeUrl,
  normalizeBaseUrl,
  normalizeLanguage,
  normalizePlayerInfo,
  parseCookiesForOrigin,
  parseMovieSitemap,
  parseSitemapIndex,
  sanitizeServerCookie,
  sortLecteursDeterministically,
  validatePublicHttpUrl,
} from './parser.ts';

test('parseSitemapIndex keeps film, series, anime, and episode sitemaps while excluding editorial pages', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
    <sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
      <sitemap><loc>https://source.example.test/page-sitemap.xml</loc></sitemap>
      <sitemap><loc>https://source.example.test/category-sitemap.xml</loc></sitemap>
      <sitemap><loc>https://source.example.test/movies-sitemap1.xml</loc></sitemap>
      <sitemap><loc>https://source.example.test/series-sitemap1.xml</loc></sitemap>
      <sitemap><loc>https://source.example.test/animes-sitemap1.xml</loc></sitemap>
      <sitemap><loc>https://source.example.test/episodes-sitemap1.xml</loc></sitemap>
    </sitemapindex>`;

  assert.deepEqual(parseSitemapIndex(xml), [
    'https://source.example.test/movies-sitemap1.xml',
    'https://source.example.test/series-sitemap1.xml',
    'https://source.example.test/animes-sitemap1.xml',
    'https://source.example.test/episodes-sitemap1.xml',
  ]);
});

test('parseMovieSitemap extracts loc and lastmod and deduplicates', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
    <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
      <url>
        <loc>https://source.example.test/film/film-alpha/</loc>
        <lastmod>2026-11-20T10:15:00+00:00</lastmod>
      </url>
      <url>
        <loc>https://source.example.test/film/film-alpha/</loc>
        <lastmod>2026-11-20T10:15:00+00:00</lastmod>
      </url>
      <url>
        <loc>https://source.example.test/film/film-beta/</loc>
      </url>
    </urlset>`;

  assert.deepEqual(parseMovieSitemap(xml), [
    { url: 'https://source.example.test/film/film-alpha/', lastmod: '2026-11-20T10:15:00+00:00' },
    { url: 'https://source.example.test/film/film-beta/', lastmod: null },
  ]);
});

test('classifyAndNormalizeMedia normalizes films, series episodes, and animes into invariant schema', () => {
  const film = classifyAndNormalizeMedia({
    rawTitle: 'Regarder Horizons Parallèles (2024) [VF] | Coflix',
    url: 'https://source.example.test/film/horizons-paralleles/',
  });
  assert.deepEqual(film, {
    media_type: 'film',
    titre: 'Horizons Parallèles',
    titre_serie: null,
    saison: null,
    episode: null,
    code_episode: null,
    annee: 2024,
    slug: 'horizons-paralleles-2024',
    cle_tri: '1_film|horizons-paralleles|000|000|2024',
  });

  const serie1 = classifyAndNormalizeMedia({
    rawTitle: 'Les Ombres du Nord - 1x8 [VOSTFR] - Streaming VF',
    url: 'https://source.example.test/series/les-ombres-du-nord-s1e8/',
    yearHint: 2025,
  });
  assert.deepEqual(serie1, {
    media_type: 'serie',
    titre: 'Les Ombres du Nord — S01E08',
    titre_serie: 'Les Ombres du Nord',
    saison: 1,
    episode: 8,
    code_episode: 'S01E08',
    annee: 2025,
    slug: 'les-ombres-du-nord-s01e08',
    cle_tri: '2_serie|les-ombres-du-nord|001|008|2025',
  });

  const serie2 = classifyAndNormalizeMedia({
    rawTitle: 'Les Ombres du Nord Saison 2 Episode 10',
    url: 'https://source.example.test/episode/les-ombres-du-nord-saison-2-episode-10/',
  });
  assert.equal(serie2.media_type, 'serie');
  assert.equal(serie2.code_episode, 'S02E10');
  assert.ok(serie1.cle_tri < serie2.cle_tri);

  const anime = classifyAndNormalizeMedia({
    rawTitle: 'Lame d’Éther S01 · Ép. 3 (VOSTFR)',
    url: 'https://source.example.test/animes/lame-dether-s01e03/',
  });
  assert.deepEqual(anime, {
    media_type: 'anime',
    titre: 'Lame d’Éther — S01E03',
    titre_serie: 'Lame d’Éther',
    saison: 1,
    episode: 3,
    code_episode: 'S01E03',
    annee: null,
    slug: 'lame-d-ether-s01e03',
    cle_tri: '3_anime|lame-d-ether|001|003|0000',
  });
});

test('normalizePlayerInfo cleans counter digits and formats server and provider consistently', () => {
  assert.deepEqual(
    normalizePlayerInfo({
      rawServerLabel: 'Serveur 1 3',
      rawItemLabel: 'Vidzy Direct VF',
      urlIframe: 'https://cdn1.vidzy.example.test/embed/abc',
    }),
    {
      nom_serveur: 'Serveur 1 · Vidzy',
      fournisseur: 'Vidzy',
      langue: 'VF',
    },
  );

  assert.deepEqual(
    normalizePlayerInfo({
      rawServerLabel: 'Lecteur 2',
      rawItemLabel: 'SUBFRENCH',
      urlIframe: 'https://player.vidmoly.example.test/e/xyz',
    }),
    {
      nom_serveur: 'Serveur 2 · Vidmoly',
      fournisseur: 'Vidmoly',
      langue: 'VOSTFR',
    },
  );
});

test('sortLecteursDeterministically orders active before dead, VF before VOSTFR, and Server 1 before Server 2', () => {
  const sorted = sortLecteursDeterministically([
    { statut: 'mort', langue: 'VF', nom_serveur: 'Serveur 1 · Vidzy', url_iframe: 'https://z.test/1' },
    { statut: 'actif', langue: 'VOSTFR', nom_serveur: 'Serveur 1 · Vidmoly', url_iframe: 'https://b.test/1' },
    { statut: 'actif', langue: 'VF', nom_serveur: 'Serveur 10 · Uqload', url_iframe: 'https://c.test/1' },
    { statut: 'actif', langue: 'VF', nom_serveur: 'Serveur 2 · Vidzy', url_iframe: 'https://a.test/1' },
  ]);

  assert.deepEqual(
    sorted.map((s) => `${s.statut}:${s.langue}:${s.nom_serveur}`),
    [
      'actif:VF:Serveur 2 · Vidzy',
      'actif:VF:Serveur 10 · Uqload',
      'actif:VOSTFR:Serveur 1 · Vidmoly',
      'mort:VF:Serveur 1 · Vidzy',
    ],
  );
});

test('extractTmdbIdFromUrl and extractResolveParamsFromUrl read query parameters', () => {
  assert.equal(
    extractTmdbIdFromUrl('https://source.example.test/wp-json/coflix/v1/resolve?tmdb=99861&type=movie&year=2015'),
    '99861',
  );
  assert.deepEqual(
    extractResolveParamsFromUrl('https://source.example.test/wp-json/coflix/v1/resolve?tmdb=99861&type=tv&year=2024'),
    { tmdbId: '99861', mediaHint: 'serie', year: 2024 },
  );
  assert.equal(extractTmdbIdFromUrl('https://source.example.test/wp-json/coflix/v1/play?k=abc&i=2'), null);
});

test('extractIframeFromPayload handles JSON objects, nested HTML iframes, and protocol-relative URLs', () => {
  assert.equal(
    extractIframeFromPayload({ status: 'ok', url: '//cdn.example.test/embed-123.html' }),
    'https://cdn.example.test/embed-123.html',
  );
  assert.equal(
    extractIframeFromPayload({ html: '<iframe src="https://player.example.test/e/xyz" allowfullscreen></iframe>' }),
    'https://player.example.test/e/xyz',
  );
});

test('detectLanguage & normalizeLanguage recognize VF, TRUEFRENCH, SUBFRENCH, VOSTFR, MULTI, and fallback', () => {
  assert.equal(detectLanguage('Serveur 1 VF Vidzy'), 'VF');
  assert.equal(normalizeLanguage('TRUEFRENCH'), 'VF');
  assert.equal(normalizeLanguage('SUBFRENCH'), 'VOSTFR');
  assert.equal(detectLanguage('Serveur 2 - VOSTFR Vidmoly'), 'VOSTFR');
  assert.equal(detectLanguage('Lecteurvideo'), 'Inconnue');
});

test('evaluateDeadLinkResponse detects HTTP 404/410 and expiration strings', () => {
  assert.equal(evaluateDeadLinkResponse(404, '').statut, 'mort');
  assert.equal(evaluateDeadLinkResponse(410, '').statut, 'mort');
  assert.equal(evaluateDeadLinkResponse(200, 'File is no longer available as it expired').statut, 'mort');
  assert.equal(evaluateDeadLinkResponse(200, 'Sorry This video not found!').statut, 'mort');
  assert.equal(evaluateDeadLinkResponse(200, '<html><video src="ok"></video></html>').statut, 'actif');
});

test('validatePublicHttpUrl blocks private/loopback URLs and enforces optional host', () => {
  assert.throws(() => validatePublicHttpUrl('http://127.0.0.1:3000/test'));
  assert.throws(() => validatePublicHttpUrl('http://169.254.169.254/latest/meta-data'));
  assert.throws(() => validatePublicHttpUrl('javascript:alert(1)'));
  assert.throws(() => validatePublicHttpUrl('https://other.example.test/film/a', 'source.example.test'));
  assert.equal(
    validatePublicHttpUrl('https://source.example.test/film/a', 'source.example.test'),
    'https://source.example.test/film/a',
  );
});

test('normalizeBaseUrl and sanitizeServerCookie strip slashes and newlines', () => {
  assert.equal(normalizeBaseUrl('source.example.test/'), 'https://source.example.test');
  assert.equal(sanitizeServerCookie('session=abc123\r\nEvil-Header: 1'), 'session=abc123Evil-Header: 1');
  assert.equal(sanitizeServerCookie('   '), null);
});

test('parseCookiesForOrigin supports header strings, Cookie: prefix, and JSON arrays', () => {
  assert.deepEqual(
    parseCookiesForOrigin('Cookie: cf_clearance=xyz; wp_session=123=456', 'https://source.example.test/film/1'),
    [
      { name: 'cf_clearance', value: 'xyz', url: 'https://source.example.test' },
      { name: 'wp_session', value: '123=456', url: 'https://source.example.test' },
    ],
  );
  assert.deepEqual(
    parseCookiesForOrigin('[{"name":"sid","value":"abc"}]', 'source.example.test'),
    [{ name: 'sid', value: 'abc', url: 'https://source.example.test' }],
  );
});

test('isIgnoredIframeUrl and isContainerIframeUrl classify iframe URLs accurately', () => {
  assert.equal(isIgnoredIframeUrl('about:blank'), true);
  assert.equal(isIgnoredIframeUrl('https://www.google.com/recaptcha/api2/anchor'), true);
  assert.equal(isIgnoredIframeUrl('https://player.example.test/e/abc123'), false);
  assert.equal(isContainerIframeUrl('https://host5.example.test/embed.php?id=123'), true);
  assert.equal(isContainerIframeUrl('https://player.example.test/e/abc123'), false);
});

test('diagnosePreflightFailure maps HTTP 403, 0 players, timeouts, and Supabase errors to actionable hints', () => {
  const cf = diagnosePreflightFailure({ errorMessage: 'HTTP 403 lors du chargement de la fiche' });
  assert.equal(cf.code, 'CLOUDFLARE_OR_FORBIDDEN');
  assert.ok(cf.actionHint.includes('SOURCE_COOKIE'));

  const empty = diagnosePreflightFailure({ playersCount: 0, url: 'https://source.example.test/film/a' });
  assert.equal(empty.code, 'NO_PLAYERS_FOUND');
  assert.ok(empty.actionHint.includes('Playwright'));

  const supa = diagnosePreflightFailure({
    playersCount: 3,
    supabaseError: 'Supabase films HTTP 404 relation public.films does not exist',
  });
  assert.equal(supa.code, 'SUPABASE_SYNC_ERROR');
  assert.ok(supa.actionHint.includes('supabase_schema.sql'));

  const net = diagnosePreflightFailure({ errorMessage: 'fetch failed ECONNREFUSED' });
  assert.equal(net.code, 'TIMEOUT_OR_NETWORK');
});
