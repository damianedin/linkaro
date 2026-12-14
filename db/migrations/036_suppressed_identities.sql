-- Tożsamość firm objętych NIE KONTAKTOWAĆ (DO_NOT_CONTACT / SUPPRESSION).
-- Przechowuje minimalny rekord identyfikujący, żeby ponowne odkrycie firmy (LINKARO, Discovery, CSV, nowy e-mail, Facebook) nie wróciło jako świeży lead.
-- Migracja tylko dodaje dane i funkcje; niczego nie usuwa ani nie zmienia w contact_suppressions.

-- Domena jako tożsamość firmy; dostawcy poczty ogólnej są pomijani, bo dopasowałyby niezwiązane firmy.
CREATE OR REPLACE FUNCTION identity_domain(d text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN d IS NULL THEN NULL
    WHEN lower(d) IN ('gmail.com', 'googlemail.com', 'hotmail.com', 'hotmail.co.uk', 'outlook.com', 'live.com', 'yahoo.com',
                      'yahoo.co.uk', 'icloud.com', 'me.com', 'aol.com', 'btinternet.com', 'talktalk.net', 'sky.com', 'protonmail.com')
      THEN NULL
    ELSE lower(d)
  END
$$;

CREATE TABLE IF NOT EXISTS suppressed_identities (
  id bigserial PRIMARY KEY,
  company_id uuid NOT NULL UNIQUE,
  reason text NOT NULL CHECK (reason IN ('unsubscribed', 'complaint', 'manual_hold')),
  company_number text,
  domain text,
  name_norm text,
  postcode_outward text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS suppressed_identities_number_idx ON suppressed_identities (company_number) WHERE company_number IS NOT NULL;
CREATE INDEX IF NOT EXISTS suppressed_identities_domain_idx ON suppressed_identities (domain) WHERE domain IS NOT NULL;
CREATE INDEX IF NOT EXISTS suppressed_identities_name_idx ON suppressed_identities (name_norm, postcode_outward) WHERE name_norm IS NOT NULL;

-- Backfill: firmy, które już mają aktywny wypis, skargę lub blokadę ręczną. Bez zmiany ich suppression.
INSERT INTO suppressed_identities (company_id, reason, company_number, domain, name_norm, postcode_outward)
SELECT DISTINCT ON (c.id) c.id, cs.reason, c.company_number, identity_domain(c.domain), c.name_norm, c.postcode_outward
  FROM companies c
  JOIN contact_suppressions cs ON cs.company_id = c.id AND cs.reason IN ('unsubscribed', 'complaint', 'manual_hold')
 ORDER BY c.id, cs.reason
ON CONFLICT (company_id) DO NOTHING;
