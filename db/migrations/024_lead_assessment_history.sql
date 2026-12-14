-- LINKARO Growth v2: historia Lead Intelligence (przed audytem → audyt → po audycie). ADDYTYWNA, IDEMPOTENTNA.
-- WSTRZYMANA w migration-policy.ts – NIE stosować bez zgody właściciela. Wymaga 023 (lead_assessments).
-- Stosowanie ręczne (po kopii zapasowej): psql -1 -v ON_ERROR_STOP=1 -f 024_lead_assessment_history.sql
--
-- Zasady:
--  * lead_assessments NIE jest nadpisywana: ocena sprzed audytu zostaje w niej bez zmian (i jako wpis 'pre_audit' tutaj),
--  * każdy wpis jest tylko dopisywany (brak UPDATE/DELETE w kodzie; wyzwalacz blokuje zmiany),
--  * wpis 'post_audit' zawsze wskazuje konkretny, kompletny audyt Tidyrow (firm_id + audit_id) i źródło ceny,
--  * ten sam audyt nie tworzy drugiego wpisu (idempotencja).

CREATE TABLE IF NOT EXISTS lead_assessment_history (
    id                     bigserial PRIMARY KEY,
    lead_assessment_id     bigint NOT NULL REFERENCES lead_assessments (id) ON DELETE CASCADE,
    identity_key           text NOT NULL,
    phase                  text NOT NULL CHECK (phase IN ('pre_audit', 'post_audit')),
    tidyrow_lead_score     integer NOT NULL CHECK (tidyrow_lead_score BETWEEN 0 AND 100),
    lead_reasons           text[] NOT NULL DEFAULT '{}',
    recommended_service    text,
    recommended_package    text NOT NULL CHECK (recommended_package IN ('protect', 'optimise', 'growth', 'rebuild', 'rescue')),
    price_from_gbp         integer NOT NULL CHECK (price_from_gbp >= 0),
    -- 'lead_intelligence_pre_audit' albo 'pricing_engine' (cena z audytu).
    price_source           text NOT NULL CHECK (price_source IN ('lead_intelligence_pre_audit', 'pricing_engine')),
    source                 text NOT NULL,
    audit_firm_id          text,
    audit_id               integer,
    audit_score            integer CHECK (audit_score IS NULL OR audit_score BETWEEN 0 AND 100),
    audit_date             timestamptz,
    recorded_by            text NOT NULL,
    recorded_at            timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT lead_assessment_history_audit CHECK (
      (phase = 'pre_audit' AND audit_id IS NULL AND price_source = 'lead_intelligence_pre_audit')
      OR (phase = 'post_audit' AND audit_id IS NOT NULL AND audit_firm_id IS NOT NULL AND price_source = 'pricing_engine')
    )
);
CREATE UNIQUE INDEX IF NOT EXISTS lead_assessment_history_pre ON lead_assessment_history (lead_assessment_id) WHERE phase = 'pre_audit';
CREATE UNIQUE INDEX IF NOT EXISTS lead_assessment_history_post ON lead_assessment_history (lead_assessment_id, audit_firm_id, audit_id) WHERE phase = 'post_audit';
CREATE INDEX IF NOT EXISTS lead_assessment_history_key ON lead_assessment_history (identity_key, recorded_at);

-- Historia tylko do dopisywania.
CREATE OR REPLACE FUNCTION lead_assessment_history_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'lead_assessment_history is append-only';
END $$;
DROP TRIGGER IF EXISTS lead_assessment_history_no_update ON lead_assessment_history;
CREATE TRIGGER lead_assessment_history_no_update BEFORE UPDATE ON lead_assessment_history
  FOR EACH ROW EXECUTE FUNCTION lead_assessment_history_append_only();

-- Zachowanie obecnych ocen jako 'pre_audit' (bez zmiany lead_assessments).
INSERT INTO lead_assessment_history (lead_assessment_id, identity_key, phase, tidyrow_lead_score, lead_reasons, recommended_service,
                                     recommended_package, price_from_gbp, price_source, source, recorded_by, recorded_at)
SELECT id, identity_key, 'pre_audit', tidyrow_lead_score, lead_reasons, recommended_service, recommended_package, estimated_price_from,
       'lead_intelligence_pre_audit', 'lead_assessments (' || basis || ')', 'migration 024', assessed_at
  FROM lead_assessments
ON CONFLICT DO NOTHING;
