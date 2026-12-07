# Safe Post-Import Binding Procedure (n8n 3.4.4 — Phase 2)

> **Isolation Rule**: Only import into the approved testing n8n instance connected to Railway `intellekt-testing` (`Postgres`). **NEVER** bind credentials pointing to `trustworthy-unity` or Phase 1 production sheets/WhatsApp accounts without explicit production approval. Keep `WHATSAPP_DRY_RUN=true` until controlled integration testing is approved.

Because the repository workflow JSON files (`workflows/wf1_*.json` – `workflows/wf8_*.json`) are portable source exports without instance-specific n8n IDs, you **must** bind credentials, sub-workflow IDs, and error-workflow IDs after importing into n8n.

---

## 1. Create & Verify Credentials First

Before importing workflows, create (or verify) the two n8n credentials and record their real n8n credential IDs (`<PG_CRED_ID>` and `<GSHEET_CRED_ID>`):

1. **PostgreSQL (`postgres`)**
   - Display name in workflow JSONs: `Intellekt Testing Postgres` (placeholder ID: `POSTGRES_PHASE2_CREDENTIAL`)
   - Target guardrails:
     - Project: `intellekt-testing` ONLY
     - Database: `railway`
     - Host/Port: verified `intellekt-testing` Postgres endpoint (`shortline.proxy.rlwy.net:34052` or verified internal runtime host) with SSL enabled (`config/intellekt-testing-pg-root.crt`)
2. **Google Sheets OAuth2 (`googleSheetsOAuth2Api`)**
   - Display name in workflow JSONs: `Google Sheets Phase 2` (placeholder ID: `GOOGLE_SHEETS_CREDENTIAL`)
   - Scope: Phase 2 tabs only (`Attendance_Log`, `Exam_Tracker`) on the approved testing spreadsheet ID (`GOOGLE_SPREADSHEET_ID`). Do **not** grant or write to Phase 1 tabs.

---

## 2. Import Workflows in Dependency Order

Import workflows in **bottom-up dependency order** (keeping all workflows **inactive** during binding) and record each n8n-assigned workflow ID:

1. **WF8**: `workflows/wf8_error_handling_monitoring.json` → record `<WF8_ID>`
2. **Leaf sub-workflows**:
   - **WF2**: `workflows/wf2_absentee_whatsapp_notifications.json` → record `<WF2_ID>`
   - **WF3**: `workflows/wf3_low_attendance_monitoring.json` → record `<WF3_ID>`
   - **WF6**: `workflows/wf6_whatsapp_scorecard_dispatch.json` → record `<WF6_ID>`
   - **WF7**: `workflows/wf7_retest_and_remedial_management.json` → record `<WF7_ID>`
3. **Intermediate sub-workflow**:
   - **WF5**: `workflows/wf5_pdf_scorecard_generation.json` → record `<WF5_ID>`
4. **Top-level webhook orchestrators**:
   - **WF1**: `workflows/wf1_attendance_submission.json` → record `<WF1_ID>`
   - **WF4**: `workflows/wf4_sunday_exam_marks_processing.json` → record `<WF4_ID>`

---

## 3. Bind PostgreSQL Credentials (`POSTGRES_PHASE2_CREDENTIAL` → `<PG_CRED_ID>`)

Verify every Postgres node in **WF1–WF8** is bound to the real `Intellekt Testing Postgres` credential (`<PG_CRED_ID>`):

| Workflow | Node IDs (`n8n-nodes-base.postgres`) |
|---|---|
| **WF1** | `wf1-sess-insert`, `wf1-pg-insert`, `wf1-record-sheet` |
| **WF2** | `wf2-fetch-context`, `wf2-reserve-dispatch`, `wf2-record-dispatch`, `wf2-update-log`, `wf2-update-log-dryrun` |
| **WF3** | `wf3-compute`, `wf3-open-alert`, `wf3-resolve-alert`, `wf3-notify-coord` |
| **WF4** | `wf4-pg-insert`, `wf4-record-sheet` |
| **WF5** | `wf5-mark-pdf` |
| **WF6** | `wf6-contacts`, `wf6-reserve`, `wf6-record-dispatch`, `wf6-ack-update` |
| **WF7** | `wf7-load-policy`, `wf7-insert-action`, `wf7-log-notify`, `wf7-record-delivery` |
| **WF8** | `wf8-pg-insert` |

Save each workflow after re-binding and confirm no node still references `POSTGRES_PHASE2_CREDENTIAL`.

---

## 4. Bind Google Sheets Credentials (`GOOGLE_SHEETS_CREDENTIAL` → `<GSHEET_CRED_ID>`)

Bind both Google Sheets nodes to the real `Google Sheets Phase 2` OAuth2 credential (`<GSHEET_CRED_ID>`):

- **WF1**: `wf1-gsheet-append` (`Sync Row to Attendance_Log Sheet`)
- **WF4**: `wf4-gsheet` (`Sync Row to Exam_Tracker Sheet`)

Confirm `GOOGLE_SPREADSHEET_ID`, `GOOGLE_SHEET_ATTENDANCE_TAB`, and `GOOGLE_SHEET_EXAM_TAB` point to the testing spreadsheet/tabs and exact Row 1 headers exist before activating WF1 or WF4.

---

## 5. Bind WF8 Error Workflow References (`WF8_ERROR_HANDLING_MONITORING` → `<WF8_ID>`)

In n8n workflow **Settings → Error Workflow**, update **all seven** workflows (**WF1–WF7**) from the placeholder `"WF8_ERROR_HANDLING_MONITORING"` to the actual imported WF8 workflow (`<WF8_ID>` / `Phase 2 - WF8 Error Handling and Execution Monitoring`):

- WF1 (`Phase 2 - WF1 Attendance Submission`)
- WF2 (`Phase 2 - WF2 Absentee WhatsApp Notifications`)
- WF3 (`Phase 2 - WF3 Low Attendance Monitoring`)
- WF4 (`Phase 2 - WF4 Sunday Exam Marks Processing`)
- WF5 (`Phase 2 - WF5 PDF Scorecard Generation`)
- WF6 (`Phase 2 - WF6 WhatsApp Scorecard Dispatch`)
- WF7 (`Phase 2 - WF7 Re-test and Remedial Management`)

*(WF8 itself must NOT set `errorWorkflow` so it cannot recurse on itself.)*

---

## 6. Bind Execute Workflow Nodes (`mode: "name"` → real workflow IDs)

Replace placeholder `workflowId` (`mode: "name"`) on all five `n8n-nodes-base.executeWorkflow` nodes with the real n8n workflow ID (`mode: "id"` or selector `list` bound to the real ID):

| Caller Workflow | Node ID | Node Name | Target Workflow | Target ID |
|---|---|---|---|---|
| **WF1** | `wf1-call-wf3` | `Trigger WF3 Low Attendance Check` | `Phase 2 - WF3 Low Attendance Monitoring` | `<WF3_ID>` |
| **WF1** | `wf1-call-wf2` | `Trigger WF2 Absentee Notification` | `Phase 2 - WF2 Absentee WhatsApp Notifications` | `<WF2_ID>` |
| **WF4** | `wf4-call-wf5` | `Trigger WF5 Scorecard Generation` | `Phase 2 - WF5 PDF Scorecard Generation` | `<WF5_ID>` |
| **WF4** | `wf4-call-wf7` | `Trigger WF7 Re-test & Remedial Management` | `Phase 2 - WF7 Re-test and Remedial Management` | `<WF7_ID>` |
| **WF5** | `wf5-call-wf6` | `Trigger WF6 Scorecard Dispatch` | `Phase 2 - WF6 WhatsApp Scorecard Dispatch` | `<WF6_ID>` |

---

## 7. Pre-Activation Verification Checklist

1. **Zero placeholder IDs remain** in exported/saved workflows (`POSTGRES_PHASE2_CREDENTIAL`, `GOOGLE_SHEETS_CREDENTIAL`, `WF8_ERROR_HANDLING_MONITORING`, or `executeWorkflow` with `mode: "name"`).
2. **Safety mode confirmed**: `WHATSAPP_DRY_RUN=true` and `WHATSAPP_PROVIDER=dry_run` in the n8n container environment.
3. **IF node validation**: Open at least one IF node per workflow in n8n 3.4.4 UI and confirm condition rules render cleanly with `typeValidation: strict` and `operator.type: boolean`.
4. **Controlled test before activation**:
   - Trigger WF8 with a manual/test error containing a fake secret and phone number and confirm `phase2_error_logs` stores `[REDACTED]` / `******<last4>` while preserving ISO dates.
   - Run WF1 → WF3 → WF2 and WF4 → WF5 → WF6 / WF7 using dummy student data (`IA9001`+) only after PostgreSQL migrations and required n8n runtime env vars are verified.
