import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import * as cheerio from 'cheerio';
import { chromium, type Browser, type BrowserContext, type Page, type Response } from 'playwright-core';
import type {
  AutopilotConfigRecord,
  BackgroundSyncSnapshot,
  FilmRecord,
  MovieStorage,
  PlayerUpsertInput,
  RobotNotificationRecord,
} from './db.ts';
import { ProgressTracker } from '../utils/progress.ts';
import {
  classifyAndNormalizeMedia,
  diagnosePreflightFailure,
  evaluateDeadLinkResponse,
  extractCandidateStreamUrlsFromHtml,
  extractIframeFromPayload,
  extractMadaraChapterSources,
  extractQualityFromEmbedHtml,
  extractResolveParamsFromUrl,
  extractScriptIframeCandidates,
  inferQualityFromLabels,
  isContainerIframeUrl,
  isIgnoredIframeUrl,
  isMyTvPlayer,
  normalizeBaseUrl,
  normalizeLanguage,
  normalizePlayerInfo,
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
  type MediaType,
  type SitemapEntry,
  type VideoQuality,
} from './parser.ts';

export const REANALYZE_DEPLOY_EPOCH_ISO = '2026-12-04T14:51:00.000Z';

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
  concurrency?: number;
  verifyDeadLinks: boolean;
  forceRescan: boolean;
  delayMinSec: number;
  delayMaxSec: number;
  autoPreflight?: boolean;
  minVerifiedAfterIso?: string | null;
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
  runQualityCheck: boolean;
  mytvFocusMode: boolean;
  engineMode: 'playwright' | 'http';
  concurrency: number;
  delayMinSec: number;
  delayMaxSec: number;
  lastRunAt: string | null;
  nextRunAt: string | null;
  preflight: PreflightTestSnapshot | null;
}

export interface MyTvAnimeRecoveryOptions {
  onlyMissing?: boolean;
  engineMode?: 'playwright' | 'http';
  concurrency?: number;
  delayMinSec?: number;
  delayMaxSec?: number;
  useMaxWorkers?: boolean;
}

export interface RobotStatusSnapshot {
  activeRobot: 'idle' | 'sitemap' | 'extractor' | 'health_check' | 'quality_check' | 'mytv_anime';
  status: 'idle' | 'running' | 'paused' | 'completed' | 'stopped' | 'error';
  hydrating: boolean;
  current: number;
  total: number;
  skipped: number;
  errors: number;
  playersSaved: number;
  deadDetected: number;
  workersActive: number;
  workersConfigured: number;
  currentUrl: string;
  timing: {
    elapsedMs: number;
    ratePerSec: number | null;
    etaSeconds: number | null;
    unitLabel: string;
  };
  hydrationProgress: BackgroundSyncSnapshot;
  supabaseSyncProgress: BackgroundSyncSnapshot;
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

function getContainerMemoryUsageBytes(): number | null {
  for (const cgroupPath of [
    '/sys/fs/cgroup/memory.current',
    '/sys/fs/cgroup/memory/memory.usage_in_bytes',
  ]) {
    try {
      if (fs.existsSync(cgroupPath)) {
        const raw = fs.readFileSync(cgroupPath, 'utf8').trim();
        const parsed = Number(raw);
        if (Number.isFinite(parsed) && parsed > 0 && parsed < 64 * 1024 * 1024 * 1024) {
          return parsed;
        }
      }
    } catch {
      // Ignorer
    }
  }
  return null;
}

function isRenderMemoryTightForChromium(forLaunch = true): boolean {
  if (!process.env.RENDER) return false;
  const nodeRss = process.memoryUsage().rss;
  const cgroupBytes = getContainerMemoryUsageBytes();
  if (forLaunch) {
    if (nodeRss > 155 * 1024 * 1024) return true;
    if (cgroupBytes !== null && cgroupBytes > 240 * 1024 * 1024) return true;
    return false;
  }
  if (nodeRss > 195 * 1024 * 1024) return true;
  if (cgroupBytes !== null && cgroupBytes > 370 * 1024 * 1024) return true;
  return false;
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
  private totalDiscoveredCount = 0;
  private activeRobot: RobotStatusSnapshot['activeRobot'] = 'idle';
  private status: RobotStatusSnapshot['status'] = 'idle';
  private current = 0;
  private total = 0;
  private skipped = 0;
  private errors = 0;
  private playersSaved = 0;
  private deadDetected = 0;
  private workersActive = 0;
  private workersConfigured = 3;
  private currentUrl = '';
  private subSitemapsCount = 0;
  private lastDiscoveredAt: string | null = null;
  private logs: string[] = [];
  private pauseRequested = false;
  private stopRequested = false;
  private autopilotTimer: ReturnType<typeof setTimeout> | null = null;
  private autopilotRunning = false;
  private preflightResult: PreflightTestSnapshot | null = null;
  private cachedPendingUpdateCount = 0;
  private cachedPendingCheckedAt = 0;
  private hydrating = false;
  private progressTracker = new ProgressTracker('éléments');

  constructor(db: MovieStorage) {
    this.db = db;
    this.reloadSitemapFromStorage(true);
    this.addLog('Robots initialisés et prêts.');
  }

  setHydrating(val: boolean): void {
    this.hydrating = val;
  }

  reloadSitemapFromStorage(silent = false, skipPendingRecompute = false): number {
    const summary = this.db.getDiscoveredSitemapSummary();
    this.totalDiscoveredCount = summary.totalDiscovered;
    if (summary.totalDiscovered > 0) {
      this.subSitemapsCount = summary.subSitemapsCount || 1;
      this.lastDiscoveredAt = summary.lastDiscoveredAt;
      if (skipPendingRecompute) {
        this.cachedPendingUpdateCount = summary.totalDiscovered;
        this.cachedPendingCheckedAt = Date.now();
      } else {
        this.recomputePendingUpdateCount();
      }
      if (!silent) {
        this.addLog(
          `Cache Sitemap restauré : ${this.totalDiscoveredCount} fiche(s) prête(s) pour reprise.`,
        );
      }
    } else {
      this.subSitemapsCount = 0;
      this.lastDiscoveredAt = null;
      this.cachedPendingUpdateCount = 0;
      this.cachedPendingCheckedAt = Date.now();
    }
    return this.totalDiscoveredCount;
  }

  getDiscoveredSitemapPayload(): {
    subSitemapsCount: number;
    lastDiscoveredAt: string | null;
    entries: SitemapEntry[];
  } {
    return this.db.loadDiscoveredSitemap();
  }

  getDiscoveredSitemapExportMeta(): {
    subSitemapsCount: number;
    lastDiscoveredAt: string | null;
    totalEntries: number;
  } {
    const summary = this.db.getDiscoveredSitemapSummary();
    return {
      subSitemapsCount: summary.subSitemapsCount,
      lastDiscoveredAt: summary.lastDiscoveredAt,
      totalEntries: summary.totalDiscovered,
    };
  }

  getDiscoveredSitemapSlice(offset: number, limit: number): SitemapEntry[] {
    return this.db.getDiscoveredSitemapSlice(offset, limit);
  }

  async importSitemapEntries(input: {
    entries: SitemapEntry[];
    subSitemapsCount?: number;
    lastDiscoveredAt?: string | null;
  }): Promise<RobotStatusSnapshot['sitemapSummary']> {
    if (this.status === 'running' || this.status === 'paused') {
      throw new Error('Impossible d’importer un sitemap pendant qu’un robot est actif.');
    }
    const seen = new Set<string>();
    const cleaned: SitemapEntry[] = [];
    for (const item of input.entries) {
      const rawUrl = typeof item?.url === 'string' ? item.url.trim() : '';
      if (!rawUrl || seen.has(rawUrl)) continue;
      try {
        const safeUrl = validatePublicHttpUrl(rawUrl);
        seen.add(safeUrl);
        cleaned.push({
          url: safeUrl,
          lastmod: typeof item.lastmod === 'string' && item.lastmod.trim() ? item.lastmod.trim() : null,
        });
      } catch {
        // Ignorer les URLs invalides
      }
    }
    if (cleaned.length === 0) {
      throw new Error('Aucune URL valide trouvée dans le fichier Sitemap JSON.');
    }

    cleaned.sort((a, b) => (a.url < b.url ? -1 : a.url > b.url ? 1 : 0));
    this.totalDiscoveredCount = cleaned.length;
    this.subSitemapsCount =
      Number.isFinite(Number(input.subSitemapsCount)) && Number(input.subSitemapsCount) > 0
        ? Math.round(Number(input.subSitemapsCount))
        : 1;
    this.lastDiscoveredAt = input.lastDiscoveredAt || new Date().toISOString();
    this.db.saveDiscoveredSitemap(cleaned, this.subSitemapsCount, this.lastDiscoveredAt);
    this.recomputePendingUpdateCount();
    this.addLog(
      `Sitemap importé et sauvegardé : ${this.totalDiscoveredCount} fiche(s) (${this.cachedPendingUpdateCount} restante(s) à extraire).`,
    );

    if (this.db.isSupabaseConfigured()) {
      void this.db.syncLocalSitemapToSupabase(
        this.subSitemapsCount,
        this.lastDiscoveredAt,
      );
    }

    return this.getStatusSnapshot().sitemapSummary;
  }

  logSystemNotice(message: string): void {
    this.addLog(message);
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
    if (this.logs.length > 200) {
      this.logs = this.logs.slice(-200);
    }
  }

  private recomputePendingUpdateCount(): number {
    if (this.totalDiscoveredCount === 0) {
      this.cachedPendingUpdateCount = 0;
      this.cachedPendingCheckedAt = Date.now();
      return 0;
    }
    const pendingUpdateCount = this.db.countPendingSitemapUpdates(REANALYZE_DEPLOY_EPOCH_ISO);
    this.cachedPendingUpdateCount = pendingUpdateCount;
    this.cachedPendingCheckedAt = Date.now();
    return pendingUpdateCount;
  }

  getStatusSnapshot(): RobotStatusSnapshot {
    const nowMs = Date.now();
    const pendingCacheTtlMs = this.activeRobot === 'extractor' ? 15_000 : 60_000;
    const pendingUpdateCount =
      this.totalDiscoveredCount === 0
        ? 0
        : !this.hydrating && nowMs - this.cachedPendingCheckedAt > pendingCacheTtlMs
          ? this.recomputePendingUpdateCount()
          : this.cachedPendingUpdateCount;
    const autoCfg = this.db.getAutopilotConfig();
    const unreadNotificationsCount = this.db
      .listNotifications(50)
      .filter((n) => !n.read).length;

    const timingSnap = this.progressTracker.getSnapshot();

    return {
      activeRobot: this.activeRobot,
      status: this.status,
      hydrating: this.hydrating,
      current: this.current,
      total: this.total,
      skipped: this.skipped,
      errors: this.errors,
      playersSaved: this.playersSaved,
      deadDetected: this.deadDetected,
      workersActive: this.workersActive,
      workersConfigured: autoCfg.mytv_focus_mode ? 8 : autoCfg.concurrency,
      currentUrl: this.currentUrl,
      timing: {
        elapsedMs: timingSnap.elapsedMs,
        ratePerSec: timingSnap.ratePerSec,
        etaSeconds: timingSnap.etaSeconds,
        unitLabel: timingSnap.unitLabel,
      },
      hydrationProgress: this.db.getHydrationProgress(),
      supabaseSyncProgress: this.db.getSupabaseSyncProgress(),
      sitemapSummary: {
        subSitemapsCount: this.subSitemapsCount,
        totalDiscovered: this.totalDiscoveredCount,
        pendingUpdateCount,
        lastDiscoveredAt: this.lastDiscoveredAt,
      },
      autopilot: {
        enabled: autoCfg.enabled,
        runningCycle: this.autopilotRunning,
        intervalMinutes: autoCfg.interval_minutes,
        runHealthCheck: autoCfg.run_health_check,
        runQualityCheck: autoCfg.run_quality_check,
        mytvFocusMode: autoCfg.mytv_focus_mode,
        engineMode: autoCfg.engine_mode,
        concurrency: autoCfg.concurrency,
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

  private async readBodyPrefix(resp: globalThis.Response, maxBytes = 16384): Promise<string> {
    if (!resp.body) {
      return (await resp.text()).slice(0, maxBytes);
    }
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let totalBytes = 0;
    let text = '';
    try {
      while (totalBytes < maxBytes) {
        const { done, value } = await reader.read();
        if (done || !value) break;
        totalBytes += value.byteLength;
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
    } finally {
      await reader.cancel().catch(() => undefined);
    }
    return text;
  }

  private async checkDeadLink(
    iframeUrl: string,
    referer: string,
    hints?: { fournisseur?: string | null; nomServeur?: string | null },
  ): Promise<{ statut: 'actif' | 'mort'; detail: string }> {
    if (
      isMyTvPlayer({
        urlIframe: iframeUrl,
        fournisseur: hints?.fournisseur,
        nomServeur: hints?.nomServeur,
      })
    ) {
      return {
        statut: 'actif',
        detail: 'MyTV protégé (pubs ignorées)',
      };
    }

    try {
      const safeUrl = validatePublicHttpUrl(iframeUrl);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 4000);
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
        if (
          resp.status === 404 ||
          resp.status === 410 ||
          resp.status === 403 ||
          resp.status === 429 ||
          resp.status >= 500
        ) {
          await resp.body?.cancel().catch(() => undefined);
          return evaluateDeadLinkResponse(resp.status, '');
        }
        const body = await this.readBodyPrefix(resp, 16384);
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

  private async probeLecteurQuality(
    iframeUrl: string,
    referer: string,
    hints?: { nomServeur?: string; fournisseur?: string; rawLabel?: string },
  ): Promise<{ statut: 'actif' | 'mort'; qualite: VideoQuality; detail: string }> {
    const isMyTv = isMyTvPlayer({
      urlIframe: iframeUrl,
      fournisseur: hints?.fournisseur,
      nomServeur: hints?.nomServeur,
      rawLabel: hints?.rawLabel,
    });
    const labelQuality = inferQualityFromLabels({
      nomServeur: hints?.nomServeur,
      fournisseur: hints?.fournisseur,
      urlIframe: iframeUrl,
      rawLabel: hints?.rawLabel,
    });

    try {
      const safeUrl = validatePublicHttpUrl(iframeUrl);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      let body = '';
      let finalEmbedUrl = safeUrl;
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
        finalEmbedUrl = resp.url || safeUrl;
        if (resp.status === 404 || resp.status === 410) {
          await resp.body?.cancel().catch(() => undefined);
          if (isMyTv) {
            return {
              statut: 'actif',
              qualite: labelQuality,
              detail: 'MyTV protégé (pubs ignorées)',
            };
          }
          return { statut: 'mort', qualite: labelQuality, detail: `HTTP ${resp.status}` };
        }
        if (resp.status === 403 || resp.status === 429 || resp.status >= 500) {
          await resp.body?.cancel().catch(() => undefined);
          return {
            statut: 'actif',
            qualite: labelQuality,
            detail: `Sonde différée (HTTP ${resp.status})`,
          };
        }
        body = await this.readBodyPrefix(resp, 120_000);
      } finally {
        clearTimeout(timer);
      }

      const deadEval = evaluateDeadLinkResponse(200, body);
      if (deadEval.statut === 'mort' && !isMyTv) {
        return { statut: 'mort', qualite: labelQuality, detail: deadEval.detail };
      }

      const htmlQuality = extractQualityFromEmbedHtml(body);
      let hlsQuality: VideoQuality = 'Inconnue';

      const streamCandidates = extractCandidateStreamUrlsFromHtml(body, finalEmbedUrl)
        .filter((u) => /\.m3u8(?:$|\?)/i.test(u))
        .slice(0, 2);

      for (const m3u8Url of streamCandidates) {
        try {
          const mController = new AbortController();
          const mTimer = setTimeout(() => mController.abort(), 4500);
          try {
            const mResp = await fetch(m3u8Url, {
              method: 'GET',
              headers: {
                'User-Agent': randomUserAgent(),
                Referer: finalEmbedUrl,
                'Accept-Language': 'fr-FR,fr;q=0.9,en;q=0.8',
              },
              redirect: 'follow',
              signal: mController.signal,
            });
            if (mResp.ok) {
              const m3u8Text = await this.readBodyPrefix(mResp, 180_000);
              const parsedHls = parseMaxQualityFromHlsManifest(m3u8Text);
              hlsQuality = pickBestQuality([hlsQuality, parsedHls]);
              if (hlsQuality === '4K' || hlsQuality === '1080p') {
                break;
              }
            } else {
              await mResp.body?.cancel().catch(() => undefined);
            }
          } finally {
            clearTimeout(mTimer);
          }
        } catch {
          // Ignore unreachable manifest
        }
      }

      // Priorité absolue : 1. Résolution mesurée HLS (.m3u8), 2. Embed HTML explicite (1080p, 720p, etc.), 3. Label explicite
      let resolvedQuality: VideoQuality = 'Inconnue';
      let detail = 'Inconnue';

      if (hlsQuality !== 'Inconnue') {
        resolvedQuality = hlsQuality;
        detail = `HLS manifest (${hlsQuality})`;
      } else if (htmlQuality !== 'Inconnue' && htmlQuality !== 'HD' && htmlQuality !== 'SD') {
        resolvedQuality = htmlQuality;
        detail = `Embed HTML (${htmlQuality})`;
      } else if (labelQuality !== 'Inconnue') {
        resolvedQuality = labelQuality;
        detail = `Label (${labelQuality})`;
      } else if (htmlQuality === 'HD' || htmlQuality === 'SD') {
        resolvedQuality = htmlQuality;
        detail = `Embed HTML (${htmlQuality})`;
      }

      return {
        statut: 'actif',
        qualite: resolvedQuality,
        detail,
      };
    } catch (err) {
      return {
        statut: 'actif',
        qualite: labelQuality,
        detail: `Sonde différée (${err instanceof Error ? err.name : 'Timeout'})`,
      };
    }
  }

  private async readXmlResponseText(resp: globalThis.Response): Promise<string> {
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
      try {
        return gunzipSync(buf).toString('utf8');
      } catch {
        // Fallback texte brut si gzip invalide
      }
    }
    return buf.toString('utf8');
  }

  private async fetchSitemapWithRetry(
    smUrl: string,
    referer: string,
    maxAttempts = 3,
  ): Promise<{ xml: string | null; errMsg: string | null }> {
    const backoffMs = [500, 1500, 3000];
    let lastErr: string | null = null;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        const resp = await fetch(smUrl, {
          headers: this.buildHeaders(referer),
          signal: AbortSignal.timeout(25000),
        });
        if (resp.ok) {
          const xml = await this.readXmlResponseText(resp);
          return { xml, errMsg: null };
        }
        lastErr = `HTTP ${resp.status}`;
        const retryable =
          resp.status === 408 ||
          resp.status === 429 ||
          resp.status === 500 ||
          resp.status === 502 ||
          resp.status === 503 ||
          resp.status === 504;
        if (!retryable) {
          return { xml: null, errMsg: lastErr };
        }
      } catch (err) {
        lastErr = err instanceof Error ? err.message : 'Erreur réseau';
      }
      if (attempt < maxAttempts - 1) {
        await sleep(backoffMs[Math.min(attempt, backoffMs.length - 1)]);
      }
    }
    return { xml: null, errMsg: lastErr || 'Échec inconnu' };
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
    this.progressTracker.start(1, 'sitemaps');
    const candidateSitemaps = [
      `${baseUrl}/sitemap_index.xml`,
      `${baseUrl}/sitemap.xml`,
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
          const fetched = await this.fetchSitemapWithRetry(safeCandidate, baseUrl, 2);
          if (!fetched.xml) {
            lastHttpError = `${fetched.errMsg || 'Erreur'} sur ${candidate}`;
            continue;
          }
          const parsedSubs = parseSitemapIndex(fetched.xml);
          const parsedDirect = parseMovieSitemap(fetched.xml);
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
          lastHttpError || 'Aucun sitemap XML valide trouvé (/sitemap_index.xml, /sitemap.xml ou /wp-sitemap.xml).',
        );
      }

      this.addLog(`Sitemap détecté : ${matchedEntrypoint}`);

      const rawEntries: SitemapEntry[] = [];
      const seenUrls = new Set<string>();

      // Si /sitemap_index.xml est utilisé, fusionner aussi /sitemap.xml (flux des derniers épisodes ajoutés)
      if (matchedEntrypoint === `${baseUrl}/sitemap_index.xml`) {
        try {
          const recentUrl = validatePublicHttpUrl(`${baseUrl}/sitemap.xml`, sourceHost);
          const recentFetched = await this.fetchSitemapWithRetry(recentUrl, baseUrl, 2);
          if (recentFetched.xml) {
            const recentParsed = parseMovieSitemap(recentFetched.xml);
            for (const entry of recentParsed) {
              if (!seenUrls.has(entry.url)) {
                seenUrls.add(entry.url);
                rawEntries.push(entry);
              }
            }
            if (recentParsed.length > 0) {
              this.addLog(`  ↳ Flux récent (/sitemap.xml) : ${recentParsed.length} fiche(s) récente(s)`);
            }
          }
        } catch {
          // Optionnel : ne bloque pas si /sitemap.xml absent
        }
      }

      this.subSitemapsCount = subSitemaps.length > 0 ? subSitemaps.length : 1;
      this.total = subSitemaps.length > 0 ? subSitemaps.length : 1;
      this.progressTracker.setTotal(this.total);

      for (const entry of directEntries) {
        if (!seenUrls.has(entry.url)) {
          seenUrls.add(entry.url);
          rawEntries.push(entry);
        }
      }

      if (directEntries.length > 0) {
        this.current = 1;
        this.progressTracker.update(1, this.total);
        this.addLog(`  ↳ Sitemap direct : ${directEntries.length} fiche(s) trouvée(s)`);
      }

      const failedSubSitemaps: string[] = [];
      if (subSitemaps.length > 0) {
        const BATCH_SIZE = process.env.RENDER ? 3 : 8;
        const MAX_SUB_SITEMAPS = 5000;
        const queue = [...subSitemaps];
        const seenSubSitemaps = new Set<string>(queue);
        let processedCount = 0;
        this.workersActive = Math.min(BATCH_SIZE, queue.length);
        this.addLog(
          `Sous-sitemaps médias détectés : ${queue.length} (renfort parallèle x${this.workersActive} avec réessais automatiques)`,
        );

        for (let i = 0; i < queue.length; i += BATCH_SIZE) {
          const batch = queue.slice(i, i + BATCH_SIZE);
          const batchResults = await Promise.all(
            batch.map(async (rawSmUrl) => {
              const smUrl = validatePublicHttpUrl(rawSmUrl, sourceHost);
              const fetched = await this.fetchSitemapWithRetry(smUrl, baseUrl, 3);
              if (!fetched.xml) {
                return {
                  smUrl,
                  parsed: null as SitemapEntry[] | null,
                  nestedSitemaps: [] as string[],
                  errMsg: fetched.errMsg || 'Inconnue',
                };
              }
              const parsedUrls = parseMovieSitemap(fetched.xml);
              const nestedSitemaps = parseSitemapIndex(fetched.xml);
              return {
                smUrl,
                parsed: parsedUrls,
                nestedSitemaps,
                errMsg: null as string | null,
              };
            }),
          );

          for (let j = 0; j < batchResults.length; j += 1) {
            const res = batchResults[j];
            if (res.nestedSitemaps.length > 0) {
              for (const childUrl of res.nestedSitemaps) {
                if (queue.length >= MAX_SUB_SITEMAPS) break;
                if (!seenSubSitemaps.has(childUrl)) {
                  seenSubSitemaps.add(childUrl);
                  queue.push(childUrl);
                }
              }
              this.subSitemapsCount = queue.length;
              this.total = queue.length;
              this.progressTracker.setTotal(this.total);
            }

            processedCount += 1;
            this.current = processedCount;
            this.currentUrl = res.smUrl;
            this.progressTracker.update(this.current, this.total);
            if (!res.parsed) {
              failedSubSitemaps.push(res.smUrl);
              this.addLog(`  ↳ Échec temporaire ${res.errMsg} sur ${res.smUrl} (sera réessayé)`);
              continue;
            }
            let localCount = 0;
            for (const entry of res.parsed) {
              if (!seenUrls.has(entry.url)) {
                seenUrls.add(entry.url);
                rawEntries.push(entry);
                localCount += 1;
              }
            }
            if (
              processedCount <= 10 ||
              processedCount === queue.length ||
              processedCount % 20 === 0
            ) {
              this.addLog(
                res.nestedSitemaps.length > 0
                  ? `  ↳ [${processedCount}/${queue.length}] ${res.smUrl} : +${res.nestedSitemaps.length} sous-sitemap(s)`
                  : `  ↳ [${processedCount}/${queue.length}] ${res.smUrl} : ${localCount} fiches`,
              );
            }
          }

          if (i + BATCH_SIZE < queue.length) {
            await sleep(process.env.RENDER ? 120 : 40);
          }
        }

        // Passe de récupération séquentielle pour garantir 0 sous-sitemap perdu sur 429/503/timeout
        const permanentlyFailed: string[] = [];
        if (failedSubSitemaps.length > 0) {
          this.addLog(`Passe de récupération séquentielle sur ${failedSubSitemaps.length} sous-sitemap(s)...`);
          const retryQueue = [...failedSubSitemaps];
          const seenRetry = new Set<string>(retryQueue);
          for (let rIdx = 0; rIdx < retryQueue.length; rIdx += 1) {
            const retryUrl = retryQueue[rIdx];
            await sleep(1000);
            const recovered = await this.fetchSitemapWithRetry(retryUrl, baseUrl, 2);
            if (!recovered.xml) {
              permanentlyFailed.push(retryUrl);
              this.errors += 1;
              this.addLog(`  ✗ Abandon définitif (${recovered.errMsg}) : ${retryUrl}`);
              continue;
            }
            const nestedFromRecovered = parseSitemapIndex(recovered.xml);
            for (const childUrl of nestedFromRecovered) {
              if (retryQueue.length < MAX_SUB_SITEMAPS && !seenRetry.has(childUrl)) {
                seenRetry.add(childUrl);
                retryQueue.push(childUrl);
              }
            }
            const parsedUrls = parseMovieSitemap(recovered.xml);
            for (const entry of parsedUrls) {
              if (!seenUrls.has(entry.url)) {
                seenUrls.add(entry.url);
                rawEntries.push(entry);
              }
            }
            this.addLog(`  ✓ Récupéré : ${retryUrl} (+${parsedUrls.length} fiches)`);
          }
          if (permanentlyFailed.length > 0) {
            this.addLog(
              `⚠ Attention : ${permanentlyFailed.length} sous-sitemap(s) sur ${queue.length} restent inaccessibles.`,
            );
          }
        }
        if (rawEntries.length === 0 && permanentlyFailed.length > 0) {
          throw new Error(
            `Impossible de récupérer les sous-sitemaps (${permanentlyFailed.length} échec(s) définitif(s)).`,
          );
        }
      }

      seenUrls.clear();

      // Si des URLs d'épisodes existent (/anime/nom/ep/), ignorer uniquement les fiches vitrines (/anime/nom/) parentes
      const extractNormalizedPath = (rawUrl: string): string => {
        try {
          return new URL(rawUrl).pathname.replace(/\/+$/, '');
        } catch {
          return rawUrl.replace(/\/+$/, '');
        }
      };
      const parentPrefixSet = new Set<string>();
      for (const e of rawEntries) {
        const p = extractNormalizedPath(e.url);
        const parts = p.split('/').filter(Boolean);
        if (parts.length >= 3) {
          parentPrefixSet.add(`/${parts.slice(0, 2).join('/')}`);
        }
      }

      const allEntries = rawEntries.filter((e) => {
        const p = extractNormalizedPath(e.url);
        const parts = p.split('/').filter(Boolean);
        if (parts.length === 2 && parentPrefixSet.has(p)) {
          return false;
        }
        return true;
      });
      parentPrefixSet.clear();
      rawEntries.length = 0;

      const sortedEntries = allEntries.sort((a, b) =>
        a.url < b.url ? -1 : a.url > b.url ? 1 : 0,
      );
      this.totalDiscoveredCount = sortedEntries.length;
      this.lastDiscoveredAt = new Date().toISOString();
      this.db.saveDiscoveredSitemap(sortedEntries, this.subSitemapsCount, this.lastDiscoveredAt);
      this.recomputePendingUpdateCount();
      this.status = 'completed';
      this.activeRobot = 'idle';
      this.workersActive = 0;
      this.currentUrl = '';
      this.progressTracker.finish();
      this.addLog(`Découverte terminée : ${this.totalDiscoveredCount} fiches (films/séries/animés) recensées et sauvegardées.`);
      if (this.db.isSupabaseConfigured()) {
        const syncRes = await this.db.syncLocalSitemapToSupabase(
          this.subSitemapsCount,
          this.lastDiscoveredAt,
        );
        if (syncRes.synced) {
          this.addLog(`  ↳ Cache Sitemap sauvegardé dans Supabase (${syncRes.count} URLs).`);
        } else if (syncRes.error) {
          this.addLog(`  ⚠ Synchro Sitemap Supabase partielle : ${syncRes.error}`);
        }
      }
      return this.getStatusSnapshot().sitemapSummary;
    } catch (err) {
      this.status = 'error';
      this.activeRobot = 'idle';
      this.workersActive = 0;
      this.progressTracker.finish();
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
    options?: { onlyMyTv?: boolean },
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
    needsBrowserFallback: boolean;
    hasInteractivePlayerControls?: boolean;
    hasInlineCompleteSources?: boolean;
  }> {
    const resp = await fetch(movieUrl, {
      headers: this.buildHeaders(movieUrl),
      signal: AbortSignal.timeout(20000),
    });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status} lors du chargement de la fiche`);
    }
    const lecteursMap = new Map<string, PlayerUpsertInput & { detail: string }>();

    // Extraire DOM & scripts dans un bloc isolé pour libérer html et Cheerio avant les appels réseau
    let tmdbId: string | null = null;
    let pid: string | null = null;
    let preNorm!: ReturnType<typeof classifyAndNormalizeMedia>;
    let hostSelectOptionCount = 0;
    let hasCfpButtons = false;
    let hasMyTvControlHint = false;
    let embeddedSources: ReturnType<typeof extractMadaraChapterSources> = [];
    let episodeLang = 'Inconnue';
    let scriptIframeCandidates: string[] = [];
    const containerIframes: Array<{ url: string; hostLabel: string }> = [];
    const hostSelectRedirects: Array<{ url: string; label: string }> = [];
    const hostSelectQueryValues: Array<{ value: string; label: string }> = [];

    {
      const html = await resp.text();
      const $ = cheerio.load(html);
      const rawTitre =
        $('h1').first().text().trim() ||
        $('meta[property="og:title"]').attr('content')?.trim() ||
        $('title').first().text().trim() ||
        'Média sans titre';

      const tmdbMatch =
        html.match(/(?:data-)?tmdb(?:[-_]?id)?\s*[=:]\s*["']?(\d{2,10})/i) ||
        html.match(/\/wp-json\/coflix\/v1\/resolve\?[^"'<>]*\btmdb=(\d{2,10})/i);
      const pidMatch = html.match(/(?:data-)?(?:pid|post[-_]?id)\s*[=:]\s*["']?(\d{1,10})/i);
      const yearMatch = html.match(/(?:data-)?year\s*[=:]\s*["']?((?:19|20)\d{2})/i);
      tmdbId = tmdbMatch?.[1] || null;
      pid = pidMatch?.[1] || null;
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

      preNorm = classifyAndNormalizeMedia({
        rawTitle: rawTitre,
        url: movieUrl,
        yearHint,
        episodeHint,
      });
      episodeLang = normalizeLanguage(`${rawTitre} ${movieUrl}`);

      const selectedHostLabel = $(
        'select.host-select option[selected], select.selectpicker.host-select option[selected], select.host-select option',
      )
        .first()
        .text()
        .trim();

      hostSelectOptionCount = $(
        'select.host-select option, select.selectpicker.host-select option',
      ).filter((_, el) => {
        const label = $(el).text().trim();
        if (!label || /choisir|select|aucun/i.test(label)) return false;
        const optVal = ($(el).attr('value') || '').trim();
        const redirectRaw = (
          $(el).attr('data-redirect') ||
          $(el).attr('data-url') ||
          $(el).attr('data-href') ||
          (optVal.startsWith('http') ? optVal : '') ||
          ''
        ).trim();
        if (redirectRaw && redirectRaw.startsWith('http') && !hostSelectRedirects.some((h) => h.url === redirectRaw)) {
          hostSelectRedirects.push({ url: redirectRaw, label });
        } else if (
          (optVal || label) &&
          !hostSelectQueryValues.some((h) => h.value === (optVal || label))
        ) {
          hostSelectQueryValues.push({ value: optVal || label, label });
        }
        if (isMyTvPlayer({ rawLabel: label, urlIframe: redirectRaw || optVal })) {
          hasMyTvControlHint = true;
        }
        return true;
      }).length;
      const cfpEls = $('button.cfp-menu-btn, button.cfp-item');
      hasCfpButtons = cfpEls.length > 0;
      cfpEls.each((_, el) => {
        if (isMyTvPlayer({ rawLabel: $(el).text() })) {
          hasMyTvControlHint = true;
        }
      });

      // 1. Sources Madara embarquées directement dans le script HTML (thisChapterSources)
      embeddedSources = extractMadaraChapterSources(html);
      for (const srcItem of embeddedSources) {
        if (!lecteursMap.has(srcItem.iframeUrl)) {
          const playerInfo = normalizePlayerInfo({
            rawServerLabel: srcItem.serverLabel,
            rawItemLabel: srcItem.itemLabel,
            urlIframe: srcItem.iframeUrl,
            fallbackLang: episodeLang,
          });
          lecteursMap.set(srcItem.iframeUrl, {
            nom_serveur: playerInfo.nom_serveur,
            fournisseur: playerInfo.fournisseur,
            langue: playerInfo.langue,
            qualite: inferQualityFromLabels({
              nomServeur: playerInfo.nom_serveur,
              fournisseur: playerInfo.fournisseur,
              urlIframe: srcItem.iframeUrl,
              rawLabel: srcItem.itemLabel,
            }),
            url_iframe: srcItem.iframeUrl,
            statut: 'actif',
            detail: 'Madara thisChapterSources',
          });
        }
      }

      // 2. Iframes déjà présentes dans le DOM statique (avec gestion src, data-src, data-lazy-src, data-litespeed-src, noscript)
      const registerStaticIframe = (rawSrcInput: string, sourceDetail: string) => {
        const rawSrc = rawSrcInput.trim();
        if (!rawSrc || rawSrc.startsWith('about:')) return;
        const src = rawSrc.startsWith('//') ? `https:${rawSrc}` : rawSrc;
        if (!src.startsWith('http') || isIgnoredIframeUrl(src)) return;

        if (isContainerIframeUrl(src)) {
          if (!containerIframes.some((c) => c.url === src)) {
            containerIframes.push({ url: src, hostLabel: selectedHostLabel });
          }
          return;
        }

        if (!lecteursMap.has(src)) {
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
            qualite: inferQualityFromLabels({
              nomServeur: playerInfo.nom_serveur,
              fournisseur: playerInfo.fournisseur,
              urlIframe: src,
              rawLabel: selectedHostLabel,
            }),
            url_iframe: src,
            statut: 'actif',
            detail: sourceDetail,
          });
        }
      };

      $('iframe').each((_, el) => {
        const rawSrc =
          $(el).attr('src') ||
          $(el).attr('data-src') ||
          $(el).attr('data-lazy-src') ||
          $(el).attr('data-litespeed-src') ||
          '';
        registerStaticIframe(rawSrc, 'HTML initial');
      });

      $('noscript').each((_, el) => {
        const innerHtml = $(el).html() || '';
        if (!innerHtml.toLowerCase().includes('<iframe')) return;
        const $n = cheerio.load(innerHtml);
        $n('iframe').each((__, ifr) => {
          const rawSrc =
            $n(ifr).attr('src') ||
            $n(ifr).attr('data-src') ||
            $n(ifr).attr('data-lazy-src') ||
            $n(ifr).attr('data-litespeed-src') ||
            '';
          registerStaticIframe(rawSrc, 'HTML noscript');
        });
      });

      // 2b. Attributs embarqués directs sur boutons lecteurs (data-embed, data-iframe, data-player, data-video, data-url)
      $('button.cfp-item, .player-item, .server-item, [data-embed], [data-iframe], [data-player], [data-video]').each(
        (idx, el) => {
          const rawEmbed = (
            $(el).attr('data-embed') ||
            $(el).attr('data-iframe') ||
            $(el).attr('data-player') ||
            $(el).attr('data-video') ||
            $(el).attr('data-url') ||
            ''
          ).trim();
          if (!rawEmbed) return;
          const normalizedEmbed = rawEmbed.startsWith('//') ? `https:${rawEmbed}` : rawEmbed;
          if (
            !normalizedEmbed.startsWith('http') ||
            isIgnoredIframeUrl(normalizedEmbed) ||
            normalizedEmbed === movieUrl
          ) {
            return;
          }
          if (isContainerIframeUrl(normalizedEmbed)) {
            if (!containerIframes.some((c) => c.url === normalizedEmbed)) {
              containerIframes.push({
                url: normalizedEmbed,
                hostLabel: $(el).text().replace(/\s+/g, ' ').trim(),
              });
            }
            return;
          }
          if (!lecteursMap.has(normalizedEmbed)) {
            const label = $(el).text().replace(/\s+/g, ' ').trim();
            const playerInfo = normalizePlayerInfo({
              rawServerLabel: `Serveur ${idx + 1}`,
              rawItemLabel: label || undefined,
              urlIframe: normalizedEmbed,
              fallbackLang: episodeLang,
            });
            lecteursMap.set(normalizedEmbed, {
              nom_serveur: playerInfo.nom_serveur,
              fournisseur: playerInfo.fournisseur,
              langue: playerInfo.langue,
              qualite: inferQualityFromLabels({
                nomServeur: playerInfo.nom_serveur,
                fournisseur: playerInfo.fournisseur,
                urlIframe: normalizedEmbed,
                rawLabel: label,
              }),
              url_iframe: normalizedEmbed,
              statut: 'actif',
              detail: 'Attribut data lecteur',
            });
          }
        },
      );

      if (lecteursMap.size === 0) {
        scriptIframeCandidates = extractScriptIframeCandidates(html);
      }
    }

    // 2c. Déballage HTTP léger (max 2 en parallèle pour limiter la RAM Cheerio) des iframes conteneurs (/embed.php, /video.php)
    let unresolvedContainerCount = 0;
    if (containerIframes.length > 0) {
      for (let cBase = 0; cBase < containerIframes.length; cBase += 2) {
        const containerChunk = containerIframes.slice(cBase, cBase + 2);
        await Promise.all(
          containerChunk.map(async ({ url: containerUrl, hostLabel }, offset) => {
            const idx = cBase + offset;
            let unwrapped = false;
            try {
              const safeContainer = validatePublicHttpUrl(containerUrl);
              const cResp = await fetch(safeContainer, {
                headers: this.buildHeaders(movieUrl),
                signal: AbortSignal.timeout(10000),
              });
            if (cResp.ok) {
              const cHtml = await cResp.text();
              const embeddedInContainer = extractMadaraChapterSources(cHtml);
              for (const srcItem of embeddedInContainer) {
                if (!lecteursMap.has(srcItem.iframeUrl)) {
                  const playerInfo = normalizePlayerInfo({
                    rawServerLabel: srcItem.serverLabel,
                    rawItemLabel: srcItem.itemLabel || hostLabel,
                    urlIframe: srcItem.iframeUrl,
                    fallbackLang: episodeLang,
                  });
                  lecteursMap.set(srcItem.iframeUrl, {
                    nom_serveur: playerInfo.nom_serveur,
                    fournisseur: playerInfo.fournisseur,
                    langue: playerInfo.langue,
                    qualite: inferQualityFromLabels({
                      nomServeur: playerInfo.nom_serveur,
                      fournisseur: playerInfo.fournisseur,
                      urlIframe: srcItem.iframeUrl,
                      rawLabel: srcItem.itemLabel || hostLabel,
                    }),
                    url_iframe: srcItem.iframeUrl,
                    statut: 'actif',
                    detail: 'Conteneur déballé HTTP',
                  });
                  unwrapped = true;
                }
              }

              const $c = cheerio.load(cHtml);
              $c('iframe').each((_, innerEl) => {
                const rawInner = (
                  $c(innerEl).attr('src') ||
                  $c(innerEl).attr('data-src') ||
                  $c(innerEl).attr('data-lazy-src') ||
                  ''
                ).trim();
                if (!rawInner || rawInner.startsWith('about:')) return;
                const innerSrc = rawInner.startsWith('//') ? `https:${rawInner}` : rawInner;
                if (
                  innerSrc.startsWith('http') &&
                  !isIgnoredIframeUrl(innerSrc) &&
                  !isContainerIframeUrl(innerSrc) &&
                  !lecteursMap.has(innerSrc)
                ) {
                  const playerInfo = normalizePlayerInfo({
                    rawServerLabel: `Serveur ${idx + 1}`,
                    rawItemLabel: hostLabel || undefined,
                    urlIframe: innerSrc,
                    fallbackLang: episodeLang,
                  });
                  lecteursMap.set(innerSrc, {
                    nom_serveur: playerInfo.nom_serveur,
                    fournisseur: playerInfo.fournisseur,
                    langue: playerInfo.langue,
                    qualite: inferQualityFromLabels({
                      nomServeur: playerInfo.nom_serveur,
                      fournisseur: playerInfo.fournisseur,
                      urlIframe: innerSrc,
                      rawLabel: hostLabel,
                    }),
                    url_iframe: innerSrc,
                    statut: 'actif',
                    detail: 'Conteneur déballé HTTP',
                  });
                  unwrapped = true;
                }
              });
            }
          } catch {
            // Fallback silencieux si conteneur protégé JS
          }
            if (!unwrapped) {
              unresolvedContainerCount += 1;
            }
          }),
        );
      }
    }

    // 3. Tentative d'appel direct /wp-json/coflix/v1/resolve si TMDB/PID détectés
    let resolveApiCount = 0;
    if (tmdbId) {
      const origin = new URL(movieUrl).origin;
      const resolveType = preNorm.media_type === 'film' ? 'movie' : 'tv';
      const resolveUrl = `${origin}/wp-json/coflix/v1/resolve?tmdb=${encodeURIComponent(tmdbId)}&type=${resolveType}${
        pid ? `&pid=${encodeURIComponent(pid)}` : ''
      }`;
      try {
        const resolveResp = await fetch(resolveUrl, {
          headers: this.buildHeaders(movieUrl),
          signal: AbortSignal.timeout(15000),
        });
        if (resolveResp.ok) {
          const resolveJson = (await resolveResp.json()) as Record<string, unknown>;
          const key = typeof resolveJson.k === 'string' ? resolveJson.k : null;
          const items = Array.isArray(resolveJson.items)
            ? resolveJson.items
            : Array.isArray(resolveJson.players)
              ? resolveJson.players
              : [];

          const resolvedItems = await Promise.all(
            items.map(async (rawItem, idx) => {
              const item = rawItem as Record<string, unknown>;
              let finalUrl = extractIframeFromPayload(item);

              if (!finalUrl && key) {
                const playUrl = `${origin}/wp-json/coflix/v1/play?k=${encodeURIComponent(key)}&i=${idx}`;
                const playResp = await fetch(playUrl, {
                  headers: this.buildHeaders(movieUrl),
                  signal: AbortSignal.timeout(15000),
                }).catch(() => null);
                if (playResp?.ok) {
                  const playData = await playResp.json().catch(() => null);
                  finalUrl = extractIframeFromPayload(playData);
                }
              }

              return { idx, item, finalUrl };
            }),
          );

          for (const { idx, item, finalUrl } of resolvedItems) {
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
                qualite: inferQualityFromLabels({
                  nomServeur: playerInfo.nom_serveur,
                  fournisseur: playerInfo.fournisseur,
                  urlIframe: finalUrl,
                  rawLabel: rawItem,
                }),
                url_iframe: finalUrl,
                statut: 'actif',
                detail: 'API resolve/play',
              });
              resolveApiCount += 1;
            }
          }
        }
      } catch {
        // Fallback silencieux si resolve non exposé en GET direct
      }
    }

    // 3b. Fallback Madara ?host=... si host-select propose des URLs redirect ou des options serveur sans thisChapterSources
    const hasMyTvAlready = () =>
      Array.from(lecteursMap.values()).some((l) =>
        isMyTvPlayer({
          urlIframe: l.url_iframe,
          fournisseur: l.fournisseur,
          nomServeur: l.nom_serveur,
        }),
      );

    if (embeddedSources.length === 0 && !(options?.onlyMyTv && hasMyTvAlready())) {
      const candidateHosts: Array<{ url: string; label: string }> = [...hostSelectRedirects];
      if (candidateHosts.length === 0 && hostSelectQueryValues.length > 1) {
        const baseParsed = new URL(movieUrl);
        for (const item of hostSelectQueryValues.slice(0, 24)) {
          const nextUrl = new URL(baseParsed.toString());
          nextUrl.searchParams.set('host', item.value);
          candidateHosts.push({ url: nextUrl.toString(), label: item.label });
        }
      }
      if (candidateHosts.length > 0) {
        const mytvTaggedHosts = candidateHosts.filter((h) =>
          isMyTvPlayer({ rawLabel: h.label, urlIframe: h.url }),
        );
        const prioritizedHosts =
          options?.onlyMyTv && mytvTaggedHosts.length > 0
            ? mytvTaggedHosts
            : [
                ...mytvTaggedHosts,
                ...candidateHosts.filter((h) => !isMyTvPlayer({ rawLabel: h.label, urlIframe: h.url })),
              ];
        const hostsToFetch = prioritizedHosts.slice(0, options?.onlyMyTv ? 8 : 16);
        const movieOriginHost = new URL(movieUrl).host;
        const subHostBatchSize = options?.onlyMyTv ? 1 : 2;

        for (let hBase = 0; hBase < hostsToFetch.length; hBase += subHostBatchSize) {
          if (options?.onlyMyTv && hasMyTvAlready()) {
            break;
          }
          const hBatch = hostsToFetch.slice(hBase, hBase + subHostBatchSize);
          await Promise.all(
            hBatch.map(async ({ url: hostUrl, label }, offset) => {
              const idx = hBase + offset;
              try {
                const safeHostUrl = validatePublicHttpUrl(hostUrl, movieOriginHost);
                if (safeHostUrl === movieUrl) return;
                const hResp = await fetch(safeHostUrl, {
                  headers: this.buildHeaders(movieUrl),
                  signal: AbortSignal.timeout(12000),
                });
                if (!hResp.ok) return;
                const hHtml = await hResp.text();
                const hSources = extractMadaraChapterSources(hHtml);
                for (const srcItem of hSources) {
                  if (!lecteursMap.has(srcItem.iframeUrl)) {
                    const playerInfo = normalizePlayerInfo({
                      rawServerLabel: srcItem.serverLabel,
                      rawItemLabel: srcItem.itemLabel || label,
                      urlIframe: srcItem.iframeUrl,
                      fallbackLang: episodeLang,
                    });
                    lecteursMap.set(srcItem.iframeUrl, {
                      nom_serveur: playerInfo.nom_serveur,
                      fournisseur: playerInfo.fournisseur,
                      langue: playerInfo.langue,
                      qualite: inferQualityFromLabels({
                        nomServeur: playerInfo.nom_serveur,
                        fournisseur: playerInfo.fournisseur,
                        urlIframe: srcItem.iframeUrl,
                        rawLabel: srcItem.itemLabel || label,
                      }),
                      url_iframe: srcItem.iframeUrl,
                      statut: 'actif',
                      detail: 'Madara host redirect',
                    });
                  }
                }
                if (hSources.length === 0) {
                  const $h = cheerio.load(hHtml);
                  $h('iframe').each((_, el) => {
                    const rawSrc = (
                      $h(el).attr('src') ||
                      $h(el).attr('data-src') ||
                      $h(el).attr('data-lazy-src') ||
                      $h(el).attr('data-litespeed-src') ||
                      ''
                    ).trim();
                    if (!rawSrc || rawSrc.startsWith('about:')) return;
                    const src = rawSrc.startsWith('//') ? `https:${rawSrc}` : rawSrc;
                    if (
                      src.startsWith('http') &&
                      !isIgnoredIframeUrl(src) &&
                      !isContainerIframeUrl(src) &&
                      !lecteursMap.has(src)
                    ) {
                      const playerInfo = normalizePlayerInfo({
                        rawServerLabel: `Serveur ${idx + 1}`,
                        rawItemLabel: label || undefined,
                        urlIframe: src,
                        fallbackLang: episodeLang,
                      });
                      lecteursMap.set(src, {
                        nom_serveur: playerInfo.nom_serveur,
                        fournisseur: playerInfo.fournisseur,
                        langue: playerInfo.langue,
                        qualite: inferQualityFromLabels({
                          nomServeur: playerInfo.nom_serveur,
                          fournisseur: playerInfo.fournisseur,
                          urlIframe: src,
                          rawLabel: label,
                        }),
                        url_iframe: src,
                        statut: 'actif',
                        detail: 'Madara host redirect',
                      });
                    }
                  });
                }
              } catch {
                // Fallback silencieux
              }
            }),
          );
        }
      }
    }

    // 3c. Fallback final : balises <iframe src="..."> embarquées dans n'importe quel <script>
    if (lecteursMap.size === 0 && scriptIframeCandidates.length > 0) {
      scriptIframeCandidates.forEach((src, idx) => {
        if (isContainerIframeUrl(src) || lecteursMap.has(src)) return;
        const playerInfo = normalizePlayerInfo({
          rawServerLabel: `Serveur ${idx + 1}`,
          urlIframe: src,
          fallbackLang: episodeLang,
        });
        lecteursMap.set(src, {
          nom_serveur: playerInfo.nom_serveur,
          fournisseur: playerInfo.fournisseur,
          langue: playerInfo.langue,
          qualite: inferQualityFromLabels({
            nomServeur: playerInfo.nom_serveur,
            fournisseur: playerInfo.fournisseur,
            urlIframe: src,
          }),
          url_iframe: src,
          statut: 'actif',
          detail: 'Script HTML iframe',
        });
      });
    }

    const lecteurs = sortLecteursDeterministically(Array.from(lecteursMap.values()));
    const hasMyTvExtracted = lecteurs.some((l) =>
      isMyTvPlayer({
        urlIframe: l.url_iframe,
        fournisseur: l.fournisseur,
        nomServeur: l.nom_serveur,
      }),
    );
    const needsBrowserFallback =
      lecteurs.length === 0 ||
      unresolvedContainerCount > 0 ||
      (hasCfpButtons && resolveApiCount === 0) ||
      (hasMyTvControlHint && !hasMyTvExtracted) ||
      (hostSelectOptionCount > 1 && embeddedSources.length === 0 && resolveApiCount === 0 && lecteurs.length <= 1);

    if (verifyDeadLinks && lecteurs.length > 0 && !needsBrowserFallback) {
      await Promise.all(
        lecteurs.map(async (l) => {
          const res = await this.checkDeadLink(l.url_iframe, movieUrl, {
            fournisseur: l.fournisseur,
            nomServeur: l.nom_serveur,
          });
          l.statut = res.statut;
          l.detail = res.detail;
        }),
      );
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
      needsBrowserFallback,
      hasInteractivePlayerControls: hasCfpButtons || hostSelectOptionCount > 1,
      hasInlineCompleteSources: embeddedSources.length > 0 || resolveApiCount > 0,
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
      await page.goto(movieUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
      const initialHtml = await page.content().catch(() => '');
      const hasEmbeddedChapterSources = /var\s+thisChapterSources\s*=/i.test(initialHtml);
      if (!hasEmbeddedChapterSources) {
        await Promise.race([
          page.waitForResponse((r) => r.url().includes('/wp-json/coflix/v1/resolve'), { timeout: 3500 }),
          page.waitForSelector('select.host-select, button.cfp-menu-btn, button.cfp-item, iframe', {
            timeout: 3500,
          }),
        ]).catch(() => undefined);
        await page.waitForTimeout(450);
      }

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
              const raw = (
                el.getAttribute('src') ||
                el.getAttribute('data-src') ||
                el.getAttribute('data-lazy-src') ||
                ''
              ).trim();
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
                  const raw = (
                    el.getAttribute('src') ||
                    el.getAttribute('data-src') ||
                    el.getAttribute('data-lazy-src') ||
                    ''
                  ).trim();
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
        const isMyTv = isMyTvPlayer({
          urlIframe: capturedUrl,
          fournisseur: playerInfo.fournisseur,
          nomServeur: playerInfo.nom_serveur,
          rawLabel: rawItemLabel,
        });
        const statut: 'actif' | 'mort' = isMyTv
          ? 'actif'
          : networkDeadUrls.has(capturedUrl)
            ? 'mort'
            : 'actif';
        const detail = isMyTv
          ? 'MyTV protégé (pubs ignorées)'
          : statut === 'mort'
            ? 'HTTP 404/410 réseau'
            : 'OK';
        lecteursMap.set(capturedUrl, {
          nom_serveur: playerInfo.nom_serveur,
          fournisseur: playerInfo.fournisseur,
          langue: playerInfo.langue,
          qualite: inferQualityFromLabels({
            nomServeur: playerInfo.nom_serveur,
            fournisseur: playerInfo.fournisseur,
            urlIframe: capturedUrl,
            rawLabel: rawItemLabel,
          }),
          url_iframe: capturedUrl,
          statut,
          detail,
        });
      };

      const resolveBestIframeAfterClick = async (
        prevPlayCount: number,
        prevFrames: Set<string>,
      ): Promise<string[]> => {
        let nowFrames: string[] = [];
        let freshFrames: string[] = [];
        for (let attempt = 0; attempt < 10; attempt += 1) {
          await page.waitForTimeout(250);
          nowFrames = await readAllFrameIframes();
          freshFrames = nowFrames.filter((u) => !prevFrames.has(u));
          if (
            freshFrames.some((u) => !isContainerIframeUrl(u)) ||
            latestPlayUrls.length > prevPlayCount
          ) {
            break;
          }
        }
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
      // STRATÉGIE A0 : Madara JSON embarqué (`var thisChapterSources = {...}`)
      // ---------------------------------------------------------------------
      const pageHtmlContent = await page.content().catch(() => '');
      const embeddedChapterSources = extractMadaraChapterSources(pageHtmlContent);
      for (const srcItem of embeddedChapterSources) {
        await registerCapturedUrl(srcItem.iframeUrl, srcItem.serverLabel, srcItem.itemLabel);
      }

      // ---------------------------------------------------------------------
      // STRATÉGIE A : Sélecteur Madara <select class="selectpicker host-select">
      // ---------------------------------------------------------------------
      const hostSelect = page.locator('select.host-select, select.selectpicker.host-select').first();
      const hasHostSelect = (await hostSelect.count()) > 0;

      if (hasHostSelect && embeddedChapterSources.length === 0) {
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
              if (!page.url().startsWith(pageOrigin)) {
                await page.goto(movieUrl, { waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => undefined);
                await menuBtn.click({ timeout: 3000 }).catch(() => undefined);
                await page.waitForTimeout(300);
                await itemBtn.click({ timeout: 5000 }).catch(() => undefined);
              }
              let resolvedUrls = await resolveBestIframeAfterClick(prevPlayCount, prevDomIframes);
              // Si une pub ou un overlay a intercepté le 1er clic (comportement MyTV : clic -> pub -> retour -> 2e clic)
              if (resolvedUrls.length === 0) {
                await itemBtn.click({ timeout: 4000, force: true }).catch(() => undefined);
                resolvedUrls = await resolveBestIframeAfterClick(prevPlayCount, prevDomIframes);
              }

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
            if (!page.url().startsWith(pageOrigin)) {
              await page.goto(movieUrl, { waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => undefined);
              await itemBtn.click({ timeout: 5000 }).catch(() => undefined);
            }
            let resolvedUrls = await resolveBestIframeAfterClick(prevPlayCount, prevDomIframes);
            if (resolvedUrls.length === 0) {
              await itemBtn.click({ timeout: 4000, force: true }).catch(() => undefined);
              resolvedUrls = await resolveBestIframeAfterClick(prevPlayCount, prevDomIframes);
            }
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

      const finalLecteurs = Array.from(lecteursMap.values());
      if (verifyDeadLinks && finalLecteurs.length > 0) {
        await Promise.all(
          finalLecteurs.map(async (l) => {
            if (l.statut !== 'actif') return;
            const res = await this.checkDeadLink(l.url_iframe, movieUrl, {
              fournisseur: l.fournisseur,
              nomServeur: l.nom_serveur,
            });
            l.statut = res.statut;
            l.detail = res.detail;
          }),
        );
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
        lecteurs: sortLecteursDeterministically(finalLecteurs),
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
        '--disable-gpu',
        '--disable-software-rasterizer',
        '--disable-extensions',
        '--disable-background-networking',
        '--renderer-process-limit=1',
        '--js-flags=--max-old-space-size=128',
        '--mute-audio',
      ],
    });

    const context = await browser.newContext({
      userAgent: randomUserAgent(),
      viewport: { width: 1366, height: 900 },
      locale: 'fr-FR',
      timezoneId: 'Europe/Paris',
    });

    await context.route('**/*', (route) => {
      const req = route.request();
      const resourceType = req.resourceType();
      if (
        resourceType === 'image' ||
        resourceType === 'stylesheet' ||
        resourceType === 'font' ||
        resourceType === 'media' ||
        resourceType === 'texttrack' ||
        resourceType === 'manifest' ||
        resourceType === 'eventsource' ||
        resourceType === 'websocket'
      ) {
        return route.abort();
      }
      const reqUrl = req.url().toLowerCase();
      if (
        reqUrl.includes('googlesyndication.com') ||
        reqUrl.includes('doubleclick.net') ||
        reqUrl.includes('googletagmanager.com') ||
        reqUrl.includes('google-analytics.com') ||
        reqUrl.includes('facebook.net') ||
        reqUrl.includes('popads.') ||
        reqUrl.includes('popcash.') ||
        reqUrl.includes('propellerads.') ||
        reqUrl.includes('adsterra') ||
        reqUrl.includes('monetag') ||
        reqUrl.includes('hilltopads') ||
        reqUrl.includes('clickadu') ||
        reqUrl.includes('exoclick') ||
        reqUrl.includes('juicyads') ||
        reqUrl.includes('trafficjunky') ||
        reqUrl.includes('acscdn.') ||
        reqUrl.includes('onclkds.') ||
        reqUrl.includes('admaven') ||
        reqUrl.includes('ad-maven') ||
        reqUrl.includes('bidvertiser')
      ) {
        return route.abort();
      }
      return route.continue();
    });

    await context.addInitScript(
      "Object.defineProperty(navigator, 'webdriver', { get: () => undefined }); window.open = () => null;",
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

    let httpCandidate: Awaited<ReturnType<RobotOrchestrator['extractMovieViaHttp']>> | null = null;
    let httpError: Error | null = null;
    try {
      httpCandidate = await this.extractMovieViaHttp(safeUrl, verifyDeadLinks);
    } catch (err) {
      httpError = err instanceof Error ? err : new Error('Échec HTTP');
    }

    if (httpCandidate && (!httpCandidate.needsBrowserFallback || !preferPlaywright || !hasChromium)) {
      extracted = httpCandidate;
    } else if (preferPlaywright && hasChromium) {
      if (isRenderMemoryTightForChromium(true)) {
        this.db.checkpointWal();
        await sleep(150);
        if (isRenderMemoryTightForChromium(true)) {
          throw new Error(
            'Mémoire Render limitée (512 Mo) : basculez le moteur sur « HTTP / API Rapide » pour éviter un arrêt 502.',
          );
        }
      }
      const { browser, context } = await this.launchPlaywrightBrowser(new URL(safeUrl).origin);
      try {
        extracted = await this.extractMovieWithPlaywrightContext(context, safeUrl, verifyDeadLinks);
      } finally {
        await context.close().catch(() => undefined);
        await browser.close().catch(() => undefined);
      }
    } else if (httpError) {
      throw httpError;
    } else {
      extracted = httpCandidate!;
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

    let syncRes: { synced: boolean; savedLecteurs: number; error?: string } = {
      synced: false,
      savedLecteurs: 0,
    };

    if (extracted.lecteurs.length > 0) {
      await Promise.all(
        extracted.lecteurs.map(async (l) => {
          if (l.statut !== 'actif') return;
          const probe = await this.probeLecteurQuality(l.url_iframe, safeUrl, {
            nomServeur: l.nom_serveur,
            fournisseur: l.fournisseur,
          });
          l.qualite = pickBestQuality([l.qualite, probe.qualite]);
          if (probe.statut === 'mort') {
            l.statut = 'mort';
            l.detail = probe.detail;
          }
        }),
      );

      const filmId = this.db.upsertFilm(extracted.titre, extracted.tmdbId, safeUrl, null, filmMeta);
      this.db.saveLecteurs(filmId, extracted.lecteurs);
      syncRes = await this.db.syncFilmToSupabase(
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
    } else {
      this.addLog(`  ↳ 0 lecteur détecté sur ${safeUrl} — fiche non enregistrée en base.`);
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
    if (this.hydrating) {
      throw new Error(
        'Restauration initiale depuis Supabase en cours : patientez quelques secondes afin de préserver votre avancement.',
      );
    }
    if (this.status === 'running' || this.status === 'paused') {
      throw new Error('Un robot est déjà actif.');
    }
    if (this.totalDiscoveredCount === 0) {
      throw new Error('Aucun film découvert. Lancez d’abord le Robot Sitemap XML.');
    }

    this.activeRobot = 'extractor';
    this.status = 'running';
    this.pauseRequested = false;
    this.stopRequested = false;
    this.current = 0;
    this.total = this.totalDiscoveredCount;
    this.skipped = 0;
    this.errors = 0;
    this.playersSaved = 0;
    this.deadDetected = 0;
    this.currentUrl = '';

    void this.runBatchLoop({ ...options, autoPreflight: options.autoPreflight ?? true });
  }

  private async runBatchLoop(options: BatchScrapeOptions): Promise<{ preflightOk: boolean }> {
    const summary = this.db.getDiscoveredSitemapSummary();
    this.totalDiscoveredCount = summary.totalDiscovered;
    const totalEntries = summary.totalDiscovered;
    const usePlaywright =
      options.engineMode === 'playwright' && Boolean(detectChromiumExecutable());
    const requestedWorkers = normalizeWorkerConcurrency(
      options.concurrency ?? this.db.getAutopilotConfig().concurrency,
      'http',
    );
    const workerCount = process.env.RENDER ? Math.min(requestedWorkers, 4) : requestedWorkers;
    const runPreflight = options.autoPreflight !== false;

    this.activeRobot = 'extractor';
    this.status = 'running';
    this.pauseRequested = false;
    this.stopRequested = false;
    this.current = 0;
    this.total = totalEntries;
    this.skipped = 0;
    this.errors = 0;
    this.playersSaved = 0;
    this.deadDetected = 0;
    this.workersConfigured = workerCount;
    this.workersActive = 1;
    this.currentUrl = '';

    const minVerifiedAfterIso =
      options.minVerifiedAfterIso !== undefined
        ? options.minVerifiedAfterIso
        : REANALYZE_DEPLOY_EPOCH_ISO;
    const pendingCount = options.forceRescan
      ? totalEntries
      : this.db.countPendingSitemapUpdates(minVerifiedAfterIso);
    this.skipped = Math.max(0, totalEntries - pendingCount);
    this.current = this.skipped;

    if (pendingCount === 0) {
      this.progressTracker.start(0, 'fiches');
      this.status = 'completed';
      this.workersActive = 0;
      this.activeRobot = 'idle';
      this.addLog(`Toutes les fiches sont déjà à jour (${this.skipped} ignorée(s)).`);
      return { preflightOk: true };
    }

    this.progressTracker.start(pendingCount, 'fiches');
    this.addLog(
      `Robot Extracteur + Renfort x${workerCount} démarré (${
        usePlaywright ? 'Auto-Hybride HTTP d’abord + Playwright 1 onglet' : 'HTTP/API Rapide'
      }) : ${pendingCount} fiche(s) à traiter (${this.skipped} déjà à jour).`,
    );

    let preflightOk = true;
    let completedInRun = 0;
    let consecutiveBlocks = 0;

    // Gestionnaire paresseux et sérialisé pour Chromium (strictement 1 onglet actif max pour protéger les 512 Mo RAM)
    let fallbackBrowser: Browser | null = null;
    let fallbackContext: BrowserContext | null = null;
    let fallbackUses = 0;
    let playwrightQueue: Promise<void> = Promise.resolve();
    const MAX_BROWSER_USES = process.env.RENDER ? 4 : 40;
    const RSS_PRESSURE_BYTES = 195 * 1024 * 1024;

    const closeFallbackBrowser = async (): Promise<void> => {
      const ctx = fallbackContext;
      const br = fallbackBrowser;
      fallbackContext = null;
      fallbackBrowser = null;
      fallbackUses = 0;
      if (ctx) await ctx.close().catch(() => undefined);
      if (br) await br.close().catch(() => undefined);
    };

    const runPlaywrightFallback = async (movieUrl: string) => {
      let resultPromise!: Promise<
        Awaited<ReturnType<RobotOrchestrator['extractMovieWithPlaywrightContext']>>
      >;
      const task = playwrightQueue.then(async () => {
        if (fallbackBrowser && !fallbackBrowser.isConnected()) {
          await closeFallbackBrowser();
        }
        if (!fallbackBrowser || !fallbackContext) {
          if (isRenderMemoryTightForChromium(true)) {
            this.db.checkpointWal();
            await sleep(150);
            if (isRenderMemoryTightForChromium(true)) {
              throw new Error(
                'Mémoire Render saturée pour Chromium (512 Mo max) : passage recommandé en « HTTP / API Rapide ».',
              );
            }
          }
          const launched = await this.launchPlaywrightBrowser();
          fallbackBrowser = launched.browser;
          fallbackContext = launched.context;
          fallbackUses = 0;
        }
        try {
          const res = await this.extractMovieWithPlaywrightContext(
            fallbackContext,
            movieUrl,
            options.verifyDeadLinks,
          );
          fallbackUses += 1;
          if (fallbackUses >= MAX_BROWSER_USES || isRenderMemoryTightForChromium(false)) {
            await closeFallbackBrowser();
          }
          return res;
        } catch (err) {
          await closeFallbackBrowser();
          throw err;
        }
      });
      resultPromise = task;
      playwrightQueue = task.then(
        () => undefined,
        () => undefined,
      );
      return resultPromise;
    };

    const extractSmart = async (movieUrl: string) => {
      let httpCandidate: Awaited<ReturnType<RobotOrchestrator['extractMovieViaHttp']>> | null = null;
      let httpError: Error | null = null;
      try {
        httpCandidate = await this.extractMovieViaHttp(movieUrl, options.verifyDeadLinks);
      } catch (err) {
        httpError = err instanceof Error ? err : new Error('Échec HTTP');
      }

      if (httpCandidate && (!httpCandidate.needsBrowserFallback || !usePlaywright)) {
        return httpCandidate;
      }

      if (usePlaywright) {
        const msg = httpError?.message.toLowerCase() || '';
        const retryInBrowser =
          Boolean(httpCandidate?.needsBrowserFallback) ||
          msg.includes('403') ||
          msg.includes('503') ||
          msg.includes('cloudflare');
        if (retryInBrowser) {
          return runPlaywrightFallback(movieUrl);
        }
      }

      if (httpError) {
        throw httpError;
      }
      return httpCandidate!;
    };

    const supabasePendingBatch: Array<{
      rawTitre: string;
      tmdbId: string | null;
      urlSource: string;
      lastmod: string | null;
      lecteurs: PlayerUpsertInput[];
      metadata: {
        media_type: MediaType;
        titre_serie: string | null;
        saison: number | null;
        episode: number | null;
        code_episode: string | null;
        annee: number | null;
        slug: string;
        cle_tri: string;
      };
    }> = [];
    let activeFlushPromise: Promise<void> = Promise.resolve();
    let flushInFlight = false;
    let savedSinceCheckpoint = 0;

    const flushSupabaseBatch = async (force = false): Promise<void> => {
      if (!this.db.isSupabaseConfigured()) return;
      if (!force && supabasePendingBatch.length < 25) return;
      if (supabasePendingBatch.length === 0) {
        if (force) await activeFlushPromise;
        return;
      }

      if (flushInFlight) {
        await activeFlushPromise;
      }

      if (supabasePendingBatch.length === 0) return;
      const itemsToSync = supabasePendingBatch.splice(0, 50);
      flushInFlight = true;
      activeFlushPromise = (async () => {
        try {
          const res = await this.db.syncFilmsBatchToSupabase(itemsToSync);
          if (res.errors.length > 0) {
            this.addLog(`⚠ Synchro Supabase batch : ${res.errors[0]}`);
          } else {
            this.addLog(`  ↳ Lot synchronisé vers Supabase (${res.filmsSynced} fiches, ${res.lecteursSynced} lecteurs).`);
          }
        } catch (err) {
          this.addLog(`⚠ Synchro Supabase batch : ${err instanceof Error ? err.message : 'Erreur réseau'}`);
        } finally {
          flushInFlight = false;
        }
      })();
      if (force) {
        await activeFlushPromise;
        if (supabasePendingBatch.length > 0) {
          await flushSupabaseBatch(true);
        }
      }
    };

    const persistExtracted = async (
      entry: SitemapEntry,
      extracted: {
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
      },
      syncImmediately = false,
    ) => {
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
      savedSinceCheckpoint += 1;
      if (savedSinceCheckpoint >= 200) {
        savedSinceCheckpoint = 0;
        this.db.checkpointWal();
      }

      if (syncImmediately) {
        const syncRes = await this.db.syncFilmToSupabase(
          extracted.titre,
          extracted.tmdbId,
          entry.url,
          entry.lastmod,
          extracted.lecteurs,
          filmMeta,
        );
        return { savedCount, syncRes };
      }

      if (this.db.isSupabaseConfigured()) {
        supabasePendingBatch.push({
          rawTitre: extracted.titre,
          tmdbId: extracted.tmdbId,
          urlSource: entry.url,
          lastmod: entry.lastmod,
          lecteurs: extracted.lecteurs,
          metadata: filmMeta,
        });
        await flushSupabaseBatch(false);
      }

      return {
        savedCount,
        syncRes: {
          synced: this.db.isSupabaseConfigured(),
          savedLecteurs: savedCount,
        },
      };
    };

    const preflightSkippedUrls = new Set<string>();

    try {
      // 1. Test initial robuste (jusqu'à 3 fiches échantillons) afin qu'une seule page vide/404 ne bloque pas tout le catalogue
      if (runPreflight) {
        const sampleEntries = this.db.getPendingSitemapSamples(
          Boolean(options.forceRescan),
          minVerifiedAfterIso,
          pendingCount,
        );

        let verifiedPreflight = false;
        let lastDiag = diagnosePreflightFailure({
          playersCount: 0,
          url: sampleEntries[0]?.url || '',
        });

        for (const sampleEntry of sampleEntries) {
          if (this.stopRequested) break;
          preflightSkippedUrls.add(sampleEntry.url);
          this.currentUrl = sampleEntry.url;
          this.addLog(`Test automatique initial (${preflightSkippedUrls.size}/${sampleEntries.length}) : ${sampleEntry.url}`);

          try {
            const extracted = await extractSmart(sampleEntry.url);

            if (extracted.lecteurs.length === 0) {
              this.errors += 1;
              completedInRun += 1;
              this.current = this.skipped + completedInRun;
              this.progressTracker.update(completedInRun, pendingCount);
              lastDiag = diagnosePreflightFailure({ playersCount: 0, url: sampleEntry.url });
              this.addLog(`  ↳ 0 lecteur sur l'échantillon ${sampleEntry.url} — essai de l'échantillon suivant.`);
              continue;
            }

            const { savedCount, syncRes } = await persistExtracted(sampleEntry, extracted, true);
            if (this.db.isSupabaseConfigured() && !syncRes.synced && syncRes.error) {
              this.errors += 1;
              const diag = diagnosePreflightFailure({
                playersCount: savedCount,
                supabaseError: syncRes.error,
                url: sampleEntry.url,
              });
              this.preflightResult = {
                ok: false,
                titre: extracted.titre,
                url: sampleEntry.url,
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
                testedUrl: sampleEntry.url,
                playersFound: savedCount,
              });
              this.status = 'error';
              return { preflightOk: false };
            }

            const remaining = Math.max(0, pendingCount - preflightSkippedUrls.size);
            const msg =
              remaining > 0
                ? `« ${extracted.titre} » extrait avec ${savedCount} lecteur(s). Renfort x${workerCount} activé sur ${remaining} fiche(s) restante(s).`
                : `« ${extracted.titre} » extrait avec ${savedCount} lecteur(s).`;
            this.preflightResult = {
              ok: true,
              titre: extracted.titre,
              url: sampleEntry.url,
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
              testedUrl: sampleEntry.url,
              playersFound: savedCount,
            });
            const syncSuffix = this.db.isSupabaseConfigured()
              ? syncRes.synced
                ? ' · Supabase OK'
                : ` · Supabase erreur (${syncRes.error || 'inconnue'})`
              : '';
            completedInRun += 1;
            this.current = this.skipped + completedInRun;
            this.progressTracker.update(completedInRun, pendingCount);
            this.addLog(`[${this.current}/${this.total}] ${extracted.titre} — ${savedCount} lecteur(s)${syncSuffix}`);
            verifiedPreflight = true;
            break;
          } catch (err) {
            this.errors += 1;
            completedInRun += 1;
            this.current = this.skipped + completedInRun;
            this.progressTracker.update(completedInRun, pendingCount);
            const errMsg = (err instanceof Error ? err.message : 'Échec').slice(0, 220);
            lastDiag = diagnosePreflightFailure({ errorMessage: errMsg, url: sampleEntry.url });
            if (lastDiag.code !== 'NOT_FOUND') {
              this.preflightResult = {
                ok: false,
                url: sampleEntry.url,
                playersCount: 0,
                title: lastDiag.title,
                message: lastDiag.message,
                actionHint: lastDiag.actionHint,
                testedAt: new Date().toISOString(),
              };
              await this.notifyUser({
                level: 'error',
                stage: 'preflight',
                title: lastDiag.title,
                message: lastDiag.message,
                actionHint: lastDiag.actionHint,
                testedUrl: sampleEntry.url,
                playersFound: 0,
              });
              this.status = 'error';
              return { preflightOk: false };
            }
            this.addLog(`  ↳ Fiche test introuvable (${errMsg}) — essai d'un autre échantillon.`);
          }
        }

        if (!verifiedPreflight) {
          const fallbackUrl = sampleEntries[0]?.url || '';
          this.preflightResult = {
            ok: false,
            url: fallbackUrl,
            playersCount: 0,
            title: lastDiag.title,
            message: lastDiag.message,
            actionHint: lastDiag.actionHint,
            testedAt: new Date().toISOString(),
          };
          await this.notifyUser({
            level: 'error',
            stage: 'preflight',
            title: lastDiag.title,
            message: lastDiag.message,
            actionHint: lastDiag.actionHint,
            testedUrl: fallbackUrl,
            playersFound: 0,
          });
          this.status = 'error';
          return { preflightOk: false };
        }
      }

      // 2. Exécution parallèle en streaming keyset SQLite avec Robot Renfort HTTP-first (x1..x8) + Playwright 1 onglet
      const remainingEntriesCount = Math.max(0, pendingCount - preflightSkippedUrls.size);
      if (remainingEntriesCount > 0 && !this.stopRequested) {
        const activePoolSize = Math.max(1, Math.min(workerCount, remainingEntriesCount));
        this.workersActive = activePoolSize;

        const DB_BATCH_SIZE = 200;
        let chunkBuffer: SitemapEntry[] = [];
        let chunkIdx = 0;
        let lastFetchedUrl: string | null = null;
        let hasMoreChunks = true;
        let dispatchedCount = preflightSkippedUrls.size;

        const pullNextPendingEntry = (): { entry: SitemapEntry; orderIdx: number } | null => {
          while (true) {
            while (chunkIdx < chunkBuffer.length) {
              const candidate = chunkBuffer[chunkIdx];
              chunkIdx += 1;
              if (preflightSkippedUrls.has(candidate.url)) {
                continue;
              }
              dispatchedCount += 1;
              return { entry: candidate, orderIdx: dispatchedCount };
            }
            if (!hasMoreChunks) {
              return null;
            }
            const nextChunk = this.db.getPendingSitemapBatch(
              lastFetchedUrl,
              DB_BATCH_SIZE,
              Boolean(options.forceRescan),
              minVerifiedAfterIso,
            );
            if (nextChunk.length === 0) {
              hasMoreChunks = false;
              chunkBuffer = [];
              return null;
            }
            chunkBuffer = nextChunk;
            chunkIdx = 0;
            lastFetchedUrl = nextChunk[nextChunk.length - 1].url;
            if (nextChunk.length < DB_BATCH_SIZE) {
              hasMoreChunks = false;
            }
          }
        };

        const runWorker = async (workerId: number): Promise<void> => {
          while (!this.stopRequested) {
            while (this.pauseRequested && !this.stopRequested) {
              this.status = 'paused';
              await sleep(400);
            }
            if (this.stopRequested) {
              this.status = 'stopped';
              break;
            }

            const pulled = pullNextPendingEntry();
            if (!pulled) {
              break;
            }

            const { entry, orderIdx } = pulled;
            this.status = 'running';
            this.current = Math.min(this.total, this.skipped + orderIdx);
            this.currentUrl = entry.url;

            try {
              const extracted = await extractSmart(entry.url);

              consecutiveBlocks = 0;
              if (extracted.lecteurs.length === 0) {
                this.errors += 1;
                completedInRun += 1;
                this.progressTracker.update(completedInRun, pendingCount);
                this.addLog(
                  `[Ouvrier ${workerId} · ${this.current}/${this.total}] ${extracted.titre} — 0 lecteur trouvé (non sauvegardée, à réessayer)`,
                );
                continue;
              }

              const { savedCount } = await persistExtracted(entry, extracted, false);
              const syncSuffix = this.db.isSupabaseConfigured() ? ' · Batch Supabase' : '';

              completedInRun += 1;
              this.progressTracker.update(completedInRun, pendingCount);
              this.addLog(
                `[Ouvrier ${workerId} · ${this.current}/${this.total}] ${extracted.titre} — ${savedCount} lecteur(s)${syncSuffix}`,
              );

              if (process.env.RENDER && completedInRun % 50 === 0 && process.memoryUsage().rss > RSS_PRESSURE_BYTES) {
                this.db.checkpointWal();
                await sleep(250);
              }
            } catch (err) {
              this.errors += 1;
              completedInRun += 1;
              this.progressTracker.update(completedInRun, pendingCount);
              const errMsg = (err instanceof Error ? err.message : 'Échec').slice(0, 220);
              this.addLog(
                `Erreur [Ouvrier ${workerId} · ${this.current}/${this.total}] ${entry.url} : ${errMsg}`,
              );

              const lowerErr = errMsg.toLowerCase();
              if (
                lowerErr.includes('403') ||
                lowerErr.includes('429') ||
                lowerErr.includes('503') ||
                lowerErr.includes('cloudflare') ||
                lowerErr.includes('timeout')
              ) {
                consecutiveBlocks += 1;
                if (consecutiveBlocks >= 5) {
                  consecutiveBlocks = 0;
                  this.addLog(
                    'Protection anti-bot détectée : pause automatique 6s du renfort pour préserver l’IP.',
                  );
                  await sleep(6000);
                }
              }
            }

            if ((hasMoreChunks || chunkIdx < chunkBuffer.length) && !this.stopRequested) {
              const minMs = Math.max(0, options.delayMinSec) * 1000;
              const maxMs = Math.max(minMs, options.delayMaxSec * 1000);
              if (maxMs > 5) {
                const delayMs = minMs + Math.random() * (maxMs - minMs);
                if (delayMs > 5) {
                  await sleep(delayMs);
                }
              }
            }
          }
        };

        await Promise.all(
          Array.from({ length: activePoolSize }, (_, wIdx) => runWorker(wIdx + 1)),
        );
      }

      await flushSupabaseBatch(true);

      if (this.stopRequested) {
        this.status = 'stopped';
        this.addLog('Arrêt du Robot Extracteur confirmé.');
      } else {
        this.status = 'completed';
        const summaryMsg = `Extraction terminée (Renfort x${workerCount}) : ${this.playersSaved} lecteur(s) sauvé(s), ${this.skipped} ignoré(s), ${this.errors} erreur(s).`;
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
      const errMsg = (err instanceof Error ? err.message : 'Échec').slice(0, 220);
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
      await closeFallbackBrowser();
      this.db.checkpointWal();
      this.progressTracker.finish();
      this.activeRobot = 'idle';
      this.workersActive = 0;
      this.currentUrl = '';
    }
  }

  // -------------------------------------------------------------------------
  // ROBOT 4 : DÉTECTEUR DE QUALITÉ VIDÉO (HTTP/HLS LÉGER SANS RE-CRAWL)
  // -------------------------------------------------------------------------
  startQualityCheck(onlyUnknown = true): void {
    if (this.hydrating) {
      throw new Error(
        'Restauration initiale depuis Supabase en cours : patientez quelques secondes.',
      );
    }
    if (this.status === 'running' || this.status === 'paused') {
      throw new Error('Un robot est déjà actif.');
    }

    const totalTargets = this.db.countLecteursForQuality(onlyUnknown);
    if (totalTargets === 0) {
      throw new Error(
        onlyUnknown
          ? 'Tous les lecteurs actifs ont déjà une qualité identifiée.'
          : 'Aucun lecteur actif enregistré à analyser.',
      );
    }

    this.activeRobot = 'quality_check';
    this.status = 'running';
    this.pauseRequested = false;
    this.stopRequested = false;
    this.current = 0;
    this.total = totalTargets;
    this.skipped = 0;
    this.errors = 0;
    this.playersSaved = 0;
    this.deadDetected = 0;
    this.workersActive = 14;
    this.currentUrl = '';

    void this.runQualityCheckLoop(onlyUnknown, totalTargets);
  }

  private async runQualityCheckLoop(onlyUnknown: boolean, totalTargets: number): Promise<void> {
    const QUALITY_BATCH = 14;
    const DB_PAGE_SIZE = 500;
    this.workersActive = Math.min(QUALITY_BATCH, totalTargets);
    this.progressTracker.start(totalTargets, 'lecteurs');
    this.addLog(
      `Robot Détecteur de Qualité démarré sur ${totalTargets} lecteur(s) actif(s) (parallèle x${this.workersActive}).`,
    );

    let syncChain: Promise<void> = Promise.resolve();
    let warnedMissingColumn = false;

    try {
      let lastId = 0;
      let processedCount = 0;

      while (!this.stopRequested) {
        const pageRows = this.db.getLecteursBatchForQuality(onlyUnknown, lastId, DB_PAGE_SIZE);
        if (pageRows.length === 0) {
          break;
        }
        lastId = pageRows[pageRows.length - 1].id;

        for (let i = 0; i < pageRows.length; i += QUALITY_BATCH) {
          while (this.pauseRequested && !this.stopRequested) {
            this.status = 'paused';
            await sleep(400);
          }
          if (this.stopRequested) {
            this.status = 'stopped';
            this.addLog('Arrêt du Robot Détecteur de Qualité.');
            break;
          }
          this.status = 'running';

          const chunk = pageRows.slice(i, i + QUALITY_BATCH);
          this.currentUrl = chunk[0]?.url_iframe || '';
          const qualityUpdates: Array<{
            urlIframe: string;
            qualite: VideoQuality;
            statut?: 'actif' | 'mort';
          }> = [];
          const deadUpdates: Array<{
            urlSource: string;
            urlIframe: string;
            statut: 'actif' | 'mort';
            previousStatut: 'actif' | 'mort';
          }> = [];

          await Promise.all(
            chunk.map(async (target) => {
              const probe = await this.probeLecteurQuality(target.url_iframe, target.url_source, {
                nomServeur: target.nom_serveur,
                fournisseur: target.fournisseur,
              });
              const resolvedQuality = pickBestQuality([target.qualite, probe.qualite]);

              processedCount += 1;
              this.current = processedCount;
              this.progressTracker.update(processedCount, totalTargets);

              if (probe.statut === 'mort') {
                this.db.updateLecteurStatusAndQuality(target.id, 'mort', resolvedQuality);
                deadUpdates.push({
                  urlSource: target.url_source,
                  urlIframe: target.url_iframe,
                  statut: 'mort',
                  previousStatut: target.statut,
                });
                if (resolvedQuality !== 'Inconnue') {
                  qualityUpdates.push({
                    urlIframe: target.url_iframe,
                    qualite: resolvedQuality,
                    statut: 'mort',
                  });
                }
                this.deadDetected += 1;
              } else if (resolvedQuality !== 'Inconnue') {
                this.db.updateLecteurQuality(target.id, resolvedQuality);
                qualityUpdates.push({
                  urlIframe: target.url_iframe,
                  qualite: resolvedQuality,
                  statut: 'actif',
                });
                this.playersSaved += 1;
                if (this.playersSaved <= 8 || this.playersSaved % 50 === 0) {
                  this.addLog(
                    `[${processedCount}/${this.total}] ${target.nom_serveur} -> ${resolvedQuality} (${probe.detail})`,
                  );
                }
              } else {
                this.skipped += 1;
              }
            }),
          );

          if ((qualityUpdates.length > 0 || deadUpdates.length > 0) && this.db.isSupabaseConfigured()) {
            await syncChain;
            syncChain = (async () => {
              if (qualityUpdates.length > 0) {
                const qRes = await this.db.syncLecteurQualitiesBatchToSupabase(qualityUpdates);
                if (qRes.columnMissing && !warnedMissingColumn) {
                  warnedMissingColumn = true;
                  this.addLog(
                    '⚠ Colonne Supabase `lecteurs.qualite` absente : qualités sauvées en local SQLite. Exécutez `ALTER TABLE public.lecteurs ADD COLUMN IF NOT EXISTS qualite TEXT NOT NULL DEFAULT \'Inconnue\';` dans Supabase.',
                  );
                }
              }
              if (deadUpdates.length > 0) {
                await this.db.syncLecteurStatusesBatchToSupabase(deadUpdates);
              }
            })().catch(() => undefined);
          }

          await sleep(20);
        }

        this.db.checkpointWal();
        if (pageRows.length < DB_PAGE_SIZE) {
          break;
        }
      }

      await syncChain;

      if (!this.stopRequested) {
        this.status = 'completed';
        const summaryMsg = `Détection qualité terminée : ${this.playersSaved} qualité(s) identifiée(s), ${this.skipped} inconnue(s), ${this.deadDetected} lien(s) mort(s).`;
        this.addLog(summaryMsg);
        await this.notifyUser({
          level: 'success',
          stage: 'quality_check',
          title: 'Détecteur de Qualité terminé',
          message: summaryMsg,
          playersFound: this.playersSaved,
          sendWebhook: false,
        });
      }
    } catch (err) {
      this.status = 'error';
      this.addLog(
        `Erreur Robot Détecteur de Qualité : ${err instanceof Error ? err.message : 'Inconnue'}`,
      );
    } finally {
      await syncChain.catch(() => undefined);
      this.db.checkpointWal();
      this.progressTracker.finish();
      this.activeRobot = 'idle';
      this.workersActive = 0;
      this.currentUrl = '';
    }
  }

  async purgeDeadLinks(): Promise<{
    localLecteursDeleted: number;
    localEmptyFilmsDeleted: number;
    supabaseLecteursDeleted: number;
    error?: string;
  }> {
    if (this.hydrating || this.status === 'running' || this.status === 'paused' || this.autopilotRunning) {
      throw new Error('Impossible de purger les liens morts pendant qu’un robot ou une restauration est actif.');
    }
    const res = await this.db.purgeDeadLecteurs();
    this.recomputePendingUpdateCount();
    this.addLog(
      `Purge liens morts : ${res.localLecteursDeleted} lecteur(s) supprimé(s) (${res.supabaseLecteursDeleted} sur Supabase), ${res.localEmptyFilmsDeleted} fiche(s) vide(s) retirée(s).`,
    );
    return res;
  }

  // -------------------------------------------------------------------------
  // ROBOT 3 : VÉRIFICATEUR DE LIENS MORTS (PAGINÉ PAR LOTS POUR FAIBLE RAM)
  // -------------------------------------------------------------------------
  startHealthCheck(onlyActive = false): void {
    if (this.status === 'running' || this.status === 'paused') {
      throw new Error('Un robot est déjà actif.');
    }

    const totalTargets = this.db.countLecteurs(onlyActive);
    if (totalTargets === 0) {
      throw new Error('Aucun lecteur enregistré à vérifier.');
    }

    this.activeRobot = 'health_check';
    this.status = 'running';
    this.pauseRequested = false;
    this.stopRequested = false;
    this.current = 0;
    this.total = totalTargets;
    this.skipped = 0;
    this.errors = 0;
    this.playersSaved = 0;
    this.deadDetected = 0;
    this.workersActive = 12;
    this.currentUrl = '';

    void this.runHealthCheckLoop(onlyActive, totalTargets);
  }

  private async runHealthCheckLoop(onlyActive: boolean, totalTargets: number): Promise<void> {
    const CHECK_BATCH = 12;
    const DB_PAGE_SIZE = 500;
    this.workersActive = Math.min(CHECK_BATCH, totalTargets);
    this.progressTracker.start(totalTargets, 'liens');
    this.addLog(
      `Robot Vérificateur démarré sur ${totalTargets} lecteur(s) (parallèle x${this.workersActive}).`,
    );

    let healthSyncPromise: Promise<void> = Promise.resolve();

    try {
      let lastId = 0;
      let processed = 0;

      while (!this.stopRequested) {
        const pageRows = this.db.getLecteursBatch(onlyActive, lastId, DB_PAGE_SIZE);
        if (pageRows.length === 0) {
          break;
        }
        lastId = pageRows[pageRows.length - 1].id;

        for (let i = 0; i < pageRows.length; i += CHECK_BATCH) {
          if (this.stopRequested) {
            this.status = 'stopped';
            this.addLog('Arrêt du Robot Vérificateur.');
            break;
          }

          const chunk = pageRows.slice(i, i + CHECK_BATCH);
          this.currentUrl = chunk[0]?.url_iframe || '';
          const statusUpdates: Array<{
            urlSource: string;
            urlIframe: string;
            statut: 'actif' | 'mort';
            previousStatut: 'actif' | 'mort';
          }> = [];

          await Promise.all(
            chunk.map(async (target, offset) => {
              const globalIdx = processed + i + offset + 1;
              this.current = Math.max(this.current, globalIdx);

              if (target.url_iframe.includes('.example.test')) {
                this.playersSaved += 1;
                this.progressTracker.update(this.playersSaved, totalTargets);
                this.addLog(`[${globalIdx}/${this.total}] Démo conservée : ${target.nom_serveur}`);
                return;
              }

              const result = await this.checkDeadLink(target.url_iframe, target.url_source, {
                fournisseur: target.fournisseur,
                nomServeur: target.nom_serveur,
              });
              this.db.updateLecteurStatus(target.id, result.statut);
              statusUpdates.push({
                urlSource: target.url_source,
                urlIframe: target.url_iframe,
                statut: result.statut,
                previousStatut: target.statut,
              });
              this.playersSaved += 1;
              this.progressTracker.update(this.playersSaved, totalTargets);
              if (result.statut === 'mort') {
                this.deadDetected += 1;
                this.addLog(
                  `[MORT] ${target.nom_serveur} (${result.detail}) -> ${target.url_iframe}`,
                );
              } else if ((globalIdx - 1) % 25 === 0 || globalIdx <= 8) {
                this.addLog(`[ACTIF] ${target.nom_serveur} (${result.detail})`);
              }
            }),
          );

          if (statusUpdates.length > 0 && this.db.isSupabaseConfigured()) {
            await healthSyncPromise;
            healthSyncPromise = this.db
              .syncLecteurStatusesBatchToSupabase(statusUpdates)
              .catch(() => undefined);
          }

          await sleep(25);
        }

        processed += pageRows.length;
        this.db.checkpointWal();
        if (pageRows.length < DB_PAGE_SIZE) {
          break;
        }
      }

      await healthSyncPromise;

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
      await healthSyncPromise.catch(() => undefined);
      this.db.checkpointWal();
      this.progressTracker.finish();
      this.activeRobot = 'idle';
      this.workersActive = 0;
      this.currentUrl = '';
    }
  }

  pause(): void {
    if (this.status === 'running') {
      this.pauseRequested = true;
      this.status = 'paused';
      this.progressTracker.pause();
      this.addLog('Mise en pause demandée.');
    }
  }

  resume(): void {
    if (this.status === 'paused') {
      this.pauseRequested = false;
      this.status = 'running';
      this.progressTracker.resume();
      this.addLog('Reprise demandée.');
    }
  }

  stop(): void {
    if (this.status === 'running' || this.status === 'paused') {
      this.stopRequested = true;
      this.pauseRequested = false;
      this.progressTracker.resume();
      this.addLog('Arrêt immédiat demandé.');
    }
  }

  // -------------------------------------------------------------------------
  // ROBOT 5 : RÉCUPÉRATION CIBLÉE MYTV (ANIMÉS EXISTANTS UNIQUEMENT, SANS SITEMAP)
  // -------------------------------------------------------------------------
  async reactivateExistingMyTvLinks(): Promise<{
    localReactivated: number;
    supabaseReactivated: number;
  }> {
    const res = await this.db.reactivateMyTvLecteurs();
    if (res.localReactivated > 0 || res.supabaseReactivated > 0) {
      this.addLog(
        `MyTV réactivés : ${res.localReactivated} en local SQLite, ${res.supabaseReactivated} sur Supabase.`,
      );
    }
    return res;
  }

  startMyTvAnimeRecovery(options: MyTvAnimeRecoveryOptions = {}): void {
    if (this.hydrating) {
      throw new Error(
        'Restauration initiale depuis Supabase en cours : patientez quelques secondes.',
      );
    }
    if (this.status === 'running' || this.status === 'paused' || this.autopilotRunning) {
      throw new Error('Un robot est déjà actif.');
    }

    const totalAnimes = this.db.countExistingAnimes(false);
    if (totalAnimes === 0) {
      throw new Error('Aucun animé existant en base de données.');
    }

    this.activeRobot = 'mytv_anime';
    this.status = 'running';
    this.pauseRequested = false;
    this.stopRequested = false;
    this.current = 0;
    this.total = totalAnimes;
    this.skipped = 0;
    this.errors = 0;
    this.playersSaved = 0;
    this.deadDetected = 0;
    this.currentUrl = '';

    void this.runMyTvAnimeRecoveryLoop(options);
  }

  private async runMyTvAnimeRecoveryLoop(options: MyTvAnimeRecoveryOptions): Promise<void> {
    const autoCfg = this.db.getAutopilotConfig();
    const onlyMissing = options.onlyMissing !== false;
    const engineMode = options.engineMode || autoCfg.engine_mode || 'playwright';
    const usePlaywright = engineMode === 'playwright' && Boolean(detectChromiumExecutable());
    const maxMode = options.useMaxWorkers !== false && (autoCfg.mytv_focus_mode || options.concurrency === undefined);
    const rawWorkerCount = maxMode
      ? normalizeWorkerConcurrency(8, 'http')
      : normalizeWorkerConcurrency(options.concurrency ?? autoCfg.concurrency, 'http');
    const workerCount = process.env.RENDER ? Math.min(rawWorkerCount, 4) : rawWorkerCount;
    const delayMinSec = Number.isFinite(options.delayMinSec)
      ? Math.max(0, Number(options.delayMinSec))
      : maxMode
        ? 0.1
        : 0.25;
    const delayMaxSec = Number.isFinite(options.delayMaxSec)
      ? Math.max(delayMinSec, Number(options.delayMaxSec))
      : maxMode
        ? Math.max(delayMinSec, 0.4)
        : Math.max(delayMinSec, 0.8);

    this.workersConfigured = workerCount;
    this.workersActive = 1;

    let fallbackBrowser: Browser | null = null;
    let fallbackContext: BrowserContext | null = null;
    let fallbackUses = 0;
    let playwrightQueue: Promise<void> = Promise.resolve();
    const MAX_BROWSER_USES = process.env.RENDER ? 4 : 40;

    const closeFallbackBrowser = async (): Promise<void> => {
      const ctx = fallbackContext;
      const br = fallbackBrowser;
      fallbackContext = null;
      fallbackBrowser = null;
      fallbackUses = 0;
      if (ctx) await ctx.close().catch(() => undefined);
      if (br) await br.close().catch(() => undefined);
    };

    const runPlaywrightFallback = async (movieUrl: string) => {
      let resultPromise!: Promise<
        Awaited<ReturnType<RobotOrchestrator['extractMovieWithPlaywrightContext']>>
      >;
      const task = playwrightQueue.then(async () => {
        if (fallbackBrowser && !fallbackBrowser.isConnected()) {
          await closeFallbackBrowser();
        }
        if (!fallbackBrowser || !fallbackContext) {
          if (isRenderMemoryTightForChromium(true)) {
            this.db.checkpointWal();
            await sleep(150);
            if (isRenderMemoryTightForChromium(true)) {
              throw new Error(
                'Mémoire Render saturée pour Chromium : passage recommandé en « HTTP / API Rapide ».',
              );
            }
          }
          const launched = await this.launchPlaywrightBrowser(new URL(movieUrl).origin);
          fallbackBrowser = launched.browser;
          fallbackContext = launched.context;
          fallbackUses = 0;
        }
        try {
          const res = await this.extractMovieWithPlaywrightContext(
            fallbackContext,
            movieUrl,
            false,
          );
          fallbackUses += 1;
          if (fallbackUses >= MAX_BROWSER_USES || isRenderMemoryTightForChromium(false)) {
            await closeFallbackBrowser();
          }
          return res;
        } catch (err) {
          await closeFallbackBrowser();
          throw err;
        }
      });
      resultPromise = task;
      playwrightQueue = task.then(
        () => undefined,
        () => undefined,
      );
      return resultPromise;
    };

    const extractSmartForMyTv = async (movieUrl: string) => {
      let httpCandidate: Awaited<ReturnType<RobotOrchestrator['extractMovieViaHttp']>> | null = null;
      let httpError: Error | null = null;
      try {
        httpCandidate = await this.extractMovieViaHttp(movieUrl, false, { onlyMyTv: true });
      } catch (err) {
        httpError = err instanceof Error ? err : new Error('Échec HTTP');
      }

      const httpHasMyTv = Boolean(
        httpCandidate?.lecteurs.some((l) =>
          isMyTvPlayer({
            urlIframe: l.url_iframe,
            fournisseur: l.fournisseur,
            nomServeur: l.nom_serveur,
          }),
        ),
      );

      if (httpCandidate && httpHasMyTv) {
        return httpCandidate;
      }

      if (usePlaywright) {
        const msg = httpError?.message.toLowerCase() || '';
        const shouldTryPlaywright =
          Boolean(httpCandidate?.needsBrowserFallback) ||
          Boolean(httpCandidate?.hasInteractivePlayerControls && !httpCandidate?.hasInlineCompleteSources) ||
          httpCandidate?.lecteurs.length === 0 ||
          msg.includes('403') ||
          msg.includes('503') ||
          msg.includes('cloudflare');

        if (shouldTryPlaywright) {
          return runPlaywrightFallback(movieUrl);
        }
      }

      if (httpError) {
        throw httpError;
      }
      return httpCandidate!;
    };

    const supabasePendingBatch: Array<{
      film: FilmRecord;
      lecteurs: PlayerUpsertInput[];
    }> = [];
    let activeFlushPromise: Promise<void> = Promise.resolve();
    let flushInFlight = false;

    const flushSupabaseMyTvBatch = async (force = false): Promise<void> => {
      if (!this.db.isSupabaseConfigured()) return;
      if (!force && supabasePendingBatch.length < 25) return;
      if (supabasePendingBatch.length === 0) {
        if (force) await activeFlushPromise;
        return;
      }

      if (flushInFlight) {
        await activeFlushPromise;
      }
      if (supabasePendingBatch.length === 0) return;

      const itemsToSync = supabasePendingBatch.splice(0, 50);
      flushInFlight = true;
      activeFlushPromise = (async () => {
        try {
          const res = await this.db.syncLecteursOnlyBatchToSupabase(itemsToSync);
          if (res.errors.length > 0) {
            this.addLog(`⚠ Synchro MyTV Supabase : ${res.errors[0]}`);
          } else if (res.lecteursSynced > 0) {
            this.addLog(
              `  ↳ Lot MyTV synchronisé vers Supabase (${res.lecteursSynced} lecteur(s) MyTV).`,
            );
          }
        } catch (err) {
          this.addLog(
            `⚠ Synchro MyTV Supabase : ${err instanceof Error ? err.message : 'Erreur réseau'}`,
          );
        } finally {
          flushInFlight = false;
        }
      })();

      if (force) {
        await activeFlushPromise;
        if (supabasePendingBatch.length > 0) {
          await flushSupabaseMyTvBatch(true);
        }
      }
    };

    try {
      const reactRes = await this.reactivateExistingMyTvLinks();
      if (reactRes.localReactivated > 0 || reactRes.supabaseReactivated > 0) {
        this.addLog(
          `Réactivation préalable des MyTV existants : ${reactRes.localReactivated} local, ${reactRes.supabaseReactivated} Supabase.`,
        );
      }

      const totalTargets = this.db.countExistingAnimes(onlyMissing);
      this.total = totalTargets;
      if (totalTargets === 0) {
        this.progressTracker.start(0, 'animés');
        this.status = 'completed';
        this.addLog('Tous les animés existants possèdent déjà un lecteur MyTV actif.');
        return;
      }

      this.progressTracker.start(totalTargets, 'animés');
      this.addLog(
        `Robot MyTV Animés démarré (${
          onlyMissing ? 'animés sans MyTV uniquement' : 'tous les animés existants'
        }, sans re-traiter le sitemap) : ${totalTargets} fiche(s) animé à analyser (x${workerCount}).`,
      );

      let lastId = 0;
      const DB_PAGE_SIZE = process.env.RENDER ? 100 : 300;
      let processedCount = 0;
      let consecutiveBlocks = 0;

      while (!this.stopRequested) {
        const pageRows = this.db.getExistingAnimesBatch(onlyMissing, lastId, DB_PAGE_SIZE);
        if (pageRows.length === 0) {
          break;
        }
        lastId = pageRows[pageRows.length - 1].id;

        let cursor = 0;
        const poolSize = Math.max(1, Math.min(workerCount, pageRows.length));
        this.workersActive = poolSize;

        const runWorker = async (workerId: number): Promise<void> => {
          while (!this.stopRequested) {
            while (this.pauseRequested && !this.stopRequested) {
              this.status = 'paused';
              await sleep(400);
            }
            if (this.stopRequested) {
              this.status = 'stopped';
              break;
            }
            if (cursor >= pageRows.length) {
              break;
            }
            const anime = pageRows[cursor];
            cursor += 1;

            this.status = 'running';
            this.currentUrl = anime.url_source;

            try {
              const safeUrl = validatePublicHttpUrl(anime.url_source);
              const extracted = await extractSmartForMyTv(safeUrl);
              consecutiveBlocks = 0;

              const mytvLecteurs = extracted.lecteurs
                .filter((l) =>
                  isMyTvPlayer({
                    urlIframe: l.url_iframe,
                    fournisseur: l.fournisseur,
                    nomServeur: l.nom_serveur,
                  }),
                )
                .map((l) => ({
                  ...l,
                  statut: 'actif' as const,
                  detail: 'MyTV conservé actif',
                }));

              processedCount += 1;
              this.current = processedCount;
              this.progressTracker.update(processedCount, totalTargets);

              if (mytvLecteurs.length > 0) {
                const savedCount = this.db.saveLecteurs(anime.id, mytvLecteurs);
                this.playersSaved += savedCount;
                if (this.db.isSupabaseConfigured()) {
                  supabasePendingBatch.push({
                    film: anime,
                    lecteurs: mytvLecteurs,
                  });
                  await flushSupabaseMyTvBatch(false);
                }
                this.addLog(
                  `[Ouvrier ${workerId} · ${processedCount}/${totalTargets}] ${anime.titre} : +${savedCount} lecteur(s) MyTV intégré(s)`,
                );
              } else {
                this.skipped += 1;
                if (processedCount <= 5 || processedCount % 50 === 0) {
                  this.addLog(
                    `[Ouvrier ${workerId} · ${processedCount}/${totalTargets}] ${anime.titre} : aucun MyTV sur la fiche`,
                  );
                }
              }
            } catch (err) {
              this.errors += 1;
              processedCount += 1;
              this.current = processedCount;
              this.progressTracker.update(processedCount, totalTargets);
              const errMsg = (err instanceof Error ? err.message : 'Échec').slice(0, 200);
              this.addLog(
                `Erreur MyTV [Ouvrier ${workerId} · ${processedCount}/${totalTargets}] ${anime.url_source} : ${errMsg}`,
              );

              const lowerErr = errMsg.toLowerCase();
              if (
                lowerErr.includes('403') ||
                lowerErr.includes('429') ||
                lowerErr.includes('503') ||
                lowerErr.includes('cloudflare') ||
                lowerErr.includes('timeout')
              ) {
                consecutiveBlocks += 1;
                if (consecutiveBlocks >= 5) {
                  consecutiveBlocks = 0;
                  this.addLog('Protection anti-bot détectée : pause automatique 6s.');
                  await sleep(6000);
                }
              }
            }

            if (cursor < pageRows.length && !this.stopRequested && delayMaxSec > 0) {
              const minMs = delayMinSec * 1000;
              const maxMs = Math.max(minMs, delayMaxSec * 1000);
              const delayMs = minMs + Math.random() * (maxMs - minMs);
              if (delayMs > 5) {
                await sleep(delayMs);
              }
            }
          }
        };

        await Promise.all(
          Array.from({ length: poolSize }, (_, idx) => runWorker(idx + 1)),
        );
        this.db.checkpointWal();

        if (pageRows.length < DB_PAGE_SIZE) {
          break;
        }
      }

      await flushSupabaseMyTvBatch(true);

      if (this.stopRequested) {
        this.status = 'stopped';
        this.addLog('Arrêt du Robot MyTV Animés confirmé.');
      } else {
        this.status = 'completed';
        const summaryMsg = `Intégration MyTV terminée : ${this.playersSaved} lecteur(s) MyTV intégré(s), ${this.skipped} animé(s) sans MyTV, ${this.errors} erreur(s).`;
        this.addLog(summaryMsg);
        await this.notifyUser({
          level: this.errors > 0 && this.playersSaved === 0 ? 'warning' : 'success',
          stage: 'mytv_anime',
          title: 'Intégration MyTV Animés terminée',
          message: summaryMsg,
          playersFound: this.playersSaved,
          sendWebhook: false,
        });
      }
    } catch (err) {
      this.status = 'error';
      this.addLog(
        `Erreur Robot MyTV Animés : ${err instanceof Error ? err.message : 'Inconnue'}`,
      );
    } finally {
      await closeFallbackBrowser();
      this.db.checkpointWal();
      this.progressTracker.finish();
      this.activeRobot = 'idle';
      this.workersActive = 0;
      this.currentUrl = '';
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

    const startupDelay = process.env.RENDER ? 15_000 : 5000;
    const initialDelayMs = cfg.last_run_at ? Math.max(60_000, cfg.interval_minutes * 60_000) : startupDelay;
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
    if (this.hydrating) {
      throw new Error(
        'Restauration initiale depuis Supabase en cours : patientez quelques secondes avant de lancer le cycle.',
      );
    }
    if (this.autopilotRunning || this.status === 'running' || this.status === 'paused') {
      throw new Error('Un cycle ou un robot est déjà en cours d’exécution.');
    }
    void this.runAutonomousCycle('manual');
  }

  triggerFullReanalysisFromScratch(): void {
    if (this.hydrating) {
      throw new Error(
        'Restauration initiale depuis Supabase en cours : patientez quelques secondes avant de relancer.',
      );
    }
    if (this.autopilotRunning || this.status === 'running' || this.status === 'paused') {
      throw new Error('Un cycle ou un robot est déjà en cours d’exécution.');
    }
    void this.runAutonomousCycle('manual', { forceFullReanalysis: true });
  }

  async runAutonomousCycle(
    trigger: 'startup' | 'schedule' | 'manual',
    options?: { forceFullReanalysis?: boolean },
  ): Promise<void> {
    if (this.hydrating || this.autopilotRunning || this.status === 'running' || this.status === 'paused') {
      return;
    }

    const cfg = this.db.getAutopilotConfig();
    if (!cfg.enabled && trigger !== 'manual') {
      return;
    }

    this.autopilotRunning = true;
    const forceFullReanalysis = Boolean(options?.forceFullReanalysis);
    const triggerLabel = forceFullReanalysis
      ? 'ré-analyse complète depuis zéro'
      : trigger === 'startup'
        ? 'démarrage'
        : trigger === 'manual'
          ? 'manuel'
          : 'planifié';
    this.addLog(`Autopilote : début du cycle (${triggerLabel}).`);

    try {
      if (cfg.mytv_focus_mode && !forceFullReanalysis) {
        this.addLog(
          'Mode Focus MyTV actif : mobilisation maximale (x8 ouvriers) uniquement sur la détection MyTV des animés existants (sans retraiter le sitemap).',
        );
        const reactRes = await this.reactivateExistingMyTvLinks();
        if (reactRes.localReactivated > 0 || reactRes.supabaseReactivated > 0) {
          this.addLog(
            `MyTV réactivés avant cycle : ${reactRes.localReactivated} local, ${reactRes.supabaseReactivated} Supabase.`,
          );
        }

        const missingAnimes = this.db.countExistingAnimes(true);
        if (missingAnimes === 0) {
          const totalAnimes = this.db.countExistingAnimes(false);
          const msg =
            totalAnimes > 0
              ? `${totalAnimes} animé(s) existant(s) déjà équipés d’un lecteur MyTV actif.`
              : 'Aucun animé existant à traiter pour le moment.';
          this.preflightResult = {
            ok: true,
            playersCount: this.db.getStats().mytv_actifs ?? 0,
            title: 'Focus MyTV à jour',
            message: msg,
            testedAt: new Date().toISOString(),
          };
          this.addLog(`Focus MyTV : ${msg}`);
          return;
        }

        this.activeRobot = 'mytv_anime';
        this.status = 'running';
        this.pauseRequested = false;
        this.stopRequested = false;
        this.current = 0;
        this.total = missingAnimes;
        this.skipped = 0;
        this.errors = 0;
        this.playersSaved = 0;
        this.deadDetected = 0;
        this.currentUrl = '';

        await this.runMyTvAnimeRecoveryLoop({
          onlyMissing: true,
          engineMode: cfg.engine_mode,
          concurrency: 8,
          delayMinSec: 0.1,
          delayMaxSec: 0.4,
          useMaxWorkers: true,
        });

        this.preflightResult = {
          ok: true,
          playersCount: this.db.getStats().mytv_actifs ?? 0,
          title: 'Focus MyTV terminé',
          message: `${this.playersSaved} lecteur(s) MyTV intégré(s) sur ${missingAnimes} animé(s) ciblé(s) (capacité max x8).`,
          testedAt: new Date().toISOString(),
        };
        return;
      }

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

      if (forceFullReanalysis) {
        const purged = this.db.purgeEmptyFilmsLocal(true);
        if (purged > 0) {
          this.addLog(`Nettoyage préalable : ${purged} fiche(s) vide(s) sans lecteur supprimée(s).`);
        }
      }

      // Étape 1 : Sitemap XML (sur startup, forcer une redécouverte complète si cache antérieur au déploiement)
      const lastDiscoveredMs = parseUtcTimestampMs(this.lastDiscoveredAt);
      const deployEpochMs = parseUtcTimestampMs(REANALYZE_DEPLOY_EPOCH_ISO) ?? 0;
      const needsPostDeploySitemaps = lastDiscoveredMs === null || lastDiscoveredMs < deployEpochMs;
      const cacheAgeMs =
        lastDiscoveredMs !== null ? Date.now() - lastDiscoveredMs : Number.POSITIVE_INFINITY;
      const canReuseStartupCache =
        !forceFullReanalysis &&
        !needsPostDeploySitemaps &&
        trigger === 'startup' &&
        this.totalDiscoveredCount > 0 &&
        Number.isFinite(cacheAgeMs) &&
        cacheAgeMs < 24 * 60 * 60 * 1000;

      if (canReuseStartupCache) {
        this.addLog(
          `Cache Sitemap conservé au démarrage (${this.totalDiscoveredCount} fiches) — reprise directe sans re-scanner les sitemaps XML.`,
        );
      } else {
        if (needsPostDeploySitemaps && !forceFullReanalysis) {
          this.addLog(
            'Mise à jour post-déploiement détectée : ré-analyse complète des sitemaps et du catalogue depuis le début.',
          );
        }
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
      }

      const pendingCount = forceFullReanalysis
        ? this.totalDiscoveredCount
        : this.db.countPendingSitemapUpdates(REANALYZE_DEPLOY_EPOCH_ISO);

      // Étape 2 : Test auto sur échantillon + extraction des fiches en attente
      if (pendingCount === 0) {
        this.preflightResult = {
          ok: true,
          playersCount: this.db.getStats().total_lecteurs,
          title: 'Catalogue déjà à jour',
          message: `${this.totalDiscoveredCount} fiche(s) vérifiée(s) dans le sitemap, aucune nouvelle mise à jour détectée.`,
          testedAt: new Date().toISOString(),
        };
        if (trigger === 'manual') {
          await this.notifyUser({
            level: 'info',
            stage: 'autopilot',
            title: 'Catalogue déjà à jour',
            message: `${this.totalDiscoveredCount} fiche(s) contrôlée(s), aucune nouvelle fiche à extraire.`,
            sendWebhook: false,
          });
        }
      } else {
        const batchRes = await this.runBatchLoop({
          engineMode: cfg.engine_mode,
          concurrency: cfg.concurrency,
          verifyDeadLinks: true,
          forceRescan: forceFullReanalysis,
          delayMinSec: cfg.delay_min_sec,
          delayMaxSec: cfg.delay_max_sec,
          autoPreflight: true,
          minVerifiedAfterIso: REANALYZE_DEPLOY_EPOCH_ISO,
        });
        if (!batchRes.preflightOk) {
          return;
        }
      }

      // Étape 3 : Contrôle santé automatique sur les liens actifs réels
      if (cfg.run_health_check && !this.stopRequested) {
        const activeCount = this.db.countLecteurs(true);
        if (activeCount > 0) {
          this.activeRobot = 'health_check';
          this.status = 'running';
          this.current = 0;
          this.total = activeCount;
          this.playersSaved = 0;
          this.deadDetected = 0;
          await this.runHealthCheckLoop(true, activeCount);
        }
      }

      // Étape 4 : Détection de qualité vidéo uniquement après Sitemap + Extracteur (+ Contrôle Santé)
      if (cfg.run_quality_check && !this.stopRequested) {
        const unknownQualityCount = this.db.countLecteursForQuality(true);
        if (unknownQualityCount > 0) {
          this.activeRobot = 'quality_check';
          this.status = 'running';
          this.pauseRequested = false;
          this.stopRequested = false;
          this.current = 0;
          this.total = unknownQualityCount;
          this.skipped = 0;
          this.errors = 0;
          this.playersSaved = 0;
          this.deadDetected = 0;
          await this.runQualityCheckLoop(true, unknownQualityCount);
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
