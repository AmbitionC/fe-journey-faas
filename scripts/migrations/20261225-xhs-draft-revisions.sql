-- Review draft only. No startup hook or automatic migration.
-- Append a complete snapshot and its audit event in one statement.
-- Two writers racing for the next revision cannot both succeed.
CREATE TABLE xhs_draft_revision (
  day_key CHAR(10) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  channel VARCHAR(12) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  slot SMALLINT UNSIGNED NOT NULL,
  revision INT UNSIGNED NOT NULL,
  actor VARCHAR(64) NOT NULL,
  recorded_at CHAR(24) NOT NULL,
  action_name VARCHAR(24) NOT NULL,
  snapshot JSON NOT NULL,
  PRIMARY KEY (day_key, channel, slot, revision)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
