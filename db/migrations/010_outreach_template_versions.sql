-- LINKARO MVP: migracja 010 (ADDYTYWNA). Edytowalny uniwersalny szablon e-maila.
-- Wersje są NIEZMIENNE (tylko dopisywanie). Aktualna wersja to ostatni wiersz w outreach_template_activations,
-- który również jest tylko do dopisywania. Migracja nie zmienia ani nie usuwa żadnych danych.
-- Wymaga migracji 007 (outreach_template_approvals), którą sprawdza poniżej.

DO $$
BEGIN
  IF to_regclass('public.outreach_template_approvals') IS NULL THEN
    RAISE EXCEPTION 'Migracja 010 wymaga wcześniejszego zastosowania migracji 007 (outreach_template_approvals)';
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS outreach_template_versions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  version_no    integer NOT NULL UNIQUE CHECK (version_no > 0),
  subject       text NOT NULL CHECK (char_length(subject) BETWEEN 1 AND 150),
  greeting      text NOT NULL CHECK (char_length(greeting) BETWEEN 1 AND 200),
  intro         text NOT NULL CHECK (char_length(intro) BETWEEN 1 AND 1000),
  benefits_lead text NOT NULL CHECK (char_length(benefits_lead) BETWEEN 1 AND 200),
  benefits      jsonb NOT NULL CHECK (jsonb_typeof(benefits) = 'array' AND jsonb_array_length(benefits) BETWEEN 1 AND 8),
  closing       text NOT NULL CHECK (char_length(closing) BETWEEN 1 AND 500),
  cta_label     text NOT NULL CHECK (char_length(cta_label) BETWEEN 1 AND 60),
  sign_off      text NOT NULL CHECK (char_length(sign_off) BETWEEN 1 AND 200),
  template_hash text NOT NULL CHECK (template_hash ~ '^[0-9a-f]{64}$'),
  created_by    text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS outreach_template_activations (
  id           bigserial PRIMARY KEY,
  version_id   uuid NOT NULL REFERENCES outreach_template_versions (id) ON DELETE RESTRICT,
  activated_by text NOT NULL,
  activated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS outreach_template_activations_version_idx ON outreach_template_activations (version_id);

-- Historia jest niezmienna: UPDATE, DELETE i TRUNCATE są zablokowane na obu tabelach.
CREATE OR REPLACE FUNCTION outreach_template_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Tabela % jest tylko do dopisywania (operacja %)', TG_TABLE_NAME, TG_OP;
END
$$;

CREATE TRIGGER outreach_template_versions_no_update_delete
  BEFORE UPDATE OR DELETE ON outreach_template_versions
  FOR EACH ROW EXECUTE FUNCTION outreach_template_append_only();
CREATE TRIGGER outreach_template_versions_no_truncate
  BEFORE TRUNCATE ON outreach_template_versions
  FOR EACH STATEMENT EXECUTE FUNCTION outreach_template_append_only();

CREATE TRIGGER outreach_template_activations_no_update_delete
  BEFORE UPDATE OR DELETE ON outreach_template_activations
  FOR EACH ROW EXECUTE FUNCTION outreach_template_append_only();
CREATE TRIGGER outreach_template_activations_no_truncate
  BEFORE TRUNCATE ON outreach_template_activations
  FOR EACH STATEMENT EXECUTE FUNCTION outreach_template_append_only();
