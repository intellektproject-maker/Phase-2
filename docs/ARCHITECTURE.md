# Intellekt Academy — Phase 2 Academic Automation Architecture (v2)

## 1. Strict Project Boundaries
- **Scope**: Phase 2 Academic Automation only (`D:\Intellekt-Docker\Phase2`).
- **Phase 1 Isolation**: Phase 1 (admissions, enquiries, `IA_Number` generation, Phase 1 spreadsheets/workflows) is owned by another team member and must NOT be modified.
- **Railway Isolation**:
  - Never access or modify the production Railway project `trustworthy-unity`.
  - Testing uses `intellekt-testing` (environment label `production` is just Railway's default label inside `intellekt-testing`, NOT live academy production).
- **GenieCampus Isolation**: Do not modify existing `students`, `attendance`, `marks`, `tests`, `faculty`, or `subjects` tables or existing GenieCampus mobile/dashboard code. All Phase 2 tables use the `phase2_` prefix.
- **Dry-Run Default**: `WHATSAPP_DRY_RUN=true` by default; no real student/parent WhatsApp messages are sent during development.

## 2. Folder Structure
```text
D:\Intellekt-Docker\Phase2\
├── config\
│   ├── .env.example
│   └── phase2_rules.json
├── db\
│   └── migrations\
│       ├── 000_phase2_schema_migrations.up.sql
│       ├── 000_phase2_schema_migrations.down.sql
│       ├── 001_phase2_config_and_contacts.up.sql
│       ├── 001_phase2_config_and_contacts.down.sql
│       ├── 002_phase2_attendance_and_leave.up.sql
│       ├── 002_phase2_attendance_and_leave.down.sql
│       ├── 003_phase2_exams_remedials_and_logs.up.sql
│       └── 003_phase2_exams_remedials_and_logs.down.sql
├── docker\
│   └── compose.proposal.yaml
├── docs\
│   ├── ARCHITECTURE.md
│   ├── WEBHOOK_SPECS.md
│   └── WHATSAPP_GATEWAY_COMPARISON.md
├── src\
│   └── phase2_core.js
├── templates\
│   └── scorecard.html
├── tests\
│   ├── payloads\
│   │   ├── attendance_scenarios.json
│   │   ├── exam_scenarios.json
│   │   ├── leave_scenarios.json
│   │   └── whatsapp_ack_scenarios.json
│   └── run_tests.js
└── workflows\
    ├── wf1_attendance_submission.json
    ├── wf2_absentee_whatsapp_notifications.json
    ├── wf3_low_attendance_monitoring.json
    ├── wf4_sunday_exam_marks_processing.json
    ├── wf5_pdf_scorecard_generation.json
    ├── wf6_whatsapp_scorecard_dispatch.json
    ├── wf7_retest_and_remedial_management.json
    └── wf8_error_handling_monitoring.json
```

## 3. Core Architecture Rules & Corrections

### 3.1 Identity, Board & Batch Normalization
- `IA_Number` maps to `students.roll_no` (`character varying`).
- Board variants (e.g., `Stateboard`, `state board`, `STATE BOARD`) normalize consistently in Phase 2 to `State Board`, `CBSE`, `ICSE`, `ISC` without modifying `students.board`.
- `batch_code` is derived deterministically from `(class, normalized_board, batch)`:
  - Example: `Class 10 + CBSE + Regular Batch` -> `10-CBSE-REG`
  - Example: `Class 12 + Stateboard + Regular Batch` -> `12-STATE_BOARD-REG`

### 3.2 Attendance & Approved Leave (Modules A, B, C)
- **Idempotency Key**: `YYYYMMDD-BATCH-SUBJECT-SESSION-IA_Number`
  - Supports multiple subjects and multiple sessions on the same date without collisions.
  - Default `session_id` is `S1` when omitted; explicit session codes (e.g., `S1`, `S2`, `MORN`, `EVE`) keep concurrent/same-day sessions distinct.
- **Approved Leave**:
  - Managed in `phase2_approved_leave` with coordinator `Approved` / `Rejected` review.
  - When `Absent` is submitted, WF 2 checks `phase2_approved_leave` for an `Approved` entry covering `attendance_date` (matching `ia_number`, and either `subject_id IS NULL` for full-day leave or matching `subject_id`).
  - If approved leave exists: parent absentee alert is suppressed AND `effective_status` on `phase2_attendance_log` is recorded as `Excused_Leave` (with `approved_leave_id` linked) so percentage calculations treat it consistently as `Excused_Leave`.
- **Total Classes & Configurable Attendance Percentage**:
  - Default formula (Option A, configurable in `phase2_config`):
    `Percentage = (Present_Offline + Present_Online) / (Total_Conducted_Sessions - Excused_Leave) * 100`
  - **Separate Conducted Session Registration (`POST /webhook/session-conducted`)**:
    - Conducted class sessions are registered in `phase2_conducted_sessions` independently via `POST /webhook/session-conducted` (and idempotently linked during `POST /webhook/attendance-submitted`), so classes with **zero** or **partial** attendance submissions still count in the denominator.
  - **Student Enrolment Dates (`phase2_student_subject_enrolments`)**:
    - Schema inspection confirmed `students` and `student_subjects` contain **no** enrolment date or `created_at` columns. Phase 2 never invents enrolment dates; instead, `phase2_student_subject_enrolments` stores authoritative `enrolled_from` dates per `(ia_number, subject_id)`. Only sessions with `session_date >= enrolled_from` enter a student's denominator.
  - **Low Attendance Scope**: Defaults to **`subject_wise`** (calculating Mathematics and Physics separately), while keeping `overall` configurable via `phase2_config.attendance_policy.low_attendance_scope`. `phase2_low_attendance_alerts` uses a partial unique index to suppress repeated alerts for the same unresolved condition.

### 3.3 Sunday Examinations & Ranking (Modules D, E, F)
- **Exam Source**: Supports both `geniecampus_test` (optionally referencing `tests.test_code` via `ON DELETE RESTRICT`) and `phase2_independent` without inventing IDs or altering `tests`.
- **Absent vs. Zero**:
  - `is_absent = true` (or `marks_obtained = "A"`): `marks_obtained = NULL`, `percentage = NULL`, `batch_rank = NULL`, excluded from `batch_average`, `remedial_flag = 'RETEST_REQUIRED'`.
  - `is_absent = false` with `marks_obtained = 0`: included in `batch_average`, ranked in `batch_rank`, `percentage = 0.00`, `remedial_flag = 'REMEDIAL_CLASS'`.
- **Ranking**: Standard Competition Ranking (`1, 1, 3`) grouped by `(test_id, class_name, normalized_board, subject_name)`.
- **3-Exam Trend**: Computed from up to 3 prior non-absent `phase2_exam_results` rows for the same `ia_number` and `subject_name` ordered by `exam_date DESC`.

### 3.4 WhatsApp Adapter & Idempotency
- Provider is abstracted behind a single adapter configuration (`dry_run`, `waha`, `evolution`, or future `meta_cloud_api`).
- Every outbound WhatsApp send requires an `idempotency_key` including `recipient_role` and `message_type`:
  - `wa:<workflow>:<record_key>:<ia_number>:<recipient_role>:<message_type>`
- `WHATSAPP_DRY_RUN=true` blocks real network delivery and logs `delivery_status = 'dry_run'`.

### 3.5 Primary Record & Google Sheets Sync
- **PostgreSQL (`phase2_*`) is the primary system of record**.
- Google Sheets (`Attendance_Log`, `Exam_Tracker`) is synchronized via a retryable projection (`sheet_synced`, `sheet_sync_attempts`, `sheet_last_error`). Failures never discard PostgreSQL records.

### 3.6 Database Safety & PII-Sanitized Error Handling
- No `ON DELETE CASCADE` on academic/notification history; all foreign keys use `ON DELETE RESTRICT`.
- Migration tracking uses `phase2_schema_migrations`.
- WF 8 (`Error Trigger`) sanitizes all passwords, API keys, webhook secrets, DB URLs, and full phone numbers before writing to `phase2_error_logs`.
