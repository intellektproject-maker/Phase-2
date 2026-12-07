-- ============================================================================
-- Migration 003 UP: Phase 2 Exams, Remedials, WhatsApp Dispatch & Error Logs
-- - Supports both GenieCampus tests (optional FK to tests.test_code) and
--   independent Phase 2 Sunday exams without modifying tests.
-- - Separates absent (is_absent=TRUE, marks_obtained IS NULL) from zero score.
-- - Uses ON DELETE RESTRICT to preserve academic & notification history.
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS phase2_exam_results (
    id BIGSERIAL PRIMARY KEY,
    exam_source_type VARCHAR(30) NOT NULL DEFAULT 'phase2_independent' CHECK (exam_source_type IN ('geniecampus_test', 'phase2_independent')),
    geniecampus_test_code VARCHAR(100) REFERENCES tests(test_code) ON DELETE RESTRICT,
    test_id VARCHAR(120) NOT NULL,
    exam_date DATE NOT NULL,
    ia_number VARCHAR(50) NOT NULL REFERENCES students(roll_no) ON DELETE RESTRICT,
    student_name VARCHAR(255) NOT NULL,
    class_name VARCHAR(30) NOT NULL,
    raw_board VARCHAR(50) NOT NULL,
    normalized_board VARCHAR(50) NOT NULL,
    subject_id INTEGER REFERENCES subjects(subject_id) ON DELETE RESTRICT,
    subject_name VARCHAR(100) NOT NULL,
    subject_topic TEXT,
    marks_obtained NUMERIC(7,2),
    max_marks NUMERIC(7,2) NOT NULL CHECK (max_marks > 0),
    is_absent BOOLEAN NOT NULL DEFAULT FALSE,
    percentage NUMERIC(5,2),
    batch_rank INTEGER,
    batch_average NUMERIC(5,2),
    trend_last_3 JSONB NOT NULL DEFAULT '[]'::jsonb,
    remedial_flag VARCHAR(30) NOT NULL CHECK (remedial_flag IN ('NONE', 'REMEDIAL_CLASS', 'RETEST_REQUIRED')),
    pdf_generated BOOLEAN NOT NULL DEFAULT FALSE,
    sheet_synced BOOLEAN NOT NULL DEFAULT FALSE,
    sheet_sync_attempts INTEGER NOT NULL DEFAULT 0,
    sheet_last_error TEXT,
    sheet_synced_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (test_id, ia_number),
    CHECK (
        (is_absent = TRUE AND marks_obtained IS NULL AND percentage IS NULL AND batch_rank IS NULL AND remedial_flag = 'RETEST_REQUIRED')
        OR
        (is_absent = FALSE AND marks_obtained IS NOT NULL AND marks_obtained >= 0 AND marks_obtained <= max_marks)
    )
);

CREATE INDEX IF NOT EXISTS idx_phase2_exam_trend_lookup
    ON phase2_exam_results (ia_number, subject_name, exam_date DESC)
    WHERE is_absent = FALSE;

CREATE INDEX IF NOT EXISTS idx_phase2_exam_unsynced_sheet
    ON phase2_exam_results (sheet_synced, created_at)
    WHERE sheet_synced = FALSE;

CREATE TABLE IF NOT EXISTS phase2_remedial_actions (
    id BIGSERIAL PRIMARY KEY,
    exam_result_id BIGINT NOT NULL REFERENCES phase2_exam_results(id) ON DELETE RESTRICT,
    ia_number VARCHAR(50) NOT NULL REFERENCES students(roll_no) ON DELETE RESTRICT,
    action_type VARCHAR(30) NOT NULL CHECK (action_type IN ('RETEST_REQUIRED', 'REMEDIAL_CLASS')),
    subject_name VARCHAR(100) NOT NULL,
    assigned_faculty_id VARCHAR(50) REFERENCES faculty(faculty_id) ON DELETE RESTRICT,
    faculty_notified BOOLEAN NOT NULL DEFAULT FALSE,
    parent_notified BOOLEAN NOT NULL DEFAULT FALSE,
    scheduled_date DATE,
    scheduled_slot VARCHAR(80),
    status VARCHAR(30) NOT NULL DEFAULT 'Pending' CHECK (status IN ('Pending', 'Scheduled', 'Completed', 'Cancelled')),
    notes TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (exam_result_id, action_type)
);

CREATE TABLE IF NOT EXISTS phase2_whatsapp_dispatch (
    id BIGSERIAL PRIMARY KEY,
    idempotency_key VARCHAR(255) NOT NULL UNIQUE,
    workflow_name VARCHAR(100) NOT NULL,
    ia_number VARCHAR(50) REFERENCES students(roll_no) ON DELETE RESTRICT,
    recipient_role VARCHAR(30) NOT NULL CHECK (recipient_role IN ('parent', 'student', 'coordinator', 'faculty')),
    recipient_phone_masked VARCHAR(30) NOT NULL,
    message_type VARCHAR(40) NOT NULL CHECK (message_type IN ('absentee_alert', 'low_attendance_escalation', 'scorecard_pdf', 'retest_notice', 'remedial_faculty_alert')),
    gateway_provider VARCHAR(30) NOT NULL DEFAULT 'dry_run',
    gateway_message_id VARCHAR(150),
    delivery_status VARCHAR(30) NOT NULL DEFAULT 'pending' CHECK (delivery_status IN ('pending', 'dry_run', 'sent', 'delivered', 'read', 'failed')),
    retry_count INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    sent_at TIMESTAMPTZ,
    delivered_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS phase2_error_logs (
    id BIGSERIAL PRIMARY KEY,
    workflow_id VARCHAR(100),
    workflow_name VARCHAR(150) NOT NULL,
    execution_id VARCHAR(100),
    node_name VARCHAR(150),
    error_message TEXT NOT NULL,
    sanitized_context JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO phase2_schema_migrations (version, name)
VALUES ('003', 'phase2_exams_remedials_and_logs')
ON CONFLICT (version) DO NOTHING;

COMMIT;
