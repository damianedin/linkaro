-- LINKARO: migracja 013. W bazie firm (`companies`) są wyłącznie firmy z adresem e-mail.
-- Firmy bez e-maila czekają w `companies_awaiting_contact` (kolejka), skąd automat przenosi je po znalezieniu
-- potwierdzonego adresu. Migracja nie zmienia ani nie usuwa danych; przerywa się, jeśli w `companies`
-- jest choć jedna vornvex bez e-maila.
BEGIN;

DO $$
DECLARE
  missing int;
BEGIN
  SELECT count(*) INTO missing FROM companies WHERE email IS NULL OR btrim(email) = '';
  IF missing > 0 THEN
    RAISE EXCEPTION 'Migracja 013: % firm w companies nie ma e-maila; najpierw przenieś je do kolejki', missing;
  END IF;
END
$$;

ALTER TABLE companies
  ADD CONSTRAINT companies_email_required CHECK (email IS NOT NULL AND btrim(email) <> '');

ALTER TABLE companies_awaiting_contact
  DROP CONSTRAINT companies_awaiting_contact_reason_check,
  ADD CONSTRAINT companies_awaiting_contact_reason_check
    CHECK (moved_reason IN ('no_email_companies_house', 'no_email_manual'));

-- Kolejka jest przeszukiwana cyklicznie: indeks pod pobieranie firm, których termin próby minął.
CREATE INDEX IF NOT EXISTS companies_awaiting_contact_enrichment_idx
  ON companies_awaiting_contact (enrichment_next_at) WHERE enrichment_status = 'pending';

COMMENT ON CONSTRAINT companies_email_required ON companies IS
  'W bazie firm tylko firmy z e-mailem; firmy bez e-maila trafiają do companies_awaiting_contact.';

COMMIT;
