-- Szkice odpowiedzi (nigdy nie wysyłane automatycznie) i zamknięte okazje.
-- Zamknięcie okazji blokuje follow-up, ale NIE jest suppression: nie zmienia contact_suppressions ani contact_hold.
CREATE TABLE IF NOT EXISTS inbox_drafts (
  inbox_message_id uuid PRIMARY KEY REFERENCES inbox_messages(id),
  intent text NOT NULL,
  subject text,
  body text,
  review_status text NOT NULL CHECK (review_status IN ('READY_FOR_DAMIAN', 'BLOCKED', 'NEEDS_DAMIAN')),
  review_issues jsonb NOT NULL DEFAULT '[]'::jsonb,
  notes jsonb NOT NULL DEFAULT '[]'::jsonb,
  website jsonb,
  approved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS outreach_opportunity_closures (
  company_id uuid PRIMARY KEY REFERENCES companies(id),
  reason text NOT NULL CHECK (reason IN ('not_interested', 'has_website', 'do_not_contact')),
  source_message_id uuid REFERENCES inbox_messages(id),
  closed_at timestamptz NOT NULL DEFAULT now()
);
