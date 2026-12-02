import fs from 'node:fs';
import path from 'node:path';
import * as cheerio from 'cheerio';
import { chromium, type Browser, type BrowserContext, type Page, type Response } from 'playwright-core';
import type {
  AutopilotConfigRecord,
  MovieStorage,
  PlayerUpsertInput,
  RobotNotificationRecord,
} from './db.ts';
import {
  classifyAndNormalizeMedia,
  diagnosePreflightFailure,
  evaluateDeadLinkResponse,
  extractIframeFromPayload,
  extractResolveParamsFromUrl,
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
  type MediaType,
  type SitemapEntry,
} from './parser.ts';

const USER_AGENTS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
];

export interface RobotRuntimeConfig {
  sourceConfigured: boolean;
  sourceHost: string | null;
  cookieConfigured: boolean;
  cookieCount: number;
  supabaseConfigured: boolean;
  chromiumAvailable: boolean;
  webhookConfigured: boolean;
}

export interface BatchScrapeOptions {
  engineMode: 'playwright' | 'http';
  verifyDeadLinks: boolean;
  forceRescan: boolean;
  delayMinSec: number;
  delayMaxSec: number;
  autoPreflight?: boolean;
}

export interface PreflightTestSnapshot {
  ok: boolean;
  titre?: string;
  url?: string;
  playersCount: number;
  title: string;
  message: string;
  actionHint?: string;
  testedAt: string;
}

export interface AutopilotStatusSnapshot {
  enabled: boolean;
  runningCycle: boolean;
  intervalMinutes: number;
  runHealthCheck: boolean;
  engineMode: 'playwright' | 'http';
  delayMinSec: number;
  delayMaxSec: number;
  lastRunAt: string | null;
  nextRunAt: string | null;
  preflight: PreflightTestSnapshot | null;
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
  autopilot: AutopilotStatusSnapshot;
  unreadNotificationsCount: number;
  logs: string[];
}

export interface SingleMovieResult {
  media_type: MediaType;
  titre: string;
  titre_serie: string | null;
  code_episode: string | null;
  annee: number | null;
  tmdbId: string | null;
  urlSource: string;
  lecteurs: Array<PlayerUpsertInput & { detail: string }>;
  supabaseSynced: boolean;
}

function randomUserAgent(): string {
  return USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function detectChromiumExecutable(): string | undefined {
  const fromEnv = (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || '').trim();
  if (fromEnv && fs.existsSync(fromEnv)) {
    return fromEnv;
  }

  const msRoot = '/ms-playwright';
  if (fs.existsSync(msRoot)) {
    try {
      const dirs = fs.readdirSync(msRoot);
      for (const dir of dirs) {
        if (dir.startsWith('chromium')) {
          const candidates = [
            path.join(msRoot, dir, 'chrome-headless-shell-linux64', 'chrome-headless-shell'),
            path.join(msRoot, dir, 'chrome-linux', 'chrome'),
            path.join(msRoot, dir, 'chrome-linux64', 'chrome'),
          ];
          for (const candidate of candidates) {
            if (fs.existsSync(candidate)) {
              return candidate;
            }
          }
        }
      }
    } catch {
      // Ignore fs read errors
    }
  }

  try {
    const defaultPath = chromium.executablePath();
    if (defaultPath && fs.existsSync(defaultPath)) {
      return defaultPath;
    }
  } catch {
    // Not installed in standard Playwright cache
  }
  return undefined;
}

export class RobotOrchestrator {
  private db: MovieStorage;
  private discoveredEntries: SitemapEntry[] = [];
  private activeRobot: RobotStatusSnapshot['activeRobot'] = 'idle';
  private status: RobotStatusSnapshot['status'] = 'idle';
  private current = 0;
  private total = 0;
  private skipped = 0;
  private errors = 0;
  private playersSaved = 0;
  private deadDetected = 0;
  private currentUrl = '';
  private subSitemapsCount = 0;
  private lastDiscoveredAt: string | null = null;
  private logs: string[] = [];
  private pauseRequested = false;
  private stopRequested = false;
  private autopilotTimer: ReturnType<typeof setTimeout> | null = null;
  private autopilotRunning = false;
  private preflightResult: PreflightTestSnapshot | null = null;

  constructor(db: MovieStorage) {
    this.db = db;
    this.addLog('Robots initialisés et prêts.');
  }

  private getWebhookUrl(): string | null {
    const raw = (process.env.ALERT_WEBHOOK_URL || '').trim();
    if (!raw) return null;
    try {
      return validatePublicHttpUrl(raw);
    } catch {
      return null;
    }
  }

  private async notifyUser(input: {
    level: 'success' | 'warning' | 'error' | 'info';
    stage: string;
    title: string;
    message: string;
    actionHint?: string | null;
    testedUrl?: string | null;
    playersFound?: number | null;
    sendWebhook?: boolean;
  }): Promise<RobotNotificationRecord> {
    const record = this.db.addNotification({
      level: input.level,
      stage: input.stage,
      title: input.title,
      message: input.message,
      action_hint: input.actionHint ?? null,
      tested_url: input.testedUrl ?? null,
      players_found: input.playersFound ?? null,
    });

    this.addLog(
      `[NOTIF ${input.level.toUpperCase()}] ${input.title} — ${input.message}${
        input.actionHint ? ` | À régler : ${input.actionHint}` : ''
      }`,
    );

    const webhookUrl = this.getWebhookUrl();
    if (webhookUrl && input.sendWebhook !== false) {
      const text = [
        `[MediaIndex · ${input.level.toUpperCase()}] ${input.title}`,
        input.message,
        input.actionHint ? `Action recommandée : ${input.actionHint}` : '',
        input.testedUrl ? `URL : ${input.testedUrl}` : '',
      ]
        .filter(Boolean)
        .join('\n');
      void fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: text, text }),
      }).catch(() => undefined);
    }

    return record;
  }

  private getSourceBaseUrl(): string | null {
    const raw = (process.env.SOURCE_BASE_URL || '').trim();
    if (!raw) return null;
    try {
      const normalized = normalizeBaseUrl(raw);
      validatePublicHttpUrl(normalized);
      return normalized;
    } catch {
      return null;
    }
  }

  private getServerCookie(): string | null {
    return sanitizeServerCookie(process.env.SOURCE_COOKIE);
  }

  getRuntimeConfig(): RobotRuntimeConfig {
    const baseUrl = this.getSourceBaseUrl();
    let sourceHost: string | null = null;
    if (baseUrl) {
      try {
        sourceHost = new URL(baseUrl).host;
      } catch {
        sourceHost = null;
      }
    }

    const cookieRaw = this.getServerCookie();
    const parsedCookies = cookieRaw
      ? parseCookiesForOrigin(cookieRaw, baseUrl || 'https://placeholder.example')
      : [];

    return {
      sourceConfigured: Boolean(baseUrl),
      sourceHost,
      cookieConfigured: Boolean(cookieRaw),
      cookieCount: parsedCookies.length,
      supabaseConfigured: this.db.isSupabaseConfigured(),
      chromiumAvailable: Boolean(detectChromiumExecutable()),
      webhookConfigured: Boolean(this.getWebhookUrl()),
    };
  }

  private addLog(message: string): void {
    const timeLabel = new Date().toTimeString().slice(0, 8);
    this.logs.push(`[${timeLabel}] ${message}`);
    if (this.logs.length > 300) {
      this.logs = this.logs.slice(-300);
    }
  }

  getStatusSnapshot(): RobotStatusSnapshot {
    const pendingUpdateCount = this.discoveredEntries.filter((entry) =>
      this.db.needsUpdate(entry.url, entry.lastmod),
    ).length;
    const autoCfg = this.db.getAutopilotConfig();
    const unreadNotificationsCount = this.db
      .listNotifications(50)
      .filter((n) => !n.read).length;

    return {
      activeRobot: this.activeRobot,
      status: this.status,
      current: this.current,
      total: this.total,
      skipped: this.skipped,
      errors: this.errors,
      playersSaved: this.playersSaved,
      deadDetected: this.deadDetected,
      currentUrl: this.currentUrl,
      sitemapSummary: {
        subSitemapsCount: this.subSitemapsCount,
        totalDiscovered: this.discoveredEntries.length,
        pendingUpdateCount,
        lastDiscoveredAt: this.lastDiscoveredAt,
      },
      autopilot: {
        enabled: autoCfg.enabled,
        runningCycle: this.autopilotRunning,
        intervalMinutes: autoCfg.interval_minutes,
        runHealthCheck: autoCfg.run_health_check,
        engineMode: autoCfg.engine_mode,
        delayMinSec: autoCfg.delay_min_sec,
        delayMaxSec: autoCfg.delay_max_sec,
        lastRunAt: autoCfg.last_run_at,
        nextRunAt: autoCfg.next_run_at,
        preflight: this.preflightResult,
      },
      unreadNotificationsCount,
      logs: [...this.logs],
    };
  }

  private buildHeaders(referer?: string): Record<string, string> {
    const headers: Record<string, string> = {
      'User-Agent': randomUserAgent(),
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.8,*/*;q=0.7',
      'Accept-Language': 'fr-FR,fr;q=0.9,en;q=0.8',
    };
    if (referer) {
      headers.Referer = referer;
    }
    const cookie = this.getServerCookie();
    if (cookie) {
      headers.Cookie = cookie;
    }
    return headers;
  }

  private async checkDeadLink(
    iframeUrl: string,
    referer: string,
  ): Promise<{ statut: 'actif' | 'mort'; detail: string }> {
    try {
      const safeUrl = validatePublicHttpUrl(iframeUrl);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 9000);
      try {
        const resp = await fetch(safeUrl, {
          method: 'GET',
          headers: {
            'User-Agent': randomUserAgent(),
            Referer: referer,
            'Accept-Language': 'fr-FR,fr;q=0.9,en;q=0.8',
          },
          redirect: 'follow',
          signal: controller.signal,
        });
        const body = await resp.text();
        return evaluateDeadLinkResponse(resp.status, body);
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      return {
        statut: 'actif',
        detail: `Vérif différée (${err instanceof Error ? err.name : 'Timeout'})`,
      };
    }
  }

  // -------------------------------------------------------------------------
  // ROBOT 1 : DÉCOUVERTE SITEMAP XML (INDEX OU DIRECT)
  // -------------------------------------------------------------------------
  async discoverSitemap(): Promise<RobotStatusSnapshot['sitemapSummary']> {
    if (this.status === 'running' || this.status === 'paused') {
      throw new Error('Un autre robot est déjà en cours d’exécution.');
    }

    const baseUrl = this.getSourceBaseUrl();
    if (!baseUrl) {
      throw new Error(
        'Variable SOURCE_BASE_URL non configurée sur le serveur. Définissez-la dans vos variables d’environnement.',
      );
    }

    this.activeRobot = 'sitemap';
    this.status = 'running';
    this.current = 0;
    this.total = 0;
    this.errors = 0;
    const candidateSitemaps = [
      `${baseUrl}/sitemap.xml`,
      `${baseUrl}/sitemap_index.xml`,
      `${baseUrl}/wp-sitemap.xml`,
    ];
    this.currentUrl = candidateSitemaps[0];
    this.addLog(`Robot Sitemap démarré sur ${baseUrl}`);

    try {
      const sourceHost = new URL(baseUrl).host;
      let subSitemaps: string[] = [];
      let directEntries: SitemapEntry[] = [];
      let matchedEntrypoint: string | null = null;
      let lastHttpError: string | null = null;

      for (const candidate of candidateSitemaps) {
        this.currentUrl = candidate;
        try {
          const safeCandidate = validatePublicHttpUrl(candidate, sourceHost);
          const resp = await fetch(safeCandidate, { headers: this.buildHeaders(baseUrl) });
          if (!resp.ok) {
            lastHttpError = `HTTP ${resp.status} sur ${candidate}`;
            continue;
          }
          const xml = await resp.text();
          const parsedSubs = parseSitemapIndex(xml);
          const parsedDirect = parseMovieSitemap(xml);
          if (parsedSubs.length > 0 || parsedDirect.length > 0) {
            subSitemaps = parsedSubs;
            directEntries = parsedDirect;
            matchedEntrypoint = candidate;
            break;
          }
        } catch (err) {
          lastHttpError = err instanceof Error ? err.message : 'Erreur lecture sitemap';
        }
      }

      if (!matchedEntrypoint) {
        throw new Error(
          lastHttpError || 'Aucun sitemap XML valide trouvé (/sitemap.xml, /sitemap_index.xml ou /wp-sitemap.xml).',
        );
      }

      this.addLog(`Sitemap détecté : ${matchedEntrypoint}`);
      this.subSitemapsCount = subSitemaps.length > 0 ? subSitemaps.length : 1;
      this.total = subSitemaps.length > 0 ? subSitemaps.length : 1;

      const rawEntries: SitemapEntry[] = [];
      const seenUrls = new Set<string>();

      for (const entry of directEntries) {
        if (!seenUrls.has(entry.url)) {
          seenUrls.add(entry.url);
          rawEntries.push(entry);
        }
      }

      if (directEntries.length > 0) {
        this.current = 1;
        this.addLog(`  ↳ Sitemap direct : ${directEntries.length} fiche(s) trouvée(s)`);
      }

      if (subSitemaps.length > 0) {
        this.addLog(`Sous-sitemaps médias détectés : ${subSitemaps.length}`);
        for (let i = 0; i < subSitemaps.length; i += 1) {
          const smUrl = validatePublicHttpUrl(subSitemaps[i], sourceHost);
          this.current = i + 1;
          this.currentUrl = smUrl;
          try {
            const smResp = await fetch(smUrl, { headers: this.buildHeaders(baseUrl) });
            if (!smResp.ok) {
              this.errors += 1;
              this.addLog(`Erreur HTTP ${smResp.status} sur ${smUrl}`);
              continue;
            }
            const smXml = await smResp.text();
            const parsed = parseMovieSitemap(smXml);
            let localCount = 0;
            for (const entry of parsed) {
              if (!seenUrls.has(entry.url)) {
                seenUrls.add(entry.url);
                rawEntries.push(entry);
                localCount += 1;
              }
            }
            this.addLog(`  ↳ ${smUrl} : ${localCount} fiches trouvées`);
          } catch (err) {
            this.errors += 1;
            this.addLog(`  ↳ Erreur ${smUrl} : ${err instanceof Error ? err.message : 'Inconnue'}`);
          }
        }
      }

      // Si des URLs d'épisodes existent (/anime/nom/ep/), ignorer la fiche vitrine (/anime/nom/) sans épisode
      const allNormalizedPaths = rawEntries.map((e) => {
        try {
          return new URL(e.url).pathname.replace(/\/+$/, '');
        } catch {
          return e.url.replace(/\/+$/, '');
        }
      });
      const parentPrefixSet = new Set<string>();
      for (const p of allNormalizedPaths) {
        const parts = p.split('/').filter(Boolean);
        if (parts.length >= 3) {
          parentPrefixSet.add(`/${parts.slice(0, 2).join('/')}`);
        }
      }

      const allEntries = rawEntries.filter((entry, idx) => {
        const p = allNormalizedPaths[idx];
        const parts = p.split('/').filter(Boolean);
        if (parts.length === 2 && parentPrefixSet.has(p)) {
          return false;
        }
        return true;
      });

      this.discoveredEntries = allEntries;
      this.lastDiscoveredAt = new Date().toISOString();
      this.status = 'completed';
      this.activeRobot = 'idle';
      this.currentUrl = '';
      this.addLog(`Découverte terminée : ${allEntries.length} fiches (films/séries/animés) recensées.`);
      return this.getStatusSnapshot().sitemapSummary;
    } catch (err) {
      this.status = 'error';
      this.activeRobot = 'idle';
      this.addLog(`Erreur Robot Sitemap : ${err instanceof Error ? err.message : 'Échec inconnu'}`);
      throw err;
    }
  }

  // -------------------------------------------------------------------------
  // ROBOT 2 : EXTRACTION MULTI-LECTEURS (PLAYWRIGHT HYBRIDE + FALLBACK HTTP)
  // -------------------------------------------------------------------------
  private async extractMovieViaHttp(
    movieUrl: string,
    verifyDeadLinks: boolean,
  ): Promise<{
    mediaType: MediaType;
    titre: string;
    titreSerie: string | null;
    saison: number | null;
    episode: number | null;
    codeEpisode: string | null;
    annee: number | null;
    slug: string;
    cleTri: string;
    tmdbId: string | null;
    lecteurs: Array<PlayerUpsertInput & { detail: string }>;
  }> {
    const resp = await fetch(movieUrl, { headers: this.buildHeaders(movieUrl) });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status} lors du chargement de la fiche`);
    }
    const html = await resp.text();
    const $ = cheerio.load(html);
    const rawTitre =
      $('h1').first().text().trim() ||
      $('meta[property="og:title"]').attr('content')?.trim() ||
      $('title').first().text().trim() ||
      'Média sans titre';

    const tmdbMatch = html.match(/tmdb\s*[=:]\s*["']?(\d{2,10})/i);
    const pidMatch = html.match(/(?:pid|post_id)\s*[=:]\s*["']?(\d{1,10})/i);
    const yearMatch = html.match(/year\s*[=:]\s*["']?((?:19|20)\d{2})/i);
    const tmdbId = tmdbMatch?.[1] || null;
    const pid = pidMatch?.[1] || null;
    const yearHint = yearMatch ? Number(yearMatch[1]) : null;

    const selectedChapterText = $(
      'select.selectpicker_chapter option[selected], select.c-selectpicker option[selected]',
    )
      .first()
      .text()
      .trim();
    const episodeHint = /^\d{1,4}$/.test(selectedChapterText)
      ? Number(selectedChapterText)
      : null;

    const preNorm = classifyAndNormalizeMedia({
      rawTitle: rawTitre,
      url: movieUrl,
      yearHint,
      episodeHint,
    });
    const episodeLang = normalizeLanguage(`${rawTitre} ${movieUrl}`);

    const selectedHostLabel = $(
      'select.host-select option[selected], select.selectpicker.host-select option[selected], select.host-select option',
    )
      .first()
      .text()
      .trim();

    const lecteursMap = new Map<string, PlayerUpsertInput & { detail: string }>();

    // Iframes déjà présentes dans le DOM statique
    $('iframe').each((_, el) => {
      const rawSrc = ($(el).attr('src') || $(el).attr('data-src') || '').trim();
      if (!rawSrc || rawSrc.startsWith('about:')) return;
      const src = rawSrc.startsWith('//') ? `https:${rawSrc}` : rawSrc;
      if (src.startsWith('http') && !isIgnoredIframeUrl(src) && !lecteursMap.has(src)) {
        const playerInfo = normalizePlayerInfo({
          rawServerLabel: selectedHostLabel ? 'Serveur 1' : 'Serveur DOM',
          rawItemLabel: selectedHostLabel || undefined,
          urlIframe: src,
          fallbackLang: episodeLang,
        });
        lecteursMap.set(src, {
          nom_serveur: playerInfo.nom_serveur,
          fournisseur: playerInfo.fournisseur,
          langue: playerInfo.langue,
          url_iframe: src,
          statut: 'actif',
          detail: 'HTML initial',
        });
      }
    });

    // Tentative d'appel direct /wp-json/coflix/v1/resolve si TMDB/PID détectés
    if (tmdbId) {
      const origin = new URL(movieUrl).origin;
      const resolveType = preNorm.media_type === 'film' ? 'movie' : 'tv';
      const resolveUrl = `${origin}/wp-json/coflix/v1/resolve?tmdb=${encodeURIComponent(tmdbId)}&type=${resolveType}${
        pid ? `&pid=${encodeURIComponent(pid)}` : ''
      }`;
      try {
        const resolveResp = await fetch(resolveUrl, { headers: this.buildHeaders(movieUrl) });
        if (resolveResp.ok) {
          const resolveJson = (await resolveResp.json()) as Record<string, unknown>;
          const key = typeof resolveJson.k === 'string' ? resolveJson.k : null;
          const items = Array.isArray(resolveJson.items)
            ? resolveJson.items
            : Array.isArray(resolveJson.players)
              ? resolveJson.players
              : [];

          for (let idx = 0; idx < items.length; idx += 1) {
            const item = items[idx] as Record<string, unknown>;
            const directUrl = extractIframeFromPayload(item);
            let finalUrl = directUrl;

            if (!finalUrl && key) {
              const playUrl = `${origin}/wp-json/coflix/v1/play?k=${encodeURIComponent(key)}&i=${idx}`;
              const playResp = await fetch(playUrl, { headers: this.buildHeaders(movieUrl) });
              if (playResp.ok) {
                const playData = await playResp.json();
                finalUrl = extractIframeFromPayload(playData);
              }
            }

            if (finalUrl && !isIgnoredIframeUrl(finalUrl) && !lecteursMap.has(finalUrl)) {
              const rawServer = String(item.server || `Serveur ${idx + 1}`);
              const rawItem = String(item.label || item.name || item.lang || '');
              const playerInfo = normalizePlayerInfo({
                rawServerLabel: rawServer,
                rawItemLabel: rawItem,
                urlIframe: finalUrl,
              });
              lecteursMap.set(finalUrl, {
                nom_serveur: playerInfo.nom_serveur,
                fournisseur: playerInfo.fournisseur,
                langue: playerInfo.langue,
                url_iframe: finalUrl,
                statut: 'actif',
                detail: 'API resolve/play',
              });
            }
          }
        }
      } catch {
        // Fallback silencieux si resolve non exposé en GET direct
      }
    }

    const lecteurs = sortLecteursDeterministically(Array.from(lecteursMap.values()));
    if (verifyDeadLinks) {
      for (const l of lecteurs) {
        const res = await this.checkDeadLink(l.url_iframe, movieUrl);
        l.statut = res.statut;
        l.detail = res.detail;
      }
    }

    return {
      mediaType: preNorm.media_type,
      titre: preNorm.titre,
      titreSerie: preNorm.titre_serie,
      saison: preNorm.saison,
      episode: preNorm.episode,
      codeEpisode: preNorm.code_episode,
      annee: preNorm.annee,
      slug: preNorm.slug,
      cleTri: preNorm.cle_tri,
      tmdbId,
      lecteurs: sortLecteursDeterministically(lecteurs),
    };
  }

  private async extractMovieWithPlaywrightContext(
    context: BrowserContext,
    movieUrl: string,
    verifyDeadLinks: boolean,
  ): Promise<{
    mediaType: MediaType;
    titre: string;
    titreSerie: string | null;
    saison: number | null;
    episode: number | null;
    codeEpisode: string | null;
    annee: number | null;
    slug: string;
    cleTri: string;
    tmdbId: string | null;
    lecteurs: Array<PlayerUpsertInput & { detail: string }>;
  }> {
    const page = await context.newPage();

    const closePopup = (newPage: Page): void => {
      if (newPage !== page) {
        void newPage.close().catch(() => undefined);
      }
    };
    context.on('page', closePopup);

    let tmdbId: string | null = null;
    let resolveMediaHint: MediaType | null = null;
    let resolveYearHint: number | null = null;
    let resolvePayload: unknown = null;
    const latestPlayUrls: string[] = [];
    const networkDeadUrls = new Set<string>();

    const pageOrigin = new URL(movieUrl).origin;
    const onResponse = async (resp: Response): Promise<void> => {
      const respUrl = resp.url();
      try {
        if (respUrl.includes('/wp-json/coflix/v1/resolve')) {
          const parsedParams = extractResolveParamsFromUrl(respUrl);
          if (parsedParams.tmdbId) tmdbId = parsedParams.tmdbId;
          if (parsedParams.mediaHint) resolveMediaHint = parsedParams.mediaHint;
          if (parsedParams.year) resolveYearHint = parsedParams.year;
          if (resp.status() === 200) {
            resolvePayload = await resp.json().catch(() => null);
          }
        } else if (respUrl.includes('/wp-json/coflix/v1/play')) {
          if (resp.status() === 200) {
            const rawText = await resp.text().catch(() => '');
            let parsedData: unknown = rawText;
            try {
              parsedData = JSON.parse(rawText);
            } catch {
              // Keep raw string
            }
            const embedUrl = extractIframeFromPayload(parsedData);
            if (embedUrl) {
              latestPlayUrls.push(embedUrl);
            }
          }
        } else if (resp.request().resourceType() === 'sub_frame') {
          const parentFrame = resp.frame().parentFrame();
          if (parentFrame === page.mainFrame()) {
            if (resp.status() === 404 || resp.status() === 410) {
              networkDeadUrls.add(respUrl);
            }
            if (
              !isIgnoredIframeUrl(respUrl) &&
              !isContainerIframeUrl(respUrl) &&
              !respUrl.startsWith(pageOrigin)
            ) {
              latestPlayUrls.push(respUrl);
            }
          }
        } else if (
          (resp.status() === 404 || resp.status() === 410) &&
          resp.request().resourceType() === 'document'
        ) {
          networkDeadUrls.add(respUrl);
        }
      } catch {
        // Ignore response parsing errors
      }
    };

    page.on('response', onResponse);

    try {
      await page.goto(movieUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
      await page
        .waitForResponse((r) => r.url().includes('/wp-json/coflix/v1/resolve'), { timeout: 6000 })
        .catch(() => undefined);
      await page.waitForTimeout(1500);

      const pageMeta = await page
        .evaluate(() => {
          const h1 = document.querySelector('h1')?.textContent?.trim();
          const og = document
            .querySelector('meta[property="og:title"]')
            ?.getAttribute('content')
            ?.trim();
          const chapterSelect = document.querySelector(
            'select.selectpicker_chapter, select.c-selectpicker',
          ) as HTMLSelectElement | null;
          const chapterOpt = chapterSelect?.options[chapterSelect.selectedIndex]?.textContent?.trim();
          return {
            title: h1 || og || document.title.trim() || 'Média sans titre',
            chapterOpt: chapterOpt || '',
          };
        })
        .catch(() => ({ title: 'Média sans titre', chapterOpt: '' }));

      const rawTitre = pageMeta.title;
      const episodeHint = /^\d{1,4}$/.test(pageMeta.chapterOpt)
        ? Number(pageMeta.chapterOpt)
        : null;
      const episodeLang = normalizeLanguage(`${rawTitre} ${movieUrl}`);

      const norm = classifyAndNormalizeMedia({
        rawTitle: rawTitre,
        url: movieUrl,
        mediaHint: resolveMediaHint,
        yearHint: resolveYearHint,
        episodeHint,
      });

      const readMainDomIframes = async (): Promise<string[]> => {
        const collected: string[] = [];
        const seen = new Set<string>();
        try {
          const directUrls = await page.mainFrame().evaluate(() => {
            const urls: string[] = [];
            document.querySelectorAll('iframe').forEach((el) => {
              const raw = (el.getAttribute('src') || el.getAttribute('data-src') || '').trim();
              if (!raw || raw.startsWith('about:')) return;
              urls.push(raw.startsWith('//') ? `https:${raw}` : raw);
            });
            return urls;
          });
          for (const candidate of directUrls) {
            if (!isIgnoredIframeUrl(candidate) && !seen.has(candidate)) {
              seen.add(candidate);
              collected.push(candidate);
            }
          }
        } catch {
          // Ignore DOM evaluation error
        }
        return collected;
      };

      const readAllFrameIframes = async (): Promise<string[]> => {
        const directMain = await readMainDomIframes();
        const collected: string[] = [...directMain];
        const seen = new Set<string>(directMain);

        // Explorer les frames enfants directs uniquement s'ils sont des conteneurs (embed.php/video.php)
        // ou si aucune iframe externe directe n'a été trouvée dans le mainFrame
        const nonContainerMainCount = directMain.filter((u) => !isContainerIframeUrl(u)).length;
        for (const frame of page.frames()) {
          if (frame === page.mainFrame() || frame.parentFrame() !== page.mainFrame()) {
            continue;
          }
          const frameUrl = frame.url();
          if (
            nonContainerMainCount === 0 &&
            frameUrl &&
            !isIgnoredIframeUrl(frameUrl) &&
            !frameUrl.startsWith(pageOrigin) &&
            !seen.has(frameUrl)
          ) {
            seen.add(frameUrl);
            collected.push(frameUrl);
          }

          if (isContainerIframeUrl(frameUrl)) {
            try {
              const innerUrls = await frame.evaluate(() => {
                const urls: string[] = [];
                document.querySelectorAll('iframe').forEach((el) => {
                  const raw = (el.getAttribute('src') || el.getAttribute('data-src') || '').trim();
                  if (!raw || raw.startsWith('about:')) return;
                  urls.push(raw.startsWith('//') ? `https:${raw}` : raw);
                });
                return urls;
              });
              for (const candidate of innerUrls) {
                if (!isIgnoredIframeUrl(candidate) && !seen.has(candidate)) {
                  seen.add(candidate);
                  collected.push(candidate);
                }
              }
            } catch {
              // Cross-origin frame
            }
          }
        }
        return collected;
      };

      const lecteursMap = new Map<string, PlayerUpsertInput & { detail: string }>();

      const registerCapturedUrl = async (
        capturedUrl: string | null,
        rawServerLabel: string,
        rawItemLabel?: string,
      ): Promise<void> => {
        if (!capturedUrl || isIgnoredIframeUrl(capturedUrl) || lecteursMap.has(capturedUrl)) return;
        const playerInfo = normalizePlayerInfo({
          rawServerLabel,
          rawItemLabel,
          urlIframe: capturedUrl,
          fallbackLang: episodeLang,
        });
        let statut: 'actif' | 'mort' = networkDeadUrls.has(capturedUrl) ? 'mort' : 'actif';
        let detail = statut === 'mort' ? 'HTTP 404/410 réseau' : 'OK';
        if (statut === 'actif' && verifyDeadLinks) {
          const res = await this.checkDeadLink(capturedUrl, movieUrl);
          statut = res.statut;
          detail = res.detail;
        }
        lecteursMap.set(capturedUrl, {
          nom_serveur: playerInfo.nom_serveur,
          fournisseur: playerInfo.fournisseur,
          langue: playerInfo.langue,
          url_iframe: capturedUrl,
          statut,
          detail,
        });
      };

      const resolveBestIframeAfterClick = async (
        prevPlayCount: number,
        prevFrames: Set<string>,
      ): Promise<string[]> => {
        await page.waitForTimeout(2800);
        const nowFrames = await readAllFrameIframes();
        const freshFrames = nowFrames.filter((u) => !prevFrames.has(u));
        const candidates: string[] = [];

        const nonContainers = freshFrames.filter((u) => !isContainerIframeUrl(u));
        if (nonContainers.length > 0) {
          candidates.push(...nonContainers);
        }

        if (latestPlayUrls.length > prevPlayCount) {
          const playUrl = latestPlayUrls[latestPlayUrls.length - 1];
          if (!isContainerIframeUrl(playUrl) || candidates.length === 0) {
            candidates.push(playUrl);
          }
        }

        if (candidates.length === 0 && freshFrames.length > 0) {
          candidates.push(...freshFrames);
        }
        if (candidates.length === 0 && nowFrames.length > 0) {
          const fallbackNonContainer = nowFrames.filter((u) => !isContainerIframeUrl(u));
          candidates.push(
            fallbackNonContainer.length > 0
              ? fallbackNonContainer[fallbackNonContainer.length - 1]
              : nowFrames[nowFrames.length - 1],
          );
        }
        return Array.from(new Set(candidates));
      };

      // ---------------------------------------------------------------------
      // STRATÉGIE A : Sélecteur Madara <select class="selectpicker host-select">
      // ---------------------------------------------------------------------
      const hostSelect = page.locator('select.host-select, select.selectpicker.host-select').first();
      const hasHostSelect = (await hostSelect.count()) > 0;

      if (hasHostSelect) {
        const hostOptions = await hostSelect
          .evaluate((el) => {
            const sel = el as HTMLSelectElement;
            return Array.from(sel.options).map((opt, index) => ({
              index,
              value: opt.value,
              label: (opt.textContent || '').replace(/\s+/g, ' ').trim(),
              selected: opt.selected,
            }));
          })
          .catch(() => []);

        const validOptions = hostOptions.filter(
          (o) => o.label && !/choisir|select|aucun/i.test(o.label),
        );

        const initialOpt = validOptions.find((o) => o.selected) || validOptions[0];
        const initialFrames = (await readAllFrameIframes()).filter((u) => !isContainerIframeUrl(u));
        if (initialOpt && initialFrames.length > 0) {
          for (const frameSrc of initialFrames) {
            await registerCapturedUrl(
              frameSrc,
              `Serveur ${initialOpt.index + 1}`,
              initialOpt.label,
            );
          }
        }

        for (const opt of validOptions) {
          if (initialOpt && opt.index === initialOpt.index && initialFrames.length > 0) {
            continue;
          }

          try {
            const prevDomIframes = new Set(await readAllFrameIframes());
            const prevPlayCount = latestPlayUrls.length;

            await hostSelect.evaluate((el, idx) => {
              const sel = el as HTMLSelectElement;
              sel.selectedIndex = idx;
              sel.dispatchEvent(new Event('change', { bubbles: true }));
              const win = window as unknown as {
                jQuery?: (node: Element) => {
                  val: (v: string) => { trigger: (ev: string) => void };
                  trigger: (ev: string) => void;
                };
              };
              if (win.jQuery && sel.options[idx]) {
                try {
                  win.jQuery(sel).val(sel.options[idx].value).trigger('change');
                } catch {
                  // Ignore jQuery trigger issue
                }
              }
            }, opt.index);

            let capturedForOpt: string[] = [];
            for (let attempt = 0; attempt < 10; attempt += 1) {
              await page.waitForTimeout(350);
              const nowFrames = (await readAllFrameIframes()).filter(
                (u) => !isContainerIframeUrl(u),
              );
              const fresh = nowFrames.filter((u) => !prevDomIframes.has(u));
              if (fresh.length > 0) {
                capturedForOpt = fresh;
                break;
              }
              if (latestPlayUrls.length > prevPlayCount) {
                const latest = latestPlayUrls[latestPlayUrls.length - 1];
                if (!prevDomIframes.has(latest)) {
                  capturedForOpt = [latest];
                  break;
                }
              }
              if (attempt === 4) {
                // Fallback clic sur le menu bootstrap-select visible
                const bsToggle = page
                  .locator('div.bootstrap-select button.dropdown-toggle')
                  .first();
                if ((await bsToggle.count()) > 0 && (await bsToggle.isVisible())) {
                  await bsToggle.click({ timeout: 2500 }).catch(() => undefined);
                  const bsItem = page
                    .locator(
                      'div.bootstrap-select.open ul.dropdown-menu li a, div.bootstrap-select.show .dropdown-menu a, div.bootstrap-select.open .dropdown-item, div.bootstrap-select.show .dropdown-item',
                    )
                    .nth(opt.index);
                  await bsItem.click({ timeout: 2500 }).catch(() => undefined);
                }
              }
            }

            if (capturedForOpt.length === 0) {
              const fallbackNow = (await readAllFrameIframes()).filter(
                (u) => !isContainerIframeUrl(u) && !lecteursMap.has(u),
              );
              capturedForOpt = fallbackNow;
            }

            for (const capturedUrl of capturedForOpt) {
              await registerCapturedUrl(capturedUrl, `Serveur ${opt.index + 1}`, opt.label);
            }
          } catch {
            continue;
          }
        }
      }

      // ---------------------------------------------------------------------
      // STRATÉGIE B : Menus serveurs Coflix (button.cfp-menu-btn / cfp-item)
      // ---------------------------------------------------------------------
      const menuButtons = page.locator('button.cfp-menu-btn');
      const menuCount = await menuButtons.count();

      if (menuCount > 0) {
        for (let m = 0; m < menuCount; m += 1) {
          const menuBtn = menuButtons.nth(m);
          const serverLabel = ((await menuBtn.innerText().catch(() => '')) || `Serveur ${m + 1}`)
            .replace(/\s+/g, ' ')
            .trim();

          try {
            await menuBtn.click({ timeout: 5000 });
            await page.waitForTimeout(450);
          } catch {
            continue;
          }

          let activeItems = page.locator('div.cfp-menu.has-active button.cfp-item');
          if ((await activeItems.count()) === 0) {
            activeItems = page.locator('button.cfp-item:visible');
          }

          const itemsCount = await activeItems.count();
          for (let i = 0; i < itemsCount; i += 1) {
            const itemBtn = activeItems.nth(i);
            try {
              if (!(await itemBtn.isVisible())) {
                await menuBtn.click({ timeout: 3000 });
                await page.waitForTimeout(300);
              }

              const itemText = ((await itemBtn.innerText().catch(() => '')) || `Lecteur ${i + 1}`)
                .replace(/\s+/g, ' ')
                .trim();

              const prevPlayCount = latestPlayUrls.length;
              const prevDomIframes = new Set(await readAllFrameIframes());

              await itemBtn.click({ timeout: 5000 });
              const resolvedUrls = await resolveBestIframeAfterClick(prevPlayCount, prevDomIframes);

              for (const capturedUrl of resolvedUrls) {
                await registerCapturedUrl(capturedUrl, serverLabel, itemText);
              }
            } catch {
              continue;
            }
          }
        }
      } else if (!hasHostSelect) {
        const directItems = page.locator('button.cfp-item');
        const directCount = await directItems.count();
        for (let i = 0; i < directCount; i += 1) {
          const itemBtn = directItems.nth(i);
          try {
            const itemText = ((await itemBtn.innerText().catch(() => '')) || `Lecteur ${i + 1}`)
              .replace(/\s+/g, ' ')
              .trim();
            const prevPlayCount = latestPlayUrls.length;
            const prevDomIframes = new Set(await readAllFrameIframes());
            await itemBtn.click({ timeout: 5000 });
            const resolvedUrls = await resolveBestIframeAfterClick(prevPlayCount, prevDomIframes);
            for (const capturedUrl of resolvedUrls) {
              await registerCapturedUrl(capturedUrl, `Serveur ${i + 1}`, itemText);
            }
          } catch {
            continue;
          }
        }
      }

      if (lecteursMap.size === 0) {
        for (const frameSrc of await readAllFrameIframes()) {
          if (!isContainerIframeUrl(frameSrc)) {
            await registerCapturedUrl(frameSrc, 'Serveur Iframe');
          }
        }
      }

      const resolveExtra = extractIframeFromPayload(resolvePayload);
      if (resolveExtra) {
        await registerCapturedUrl(resolveExtra, 'API Resolve');
      }

      return {
        mediaType: norm.media_type,
        titre: norm.titre,
        titreSerie: norm.titre_serie,
        saison: norm.saison,
        episode: norm.episode,
        codeEpisode: norm.code_episode,
        annee: norm.annee,
        slug: norm.slug,
        cleTri: norm.cle_tri,
        tmdbId,
        lecteurs: sortLecteursDeterministically(Array.from(lecteursMap.values())),
      };
    } finally {
      context.off('page', closePopup);
      page.off('response', onResponse);
      await page.close().catch(() => undefined);
    }
  }

  private async launchPlaywrightBrowser(
    targetOrigin?: string,
  ): Promise<{ browser: Browser; context: BrowserContext }> {
    const executablePath = detectChromiumExecutable();
    if (!executablePath) {
      throw new Error('Binaire Chromium introuvable.');
    }

    const browser = await chromium.launch({
      executablePath,
      headless: true,
      args: [
        '--disable-blink-features=AutomationControlled',
        '--no-sandbox',
        '--disable-dev-shm-usage',
      ],
    });

    const context = await browser.newContext({
      userAgent: randomUserAgent(),
      viewport: { width: 1366, height: 900 },
      locale: 'fr-FR',
      timezoneId: 'Europe/Paris',
    });

    await context.addInitScript(
      "Object.defineProperty(navigator, 'webdriver', { get: () => undefined });",
    );

    const cookie = this.getServerCookie();
    const effectiveOrigin = targetOrigin || this.getSourceBaseUrl();
    if (cookie && effectiveOrigin) {
      const browserCookies = parseCookiesForOrigin(cookie, effectiveOrigin);
      if (browserCookies.length > 0) {
        await context.addCookies(browserCookies);
      }
    }

    return { browser, context };
  }

  async testSingleMovie(
    rawMovieUrl: string,
    options: { engineMode?: 'playwright' | 'http'; verifyDeadLinks?: boolean } = {},
  ): Promise<SingleMovieResult> {
    const baseUrl = this.getSourceBaseUrl();
    const allowedHost = baseUrl ? new URL(baseUrl).host : null;
    const safeUrl = validatePublicHttpUrl(rawMovieUrl, allowedHost);
    const verifyDeadLinks = options.verifyDeadLinks ?? true;
    const preferPlaywright = (options.engineMode || 'playwright') === 'playwright';
    const hasChromium = Boolean(detectChromiumExecutable());

    this.addLog(`Test unitaire lancé sur ${safeUrl}`);

    let extracted: {
      mediaType: MediaType;
      titre: string;
      titreSerie: string | null;
      saison: number | null;
      episode: number | null;
      codeEpisode: string | null;
      annee: number | null;
      slug: string;
      cleTri: string;
      tmdbId: string | null;
      lecteurs: Array<PlayerUpsertInput & { detail: string }>;
    };

    if (preferPlaywright && hasChromium) {
      const { browser, context } = await this.launchPlaywrightBrowser(new URL(safeUrl).origin);
      try {
        extracted = await this.extractMovieWithPlaywrightContext(context, safeUrl, verifyDeadLinks);
      } finally {
        await context.close().catch(() => undefined);
        await browser.close().catch(() => undefined);
      }
    } else {
      extracted = await this.extractMovieViaHttp(safeUrl, verifyDeadLinks);
    }

    const filmMeta = {
      media_type: extracted.mediaType,
      titre_serie: extracted.titreSerie,
      saison: extracted.saison,
      episode: extracted.episode,
      code_episode: extracted.codeEpisode,
      annee: extracted.annee,
      slug: extracted.slug,
      cle_tri: extracted.cleTri,
    };

    const filmId = this.db.upsertFilm(extracted.titre, extracted.tmdbId, safeUrl, null, filmMeta);
    this.db.saveLecteurs(filmId, extracted.lecteurs);
    const syncRes = await this.db.syncFilmToSupabase(
      extracted.titre,
      extracted.tmdbId,
      safeUrl,
      null,
      extracted.lecteurs,
      filmMeta,
    );

    if (this.db.isSupabaseConfigured()) {
      if (syncRes.synced) {
        this.addLog(`  ↳ Supabase synchronisé (${syncRes.savedLecteurs} lecteur(s)).`);
      } else if (syncRes.error) {
        this.addLog(`  ⚠ Échec synchro Supabase : ${syncRes.error}`);
      }
    }

    this.addLog(
      `Test terminé : "${extracted.titre}" [${extracted.mediaType}] (TMDB: ${extracted.tmdbId || 'N/A'}) — ${extracted.lecteurs.length} lecteur(s)`,
    );

    return {
      media_type: extracted.mediaType,
      titre: extracted.titre,
      titre_serie: extracted.titreSerie,
      code_episode: extracted.codeEpisode,
      annee: extracted.annee,
      tmdbId: extracted.tmdbId,
      urlSource: safeUrl,
      lecteurs: extracted.lecteurs,
      supabaseSynced: syncRes.synced,
    };
  }

  startBatchScrape(options: BatchScrapeOptions): void {
    if (this.status === 'running' || this.status === 'paused') {
      throw new Error('Un robot est déjà actif.');
    }
    if (this.discoveredEntries.length === 0) {
      throw new Error('Aucun film découvert. Lancez d’abord le Robot Sitemap XML.');
    }

    this.activeRobot = 'extractor';
    this.status = 'running';
    this.pauseRequested = false;
    this.stopRequested = false;
    this.current = 0;
    this.total = this.discoveredEntries.length;
    this.skipped = 0;
    this.errors = 0;
    this.playersSaved = 0;
    this.deadDetected = 0;
    this.currentUrl = '';

    void this.runBatchLoop({ ...options, autoPreflight: options.autoPreflight ?? true });
  }

  private async runBatchLoop(options: BatchScrapeOptions): Promise<{ preflightOk: boolean }> {
    const entries = [...this.discoveredEntries];
    const usePlaywright =
      options.engineMode === 'playwright' && Boolean(detectChromiumExecutable());
    const runPreflight = options.autoPreflight !== false;

    this.activeRobot = 'extractor';
    this.status = 'running';
    this.pauseRequested = false;
    this.stopRequested = false;
    this.current = 0;
    this.total = entries.length;
    this.skipped = 0;
    this.errors = 0;
    this.playersSaved = 0;
    this.deadDetected = 0;
    this.currentUrl = '';

    this.addLog(
      `Robot Extracteur démarré (${usePlaywright ? 'Playwright Hybride' : 'HTTP/API Rapide'}) sur ${entries.length} fiches.`,
    );

    let browser: Browser | null = null;
    let context: BrowserContext | null = null;
    let preflightChecked = !runPreflight;
    let preflightOk = true;

    try {
      if (usePlaywright) {
        const launched = await this.launchPlaywrightBrowser();
        browser = launched.browser;
        context = launched.context;
      }

      const pendingCountTotal = entries.filter(
        (e) => options.forceRescan || this.db.needsUpdate(e.url, e.lastmod),
      ).length;

      for (let i = 0; i < entries.length; i += 1) {
        if (this.stopRequested) {
          this.status = 'stopped';
          this.addLog('Arrêt du Robot Extracteur confirmé.');
          break;
        }

        while (this.pauseRequested && !this.stopRequested) {
          this.status = 'paused';
          await sleep(400);
        }

        if (this.stopRequested) {
          this.status = 'stopped';
          break;
        }

        this.status = 'running';
        const entry = entries[i];
        this.current = i + 1;
        this.currentUrl = entry.url;

        if (!options.forceRescan && !this.db.needsUpdate(entry.url, entry.lastmod)) {
          this.skipped += 1;
          continue;
        }

        const isPreflightEntry = !preflightChecked;
        if (isPreflightEntry) {
          this.addLog(`Test automatique initial sur la 1ère fiche : ${entry.url}`);
        }

        try {
          const extracted =
            usePlaywright && context
              ? await this.extractMovieWithPlaywrightContext(
                  context,
                  entry.url,
                  options.verifyDeadLinks,
                )
              : await this.extractMovieViaHttp(entry.url, options.verifyDeadLinks);

          if (isPreflightEntry && extracted.lecteurs.length === 0) {
            preflightChecked = true;
            preflightOk = false;
            this.errors += 1;
            const diag = diagnosePreflightFailure({
              playersCount: 0,
              url: entry.url,
            });
            this.preflightResult = {
              ok: false,
              titre: extracted.titre,
              url: entry.url,
              playersCount: 0,
              title: diag.title,
              message: diag.message,
              actionHint: diag.actionHint,
              testedAt: new Date().toISOString(),
            };
            await this.notifyUser({
              level: 'error',
              stage: 'preflight',
              title: diag.title,
              message: diag.message,
              actionHint: diag.actionHint,
              testedUrl: entry.url,
              playersFound: 0,
            });
            this.status = 'error';
            return { preflightOk: false };
          }

          const filmMeta = {
            media_type: extracted.mediaType,
            titre_serie: extracted.titreSerie,
            saison: extracted.saison,
            episode: extracted.episode,
            code_episode: extracted.codeEpisode,
            annee: extracted.annee,
            slug: extracted.slug,
            cle_tri: extracted.cleTri,
          };

          const filmId = this.db.upsertFilm(
            extracted.titre,
            extracted.tmdbId,
            entry.url,
            entry.lastmod,
            filmMeta,
          );
          const savedCount = this.db.saveLecteurs(filmId, extracted.lecteurs);
          this.playersSaved += savedCount;
          this.deadDetected += extracted.lecteurs.filter((l) => l.statut === 'mort').length;

          const syncRes = await this.db.syncFilmToSupabase(
            extracted.titre,
            extracted.tmdbId,
            entry.url,
            entry.lastmod,
            extracted.lecteurs,
            filmMeta,
          );

          if (isPreflightEntry) {
            preflightChecked = true;
            if (this.db.isSupabaseConfigured() && !syncRes.synced && syncRes.error) {
              preflightOk = false;
              this.errors += 1;
              const diag = diagnosePreflightFailure({
                playersCount: savedCount,
                supabaseError: syncRes.error,
                url: entry.url,
              });
              this.preflightResult = {
                ok: false,
                titre: extracted.titre,
                url: entry.url,
                playersCount: savedCount,
                title: diag.title,
                message: diag.message,
                actionHint: diag.actionHint,
                testedAt: new Date().toISOString(),
              };
              await this.notifyUser({
                level: 'error',
                stage: 'preflight',
                title: diag.title,
                message: diag.message,
                actionHint: diag.actionHint,
                testedUrl: entry.url,
                playersFound: savedCount,
              });
              this.status = 'error';
              return { preflightOk: false };
            }

            preflightOk = true;
            const remaining = Math.max(0, pendingCountTotal - 1);
            const msg =
              remaining > 0
                ? `« ${extracted.titre} » extrait avec ${savedCount} lecteur(s). Le robot continue automatiquement sur ${remaining} fiche(s) restante(s).`
                : `« ${extracted.titre} » extrait avec ${savedCount} lecteur(s).`;
            this.preflightResult = {
              ok: true,
              titre: extracted.titre,
              url: entry.url,
              playersCount: savedCount,
              title: `Test initial réussi (${savedCount} lecteur(s))`,
              message: msg,
              testedAt: new Date().toISOString(),
            };
            await this.notifyUser({
              level: 'success',
              stage: 'preflight',
              title: `Test initial réussi — ${extracted.titre}`,
              message: msg,
              testedUrl: entry.url,
              playersFound: savedCount,
            });
          }

          const syncSuffix = this.db.isSupabaseConfigured()
            ? syncRes.synced
              ? ' · Supabase OK'
              : ` · Supabase erreur (${syncRes.error || 'inconnue'})`
            : '';

          this.addLog(
            `[${this.current}/${this.total}] ${extracted.titre} — ${savedCount} lecteur(s)${syncSuffix}`,
          );
        } catch (err) {
          this.errors += 1;
          const errMsg = err instanceof Error ? err.message : 'Échec';

          if (isPreflightEntry) {
            preflightChecked = true;
            preflightOk = false;
            const diag = diagnosePreflightFailure({
              errorMessage: errMsg,
              url: entry.url,
            });
            this.preflightResult = {
              ok: false,
              url: entry.url,
              playersCount: 0,
              title: diag.title,
              message: diag.message,
              actionHint: diag.actionHint,
              testedAt: new Date().toISOString(),
            };
            await this.notifyUser({
              level: 'error',
              stage: 'preflight',
              title: diag.title,
              message: diag.message,
              actionHint: diag.actionHint,
              testedUrl: entry.url,
              playersFound: 0,
            });
            this.status = 'error';
            return { preflightOk: false };
          }

          this.addLog(`Erreur [${this.current}/${this.total}] ${entry.url} : ${errMsg}`);
        }

        if (i < entries.length - 1 && !this.stopRequested) {
          const minMs = Math.max(0.5, options.delayMinSec) * 1000;
          const maxMs = Math.max(minMs, options.delayMaxSec * 1000);
          const delayMs = minMs + Math.random() * (maxMs - minMs);
          await sleep(delayMs);
        }
      }

      if (!this.stopRequested) {
        this.status = 'completed';
        const summaryMsg = `Extraction terminée : ${this.playersSaved} lecteur(s) sauvé(s), ${this.skipped} ignoré(s), ${this.errors} erreur(s).`;
        this.addLog(summaryMsg);
        if (this.playersSaved > 0 || this.errors > 0) {
          await this.notifyUser({
            level: this.errors > 0 && this.playersSaved === 0 ? 'warning' : 'success',
            stage: 'batch',
            title: 'Cycle d’extraction terminé',
            message: summaryMsg,
            playersFound: this.playersSaved,
          });
        }
      }
      return { preflightOk };
    } catch (err) {
      this.status = 'error';
      const errMsg = err instanceof Error ? err.message : 'Échec';
      this.addLog(`Erreur critique Robot Extracteur : ${errMsg}`);
      const diag = diagnosePreflightFailure({ errorMessage: errMsg });
      await this.notifyUser({
        level: 'error',
        stage: 'batch',
        title: diag.title,
        message: diag.message,
        actionHint: diag.actionHint,
      });
      return { preflightOk: false };
    } finally {
      this.activeRobot = 'idle';
      this.currentUrl = '';
      if (context) await context.close().catch(() => undefined);
      if (browser) await browser.close().catch(() => undefined);
    }
  }

  // -------------------------------------------------------------------------
  // ROBOT 3 : VÉRIFICATEUR DE LIENS MORTS
  // -------------------------------------------------------------------------
  startHealthCheck(onlyActive = false): void {
    if (this.status === 'running' || this.status === 'paused') {
      throw new Error('Un robot est déjà actif.');
    }

    const allLecteurs = this.db.getAllLecteurs();
    const targets = onlyActive
      ? allLecteurs.filter((l) => l.statut === 'actif')
      : allLecteurs;

    if (targets.length === 0) {
      throw new Error('Aucun lecteur enregistré à vérifier.');
    }

    this.activeRobot = 'health_check';
    this.status = 'running';
    this.pauseRequested = false;
    this.stopRequested = false;
    this.current = 0;
    this.total = targets.length;
    this.skipped = 0;
    this.errors = 0;
    this.playersSaved = 0;
    this.deadDetected = 0;
    this.currentUrl = '';

    void this.runHealthCheckLoop(targets);
  }

  private async runHealthCheckLoop(
    targets: Array<{ id: number; url_iframe: string; url_source: string; nom_serveur: string }>,
  ): Promise<void> {
    this.addLog(`Robot Vérificateur démarré sur ${targets.length} lecteur(s).`);

    try {
      for (let i = 0; i < targets.length; i += 1) {
        if (this.stopRequested) {
          this.status = 'stopped';
          this.addLog('Arrêt du Robot Vérificateur.');
          break;
        }

        const target = targets[i];
        this.current = i + 1;
        this.currentUrl = target.url_iframe;

        // Ne pas faire d'appels réseau sur les domaines fictifs de démonstration
        if (target.url_iframe.includes('.example.test')) {
          this.playersSaved += 1;
          this.addLog(`[${this.current}/${this.total}] Démo conservée : ${target.nom_serveur}`);
          await sleep(180);
          continue;
        }

        const result = await this.checkDeadLink(target.url_iframe, target.url_source);
        this.db.updateLecteurStatus(target.id, result.statut);
        await this.db.syncLecteurStatusToSupabase(
          target.url_source,
          target.url_iframe,
          result.statut,
        );
        this.playersSaved += 1;
        if (result.statut === 'mort') {
          this.deadDetected += 1;
          this.addLog(
            `[MORT] ${target.nom_serveur} (${result.detail}) -> ${target.url_iframe}`,
          );
        } else {
          this.addLog(`[ACTIF] ${target.nom_serveur} (${result.detail})`);
        }
        await sleep(250);
      }

      if (!this.stopRequested) {
        this.status = 'completed';
        this.addLog(
          `Vérification terminée : ${this.playersSaved} contrôlé(s), ${this.deadDetected} lien(s) mort(s).`,
        );
      }
    } catch (err) {
      this.status = 'error';
      this.addLog(
        `Erreur Robot Vérificateur : ${err instanceof Error ? err.message : 'Inconnue'}`,
      );
    } finally {
      this.activeRobot = 'idle';
      this.currentUrl = '';
    }
  }

  pause(): void {
    if (this.status === 'running') {
      this.pauseRequested = true;
      this.status = 'paused';
      this.addLog('Mise en pause demandée.');
    }
  }

  resume(): void {
    if (this.status === 'paused') {
      this.pauseRequested = false;
      this.status = 'running';
      this.addLog('Reprise demandée.');
    }
  }

  stop(): void {
    if (this.status === 'running' || this.status === 'paused') {
      this.stopRequested = true;
      this.pauseRequested = false;
      this.addLog('Arrêt immédiat demandé.');
    }
  }

  // -------------------------------------------------------------------------
  // AUTOPILOTE AUTONOME 24/7 + TEST INITIAL AUTOMATIQUE
  // -------------------------------------------------------------------------
  startAutopilotTimer(): void {
    if (this.autopilotTimer) {
      clearTimeout(this.autopilotTimer);
      this.autopilotTimer = null;
    }

    const cfg = this.db.getAutopilotConfig();
    if (!cfg.enabled) {
      this.db.updateAutopilotConfig({ next_run_at: null });
      return;
    }

    const initialDelayMs = cfg.last_run_at ? Math.max(60_000, cfg.interval_minutes * 60_000) : 5000;
    const nextRunIso = new Date(Date.now() + initialDelayMs).toISOString();
    this.db.updateAutopilotConfig({ next_run_at: nextRunIso });

    this.autopilotTimer = setTimeout(() => {
      void this.runAutonomousCycle(cfg.last_run_at ? 'schedule' : 'startup');
    }, initialDelayMs);
  }

  updateAutopilotSettings(partial: Partial<AutopilotConfigRecord>): AutopilotConfigRecord {
    const updated = this.db.updateAutopilotConfig(partial);
    this.scheduleNextAutopilotRun(updated.enabled ? updated.interval_minutes : null);
    this.addLog(
      updated.enabled
        ? `Autopilote activé (cycle toutes les ${updated.interval_minutes} min).`
        : 'Autopilote mis en pause.',
    );
    return this.db.getAutopilotConfig();
  }

  private scheduleNextAutopilotRun(intervalMinutes: number | null): void {
    if (this.autopilotTimer) {
      clearTimeout(this.autopilotTimer);
      this.autopilotTimer = null;
    }
    if (!intervalMinutes) {
      this.db.updateAutopilotConfig({ next_run_at: null });
      return;
    }
    const delayMs = Math.max(5, intervalMinutes) * 60_000;
    const nextRunIso = new Date(Date.now() + delayMs).toISOString();
    this.db.updateAutopilotConfig({ next_run_at: nextRunIso });
    this.autopilotTimer = setTimeout(() => {
      void this.runAutonomousCycle('schedule');
    }, delayMs);
  }

  triggerAutonomousCycleNow(): void {
    if (this.autopilotRunning || this.status === 'running' || this.status === 'paused') {
      throw new Error('Un cycle ou un robot est déjà en cours d’exécution.');
    }
    void this.runAutonomousCycle('manual');
  }

  async runAutonomousCycle(trigger: 'startup' | 'schedule' | 'manual'): Promise<void> {
    if (this.autopilotRunning || this.status === 'running' || this.status === 'paused') {
      return;
    }

    const cfg = this.db.getAutopilotConfig();
    if (!cfg.enabled && trigger !== 'manual') {
      return;
    }

    this.autopilotRunning = true;
    const triggerLabel =
      trigger === 'startup' ? 'démarrage' : trigger === 'manual' ? 'manuel' : 'planifié';
    this.addLog(`Autopilote : début du cycle (${triggerLabel}).`);

    try {
      const baseUrl = this.getSourceBaseUrl();
      if (!baseUrl) {
        const diag = diagnosePreflightFailure({ errorMessage: 'SOURCE_BASE_URL manquante' });
        this.preflightResult = {
          ok: false,
          playersCount: 0,
          title: diag.title,
          message: diag.message,
          actionHint: diag.actionHint,
          testedAt: new Date().toISOString(),
        };
        const recent = this.db.listNotifications(5);
        const alreadyWarned = recent.some(
          (n) => n.stage === 'autopilot_config' && n.level === 'warning',
        );
        if (!alreadyWarned || trigger === 'manual') {
          await this.notifyUser({
            level: 'warning',
            stage: 'autopilot_config',
            title: diag.title,
            message: diag.message,
            actionHint: diag.actionHint,
            sendWebhook: trigger === 'manual',
          });
        }
        return;
      }

      // Étape 1 : Sitemap XML
      try {
        await this.discoverSitemap();
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : 'Erreur Sitemap';
        const diag = diagnosePreflightFailure({ errorMessage: errMsg, url: `${baseUrl}/sitemap_index.xml` });
        this.preflightResult = {
          ok: false,
          url: `${baseUrl}/sitemap_index.xml`,
          playersCount: 0,
          title: diag.title,
          message: diag.message,
          actionHint: diag.actionHint,
          testedAt: new Date().toISOString(),
        };
        await this.notifyUser({
          level: 'error',
          stage: 'sitemap',
          title: diag.title,
          message: diag.message,
          actionHint: diag.actionHint,
          testedUrl: `${baseUrl}/sitemap_index.xml`,
        });
        return;
      }

      const pendingCount = this.discoveredEntries.filter((e) =>
        this.db.needsUpdate(e.url, e.lastmod),
      ).length;

      // Étape 2 : Test auto sur 1 fiche + extraction des fiches en attente
      if (pendingCount === 0) {
        this.preflightResult = {
          ok: true,
          playersCount: this.db.getStats().total_lecteurs,
          title: 'Catalogue déjà à jour',
          message: `${this.discoveredEntries.length} fiche(s) vérifiée(s) dans le sitemap, aucune nouvelle mise à jour détectée.`,
          testedAt: new Date().toISOString(),
        };
        if (trigger === 'manual') {
          await this.notifyUser({
            level: 'info',
            stage: 'autopilot',
            title: 'Catalogue déjà à jour',
            message: `${this.discoveredEntries.length} fiche(s) contrôlée(s), aucune nouvelle fiche à extraire.`,
            sendWebhook: false,
          });
        }
      } else {
        const batchRes = await this.runBatchLoop({
          engineMode: cfg.engine_mode,
          verifyDeadLinks: true,
          forceRescan: false,
          delayMinSec: cfg.delay_min_sec,
          delayMaxSec: cfg.delay_max_sec,
          autoPreflight: true,
        });
        if (!batchRes.preflightOk) {
          return;
        }
      }

      // Étape 3 : Contrôle santé automatique sur les liens actifs réels
      if (cfg.run_health_check && !this.stopRequested) {
        const activeTargets = this.db
          .getAllLecteurs()
          .filter((l) => l.statut === 'actif' && !l.url_iframe.includes('.example.test'));
        if (activeTargets.length > 0) {
          this.activeRobot = 'health_check';
          this.status = 'running';
          this.current = 0;
          this.total = activeTargets.length;
          this.playersSaved = 0;
          this.deadDetected = 0;
          await this.runHealthCheckLoop(activeTargets);
        }
      }
    } finally {
      this.autopilotRunning = false;
      const freshCfg = this.db.getAutopilotConfig();
      this.db.updateAutopilotConfig({ last_run_at: new Date().toISOString() });
      this.scheduleNextAutopilotRun(freshCfg.enabled ? freshCfg.interval_minutes : null);
    }
  }
}
