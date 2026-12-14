-- 026: COMPANY ≠ EMAIL (opcja A). vornvex może istnieć bez adresu e-mail; e-mail jest kanałem kontaktu.
-- NULL = brak adresu. Pusty ciąg lub same białe znaki są niedozwolone.
-- Nie zmienia żadnych danych i nie rusza companies_awaiting_contact. Stosowana ręcznie (HELD).

BEGIN;

ALTER TABLE companies DROP CONSTRAINT companies_email_required;

ALTER TABLE companies
  ADD CONSTRAINT companies_email_not_blank CHECK (email IS NULL OR btrim(email) <> '');

-- Automatyczne potwierdzenie z migracji 014 dotyczy adresu e-mail: vornvex bez adresu nie może dostać 'verified',
-- bo adres dopisany później od razu kwalifikowałby ją do wysyłki bez przeglądu.
CREATE OR REPLACE FUNCTION companies_confirm_on_insert() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.email IS NULL THEN
    RETURN NEW;
  END IF;
  IF NEW.status = 'pending' THEN
    NEW.status := 'approved';
  END IF;
  IF NEW.verification_status IS NULL OR NEW.verification_status = 'needs_review' THEN
    NEW.verification_status := 'verified';
  END IF;
  RETURN NEW;
END;
$$;

COMMIT;
