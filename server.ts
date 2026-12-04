import 'dotenv/config';
import express, { type NextFunction, type Request, type Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { MovieStorage } from './src/server/db.ts';
import { RobotOrchestrator } from './src/server/robots.ts';

const PORT = Number(process.env.PORT || 3000);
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
  let hydratingFromSupabase = storage.isSupabaseConfigured();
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

  app.get('/api/catalog/export', (req: Request, res: Response) => {
    const format = req.query.format === 'csv' ? 'csv' : 'json';
    const search = typeof req.query.search === 'string' ? req.query.search : '';
    const langue = typeof req.query.langue === 'string' ? req.query.langue : 'Toutes';
    const statut = typeof req.query.statut === 'string' ? req.query.statut : 'Tous';
    const mediaType = typeof req.query.type === 'string' ? req.query.type : 'Tous';

    if (format === 'json') {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="catalogue_lecteurs.json"');
      res.write('[\n');
      let first = true;
      for (const chunk of storage.iterateJoinedRowChunks(
        { search, langue, statut, mediaType },
        500,
      )) {
        for (const row of chunk) {
          res.write(`${first ? '' : ',\n'}${JSON.stringify(row)}`);
          first = false;
        }
      }
      res.end('\n]');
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
    res.write(`${headers.join(',')}\n`);
    for (const chunk of storage.iterateJoinedRowChunks(
      { search, langue, statut, mediaType },
      500,
    )) {
      const csvBlock = chunk
        .map((row) => headers.map((h) => escapeCsv(row[h])).join(','))
        .join('\n');
      if (csvBlock) {
        res.write(`${csvBlock}\n`);
      }
    }
    res.end();
  });

  app.post('/api/catalog/seed-demo', (_req: Request, res: Response) => {
    storage.seedDemoData();
    res.json({ ok: true, stats: storage.getStats() });
  });

  app.delete('/api/catalog/clear', (_req: Request, res: Response) => {
    storage.clearAll();
    res.json({ ok: true, stats: storage.getStats() });
  });

  // Robots Status & Control
  app.get('/api/robots/status', (_req: Request, res: Response) => {
    res.json(orchestrator.getStatusSnapshot());
  });

  app.get('/api/robots/sitemap/export', (_req: Request, res: Response) => {
    const payload = orchestrator.getDiscoveredSitemapPayload();
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="sitemap_cache.json"');
    res.write(
      `{"subSitemapsCount":${JSON.stringify(payload.subSitemapsCount)},"lastDiscoveredAt":${JSON.stringify(
        payload.lastDiscoveredAt,
      )},"entries":[`,
    );
    for (let i = 0; i < payload.entries.length; i += 1) {
      res.write(`${i === 0 ? '' : ','}${JSON.stringify(payload.entries[i])}`);
    }
    res.end(']}');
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

  app.post('/api/robots/autopilot/config', (req: Request, res: Response) => {
    const body = (req.body || {}) as Record<string, unknown>;
    const updated = orchestrator.updateAutopilotSettings({
      enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
      interval_minutes:
        typeof body.interval_minutes === 'number' ? body.interval_minutes : undefined,
      run_health_check:
        typeof body.run_health_check === 'boolean' ? body.run_health_check : undefined,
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

  if (storage.isSupabaseConfigured()) {
    orchestrator.logSystemNotice('Synchronisation initiale depuis Supabase en arrière-plan...');
    void storage
      .hydrateFromSupabase()
      .then((hydration) => {
        if (hydration.hydrated) {
          const msg = `Supabase hydraté en streaming : ${hydration.films} fiches, ${hydration.lecteurs} lecteurs.`;
          console.log(msg);
          orchestrator.logSystemNotice(msg);
        } else if (hydration.error) {
          const msg = `Avertissement hydratation Supabase : ${hydration.error}`;
          console.warn(msg);
          orchestrator.logSystemNotice(msg);
        }
      })
      .finally(() => {
        orchestrator.reloadSitemapFromStorage();
        orchestrator.setHydrating(false);
        hydratingFromSupabase = false;
        orchestrator.startAutopilotTimer();
      });
  } else {
    orchestrator.setHydrating(false);
    orchestrator.startAutopilotTimer();
  }
}

void startServer();
