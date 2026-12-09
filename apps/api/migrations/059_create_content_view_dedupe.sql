-- One row per (day, content item, hashed visitor IP) that has already been
-- counted in content_view_counts. The content-view handler inserts here first
-- with INSERT IGNORE and only bumps the daily count when the row is new, so a
-- visitor reloading a page (or a scraper looping over it) counts once per day.
-- ip_hash is SHA-256(pepper + ip), same scheme as card_ratings; raw IPs are
-- never stored. Rows older than a couple of days are pruned by the handler.
CREATE TABLE IF NOT EXISTS content_view_dedupe (
  view_date DATE NOT NULL,
  content_type VARCHAR(16) NOT NULL,
  content_key VARCHAR(191) NOT NULL,
  ip_hash CHAR(64) NOT NULL,
  PRIMARY KEY (view_date, content_type, content_key, ip_hash)
);
