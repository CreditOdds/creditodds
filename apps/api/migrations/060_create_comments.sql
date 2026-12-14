-- User comments on site content (articles first; news/cards can reuse the
-- table via content_type). Replies point at their parent through parent_id,
-- nested to any depth; the client builds the tree.
--
-- Rows are never hard-deleted, so moderation history survives for the
-- planned engagement/points system. status:
--   visible  - shown normally
--   pending  - held for admin review (contains a link); hidden from the public
--   removed  - removed by an admin; shown as a "Removed by admin" tombstone
--   deleted  - deleted by its author; shown as a "Deleted" tombstone
-- The public API never returns body or author for removed/deleted rows.
--
-- user_id is the Firebase UID and is never sent to the browser; the public
-- handle is derived from it (lib/public-handle.js). Deleting an account sets
-- user_id to NULL, and the comment then shows as "Deleted user".
-- Table charset/collation are left to the database default on purpose so
-- user_id compares cleanly with user_settings.user_id in the public read's
-- JOIN. body alone is pinned to utf8mb4 so emoji survive (the handler also
-- runs SET NAMES utf8mb4, since the mysql driver defaults to 3-byte utf8).
-- author_is_admin is captured at post time for the Admin badge, because the
-- Firebase admin claim is only known while the author's request is in flight.
CREATE TABLE IF NOT EXISTS comments (
  comment_id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  content_type VARCHAR(16) NOT NULL,
  content_key VARCHAR(191) NOT NULL,
  parent_id INT UNSIGNED NULL,
  user_id VARCHAR(255) NULL,
  author_is_admin TINYINT(1) NOT NULL DEFAULT 0,
  body TEXT CHARACTER SET utf8mb4 NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'visible',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  moderated_at DATETIME NULL,
  moderated_by VARCHAR(255) NULL,
  PRIMARY KEY (comment_id),
  KEY idx_comments_content (content_type, content_key, created_at),
  KEY idx_comments_user (user_id, created_at),
  KEY idx_comments_status (status, created_at)
);
