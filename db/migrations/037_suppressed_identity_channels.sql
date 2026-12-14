-- Tożsamość NIE KONTAKTOWAĆ: domena z e-maila i adres Facebooka, żeby kanały (CSV, zmiana e-maila, Facebook) nie omijały blokady.
ALTER TABLE suppressed_identities ADD COLUMN IF NOT EXISTS email_domain text;
ALTER TABLE suppressed_identities ADD COLUMN IF NOT EXISTS facebook_url text;

CREATE OR REPLACE FUNCTION identity_facebook(u text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN u IS NULL OR btrim(u) = '' THEN NULL
    ELSE rtrim(regexp_replace(regexp_replace(lower(btrim(u)), '^(https?://)?(www\.|m\.)?facebook\.com/', ''), '[?#].*$', ''), '/')
  END
$$;

UPDATE suppressed_identities si
   SET email_domain = identity_domain(NULLIF(split_part(c.email, '@', 2), '')),
       facebook_url = identity_facebook(c.facebook_url)
  FROM companies c
 WHERE c.id = si.company_id;
