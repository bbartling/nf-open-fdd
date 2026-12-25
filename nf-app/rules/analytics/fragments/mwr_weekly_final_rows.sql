-- GENERATED COPY of sql/analytics/fragments/mwr_weekly_final_rows.sql by scripts/take_core.py: change it in bbartling/open-fdd, then take the new core.
SELECT equipment_id, signal, motor_family, week_start_ms, run_hours, n_samples, partial_week, avg_oat_c, in_hours
FROM capped
WHERE week_start_ms > last_week_ms - {cap_ms}
ORDER BY equipment_id, motor_family, week_start_ms
