-- LINKARO MVP: migracja 005 (ADDYTYWNA). Wyszukiwanie oficjalnej strony WWW i publicznych adresów e-mail.
-- Nic nie wysyła wiadomości. Nic nie ustawia verification_status = 'verified' (to decyzja człowieka).
-- Istniejące wartości companies.website / email / domain nigdy nie są nadpisywane; konflikty trafiają do historii.

ALTER TABLE companies
    ADD COLUMN website_status        text NOT NULL DEFAULT 'unknown'
        CHECK (website_status IN ('unknown', 'probable', 'confirmed', 'not_found', 'conflict')),
    ADD COLUMN website_source_url    text,
    ADD COLUMN website_retrieved_at  timestamptz,
    ADD COLUMN email_source_url      text,
    ADD COLUMN email_retrieved_at    timestamptz,
    -- Stan kolejki wzbogacania: pending (czeka), done (zakończone), failed (wyczerpano próby), skipped (poza zakresem).
    ADD COLUMN enrichment_status     text NOT NULL DEFAULT 'pending'
        CHECK (enrichment_status IN ('pending', 'done', 'failed', 'skipped')),
    ADD COLUMN enrichment_attempts   integer NOT NULL DEFAULT 0 CHECK (enrichment_attempts >= 0),
    ADD COLUMN enrichment_next_at    timestamptz NOT NULL DEFAULT now(),
    ADD COLUMN enrichment_last_error text;

-- Zakres wzbogacania: tylko Companies House. Fixture i legacy_base nie wchodzą do kolejki.
UPDATE companies SET enrichment_status = 'skipped' WHERE source_code <> 'companies_house';

CREATE INDEX companies_enrichment_queue_idx ON companies (enrichment_next_at)
    WHERE enrichment_status = 'pending';

-- Kandydaci na oficjalną stronę WWW wraz z dowodem (adres, na którym znaleziono numer rejestrowy / nazwę / kod pocztowy).
CREATE TABLE company_websites (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id      uuid NOT NULL REFERENCES companies (id) ON DELETE RESTRICT,
    url             text NOT NULL CHECK (length(url) BETWEEN 8 AND 2000),
    domain          text NOT NULL,
    method          text NOT NULL CHECK (method IN ('domain_guess', 'search_provider')),
    confirmation    text NOT NULL CHECK (confirmation IN ('confirmed', 'probable')),
    evidence        jsonb NOT NULL DEFAULT '{}'::jsonb,
    retrieved_at    timestamptz NOT NULL,
    created_at      timestamptz NOT NULL DEFAULT now(),
    UNIQUE (company_id, domain)
);

-- Każdy adres e-mail znaleziony na stronie firmy z jej źródłem i wynikiem weryfikacji.
CREATE TABLE company_emails (
    id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id        uuid NOT NULL REFERENCES companies (id) ON DELETE RESTRICT,
    email             text NOT NULL CHECK (email = lower(email) AND length(email) BETWEEN 3 AND 254),
    source_page_url   text NOT NULL,
    retrieved_at      timestamptz NOT NULL,
    kind              text NOT NULL CHECK (kind IN ('general', 'personal')),
    syntax_ok         boolean NOT NULL,
    mx_status         text NOT NULL CHECK (mx_status IN ('ok', 'missing', 'unknown')),
    domain_match      text NOT NULL CHECK (domain_match IN ('site_domain')),
    match_level       text NOT NULL CHECK (match_level IN ('strong', 'medium')),
    review_status     text NOT NULL DEFAULT 'needs_review'
                      CHECK (review_status IN ('needs_review', 'accepted', 'rejected')),
    created_at        timestamptz NOT NULL DEFAULT now(),
    UNIQUE (company_id, email, source_page_url)
);

CREATE INDEX company_emails_company_idx ON company_emails (company_id);

-- Historia zmian pól kontaktowych: ustawienie pustego pola albo konflikt z istniejącą wartością.
CREATE TABLE company_contact_history (
    id              bigserial PRIMARY KEY,
    company_id      uuid NOT NULL REFERENCES companies (id) ON DELETE RESTRICT,
    field           text NOT NULL CHECK (field IN ('website', 'email', 'domain')),
    action          text NOT NULL CHECK (action IN ('set', 'conflict')),
    old_value       text,
    new_value       text,
    source_url      text,
    retrieved_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX company_contact_history_company_idx ON company_contact_history (company_id, retrieved_at DESC);
