-- LINKARO: stan przeczytania wiadomości ze skrzynki info@ (zakładka Skrzynka w Company 360). ADDYTYWNA, IDEMPOTENTNA.
-- NULL = nieprzeczytana. Istniejące wiadomości zostają NULL (czekają na przegląd).
ALTER TABLE inbox_messages ADD COLUMN IF NOT EXISTS read_at timestamptz;
CREATE INDEX IF NOT EXISTS inbox_messages_unread_idx ON inbox_messages (received_at DESC) WHERE read_at IS NULL;
