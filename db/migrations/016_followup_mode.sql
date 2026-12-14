-- Przypomnienia można wysyłać także ręcznie: zapamiętujemy tryb, żeby ręczne nie liczyły się do AUTO MODE
-- (odstęp między mailami i wstrzymanie po błędach). Migracja tylko dodaje kolumnę.
ALTER TABLE outreach_followups
  ADD COLUMN mode text NOT NULL DEFAULT 'auto' CHECK (mode IN ('auto', 'manual'));
