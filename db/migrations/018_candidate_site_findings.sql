-- LINKARO Growth Engine v2: migracja 018 (ADDYTYWNA, IDEMPOTENTNA). Wstrzymana w migration-policy.ts.
-- Trwały zapis każdej sprawdzonej strony kandydata lub firmy (URL, domena, źródło, poziom, punkty, dowody),
-- żeby URL nie ginął przy statusach unconfirmed_site / no_email / needs_review.
-- Nowe kolumny w istniejących tabelach są NULLABLE (bez wartości domyślnych zmieniających wiersze):
--   discovery_candidates.address_line   – pierwsza linia adresu siedziby z Companies House (dla przyszłych kandydatów),
--   discovery_candidates.prefilter_*    – wynik filtra wstępnego (proceed / deprioritize / review) i powody,
--   discovery_candidates.presence_class, companies.presence_class – klasa obecności (WWW / Facebook).
-- Stosowanie ręczne (po kopii zapasowej): psql -1 -v ON_ERROR_STOP=1 -f 018_candidate_site_findings.sql
-- Wycofanie: odtworzenie kopii albo DROP TABLE candidate_site_findings + DROP COLUMN (kolumny są puste przed użyciem).

CREATE TABLE IF NOT EXISTS candidate_site_findings (
    id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    candidate_id     uuid REFERENCES discovery_candidates (id) ON DELETE CASCADE,
    company_id       uuid REFERENCES companies (id) ON DELETE CASCADE,
    url              text NOT NULL CHECK (length(url) BETWEEN 8 AND 2000 AND url ~* '^https?://'),
    domain           text NOT NULL CHECK (length(domain) BETWEEN 3 AND 253 AND domain = lower(domain)),
    source           text NOT NULL CHECK (source IN ('known', 'osm', 'brave', 'domain_guess', 'manual', 'future_meta')),
    level            text NOT NULL CHECK (level IN ('confirmed', 'probable', 'review', 'reject')),
    score            integer NOT NULL CHECK (score BETWEEN -100 AND 200),
    evidence         jsonb NOT NULL DEFAULT '{}'::jsonb,
    scorer_version   text NOT NULL,
    found_at         timestamptz NOT NULL DEFAULT now(),
    last_checked_at  timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT candidate_site_findings_owner_check CHECK (candidate_id IS NOT NULL OR company_id IS NOT NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS candidate_site_findings_candidate_domain_uq
    ON candidate_site_findings (candidate_id, domain) WHERE candidate_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS candidate_site_findings_company_domain_uq
    ON candidate_site_findings (company_id, domain) WHERE company_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS candidate_site_findings_domain_idx ON candidate_site_findings (domain);
CREATE INDEX IF NOT EXISTS candidate_site_findings_level_idx ON candidate_site_findings (level, last_checked_at);

COMMENT ON TABLE candidate_site_findings IS
  'Growth v2: każda sprawdzona strona kandydata/firmy z dowodami. Zapis nie zmienia statusu kandydata ani firmy.';

ALTER TABLE discovery_candidates ADD COLUMN IF NOT EXISTS address_line text;
ALTER TABLE discovery_candidates ADD COLUMN IF NOT EXISTS prefilter_status text;
ALTER TABLE discovery_candidates ADD COLUMN IF NOT EXISTS prefilter_reasons jsonb;
ALTER TABLE discovery_candidates ADD COLUMN IF NOT EXISTS prefilter_checked_at timestamptz;
ALTER TABLE discovery_candidates ADD COLUMN IF NOT EXISTS presence_class text;
ALTER TABLE companies ADD COLUMN IF NOT EXISTS presence_class text;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'discovery_candidates_prefilter_status_check') THEN
    ALTER TABLE discovery_candidates ADD CONSTRAINT discovery_candidates_prefilter_status_check
      CHECK (prefilter_status IS NULL OR prefilter_status IN ('proceed', 'deprioritize', 'review'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'discovery_candidates_presence_class_check') THEN
    ALTER TABLE discovery_candidates ADD CONSTRAINT discovery_candidates_presence_class_check
      CHECK (presence_class IS NULL OR presence_class IN ('website_facebook', 'website_only', 'facebook_only', 'none'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'companies_presence_class_check') THEN
    ALTER TABLE companies ADD CONSTRAINT companies_presence_class_check
      CHECK (presence_class IS NULL OR presence_class IN ('website_facebook', 'website_only', 'facebook_only', 'none'));
  END IF;
END $$;
