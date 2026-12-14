-- LINKARO: ręczne poprawki danych firmy z Company 360 (human override + audit trail). ADDYTYWNA, IDEMPOTENTNA.
-- WSTRZYMANA w migration-policy.ts – NIE stosować bez zgody właściciela.
-- Stosowanie ręczne (po kopii zapasowej): psql -1 -v ON_ERROR_STOP=1 -f 025_company_manual_edits.sql
--
-- Zasady:
--  * LINKARO pozostaje jedynym źródłem danych firmy: poprawka zmienia companies, a ten dziennik zapisuje kto, co, kiedy i skąd;
--  * dziennik jest tylko dopisywany (wyzwalacz blokuje UPDATE/DELETE) i nie ma klucza obcego, żeby przetrwał ewentualne usunięcie firmy;
--  * pole z ręczną poprawką jest chronione: enrichment go nie nadpisuje (patrz manual-edit.ts → respectManualOverrides);
--  * 'verify' = weryfikacja przez człowieka z opisem dowodu; sama edycja nigdy nie potwierdza strony WWW.

ALTER TABLE companies ADD COLUMN IF NOT EXISTS trading_name text
  CHECK (trading_name IS NULL OR length(trading_name) BETWEEN 1 AND 200);
ALTER TABLE companies ADD COLUMN IF NOT EXISTS address_line text
  CHECK (address_line IS NULL OR length(address_line) BETWEEN 1 AND 300);
ALTER TABLE companies ADD COLUMN IF NOT EXISTS instagram_url text
  CHECK (instagram_url IS NULL OR (length(instagram_url) <= 300 AND instagram_url LIKE 'https://www.instagram.com/%'));
ALTER TABLE companies ADD COLUMN IF NOT EXISTS contact_form_url text
  CHECK (contact_form_url IS NULL OR (length(contact_form_url) <= 300 AND contact_form_url ~ '^https?://'));
-- Preferowany kanał wybrany ręcznie (NULL = wyliczany w Company 360). Nie jest zgodą na kontakt.
ALTER TABLE companies ADD COLUMN IF NOT EXISTS preferred_contact text
  CHECK (preferred_contact IS NULL OR preferred_contact IN ('EMAIL', 'PHONE', 'CONTACT_FORM', 'FACEBOOK', 'OTHER'));

CREATE TABLE IF NOT EXISTS company_manual_edits (
    id          bigserial PRIMARY KEY,
    company_id  uuid NOT NULL,
    field       text NOT NULL CHECK (field IN ('name', 'trading_name', 'company_number', 'email', 'phone', 'website', 'facebook_url', 'instagram_url',
                                               'contact_form_url', 'preferred_contact', 'address_line', 'city', 'postcode', 'country_code')),
    kind        text NOT NULL CHECK (kind IN ('edit', 'verify')),
    old_value   text,
    new_value   text,
    evidence    text CHECK (evidence IS NULL OR length(evidence) BETWEEN 10 AND 300),
    source      text NOT NULL DEFAULT 'manual' CHECK (source = 'manual'),
    changed_by  text NOT NULL CHECK (length(btrim(changed_by)) BETWEEN 2 AND 80),
    changed_at  timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT company_manual_edits_verify CHECK (kind = 'edit' OR (evidence IS NOT NULL AND new_value IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS company_manual_edits_company ON company_manual_edits (company_id, field, id);

CREATE OR REPLACE FUNCTION company_manual_edits_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'company_manual_edits is append-only';
END;
$$;
DROP TRIGGER IF EXISTS company_manual_edits_no_change ON company_manual_edits;
CREATE TRIGGER company_manual_edits_no_change BEFORE UPDATE OR DELETE ON company_manual_edits
  FOR EACH ROW EXECUTE FUNCTION company_manual_edits_append_only();
