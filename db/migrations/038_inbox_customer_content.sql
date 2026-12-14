-- Pełna czysta treść wiadomości klienta (tylko słowa nadawcy: bez cytatu, stopki i echa tematu).
-- Nullable: stare wiersze zostają bez treści (snippet jest tylko podglądem); nie są uzupełniane wstecz.
-- RAW (oryginalny e-mail) nie jest zapisywany: po klasyfikacji zostaje tylko czysta treść.
ALTER TABLE inbox_messages ADD COLUMN IF NOT EXISTS body_clean text;
ALTER TABLE inbox_messages DROP CONSTRAINT IF EXISTS inbox_messages_body_clean_length;
ALTER TABLE inbox_messages ADD CONSTRAINT inbox_messages_body_clean_length CHECK (body_clean IS NULL OR char_length(body_clean) <= 20000);
