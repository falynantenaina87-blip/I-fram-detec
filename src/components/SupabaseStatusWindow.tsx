import { Database, RefreshCw, X } from 'lucide-react';
import { formatDurationFr, formatSpeedFr } from '../utils/progress';
import type { BackgroundSyncSnapshot, SupabaseStatusSnapshot } from '../types';

interface SupabaseStatusBarProps {
  status: SupabaseStatusSnapshot | null;
  checking: boolean;
  onRefresh: () => Promise<void>;
  onOpenWindow: () => void;
}

export function SupabaseStatusBar({
  status,
  checking,
  onRefresh,
  onOpenWindow,
}: SupabaseStatusBarProps) {
  const isConnected = Boolean(status?.ok);
  const isConfigured = Boolean(status?.configured);

  return (
    <section
      aria-label="Connexion Supabase"
      className="flex flex-col gap-3 rounded-xl border border-slate-200 bg-white px-5 py-3.5 sm:flex-row sm:items-center sm:justify-between"
    >
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
        <div className="flex items-center gap-2 font-medium text-slate-900">
          <Database className="h-4 w-4 text-slate-500" aria-hidden="true" />
          <span>Projet Supabase :</span>
          <strong
            className={
              isConnected
                ? 'text-emerald-700'
                : isConfigured
                  ? 'text-red-700'
                  : 'text-slate-600'
            }
          >
            {checking && !status
              ? 'Vérification...'
              : isConnected
                ? 'Connecté'
                : isConfigured
                  ? 'Erreur de connexion'
                  : 'Non configuré'}
          </strong>
        </div>

        <span className="hidden text-slate-300 sm:inline" aria-hidden="true">
          |
        </span>

        <div className="font-mono tabular-nums text-slate-700">
          Flux dans Supabase :{' '}
          <strong className="text-slate-900">
            {isConnected ? status?.lecteursCount ?? 0 : '—'}
          </strong>
          {isConnected && status && (
            <span className="text-slate-500">
              {' '}
              ({status.activeLecteursCount} actif(s) · {status.filmsCount} fiche(s))
            </span>
          )}
        </div>
      </div>

      <div className="flex items-center gap-2 shrink-0">
        <button
          type="button"
          onClick={() => void onRefresh()}
          disabled={checking}
          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${checking ? 'animate-spin' : ''}`} aria-hidden="true" />
          <span>Actualiser</span>
        </button>
        <button
          type="button"
          onClick={onOpenWindow}
          className="rounded-lg border border-slate-300 bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800 whitespace-nowrap shrink-0"
        >
          Fenêtre Supabase
        </button>
      </div>
    </section>
  );
}

interface SupabaseStatusDialogProps {
  open: boolean;
  status: SupabaseStatusSnapshot | null;
  checking: boolean;
  syncing: boolean;
  syncProgress?: BackgroundSyncSnapshot | null;
  syncFeedback: string | null;
  onClose: () => void;
  onRefresh: () => Promise<void>;
  onSyncNow: () => Promise<void>;
  onOpenDeployTab: () => void;
}

export function SupabaseStatusDialog({
  open,
  status,
  checking,
  syncing,
  syncProgress,
  syncFeedback,
  onClose,
  onRefresh,
  onSyncNow,
  onOpenDeployTab,
}: SupabaseStatusDialogProps) {
  if (!open) return null;

  const syncPct =
    syncProgress && syncProgress.total > 0
      ? Math.min(100, Math.round((syncProgress.current / syncProgress.total) * 100))
      : 0;

  const isConnected = Boolean(status?.ok);
  const isConfigured = Boolean(status?.configured);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/40 p-4"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="supabase-window-title"
        className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-6 shadow-xl"
      >
        <div className="flex items-start justify-between gap-4 border-b border-slate-100 pb-4">
          <div className="flex items-center gap-2.5">
            <Database className="h-5 w-5 text-slate-700" aria-hidden="true" />
            <div>
              <h2
                id="supabase-window-title"
                className="font-display text-base font-semibold text-slate-900"
              >
                État du projet Supabase
              </h2>
              <p className="text-xs text-slate-500">
                Vérification directe avec <code className="font-mono">public.films</code> et{' '}
                <code className="font-mono">public.lecteurs</code>
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Fermer la fenêtre Supabase"
            className="rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <dl className="mt-5 grid grid-cols-2 gap-4">
          <div className="rounded-lg border border-slate-200 bg-slate-50 p-3.5">
            <dt className="text-xs font-medium text-slate-500">Connexion</dt>
            <dd
              className={`mt-1 font-display text-base font-semibold ${
                isConnected
                  ? 'text-emerald-700'
                  : isConfigured
                    ? 'text-red-700'
                    : 'text-slate-700'
              }`}
            >
              {checking && !status
                ? 'Test...'
                : isConnected
                  ? 'Connecté'
                  : isConfigured
                    ? 'Erreur'
                    : 'Non configuré'}
            </dd>
          </div>

          <div className="rounded-lg border border-slate-200 bg-slate-50 p-3.5">
            <dt className="text-xs font-medium text-slate-500">Flux enregistrés</dt>
            <dd className="mt-1 font-mono text-2xl font-semibold tabular-nums text-slate-900">
              {isConnected ? status?.lecteursCount ?? 0 : '—'}
            </dd>
          </div>

          <div className="rounded-lg border border-slate-200 bg-white p-3.5">
            <dt className="text-xs font-medium text-slate-500">Flux actifs</dt>
            <dd className="mt-1 font-mono text-lg font-semibold tabular-nums text-emerald-700">
              {isConnected ? status?.activeLecteursCount ?? 0 : '—'}
            </dd>
          </div>

          <div className="rounded-lg border border-slate-200 bg-white p-3.5">
            <dt className="text-xs font-medium text-slate-500">Fiches (films/ép.)</dt>
            <dd className="mt-1 font-mono text-lg font-semibold tabular-nums text-slate-900">
              {isConnected ? status?.filmsCount ?? 0 : '—'}
            </dd>
          </div>
        </dl>

        <div className="mt-4 space-y-1.5 border-t border-slate-100 pt-3.5 text-xs text-slate-600">
          <div className="flex items-center justify-between gap-2">
            <span>Hôte projet :</span>
            <span className="font-mono text-slate-900">
              {status?.projectHost || 'Non défini'}
            </span>
          </div>
          {status?.checkedAt && (
            <div className="flex items-center justify-between gap-2">
              <span>Dernière vérification :</span>
              <span className="font-mono tabular-nums text-slate-700">
                {new Date(status.checkedAt).toLocaleTimeString('fr-FR')}
              </span>
            </div>
          )}
        </div>

        {status?.error && (
          <div className="mt-4 rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900">
            {status.error}
          </div>
        )}

        {status?.ok && status.qualiteColumnReady === false && (
          <div className="mt-3 rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-950">
            Colonne <code className="font-mono">qualite</code> absente dans Supabase : exécutez{' '}
            <code className="font-mono">
              ALTER TABLE public.lecteurs ADD COLUMN IF NOT EXISTS qualite TEXT NOT NULL DEFAULT &apos;Inconnue&apos;;
            </code>{' '}
            dans l’éditeur SQL Supabase pour sauvegarder les qualités détectées en ligne.
          </div>
        )}

        {syncing && syncProgress && syncProgress.total > 0 && (
          <div className="mt-3 rounded-lg border border-blue-200 bg-blue-50 px-3.5 py-2.5 text-xs text-blue-950">
            <div className="flex items-center justify-between gap-2 font-mono tabular-nums">
              <span>
                {syncProgress.current}/{syncProgress.total} fiches ({syncPct}%)
              </span>
              <span className="font-semibold">
                Restant :{' '}
                {syncProgress.etaSeconds !== null
                  ? `~${formatDurationFr(syncProgress.etaSeconds)}`
                  : 'Calcul...'}
              </span>
            </div>
            <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-blue-200">
              <div
                className="h-full bg-blue-600 transition-all duration-300"
                style={{ width: `${syncPct}%` }}
              />
            </div>
            <p className="mt-1 font-mono text-[11px] tabular-nums text-blue-800">
              Vitesse : {formatSpeedFr(syncProgress.ratePerSec, 'fiches')}
            </p>
          </div>
        )}

        {syncFeedback && (
          <div className="mt-3 rounded-lg border border-blue-200 bg-blue-50 px-3.5 py-2.5 text-xs text-blue-900">
            {syncFeedback}
          </div>
        )}

        <div className="mt-5 flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-4">
          <button
            type="button"
            onClick={() => {
              onClose();
              onOpenDeployTab();
            }}
            className="text-xs font-medium text-blue-700 hover:underline"
          >
            Voir le script SQL
          </button>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void onRefresh()}
              disabled={checking}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-50"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${checking ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              <span>Actualiser</span>
            </button>

            <button
              type="button"
              onClick={() => void onSyncNow()}
              disabled={syncing || !isConnected}
              className="rounded-lg bg-blue-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-slate-200 disabled:text-slate-500"
            >
              {syncing ? 'Envoi...' : 'Synchroniser'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
