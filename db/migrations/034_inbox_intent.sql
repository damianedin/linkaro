-- Intencja odpowiedzi (klasyfikacja w inbox-intent.ts). Nullable: stare wiersze pozostają bez intencji.
ALTER TABLE inbox_messages ADD COLUMN IF NOT EXISTS intent text;
ALTER TABLE inbox_messages DROP CONSTRAINT IF EXISTS inbox_messages_intent_check;
ALTER TABLE inbox_messages ADD CONSTRAINT inbox_messages_intent_check CHECK (intent IS NULL OR intent = ANY (ARRAY[
  'INTERESTED','WEBSITE_INTERESTED','AUDIT_INTERESTED','PRICE_QUESTION','QUESTION','CALL_REQUEST',
  'HAS_WEBSITE_ALREADY','NOT_INTERESTED','DO_NOT_CONTACT','BOUNCE','WRONG_RECIPIENT','OUT_OF_OFFICE','UNCERTAIN']));
