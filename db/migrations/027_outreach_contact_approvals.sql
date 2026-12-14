-- LINKARO: migracja 027 (ADDYTYWNA). Zgoda człowieka na pierwszy kontakt z konkretną firmą i adresem.
-- AUTO MODE pisze tylko do firm z taką zgodą. Sama tabela niczego nie wysyła.
CREATE TABLE IF NOT EXISTS outreach_contact_approvals (
    company_id    uuid PRIMARY KEY REFERENCES companies (id) ON DELETE CASCADE,
    email_norm    text NOT NULL CHECK (email_norm = lower(email_norm) AND email_norm <> ''),
    approved_by   text NOT NULL,
    approved_at   timestamptz NOT NULL DEFAULT now(),
    decision      text NOT NULL DEFAULT 'approved' CHECK (decision IN ('approved', 'deferred'))
);
