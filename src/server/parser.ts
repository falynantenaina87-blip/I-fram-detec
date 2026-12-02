import * as cheerio from 'cheerio';

export interface SitemapEntry {
  url: string;
  lastmod: string | null;
}

export interface DeadLinkResult {
  statut: 'actif' | 'mort';
  detail: string;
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

const LANG_REGEX = /\b(VOSTFR|VFQ|VFF|VF|VO|MULTI|SUBFRENCH|FRENCH)\b/i;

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

  // IPv4 private / link-local / loopback ranges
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

  // IPv6 ULA / link-local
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

export function parseSitemapIndex(xmlText: string): string[] {
  const $ = cheerio.load(xmlText, { xmlMode: true });
  const results: string[] = [];
  const seen = new Set<string>();

  $('sitemap > loc, sitemap loc').each((_, el) => {
    const loc = $(el).text().trim();
    if (!loc || seen.has(loc)) return;
    if (loc.toLowerCase().includes('movies-sitemap')) {
      seen.add(loc);
      results.push(loc);
    }
  });

  return results;
}

export function parseMovieSitemap(xmlText: string): SitemapEntry[] {
  const $ = cheerio.load(xmlText, { xmlMode: true });
  const entries: SitemapEntry[] = [];
  const seen = new Set<string>();

  $('url').each((_, el) => {
    const loc = $(el).find('loc').first().text().trim();
    if (!loc || seen.has(loc)) return;
    const lastmodRaw = $(el).find('lastmod').first().text().trim();
    seen.add(loc);
    entries.push({
      url: loc,
      lastmod: lastmodRaw || null,
    });
  });

  return entries;
}

export function detectLanguage(text: string): string {
  const match = (text || '').match(LANG_REGEX);
  return match ? match[1].toUpperCase() : 'Inconnue';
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

export function extractIframeFromPayload(payload: unknown): string | null {
  if (typeof payload === 'string') {
    const trimmed = payload.trim();
    if (!trimmed) return null;

    if (trimmed.toLowerCase().includes('<iframe')) {
      const $ = cheerio.load(trimmed);
      const src = $('iframe').first().attr('src') || $('iframe').first().attr('data-src');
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

export function evaluateDeadLinkResponse(statusCode: number, bodyText: string): DeadLinkResult {
  if (statusCode === 404 || statusCode === 410 || statusCode >= 500) {
    return { statut: 'mort', detail: `HTTP ${statusCode}` };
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

  // Support d'un export JSON (ex: Cookie-Editor / EditThisCookie)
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

