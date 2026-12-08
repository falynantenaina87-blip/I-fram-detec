import 'dotenv/config';
import express, { type NextFunction, type Request, type Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { MovieStorage } from './src/server/db.ts';
import { RobotOrchestrator } from './src/server/robots.ts';

const PORT = Number(process.env.PORT) || 3000;
const isProduction = process.env.NODE_ENV === 'production';

process.on('unhandledRejection', (reason) => {
  console.error('[MediaIndex] Promesse non gérée interceptée :', reason);
});

process.on('uncaughtException', (err: NodeJS.ErrnoException) => {
  console.error('[MediaIndex] Exception non interceptée :', err);
  const code = err?.code || '';
  if (
    code === 'ECONNRESET' ||
    code === 'EPIPE' ||
    code === 'ETIMEDOUT' ||
    code === 'ECONNABORTED' ||
    code === 'ERR_STREAM_PREMATURE_CLOSE'
  ) {
    return;
  }
});

async function startServer(): Promise<void> {
  const app = express();
  const storage = new MovieStorage();
  const orchestrator = new RobotOrchestrator(storage);
  const skipInitialHydration = process.env.SKIP_INITIAL_HYDRATION === 'true';
  let hydratingFromSupabase = storage.isSupabaseConfigured() && !skipInitialHydration;
  if (hydratingFromSupabase) {
    orchestrator.setHydrating(true);
  }

  // Route dédiée à l'import d'un gros fichier Sitemap JSON (~10-20 Mo pour 100 000 URLs)
  app.post(
    '/api/robots/sitemap/import',
    express.json({ limit: '25mb' }),
    async (req: Request, res: Response) => {
      try {
        const body = req.body as unknown;
        let entries: Array<{ url: string; lastmod?: string | null }> = [];
        let subSitemapsCount: number | undefined;
        let lastDiscoveredAt: string | null | undefined;

        if (Array.isArray(body)) {
          entries = body as Array<{ url: string; lastmod?: string | null }>;
        } else if (body && typeof body === 'object') {
          const obj = body as Record<string, unknown>;
          if (Array.isArray(obj.entries)) {
            entries = obj.entries as Array<{ url: string; lastmod?: string | null }>;
          }
          if (typeof obj.subSitemapsCount === 'number') {
            subSitemapsCount = obj.subSitemapsCount;
          }
          if (typeof obj.lastDiscoveredAt === 'string' || obj.lastDiscoveredAt === null) {
            lastDiscoveredAt = obj.lastDiscoveredAt;
          }
        }

        const summary = await orchestrator.importSitemapEntries({
          entries: entries.map((e) => ({
            url: typeof e?.url === 'string' ? e.url : '',
            lastmod: typeof e?.lastmod === 'string' ? e.lastmod : null,
          })),
          subSitemapsCount,
          lastDiscoveredAt,
        });
        res.json({ ok: true, summary, status: orchestrator.getStatusSnapshot() });
      } catch (err) {
        res.status(400).json({
          ok: false,
          error: err instanceof Error ? err.message : 'Impossible d’importer le fichier Sitemap',
        });
      }
    },
  );

  app.use(express.json({ limit: '1mb' }));

  // -------------------------------------------------------------------------
  // API ROUTES
  // -------------------------------------------------------------------------
  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({
      ok: true,
      hydrating: hydratingFromSupabase,
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/api/config/status', (_req: Request, res: Response) => {
    res.json(orchestrator.getRuntimeConfig());
  });

  app.get('/api/config/test-supabase', async (_req: Request, res: Response) => {
    const result = await storage.testSupabaseConnection();
    res.json(result);
  });

  app.post('/api/catalog/sync-supabase', async (_req: Request, res: Response) => {
    const result = await storage.syncAllLocalToSupabase();
    res.status(result.errors.length === 0 ? 200 : 400).json(result);
  });

  app.get('/api/stats', (_req: Request, res: Response) => {
    res.json({
      stats: storage.getStats(),
      languages: storage.getDistinctLanguages(),
    });
  });

  app.get('/api/catalog', (req: Request, res: Response) => {
    const search = typeof req.query.search === 'string' ? req.query.search : '';
    const langue = typeof req.query.langue === 'string' ? req.query.langue : 'Toutes';
    const statut = typeof req.query.statut === 'string' ? req.query.statut : 'Tous';
    const mediaType = typeof req.query.type === 'string' ? req.query.type : 'Tous';
    const mode = req.query.mode === 'links' ? 'links' : 'films';
    const page = Number(req.query.page || 1);
    const pageSize = Number(req.query.pageSize || 100);

    if (mode === 'links') {
      const result = storage.queryLinksPaginated({
        search,
        langue,
        statut,
        mediaType,
        page,
        pageSize,
      });
      res.json({
        films: [],
        links: result.links,
        totalFilms: result.totalFilms,
        totalLecteurs: result.totalLecteurs,
        page: result.page,
        pageSize: result.pageSize,
        totalPages: result.totalPages,
        stats: storage.getStats(),
        languages: storage.getDistinctLanguages(),
      });
      return;
    }

    const result = storage.queryCatalogPaginated({
      search,
      langue,
      statut,
      mediaType,
      page,
      pageSize,
    });
    res.json({
      films: result.films,
      links: [],
      totalFilms: result.totalFilms,
      totalLecteurs: result.totalLecteurs,
      page: result.page,
      pageSize: result.pageSize,
      totalPages: result.totalPages,
      stats: storage.getStats(),
      languages: storage.getDistinctLanguages(),
    });
  });

  const yieldToEventLoop = (): Promise<void> =>
    new Promise((resolve) => {
      setImmediate(resolve);
    });

  const writeChunkWithBackpressure = async (
    res: Response,
    chunk: string,
    isAborted: () => boolean,
  ): Promise<boolean> => {
    if (isAborted() || res.writableEnded || res.destroyed) return false;
    const ok = res.write(chunk);
    if (!ok) {
      await new Promise<void>((resolve) => {
        const cleanup = () => {
          res.off('drain', onReady);
          res.off('close', onReady);
          res.off('error', onReady);
        };
        const onReady = () => {
          cleanup();
          resolve();
        };
        res.once('drain', onReady);
        res.once('close', onReady);
        res.once('error', onReady);
      });
    }
    return !isAborted() && !res.writableEnded && !res.destroyed;
  };

  app.get('/api/catalog/export', async (req: Request, res: Response) => {
    const format = req.query.format === 'csv' ? 'csv' : 'json';
    const search = typeof req.query.search === 'string' ? req.query.search : '';
    const langue = typeof req.query.langue === 'string' ? req.query.langue : 'Toutes';
    const statut = typeof req.query.statut === 'string' ? req.query.statut : 'Tous';
    const mediaType = typeof req.query.type === 'string' ? req.query.type : 'Tous';

    let aborted = false;
    res.setTimeout(0);
    res.on('close', () => {
      if (!res.writableFinished) {
        aborted = true;
      }
    });
    res.on('error', () => {
      aborted = true;
    });

    try {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Accel-Buffering', 'no');

      if (format === 'json') {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="catalogue_lecteurs.json"');

        if (!(await writeChunkWithBackpressure(res, '[\n', () => aborted))) return;
        let first = true;
        for (const chunk of storage.iterateJoinedRowChunks(
          { search, langue, statut, mediaType },
          250,
        )) {
          if (aborted) return;
          const serialized = chunk.map((row) => JSON.stringify(row)).join(',\n');
          if (serialized) {
            const payload = `${first ? '' : ',\n'}${serialized}`;
            first = false;
            if (!(await writeChunkWithBackpressure(res, payload, () => aborted))) return;
          }
          await yieldToEventLoop();
        }
        if (!aborted && !res.writableEnded && !res.destroyed) {
          res.end('\n]');
        }
        return;
      }

      const headers = [
        'film_id',
        'media_type',
        'titre',
        'titre_serie',
        'saison',
        'episode',
        'code_episode',
        'annee',
        'slug',
        'cle_tri',
        'tmdb_id',
        'url_source',
        'lastmod',
        'date_ajout',
        'nom_serveur',
        'fournisseur',
        'langue',
        'qualite',
        'url_iframe',
        'statut',
        'date_verification',
      ];
      const escapeCsv = (val: unknown): string => {
        const str = val == null ? '' : String(val);
        return `"${str.replace(/"/g, '""')}"`;
      };

      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="catalogue_lecteurs.csv"');
      if (!(await writeChunkWithBackpressure(res, `${headers.join(',')}\n`, () => aborted))) return;

      for (const chunk of storage.iterateJoinedRowChunks(
        { search, langue, statut, mediaType },
        250,
      )) {
        if (aborted) return;
        const csvBlock = chunk
          .map((row) => headers.map((h) => escapeCsv(row[h])).join(','))
          .join('\n');
        if (csvBlock) {
          if (!(await writeChunkWithBackpressure(res, `${csvBlock}\n`, () => aborted))) return;
        }
        await yieldToEventLoop();
      }
      if (!aborted && !res.writableEnded && !res.destroyed) {
        res.end();
      }
    } catch (err) {
      console.error('[MediaIndex] Erreur export catalogue :', err);
      if (!res.headersSent) {
        res.status(500).json({
          ok: false,
          error: err instanceof Error ? err.message : 'Erreur export catalogue',
        });
      } else if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    }
  });

  app.post('/api/catalog/seed-demo', (_req: Request, res: Response) => {
    storage.seedDemoData();
    res.json({ ok: true, stats: storage.getStats() });
  });

  app.delete('/api/catalog/clear', (_req: Request, res: Response) => {
    storage.clearAll();
    res.json({ ok: true, stats: storage.getStats() });
  });

  app.post('/api/catalog/purge-dead-links', async (_req: Request, res: Response) => {
    try {
      const result = await orchestrator.purgeDeadLinks();
      res.status(result.error ? 400 : 200).json({
        ok: !result.error,
        result,
        stats: storage.getStats(),
        status: orchestrator.getStatusSnapshot(),
        error: result.error,
      });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Impossible de purger les liens morts',
      });
    }
  });

  // Robots Status & Control
  app.get('/api/robots/status', (_req: Request, res: Response) => {
    res.json(orchestrator.getStatusSnapshot());
  });

  app.get('/api/robots/sitemap/export', async (_req: Request, res: Response) => {
    let aborted = false;
    res.setTimeout(0);
    res.on('close', () => {
      if (!res.writableFinished) {
        aborted = true;
      }
    });
    res.on('error', () => {
      aborted = true;
    });

    try {
      const meta = orchestrator.getDiscoveredSitemapExportMeta();
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Accel-Buffering', 'no');
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="sitemap_cache.json"');

      const headerChunk = `{"subSitemapsCount":${JSON.stringify(meta.subSitemapsCount)},"lastDiscoveredAt":${JSON.stringify(
        meta.lastDiscoveredAt,
      )},"entries":[`;
      if (!(await writeChunkWithBackpressure(res, headerChunk, () => aborted))) return;

      const batchSize = 500;
      let first = true;
      for (let offset = 0; offset < meta.totalEntries; offset += batchSize) {
        if (aborted) return;
        const slice = orchestrator.getDiscoveredSitemapSlice(offset, batchSize);
        if (slice.length > 0) {
          const serialized = slice.map((entry) => JSON.stringify(entry)).join(',');
          const payload = `${first ? '' : ','}${serialized}`;
          first = false;
          if (!(await writeChunkWithBackpressure(res, payload, () => aborted))) return;
        }
        await yieldToEventLoop();
      }

      if (!aborted && !res.writableEnded && !res.destroyed) {
        res.end(']}');
      }
    } catch (err) {
      console.error('[MediaIndex] Erreur export sitemap :', err);
      if (!res.headersSent) {
        res.status(500).json({
          ok: false,
          error: err instanceof Error ? err.message : 'Erreur export sitemap',
        });
      } else if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    }
  });

  app.post('/api/robots/sitemap/discover', async (_req: Request, res: Response) => {
    try {
      const summary = await orchestrator.discoverSitemap();
      res.json({ ok: true, summary, status: orchestrator.getStatusSnapshot() });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Erreur lors de la découverte du sitemap',
      });
    }
  });

  app.post('/api/robots/scrape/test-one', async (req: Request, res: Response) => {
    const url = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
    const engineMode = req.body?.engineMode === 'http' ? 'http' : 'playwright';
    const verifyDeadLinks = req.body?.verifyDeadLinks !== false;

    if (!url) {
      res.status(400).json({ ok: false, error: 'Veuillez fournir une URL de fiche film.' });
      return;
    }

    try {
      const result = await orchestrator.testSingleMovie(url, { engineMode, verifyDeadLinks });
      res.json({ ok: true, result, stats: storage.getStats() });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Échec de l’extraction unitaire',
      });
    }
  });

  app.post('/api/robots/scrape/start', (req: Request, res: Response) => {
    const engineMode = req.body?.engineMode === 'http' ? 'http' : 'playwright';
    const concurrency = Number(req.body?.concurrency);
    const verifyDeadLinks = req.body?.verifyDeadLinks !== false;
    const forceRescan = Boolean(req.body?.forceRescan);
    const delayMinSec = Number(req.body?.delayMinSec ?? 2);
    const delayMaxSec = Number(req.body?.delayMaxSec ?? 4);

    try {
      orchestrator.startBatchScrape({
        engineMode,
        concurrency: Number.isFinite(concurrency) ? concurrency : undefined,
        verifyDeadLinks,
        forceRescan,
        delayMinSec: Number.isFinite(delayMinSec) ? delayMinSec : 2,
        delayMaxSec: Number.isFinite(delayMaxSec) ? delayMaxSec : 4,
      });
      res.json({ ok: true, status: orchestrator.getStatusSnapshot() });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Impossible de démarrer le robot',
      });
    }
  });

  app.post('/api/robots/scrape/pause', (_req: Request, res: Response) => {
    orchestrator.pause();
    res.json({ ok: true, status: orchestrator.getStatusSnapshot() });
  });

  app.post('/api/robots/scrape/resume', (_req: Request, res: Response) => {
    orchestrator.resume();
    res.json({ ok: true, status: orchestrator.getStatusSnapshot() });
  });

  app.post('/api/robots/scrape/stop', (_req: Request, res: Response) => {
    orchestrator.stop();
    res.json({ ok: true, status: orchestrator.getStatusSnapshot() });
  });

  app.post('/api/robots/health-check/start', (req: Request, res: Response) => {
    const onlyActive = Boolean(req.body?.onlyActive);
    try {
      orchestrator.startHealthCheck(onlyActive);
      res.json({ ok: true, status: orchestrator.getStatusSnapshot() });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Impossible de démarrer la vérification',
      });
    }
  });

  app.post('/api/robots/quality-check/start', (req: Request, res: Response) => {
    const onlyUnknown = req.body?.onlyUnknown !== false;
    try {
      orchestrator.startQualityCheck(onlyUnknown);
      res.json({ ok: true, status: orchestrator.getStatusSnapshot() });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Impossible de démarrer le détecteur de qualité',
      });
    }
  });

  app.post('/api/robots/mytv-anime/start', (req: Request, res: Response) => {
    const onlyMissing = req.body?.onlyMissing !== false;
    const engineMode =
      req.body?.engineMode === 'http'
        ? 'http'
        : req.body?.engineMode === 'playwright'
          ? 'playwright'
          : undefined;
    const concurrency = Number(req.body?.concurrency);
    const delayMinSec = Number(req.body?.delayMinSec);
    const delayMaxSec = Number(req.body?.delayMaxSec);
    const useMaxWorkers = req.body?.useMaxWorkers !== false;

    try {
      orchestrator.startMyTvAnimeRecovery({
        onlyMissing,
        engineMode,
        concurrency: Number.isFinite(concurrency) ? concurrency : undefined,
        delayMinSec: Number.isFinite(delayMinSec) ? delayMinSec : undefined,
        delayMaxSec: Number.isFinite(delayMaxSec) ? delayMaxSec : undefined,
        useMaxWorkers,
      });
      res.json({ ok: true, status: orchestrator.getStatusSnapshot() });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Impossible de démarrer le robot MyTV Animés',
      });
    }
  });

  app.post('/api/robots/mytv-anime/reactivate', async (_req: Request, res: Response) => {
    try {
      const result = await orchestrator.reactivateExistingMyTvLinks();
      res.json({
        ok: true,
        result,
        stats: storage.getStats(),
        status: orchestrator.getStatusSnapshot(),
      });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Impossible de réactiver les liens MyTV',
      });
    }
  });

  app.post('/api/robots/autopilot/config', (req: Request, res: Response) => {
    const body = (req.body || {}) as Record<string, unknown>;
    const updated = orchestrator.updateAutopilotSettings({
      enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
      interval_minutes:
        typeof body.interval_minutes === 'number' ? body.interval_minutes : undefined,
      run_health_check:
        typeof body.run_health_check === 'boolean' ? body.run_health_check : undefined,
      run_quality_check:
        typeof body.run_quality_check === 'boolean' ? body.run_quality_check : undefined,
      mytv_focus_mode:
        typeof body.mytv_focus_mode === 'boolean' ? body.mytv_focus_mode : undefined,
      engine_mode:
        body.engine_mode === 'http' || body.engine_mode === 'playwright'
          ? body.engine_mode
          : undefined,
      concurrency: typeof body.concurrency === 'number' ? body.concurrency : undefined,
      delay_min_sec: typeof body.delay_min_sec === 'number' ? body.delay_min_sec : undefined,
      delay_max_sec: typeof body.delay_max_sec === 'number' ? body.delay_max_sec : undefined,
    });
    res.json({ ok: true, config: updated, status: orchestrator.getStatusSnapshot() });
  });

  app.post('/api/robots/autopilot/run-now', (_req: Request, res: Response) => {
    try {
      orchestrator.triggerAutonomousCycleNow();
      res.json({ ok: true, status: orchestrator.getStatusSnapshot() });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Cycle autonome déjà en cours',
      });
    }
  });

  app.post('/api/robots/reanalyze-all', (_req: Request, res: Response) => {
    try {
      orchestrator.triggerFullReanalysisFromScratch();
      res.json({ ok: true, status: orchestrator.getStatusSnapshot() });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Un robot est déjà actif',
      });
    }
  });

  app.get('/api/notifications', (_req: Request, res: Response) => {
    res.json({ notifications: storage.listNotifications(30) });
  });

  app.post('/api/notifications/read-all', (_req: Request, res: Response) => {
    storage.markAllNotificationsRead();
    res.json({ ok: true, notifications: storage.listNotifications(30) });
  });

  app.delete('/api/notifications', (_req: Request, res: Response) => {
    storage.clearNotifications();
    res.json({ ok: true, notifications: [] });
  });

  // -------------------------------------------------------------------------
  // VITE / STATIC SERVING
  // -------------------------------------------------------------------------
  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build frontend introuvable.');
      }
    });
  }

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    console.error('[MediaIndex] Erreur route Express :', err);
    if (!res.headersSent) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Erreur interne du serveur',
      });
    }
  });

  const httpServer = app.listen(PORT, '0.0.0.0', () => {
    console.log(`MediaIndex server running on http://0.0.0.0:${PORT}`);
  });
  httpServer.keepAliveTimeout = 120_000;
  httpServer.headersTimeout = 125_000;

  if (storage.isSupabaseConfigured() && !skipInitialHydration) {
    orchestrator.logSystemNotice('Synchronisation initiale depuis Supabase en arrière-plan...');
    void storage
      .hydrateFromSupabase()
      .then((hydration) => {
        if (hydration.hydrated) {
          const msg = hydration.partial
            ? `Supabase partiellement restauré (limite RAM Render) : ${hydration.films} fiches, ${hydration.lecteurs} lecteurs.`
            : `Supabase hydraté en streaming : ${hydration.films} fiches, ${hydration.lecteurs} lecteurs.`;
          console.log(msg);
          orchestrator.logSystemNotice(msg);

          if (!hydration.partial) {
            const emptyUrls = storage.listEmptyFilmUrls(true);
            if (emptyUrls.length > 0) {
              const purgedLocal = storage.purgeEmptyFilmsLocal(true);
              orchestrator.logSystemNotice(
                `Nettoyage auto : ${purgedLocal} fiche(s) vide(s) sans lecteur retirée(s) pour ré-extraction.`,
              );
              void storage.deleteFilmsByUrlSourcesFromSupabase(emptyUrls);
            }
          }
        } else if (hydration.error) {
          const msg = `Avertissement hydratation Supabase : ${hydration.error}`;
          console.warn(msg);
          orchestrator.logSystemNotice(msg);
        }
      })
      .finally(() => {
        storage.checkpointWal(true);
        const gcFn = (globalThis as { gc?: () => void }).gc;
        if (typeof gcFn === 'function') gcFn();
        orchestrator.reloadSitemapFromStorage(false, Boolean(process.env.RENDER));
        orchestrator.setHydrating(false);
        hydratingFromSupabase = false;
        orchestrator.startAutopilotTimer();
      });
  } else {
    if (skipInitialHydration && storage.isSupabaseConfigured()) {
      orchestrator.logSystemNotice(
        'Hydratation initiale ignorée (SKIP_INITIAL_HYDRATION=true) — démarrage immédiat.',
      );
    }
    storage.purgeEmptyFilmsLocal(true);
    orchestrator.setHydrating(false);
    orchestrator.startAutopilotTimer();
  }
}

void startServer();
