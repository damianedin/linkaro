-- Wiadomości e-mail do firm: podgląd i ręczna akceptacja. Ta migracja NIE wysyła wiadomości i nie zmienia danych firm.
CREATE TABLE IF NOT EXISTS outreach_messages (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id      uuid NOT NULL REFERENCES companies(id),
  recipient_email text NOT NULL,
  sender_name     text NOT NULL,
  sender_address  text NOT NULL,
  reply_to        text NOT NULL,
  subject         text NOT NULL,
  html_body       text NOT NULL,
  text_body       text NOT NULL,
  status          text NOT NULL DEFAULT 'pending_review'
                  CHECK (status IN ('pending_review', 'approved')),
  eligibility     jsonb NOT NULL DEFAULT '{}'::jsonb,
  approved_by     text,
  approved_at     timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'approved') = (approved_by IS NOT NULL AND approved_at IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS outreach_messages_company_idx ON outreach_messages (company_id);
CREATE INDEX IF NOT EXISTS outreach_messages_status_idx ON outreach_messages (status, created_at);
