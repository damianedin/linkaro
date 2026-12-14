-- LINKARO: migracja 028. Zgoda i Communication Review dotyczą konkretnej treści, marki i kanału.
-- Historia jest tylko dopisywana (bez UPDATE). Historycznych wysyłek nie przepisuje: ich content_hash zostaje NULL.
CREATE TABLE IF NOT EXISTS outreach_message_reviews (
    id            bigserial PRIMARY KEY,
    brand         text NOT NULL DEFAULT 'LINKARO' CHECK (brand = 'LINKARO'),
    message_type  text NOT NULL CHECK (message_type IN ('invitation', 'followup')),
    channel       text NOT NULL DEFAULT 'EMAIL' CHECK (channel = 'EMAIL'),
    content_hash  text NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
    message_ref   text NOT NULL,
    subject       text NOT NULL,
    body_text     text NOT NULL,
    result        text NOT NULL CHECK (result IN ('PASS', 'NEEDS_REVISION')),
    notes         text,
    reviewed_by   text NOT NULL,
    reviewed_at   timestamptz NOT NULL DEFAULT now()
);

-- Tabela z 027 jest pusta; od teraz każda decyzja to nowy wiersz z dokładną wersją treści.
ALTER TABLE outreach_contact_approvals DROP CONSTRAINT outreach_contact_approvals_pkey;
ALTER TABLE outreach_contact_approvals DROP CONSTRAINT outreach_contact_approvals_decision_check;
ALTER TABLE outreach_contact_approvals
    ADD COLUMN id             bigserial PRIMARY KEY,
    ADD COLUMN brand          text NOT NULL DEFAULT 'LINKARO' CHECK (brand = 'LINKARO'),
    ADD COLUMN channel        text NOT NULL DEFAULT 'EMAIL' CHECK (channel = 'EMAIL'),
    ADD COLUMN message_type   text CHECK (message_type IN ('invitation', 'followup')),
    ADD COLUMN message_ref    text,
    ADD COLUMN content_hash   text CHECK (content_hash ~ '^[0-9a-f]{64}$'),
    ADD COLUMN recipient_name text,
    ADD CONSTRAINT outreach_contact_approvals_decision_check CHECK (decision IN ('approved', 'deferred', 'revoked'));
-- Wiersze zapisane przez 027 nie znają treści: zerowy odcisk nigdy nie pasuje, więc niczego nie autoryzują.
UPDATE outreach_contact_approvals a
   SET message_type = 'invitation', message_ref = 'legacy-027', content_hash = repeat('0', 64), recipient_name = c.name
  FROM companies c WHERE c.id = a.company_id;
ALTER TABLE outreach_contact_approvals
    ALTER COLUMN message_type SET NOT NULL,
    ALTER COLUMN message_ref SET NOT NULL,
    ALTER COLUMN content_hash SET NOT NULL,
    ALTER COLUMN recipient_name SET NOT NULL;
CREATE INDEX outreach_contact_approvals_latest_idx ON outreach_contact_approvals (company_id, message_type, id DESC);

CREATE OR REPLACE FUNCTION outreach_approval_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Tabela % jest tylko do dopisywania (operacja %)', TG_TABLE_NAME, TG_OP;
END
$$;
CREATE TRIGGER outreach_contact_approvals_no_update BEFORE UPDATE ON outreach_contact_approvals
  FOR EACH ROW EXECUTE FUNCTION outreach_approval_immutable();
CREATE TRIGGER outreach_message_reviews_no_update BEFORE UPDATE OR DELETE ON outreach_message_reviews
  FOR EACH ROW EXECUTE FUNCTION outreach_approval_immutable();

-- Co dokładnie wysłano i z czym powiązane jest przypomnienie.
ALTER TABLE outreach_sends ADD COLUMN content_hash text;
ALTER TABLE outreach_followups
    ADD COLUMN content_hash  text,
    ADD COLUMN invitation_id uuid REFERENCES outreach_sends (id) ON DELETE SET NULL;
