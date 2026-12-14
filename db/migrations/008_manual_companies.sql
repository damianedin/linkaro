-- LINKARO MVP: migracja 008 (ADDYTYWNA). Ręczne dodawanie firm przez panel administratora.
-- Nie zmienia istniejących wierszy (76 rekordów legacy i dane fixture pozostają bez zmian).
-- Ręcznie podana strona i e-mail nie są potwierdzane: website_status pozostaje 'unknown',
-- a e-mail dostaje verification_status 'needs_review'. Nic nie wysyła wiadomości.

INSERT INTO sources (code, label) VALUES
    ('manual', 'Dodane ręcznie (panel administracyjny)')
ON CONFLICT (code) DO NOTHING;

ALTER TABLE companies
    ADD COLUMN notes          text CHECK (notes IS NULL OR length(notes) BETWEEN 1 AND 2000),
    ADD COLUMN industry_label text CHECK (industry_label IS NULL OR length(industry_label) BETWEEN 1 AND 100);
