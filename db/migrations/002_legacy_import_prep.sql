-- LINKARO MVP: migracja 002 (ADDYTYWNA). Nie zmienia ani nie usuwa istniejących wierszy.
-- Nowe kolumny są NULL-owalne; wartości bez potwierdzenia pozostają NULL.
-- Import 76 rekordów legacy_base wykonuje osobny skrypt (api/src/import-legacy.ts), nie ta migracja.

ALTER TABLE companies
    ADD COLUMN email_raw            text,
    ADD COLUMN phone                text,
    ADD COLUMN country_code         char(2)
        CHECK (country_code IS NULL OR country_code ~ '^[A-Z]{2}$'),
    ADD COLUMN industry_code        text,
    ADD COLUMN verification_status  text
        CHECK (verification_status IS NULL OR verification_status IN ('needs_review', 'verified', 'rejected'));

-- Słownik branż zostaje pusty do czasu zatwierdzenia listy przez właściciela.
CREATE TABLE industries (
    code        text PRIMARY KEY CHECK (code ~ '^[a-z0-9_]{2,50}$'),
    label       text NOT NULL,
    active      boolean NOT NULL DEFAULT true,
    created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE industry_sic_codes (
    industry_code     text    NOT NULL REFERENCES industries (code) ON DELETE RESTRICT,
    sic_code          char(5) NOT NULL CHECK (sic_code ~ '^[0-9]{5}$'),
    verified_against  text    NOT NULL,
    verified_on       date    NOT NULL,
    PRIMARY KEY (industry_code, sic_code)
);

ALTER TABLE companies
    ADD CONSTRAINT companies_industry_fk
    FOREIGN KEY (industry_code) REFERENCES industries (code) ON DELETE RESTRICT;

CREATE INDEX companies_industry_idx ON companies (industry_code);
