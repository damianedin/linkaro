-- LINKARO: miękkie usuwanie wiadomości ze Skrzynki (ADDYTYWNA, IDEMPOTENTNA).
-- deleted_at ukrywa wiadomość tylko w widokach Skrzynki i korespondencji. Nie zmienia contact_suppressions,
-- companies (DO_NOT_CONTACT, contact_hold), outreach_* ani reguł wysyłki, follow-up i bounce.
ALTER TABLE inbox_messages ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
CREATE INDEX IF NOT EXISTS inbox_messages_visible_idx ON inbox_messages (received_at DESC) WHERE deleted_at IS NULL;
