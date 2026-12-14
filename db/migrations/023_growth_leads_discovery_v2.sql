-- LINKARO Growth v2: trwały zapis Lead Intelligence i przebiegów Discovery v2 (ADDYTYWNA, IDEMPOTENTNA).
-- WSTRZYMANA w migration-policy.ts – NIE stosować bez zgody właściciela.
-- Stosowanie ręczne (po kopii zapasowej): psql -1 -v ON_ERROR_STOP=1 -f 023_growth_leads_discovery_v2.sql

-- Ocena leada na tożsamość firmy (klucz z rejestru: ch:<numer> albo src:<źródło>:<id>). Każda ocena wymaga decyzji człowieka.
CREATE TABLE IF NOT EXISTS lead_assessments (
    id                             bigserial PRIMARY KEY,
    identity_key                   text NOT NULL UNIQUE CHECK (length(identity_key) BETWEEN 3 AND 300),
    company_id                     uuid REFERENCES companies (id) ON DELETE SET NULL,
    candidate_id                   uuid REFERENCES discovery_candidates (id) ON DELETE SET NULL,
    display_name                   text,
    ch_number                      text,
    website                        text,
    facebook                       text,
    presence_class                 text CHECK (presence_class IS NULL OR presence_class IN ('website_facebook', 'website_only', 'facebook_only', 'none')),
    potential_tidyrow_website_lead boolean NOT NULL DEFAULT false,
    tidyrow_lead_score             integer NOT NULL CHECK (tidyrow_lead_score BETWEEN 0 AND 100),
    lead_reasons                   text[] NOT NULL DEFAULT '{}',
    recommended_service            text NOT NULL,
    recommended_package            text NOT NULL CHECK (recommended_package IN ('protect', 'optimise', 'growth', 'rebuild', 'rescue')),
    estimated_price_from           integer NOT NULL CHECK (estimated_price_from >= 0),
    human_approval_required        boolean NOT NULL DEFAULT true CHECK (human_approval_required),
    basis                          text NOT NULL CHECK (basis IN ('presence_only', 'homepage_signals')),
    website_health                 integer CHECK (website_health IS NULL OR website_health BETWEEN 0 AND 100),
    sources                        text[] NOT NULL DEFAULT '{}',
    discovery_run_id               bigint,
    approval_status                text NOT NULL DEFAULT 'pending' CHECK (approval_status IN ('pending', 'approved', 'rejected')),
    decided_by                     text,
    decided_at                     timestamptz,
    assessed_at                    timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT lead_assessments_decision CHECK (approval_status = 'pending' OR (decided_by IS NOT NULL AND decided_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS lead_assessments_queue ON lead_assessments (approval_status, tidyrow_lead_score DESC);

-- Przebiegi Discovery v2: specyfikacja, punkt kontrolny (wznowienie), powód zatrzymania. Najwyżej jeden aktywny.
CREATE TABLE IF NOT EXISTS discovery_v2_runs (
    id            bigserial PRIMARY KEY,
    spec          jsonb NOT NULL,
    status        text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'stopped', 'failed')),
    checkpoint    jsonb,
    stop_reason   text,
    stages        jsonb,
    created_by    text NOT NULL,
    error         text,
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS discovery_v2_runs_one_active ON discovery_v2_runs ((true)) WHERE status IN ('queued', 'running');

COMMENT ON TABLE lead_assessments IS 'Growth v2: kolejka leadów do akceptacji człowieka; bez outreach.';
