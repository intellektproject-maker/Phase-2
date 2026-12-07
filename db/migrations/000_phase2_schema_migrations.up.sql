-- ============================================================================
-- Migration 000 UP: Phase 2 Migration Tracking Table
-- Target: Railway project "intellekt-testing" ONLY (NEVER trustworthy-unity)
-- Note: Checksum for migration 000 (and 001-004) is recorded atomically by
--       db/migrate.js using SHA-256 inside the migration transaction.
-- DO NOT EXECUTE without explicit user approval.
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS phase2_schema_migrations (
    version VARCHAR(50) PRIMARY KEY,
    name VARCHAR(200) NOT NULL,
    checksum VARCHAR(64),
    applied_by VARCHAR(100) NOT NULL DEFAULT CURRENT_USER,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMIT;
