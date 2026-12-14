-- LINKARO MVP: migracja 017. Przegląd e-maili znalezionych bez potwierdzonej strony firmy.
-- Adres trafia najpierw do email_review (status pending). Do companies vornvex idzie dopiero po zatwierdzeniu
-- przez administratora, więc wyzwalacz z migracji 014 (auto-zatwierdzenie) nie działa na niesprawdzonych adresach.
-- Stosowana ręcznie po kopii zapasowej (wstrzymana w migration-policy.ts).

BEGIN;

ALTER TABLE discovery_candidates DROP CONSTRAINT IF EXISTS discovery_candidates_status_check;
ALTER TABLE discovery_candidates
  ADD CONSTRAINT discovery_candidates_status_check
  CHECK (status IN ('pending', 'promoted', 'no_site', 'unconfirmed_site', 'no_email',
                    'duplicate', 'not_needed', 'failed', 'needs_review'));

CREATE TABLE email_review (
    id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    candidate_id     uuid NOT NULL UNIQUE REFERENCES discovery_candidates (id) ON DELETE RESTRICT,
    email            text NOT NULL CHECK (email = lower(email) AND email LIKE '%@%'),
    source_url       text NOT NULL,
    mx_status        text NOT NULL CHECK (mx_status = 'ok'),
    status           text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
    decided_at       timestamptz,
    decided_by       text,
    created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX email_review_status_idx ON email_review (status, created_at);

COMMENT ON TABLE email_review IS
  'E-maile znalezione bez potwierdzonej strony. Zatwierdzenie przenosi firmę do companies; odrzucenie tylko zmienia status.';

COMMIT;
