-- Automatyzacja wysyłki: skrzynka przychodząca, jedno przypomnienie i rejestracje na linkaro.co.uk.
-- Migracja tylko dodaje tabele; nie zmienia ani nie usuwa istniejących danych.

-- Wiadomości z info@linkaro.co.uk, które dotyczą naszej wysyłki. Pozostała poczta nie jest zapisywana.
CREATE TABLE inbox_messages (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id  text NOT NULL UNIQUE CHECK (length(message_id) BETWEEN 1 AND 300),
  company_id  uuid REFERENCES companies(id) ON DELETE RESTRICT,
  kind        text NOT NULL CHECK (kind IN ('reply', 'unsubscribe', 'bounce', 'auto_reply', 'unmatched_unsubscribe')),
  from_email  text NOT NULL CHECK (length(from_email) <= 320),
  subject     text NOT NULL DEFAULT '' CHECK (length(subject) <= 300),
  snippet     text NOT NULL DEFAULT '' CHECK (length(snippet) <= 600),
  received_at timestamptz NOT NULL DEFAULT now(),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX inbox_messages_company_idx ON inbox_messages (company_id, received_at DESC);
CREATE INDEX inbox_messages_created_idx ON inbox_messages (created_at DESC);

-- Przypomnienie po zaproszeniu: najwyżej jedno udane (lub trwające) na firmę.
CREATE TABLE outreach_followups (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id      uuid NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  recipient_email text NOT NULL,
  status          text NOT NULL DEFAULT 'sending' CHECK (status IN ('sending', 'sent', 'failed')),
  message_id      text,
  error           text CHECK (error IS NULL OR length(error) <= 500),
  created_at      timestamptz NOT NULL DEFAULT now(),
  sent_at         timestamptz,
  CHECK ((status = 'sent') = (sent_at IS NOT NULL))
);
CREATE UNIQUE INDEX outreach_followups_company_active_uniq ON outreach_followups (company_id) WHERE status IN ('sending', 'sent');

-- Firmy, które zarejestrowały się na stronie: nie dostają więcej zaproszeń.
CREATE TABLE company_registrations (
  company_id  uuid PRIMARY KEY REFERENCES companies(id) ON DELETE RESTRICT,
  matched_by  text NOT NULL CHECK (matched_by IN ('email', 'domain', 'manual')),
  detected_at timestamptz NOT NULL DEFAULT now()
);
