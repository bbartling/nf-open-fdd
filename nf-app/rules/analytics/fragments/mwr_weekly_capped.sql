-- GENERATED COPY of sql/analytics/fragments/mwr_weekly_capped.sql by scripts/take_core.py: change it in bbartling/open-fdd, then take the new core.
capped AS (
  SELECT w.*, MAX(week_start_ms) OVER (PARTITION BY equipment_id, motor_family) AS last_week_ms
  FROM weekly w
)
