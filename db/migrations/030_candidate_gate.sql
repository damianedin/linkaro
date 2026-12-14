-- LINKARO: migracja 030. Lekki ślad po kandydatach, którzy nie przeszli bramki jakości (bez profilu firmy).
-- To nie jest lista „nie kontaktować” ani decyzja człowieka: nowy kontakt ze źródła usuwa wpis i kandydat wraca.
CREATE TABLE IF NOT EXISTS candidate_gate (
    identity_key text PRIMARY KEY,
    ch_number    text,
    outcome      text NOT NULL CHECK (outcome IN ('NO_ACTIONABLE_CONTACT', 'NEEDS_ENRICHMENT', 'HUMAN_REVIEW')),
    sources      text[] NOT NULL DEFAULT '{}',
    checked_at   timestamptz NOT NULL DEFAULT now()
);
