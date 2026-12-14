-- Wysyłka zaproszeń: rejestr wysyłek (ochrona przed podwójną wysyłką) i ustawienia AUTO MODE.
-- Decyzja właściciela (2026-12-07): każda vornvex z e-mailem w bazie jest potwierdzona do kontaktu.

-- 1. Rejestr wysyłek. Jedna aktywna wysyłka na firmę: indeks unikalny obejmuje 'sending' i 'sent',
--    więc równoczesne kliknięcia lub AUTO MODE nie wyślą drugiej wiadomości. 'failed' pozwala ponowić.
CREATE TABLE IF NOT EXISTS outreach_sends (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id          uuid NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  recipient_email     text NOT NULL,
  mode                text NOT NULL CHECK (mode IN ('manual', 'auto')),
  status              text NOT NULL DEFAULT 'sending' CHECK (status IN ('sending', 'sent', 'failed')),
  template_version_no integer NOT NULL CHECK (template_version_no >= 1),
  message_id          text,
  error               text CHECK (error IS NULL OR length(error) <= 500),
  created_at          timestamptz NOT NULL DEFAULT now(),
  sent_at             timestamptz,
  CHECK ((status = 'sent') = (sent_at IS NOT NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS outreach_sends_company_active_uniq
  ON outreach_sends (company_id) WHERE status IN ('sending', 'sent');
CREATE INDEX IF NOT EXISTS outreach_sends_sent_at_idx ON outreach_sends (sent_at) WHERE status = 'sent';
CREATE INDEX IF NOT EXISTS outreach_sends_company_idx ON outreach_sends (company_id, created_at DESC);

-- 2. Ustawienia aplikacji (AUTO MODE). Trwałe między restartami API.
CREATE TABLE IF NOT EXISTS app_settings (
  key        text PRIMARY KEY CHECK (key ~ '^[a-z_]{1,50}$'),
  value      jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO app_settings (key, value) VALUES ('auto_send', '{"enabled": false}'::jsonb)
ON CONFLICT (key) DO NOTHING;

-- 3. Firmy z e-mailem są potwierdzone: istniejące oczekujące dostają status zatwierdzony i zweryfikowany.
--    Odrzuconych nie zmieniamy.
UPDATE companies
   SET status = 'approved', updated_at = now()
 WHERE status = 'pending';
UPDATE companies
   SET verification_status = 'verified', updated_at = now()
 WHERE verification_status IS NULL OR verification_status = 'needs_review';

-- 4. Nowe firmy (automat, ręczne dodanie, import) od razu są potwierdzone. Jawne odrzucenie zostaje.
CREATE OR REPLACE FUNCTION companies_confirm_on_insert() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'pending' THEN
    NEW.status := 'approved';
  END IF;
  IF NEW.verification_status IS NULL OR NEW.verification_status = 'needs_review' THEN
    NEW.verification_status := 'verified';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS companies_confirm_on_insert ON companies;
CREATE TRIGGER companies_confirm_on_insert
  BEFORE INSERT ON companies
  FOR EACH ROW EXECUTE FUNCTION companies_confirm_on_insert();

INSERT INTO activity_log (actor, action, details)
VALUES ('system', 'companies_confirmed_by_owner_decision', jsonb_build_object('migration', '014_outreach_sending.sql'));
