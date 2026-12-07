-- ============================================================================
-- Migration 001 DOWN: Rollback Phase 2 Configuration & Contacts
-- ============================================================================

BEGIN;

DROP TABLE IF EXISTS phase2_student_contacts;
DROP TABLE IF EXISTS phase2_config;
DELETE FROM phase2_schema_migrations WHERE version = '001';

COMMIT;
