-- Retencja treści Skrzynki (12 miesięcy) czyści snippet; kolumna musi dopuszczać NULL. Idempotentne.
ALTER TABLE inbox_messages ALTER COLUMN snippet DROP NOT NULL;
