-- MySQL 8. Apply once under change control. No automatic DDL in the FC.
CREATE TABLE resume_analysis_budget (
  owner_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  day_no INT UNSIGNED NOT NULL,
  attempts INT UNSIGNED NOT NULL DEFAULT 0,
  successes INT UNSIGNED NOT NULL DEFAULT 0,
  updated_ms BIGINT UNSIGNED NOT NULL,
  KEY resume_budget_age (updated_ms)
) ENGINE=InnoDB;

CREATE TABLE resume_analysis_report (
  owner_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  report_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'Client UUID v4, owner-scoped idempotency key',
  document_mac CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  state ENUM('running','ready','failed','uncertain','deleted') NOT NULL,
  error_code VARCHAR(24) NULL,
  created_ms BIGINT UNSIGNED NOT NULL,
  expires_ms BIGINT UNSIGNED NOT NULL,
  lease_ms BIGINT UNSIGNED NULL,
  finished_ms BIGINT UNSIGNED NULL,
  model_alias VARCHAR(48) NOT NULL,
  model_returned VARCHAR(64) NULL,
  fingerprint VARCHAR(80) NULL,
  prompt_version VARCHAR(48) NOT NULL,
  rubric_version VARCHAR(32) NOT NULL,
  schema_version SMALLINT UNSIGNED NOT NULL,
  consent_version VARCHAR(32) NOT NULL,
  key_version SMALLINT UNSIGNED NOT NULL,
  input_tokens INT UNSIGNED NULL,
  output_tokens INT UNSIGNED NULL,
  duration_ms INT UNSIGNED NULL,
  preview_cipher MEDIUMBLOB NULL,
  full_cipher MEDIUMBLOB NULL,
  PRIMARY KEY (owner_hash,report_id),
  UNIQUE KEY resume_same_document (owner_hash,document_mac),
  KEY resume_history (owner_hash,created_ms,report_id),
  KEY resume_active (owner_hash,state,lease_ms),
  KEY resume_expiry (expires_ms)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
