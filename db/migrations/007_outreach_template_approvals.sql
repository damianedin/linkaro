-- Jednorazowa akceptacja uniwersalnego szablonu LINKARO. Ta migracja NIE wysyła wiadomości.
-- Akceptacja jest ważna tylko dla odcisku palca (template_hash) tej samej treści szablonu.
CREATE TABLE IF NOT EXISTS outreach_template_approvals (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  template_hash   text NOT NULL CHECK (template_hash ~ '^[0-9a-f]{64}$'),
  subject         text NOT NULL,
  sender_name     text NOT NULL,
  sender_email    text NOT NULL,
  reply_to        text NOT NULL,
  approved_by     text NOT NULL,
  approved_at     timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS outreach_template_approvals_hash_idx ON outreach_template_approvals (template_hash, approved_at DESC);
