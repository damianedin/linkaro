-- LINKARO Growth v2 / P6: „Claim your business” (ADDYTYWNA, IDEMPOTENTNA). WSTRZYMANA w migration-policy.ts – NIE stosować bez zgody.
-- Workflow: zgłoszenie → weryfikacja → decyzja człowieka → właściciel uzupełnia dane → rejestr tożsamości → (opcjonalnie) Tidyrow Audit.
-- Kody weryfikacyjne przechowywane wyłącznie jako skrót SHA-256; nigdy jawnie.
-- Stosowanie ręczne (po kopii zapasowej): psql -1 -v ON_ERROR_STOP=1 -f 021_business_claims.sql

CREATE TABLE IF NOT EXISTS business_claims (
    id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id           uuid REFERENCES companies (id) ON DELETE CASCADE,
    candidate_id         uuid REFERENCES discovery_candidates (id) ON DELETE SET NULL,
    claimant_name        text NOT NULL CHECK (length(claimant_name) BETWEEN 2 AND 200),
    claimant_email       text NOT NULL CHECK (claimant_email ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' AND length(claimant_email) <= 320),
    claimant_role        text CHECK (claimant_role IS NULL OR length(claimant_role) <= 120),
    method               text NOT NULL CHECK (method IN ('email_domain', 'companies_house_officer', 'manual_document')),
    status               text NOT NULL DEFAULT 'submitted'
                         CHECK (status IN ('submitted', 'verification_pending', 'verified', 'approved', 'rejected', 'expired', 'withdrawn')),
    code_hash            text CHECK (code_hash IS NULL OR code_hash ~ '^[0-9a-f]{64}$'),
    code_expires_at      timestamptz,
    verify_attempts      integer NOT NULL DEFAULT 0 CHECK (verify_attempts BETWEEN 0 AND 10),
    evidence             jsonb NOT NULL DEFAULT '{}'::jsonb,
    decided_by           text,
    decided_at           timestamptz,
    decision_note        text,
    created_at           timestamptz NOT NULL DEFAULT now(),
    updated_at           timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT business_claims_target CHECK (company_id IS NOT NULL OR candidate_id IS NOT NULL),
    CONSTRAINT business_claims_decision CHECK (status NOT IN ('approved', 'rejected') OR (decided_by IS NOT NULL AND decided_at IS NOT NULL))
);

-- Najwyżej jedno aktywne zgłoszenie na firmę (kolejne czekają na rozstrzygnięcie).
CREATE UNIQUE INDEX IF NOT EXISTS business_claims_one_active
    ON business_claims (company_id) WHERE status IN ('submitted', 'verification_pending', 'verified');
-- To samo dla zgłoszeń dotyczących samego kandydata (company_id NULL nie koliduje w indeksie powyżej).
CREATE UNIQUE INDEX IF NOT EXISTS business_claims_one_active_candidate
    ON business_claims (candidate_id) WHERE company_id IS NULL AND status IN ('submitted', 'verification_pending', 'verified');

-- Zmiany danych proponowane przez właściciela: stosowane dopiero po zatwierdzeniu, z historią.
CREATE TABLE IF NOT EXISTS business_claim_updates (
    id           bigserial PRIMARY KEY,
    claim_id     uuid NOT NULL REFERENCES business_claims (id) ON DELETE CASCADE,
    field        text NOT NULL CHECK (field IN ('website', 'email', 'phone', 'description', 'facebook_url', 'opening_hours')),
    old_value    text,
    new_value    text NOT NULL CHECK (length(new_value) <= 2000),
    status       text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'applied', 'rejected')),
    created_at   timestamptz NOT NULL DEFAULT now(),
    applied_at   timestamptz
);

-- Limity prób (trwałe po restarcie API, wspólne dla wielu instancji). Klucz to skrót SHA-256 (IP nie jest przechowywane jawnie).
CREATE TABLE IF NOT EXISTS claim_rate_events (
    bucket     text NOT NULL CHECK (bucket IN ('submit', 'verify_ip', 'verify_claim')),
    key_hash   text NOT NULL CHECK (key_hash ~ '^[0-9a-f]{64}$'),
    at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS claim_rate_events_lookup ON claim_rate_events (bucket, key_hash, at);

COMMENT ON TABLE business_claims IS 'Growth v2: przejęcie profilu firmy przez właściciela; zatwierdza człowiek.';
