-- ============================================================================
-- Migration 003 DOWN: Rollback Exams, Remedials, WhatsApp Dispatch & Error Logs
-- ============================================================================

BEGIN;

DROP TABLE IF EXISTS phase2_error_logs;
DROP TABLE IF EXISTS phase2_whatsapp_dispatch;
DROP TABLE IF EXISTS phase2_remedial_actions;
DROP TABLE IF EXISTS phase2_exam_results;
DELETE FROM phase2_schema_migrations WHERE version = '003';

COMMIT;
