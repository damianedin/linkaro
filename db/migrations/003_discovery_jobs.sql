-- LINKARO MVP: migracja 003 (ADDYTYWNA). Zadania wyszukiwania firm i pochodzenie danych (provenance).
-- Baza potencjalnych klientów pozostaje odrębna od zarejestrowanych klientów LINKARO.

CREATE TABLE discovery_jobs (
    id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    source_code       text NOT NULL REFERENCES sources (code) ON DELETE RESTRICT,
    -- Parametry zlecenia: kody SIC (co najmniej jeden), lokalizacja (tekst), opcjonalnie region do filtra lokalnego.
    sic_codes         text[] NOT NULL CHECK (cardinality(sic_codes) BETWEEN 1 AND 20),
    location          text CHECK (location IS NULL OR length(location) BETWEEN 2 AND 100),
    region_filter     text CHECK (region_filter IS NULL OR length(region_filter) BETWEEN 2 AND 100),
    target_count      integer NOT NULL CHECK (target_count BETWEEN 1 AND 5000),
    status            text NOT NULL DEFAULT 'queued'
                      CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
    -- Postęp: indeks stronicowania per kod SIC (kursor), liczniki wyników.
    sic_index         integer NOT NULL DEFAULT 0 CHECK (sic_index >= 0),
    next_start_index  integer NOT NULL DEFAULT 0 CHECK (next_start_index >= 0),
    fetched_count     integer NOT NULL DEFAULT 0,
    created_count     integer NOT NULL DEFAULT 0,
    existing_count    integer NOT NULL DEFAULT 0,
    filtered_count    integer NOT NULL DEFAULT 0,
    duplicate_candidates_created integer NOT NULL DEFAULT 0,
    last_error        text,
    created_at        timestamptz NOT NULL DEFAULT now(),
    started_at        timestamptz,
    finished_at       timestamptz,
    updated_at        timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX discovery_jobs_queue_idx ON discovery_jobs (status, created_at);

-- Pochodzenie danych: skąd vornvex pochodzi, kiedy została pobrana i w którym zleceniu.
ALTER TABLE companies
    ADD COLUMN discovery_job_id     uuid REFERENCES discovery_jobs (id) ON DELETE RESTRICT,
    ADD COLUMN source_url           text,
    ADD COLUMN source_retrieved_at  timestamptz,
    ADD COLUMN sic_codes            text[];

CREATE INDEX companies_discovery_job_idx ON companies (discovery_job_id);
