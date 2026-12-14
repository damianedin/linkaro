-- LINKARO MVP: schemat początkowy.
-- Świadomie uproszczony względem ETAP2 (bez pełnego audytu z łańcuchem skrótów,
-- bez anonimizacji i rejestru usunięć). Te elementy są wymagane przed produkcją.

CREATE TABLE sources (
    code        text PRIMARY KEY CHECK (code ~ '^[a-z0-9_]{2,50}$'),
    label       text NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now()
);

INSERT INTO sources (code, label) VALUES
    ('fixture', 'Dane testowe (syntetyczne, *.example.test)'),
    ('companies_house', 'Companies House (wyłączone do czasu klucza API)');

CREATE TABLE companies (
    id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    source_code       text NOT NULL REFERENCES sources (code) ON DELETE RESTRICT,
    source_ref        text NOT NULL CHECK (length(source_ref) BETWEEN 1 AND 100),
    name              text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
    name_norm         text NOT NULL,
    email             text,
    domain            text,
    website           text,
    postcode          text,
    postcode_outward  text,
    city              text,
    company_number    text,
    status            text NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('pending', 'approved', 'rejected')),
    -- Zgodnie z B6: brak znanej daty pozyskania = NULL i status 'unknown'; data importu nie jest datą pozyskania.
    acquired_at       date,
    acquired_at_status text NOT NULL DEFAULT 'unknown' CHECK (acquired_at_status IN ('known', 'unknown')),
    created_at        timestamptz NOT NULL DEFAULT now(),
    updated_at        timestamptz NOT NULL DEFAULT now(),
    UNIQUE (source_code, source_ref)
);

CREATE INDEX companies_email_idx ON companies (email);
CREATE INDEX companies_domain_idx ON companies (domain);
CREATE INDEX companies_name_norm_idx ON companies (name_norm);
CREATE INDEX companies_status_idx ON companies (status, created_at DESC);

CREATE TABLE duplicate_candidates (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_low   uuid NOT NULL REFERENCES companies (id) ON DELETE RESTRICT,
    company_high  uuid NOT NULL REFERENCES companies (id) ON DELETE RESTRICT,
    rule          text NOT NULL CHECK (rule IN ('email_exact', 'domain_shared', 'name_postcode')),
    confidence    text NOT NULL CHECK (confidence IN ('strong', 'medium', 'weak')),
    status        text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'not_duplicate', 'confirmed')),
    created_at    timestamptz NOT NULL DEFAULT now(),
    decided_at    timestamptz,
    decided_by    text,
    CHECK (company_low < company_high),
    UNIQUE (company_low, company_high, rule)
);

CREATE INDEX duplicate_candidates_status_idx ON duplicate_candidates (status, created_at DESC);

-- Prosty dziennik działań (MVP). Pełny audyt z łańcuchem skrótów jest w ETAP2 §4.5.
CREATE TABLE activity_log (
    id           bigserial PRIMARY KEY,
    occurred_at  timestamptz NOT NULL DEFAULT now(),
    actor        text NOT NULL,
    action       text NOT NULL,
    entity_id    uuid,
    details      jsonb NOT NULL DEFAULT '{}'::jsonb
);
