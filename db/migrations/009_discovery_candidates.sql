-- LINKARO MVP: migracja 009 (ADDYTYWNA). Poczekalnia kandydatów z discovery.
-- Firmy z Companies House trafiają najpierw tutaj, a do companies dopiero po potwierdzeniu oficjalnej strony
-- i publicznego e-maila (promocja w kodzie). Nie zmienia danych ani istniejących wierszy (158 rekordów).
-- Jedyna zmiana istniejącej tabeli to indeks na companies(upper(company_number)): brak zmian danych, krótka blokada
-- tabeli o rozmiarze 158 wierszy podczas CREATE INDEX.

CREATE TABLE discovery_candidates (
    id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    job_id              uuid REFERENCES discovery_jobs (id) ON DELETE SET NULL,
    source_code         text NOT NULL REFERENCES sources (code) ON DELETE RESTRICT,
    source_ref          text NOT NULL CHECK (length(source_ref) BETWEEN 1 AND 100),
    name                text NOT NULL CHECK (length(name) BETWEEN 1 AND 300),
    name_norm           text NOT NULL,
    company_number      text CHECK (company_number IS NULL OR company_number ~ '^[A-Z0-9]{6,8}$'),
    postcode            text,
    postcode_outward    text,
    city                text,
    sic_codes           text[],
    source_url          text,
    retrieved_at        timestamptz NOT NULL,
    status              text NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'promoted', 'no_site', 'unconfirmed_site', 'no_email',
                                          'duplicate', 'not_needed', 'failed')),
    enrichment_attempts integer NOT NULL DEFAULT 0 CHECK (enrichment_attempts >= 0),
    enrichment_next_at  timestamptz NOT NULL DEFAULT now(),
    last_error          text,
    promoted_company_id uuid REFERENCES companies (id) ON DELETE SET NULL,
    created_at          timestamptz NOT NULL DEFAULT now(),
    updated_at          timestamptz NOT NULL DEFAULT now(),
    UNIQUE (source_code, source_ref)
);

CREATE INDEX discovery_candidates_queue_idx ON discovery_candidates (enrichment_next_at) WHERE status = 'pending';
CREATE INDEX discovery_candidates_job_idx ON discovery_candidates (job_id, status);
CREATE INDEX companies_company_number_upper_idx ON companies (upper(company_number));
