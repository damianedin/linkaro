-- Strona FB firmy (adres strony na Facebooku do kontaktu przez Messenger).
-- Uzupełniana z importu CSV, ręcznie z karty firmy albo automatycznie, gdy potwierdzona strona WWW firmy linkuje do Facebooka.
-- Kolejka `companies_awaiting_contact` musi mieć te same kolumny co `companies` (przeniesienie kopiuje wszystkie kolumny).
-- Addytywna: istniejące dane bez zmian.

ALTER TABLE companies ADD COLUMN IF NOT EXISTS facebook_url text;
ALTER TABLE companies_awaiting_contact ADD COLUMN IF NOT EXISTS facebook_url text;

ALTER TABLE companies DROP CONSTRAINT IF EXISTS companies_facebook_url_check;
ALTER TABLE companies ADD CONSTRAINT companies_facebook_url_check
  CHECK (facebook_url IS NULL OR (length(facebook_url) <= 300 AND facebook_url LIKE 'https://www.facebook.com/%'));

ALTER TABLE companies_awaiting_contact DROP CONSTRAINT IF EXISTS companies_awaiting_contact_facebook_url_check;
ALTER TABLE companies_awaiting_contact ADD CONSTRAINT companies_awaiting_contact_facebook_url_check
  CHECK (facebook_url IS NULL OR (length(facebook_url) <= 300 AND facebook_url LIKE 'https://www.facebook.com/%'));

COMMENT ON COLUMN companies.facebook_url IS 'Strona FB firmy, kanoniczny adres https://www.facebook.com/…';
