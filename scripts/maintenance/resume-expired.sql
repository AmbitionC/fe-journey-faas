-- Reviewed housekeeping batch. Only for an operator-approved environment.
-- No trigger, scheduler, event, unbounded operation or access to report content.
-- Repeat small batches under the existing maintenance policy while counts remain.
SET @resume_now_ms = FLOOR(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3)) * 1000);
DELETE FROM resume_analysis_report
 WHERE expires_ms <= @resume_now_ms ORDER BY expires_ms LIMIT 200;
SELECT ROW_COUNT() AS expired_report_rows_removed;
DELETE FROM resume_analysis_budget
 WHERE updated_ms < @resume_now_ms - 172800000 ORDER BY updated_ms LIMIT 100;
SELECT ROW_COUNT() AS inactive_budget_rows_removed;
