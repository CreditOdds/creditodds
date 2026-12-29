-- Send log for one-time follow-up emails (first kind: 'odds_check', which
-- asks people who checked their odds to share how an application went).
-- One row per (user, kind) is the "never email this person twice" guarantee:
-- the sender INSERT IGNOREs a 'claimed' row BEFORE calling Brevo and only
-- proceeds when the insert was new, so a crash or retry can at worst lose an
-- email, never duplicate one. Suppressed users (unsubscribed from the
-- newsletter, no email on the account) get a 'skipped' row so they are not
-- re-evaluated. token is the random secret behind the email's stop link;
-- opted_out_at set on ANY row suppresses every future follow-up kind.
CREATE TABLE IF NOT EXISTS followup_emails (
  user_id VARCHAR(128) NOT NULL,
  kind VARCHAR(32) NOT NULL,
  token CHAR(48) NOT NULL,
  status ENUM('claimed', 'sent', 'failed', 'skipped') NOT NULL DEFAULT 'claimed',
  detail VARCHAR(255) NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  sent_at TIMESTAMP NULL,
  opted_out_at TIMESTAMP NULL,
  PRIMARY KEY (user_id, kind),
  UNIQUE KEY uniq_followup_token (token)
);
