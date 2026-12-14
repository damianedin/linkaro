-- LINKARO: rekord testowy właściciela (vornvex „damian”) jako jawny powód blokady.
-- ADDYTYWNA zmiana: rozszerza listę powodów o internal_test. Istniejące wiersze nie są zmieniane.
-- Efekt blokady: company-level suppression + contact_hold, tak jak dla innych blokad (first contact, follow-up, auto-send).
ALTER TABLE contact_suppressions DROP CONSTRAINT IF EXISTS contact_suppressions_reason_check;
ALTER TABLE contact_suppressions ADD CONSTRAINT contact_suppressions_reason_check
  CHECK (reason = ANY (ARRAY['unsubscribed'::text, 'manual_hold'::text, 'bounce'::text, 'complaint'::text, 'internal_test'::text]));
