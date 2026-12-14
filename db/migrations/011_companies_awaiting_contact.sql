-- 011: kolejka firm oczekujących na uzupełnienie e-maila.
-- vornvex bez prawdziwego, zweryfikowanego e-maila nie może zostać w głównej tabeli companies.
-- Ta migracja tworzy wyłącznie strukturę (addytywnie, bez zmiany danych). Samo przeniesienie rekordów
-- to osobna operacja: db/ops/move-no-email-companies.sql, uruchamiana dopiero po zgodzie właściciela.
-- Tabela zachowuje oryginalne ID i wszystkie kolumny firmy; dopisane są tylko pola historii przeniesienia.

BEGIN;

CREATE TABLE companies_awaiting_contact (LIKE companies INCLUDING DEFAULTS INCLUDING CONSTRAINTS INCLUDING INDEXES);

-- Klucz główny (id) jest kopiowany z companies przez INCLUDING INDEXES.
ALTER TABLE companies_awaiting_contact
  ADD COLUMN moved_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN moved_reason text NOT NULL,
  ADD CONSTRAINT companies_awaiting_contact_reason_check CHECK (moved_reason IN ('no_email_companies_house'));

-- Ta sama vornvex nie może trafić do kolejki dwa razy.
CREATE UNIQUE INDEX companies_awaiting_contact_company_number_upper_idx
  ON companies_awaiting_contact (upper(company_number))
  WHERE company_number IS NOT NULL AND btrim(company_number) <> '';

COMMENT ON TABLE companies_awaiting_contact IS
  'Firmy bez zweryfikowanego e-maila, czekające na uzupełnienie lub usunięcie. Nie są częścią głównej tabeli companies.';

COMMIT;
