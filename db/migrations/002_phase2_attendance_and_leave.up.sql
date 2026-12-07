-- ============================================================================
-- Migration 002 UP: Phase 2 Approved Leave, Conducted Sessions, Attendance Log & Alerts
-- - Records every conducted class session in phase2_conducted_sessions so
--   absences (and unlogged sessions) always count in the denominator.
-- - Attendance ID: YYYYMMDD-BATCH-SUBJECT-SESSION-IA_Number
-- - Uses ON DELETE RESTRICT to preserve all historical attendance records.
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS phase2_approved_leave (
    id BIGSERIAL PRIMARY KEY,
    ia_number VARCHAR(50) NOT NULL REFERENCES students(roll_no) ON DELETE RESTRICT,
    subject_id INTEGER REFERENCES subjects(subject_id) ON DELETE RESTRICT,
    start_date DATE NOT NULL,
    end_date DATE NOT NULL,
    reason TEXT,
    requested_by VARCHAR(100),
    status VARCHAR(20) NOT NULL DEFAULT 'Pending' CHECK (status IN ('Pending', 'Approved', 'Rejected')),
    reviewed_by VARCHAR(100),
    review_note TEXT,
    reviewed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (end_date >= start_date)
);

CREATE INDEX IF NOT EXISTS idx_phase2_leave_lookup
    ON phase2_approved_leave (ia_number, status, start_date, end_date);

CREATE TABLE IF NOT EXISTS phase2_conducted_sessions (
    id BIGSERIAL PRIMARY KEY,
    session_key VARCHAR(150) NOT NULL UNIQUE,
    session_date DATE NOT NULL,
    batch_code VARCHAR(80) NOT NULL,
    class_name VARCHAR(30),
    normalized_board VARCHAR(50),
    subject_id INTEGER REFERENCES subjects(subject_id) ON DELETE RESTRICT,
    subject_code VARCHAR(50) NOT NULL,
    subject_name VARCHAR(100) NOT NULL,
    session_id VARCHAR(40) NOT NULL DEFAULT 'S1',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (session_date, batch_code, subject_code, session_id)
);

CREATE INDEX IF NOT EXISTS idx_phase2_conducted_batch_subj
    ON phase2_conducted_sessions (batch_code, subject_code, session_date);

CREATE TABLE IF NOT EXISTS phase2_attendance_log (
    id BIGSERIAL PRIMARY KEY,
    attendance_id VARCHAR(180) NOT NULL UNIQUE,
    conducted_session_id BIGINT NOT NULL REFERENCES phase2_conducted_sessions(id) ON DELETE RESTRICT,
    session_key VARCHAR(150) NOT NULL,
    attendance_date DATE NOT NULL,
    batch_code VARCHAR(80) NOT NULL,
    class_name VARCHAR(30),
    normalized_board VARCHAR(50),
    subject_id INTEGER REFERENCES subjects(subject_id) ON DELETE RESTRICT,
    subject_code VARCHAR(50) NOT NULL,
    subject_name VARCHAR(100) NOT NULL,
    session_id VARCHAR(40) NOT NULL DEFAULT 'S1',
    ia_number VARCHAR(50) NOT NULL REFERENCES students(roll_no) ON DELETE RESTRICT,
    student_name VARCHAR(255) NOT NULL,
    submitted_status VARCHAR(30) NOT NULL CHECK (submitted_status IN ('Present_Offline', 'Present_Online', 'Absent', 'Excused_Leave')),
    effective_status VARCHAR(30) NOT NULL CHECK (effective_status IN ('Present_Offline', 'Present_Online', 'Absent', 'Excused_Leave')),
    approved_leave_id BIGINT REFERENCES phase2_approved_leave(id) ON DELETE RESTRICT,
    parent_alert_sent BOOLEAN NOT NULL DEFAULT FALSE,
    sheet_synced BOOLEAN NOT NULL DEFAULT FALSE,
    sheet_sync_attempts INTEGER NOT NULL DEFAULT 0,
    sheet_last_error TEXT,
    sheet_synced_at TIMESTAMPTZ,
    raw_payload JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (attendance_date, batch_code, subject_code, session_id, ia_number)
);

CREATE INDEX IF NOT EXISTS idx_phase2_att_student_scope
    ON phase2_attendance_log (ia_number, subject_code, attendance_date DESC);

CREATE INDEX IF NOT EXISTS idx_phase2_att_unsynced_sheet
    ON phase2_attendance_log (sheet_synced, created_at)
    WHERE sheet_synced = FALSE;

CREATE TABLE IF NOT EXISTS phase2_low_attendance_alerts (
    id BIGSERIAL PRIMARY KEY,
    ia_number VARCHAR(50) NOT NULL REFERENCES students(roll_no) ON DELETE RESTRICT,
    batch_code VARCHAR(80) NOT NULL,
    scope VARCHAR(20) NOT NULL CHECK (scope IN ('overall', 'subject_wise')),
    subject_code VARCHAR(50) NOT NULL DEFAULT 'ALL',
    current_percentage NUMERIC(5,2) NOT NULL,
    threshold_percentage NUMERIC(5,2) NOT NULL DEFAULT 80.00,
    denominator_classes INTEGER NOT NULL DEFAULT 0,
    present_classes INTEGER NOT NULL DEFAULT 0,
    excused_classes INTEGER NOT NULL DEFAULT 0,
    alert_status VARCHAR(20) NOT NULL DEFAULT 'OPEN' CHECK (alert_status IN ('OPEN', 'RESOLVED')),
    last_alerted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    resolved_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_phase2_open_low_att
    ON phase2_low_attendance_alerts (ia_number, batch_code, scope, subject_code)
    WHERE alert_status = 'OPEN';

INSERT INTO phase2_schema_migrations (version, name)
VALUES ('002', 'phase2_attendance_and_leave')
ON CONFLICT (version) DO NOTHING;

COMMIT;
