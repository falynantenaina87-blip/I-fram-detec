import test from 'node:test';
import assert from 'node:assert/strict';
import {
  detectLanguage,
  evaluateDeadLinkResponse,
  extractIframeFromPayload,
  extractTmdbIdFromUrl,
  isContainerIframeUrl,
  isIgnoredIframeUrl,
  normalizeBaseUrl,
  parseCookiesForOrigin,
  parseMovieSitemap,
  parseSitemapIndex,
  sanitizeServerCookie,
  validatePublicHttpUrl,
} from './parser.ts';

test('parseSitemapIndex keeps only movies-sitemap URLs', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
    <sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
      <sitemap><loc>https://source.example.test/page-sitemap.xml</loc></sitemap>
      <sitemap><loc>https://source.example.test/movies-sitemap1.xml</loc></sitemap>
      <sitemap><loc>https://source.example.test/movies-sitemap2.xml</loc></sitemap>
    </sitemapindex>`;

  assert.deepEqual(parseSitemapIndex(xml), [
    'https://source.example.test/movies-sitemap1.xml',
    'https://source.example.test/movies-sitemap2.xml',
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

test('extractTmdbIdFromUrl reads tmdb query parameter', () => {
  assert.equal(
    extractTmdbIdFromUrl('https://source.example.test/wp-json/coflix/v1/resolve?tmdb=99861&type=movie&year=2015'),
    '99861',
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

test('detectLanguage recognizes VF, VOSTFR, MULTI, and fallback', () => {
  assert.equal(detectLanguage('Serveur 1 VF Vidzy'), 'VF');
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
