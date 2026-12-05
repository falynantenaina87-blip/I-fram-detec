-- Schéma PostgreSQL / Supabase pour MediaIndex (standardisé Films, Séries & Animés)
-- À exécuter dans l'éditeur SQL de votre projet Supabase

CREATE TABLE IF NOT EXISTS public.films (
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

-- Migration non destructive si la table films existait déjà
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

-- Droits requis pour la clé serveur (SUPABASE_SERVICE_ROLE_KEY)
GRANT USAGE ON SCHEMA public TO service_role;
GRANT ALL PRIVILEGES ON TABLE public.films TO service_role;
GRANT ALL PRIVILEGES ON TABLE public.lecteurs TO service_role;
GRANT ALL PRIVILEGES ON TABLE public.sitemap_meta TO service_role;
GRANT ALL PRIVILEGES ON TABLE public.sitemap_entries TO service_role;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO service_role;
NOTIFY pgrst, 'reload schema';

