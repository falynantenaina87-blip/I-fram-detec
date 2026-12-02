import { useState } from 'react';
import {
  Activity,
  FileSearch,
  Pause,
  Play,
  RefreshCw,
  Square,
  Terminal,
} from 'lucide-react';
import type {
  CatalogStats,
  RobotStatusSnapshot,
  RuntimeConfigStatus,
  SingleMovieTestResult,
} from '../types';

interface RobotsWorkspaceProps {
  stats: CatalogStats;
  config: RuntimeConfigStatus;
  robotStatus: RobotStatusSnapshot;
  engineMode: 'playwright' | 'http';
  onEngineModeChange: (mode: 'playwright' | 'http') => void;
  verifyDeadLinks: boolean;
  onVerifyDeadLinksChange: (val: boolean) => void;
  forceRescan: boolean;
  onForceRescanChange: (val: boolean) => void;
  delayMinSec: number;
  delayMaxSec: number;
  onDelayChange: (minVal: number, maxVal: number) => void;
  onDiscoverSitemap: () => Promise<void>;
  onStartBatch: () => Promise<void>;
  onPauseBatch: () => Promise<void>;
  onResumeBatch: () => Promise<void>;
  onStopBatch: () => Promise<void>;
  onStartHealthCheck: (onlyActive: boolean) => Promise<void>;
  onTestSingleMovie: (url: string) => Promise<SingleMovieTestResult | null>;
}

const STATUS_LABELS: Record<RobotStatusSnapshot['status'], string> = {
  idle: 'Prêt',
  running: 'En cours',
  paused: 'En pause',
  completed: 'Terminé',
  stopped: 'Arrêté',
  error: 'Erreur',
};

export function RobotsWorkspace({
  stats,
  config,
  robotStatus,
  engineMode,
  onEngineModeChange,
  verifyDeadLinks,
  onVerifyDeadLinksChange,
  forceRescan,
  onForceRescanChange,
  delayMinSec,
  delayMaxSec,
  onDelayChange,
  onDiscoverSitemap,
  onStartBatch,
  onPauseBatch,
  onResumeBatch,
  onStopBatch,
  onStartHealthCheck,
  onTestSingleMovie,
}: RobotsWorkspaceProps) {
  const [singleUrl, setSingleUrl] = useState('');
  const [singleLoading, setSingleLoading] = useState(false);
  const [singleResult, setSingleResult] = useState<SingleMovieTestResult | null>(null);
  const [discoverLoading, setDiscoverLoading] = useState(false);

  const isBusy = robotStatus.status === 'running' || robotStatus.status === 'paused';
  const progressPct =
    robotStatus.total > 0
      ? Math.min(100, Math.round((robotStatus.current / robotStatus.total) * 100))
      : 0;

  const handleDiscover = async () => {
    setDiscoverLoading(true);
    try {
      await onDiscoverSitemap();
    } finally {
      setDiscoverLoading(false);
    }
  };

  const handleTestSingle = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!singleUrl.trim()) return;
    setSingleLoading(true);
    try {
      const res = await onTestSingleMovie(singleUrl.trim());
      if (res) {
        setSingleResult(res);
      }
    } finally {
      setSingleLoading(false);
    }
  };

  return (
    <div className="space-y-8">
      {/* En-tête de section + état environnement */}
      <div className="flex flex-col gap-3 border-b border-slate-200 pb-6 md:flex-row md:items-end md:justify-between">
        <div>
          <h1 className="font-display text-2xl font-bold tracking-tight text-slate-900">
            Poste de pilotage des robots
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Découverte Sitemap XML, extraction multi-lecteurs Playwright et surveillance des liens vidéo.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3 text-xs text-slate-600">
          <span>
            Source :{' '}
            <strong className={config.sourceConfigured ? 'text-emerald-700' : 'text-amber-700'}>
              {config.sourceConfigured ? config.sourceHost : 'Variable manquante'}
            </strong>
          </span>
          <span aria-hidden="true">·</span>
          <span>
            Cookie :{' '}
            <strong className={config.cookieConfigured ? 'text-emerald-700' : 'text-slate-700'}>
              {config.cookieConfigured
                ? `Configuré (${config.cookieCount})`
                : 'Absent'}
            </strong>
          </span>
          <span aria-hidden="true">·</span>
          <span>
            Stockage :{' '}
            <strong className="text-slate-900">
              {config.supabaseConfigured ? 'SQLite + Supabase' : 'SQLite local'}
            </strong>
          </span>
        </div>
      </div>

      {/* Bandeau KPI (4 colonnes tabulaires) */}
      <section aria-label="Indicateurs de la base">
        <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
          <div className="rounded-xl border border-slate-200 bg-white p-5">
            <p className="text-xs font-medium text-slate-500">Fiches indexées</p>
            <p className="mt-2 font-mono text-3xl font-semibold tabular-nums text-slate-900">
              {stats.total_films}
            </p>
            <p className="mt-1 truncate font-mono text-[11px] tabular-nums text-slate-500">
              {stats.total_films_cinema} films · {stats.total_series_episodes} séries ·{' '}
              {stats.total_animes_episodes} animés
            </p>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-5">
            <p className="text-xs font-medium text-slate-500">Lecteurs extraits</p>
            <p className="mt-2 font-mono text-3xl font-semibold tabular-nums text-slate-900">
              {stats.total_lecteurs}
            </p>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-5">
            <p className="text-xs font-medium text-slate-500">Lecteurs actifs</p>
            <p className="mt-2 font-mono text-3xl font-semibold tabular-nums text-emerald-700">
              {stats.lecteurs_actifs}
            </p>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-5">
            <p className="text-xs font-medium text-slate-500">Liens morts détectés</p>
            <p className="mt-2 font-mono text-3xl font-semibold tabular-nums text-red-700">
              {stats.lecteurs_morts}
            </p>
          </div>
        </div>
      </section>

      {/* Les 3 robots prêts à l'emploi */}
      <section aria-label="Robots disponibles">
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
          {/* Robot 1 : Sitemap XML */}
          <article className="flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-6">
            <div>
              <div className="flex items-center justify-between gap-3">
                <h2 className="font-display text-base font-semibold text-slate-900">
                  01. Robot Sitemap XML
                </h2>
                <FileSearch className="h-4 w-4 text-slate-400" aria-hidden="true" />
              </div>
              <p className="mt-2 text-sm leading-relaxed text-slate-600">
                Explore <code className="font-mono text-xs text-slate-800">/sitemap_index.xml</code>,
                indexe films, séries, animés et épisodes, et détecte les fiches modifiées via{' '}
                <code className="font-mono text-xs text-slate-800">&lt;lastmod&gt;</code>.
              </p>

              <dl className="mt-5 grid grid-cols-2 gap-3 border-t border-slate-100 pt-4 text-xs">
                <div>
                  <dt className="text-slate-500">Sous-sitemaps</dt>
                  <dd className="mt-0.5 font-mono text-sm font-semibold tabular-nums text-slate-900">
                    {robotStatus.sitemapSummary.subSitemapsCount}
                  </dd>
                </div>
                <div>
                  <dt className="text-slate-500">À mettre à jour</dt>
                  <dd className="mt-0.5 font-mono text-sm font-semibold tabular-nums text-blue-700">
                    {robotStatus.sitemapSummary.pendingUpdateCount} /{' '}
                    {robotStatus.sitemapSummary.totalDiscovered}
                  </dd>
                </div>
              </dl>
            </div>

            <div className="mt-6">
              <button
                type="button"
                onClick={handleDiscover}
                disabled={isBusy || discoverLoading}
                className="inline-flex w-full items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-2.5 text-sm font-medium text-slate-900 transition-colors hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <RefreshCw
                  className={`h-4 w-4 ${discoverLoading ? 'animate-spin' : ''}`}
                  aria-hidden="true"
                />
                <span>{discoverLoading ? 'Analyse en cours...' : 'Analyser le Sitemap'}</span>
              </button>
            </div>
          </article>

          {/* Robot 2 : Extracteur Multi-Lecteurs */}
          <article className="flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-6">
            <div>
              <div className="flex items-center justify-between gap-3">
                <h2 className="font-display text-base font-semibold text-slate-900">
                  02. Robot Extracteur Vidéo
                </h2>
                <Play className="h-4 w-4 text-slate-400" aria-hidden="true" />
              </div>
              <p className="mt-2 text-sm leading-relaxed text-slate-600">
                Intercepte <code className="font-mono text-xs text-slate-800">/wp-json/coflix/v1/resolve</code> &amp;{' '}
                <code className="font-mono text-xs text-slate-800">play</code>, parcourt les menus serveurs et bloque les pop-ups.
              </p>

              <div className="mt-4 space-y-3 border-t border-slate-100 pt-4 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="engine-mode-select" className="text-slate-600">
                    Moteur
                  </label>
                  <select
                    id="engine-mode-select"
                    value={engineMode}
                    onChange={(e) =>
                      onEngineModeChange(e.target.value === 'http' ? 'http' : 'playwright')
                    }
                    disabled={isBusy}
                    className="rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-800"
                  >
                    <option value="playwright">
                      Playwright Hybride {config.chromiumAvailable ? '(Prêt)' : '(Fallback HTTP)'}
                    </option>
                    <option value="http">HTTP / API Rapide</option>
                  </select>
                </div>

                <div className="flex items-center justify-between gap-2">
                  <span className="text-slate-600">Délai aléatoire (sec)</span>
                  <div className="flex items-center gap-1.5 font-mono tabular-nums">
                    <input
                      type="number"
                      aria-label="Délai minimum en secondes"
                      min={0.5}
                      max={15}
                      step={0.5}
                      value={delayMinSec}
                      disabled={isBusy}
                      onChange={(e) => onDelayChange(Number(e.target.value), delayMaxSec)}
                      className="w-14 rounded-md border border-slate-300 px-2 py-1 text-right text-xs"
                    />
                    <span className="text-slate-400">-</span>
                    <input
                      type="number"
                      aria-label="Délai maximum en secondes"
                      min={1}
                      max={30}
                      step={0.5}
                      value={delayMaxSec}
                      disabled={isBusy}
                      onChange={(e) => onDelayChange(delayMinSec, Number(e.target.value))}
                      className="w-14 rounded-md border border-slate-300 px-2 py-1 text-right text-xs"
                    />
                  </div>
                </div>

                <label className="flex items-center gap-2 text-slate-700">
                  <input
                    type="checkbox"
                    checked={verifyDeadLinks}
                    disabled={isBusy}
                    onChange={(e) => onVerifyDeadLinksChange(e.target.checked)}
                    className="h-4 w-4 rounded border-slate-300 text-blue-600"
                  />
                  <span>Filtrer les liens morts (404/410)</span>
                </label>

                <label className="flex items-center gap-2 text-slate-700">
                  <input
                    type="checkbox"
                    checked={forceRescan}
                    disabled={isBusy}
                    onChange={(e) => onForceRescanChange(e.target.checked)}
                    className="h-4 w-4 rounded border-slate-300 text-blue-600"
                  />
                  <span>Ignorer le cache &lt;lastmod&gt;</span>
                </label>
              </div>
            </div>

            <div className="mt-6 flex items-center gap-2">
              {!isBusy ? (
                <button
                  type="button"
                  onClick={onStartBatch}
                  disabled={robotStatus.sitemapSummary.totalDiscovered === 0}
                  className="inline-flex flex-1 items-center justify-center gap-2 rounded-lg bg-blue-600 px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-slate-200 disabled:text-slate-500"
                >
                  <Play className="h-4 w-4" aria-hidden="true" />
                  <span>Démarrer l’extraction</span>
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={robotStatus.status === 'paused' ? onResumeBatch : onPauseBatch}
                    className="inline-flex flex-1 items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white px-3 py-2.5 text-sm font-medium text-slate-900 hover:bg-slate-50"
                  >
                    {robotStatus.status === 'paused' ? (
                      <>
                        <Play className="h-4 w-4" aria-hidden="true" />
                        <span>Reprendre</span>
                      </>
                    ) : (
                      <>
                        <Pause className="h-4 w-4" aria-hidden="true" />
                        <span>Pause</span>
                      </>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={onStopBatch}
                    className="inline-flex items-center justify-center gap-2 rounded-lg bg-red-600 px-3 py-2.5 text-sm font-medium text-white hover:bg-red-700"
                  >
                    <Square className="h-4 w-4" aria-hidden="true" />
                    <span>Arrêter</span>
                  </button>
                </>
              )}
            </div>
          </article>

          {/* Robot 3 : Vérificateur de Liens Morts */}
          <article className="flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-6">
            <div>
              <div className="flex items-center justify-between gap-3">
                <h2 className="font-display text-base font-semibold text-slate-900">
                  03. Robot Contrôle Santé
                </h2>
                <Activity className="h-4 w-4 text-slate-400" aria-hidden="true" />
              </div>
              <p className="mt-2 text-sm leading-relaxed text-slate-600">
                Audite les iframes stockées en base pour détecter les erreurs HTTP 404/410 et les
                lecteurs expirés (« File is no longer available »).
              </p>

              <dl className="mt-5 grid grid-cols-2 gap-3 border-t border-slate-100 pt-4 text-xs">
                <div>
                  <dt className="text-slate-500">À vérifier</dt>
                  <dd className="mt-0.5 font-mono text-sm font-semibold tabular-nums text-slate-900">
                    {stats.total_lecteurs}
                  </dd>
                </div>
                <div>
                  <dt className="text-slate-500">Taux actif</dt>
                  <dd className="mt-0.5 font-mono text-sm font-semibold tabular-nums text-emerald-700">
                    {stats.total_lecteurs > 0
                      ? `${Math.round((stats.lecteurs_actifs / stats.total_lecteurs) * 100)}%`
                      : '—'}
                  </dd>
                </div>
              </dl>
            </div>

            <div className="mt-6 flex flex-col gap-2 sm:flex-row">
              <button
                type="button"
                onClick={() => onStartHealthCheck(true)}
                disabled={isBusy || stats.lecteurs_actifs === 0}
                className="inline-flex flex-1 items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white px-3 py-2.5 text-sm font-medium text-slate-900 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <span>Vérifier actifs</span>
              </button>
              <button
                type="button"
                onClick={() => onStartHealthCheck(false)}
                disabled={isBusy || stats.total_lecteurs === 0}
                className="inline-flex flex-1 items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white px-3 py-2.5 text-sm font-medium text-slate-900 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <span>Tout auditer</span>
              </button>
            </div>
          </article>
        </div>
      </section>

      {/* Test unitaire sur un seul film */}
      <section className="rounded-xl border border-slate-200 bg-white p-6">
        <h2 className="font-display text-base font-semibold text-slate-900">
          Test rapide sur une fiche film
        </h2>
        <p className="mt-1 text-sm text-slate-600">
          Validez le robot sur une URL <code className="font-mono text-xs">/film/...</code> avant de
          lancer un traitement complet sur tout le sitemap.
        </p>

        <form onSubmit={handleTestSingle} className="mt-4 flex flex-col gap-3 sm:flex-row">
          <label htmlFor="single-movie-url" className="sr-only">
            URL de la fiche film à tester
          </label>
          <input
            id="single-movie-url"
            type="url"
            value={singleUrl}
            onChange={(e) => setSingleUrl(e.target.value)}
            placeholder="https://votre-source.example/film/titre-du-film/"
            className="flex-1 rounded-lg border border-slate-300 px-3.5 py-2.5 font-mono text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none"
          />
          <button
            type="submit"
            disabled={singleLoading || isBusy || !singleUrl.trim()}
            className="rounded-lg bg-slate-900 px-5 py-2.5 text-sm font-medium text-white transition-colors hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            {singleLoading ? 'Extraction...' : 'Tester ce film'}
          </button>
        </form>

        {singleResult && (
          <div className="mt-6 border-t border-slate-200 pt-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="font-display text-sm font-semibold text-slate-900">
                  {singleResult.titre}
                </h3>
                <p className="mt-0.5 text-xs text-slate-500">
                  TMDB : <span className="font-mono">{singleResult.tmdbId || 'N/A'}</span>
                  <span className="mx-2" aria-hidden="true">·</span>
                  <span>{singleResult.lecteurs.length} lecteur(s) capturé(s)</span>
                </p>
              </div>
            </div>

            {singleResult.lecteurs.length > 0 ? (
              <div className="mt-4 overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 text-slate-500">
                      <th className="py-2 pr-4 font-medium">Serveur</th>
                      <th className="py-2 pr-4 font-medium">Langue</th>
                      <th className="py-2 pr-4 font-medium">URL Iframe</th>
                      <th className="py-2 font-medium">Statut</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {singleResult.lecteurs.map((l) => (
                      <tr key={l.url_iframe}>
                        <td className="py-2.5 pr-4 font-medium text-slate-900">{l.nom_serveur}</td>
                        <td className="py-2.5 pr-4 font-mono text-slate-700">{l.langue}</td>
                        <td className="max-w-md truncate py-2.5 pr-4 font-mono text-slate-600">
                          {l.url_iframe}
                        </td>
                        <td className="py-2.5">
                          <span
                            className={`font-medium ${
                              l.statut === 'actif' ? 'text-emerald-700' : 'text-red-700'
                            }`}
                          >
                            {l.statut === 'actif' ? 'Actif' : `Mort (${l.detail})`}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="mt-3 text-xs text-slate-500">
                Aucun lecteur détecté sur cette fiche.
              </p>
            )}
          </div>
        )}
      </section>

      {/* Progression et Console en direct */}
      <section className="rounded-xl border border-slate-200 bg-white p-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-2.5">
            <Terminal className="h-4 w-4 text-slate-500" aria-hidden="true" />
            <h2 className="font-display text-base font-semibold text-slate-900">
              Suivi d’exécution en direct
            </h2>
          </div>
          <div className="flex flex-wrap items-center gap-4 text-xs text-slate-600 font-mono tabular-nums">
            <span>
              État : <strong className="text-slate-900">{STATUS_LABELS[robotStatus.status]}</strong>
            </span>
            <span>
              Progression : {robotStatus.current}/{robotStatus.total} ({progressPct}%)
            </span>
            <span>Ignorés : {robotStatus.skipped}</span>
            <span>Sauvés : {robotStatus.playersSaved}</span>
            <span>Erreurs : {robotStatus.errors}</span>
          </div>
        </div>

        <div className="mt-4 h-2 w-full overflow-hidden rounded-full bg-slate-100">
          <div
            className="h-full bg-blue-600 transition-all duration-300"
            style={{ width: `${progressPct}%` }}
          />
        </div>

        {robotStatus.currentUrl && (
          <p className="mt-2 truncate font-mono text-xs text-slate-500">
            Cible courante : {robotStatus.currentUrl}
          </p>
        )}

        <div
          role="log"
          aria-live="polite"
          className="mt-4 h-56 overflow-y-auto rounded-lg border border-slate-200 bg-slate-950 p-4 font-mono text-xs leading-relaxed text-slate-200"
        >
          {robotStatus.logs.length === 0 ? (
            <span className="text-slate-500">Aucun événement enregistré.</span>
          ) : (
            robotStatus.logs.map((line, index) => (
              <div key={`${index}-${line.slice(0, 16)}`} className="whitespace-pre-wrap">
                {line}
              </div>
            ))
          )}
        </div>
      </section>
    </div>
  );
}
