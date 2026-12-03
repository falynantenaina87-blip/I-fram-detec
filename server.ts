import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { MovieStorage } from './src/server/db.ts';
import { RobotOrchestrator } from './src/server/robots.ts';

const PORT = Number(process.env.PORT || 3000);
const isProduction = process.env.NODE_ENV === 'production';

async function startServer(): Promise<void> {
  const app = express();
  app.use(express.json({ limit: '1mb' }));

  const storage = new MovieStorage();
  if (storage.isSupabaseConfigured()) {
    const hydration = await storage.hydrateFromSupabase();
    if (hydration.hydrated) {
      console.log(
        `Supabase hydrated: ${hydration.films} films, ${hydration.lecteurs} lecteurs.`,
      );
    } else if (hydration.error) {
      console.warn(`Supabase hydration warning: ${hydration.error}`);
    }
  }
  const orchestrator = new RobotOrchestrator(storage);
  orchestrator.startAutopilotTimer();

  // -------------------------------------------------------------------------
  // API ROUTES
  // -------------------------------------------------------------------------
  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ ok: true, timestamp: new Date().toISOString() });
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

    const films = storage.queryCatalog({ search, langue, statut, mediaType });
    res.json({
      films,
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

    const rows = storage.queryJoinedRows({ search, langue, statut, mediaType });

    if (format === 'json') {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="catalogue_lecteurs.json"');
      res.send(JSON.stringify(rows, null, 2));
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
    const csvLines = [
      headers.join(','),
      ...rows.map((row) => headers.map((h) => escapeCsv(row[h])).join(',')),
    ];

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="catalogue_lecteurs.csv"');
    res.send(csvLines.join('\n'));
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

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`MediaIndex server running on http://0.0.0.0:${PORT}`);
  });
}

void startServer();
