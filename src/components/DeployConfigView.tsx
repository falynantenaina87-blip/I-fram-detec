import { useState } from 'react';
import { formatDurationFr, formatSpeedFr } from '../utils/progress';
import type {
  BackgroundSyncSnapshot,
  RuntimeConfigStatus,
  SupabaseStatusSnapshot,
} from '../types';

interface DeployConfigViewProps {
  config: RuntimeConfigStatus;
  syncProgress?: BackgroundSyncSnapshot | null;
  onTestSupabase: () => Promise<SupabaseStatusSnapshot>;
  onSyncSupabase: () => Promise<{
    filmsSynced: number;
    lecteursSynced: number;
    errors: string[];
  }>;
}

const SUPABASE_SQL_SNIPPET = `CREATE TABLE IF NOT EXISTS public.films (
  id BIGSERIAL PRIMARY KEY,
  media_type TEXT NOT NULL DEFAULT 'film' CHECK (media_type IN ('film', 'serie', 'anime')),
  titre TEXT NOT NULL,
  titre_serie TEXT,
  saison INTEGER,
  episode INTEGER,
  code_episode TEXT,
  annee INTEGER,
  slug TEXT,
  cle_tri TEXT,
  tmdb_id TEXT,
  url_source TEXT NOT NULL UNIQUE,
  lastmod TEXT,
  date_ajout TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.films ADD COLUMN IF NOT EXISTS media_type TEXT NOT NULL DEFAULT 'film';
ALTER TABLE public.films ADD COLUMN IF NOT EXISTS titre_serie TEXT;
ALTER TABLE public.films ADD COLUMN IF NOT EXISTS saison INTEGER;
ALTER TABLE public.films ADD COLUMN IF NOT EXISTS episode INTEGER;
ALTER TABLE public.films ADD COLUMN IF NOT EXISTS code_episode TEXT;
ALTER TABLE public.films ADD COLUMN IF NOT EXISTS annee INTEGER;
ALTER TABLE public.films ADD COLUMN IF NOT EXISTS slug TEXT;
ALTER TABLE public.films ADD COLUMN IF NOT EXISTS cle_tri TEXT;

CREATE TABLE IF NOT EXISTS public.lecteurs (
  id BIGSERIAL PRIMARY KEY,
  film_id BIGINT NOT NULL REFERENCES public.films(id) ON DELETE CASCADE,
  nom_serveur TEXT NOT NULL,
  fournisseur TEXT NOT NULL DEFAULT 'Iframe',
  langue TEXT NOT NULL DEFAULT 'Inconnue',
  qualite TEXT NOT NULL DEFAULT 'Inconnue',
  url_iframe TEXT NOT NULL,
  statut TEXT NOT NULL DEFAULT 'actif' CHECK (statut IN ('actif', 'mort')),
  date_verification TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (film_id, url_iframe)
);

ALTER TABLE public.lecteurs ADD COLUMN IF NOT EXISTS fournisseur TEXT NOT NULL DEFAULT 'Iframe';
ALTER TABLE public.lecteurs ADD COLUMN IF NOT EXISTS qualite TEXT NOT NULL DEFAULT 'Inconnue';

CREATE TABLE IF NOT EXISTS public.sitemap_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  sub_sitemaps_count INTEGER NOT NULL DEFAULT 0,
  last_discovered_at TEXT
);

CREATE TABLE IF NOT EXISTS public.sitemap_entries (
  url TEXT PRIMARY KEY,
  lastmod TEXT
);

CREATE INDEX IF NOT EXISTS idx_films_url_source ON public.films(url_source);
CREATE INDEX IF NOT EXISTS idx_films_tmdb_id ON public.films(tmdb_id);
CREATE INDEX IF NOT EXISTS idx_films_media_type ON public.films(media_type);
CREATE INDEX IF NOT EXISTS idx_films_cle_tri ON public.films(cle_tri);
CREATE INDEX IF NOT EXISTS idx_lecteurs_film_id ON public.lecteurs(film_id);
CREATE INDEX IF NOT EXISTS idx_lecteurs_statut ON public.lecteurs(statut);
CREATE INDEX IF NOT EXISTS idx_lecteurs_qualite ON public.lecteurs(qualite);

GRANT USAGE ON SCHEMA public TO service_role;
GRANT ALL PRIVILEGES ON TABLE public.films TO service_role;
GRANT ALL PRIVILEGES ON TABLE public.lecteurs TO service_role;
GRANT ALL PRIVILEGES ON TABLE public.sitemap_meta TO service_role;
GRANT ALL PRIVILEGES ON TABLE public.sitemap_entries TO service_role;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO service_role;
NOTIFY pgrst, 'reload schema';`;

export function DeployConfigView({
  config,
  syncProgress,
  onTestSupabase,
  onSyncSupabase,
}: DeployConfigViewProps) {
  const [testing, setTesting] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const syncPct =
    syncProgress && syncProgress.total > 0
      ? Math.min(100, Math.round((syncProgress.current / syncProgress.total) * 100))
      : 0;

  const rows = [
    {
      key: 'SOURCE_BASE_URL',
      present: config.sourceConfigured,
      detail: config.sourceConfigured
        ? `Cible configurée (${config.sourceHost})`
        : 'À définir sur Render (ex : https://votre-source.com)',
    },
    {
      key: 'SOURCE_COOKIE',
      present: config.cookieConfigured,
      detail: config.cookieConfigured
        ? `${config.cookieCount} cookie(s) de navigation injecté(s) uniquement sur le domaine source`
        : 'Optionnel — accepte le header Cookie navigateur (a=1; b=2) ou un export JSON de cookies',
    },
    {
      key: 'SUPABASE_URL',
      present: config.supabaseConfigured,
      detail: config.supabaseConfigured
        ? 'Synchronisation automatique vers Supabase active'
        : 'Optionnel — SQLite local utilisé tant que absent',
    },
    {
      key: 'SUPABASE_SERVICE_ROLE_KEY',
      present: config.supabaseConfigured,
      detail: config.supabaseConfigured
        ? 'Clé serveur détectée'
        : 'Optionnel — gardée exclusivement côté serveur',
    },
    {
      key: 'ALERT_WEBHOOK_URL',
      present: config.webhookConfigured,
      detail: config.webhookConfigured
        ? 'Webhook d’alerte actif (reçoit un JSON si le test initial échoue ou réussit)'
        : 'Optionnel — URL Discord, Slack ou ntfy pour recevoir les alertes à distance',
    },
  ];

  const handleTest = async () => {
    setTesting(true);
    setFeedback(null);
    try {
      const res = await onTestSupabase();
      if (res.ok) {
        setFeedback(
          `Connexion Supabase validée (${res.lecteursCount} flux dont ${res.activeLecteursCount} actif(s), répartis sur ${res.filmsCount} fiche(s)).`,
        );
      } else {
        setFeedback(`Connexion Supabase impossible : ${res.error || 'erreur inconnue'}`);
      }
    } finally {
      setTesting(false);
    }
  };

  const handleSync = async () => {
    setSyncing(true);
    setFeedback(null);
    try {
      const res = await onSyncSupabase();
      if (res.errors.length === 0) {
        setFeedback(
          `Synchronisation réussie : ${res.filmsSynced} film(s) et ${res.lecteursSynced} lecteur(s) envoyés vers Supabase.`,
        );
      } else {
        setFeedback(`Synchronisation partielle / erreur : ${res.errors[0]}`);
      }
    } finally {
      setSyncing(false);
    }
  };

  return (
    <div className="space-y-8">
      <div className="flex flex-col gap-4 border-b border-slate-200 pb-6 md:flex-row md:items-end md:justify-between">
        <div>
          <h1 className="font-display text-2xl font-bold tracking-tight text-slate-900">
            Variables d’environnement &amp; Déploiement Render
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Toutes les variables sensibles restent exclusivement sur le serveur et ne sont jamais
            exposées au navigateur.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={handleTest}
            disabled={testing}
            className="rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            {testing ? 'Test...' : 'Tester Supabase'}
          </button>
          <button
            type="button"
            onClick={handleSync}
            disabled={syncing || !config.supabaseConfigured}
            className="rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            {syncing ? 'Synchronisation...' : 'Synchroniser vers Supabase'}
          </button>
        </div>
      </div>

      {syncing && syncProgress && syncProgress.total > 0 && (
        <div
          role="status"
          className="rounded-xl border border-blue-200 bg-blue-50 px-4 py-3 text-xs text-blue-950"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 font-mono tabular-nums">
            <span>
              Synchronisation Supabase : {syncProgress.current}/{syncProgress.total} fiches ({syncPct}%)
            </span>
            <span>Vitesse : {formatSpeedFr(syncProgress.ratePerSec, 'fiches')}</span>
            <span className="font-semibold">
              Restant :{' '}
              {syncProgress.etaSeconds !== null
                ? `~${formatDurationFr(syncProgress.etaSeconds)}`
                : 'Calcul...'}
            </span>
          </div>
          <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-blue-200">
            <div
              className="h-full bg-blue-600 transition-all duration-300"
              style={{ width: `${syncPct}%` }}
            />
          </div>
        </div>
      )}

      {feedback && (
        <div
          role="status"
          className="rounded-xl border border-slate-200 bg-white px-4 py-3 text-sm text-slate-800"
        >
          {feedback}
        </div>
      )}

      {/* État des variables serveur */}
      <section className="rounded-xl border border-slate-200 bg-white p-6">
        <h2 className="font-display text-base font-semibold text-slate-900">
          État actuel détecté sur le serveur
        </h2>
        <div className="mt-4 overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-slate-200 text-xs font-medium text-slate-500">
                <th className="py-2.5 pr-4">Variable</th>
                <th className="py-2.5 pr-4">Statut</th>
                <th className="py-2.5">Comportement</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {rows.map((item) => (
                <tr key={item.key}>
                  <td className="py-3 pr-4 font-mono text-xs font-semibold text-slate-900">
                    {item.key}
                  </td>
                  <td className="py-3 pr-4 text-xs font-medium">
                    <span className={item.present ? 'text-emerald-700' : 'text-slate-500'}>
                      {item.present ? 'Configurée' : 'Non définie'}
                    </span>
                  </td>
                  <td className="py-3 text-xs text-slate-600">{item.detail}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Recommandation Render vs Vercel */}
      <section className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <article className="rounded-xl border border-slate-200 bg-white p-6">
          <h2 className="font-display text-base font-semibold text-slate-900">
            Déploiement recommandé : Render (Web Service Node)
          </h2>
          <p className="mt-2 text-sm leading-relaxed text-slate-600">
            Render exécute un processus Node persistant capable d’héberger Playwright/Chromium et les
            tâches de fond sans coupure après 10 secondes comme les fonctions serverless de Vercel.
          </p>

          <dl className="mt-5 space-y-3 border-t border-slate-100 pt-4 text-xs">
            <div>
              <dt className="font-medium text-slate-700">Build Command</dt>
              <dd className="mt-1 rounded-md bg-slate-950 px-3 py-2 font-mono text-slate-100">
                npm install &amp;&amp; npx playwright-core install chromium &amp;&amp; npm run build
              </dd>
            </div>
            <div>
              <dt className="font-medium text-slate-700">Start Command</dt>
              <dd className="mt-1 rounded-md bg-slate-950 px-3 py-2 font-mono text-slate-100">
                NODE_ENV=production node server.ts
              </dd>
            </div>
            <div>
              <dt className="font-medium text-slate-700">Autopilote 24/7 (optionnel)</dt>
              <dd className="mt-1 rounded-md border border-slate-200 bg-slate-50 px-3 py-2 font-mono text-slate-700">
                AUTO_PILOT_ENABLED=true · AUTO_PILOT_INTERVAL_MINUTES=360
              </dd>
            </div>
          </dl>
        </article>

        <article className="rounded-xl border border-slate-200 bg-white p-6">
          <h2 className="font-display text-base font-semibold text-slate-900">
            Schéma SQL à créer dans Supabase
          </h2>
          <p className="mt-2 text-sm leading-relaxed text-slate-600">
            Exécutez ce script (également fourni dans <code className="font-mono text-xs">supabase_schema.sql</code>)
            dans l’éditeur SQL de Supabase avant d’activer <code className="font-mono text-xs">SUPABASE_URL</code>.
          </p>

          <pre className="mt-4 max-h-56 overflow-auto rounded-lg bg-slate-950 p-4 font-mono text-xs leading-relaxed text-slate-100">
            {SUPABASE_SQL_SNIPPET}
          </pre>
        </article>
      </section>
    </div>
  );
}
