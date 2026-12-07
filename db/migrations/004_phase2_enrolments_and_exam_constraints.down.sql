-- ============================================================================
-- Migration 004 DOWN: Rollback Enrolments & Exam Source Consistency Constraint
-- ============================================================================

BEGIN;

UPDATE phase2_config
SET config_value = config_value - 'require_explicit_enrolment_date',
    updated_at = NOW()
WHERE config_key = 'attendance_policy';

ALTER TABLE phase2_exam_results
    DROP CONSTRAINT IF EXISTS chk_phase2_exam_source_test_code;

DROP TABLE IF EXISTS phase2_student_subject_enrolments;

DELETE FROM phase2_schema_migrations WHERE version = '004';

COMMIT;
