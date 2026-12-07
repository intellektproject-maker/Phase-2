-- ============================================================================
-- Migration 004 UP: Enrolment Dates & Exam Source Consistency Constraint
-- - Keeps Migrations 000-003 untouched.
-- - Adds phase2_student_subject_enrolments (Phase 2-only authoritative
--   subject enrolment start date so prior sessions do not penalize late joiners).
-- - Adds strict consistency check on phase2_exam_results between
--   exam_source_type and geniecampus_test_code.
-- - Uses ON DELETE RESTRICT to preserve all historical records.
-- ============================================================================

BEGIN;

CREATE TABLE phase2_student_subject_enrolments (
    id BIGSERIAL PRIMARY KEY,
    ia_number VARCHAR(50) NOT NULL REFERENCES students(roll_no) ON DELETE RESTRICT,
    subject_id INTEGER NOT NULL REFERENCES subjects(subject_id) ON DELETE RESTRICT,
    subject_code VARCHAR(50) NOT NULL,
    enrolled_from DATE NOT NULL,
    enrolment_source VARCHAR(100) NOT NULL,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (ia_number, subject_id)
);

CREATE INDEX idx_phase2_enrolment_lookup
    ON phase2_student_subject_enrolments (ia_number, subject_code, is_active, enrolled_from);

ALTER TABLE phase2_exam_results
    ADD CONSTRAINT chk_phase2_exam_source_test_code
    CHECK (
        (exam_source_type = 'geniecampus_test' AND geniecampus_test_code IS NOT NULL)
        OR
        (exam_source_type = 'phase2_independent' AND geniecampus_test_code IS NULL)
    );

UPDATE phase2_config
SET config_value = config_value || '{"require_explicit_enrolment_date": true}'::jsonb,
    updated_at = NOW()
WHERE config_key = 'attendance_policy';

INSERT INTO phase2_schema_migrations (version, name)
VALUES ('004', 'phase2_enrolments_and_exam_constraints')
ON CONFLICT (version) DO NOTHING;

COMMIT;
