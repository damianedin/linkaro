-- 012: ochrona przed duplikatami firm po numerze Companies House na poziomie PostgreSQL.
-- 1) Indeks companies_company_number_upper_idx był zwykły (nieunikalny); zamieniamy go na unikalny indeks częściowy.
--    Przed zastosowaniem trzeba potwierdzić brak duplikatów (zapytanie kontrolne w db/ops/check-company-number-duplicates.sql).
-- 2) Numer nie może istnieć jednocześnie w companies i w companies_awaiting_contact. Ponieważ to dwie tabele,
--    unikalny indeks nie wystarczy: wyzwalacz blokuje wstawienie z zachowaniem blokady doradczej (współbieżność).

BEGIN;

DROP INDEX IF EXISTS companies_company_number_upper_idx;

CREATE UNIQUE INDEX companies_company_number_upper_uniq
  ON companies (upper(company_number))
  WHERE company_number IS NOT NULL AND btrim(company_number) <> '';

CREATE OR REPLACE FUNCTION guard_company_number_cross_table() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  other_table text := CASE WHEN TG_TABLE_NAME = 'companies' THEN 'companies_awaiting_contact' ELSE 'companies' END;
  found boolean;
BEGIN
  IF NEW.company_number IS NULL OR btrim(NEW.company_number) = '' THEN
    RETURN NEW;
  END IF;
  -- Ta sama blokada dla obu tabel: dwie równoczesne wstawki o tym samym numerze szeregują się.
  PERFORM pg_advisory_xact_lock(hashtext('company_number:' || upper(NEW.company_number)));
  EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I WHERE upper(company_number) = upper($1) AND id <> $2)', other_table)
    INTO found USING NEW.company_number, NEW.id;
  IF found THEN
    RAISE EXCEPTION 'duplicate_company_number: numer % istnieje już w tabeli %', NEW.company_number, other_table
      USING ERRCODE = 'unique_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER companies_company_number_cross_guard
  BEFORE INSERT OR UPDATE OF company_number ON companies
  FOR EACH ROW EXECUTE FUNCTION guard_company_number_cross_table();

CREATE TRIGGER companies_awaiting_company_number_cross_guard
  BEFORE INSERT OR UPDATE OF company_number ON companies_awaiting_contact
  FOR EACH ROW EXECUTE FUNCTION guard_company_number_cross_table();

COMMIT;
