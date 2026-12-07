-- ============================================================================
-- Migration 001 UP: Phase 2 Configuration & Student Contact Mapping
-- Preserves existing Phase 1 / GenieCampus tables (read-only FK to students.roll_no).
-- Uses ON DELETE RESTRICT to prevent accidental deletion of academic history.
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS phase2_config (
    config_key VARCHAR(100) PRIMARY KEY,
    config_value JSONB NOT NULL,
    description TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO phase2_config (config_key, config_value, description) VALUES
(
    'attendance_policy',
    '{
        "present_statuses": ["Present_Offline", "Present_Online"],
        "excused_statuses": ["Excused_Leave"],
        "exclude_excused_from_denominator": true,
        "total_classes_mode": "batch_conducted_sessions",
        "low_attendance_threshold_pct": 80,
        "low_attendance_scope": "subject_wise",
        "supported_scopes": ["subject_wise", "overall"],
        "policy_status": "proposed_pending_academy_approval"
    }'::jsonb,
    'Configurable attendance calculation (batch_conducted_sessions, subject_wise default)'
),
(
    'exam_policy',
    '{
        "remedial_threshold_pct": 50,
        "tie_ranking_method": "standard_competition_1_1_3",
        "trend_window": 3,
        "exclude_absent_from_average": true
    }'::jsonb,
    'Sunday exam thresholds, absent handling, and Standard Competition Ranking'
),
(
    'whatsapp_policy',
    '{
        "dry_run": true,
        "provider": "dry_run",
        "default_country_code": "91"
    }'::jsonb,
    'WhatsApp adapter settings (dry_run=true enforced during development)'
)
ON CONFLICT (config_key) DO NOTHING;

CREATE TABLE IF NOT EXISTS phase2_student_contacts (
    ia_number VARCHAR(50) PRIMARY KEY REFERENCES students(roll_no) ON DELETE RESTRICT,
    parent_name VARCHAR(255),
    parent_phone VARCHAR(30),
    student_phone VARCHAR(30),
    contact_source VARCHAR(100) NOT NULL DEFAULT 'pending_phase1_mapping',
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO phase2_schema_migrations (version, name)
VALUES ('001', 'phase2_config_and_contacts')
ON CONFLICT (version) DO NOTHING;

COMMIT;
