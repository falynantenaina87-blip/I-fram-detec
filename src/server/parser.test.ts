import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyAndNormalizeMedia,
  detectLanguage,
  diagnosePreflightFailure,
  evaluateDeadLinkResponse,
  extractCandidateStreamUrlsFromHtml,
  extractIframeFromPayload,
  extractMadaraChapterSources,
  extractQualityFromEmbedHtml,
  extractResolveParamsFromUrl,
  extractScriptIframeCandidates,
  extractTmdbIdFromUrl,
  inferQualityFromLabels,
  isContainerIframeUrl,
  isExtractableMediaUrl,
  isIgnoredIframeUrl,
  isMyTvPlayer,
  normalizeBaseUrl,
  normalizeLanguage,
  normalizePlayerInfo,
  normalizeQuality,
  normalizeWorkerConcurrency,
  parseCookiesForOrigin,
  parseMaxQualityFromHlsManifest,
  parseMovieSitemap,
  parseSitemapIndex,
  parseUtcTimestampMs,
  pickBestQuality,
  sanitizeServerCookie,
  sortLecteursDeterministically,
  validatePublicHttpUrl,
} from './parser.ts';

test('parseSitemapIndex keeps film, series, anime, and Madara wp-manga sitemaps while excluding editorial pages', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
    <sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
      <sitemap><loc>https://source.example.test/page-sitemap.xml</loc></sitemap>
      <sitemap><loc>https://source.example.test/category-sitemap.xml</loc></sitemap>
      <sitemap><loc>https://source.example.test/wp-manga-genre-sitemap.xml</loc></sitemap>
      <sitemap><loc>https://source.example.test/movies-sitemap1.xml</loc></sitemap>
      <sitemap><loc>https://source.example.test/series-sitemap1.xml</loc></sitemap>
      <sitemap><loc>https://source.example.test/animes-sitemap1.xml</loc></sitemap>
      <sitemap><loc>https://source.example.test/episodes-sitemap1.xml</loc></sitemap>
      <sitemap><loc>https://source.example.test/wp-manga-sitemap1.xml</loc></sitemap>
    </sitemapindex>`;

  assert.deepEqual(parseSitemapIndex(xml), [
    'https://source.example.test/movies-sitemap1.xml',
    'https://source.example.test/series-sitemap1.xml',
    'https://source.example.test/animes-sitemap1.xml',
    'https://source.example.test/episodes-sitemap1.xml',
  ]);

  const vitrineOnlyXml = `<?xml version="1.0" encoding="UTF-8"?>
    <sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
      <sitemap><loc>https://source.example.test/page-sitemap.xml</loc></sitemap>
      <sitemap><loc>https://source.example.test/wp-manga-sitemap1.xml</loc></sitemap>
      <sitemap><loc>https://source.example.test/wp-manga-genre-sitemap.xml</loc></sitemap>
    </sitemapindex>`;

  assert.deepEqual(parseSitemapIndex(vitrineOnlyXml), [
    'https://source.example.test/wp-manga-sitemap1.xml',
  ]);
});

test('parseSitemapIndex prioritizes wp-manga-chapters-sitemap* over wp-manga-sitemap* vitrines', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
    <sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
      <sitemap><loc>https://voiranime.example.test/wp-manga-sitemap.xml</loc></sitemap>
      <sitemap><loc>https://voiranime.example.test/wp-manga-sitemap2.xml</loc></sitemap>
      <sitemap><loc>https://voiranime.example.test/wp-manga-chapters-sitemap1.xml</loc></sitemap>
      <sitemap><loc>https://voiranime.example.test/wp-manga-chapters-sitemap100.xml</loc></sitemap>
      <sitemap><loc>https://voiranime.example.test/wp-manga-genre-sitemap.xml</loc></sitemap>
    </sitemapindex>`;

  assert.deepEqual(parseSitemapIndex(xml), [
    'https://voiranime.example.test/wp-manga-chapters-sitemap1.xml',
    'https://voiranime.example.test/wp-manga-chapters-sitemap100.xml',
  ]);
});

test('parseSitemapIndex keeps custom fallback media sitemaps and wp-sitemap-posts while excluding taxonomies/pages', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
    <sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
      <sitemap><loc>https://source.example.test/movies-sitemap1.xml</loc></sitemap>
      <sitemap><loc>https://source.example.test/custom-catalog-sitemap.xml</loc></sitemap>
      <sitemap><loc>https://source.example.test/wp-sitemap-posts-post-1.xml</loc></sitemap>
      <sitemap><loc>https://source.example.test/wp-sitemap-posts-page-1.xml</loc></sitemap>
      <sitemap><loc>https://source.example.test/wp-sitemap-taxonomies-category-1.xml</loc></sitemap>
    </sitemapindex>`;

  assert.deepEqual(parseSitemapIndex(xml), [
    'https://source.example.test/movies-sitemap1.xml',
    'https://source.example.test/wp-sitemap-posts-post-1.xml',
    'https://source.example.test/custom-catalog-sitemap.xml',
  ]);
});

test('isExtractableMediaUrl and parseMovieSitemap filter listing/navigation pages while keeping episode and film URLs', () => {
  assert.equal(isExtractableMediaUrl('https://source.example.test/'), false);
  assert.equal(isExtractableMediaUrl('https://source.example.test/movies/'), false);
  assert.equal(isExtractableMediaUrl('https://source.example.test/liste-danimes/'), false);
  assert.equal(isExtractableMediaUrl('https://source.example.test/nouveaux-ajouts/'), false);
  assert.equal(isExtractableMediaUrl('https://source.example.test/anime/one-piece/one-piece-1085-vo/'), true);

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
    <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
      <url><loc>https://source.example.test/</loc></url>
      <url><loc>https://source.example.test/movies/</loc></url>
      <url><loc>https://source.example.test/liste-danimes/</loc></url>
      <url>
        <loc>https://source.example.test/film/film-alpha/</loc>
        <lastmod>2026-11-20T10:15:00+00:00</lastmod>
      </url>
      <url>
        <loc>https://source.example.test/film/film-alpha/</loc>
        <lastmod>2026-11-20T10:15:00+00:00</lastmod>
      </url>
      <url>
        <loc>https://source.example.test/anime/one-piece/one-piece-1085-vo/</loc>
        <lastmod>2026-12-02T17:21:34+00:00</lastmod>
      </url>
    </urlset>`;

  assert.deepEqual(parseMovieSitemap(xml), [
    { url: 'https://source.example.test/film/film-alpha/', lastmod: '2026-11-20T10:15:00+00:00' },
    {
      url: 'https://source.example.test/anime/one-piece/one-piece-1085-vo/',
      lastmod: '2026-12-02T17:21:34+00:00',
    },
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
    cle_tri: '1_film|horizons-paralleles|000|0000|2024',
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
    cle_tri: '2_serie|les-ombres-du-nord|001|0008|2025',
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
    cle_tri: '3_anime|lame-d-ether|001|0003|0000',
  });
});

test('classifyAndNormalizeMedia supports Madara 1000+ episodes, S2 slugs, and VO/VF grouping', () => {
  const ep999 = classifyAndNormalizeMedia({
    rawTitle: 'One Piece - 999 VO',
    url: 'https://source.example.test/anime/one-piece/one-piece-999-vo/',
  });
  const ep1000 = classifyAndNormalizeMedia({
    rawTitle: 'One Piece - 1000 VO',
    url: 'https://source.example.test/anime/one-piece/one-piece-1000-vo/',
  });
  const ep1085 = classifyAndNormalizeMedia({
    rawTitle: 'One Piece',
    url: 'https://source.example.test/anime/one-piece/one-piece-1085-vo/',
    episodeHint: 1085,
  });

  assert.equal(ep999.code_episode, 'S01E999');
  assert.equal(ep1000.code_episode, 'S01E1000');
  assert.equal(ep1085.code_episode, 'S01E1085');
  assert.equal(ep1000.titre, 'One Piece — S01E1000');
  assert.ok(ep999.cle_tri < ep1000.cle_tri);
  assert.ok(ep1000.cle_tri < ep1085.cle_tri);

  const tennisS2 = classifyAndNormalizeMedia({
    rawTitle: 'Shin Tennis no Ouji-sama: U-17 WORLD CUP S2 - 01 VOSTFR',
    url: 'https://source.example.test/anime/the-prince-of-tennis-ii-u-17-world-cup-s2/shin-tennis-no-ouji-sama-u-17-world-cup-s2-01-vostfr/',
  });
  assert.equal(tennisS2.media_type, 'anime');
  assert.equal(tennisS2.saison, 2);
  assert.equal(tennisS2.episode, 1);
  assert.equal(tennisS2.code_episode, 'S02E01');

  const rayearthVf = classifyAndNormalizeMedia({
    rawTitle: 'Magic Knight Rayearth 2026 VF - 06',
    url: 'https://source.example.test/anime/magic-knight-rayearth-2026-vf/magic-knight-rayearth-2026-06-vf/',
  });
  const rayearthVostfr = classifyAndNormalizeMedia({
    rawTitle: 'Magic Knight Rayearth 2026 - 09 VOSTFR',
    url: 'https://source.example.test/anime/magic-knight-rayearth-2026/magic-knight-rayearth-2026-09-vostfr/',
  });
  assert.equal(rayearthVf.code_episode, 'S01E06');
  assert.equal(rayearthVostfr.code_episode, 'S01E09');
  assert.equal(rayearthVf.titre_serie, rayearthVostfr.titre_serie);
  assert.ok(rayearthVf.cle_tri < rayearthVostfr.cle_tri);

  const dirtyOnePiece = classifyAndNormalizeMedia({
    rawTitle: 'Regarder gratuitement One Piece en HD- Voiranime',
    url: 'https://voiranime.example.test/anime/one-piece/one-piece-1111-vostfr/',
  });
  assert.equal(dirtyOnePiece.titre, 'One Piece — S01E1111');
  assert.equal(dirtyOnePiece.titre_serie, 'One Piece');
  assert.equal(dirtyOnePiece.code_episode, 'S01E1111');

  const duplicatedTitle = classifyAndNormalizeMedia({
    rawTitle: 'The Ramparts of Ice 2 - The Ramparts of Ice 2 - 07 VOSTFR - 07 - Voiranime',
    url: 'https://voiranime.example.test/anime/the-ramparts-of-ice-2/the-ramparts-of-ice-2-07-vostfr/',
  });
  assert.equal(duplicatedTitle.titre, 'The Ramparts of Ice 2 — S01E07');
  assert.equal(duplicatedTitle.titre_serie, 'The Ramparts of Ice 2');
  assert.equal(duplicatedTitle.code_episode, 'S01E07');
});

test('normalizePlayerInfo cleans counter digits, Madara host-select options, and inherits fallback VO/VF language', () => {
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

  assert.deepEqual(
    normalizePlayerInfo({
      rawServerLabel: 'Serveur 2',
      rawItemLabel: 'LECTEUR MOON',
      urlIframe: 'https://host5.example.test/e/8l4a2frxbb5c',
      fallbackLang: 'VO',
    }),
    {
      nom_serveur: 'Serveur 2 · MOON',
      fournisseur: 'MOON',
      langue: 'VO',
    },
  );

  assert.deepEqual(
    normalizePlayerInfo({
      rawServerLabel: 'Serveur 1',
      rawItemLabel: 'LECTEUR myTV',
      urlIframe: 'https://embed2-voe.example.test/embed-abc.html',
      fallbackLang: 'VF',
    }),
    {
      nom_serveur: 'Serveur 1 · MyTV',
      fournisseur: 'MyTV',
      langue: 'VF',
    },
  );
});

test('sortLecteursDeterministically orders active before dead, VF before VOSTFR before VO, and Server 1 before Server 2', () => {
  const sorted = sortLecteursDeterministically([
    { statut: 'mort', langue: 'VF', nom_serveur: 'Serveur 1 · Vidzy', url_iframe: 'https://z.test/1' },
    { statut: 'actif', langue: 'VO', nom_serveur: 'Serveur 1 · MyTV', url_iframe: 'https://vo.test/1' },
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
      'actif:VO:Serveur 1 · MyTV',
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

test('detectLanguage & normalizeLanguage recognize VF, TRUEFRENCH, SUBFRENCH, VOSTFR, VO, MULTI, and fallback', () => {
  assert.equal(detectLanguage('Serveur 1 VF Vidzy'), 'VF');
  assert.equal(normalizeLanguage('TRUEFRENCH'), 'VF');
  assert.equal(normalizeLanguage('SUBFRENCH'), 'VOSTFR');
  assert.equal(detectLanguage('Serveur 2 - VOSTFR Vidmoly'), 'VOSTFR');
  assert.equal(detectLanguage('One Piece 1085 VO'), 'VO');
  assert.equal(detectLanguage('Lecteurvideo'), 'Inconnue');
});

test('evaluateDeadLinkResponse detects HTTP 404/410 and expiration strings while deferring 403/429/5xx blocks', () => {
  assert.equal(evaluateDeadLinkResponse(404, '').statut, 'mort');
  assert.equal(evaluateDeadLinkResponse(410, '').statut, 'mort');
  assert.equal(evaluateDeadLinkResponse(503, 'Just a moment...').statut, 'actif');
  assert.equal(evaluateDeadLinkResponse(403, 'Attention Required').statut, 'actif');
  assert.equal(evaluateDeadLinkResponse(429, 'Too Many Requests').statut, 'actif');
  assert.equal(evaluateDeadLinkResponse(200, 'File is no longer available as it expired').statut, 'mort');
  assert.equal(evaluateDeadLinkResponse(200, 'Sorry This video not found!').statut, 'mort');
  assert.equal(evaluateDeadLinkResponse(200, '<html><video src="ok"></video></html>').statut, 'actif');
});

test('extractMadaraChapterSources extracts all embedded thisChapterSources iframe players', () => {
  const html = `
    <html><body>
      <script>
        var thisChapterSources = {
          "LECTEUR myTV": "<iframe src=\\"https://cdn1.example.test/e/abc\\" allowfullscreen></iframe>",
          "LECTEUR MOON": "<iframe src=\\"//cdn2.example.test/e/def\\"></iframe>",
          "LECTEUR VOE": "<iframe data-src=\\"https://voe.example.test/e/ghi\\"></iframe>",
          "TRAILER": "<iframe src=\\"https://www.youtube.com/embed/xyz\\"></iframe>"
        };
      </script>
    </body></html>
  `;
  assert.deepEqual(extractMadaraChapterSources(html), [
    {
      serverLabel: 'Serveur 1',
      itemLabel: 'LECTEUR myTV',
      iframeUrl: 'https://cdn1.example.test/e/abc',
    },
    {
      serverLabel: 'Serveur 2',
      itemLabel: 'LECTEUR MOON',
      iframeUrl: 'https://cdn2.example.test/e/def',
    },
    {
      serverLabel: 'Serveur 3',
      itemLabel: 'LECTEUR VOE',
      iframeUrl: 'https://voe.example.test/e/ghi',
    },
  ]);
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

test('isIgnoredIframeUrl and isContainerIframeUrl filter trailers/trackers and classify iframe URLs accurately', () => {
  assert.equal(isIgnoredIframeUrl('about:blank'), true);
  assert.equal(isIgnoredIframeUrl('https://www.google.com/recaptcha/api2/anchor'), true);
  assert.equal(isIgnoredIframeUrl('https://www.youtube.com/embed/bsNeADDQFD4?enablejsapi=1'), true);
  assert.equal(isIgnoredIframeUrl('https://youtu.be/bsNeADDQFD4'), true);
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

test('normalizeWorkerConcurrency caps playwright to 2 tabs and http to 1..8 workers', () => {
  assert.equal(normalizeWorkerConcurrency(undefined, 'http'), 4);
  assert.equal(normalizeWorkerConcurrency(0, 'http'), 4);
  assert.equal(normalizeWorkerConcurrency(4, 'http'), 4);
  assert.equal(normalizeWorkerConcurrency(6, 'http'), 6);
  assert.equal(normalizeWorkerConcurrency(12, 'http'), 8);
  assert.equal(normalizeWorkerConcurrency(1, 'http'), 1);

  assert.equal(normalizeWorkerConcurrency(undefined, 'playwright'), 2);
  assert.equal(normalizeWorkerConcurrency(4, 'playwright'), 2);
  assert.equal(normalizeWorkerConcurrency(1, 'playwright'), 1);
});

test('extractMadaraChapterSources handles single-quoted JS objects, incremental assignments, and atob embeds', () => {
  const mixedJsHtml = `
    <html><body>
      <script>
        let chapterSources = {
          'LECTEUR ALPHA': '<iframe src="https://cdn-alpha.example.test/e/1"></iframe>',
        };
        thisChapterSources["LECTEUR BETA"] = "<iframe data-litespeed-src=\\"https://cdn-beta.example.test/e/2\\"></iframe>";
      </script>
    </body></html>
  `;
  assert.deepEqual(extractMadaraChapterSources(mixedJsHtml), [
    {
      serverLabel: 'Serveur 1',
      itemLabel: 'LECTEUR ALPHA',
      iframeUrl: 'https://cdn-alpha.example.test/e/1',
    },
    {
      serverLabel: 'Serveur 2',
      itemLabel: 'LECTEUR BETA',
      iframeUrl: 'https://cdn-beta.example.test/e/2',
    },
  ]);

  const b64Iframe = Buffer.from('<iframe src="https://cdn-b64.example.test/e/99"></iframe>', 'utf8').toString('base64');
  const b64Html = `<script>document.write(atob('${b64Iframe}'));</script>`;
  assert.deepEqual(extractMadaraChapterSources(b64Html), [
    {
      serverLabel: 'Serveur 1',
      itemLabel: 'Lecteur JS',
      iframeUrl: 'https://cdn-b64.example.test/e/99',
    },
  ]);
});

test('extractIframeFromPayload normalizes escaped slashes and supports data-litespeed-src and embed', () => {
  assert.equal(
    extractIframeFromPayload('<iframe src="https:\\/\\/cdn.example.test\\/e\\/escaped"><\\/iframe>'),
    'https://cdn.example.test/e/escaped',
  );
  assert.equal(
    extractIframeFromPayload('<iframe data-litespeed-src="//cdn.example.test/e/lazy"></iframe>'),
    'https://cdn.example.test/e/lazy',
  );
  assert.equal(
    extractIframeFromPayload('<embed src="https://cdn.example.test/e/flash" />'),
    'https://cdn.example.test/e/flash',
  );
});

test('parseUtcTimestampMs parses both space-separated UTC and ISO-8601 TIMESTAMPTZ strings accurately', () => {
  const spaceUtc = parseUtcTimestampMs('2026-12-04 10:59:00');
  const isoUtc = parseUtcTimestampMs('2026-12-04T10:59:00.000Z');
  const tzOffset = parseUtcTimestampMs('2026-12-04T11:59:00+01:00');
  assert.ok(spaceUtc !== null && isoUtc !== null && tzOffset !== null);
  assert.equal(spaceUtc, isoUtc);
  assert.equal(tzOffset, isoUtc);
  assert.equal(parseUtcTimestampMs(''), null);
  assert.equal(parseUtcTimestampMs(null), null);
});

test('classifyAndNormalizeMedia strips trailing space-separated episode numbers like Naruto 001 VOSTFR', () => {
  const narutoEp = classifyAndNormalizeMedia({
    rawTitle: 'Naruto 001 VOSTFR',
    url: 'https://voiranime.example.test/anime/naruto/naruto-001-vostfr/',
  });
  assert.equal(narutoEp.media_type, 'anime');
  assert.equal(narutoEp.titre_serie, 'Naruto');
  assert.equal(narutoEp.code_episode, 'S01E01');
  assert.equal(narutoEp.titre, 'Naruto — S01E01');

  const shortEpSlug = classifyAndNormalizeMedia({
    rawTitle: 'Naruto',
    url: 'https://voiranime.example.test/anime/naruto/005-vostfr/',
  });
  assert.equal(shortEpSlug.media_type, 'anime');
  assert.equal(shortEpSlug.code_episode, 'S01E05');

  const dupSlug = classifyAndNormalizeMedia({
    rawTitle: 'Naruto Shippuden',
    url: 'https://voiranime.example.test/anime/naruto-shippuden/naruto-shippuden-175-vf-2/',
  });
  assert.equal(dupSlug.media_type, 'anime');
  assert.equal(dupSlug.code_episode, 'S01E175');

  const pureNumSlug = classifyAndNormalizeMedia({
    rawTitle: 'One Piece',
    url: 'https://voiranime.example.test/anime/one-piece/1085/',
  });
  assert.equal(pureNumSlug.media_type, 'anime');
  assert.equal(pureNumSlug.code_episode, 'S01E1085');
});

test('extractMadaraChapterSources handles objects without semicolons and extractScriptIframeCandidates finds inline script iframes', () => {
  const noSemiHtml = `
    <script>
      var thisChapterSources = {
        "LECTEUR 1": "<iframe src=\\"https://cdn1.example.test/e/nosemi?p={1}\\"></iframe>"
      }
      var nextThing = 42;
    </script>
  `;
  assert.deepEqual(extractMadaraChapterSources(noSemiHtml), [
    {
      serverLabel: 'Serveur 1',
      itemLabel: 'LECTEUR 1',
      iframeUrl: 'https://cdn1.example.test/e/nosemi?p={1}',
    },
  ]);

  const customScriptHtml = `
    <script>
      const myPlayers = ["<iframe data-src=\\"https:\\/\\/cdn2.example.test\\/e\\/custom1\\"></iframe>"];
    </script>
  `;
  assert.deepEqual(extractScriptIframeCandidates(customScriptHtml), [
    'https://cdn2.example.test/e/custom1',
  ]);
});

test('normalizeQuality, inferQualityFromLabels, and pickBestQuality resolve labels cleanly without matching random IDs', () => {
  assert.equal(normalizeQuality('FHD1'), '1080p');
  assert.equal(normalizeQuality('Full HD 1080p'), '1080p');
  assert.equal(normalizeQuality('4K UHD 2160p'), '4K');
  assert.equal(normalizeQuality('HDReady 720p'), '720p');
  assert.equal(normalizeQuality('HDCam'), 'CAM');

  assert.equal(
    inferQualityFromLabels({
      nomServeur: 'Serveur 6 · FHD1',
      fournisseur: 'FHD1',
      urlIframe: 'https://cdn.example.test/e/8l4a2fr1080xb',
    }),
    '1080p',
  );
  assert.equal(
    inferQualityFromLabels({
      nomServeur: 'Serveur 2 · MOON',
      fournisseur: 'MOON',
      urlIframe: 'https://host.example.test/e/7209981abc',
    }),
    'Inconnue',
  );
  assert.equal(pickBestQuality(['720p', '1080p', 'Inconnue']), '1080p');
});

test('parseMaxQualityFromHlsManifest, extractQualityFromEmbedHtml, and extractCandidateStreamUrlsFromHtml detect stream resolution safely', () => {
  const masterM3u8 = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=854x480
480p/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2400000,RESOLUTION=1280x720
720p/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=4800000,RESOLUTION=1920x1080
1080p/index.m3u8`;
  assert.equal(parseMaxQualityFromHlsManifest(masterM3u8), '1080p');

  const embedHtml = `
    <script>
      player.setup({
        sources: [{ file: "https:\\/\\/cdn.example.test\\/hls\\/master.m3u8?t=1", label: "720p" }, { file: "http://127.0.0.1/private.m3u8" }]
      });
    </script>
  `;
  assert.equal(extractQualityFromEmbedHtml(embedHtml), '720p');
  assert.deepEqual(
    extractCandidateStreamUrlsFromHtml(embedHtml, 'https://embed.example.test/e/1'),
    ['https://cdn.example.test/hls/master.m3u8?t=1'],
  );
});

test('sortLecteursDeterministically prioritizes higher video quality within same status and language', () => {
  const sorted = sortLecteursDeterministically([
    { statut: 'actif', langue: 'VF', qualite: '720p', nom_serveur: 'Serveur 1 · MOON', url_iframe: 'https://m.test/1' },
    { statut: 'actif', langue: 'VF', qualite: '1080p', nom_serveur: 'Serveur 6 · FHD1', url_iframe: 'https://f.test/1' },
    { statut: 'actif', langue: 'VF', qualite: 'Inconnue', nom_serveur: 'Serveur 2 · VOE', url_iframe: 'https://v.test/1' },
  ]);
  assert.deepEqual(
    sorted.map((s) => s.qualite),
    ['1080p', '720p', 'Inconnue'],
  );
});

test('isMyTvPlayer detects MyTV across URLs, provider names, server labels, and raw labels without false positives', () => {
  assert.equal(isMyTvPlayer({ urlIframe: 'https://www.my.tv/embed/12345' }), true);
  assert.equal(isMyTvPlayer({ urlIframe: 'https://play.mytv.example/e/abc' }), true);
  assert.equal(
    isMyTvPlayer({
      urlIframe: 'https://cdn.example.test/e/xyz',
      fournisseur: 'Mytv',
      nomServeur: 'Serveur 3 · Mytv',
    }),
    true,
  );
  assert.equal(
    isMyTvPlayer({
      urlIframe: 'https://cdn.example.test/e/xyz',
      rawLabel: 'LECTEUR MY TV',
    }),
    true,
  );
  assert.equal(isMyTvPlayer({ urlIframe: 'https://voembed.net/embed-6o5hij4v8te1.html' }), true);
  assert.equal(
    normalizePlayerInfo({
      rawServerLabel: 'Serveur 1',
      urlIframe: 'https://voembed.net/embed-6o5hij4v8te1.html',
    }).fournisseur,
    'MyTV',
  );
  assert.equal(
    isMyTvPlayer({
      urlIframe: 'https://vidzy.org/embed-123.html',
      fournisseur: 'Vidzy',
      nomServeur: 'Serveur 1 · Vidzy',
    }),
    false,
  );
});

