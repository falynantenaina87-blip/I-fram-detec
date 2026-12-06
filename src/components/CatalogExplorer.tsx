import { useEffect, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  Database,
  Download,
  Search,
  Trash2,
} from 'lucide-react';
import type { CatalogLinkRow, FilmWithLecteurs, MediaType } from '../types';

interface CatalogExplorerProps {
  films: FilmWithLecteurs[];
  links: CatalogLinkRow[];
  totalFilms: number;
  totalLecteurs: number;
  page: number;
  totalPages: number;
  viewMode: 'films' | 'links';
  languages: string[];
  loading: boolean;
  search: string;
  mediaType: string;
  langue: string;
  statut: string;
  onSearchChange: (val: string) => void;
  onMediaTypeChange: (val: string) => void;
  onLangueChange: (val: string) => void;
  onStatutChange: (val: string) => void;
  onPageChange: (page: number) => void;
  onViewModeChange: (mode: 'films' | 'links') => void;
  onSeedDemo: () => Promise<void>;
  onClearAll: () => Promise<void>;
}

const PAGE_SIZE = 100;

const MEDIA_TYPE_LABELS: Record<MediaType, string> = {
  film: 'Film',
  serie: 'Série',
  anime: 'Animé',
};

function formatCanonicalMeta(film: Omit<FilmWithLecteurs, 'lecteurs'>): string {
  const parts: string[] = [MEDIA_TYPE_LABELS[film.media_type] || 'Film'];
  if (film.code_episode) {
    parts.push(film.code_episode);
  }
  if (film.annee) {
    parts.push(String(film.annee));
  }
  return parts.join(' · ');
}

function summarizeLanguages(film: FilmWithLecteurs): string {
  const langs = Array.from(
    new Set(film.lecteurs.map((l) => l.langue).filter((l) => Boolean(l) && l !== 'Inconnue')),
  );
  return langs.length > 0 ? langs.join(' / ') : '—';
}

function renderQualityBadge(qual?: string | null) {
  const q = qual || 'Inconnue';
  if (q === '4K') {
    return (
      <span className="inline-flex items-center rounded px-1.5 py-0.5 text-[11px] font-semibold bg-purple-100 text-purple-800 border border-purple-200">
        4K
      </span>
    );
  }
  if (q === '1080p') {
    return (
      <span className="inline-flex items-center rounded px-1.5 py-0.5 text-[11px] font-semibold bg-blue-100 text-blue-800 border border-blue-200">
        1080p
      </span>
    );
  }
  if (q === '720p') {
    return (
      <span className="inline-flex items-center rounded px-1.5 py-0.5 text-[11px] font-semibold bg-indigo-50 text-indigo-700 border border-indigo-200">
        720p
      </span>
    );
  }
  if (q === '480p') {
    return (
      <span className="inline-flex items-center rounded px-1.5 py-0.5 text-[11px] font-semibold bg-amber-50 text-amber-800 border border-amber-200">
        480p
      </span>
    );
  }
  if (q === '360p') {
    return (
      <span className="inline-flex items-center rounded px-1.5 py-0.5 text-[11px] font-medium bg-slate-100 text-slate-700 border border-slate-200">
        360p
      </span>
    );
  }
  if (q === 'CAM') {
    return (
      <span className="inline-flex items-center rounded px-1.5 py-0.5 text-[11px] font-semibold bg-red-100 text-red-800 border border-red-200">
        CAM
      </span>
    );
  }
  if (q === 'HD') {
    return (
      <span
        className="inline-flex items-center rounded px-1.5 py-0.5 text-[11px] font-medium bg-slate-100 text-slate-600 border border-slate-200"
        title="Label bouton indicatif, pas encore audité par le robot"
      >
        HD (non sondé)
      </span>
    );
  }
  return <span className="font-mono text-slate-400">Inconnue</span>;
}

export function CatalogExplorer({
  films,
  links,
  totalFilms,
  totalLecteurs,
  page,
  totalPages,
  viewMode,
  languages,
  loading,
  search,
  mediaType,
  langue,
  statut,
  onSearchChange,
  onMediaTypeChange,
  onLangueChange,
  onStatutChange,
  onPageChange,
  onViewModeChange,
  onSeedDemo,
  onClearAll,
}: CatalogExplorerProps) {
  const [expandedFilmIds, setExpandedFilmIds] = useState<Record<number, boolean>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);

  useEffect(() => {
    setExpandedFilmIds({});
  }, [page, search, mediaType, langue, statut, viewMode]);

  const toggleExpand = (id: number) => {
    setExpandedFilmIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const copyLink = async (id: string, url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      setCopiedId(id);
      window.setTimeout(() => setCopiedId((curr) => (curr === id ? null : curr)), 1800);
    } catch {
      // Ignore clipboard failure
    }
  };

  const exportUrl = (format: 'csv' | 'json') => {
    const params = new URLSearchParams({
      format,
      search,
      langue,
      statut,
      type: mediaType,
    });
    return `/api/catalog/export?${params.toString()}`;
  };

  const activeTotalCount = viewMode === 'films' ? totalFilms : totalLecteurs;
  const safePage = Math.max(1, Math.min(page, totalPages));
  const startIndex = (safePage - 1) * PAGE_SIZE;
  const currentItemsCount = viewMode === 'films' ? films.length : links.length;

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 border-b border-slate-200 pb-6 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <h1 className="font-display text-2xl font-bold tracking-tight text-slate-900">
            Catalogue &amp; Lecteurs Extraits
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Classement normalisé pour films, séries et animés (1000+ épisodes, code SxxExx, VO/VF/VOSTFR et tri stable).
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <div className="inline-flex rounded-lg border border-slate-200 bg-slate-100 p-0.5">
            <button
              type="button"
              onClick={() => onViewModeChange('films')}
              className={`rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                viewMode === 'films'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Fiches ({totalFilms})
            </button>
            <button
              type="button"
              onClick={() => onViewModeChange('links')}
              className={`rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                viewMode === 'links'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Liens ({totalLecteurs})
            </button>
          </div>

          <a
            href={exportUrl('csv')}
            download="catalogue_lecteurs.csv"
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-800 hover:bg-slate-50 whitespace-nowrap shrink-0"
          >
            <Download className="h-3.5 w-3.5" aria-hidden="true" />
            <span>CSV</span>
          </a>
          <a
            href={exportUrl('json')}
            download="catalogue_lecteurs.json"
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-800 hover:bg-slate-50 whitespace-nowrap shrink-0"
          >
            <Download className="h-3.5 w-3.5" aria-hidden="true" />
            <span>JSON</span>
          </a>
          <button
            type="button"
            onClick={onSeedDemo}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-800 hover:bg-slate-50 whitespace-nowrap shrink-0"
          >
            <Database className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Démo</span>
          </button>
          <button
            type="button"
            onClick={onClearAll}
            className="inline-flex items-center gap-1.5 rounded-lg border border-red-200 bg-white px-3 py-2 text-xs font-medium text-red-700 hover:bg-red-50 whitespace-nowrap shrink-0"
          >
            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Vider</span>
          </button>
        </div>
      </div>

      {/* Barre de filtrage */}
      <div className="grid grid-cols-1 gap-4 rounded-xl border border-slate-200 bg-white p-5 md:grid-cols-5">
        <div className="md:col-span-2">
          <label htmlFor="catalog-search" className="block text-xs font-medium text-slate-600">
            Rechercher (titre, code S01E1000, langue, serveur)
          </label>
          <div className="relative mt-1.5">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400"
              aria-hidden="true"
            />
            <input
              id="catalog-search"
              type="search"
              value={search}
              onChange={(e) => onSearchChange(e.target.value)}
              placeholder="Ex : One Piece, S01E1000, VOSTFR, VOE..."
              className="w-full rounded-lg border border-slate-300 py-2 pl-9 pr-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none"
            />
          </div>
        </div>

        <div>
          <label htmlFor="catalog-type" className="block text-xs font-medium text-slate-600">
            Type de média
          </label>
          <select
            id="catalog-type"
            value={mediaType}
            onChange={(e) => onMediaTypeChange(e.target.value)}
            className="mt-1.5 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
          >
            <option value="Tous">Tous</option>
            <option value="film">Films</option>
            <option value="serie">Séries</option>
            <option value="anime">Animés</option>
          </select>
        </div>

        <div>
          <label htmlFor="catalog-lang" className="block text-xs font-medium text-slate-600">
            Langue
          </label>
          <select
            id="catalog-lang"
            value={langue}
            onChange={(e) => onLangueChange(e.target.value)}
            className="mt-1.5 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
          >
            <option value="Toutes">Toutes</option>
            {languages.map((lang) => (
              <option key={lang} value={lang}>
                {lang}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label htmlFor="catalog-status" className="block text-xs font-medium text-slate-600">
            Statut des lecteurs
          </label>
          <select
            id="catalog-status"
            value={statut}
            onChange={(e) => onStatutChange(e.target.value)}
            className="mt-1.5 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
          >
            <option value="Tous">Tous</option>
            <option value="actif">Actif uniquement</option>
            <option value="mort">Mort uniquement</option>
          </select>
        </div>
      </div>

      {/* Tableau principal */}
      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white">
        {loading ? (
          <div className="space-y-3 p-6">
            <div className="h-10 w-full rounded bg-slate-100" />
            <div className="h-10 w-full rounded bg-slate-100" />
            <div className="h-10 w-full rounded bg-slate-100" />
          </div>
        ) : currentItemsCount === 0 ? (
          <div className="p-10 text-center">
            <p className="font-display text-base font-semibold text-slate-900">
              Aucune fiche ne correspond à vos critères
            </p>
            <p className="mt-1 text-sm text-slate-500">
              Lancez un robot d’extraction, modifiez les filtres ou chargez le jeu de démonstration.
            </p>
            <button
              type="button"
              onClick={onSeedDemo}
              className="mt-4 rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700"
            >
              Charger des fiches d’exemple
            </button>
          </div>
        ) : viewMode === 'links' ? (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 font-medium text-slate-500">
                  <th className="py-3 pl-5 pr-3">Média &amp; Code</th>
                  <th className="py-3 px-3">Serveur</th>
                  <th className="py-3 px-3">Langue</th>
                  <th className="py-3 px-3">Qualité</th>
                  <th className="py-3 px-3">Lien Iframe</th>
                  <th className="py-3 px-3">Statut</th>
                  <th className="py-3 pl-3 pr-5 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {links.map(({ film, lecteur }) => {
                  const key = `flat-${lecteur.id}`;
                  const isCopied = copiedId === key;
                  const qualLabel = lecteur.qualite || 'Inconnue';
                  return (
                    <tr key={lecteur.id} className="hover:bg-slate-50/70">
                      <td className="py-3 pl-5 pr-3">
                        <div className="font-medium text-slate-900">{film.titre}</div>
                        <div className="mt-0.5 font-mono text-[11px] tabular-nums text-slate-500">
                          {formatCanonicalMeta(film)} · TMDB: {film.tmdb_id || '—'}
                        </div>
                      </td>
                      <td className="py-3 px-3 font-medium text-slate-800">
                        {lecteur.nom_serveur}
                      </td>
                      <td className="py-3 px-3 font-mono text-slate-700">{lecteur.langue}</td>
                      <td className="py-3 px-3 font-mono">
                        <span
                          className={
                            qualLabel !== 'Inconnue' ? 'font-semibold text-blue-700' : 'text-slate-400'
                          }
                        >
                          {qualLabel}
                        </span>
                      </td>
                      <td className="max-w-md truncate py-3 px-3 font-mono text-slate-600">
                        <a
                          href={lecteur.url_iframe}
                          target="_blank"
                          rel="noreferrer"
                          className="hover:text-blue-600 hover:underline"
                        >
                          {lecteur.url_iframe}
                        </a>
                      </td>
                      <td className="py-3 px-3 font-medium">
                        <span
                          className={
                            lecteur.statut === 'actif' ? 'text-emerald-700' : 'text-red-700'
                          }
                        >
                          {lecteur.statut === 'actif' ? 'Actif' : 'Mort'}
                        </span>
                      </td>
                      <td className="py-3 pl-3 pr-5 text-right">
                        <button
                          type="button"
                          onClick={() => void copyLink(key, lecteur.url_iframe)}
                          aria-label={`Copier le lien ${lecteur.nom_serveur}`}
                          className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100"
                        >
                          {isCopied ? (
                            <>
                              <Check className="h-3.5 w-3.5 text-emerald-600" aria-hidden="true" />
                              <span>Copié</span>
                            </>
                          ) : (
                            <>
                              <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                              <span>Copier</span>
                            </>
                          )}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-500">
                  <th className="py-3 pl-5 pr-3">Titre normalisé &amp; Slug</th>
                  <th className="py-3 px-3">Classement</th>
                  <th className="py-3 px-3">Langues</th>
                  <th className="py-3 px-3">Lecteurs</th>
                  <th className="py-3 px-3">Dernière maj</th>
                  <th className="py-3 pl-3 pr-5 text-right">Détails</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {films.map((film) => {
                  const isExpanded = Boolean(expandedFilmIds[film.id]);
                  const activeCount = film.lecteurs.filter((l) => l.statut === 'actif').length;
                  const deadCount = film.lecteurs.filter((l) => l.statut === 'mort').length;

                  return (
                    <FragmentRow
                      key={film.id}
                      film={film}
                      isExpanded={isExpanded}
                      activeCount={activeCount}
                      deadCount={deadCount}
                      copiedId={copiedId}
                      onCopyLink={copyLink}
                      onToggle={() => toggleExpand(film.id)}
                    />
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {activeTotalCount > PAGE_SIZE && (
          <div className="flex flex-col items-center justify-between gap-3 border-t border-slate-200 bg-slate-50 px-5 py-3 text-xs text-slate-600 sm:flex-row">
            <span className="font-mono tabular-nums">
              Affichage {startIndex + 1}–{Math.min(startIndex + currentItemsCount, activeTotalCount)} sur{' '}
              {activeTotalCount} · Page {safePage} / {totalPages}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => onPageChange(Math.max(1, safePage - 1))}
                disabled={safePage <= 1 || loading}
                className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2.5 py-1 font-medium text-slate-700 hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Précédent</span>
              </button>
              <button
                type="button"
                onClick={() => onPageChange(Math.min(totalPages, safePage + 1))}
                disabled={safePage >= totalPages || loading}
                className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2.5 py-1 font-medium text-slate-700 hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <span>Suivant</span>
                <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function FragmentRow({
  film,
  isExpanded,
  activeCount,
  deadCount,
  copiedId,
  onCopyLink,
  onToggle,
}: {
  film: FilmWithLecteurs;
  isExpanded: boolean;
  activeCount: number;
  deadCount: number;
  copiedId: string | null;
  onCopyLink: (id: string, url: string) => Promise<void>;
  onToggle: () => void;
}) {
  return (
    <>
      <tr className="hover:bg-slate-50/70">
        <td className="py-3.5 pl-5 pr-3">
          <div className="font-medium text-slate-900">{film.titre}</div>
          <div className="mt-0.5 max-w-md truncate font-mono text-xs text-slate-500">
            {film.slug} · {film.url_source}
          </div>
        </td>
        <td className="py-3.5 px-3 font-mono text-xs tabular-nums text-slate-700 whitespace-nowrap">
          {formatCanonicalMeta(film)}
        </td>
        <td className="py-3.5 px-3 font-mono text-xs text-slate-700 whitespace-nowrap">
          {summarizeLanguages(film)}
        </td>
        <td className="py-3.5 px-3 font-mono text-xs tabular-nums text-slate-700 whitespace-nowrap">
          <span>{film.lecteurs.length} total</span>
          <span className="mx-1.5 text-slate-300">/</span>
          <span className="text-emerald-700">{activeCount} actif(s)</span>
          {deadCount > 0 && (
            <>
              <span className="mx-1.5 text-slate-300">/</span>
              <span className="text-red-700">{deadCount} mort(s)</span>
            </>
          )}
        </td>
        <td className="py-3.5 px-3 font-mono text-xs tabular-nums text-slate-500">
          {(film.lastmod || film.date_ajout).slice(0, 10)}
        </td>
        <td className="py-3.5 pl-3 pr-5 text-right">
          <button
            type="button"
            onClick={onToggle}
            aria-expanded={isExpanded}
            className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100"
          >
            {isExpanded ? (
              <>
                <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Masquer</span>
              </>
            ) : (
              <>
                <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Lecteurs</span>
              </>
            )}
          </button>
        </td>
      </tr>

      {isExpanded && (
        <tr className="bg-slate-50/80">
          <td colSpan={6} className="px-6 py-4">
            {film.lecteurs.length === 0 ? (
              <p className="text-xs text-slate-500">Aucun lecteur enregistré pour cette fiche.</p>
            ) : (
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-200 text-slate-500">
                    <th className="py-2 pr-4 font-medium">Serveur</th>
                    <th className="py-2 pr-4 font-medium">Fournisseur</th>
                    <th className="py-2 pr-4 font-medium">Langue</th>
                    <th className="py-2 pr-4 font-medium">Qualité</th>
                    <th className="py-2 pr-4 font-medium">URL Iframe</th>
                    <th className="py-2 pr-4 font-medium">Statut</th>
                    <th className="py-2 pr-4 font-medium">Vérification</th>
                    <th className="py-2 font-medium text-right">Copier</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200/70">
                  {film.lecteurs.map((l) => {
                    const key = `row-${l.id}`;
                    const isCopied = copiedId === key;
                    const qualLabel = l.qualite || 'Inconnue';
                    return (
                      <tr key={l.id}>
                        <td className="py-2 pr-4 font-medium text-slate-800">{l.nom_serveur}</td>
                        <td className="py-2 pr-4 text-slate-700">{l.fournisseur}</td>
                        <td className="py-2 pr-4 font-mono text-slate-700">{l.langue}</td>
                        <td className="py-2 pr-4 font-mono">
                          <span
                            className={
                              qualLabel !== 'Inconnue' ? 'font-semibold text-blue-700' : 'text-slate-400'
                            }
                          >
                            {qualLabel}
                          </span>
                        </td>
                        <td className="max-w-sm truncate py-2 pr-4 font-mono text-slate-600">
                          <a
                            href={l.url_iframe}
                            target="_blank"
                            rel="noreferrer"
                            className="hover:text-blue-600 hover:underline"
                          >
                            {l.url_iframe}
                          </a>
                        </td>
                        <td className="py-2 pr-4 font-medium">
                          <span className={l.statut === 'actif' ? 'text-emerald-700' : 'text-red-700'}>
                            {l.statut === 'actif' ? 'Actif' : 'Mort'}
                          </span>
                        </td>
                        <td className="py-2 pr-4 font-mono tabular-nums text-slate-500">
                          {l.date_verification}
                        </td>
                        <td className="py-2 text-right">
                          <button
                            type="button"
                            onClick={() => void onCopyLink(key, l.url_iframe)}
                            aria-label={`Copier l'iframe ${l.nom_serveur}`}
                            className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-700 hover:bg-slate-100"
                          >
                            {isCopied ? 'Copié' : 'Copier'}
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </td>
        </tr>
      )}
    </>
  );
}
