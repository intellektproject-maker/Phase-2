# Phase 2 Webhook Payload Specifications

All inbound webhooks require:
- Header: `Content-Type: application/json`
- Header: `X-Webhook-Secret: <PHASE2_WEBHOOK_SECRET>`

Requests without a valid `X-Webhook-Secret` must return `401 Unauthorized` without processing any data.

---

## 1A. Conducted Session Registered (`POST /webhook/session-conducted`)

Registers a conducted class session in `phase2_conducted_sessions` independently of student attendance submissions (so classes with zero or partial attendance submissions still count in the denominator).

### Request Payload
```json
{
  "date": "2026-12-06",
  "batch_code": "10-CBSE-REG",
  "class": "10",
  "board": "CBSE",
  "subject": "Mathematics",
  "session_id": "S1"
}
```
- **Responses**: `200 OK` `{ "status": "session_registered", "session_key": "20261206-10-CBSE-REG-MATHEMATICS-S1" }`, `400`, `401`.

---

## 1B. Attendance Submitted (`POST /webhook/attendance-submitted`)

Accepts either a single record object or `{ "records": [ ... ] }`.

### Request Payload
```json
{
  "request_id": "att-req-20261206-001",
  "date": "2026-12-06",
  "batch_code": "10-CBSE-REG",
  "subject": "Mathematics",
  "session_id": "S1",
  "student_ia_number": "IA1001",
  "student_name": "Dummy Student 1",
  "attendance_status": "Absent"
}
```

### Field Validation
- `date`: Required, `YYYY-MM-DD`.
- `batch_code`: Optional if `class` and `board` are provided (derived consistently); normalized uppercase.
- `subject`: Required (`Mathematics`, `Physics`, etc.; mapped to `subjects.subject_id`).
- `session_id`: Optional, defaults to `"S1"` (normalized alphanumeric uppercase).
- `student_ia_number`: Required, must exist in `students.roll_no`.
- `attendance_status`: Required, one of `Present_Offline`, `Present_Online`, `Absent`, `Excused_Leave`.

### Computed Idempotency Key
`YYYYMMDD-BATCH-SUBJECT-SESSION-IA_Number`
Example: `20261206-10_CBSE_REG-MATHEMATICS-S1-IA1001`

### Responses
- `200 OK`: `{ "status": "processed", "attendance_id": "...", "effective_status": "Excused_Leave", "duplicate": false }`
- `200 OK` (Duplicate): `{ "status": "skipped_duplicate", "attendance_id": "...", "duplicate": true }`
- `400 Bad Request`: `{ "status": "error", "error": "Validation error details (no PII)" }`
- `401 Unauthorized`: `{ "status": "unauthorized" }`

---

## 2. Sunday Marks Uploaded (`POST /webhook/sunday-marks-uploaded`)

### Request Payload
```json
{
  "request_id": "exam-req-20261206-001",
  "exam_source_type": "geniecampus_test",
  "test_id": "SUN-MATH-10CBSE-20261206",
  "exam_date": "2026-12-06",
  "class": "10",
  "board": "CBSE",
  "subject": "Mathematics",
  "subject_topic": "Quadratic Equations",
  "max_marks": 50,
  "records": [
    {
      "ia_number": "IA1001",
      "student_name": "Dummy Student 1",
      "marks_obtained": 45,
      "is_absent": false,
      "parent_phone": "+919000000001",
      "student_phone": "+919000000002"
    },
    {
      "ia_number": "IA1002",
      "student_name": "Dummy Student 2",
      "marks_obtained": 0,
      "is_absent": false,
      "parent_phone": "+919000000003",
      "student_phone": "+919000000004"
    },
    {
      "ia_number": "IA1003",
      "student_name": "Dummy Student 3",
      "marks_obtained": null,
      "is_absent": true,
      "parent_phone": "+919000000005",
      "student_phone": "+919000000006"
    }
  ]
}
```

### Field Validation
- `exam_source_type`: `'geniecampus_test'` or `'phase2_independent'`.
- `test_id`: Required non-empty string (must exist in `tests.test_code` when `exam_source_type = 'geniecampus_test'`).
- `max_marks`: Required number `> 0`.
- `records`: Non-empty array. Each item:
  - `ia_number`: Required, exists in `students.roll_no`.
  - Absent if `is_absent === true` OR `String(marks_obtained).trim().toUpperCase() === 'A'`.
  - Present: `marks_obtained` must be a valid number `0 <= marks_obtained <= max_marks` (`0` is valid present score, NOT absent).

---

## 3. Approved Leave Request & Decision

### `POST /webhook/leave-request`
```json
{
  "ia_number": "IA1001",
  "start_date": "2026-12-06",
  "end_date": "2026-12-06",
  "subject_id": null,
  "reason": "Medical appointment",
  "requested_by": "parent"
}
```

### `POST /webhook/leave-decision`
```json
{
  "leave_id": 1,
  "decision": "Approved",
  "reviewed_by": "COORD01",
  "review_note": "Approved by Academic Coordinator"
}
```
(`decision` must be `Approved` or `Rejected`.)

---

## 4. WhatsApp Delivery Status Callback (`POST /webhook/whatsapp-status`)

Normalized callback payload from WAHA (`message.ack`) or Evolution API (`MESSAGES_UPDATE`):
```json
{
  "provider": "waha",
  "gateway_message_id": "true_919000000001@c.us_3EB0...",
  "ack_status": "delivered",
  "timestamp": "2026-12-06T10:30:05+05:30"
}
```
Maps to `phase2_whatsapp_dispatch.delivery_status` (`sent`, `delivered`, `read`, `failed`).
