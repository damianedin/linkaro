-- LINKARO Growth Engine v2: migracja 020 (ADDYTYWNA, IDEMPOTENTNA). Wstrzymana w migration-policy.ts.
-- Wspólny rejestr tożsamości firmy: jedna tożsamość = wiele kluczy (numer CH, domena, URL, companies.id,
-- discovery_candidates.id, firm_id w Tidyrow, w przyszłości Facebook Page ID).
-- Klucz (typ, wartość) należy do dokładnie jednej tożsamości. Konflikt kluczy NIE scala automatycznie:
-- powstaje propozycja w identity_merge_proposals, którą zatwierdza człowiek.
-- Stosowanie ręczne (po kopii zapasowej): psql -1 -v ON_ERROR_STOP=1 -f 020_identity_registry.sql

CREATE TABLE IF NOT EXISTS company_identities (
    id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    primary_company_id  uuid REFERENCES companies (id) ON DELETE SET NULL,
    display_name        text,
    created_at          timestamptz NOT NULL DEFAULT now(),
    updated_at          timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS company_identity_keys (
    id           bigserial PRIMARY KEY,
    identity_id  uuid NOT NULL REFERENCES company_identities (id) ON DELETE CASCADE,
    key_type     text NOT NULL CHECK (key_type IN ('ch_number', 'domain', 'url', 'linkaro_company_id',
                                                   'discovery_candidate_id', 'tidyrow_firm_id', 'facebook_page_id')),
    key_value    text NOT NULL CHECK (length(key_value) BETWEEN 1 AND 2000),
    source       text NOT NULL,
    created_at   timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT company_identity_keys_unique UNIQUE (key_type, key_value)
);

CREATE INDEX IF NOT EXISTS company_identity_keys_identity_idx ON company_identity_keys (identity_id);

CREATE TABLE IF NOT EXISTS identity_merge_proposals (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    identity_low  uuid NOT NULL REFERENCES company_identities (id) ON DELETE CASCADE,
    identity_high uuid NOT NULL REFERENCES company_identities (id) ON DELETE CASCADE,
    reason        text NOT NULL,
    evidence      jsonb NOT NULL DEFAULT '{}'::jsonb,
    status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
    decided_at    timestamptz,
    decided_by    text,
    created_at    timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT identity_merge_proposals_order CHECK (identity_low < identity_high),
    CONSTRAINT identity_merge_proposals_unique UNIQUE (identity_low, identity_high, reason)
);

COMMENT ON TABLE company_identities IS 'Growth v2: tożsamość firmy łącząca rekordy LINKARO, kandydatów i Tidyrow.';
COMMENT ON TABLE identity_merge_proposals IS 'Growth v2: propozycje scalenia tożsamości; scalenie wyłącznie po decyzji człowieka.';
