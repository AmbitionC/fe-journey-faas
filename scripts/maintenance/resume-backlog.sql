-- Read-only expiry check. Only aggregate counts and duration, no identifiers or report columns.
SELECT 'expired_reports' AS category, COUNT(*) AS pending_rows,
       COALESCE(FLOOR((FLOOR(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3)) * 1000) - MIN(expires_ms)) / 1000), 0) AS oldest_overdue_seconds
  FROM resume_analysis_report
 WHERE expires_ms <= FLOOR(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3)) * 1000)
UNION ALL
SELECT 'inactive_budgets', COUNT(*),
       COALESCE(FLOOR((FLOOR(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3)) * 1000) - 172800000 - MIN(updated_ms)) / 1000), 0)
  FROM resume_analysis_budget
 WHERE updated_ms < FLOOR(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3)) * 1000) - 172800000;
