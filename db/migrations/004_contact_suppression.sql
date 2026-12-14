-- LINKARO MVP: migracja 004 (ADDYTYWNA). Wykluczenia kontaktów: wypis, blokada ręczna, lista wykluczeń.
-- Nic tu nie wysyła wiadomości. Sprawdzenie kontaktowalności wykonuje kod przed każdą przyszłą wysyłką.

ALTER TABLE companies
    ADD COLUMN contact_hold        boolean NOT NULL DEFAULT false,
    ADD COLUMN unsubscribe_token   uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE;

CREATE TABLE contact_suppressions (
    email_norm   text PRIMARY KEY CHECK (email_norm = lower(email_norm) AND email_norm <> ''),
    company_id   uuid REFERENCES companies (id),
    reason       text NOT NULL CHECK (reason IN ('unsubscribed', 'manual_hold', 'bounce', 'complaint')),
    created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX contact_suppressions_company_idx ON contact_suppressions (company_id);
