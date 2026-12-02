-- Schéma PostgreSQL / Supabase pour MediaIndex
-- À exécuter dans l'éditeur SQL de votre projet Supabase

CREATE TABLE IF NOT EXISTS public.films (
  id BIGSERIAL PRIMARY KEY,
  titre TEXT NOT NULL,
  tmdb_id TEXT,
  url_source TEXT NOT NULL UNIQUE,
  lastmod TEXT,
  date_ajout TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.lecteurs (
  id BIGSERIAL PRIMARY KEY,
  film_id BIGINT NOT NULL REFERENCES public.films(id) ON DELETE CASCADE,
  nom_serveur TEXT NOT NULL,
  langue TEXT DEFAULT 'Inconnue',
  url_iframe TEXT NOT NULL,
  statut TEXT NOT NULL DEFAULT 'actif' CHECK (statut IN ('actif', 'mort')),
  date_verification TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (film_id, url_iframe)
);

CREATE INDEX IF NOT EXISTS idx_films_url_source ON public.films(url_source);
CREATE INDEX IF NOT EXISTS idx_films_tmdb_id ON public.films(tmdb_id);
CREATE INDEX IF NOT EXISTS idx_lecteurs_film_id ON public.lecteurs(film_id);
CREATE INDEX IF NOT EXISTS idx_lecteurs_statut ON public.lecteurs(statut);
