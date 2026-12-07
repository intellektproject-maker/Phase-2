-- ============================================================================
-- Migration 002 DOWN: Rollback Attendance, Conducted Sessions, Leave & Alerts
-- Dropped in reverse foreign-key dependency order.
-- ============================================================================

BEGIN;

DROP TABLE IF EXISTS phase2_low_attendance_alerts;
DROP TABLE IF EXISTS phase2_attendance_log;
DROP TABLE IF EXISTS phase2_conducted_sessions;
DROP TABLE IF EXISTS phase2_approved_leave;
DELETE FROM phase2_schema_migrations WHERE version = '002';

COMMIT;
