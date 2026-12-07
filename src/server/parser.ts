import * as cheerio from 'cheerio';

export type MediaType = 'film' | 'serie' | 'anime';

export interface SitemapEntry {
  url: string;
  lastmod: string | null;
}

export interface DeadLinkResult {
  statut: 'actif' | 'mort';
  detail: string;
}

export interface NormalizedMediaMetadata {
  media_type: MediaType;
  titre: string;
  titre_serie: string | null;
  saison: number | null;
  episode: number | null;
  code_episode: string | null;
  annee: number | null;
  slug: string;
  cle_tri: string;
}

export interface NormalizedPlayerInfo {
  nom_serveur: string;
  fournisseur: string;
  langue: string;
}

export interface PreflightDiagnosis {
  code:
    | 'MISSING_SOURCE'
    | 'CLOUDFLARE_OR_FORBIDDEN'
    | 'NOT_FOUND'
    | 'TIMEOUT_OR_NETWORK'
    | 'NO_PLAYERS_FOUND'
    | 'SUPABASE_SYNC_ERROR'
    | 'CHROMIUM_MISSING'
    | 'UNKNOWN_ERROR';
  title: string;
  message: string;
  actionHint: string;
}

export function diagnosePreflightFailure(params: {
  errorMessage?: string;
  playersCount?: number;
  supabaseError?: string;
  url?: string;
}): PreflightDiagnosis {
  const err = (params.errorMessage || '').toLowerCase();
  const supa = (params.supabaseError || '').trim();

  if (supa) {
    return {
      code: 'SUPABASE_SYNC_ERROR',
      title: 'Test bloqué : erreur d’écriture Supabase',
      message: `Le test a extrait les lecteurs mais Supabase a refusé la sauvegarde (${supa}).`,
      actionHint:
        'Exécutez le script supabase_schema.sql dans le SQL Editor de Supabase et vérifiez SUPABASE_URL et SUPABASE_SERVICE_ROLE_KEY.',
    };
  }

  if (err.includes('source_base_url') || err.includes('url source vide')) {
    return {
      code: 'MISSING_SOURCE',
      title: 'Autopilote en attente : SOURCE_BASE_URL manquante',
      message: 'Aucune URL de site source n’est définie sur le serveur.',
      actionHint:
        'Ajoutez la variable d’environnement SOURCE_BASE_URL (ex : https://votre-source.com) dans Render puis relancez le cycle.',
    };
  }

  if (err.includes('chromium') || err.includes('binaire')) {
    return {
      code: 'CHROMIUM_MISSING',
      title: 'Test bloqué : navigateur Chromium introuvable',
      message: params.errorMessage || 'Le moteur Playwright n’a pas trouvé Chromium.',
      actionHint:
        'Vérifiez la commande de build Render (npx playwright-core install chromium) ou basculez le moteur sur HTTP / API Rapide.',
    };
  }

  if (
    err.includes('403') ||
    err.includes('503') ||
    err.includes('cloudflare') ||
    err.includes('turnstile') ||
    err.includes('attention required') ||
    err.includes('just a moment') ||
    err.includes('401')
  ) {
    return {
      code: 'CLOUDFLARE_OR_FORBIDDEN',
      title: 'Test bloqué : protection anti-bot / session expirée (HTTP 403/503)',
      message:
        'Le site source a bloqué la requête du robot (pare-feu Cloudflare ou cookie expiré). L’extraction du reste du catalogue est mise en pause.',
      actionHint:
        'Ouvrez le site source dans votre navigateur, résolvez le captcha éventuel, copiez les cookies frais (cf_clearance + session) dans SOURCE_COOKIE sur Render, puis relancez.',
    };
  }

  if (err.includes('404') || err.includes('410')) {
    return {
      code: 'NOT_FOUND',
      title: 'Test bloqué : fiche ou sitemap introuvable (HTTP 404/410)',
      message: `L’URL testée (${params.url || 'cible'}) a renvoyé une erreur 404/410.`,
      actionHint:
        'Relancez le Robot Sitemap XML pour rafraîchir la liste des URLs valides et vérifiez SOURCE_BASE_URL.',
    };
  }

  if (
    err.includes('timeout') ||
    err.includes('timed out') ||
    err.includes('econnrefused') ||
    err.includes('enotfound') ||
    err.includes('fetch failed') ||
    err.includes('network') ||
    err.includes('abort')
  ) {
    return {
      code: 'TIMEOUT_OR_NETWORK',
      title: 'Test bloqué : site source injoignable ou délai dépassé',
      message: params.errorMessage || 'La connexion au site source a expiré.',
      actionHint:
        'Vérifiez que SOURCE_BASE_URL est toujours valide (domaine non expiré/changé) et accessible depuis le serveur Render.',
    };
  }

  if ((params.playersCount ?? 0) === 0 && !err) {
    return {
      code: 'NO_PLAYERS_FOUND',
      title: 'Test bloqué : 0 lecteur détecté sur la fiche test',
      message: `La fiche (${params.url || 'cible'}) s’est chargée mais aucun lien iframe n’a pu être extrait. L’extraction en lot est annulée par sécurité.`,
      actionHint:
        'Vérifiez que le moteur est réglé sur Playwright Hybride, renouvelez SOURCE_COOKIE si les lecteurs sont masqués aux visiteurs non connectés, ou testez l’URL manuellement.',
    };
  }

  return {
    code: 'UNKNOWN_ERROR',
    title: 'Test bloqué : erreur imprévue lors du test initial',
    message: params.errorMessage || 'Le test automatique sur la première fiche a échoué.',
    actionHint:
      'Consultez le journal en direct ci-dessous et vérifiez SOURCE_BASE_URL, SOURCE_COOKIE et l’état du site source.',
  };
}

const DEAD_SIGNATURES = [
  'file is no longer available',
  'expired or has been delete',
  'sorry this video not found',
  'video not found',
  'video has been removed',
  'this file was deleted',
  'file not found',
];

const LANG_REGEX = /\b(VOSTFR|SUBFRENCH|VOST|TRUEFRENCH|FRENCH|VFQ|VFF|VF|MULTI|VO)\b/i;

const EPISODE_CHAPTER_SITEMAP_TOKENS = [
  'wp-manga-chapters-sitemap',
  'wp-manga-chapters',
  'chapters-sitemap',
  'chapter-sitemap',
  'episodes-sitemap',
  'episode-sitemap',
];

const SITEMAP_ALLOW_TOKENS = [
  ...EPISODE_CHAPTER_SITEMAP_TOKENS,
  'movies-sitemap',
  'movie-sitemap',
  'films-sitemap',
  'film-sitemap',
  'series-sitemap',
  'serie-sitemap',
  'shows-sitemap',
  'tv-sitemap',
  'animes-sitemap',
  'anime-sitemap',
  'dramas-sitemap',
  'drama-sitemap',
  'videos-sitemap',
  'video-sitemap',
  'vod-sitemap',
  'wp-sitemap-posts',
  'post-sitemap',
  'posts-sitemap',
];

const SERIES_VITRINE_SITEMAP_TOKENS = ['wp-manga-sitemap', 'manga-sitemap'];

const SITEMAP_DENY_TOKENS = [
  'page-sitemap',
  'wp-sitemap-posts-page',
  'wp-sitemap-taxonomies',
  'category-sitemap',
  'post_tag-sitemap',
  'tag-sitemap',
  'author-sitemap',
  'genre-sitemap',
  'actor-sitemap',
  'director-sitemap',
  'wp-manga-genre',
  'wp-manga-tag',
  'wp-manga-author',
  'wp-manga-artist',
  'wp-manga-release',
  'wp-taxonomy',
  'wp-users',
];

const NON_MEDIA_PATH_SLUGS = new Set([
  '',
  'movies',
  'movie',
  'films',
  'film',
  'series',
  'serie',
  'animes',
  'anime',
  'episodes',
  'episode',
  'liste-danimes',
  'nouveaux-ajouts',
  'prochainement',
  'contact',
  'dmca',
  'accueil',
]);

export function isExtractableMediaUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const segments = parsed.pathname
      .toLowerCase()
      .split('/')
      .filter(Boolean);
    if (segments.length === 0) return false;
    if (segments.length === 1 && NON_MEDIA_PATH_SLUGS.has(segments[0])) {
      return false;
    }
    const first = segments[0];
    if (
      first === 'category' ||
      first === 'genre' ||
      first === 'tag' ||
      first === 'author' ||
      first === 'page' ||
      first === 'wp-content' ||
      first === 'wp-admin' ||
      first === 'wp-json' ||
      first === 'liste-danimes' ||
      first === 'nouveaux-ajouts' ||
      first === 'prochainement'
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function normalizeBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!trimmed) {
    throw new Error('URL source vide');
  }
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  const parsed = new URL(withScheme);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Protocole non autorisé (http/https uniquement)');
  }
  return `${parsed.protocol}//${parsed.host}`;
}

export function isPrivateOrReservedHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }

  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const [a, b] = [Number(ipv4Match[1]), Number(ipv4Match[2])];
    if (a === 10) return true;
    if (a === 127) return true;
    if (a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
  }

  if (host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80:')) {
    return true;
  }

  return false;
}

export function validatePublicHttpUrl(rawUrl: string, requiredHost?: string | null): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('URL vide');
  }
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Seuls les schémas http:// et https:// sont autorisés');
  }
  if (isPrivateOrReservedHostname(parsed.hostname)) {
    throw new Error('Adresse interne ou locale refusée');
  }
  if (requiredHost) {
    const normalizedExpected = requiredHost.toLowerCase();
    const normalizedActual = parsed.host.toLowerCase();
    if (normalizedActual !== normalizedExpected) {
      throw new Error(`Hôte non autorisé : attendu ${normalizedExpected}`);
    }
  }
  return parsed.toString();
}

export function sanitizeServerCookie(rawCookie: string | undefined): string | null {
  if (!rawCookie) return null;
  const cleaned = rawCookie.replace(/[\r\n]/g, '').trim();
  return cleaned.length > 0 ? cleaned : null;
}

function decodeXmlText(raw: string): string {
  return (raw || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gi, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .trim();
}

export function parseSitemapIndex(xmlText: string): string[] {
  const preferred: string[] = [];
  const vitrines: string[] = [];
  const fallback: string[] = [];
  const seen = new Set<string>();

  const sitemapBlockRegex = /<(?:[a-z0-9_-]+:)?sitemap\b[^>]*>([\s\S]*?)<\/(?:[a-z0-9_-]+:)?sitemap>/gi;
  const locRegex = /<(?:[a-z0-9_-]+:)?loc\b[^>]*>([\s\S]*?)<\/(?:[a-z0-9_-]+:)?loc>/i;

  let match: RegExpExecArray | null;
  while ((match = sitemapBlockRegex.exec(xmlText)) !== null) {
    const locMatch = locRegex.exec(match[1]);
    if (!locMatch) continue;
    const loc = decodeXmlText(locMatch[1]);
    if (!loc || seen.has(loc)) continue;
    seen.add(loc);
    const lower = loc.toLowerCase();
    if (SITEMAP_DENY_TOKENS.some((deny) => lower.includes(deny))) continue;
    if (SITEMAP_ALLOW_TOKENS.some((allow) => lower.includes(allow))) {
      preferred.push(loc);
    } else if (SERIES_VITRINE_SITEMAP_TOKENS.some((v) => lower.includes(v))) {
      vitrines.push(loc);
    } else {
      fallback.push(loc);
    }
  }

  if (preferred.length > 0) return [...preferred, ...fallback];
  if (vitrines.length > 0) return [...vitrines, ...fallback];
  return fallback;
}

export function parseMovieSitemap(xmlText: string): SitemapEntry[] {
  const entries: SitemapEntry[] = [];
  const seen = new Set<string>();

  const urlBlockRegex = /<(?:[a-z0-9_-]+:)?url\b[^>]*>([\s\S]*?)<\/(?:[a-z0-9_-]+:)?url>/gi;
  const locRegex = /<(?:[a-z0-9_-]+:)?loc\b[^>]*>([\s\S]*?)<\/(?:[a-z0-9_-]+:)?loc>/i;
  const lastmodRegex = /<(?:[a-z0-9_-]+:)?lastmod\b[^>]*>([\s\S]*?)<\/(?:[a-z0-9_-]+:)?lastmod>/i;

  let match: RegExpExecArray | null;
  while ((match = urlBlockRegex.exec(xmlText)) !== null) {
    const block = match[1];
    const locMatch = locRegex.exec(block);
    if (!locMatch) continue;
    const loc = decodeXmlText(locMatch[1]);
    if (!loc || seen.has(loc)) continue;
    if (!isExtractableMediaUrl(loc)) continue;
    const lastmodMatch = lastmodRegex.exec(block);
    const lastmodRaw = lastmodMatch ? decodeXmlText(lastmodMatch[1]) : '';
    seen.add(loc);
    entries.push({
      url: loc,
      lastmod: lastmodRaw || null,
    });
  }

  return entries;
}

export function normalizeLanguage(rawText: string): string {
  const match = (rawText || '').match(LANG_REGEX);
  if (!match) return 'Inconnue';
  const token = match[1].toUpperCase();
  if (token === 'FRENCH' || token === 'TRUEFRENCH') return 'VF';
  if (token === 'SUBFRENCH' || token === 'VOST') return 'VOSTFR';
  return token;
}

export function detectLanguage(text: string): string {
  return normalizeLanguage(text);
}

export function extractTmdbIdFromUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl, 'https://placeholder.local');
    const tmdb = parsed.searchParams.get('tmdb');
    return tmdb && tmdb.trim() ? tmdb.trim() : null;
  } catch {
    const match = rawUrl.match(/[?&]tmdb=([^&#]+)/i);
    return match ? decodeURIComponent(match[1]) : null;
  }
}

export function extractResolveParamsFromUrl(rawUrl: string): {
  tmdbId: string | null;
  mediaHint: MediaType | null;
  year: number | null;
} {
  try {
    const parsed = new URL(rawUrl, 'https://placeholder.local');
    const tmdb = parsed.searchParams.get('tmdb')?.trim() || null;
    const typeRaw = (parsed.searchParams.get('type') || '').trim().toLowerCase();
    const yearRaw = (parsed.searchParams.get('year') || '').trim();
    const yearNum = /^\d{4}$/.test(yearRaw) ? Number(yearRaw) : null;
    const validYear = yearNum && yearNum >= 1900 && yearNum <= 2100 ? yearNum : null;

    let mediaHint: MediaType | null = null;
    if (typeRaw.includes('anime')) mediaHint = 'anime';
    else if (typeRaw === 'tv' || typeRaw === 'serie' || typeRaw === 'series' || typeRaw === 'show' || typeRaw === 'episode') {
      mediaHint = 'serie';
    } else if (typeRaw === 'movie' || typeRaw === 'film') {
      mediaHint = 'film';
    }

    return { tmdbId: tmdb, mediaHint, year: validYear };
  } catch {
    return { tmdbId: extractTmdbIdFromUrl(rawUrl), mediaHint: null, year: null };
  }
}

export function toCanonicalSlug(input: string): string {
  const ascii = (input || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return ascii || 'media';
}

export function formatEpisodeCode(saison: number | null, episode: number | null): string | null {
  if (saison == null && episode == null) return null;
  const s = String(Math.max(0, saison ?? 1)).padStart(2, '0');
  const e = String(Math.max(0, episode ?? 1)).padStart(2, '0');
  return `S${s}E${e}`;
}

function cleanRawTitleBase(rawTitle: string): string {
  let title = (rawTitle || '').replace(/\s+/g, ' ').trim();
  // Retirer préfixes SEO courants ("Regarder gratuitement ... en HD- Voiranime")
  title = title.replace(/^(?:regarder\s+)?(?:gratuitement\s+)?/i, '');
  // Retirer suffixes de site ("| SiteName", "— SiteName", "- Streaming VF gratuit", "en HD- Voiranime")
  title = title.replace(/\s+\|\s+[^|]+$/, '');
  title = title.replace(/\s+en\s+(?:hd|vf|vostfr|vo|streaming)(?:\s*[-–—|].*)?$/i, '');
  title = title.replace(
    /\s*[-–—]\s*(?:streaming|vf|vostfr|hd|gratuit|coflix|voirfilm|voiranime|episode|saison\s+\d+).*$/i,
    '',
  );
  // Dédupliquer préfixe répété ("The Ramparts of Ice 2 - The Ramparts of Ice 2 - 07 VOSTFR")
  const dupMatch = title.match(/^(.{3,}?)\s+[-–—]\s+\1(?:\s+[-–—]\s+.*)?$/i);
  if (dupMatch) {
    title = title.replace(/^(.{3,}?)\s+[-–—]\s+\1\b/i, '$1');
  }
  // Retirer mentions entre crochets ou parenthèses de langue/qualité
  title = title.replace(
    /[\[(]\s*(?:VF|VFF|VFQ|VOSTFR|VOST|VO|MULTI|FRENCH|TRUEFRENCH|SUBFRENCH|HD|1080P|720P|4K)\s*[\])]/gi,
    '',
  );
  title = title.replace(/\s+(?:en\s+streaming|streaming\s+(?:vf|vostfr|complet|gratuit))$/i, '');
  return title.replace(/\s+/g, ' ').trim();
}

export function classifyAndNormalizeMedia(params: {
  rawTitle: string;
  url: string;
  mediaHint?: MediaType | null;
  yearHint?: number | null;
  episodeHint?: number | null;
}): NormalizedMediaMetadata {
  const urlLower = (params.url || '').toLowerCase();
  const titleNorm = cleanRawTitleBase(params.rawTitle || '');

  // Extraire segments de chemin pour reconnaître les URLs d'épisodes Madara (/anime/series-slug/ep-slug/)
  let pathSegments: string[] = [];
  try {
    pathSegments = new URL(params.url, 'https://placeholder.local').pathname
      .toLowerCase()
      .split('/')
      .filter(Boolean);
  } catch {
    pathSegments = [];
  }
  const lastSegment = pathSegments[pathSegments.length - 1] || '';
  const seriesSegment = pathSegments.length >= 3 ? pathSegments[1] : '';

  // 1. Détection saison / épisode depuis le titre, l'URL ou episodeHint
  let saison: number | null = null;
  let episode: number | null = null;

  const titleSxEy = titleNorm.match(
    /(?:^|[\s\-–—:|])S(\d{1,2})\s*(?:[-·\s]*E|[·\s]*[ÉE]p\.?\s*|x)(\d{1,4})\b/i,
  );
  const title1x8 = titleNorm.match(/(?:^|[\s\-–—:|])(\d{1,2})x(\d{1,4})\b/i);
  const titleSaisonEp = titleNorm.match(
    /\bsaison\s*(\d{1,2})\s*[-·,/\s]*[ée]pisode\s*(\d{1,4})\b/i,
  );
  const titleEpOnly = titleNorm.match(/\b(?:[ée]pisode|[ée]p\.?)\s*(\d{1,4})\b/i);
  const titleDashEp = titleNorm.match(
    /\s[-–—:]\s*(\d{1,4})(?:\s+(?:VOSTFR|VOST|SUBFRENCH|TRUEFRENCH|FRENCH|VFQ|VFF|VF|VO|MULTI))?\s*$/i,
  );

  if (titleSxEy) {
    saison = Number(titleSxEy[1]);
    episode = Number(titleSxEy[2]);
  } else if (title1x8) {
    saison = Number(title1x8[1]);
    episode = Number(title1x8[2]);
  } else if (titleSaisonEp) {
    saison = Number(titleSaisonEp[1]);
    episode = Number(titleSaisonEp[2]);
  } else if (titleEpOnly) {
    saison = 1;
    episode = Number(titleEpOnly[1]);
  } else if (titleDashEp) {
    const epNum = Number(titleDashEp[1]);
    if (epNum >= 1 && epNum <= 5000 && !(epNum >= 1950 && epNum <= 2035 && pathSegments.length < 3)) {
      saison = 1;
      episode = epNum;
    }
  }

  if (episode === null) {
    const urlSxEy = urlLower.match(/[-_/]s(\d{1,2})e(\d{1,4})(?:[-_/]|$)/i);
    const urlSaisonEp = urlLower.match(/saison-(\d{1,2})[-_/]episode-(\d{1,4})/i);
    const urlEpOnly = urlLower.match(/[-_/]episode-(\d{1,4})(?:[-_/]|$)/i);
    // Format Madara / Voiranime : /anime/<serie>/<ep>-01-vostfr/, /anime/<serie>/001-vostfr/, /anime/<serie>/naruto-001-vostfr-2/, /anime/<serie>/1085/
    const urlMadaraWithLang = lastSegment.match(
      /(?:^|-)(\d{1,4})-(?:vostfr|vost|subfrench|truefrench|french|vfq|vff|vf|vo|multi)(?:-\d+)?$/i,
    );
    const urlMadaraNestedNum =
      pathSegments.length >= 3 && (pathSegments[0] === 'anime' || pathSegments[0] === 'animes' || pathSegments[0] === 'serie' || pathSegments[0] === 'series')
        ? lastSegment.match(/(?:^|-)(\d{1,4})$/)
        : null;

    if (urlSxEy) {
      saison = Number(urlSxEy[1]);
      episode = Number(urlSxEy[2]);
    } else if (urlSaisonEp) {
      saison = Number(urlSaisonEp[1]);
      episode = Number(urlSaisonEp[2]);
    } else if (urlEpOnly) {
      saison = 1;
      episode = Number(urlEpOnly[1]);
    } else if (urlMadaraWithLang) {
      saison = 1;
      episode = Number(urlMadaraWithLang[1]);
    } else if (urlMadaraNestedNum) {
      const candidateEp = Number(urlMadaraNestedNum[1]);
      if (candidateEp >= 1 && candidateEp <= 5000) {
        saison = 1;
        episode = candidateEp;
      }
    } else if (params.episodeHint != null && params.episodeHint > 0) {
      saison = 1;
      episode = params.episodeHint;
    }
  }

  // Affiner la saison si le titre ou le slug de série contient explicitement S2 / Saison 2 (et saison === 1 par défaut)
  if (episode !== null && (saison === null || saison === 1)) {
    const explicitSeasonTitle = titleNorm.match(/\b(?:saison|season)\s*(\d{1,2})\b|\bS(\d{1,2})\b/i);
    const explicitSeasonSlug = (seriesSegment || urlLower).match(/(?:^|[-_/])(?:saison-?|s)(\d{1,2})(?:[-_/]|$)/i);
    const detectedSeason = explicitSeasonTitle
      ? Number(explicitSeasonTitle[1] || explicitSeasonTitle[2])
      : explicitSeasonSlug
        ? Number(explicitSeasonSlug[1])
        : null;
    if (detectedSeason && detectedSeason >= 1 && detectedSeason <= 99) {
      saison = detectedSeason;
    } else if (saison === null) {
      saison = 1;
    }
  }

  // 2. Détection année
  let annee: number | null = params.yearHint ?? null;
  if (annee == null) {
    const yearMatch = titleNorm.match(/\((\d{4})\)|\b((?:19|20)\d{2})\b/);
    if (yearMatch) {
      const candidate = Number(yearMatch[1] || yearMatch[2]);
      if (candidate >= 1900 && candidate <= 2100 && candidate !== episode) {
        annee = candidate;
      }
    }
  }
  if (annee == null && seriesSegment) {
    const slugYear = seriesSegment.match(/(?:^|-)((?:19|20)\d{2})(?:-|$)/);
    if (slugYear) {
      annee = Number(slugYear[1]);
    }
  }

  // 3. Détection type (anime | serie | film)
  let media_type: MediaType;
  if (
    urlLower.includes('/anime/') ||
    urlLower.includes('/animes/') ||
    urlLower.includes('/animation-japonaise/') ||
    /\banim[ée]\b/i.test(params.rawTitle || '') ||
    params.mediaHint === 'anime'
  ) {
    media_type = 'anime';
  } else if (
    saison !== null ||
    episode !== null ||
    urlLower.includes('/serie/') ||
    urlLower.includes('/series/') ||
    urlLower.includes('/episode/') ||
    urlLower.includes('/episodes/') ||
    urlLower.includes('/tv/') ||
    urlLower.includes('/show/') ||
    params.mediaHint === 'serie'
  ) {
    media_type = 'serie';
  } else {
    media_type = 'film';
  }

  // 4. Nettoyage du titre de base (sans SxxExx, sans N° épisode final, sans année, sans langue finale)
  let baseTitle = titleNorm
    .replace(/(?:[-–—:|·\s]*)\bS\d{1,2}\s*(?:[-·\s]*E|[·\s]*[ÉE]p\.?\s*|x)\d{1,4}\b.*$/i, '')
    .replace(/(?:[-–—:|·\s]*)\b\d{1,2}x\d{1,4}\b.*$/i, '')
    .replace(/(?:[-–—:|·\s]*)\bsaison\s*\d{1,2}\b.*$/i, '')
    .replace(/(?:[-–—:|·\s]*)\b(?:[ée]pisode|[ée]p\.?)\s*\d{1,4}\b.*$/i, '')
    .replace(/\s[-–—:]\s*\d{1,4}(?:\s+(?:VOSTFR|VOST|SUBFRENCH|TRUEFRENCH|FRENCH|VFQ|VFF|VF|VO|MULTI))?\s*$/i, '')
    .replace(/\s+(?:VOSTFR|VOST|SUBFRENCH|TRUEFRENCH|FRENCH|VFQ|VFF|VF|VO|MULTI)\s*$/i, '')
    .replace(/\s[-–—:]\s*\d{1,4}(?:\s+(?:VOSTFR|VOST|SUBFRENCH|TRUEFRENCH|FRENCH|VFQ|VFF|VF|VO|MULTI))?\s*$/i, '')
    .replace(/\s+(?:VOSTFR|VOST|SUBFRENCH|TRUEFRENCH|FRENCH|VFQ|VFF|VF|VO|MULTI)\s*$/i, '')
    .replace(/(?:[-–—:|·\s]+)\bS\d{1,2}\b\s*$/i, '')
    .replace(/\s+\bS\d{1,2}\b\s*$/i, '')
    .replace(/\(\s*(?:19|20)\d{2}\s*\)/g, '')
    .replace(/[-–—:|·\s]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (episode !== null) {
    const trailingSpaceEpMatch = baseTitle.match(/^(.*\S)\s+(\d{1,4})$/);
    if (trailingSpaceEpMatch && Number(trailingSpaceEpMatch[2]) === episode) {
      const candidatePrefix = trailingSpaceEpMatch[1].trim();
      if (candidatePrefix.length >= 2) {
        baseTitle = candidatePrefix;
      }
    }
  }

  if (episode !== null) {
    const trailingSpaceEpMatch = baseTitle.match(/^(.*\S)\s+(\d{1,4})$/);
    if (trailingSpaceEpMatch && Number(trailingSpaceEpMatch[2]) === episode) {
      const candidatePrefix = trailingSpaceEpMatch[1].trim();
      if (candidatePrefix.length >= 2) {
        baseTitle = candidatePrefix;
      }
    }
  }

  if (!baseTitle) {
    try {
      const parsedUrl = new URL(params.url);
      const lastSeg = parsedUrl.pathname.split('/').filter(Boolean).pop() || 'media';
      baseTitle = lastSeg
        .replace(/[-_]+/g, ' ')
        .replace(/\b\w/g, (c) => c.toUpperCase())
        .trim();
    } catch {
      baseTitle = 'Média sans titre';
    }
  }

  const code_episode = formatEpisodeCode(saison, episode);
  const titre_serie = media_type === 'film' ? null : baseTitle;
  const titre =
    media_type === 'film'
      ? baseTitle
      : code_episode
        ? `${baseTitle} — ${code_episode}`
        : baseTitle;

  const baseSlug = toCanonicalSlug(baseTitle);
  const slug =
    media_type === 'film'
      ? annee
        ? `${baseSlug}-${annee}`
        : baseSlug
      : code_episode
        ? `${baseSlug}-${code_episode.toLowerCase()}`
        : baseSlug;

  const typeRank = media_type === 'film' ? '1_film' : media_type === 'serie' ? '2_serie' : '3_anime';
  const sPad = String(saison ?? 0).padStart(3, '0');
  const ePad = String(episode ?? 0).padStart(4, '0');
  const yPad = String(annee ?? 0).padStart(4, '0');
  const cle_tri = `${typeRank}|${baseSlug}|${sPad}|${ePad}|${yPad}`;

  return {
    media_type,
    titre,
    titre_serie,
    saison,
    episode,
    code_episode,
    annee,
    slug,
    cle_tri,
  };
}

function inferProviderFromUrl(urlIframe: string): string {
  try {
    const host = new URL(urlIframe).hostname.toLowerCase().replace(/^www\./, '');
    if (host === 'voembed.net' || host.endsWith('.voembed.net')) {
      return 'MyTV';
    }
    const parts = host.split('.').filter(Boolean);
    const core =
      parts.length >= 2 && /^(cdn\d*|player\d*|embed\d*|play|stream|s\d+)$/i.test(parts[0])
        ? parts[1]
        : parts[0] || host;
    return core.charAt(0).toUpperCase() + core.slice(1);
  } catch {
    return 'Iframe';
  }
}

export function normalizePlayerInfo(params: {
  rawServerLabel: string;
  rawItemLabel?: string;
  urlIframe: string;
  fallbackLang?: string | null;
}): NormalizedPlayerInfo {
  const combinedRaw = `${params.rawServerLabel || ''} ${params.rawItemLabel || ''}`
    .replace(/\s+/g, ' ')
    .trim();
  const detectedLang = normalizeLanguage(combinedRaw);
  const langue =
    detectedLang !== 'Inconnue'
      ? detectedLang
      : params.fallbackLang && params.fallbackLang !== 'Inconnue'
        ? normalizeLanguage(params.fallbackLang)
        : 'Inconnue';

  // Nettoyer le nom de serveur (retirer les compteurs UI collés, ex: "Serveur 1 3" -> "Serveur 1")
  const cleanedServer = (params.rawServerLabel || '')
    .replace(/\s+/g, ' ')
    .trim();

  let serverPrefix = 'Serveur';
  const srvMatch = cleanedServer.match(/\b(serveur|lecteur)\s*(\d{1,2})\b/i);
  if (srvMatch) {
    serverPrefix = `Serveur ${Number(srvMatch[2])}`;
  } else if (/api\s*resolve/i.test(cleanedServer)) {
    serverPrefix = 'API Resolve';
  }

  // Extraire le nom du fournisseur depuis rawItemLabel (ou rawServerLabel après tiret), sinon depuis le host
  let rawProvider = (params.rawItemLabel || '').replace(/\s+/g, ' ').trim();
  if (!rawProvider && cleanedServer.includes('-')) {
    rawProvider = cleanedServer.split('-').slice(1).join(' ').trim();
  }
  rawProvider = rawProvider
    .replace(LANG_REGEX, '')
    .replace(/\b(serveur|lecteur)\s*\d*\b/gi, '')
    .replace(/\bdirect\b/gi, '')
    .replace(/[-·|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const fournisseur = rawProvider
    ? rawProvider
        .split(' ')
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
        .join(' ')
    : inferProviderFromUrl(params.urlIframe);

  const nom_serveur = `${serverPrefix} · ${fournisseur}`;
  return {
    nom_serveur,
    fournisseur,
    langue,
  };
}

const LANG_PRIORITY: Record<string, number> = {
  VF: 0,
  MULTI: 1,
  VFF: 2,
  VFQ: 3,
  VOSTFR: 4,
  VO: 5,
  Inconnue: 6,
};

export type VideoQuality =
  | '4K'
  | '1080p'
  | '720p'
  | '480p'
  | '360p'
  | 'HD'
  | 'SD'
  | 'CAM'
  | 'Inconnue';

const QUALITY_PRIORITY: Record<VideoQuality, number> = {
  '4K': 0,
  '1080p': 1,
  '720p': 2,
  '480p': 3,
  '360p': 4,
  HD: 5,
  SD: 6,
  CAM: 7,
  Inconnue: 8,
};

export function normalizeQuality(raw: string | null | undefined): VideoQuality {
  const text = (raw || '').replace(/\s+/g, ' ').trim();
  if (!text) return 'Inconnue';

  if (/\b(?:2160p|4k|uhd|3840[x×]2160)\b/i.test(text)) return '4K';
  if (/\b(?:1080p|full[\s-]?hd|fhd\d*|1920[x×]1080)\b/i.test(text)) return '1080p';
  if (/\b(?:720p|hd[\s-]?ready|1280[x×]720)\b/i.test(text)) return '720p';
  if (/\b(?:480p|854[x×]480|848[x×]480|720[x×]480|640[x×]480)\b/i.test(text)) return '480p';
  if (/\b(?:360p|240p|640[x×]360)\b/i.test(text)) return '360p';
  if (/\b(?:hdcam|camrip|hdts|telesync|cam|ts)\b/i.test(text)) return 'CAM';
  if (/\b(?:hd|haute[\s-]?qualit[eé]|high[\s-]?quality|hq|web[\s-]?dl|webrip|blu[\s-]?ray)\b/i.test(text)) {
    return 'HD';
  }
  if (/\b(?:sd|dvdrip|tvrip)\b/i.test(text)) return 'SD';
  return 'Inconnue';
}

export function pickBestQuality(
  candidates: Array<VideoQuality | string | null | undefined>,
): VideoQuality {
  let best: VideoQuality = 'Inconnue';
  let bestRank = QUALITY_PRIORITY.Inconnue;
  for (const item of candidates) {
    const q = normalizeQuality(item || '');
    const rank = QUALITY_PRIORITY[q] ?? QUALITY_PRIORITY.Inconnue;
    if (rank < bestRank) {
      best = q;
      bestRank = rank;
    }
  }
  return best;
}

export function inferQualityFromLabels(params: {
  nomServeur?: string | null;
  fournisseur?: string | null;
  urlIframe?: string | null;
  rawLabel?: string | null;
}): VideoQuality {
  const labelText = [params.rawLabel || '', params.nomServeur || '', params.fournisseur || '']
    .join(' ')
    .trim();
  const fromLabels = normalizeQuality(labelText);

  let fromUrl: VideoQuality = 'Inconnue';
  const rawUrl = (params.urlIframe || '').trim();
  if (rawUrl) {
    const explicitUrlRes = rawUrl.match(
      /(?:^|[/?&_=-])(2160p|4k|uhd|1080p|fhd\d*|720p|480p|360p|hdcam|camrip)(?:$|[/?&_=-])/i,
    );
    if (explicitUrlRes) {
      fromUrl = normalizeQuality(explicitUrlRes[1]);
    } else {
      const paramQuality = rawUrl.match(/[?&](?:q|quality|res|resolution)=([^&#]+)/i);
      if (paramQuality) {
        fromUrl = normalizeQuality(decodeURIComponent(paramQuality[1]));
      }
    }
  }

  const best = pickBestQuality([fromLabels, fromUrl]);
  // Les mentions génériques "HD" sur un bouton de serveur ou nom de lecteur ne sont que du marketing.
  // On ne doit pas considérer un lecteur comme ayant une qualité résolue si ce n'est qu'un label "HD".
  if (best === 'HD' || best === 'SD') {
    return 'Inconnue';
  }
  return best;
}

function qualityFromDimensions(width: number, height: number): VideoQuality {
  const maxDim = Math.max(width, height);
  const minDim = Math.min(width, height);
  if (height >= 2000 || width >= 3500 || maxDim >= 3500) return '4K';
  if (height >= 1000 || width >= 1800 || minDim >= 1000) return '1080p';
  if (height >= 700 || width >= 1200 || minDim >= 700) return '720p';
  if (height >= 460 || width >= 800 || minDim >= 460) return '480p';
  if (height >= 200 || width >= 300) return '360p';
  return 'Inconnue';
}

export function parseMaxQualityFromHlsManifest(m3u8Text: string): VideoQuality {
  const text = (m3u8Text || '').slice(0, 200_000);
  if (!text.toUpperCase().includes('#EXTM3U')) return 'Inconnue';

  const candidates: VideoQuality[] = [];
  const streamInfRegex = /#EXT-X-STREAM-INF:([^\r\n]+)/gi;
  let match: RegExpExecArray | null;
  while ((match = streamInfRegex.exec(text)) !== null) {
    const attrs = match[1];
    const resMatch = attrs.match(/RESOLUTION\s*=\s*(\d{3,4})\s*[x×]\s*(\d{3,4})/i);
    if (resMatch) {
      candidates.push(qualityFromDimensions(Number(resMatch[1]), Number(resMatch[2])));
      continue;
    }
    const nameMatch = attrs.match(/(?:NAME|VIDEO)\s*=\s*"([^"]+)"/i);
    if (nameMatch) {
      candidates.push(normalizeQuality(nameMatch[1]));
    }
  }

  if (candidates.length === 0) {
    const explicitTag = text.match(/\b(2160p|4k|1080p|720p|480p|360p)\b/i);
    if (explicitTag) {
      candidates.push(normalizeQuality(explicitTag[1]));
    }
  }

  return pickBestQuality(candidates);
}

export function extractCandidateStreamUrlsFromHtml(html: string, baseUrl: string): string[] {
  const body = (html || '').replace(/\\\//g, '/').slice(0, 180_000);
  const urls: string[] = [];
  const seen = new Set<string>();

  const streamRegex =
    /(?:['"`(]|=|\s)((?:https?:)?\/\/[^'"`\s<>()\\]+?\.(?:m3u8|mp4)(?:\?[^'"`\s<>()\\]*)?)/gi;
  let match: RegExpExecArray | null;
  while ((match = streamRegex.exec(body)) !== null) {
    const raw = match[1].trim();
    const withScheme = raw.startsWith('//') ? `https:${raw}` : raw;
    try {
      const safe = validatePublicHttpUrl(new URL(withScheme, baseUrl).toString());
      if (!seen.has(safe)) {
        seen.add(safe);
        urls.push(safe);
        if (urls.length >= 6) break;
      }
    } catch {
      // Ignore invalid/private URLs
    }
  }

  return urls;
}

export function extractQualityFromEmbedHtml(html: string): VideoQuality {
  const body = (html || '').slice(0, 120_000);
  const candidates: VideoQuality[] = [];

  const labelRegex =
    /(?:label|quality|res|resolution|size)\s*[:=]\s*(['"])([^'"\r\n]{1,30})\1/gi;
  let m: RegExpExecArray | null;
  while ((m = labelRegex.exec(body)) !== null) {
    const val = m[2].trim();
    if (/^\d{3,4}$/.test(val)) {
      candidates.push(normalizeQuality(`${val}p`));
    } else {
      candidates.push(normalizeQuality(val));
    }
  }

  const heightRegex = /"(?:height|video_height|max_height)"\s*:\s*(\d{3,4})/gi;
  while ((m = heightRegex.exec(body)) !== null) {
    candidates.push(qualityFromDimensions(0, Number(m[1])));
  }

  const tokenRegex = /\b(2160p|4k|uhd|1080p|full[\s-]?hd|fhd|720p|480p|360p)\b/gi;
  while ((m = tokenRegex.exec(body)) !== null) {
    candidates.push(normalizeQuality(m[1]));
  }

  return pickBestQuality(candidates);
}

export function sortLecteursDeterministically<
  T extends {
    statut: 'actif' | 'mort';
    langue: string;
    qualite?: string | null;
    nom_serveur: string;
    url_iframe: string;
  },
>(lecteurs: T[]): T[] {
  return [...lecteurs].sort((a, b) => {
    const statusRankA = a.statut === 'actif' ? 0 : 1;
    const statusRankB = b.statut === 'actif' ? 0 : 1;
    if (statusRankA !== statusRankB) return statusRankA - statusRankB;

    const langRankA = LANG_PRIORITY[a.langue] ?? 99;
    const langRankB = LANG_PRIORITY[b.langue] ?? 99;
    if (langRankA !== langRankB) return langRankA - langRankB;

    const qualA = normalizeQuality(a.qualite);
    const qualB = normalizeQuality(b.qualite);
    const qualRankA = QUALITY_PRIORITY[qualA] ?? QUALITY_PRIORITY.Inconnue;
    const qualRankB = QUALITY_PRIORITY[qualB] ?? QUALITY_PRIORITY.Inconnue;
    if (qualRankA !== qualRankB) return qualRankA - qualRankB;

    const srvCmp = a.nom_serveur.localeCompare(b.nom_serveur, 'fr', { numeric: true });
    if (srvCmp !== 0) return srvCmp;

    return a.url_iframe.localeCompare(b.url_iframe);
  });
}

export function parseUtcTimestampMs(raw: string | null | undefined): number | null {
  const trimmed = (raw || '').trim();
  if (!trimmed) return null;
  const normalized =
    /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}$/.test(trimmed)
      ? `${trimmed.replace(' ', 'T')}Z`
      : trimmed;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : null;
}

export function extractIframeFromPayload(payload: unknown): string | null {
  if (typeof payload === 'string') {
    const trimmed = payload.replace(/\\\//g, '/').trim();
    if (!trimmed) return null;

    if (trimmed.toLowerCase().includes('<iframe')) {
      const $ = cheerio.load(trimmed);
      const iframe = $('iframe').first();
      const src =
        iframe.attr('src') ||
        iframe.attr('data-src') ||
        iframe.attr('data-lazy-src') ||
        iframe.attr('data-litespeed-src');
      if (src) {
        const cleanSrc = src.trim();
        return cleanSrc.startsWith('//') ? `https:${cleanSrc}` : cleanSrc;
      }
    }

    if (trimmed.toLowerCase().includes('<source') || trimmed.toLowerCase().includes('<embed')) {
      const $ = cheerio.load(trimmed);
      const src =
        $('embed').first().attr('src') ||
        $('source').first().attr('src');
      if (src) {
        const cleanSrc = src.trim();
        return cleanSrc.startsWith('//') ? `https:${cleanSrc}` : cleanSrc;
      }
    }

    if (/^(https?:)?\/\//i.test(trimmed)) {
      return trimmed.startsWith('//') ? `https:${trimmed}` : trimmed;
    }
    return null;
  }

  if (Array.isArray(payload)) {
    for (const item of payload) {
      const found = extractIframeFromPayload(item);
      if (found) return found;
    }
    return null;
  }

  if (payload && typeof payload === 'object') {
    const record = payload as Record<string, unknown>;
    const priorityKeys = ['url', 'src', 'embed', 'iframe', 'link', 'file', 'html'];
    for (const key of priorityKeys) {
      if (key in record && record[key] != null) {
        const found = extractIframeFromPayload(record[key]);
        if (found) return found;
      }
    }
    for (const value of Object.values(record)) {
      const found = extractIframeFromPayload(value);
      if (found) return found;
    }
  }

  return null;
}

export interface MadaraChapterSourceItem {
  serverLabel: string;
  itemLabel: string;
  iframeUrl: string;
}

function addMadaraSourceCandidate(
  results: MadaraChapterSourceItem[],
  seenUrls: Set<string>,
  itemLabel: string,
  rawPayload: unknown,
): void {
  const iframeUrl = extractIframeFromPayload(rawPayload);
  if (!iframeUrl || isIgnoredIframeUrl(iframeUrl) || seenUrls.has(iframeUrl)) return;
  seenUrls.add(iframeUrl);
  results.push({
    serverLabel: `Serveur ${results.length + 1}`,
    itemLabel: itemLabel.replace(/\s+/g, ' ').trim() || `Lecteur ${results.length + 1}`,
    iframeUrl,
  });
}

function extractBalancedBracedObject(text: string, openBraceIdx: number): string | null {
  if (text[openBraceIdx] !== '{') return null;
  let depth = 0;
  let quote: string | null = null;
  let escaped = false;
  for (let i = openBraceIdx; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return text.slice(openBraceIdx, i + 1);
      }
    }
  }
  return null;
}

export function extractMadaraChapterSources(html: string): MadaraChapterSourceItem[] {
  const sourceHtml = html || '';
  const results: MadaraChapterSourceItem[] = [];
  const seenUrls = new Set<string>();

  // 1. Blocs objet complets : var/let/const/window. thisChapterSources / chapterSources / chapter_sources = {...}
  const objAssignStartRegex =
    /(?:var|let|const|window\.)?\s*(?:thisChapterSources|chapterSources|chapter_sources)\s*=\s*\{/gi;
  let startMatch: RegExpExecArray | null;
  while ((startMatch = objAssignStartRegex.exec(sourceHtml)) !== null) {
    const openIdx = startMatch.index + startMatch[0].length - 1;
    const objLiteral = extractBalancedBracedObject(sourceHtml, openIdx);
    if (!objLiteral) continue;

    let parsedObj: Record<string, unknown> | null = null;
    try {
      parsedObj = JSON.parse(objLiteral) as Record<string, unknown>;
    } catch {
      parsedObj = null;
    }

    if (parsedObj && typeof parsedObj === 'object') {
      for (const [label, rawHtml] of Object.entries(parsedObj)) {
        addMadaraSourceCandidate(results, seenUrls, label, rawHtml);
      }
    } else {
      // Fallback pour objets JS avec guillemets simples ou virgules finales
      const pairRegex = /(['"])([^'"\\]+)\1\s*:\s*(['"])((?:\\.|(?!\3)[\s\S])*)\3/g;
      let pairMatch: RegExpExecArray | null;
      while ((pairMatch = pairRegex.exec(objLiteral)) !== null) {
        const label = pairMatch[2];
        const rawVal = pairMatch[4]
          .replace(/\\"/g, '"')
          .replace(/\\'/g, "'")
          .replace(/\\\//g, '/');
        addMadaraSourceCandidate(results, seenUrls, label, rawVal);
      }
    }
  }

  // 2. Affectations incrémentales : thisChapterSources["LECTEUR X"] = "<iframe ...>";
  const assignRegex =
    /(?:thisChapterSources|chapterSources|chapter_sources)\s*\[\s*(['"])([^'"\\]+)\1\s*\]\s*=\s*(['"])((?:\\.|(?!\3)[\s\S])*)\3/gi;
  let assignMatch: RegExpExecArray | null;
  while ((assignMatch = assignRegex.exec(sourceHtml)) !== null) {
    const label = assignMatch[2];
    const rawVal = assignMatch[4]
      .replace(/\\"/g, '"')
      .replace(/\\'/g, "'")
      .replace(/\\\//g, '/');
    addMadaraSourceCandidate(results, seenUrls, label, rawVal);
  }

  // 3. Fallback base64 atob("...") contenant une iframe ou URL embed
  if (results.length === 0) {
    const atobRegex = /atob\(\s*(['"])([A-Za-z0-9+/=]{16,4096})\1\s*\)/g;
    let atobMatch: RegExpExecArray | null;
    while ((atobMatch = atobRegex.exec(sourceHtml)) !== null) {
      try {
        const decoded = Buffer.from(atobMatch[2], 'base64').toString('utf8');
        if (decoded.toLowerCase().includes('<iframe') || /^https?:\/\//i.test(decoded.trim())) {
          addMadaraSourceCandidate(results, seenUrls, 'Lecteur JS', decoded);
        }
      } catch {
        // Ignorer base64 invalide
      }
    }
  }

  return results;
}

export function extractScriptIframeCandidates(html: string): string[] {
  const sourceHtml = html || '';
  const urls: string[] = [];
  const seen = new Set<string>();
  const scriptRegex = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
  let scriptMatch: RegExpExecArray | null;
  while ((scriptMatch = scriptRegex.exec(sourceHtml)) !== null) {
    const scriptBody = scriptMatch[1]
      .replace(/\\"/g, '"')
      .replace(/\\'/g, "'")
      .replace(/\\\//g, '/');
    if (!scriptBody.toLowerCase().includes('<iframe')) continue;
    const iframeTagRegex = /<iframe\b[^>]*\b(?:src|data-src|data-lazy-src|data-litespeed-src)\s*=\s*(['"])([^'"]+)\1/gi;
    let ifrMatch: RegExpExecArray | null;
    while ((ifrMatch = iframeTagRegex.exec(scriptBody)) !== null) {
      const raw = ifrMatch[2].trim();
      if (!raw || raw.startsWith('about:')) continue;
      const normalized = raw.startsWith('//') ? `https:${raw}` : raw;
      if (normalized.startsWith('http') && !isIgnoredIframeUrl(normalized) && !seen.has(normalized)) {
        seen.add(normalized);
        urls.push(normalized);
      }
    }
  }
  return urls;
}

export function evaluateDeadLinkResponse(statusCode: number, bodyText: string): DeadLinkResult {
  if (statusCode === 404 || statusCode === 410) {
    return { statut: 'mort', detail: `HTTP ${statusCode}` };
  }
  if (statusCode === 403 || statusCode === 429 || statusCode >= 500) {
    return { statut: 'actif', detail: `Vérif différée (HTTP ${statusCode})` };
  }
  const lower = (bodyText || '').slice(0, 20000).toLowerCase();
  for (const signature of DEAD_SIGNATURES) {
    if (lower.includes(signature)) {
      return { statut: 'mort', detail: `Expiré (${signature})` };
    }
  }
  return { statut: 'actif', detail: `HTTP ${statusCode}` };
}

export interface BrowserCookieInput {
  name: string;
  value: string;
  url: string;
}

export function parseCookiesForOrigin(
  rawCookie: string | undefined,
  targetOrigin: string,
): BrowserCookieInput[] {
  const cleaned = sanitizeServerCookie(rawCookie);
  if (!cleaned) return [];

  const originUrl = normalizeBaseUrl(targetOrigin);

  if (cleaned.startsWith('[')) {
    try {
      const parsed = JSON.parse(cleaned) as Array<Record<string, unknown>>;
      if (Array.isArray(parsed)) {
        const list: BrowserCookieInput[] = [];
        for (const entry of parsed) {
          const name = typeof entry.name === 'string' ? entry.name.trim() : '';
          const value = typeof entry.value === 'string' ? entry.value : '';
          if (name) {
            list.push({ name, value, url: originUrl });
          }
        }
        return list;
      }
    } catch {
      // Fallback au format header standard name=value; ...
    }
  }

  const withoutPrefix = cleaned.replace(/^cookie\s*:\s*/i, '');
  const cookies: BrowserCookieInput[] = [];
  for (const part of withoutPrefix.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex <= 0) continue;
    const name = trimmed.slice(0, eqIndex).trim();
    const value = trimmed.slice(eqIndex + 1).trim();
    if (name) {
      cookies.push({ name, value, url: originUrl });
    }
  }
  return cookies;
}

const IGNORED_IFRAME_HOSTS = [
  'google.com',
  'googletagmanager.com',
  'doubleclick.net',
  'recaptcha.net',
  'gstatic.com',
  'facebook.com',
  'youtube.com',
  'youtube-nocookie.com',
  'youtu.be',
];

export function isIgnoredIframeUrl(rawUrl: string): boolean {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed || trimmed.startsWith('about:') || trimmed.startsWith('javascript:')) {
    return true;
  }
  try {
    const parsed = new URL(trimmed.startsWith('//') ? `https:${trimmed}` : trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return true;
    const host = parsed.hostname.toLowerCase();
    return IGNORED_IFRAME_HOSTS.some((blocked) => host === blocked || host.endsWith(`.${blocked}`));
  } catch {
    return true;
  }
}

export function isContainerIframeUrl(rawUrl: string): boolean {
  const lower = (rawUrl || '').toLowerCase();
  return lower.includes('/embed.php') || lower.includes('/video.php');
}

export function normalizeWorkerConcurrency(
  requested: unknown,
  engineMode: 'playwright' | 'http',
): number {
  const num = Number(requested);
  const defaultWorkers = engineMode === 'http' ? 4 : 2;
  const maxWorkers = engineMode === 'http' ? 8 : 2;
  if (!Number.isFinite(num) || num <= 0) {
    return defaultWorkers;
  }
  return Math.max(1, Math.min(maxWorkers, Math.round(num)));
}

const MYTV_LABEL_REGEX = /\bmy[\s._-]?tv\b|mytv/i;

export function isMyTvPlayer(params: {
  urlIframe?: string | null;
  fournisseur?: string | null;
  nomServeur?: string | null;
  rawLabel?: string | null;
}): boolean {
  const textFields = [
    params.fournisseur || '',
    params.nomServeur || '',
    params.rawLabel || '',
  ].join(' ');
  if (MYTV_LABEL_REGEX.test(textFields)) {
    return true;
  }

  const rawUrl = (params.urlIframe || '').trim();
  if (!rawUrl) return false;
  if (MYTV_LABEL_REGEX.test(rawUrl)) {
    return true;
  }

  try {
    const parsed = new URL(rawUrl.startsWith('//') ? `https:${rawUrl}` : rawUrl);
    const host = parsed.hostname.toLowerCase();
    if (
      host.includes('mytv') ||
      /(?:^|\.)my\.tv$/i.test(host) ||
      /(?:^|\.)voembed\.net$/i.test(host)
    ) {
      return true;
    }
  } catch {
    // Ignore malformed URL
  }
  return false;
}
