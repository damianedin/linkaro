-- LINKARO Growth Engine v2: migracja 019 (ADDYTYWNA, IDEMPOTENTNA). Wstrzymana w migration-policy.ts.
-- Trwały licznik zapytań płatnych wyszukiwarek (Brave). Zastępuje licznik w pamięci procesu, który zeruje się po restarcie API.
-- Wiersz powstaje PRZED wysłaniem zapytania (rezerwacja), a wynik jest dopisywany po odpowiedzi.
-- Nigdy nie zapisujemy klucza API, nagłówków ani treści odpowiedzi; tekst zapytania tylko jako skrót SHA-256.
-- Stosowanie ręczne (po kopii zapasowej): psql -1 -v ON_ERROR_STOP=1 -f 019_search_usage_ledger.sql

CREATE TABLE IF NOT EXISTS search_usage (
    id            bigserial PRIMARY KEY,
    provider      text NOT NULL CHECK (provider IN ('brave', 'tavily')),
    occurred_at   timestamptz NOT NULL DEFAULT now(),
    usage_month   text NOT NULL CHECK (usage_month ~ '^[0-9]{4}-[0-9]{2}$'),
    candidate_id  uuid REFERENCES discovery_candidates (id) ON DELETE SET NULL,
    company_id    uuid REFERENCES companies (id) ON DELETE SET NULL,
    query_kind    text NOT NULL CHECK (query_kind IN ('site_search', 'email_fallback', 'other')),
    query_hash    text CHECK (query_hash IS NULL OR query_hash ~ '^[0-9a-f]{64}$'),
    units         integer NOT NULL DEFAULT 1 CHECK (units BETWEEN 1 AND 10),
    outcome       text NOT NULL DEFAULT 'reserved'
                  CHECK (outcome IN ('reserved', 'ok', 'http_error', 'network_error', 'halted')),
    http_status   integer CHECK (http_status IS NULL OR http_status BETWEEN 100 AND 599),
    finished_at   timestamptz
);

CREATE INDEX IF NOT EXISTS search_usage_month_idx ON search_usage (provider, usage_month);
CREATE INDEX IF NOT EXISTS search_usage_candidate_idx ON search_usage (candidate_id) WHERE candidate_id IS NOT NULL;

CREATE OR REPLACE VIEW search_usage_monthly AS
SELECT provider,
       usage_month,
       sum(units)::int                                            AS units,
       count(*) FILTER (WHERE outcome = 'ok')::int                AS ok,
       count(*) FILTER (WHERE outcome IN ('http_error', 'network_error', 'halted'))::int AS errors,
       count(*) FILTER (WHERE outcome = 'reserved')::int          AS unfinished,
       min(occurred_at)                                           AS first_at,
       max(occurred_at)                                           AS last_at
  FROM search_usage
 GROUP BY provider, usage_month;

COMMENT ON TABLE search_usage IS
  'Growth v2: każde zapytanie do płatnej wyszukiwarki (rezerwacja przed wysłaniem). Bez klucza i bez treści odpowiedzi.';
