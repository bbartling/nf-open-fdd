-- GENERATED COPY of sql/analytics/fragments/mwr_weekly_from_carried.sql by scripts/take_core.py: change it in bbartling/open-fdd, then take the new core.
FROM carried
WHERE src = 2
GROUP BY equipment_id, role, family, week_ms
HAVING SUM(on_ms) > 0
