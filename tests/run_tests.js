const assert = require('assert');
const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const tls = require('tls');

const core = require('../src/phase2_core');
const migrate = require('../db/migrate');
const liveRunner = require('../db/run-migrations-live');

const ROOT = path.resolve(__dirname, '..');
let passed = 0;
let failed = 0;

function runTest(name, fn) {
  try {
    const out = fn();
    if (out && typeof out.then === 'function') {
      throw new Error('Async test must use runAsyncTest');
    }
    passed += 1;
    console.log(`PASS: ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL: ${name}\n  -> ${err.message}`);
  }
}

const asyncTests = [];
function runAsyncTest(name, fn) {
  asyncTests.push({ name, fn });
}

const attFixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'payloads', 'attendance_scenarios.json'), 'utf8'));
const examFixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'payloads', 'exam_scenarios.json'), 'utf8'));
const scorecardTpl = fs.readFileSync(path.join(ROOT, 'templates', 'scorecard.html'), 'utf8');

// 1. Board & Batch Normalization
runTest('Board normalization handles Stateboard vs State Board consistently', () => {
  assert.strictEqual(core.normalizeBoard('Stateboard'), 'State Board');
  assert.strictEqual(core.normalizeBoard('state board '), 'State Board');
  assert.strictEqual(core.normalizeBoard('CBSE'), 'CBSE');
  assert.strictEqual(
    core.deriveBatchCode({ className: '12', board: 'Stateboard', batchName: 'Regular Batch' }),
    '12-STATE_BOARD-REG'
  );
});

// 2. Attendance Idempotency Key (Date + Batch + Subject + Session + IA_Number)
runTest('Attendance ID distinguishes multiple subjects & multiple sessions on same date', () => {
  const ids = attFixture.scenarios.map((s) =>
    core.buildAttendanceId({
      date: s.date,
      batchCode: s.batch_code,
      subject: s.subject,
      sessionId: s.session_id,
      iaNumber: s.student_ia_number,
    })
  );
  assert.strictEqual(ids[0], '20261206-10_CBSE_REG-MATHEMATICS-S1-IA9001');
  assert.strictEqual(ids[1], '20261206-10_CBSE_REG-MATHEMATICS-S2-IA9001');
  assert.strictEqual(ids[2], '20261206-10_CBSE_REG-PHYSICS-S1-IA9001');
  assert.strictEqual(new Set(ids).size, 4);
});

// 3. Approved Leave -> Excused_Leave & Configurable Calculation
runTest('Absent with approved leave resolves to Excused_Leave and excludes from Option A denominator', () => {
  const effNoLeave = core.resolveEffectiveAttendanceStatus('Absent', false);
  const effWithLeave = core.resolveEffectiveAttendanceStatus('Absent', true);
  assert.strictEqual(effNoLeave, 'Absent');
  assert.strictEqual(effWithLeave, 'Excused_Leave');

  // 4 sessions: 2 Present_Offline, 1 Present_Online, 1 Absent->Excused_Leave => 3/(4-1) = 100%
  const statsOptA = core.calculateAttendanceStats([
    { effective_status: 'Present_Offline' },
    { effective_status: 'Present_Online' },
    { effective_status: 'Present_Offline' },
    { effective_status: effWithLeave },
  ]);
  assert.strictEqual(statsOptA.denominator_classes, 3);
  assert.strictEqual(statsOptA.percentage, 100);
  assert.strictEqual(statsOptA.below_threshold, false);

  // If 3 present + 1 unexcused absent => 3/4 = 75% (< 80% threshold)
  const statsLow = core.calculateAttendanceStats([
    { effective_status: 'Present_Offline' },
    { effective_status: 'Present_Online' },
    { effective_status: 'Present_Offline' },
    { effective_status: 'Absent' },
  ]);
  assert.strictEqual(statsLow.percentage, 75);
  assert.strictEqual(statsLow.below_threshold, true);

  // Configurable Option B/C (include excused in denominator): 3/4 = 75%
  const statsIncExcused = core.calculateAttendanceStats(
    [
      { effective_status: 'Present_Offline' },
      { effective_status: 'Present_Online' },
      { effective_status: 'Present_Offline' },
      { effective_status: 'Excused_Leave' },
    ],
    { exclude_excused_from_denominator: false }
  );
  assert.strictEqual(statsIncExcused.denominator_classes, 4);
  assert.strictEqual(statsIncExcused.percentage, 75);
});

// 3b. batch_conducted_sessions & subject_wise vs overall Low-Attendance Logic
runTest('batch_conducted_sessions includes explicit Absent AND unlogged missing sessions in denominator per subject', () => {
  const conductedSessions = [
    // Mathematics: 5 sessions conducted for 10-CBSE-REG
    { session_key: '20261201-10_CBSE_REG-MATHEMATICS-S1', batch_code: '10-CBSE-REG', subject_code: 'MATHEMATICS' },
    { session_key: '20261202-10_CBSE_REG-MATHEMATICS-S1', batch_code: '10-CBSE-REG', subject_code: 'MATHEMATICS' },
    { session_key: '20261203-10_CBSE_REG-MATHEMATICS-S1', batch_code: '10-CBSE-REG', subject_code: 'MATHEMATICS' },
    { session_key: '20261204-10_CBSE_REG-MATHEMATICS-S1', batch_code: '10-CBSE-REG', subject_code: 'MATHEMATICS' },
    { session_key: '20261205-10_CBSE_REG-MATHEMATICS-S1', batch_code: '10-CBSE-REG', subject_code: 'MATHEMATICS' },
    // Physics: 4 sessions conducted for 10-CBSE-REG
    { session_key: '20261201-10_CBSE_REG-PHYSICS-S1', batch_code: '10-CBSE-REG', subject_code: 'PHYSICS' },
    { session_key: '20261202-10_CBSE_REG-PHYSICS-S1', batch_code: '10-CBSE-REG', subject_code: 'PHYSICS' },
    { session_key: '20261203-10_CBSE_REG-PHYSICS-S1', batch_code: '10-CBSE-REG', subject_code: 'PHYSICS' },
    { session_key: '20261204-10_CBSE_REG-PHYSICS-S1', batch_code: '10-CBSE-REG', subject_code: 'PHYSICS' },
    // Unrelated batch session (must NOT affect 10-CBSE-REG)
    { session_key: '20261201-12_CBSE_REG-MATHEMATICS-S1', batch_code: '12-CBSE-REG', subject_code: 'MATHEMATICS' },
  ];

  // Dummy student IA9001:
  // Math: 3 Present, 1 Explicit Absent, 1 Unlogged/Missing => 3 / 5 = 60.00% (< 80% ALERT!)
  // Physics: 3 Present, 1 Excused_Leave => 3 / (4 - 1) = 100.00% (>= 80% OK!)
  const studentLogs = [
    { ia_number: 'IA9001', session_key: '20261201-10_CBSE_REG-MATHEMATICS-S1', effective_status: 'Present_Offline' },
    { ia_number: 'IA9001', session_key: '20261202-10_CBSE_REG-MATHEMATICS-S1', effective_status: 'Present_Online' },
    { ia_number: 'IA9001', session_key: '20261203-10_CBSE_REG-MATHEMATICS-S1', effective_status: 'Present_Offline' },
    { ia_number: 'IA9001', session_key: '20261204-10_CBSE_REG-MATHEMATICS-S1', effective_status: 'Absent' },
    // 20261205 Mathematics deliberately unlogged to verify missing session is still counted as absent!
    { ia_number: 'IA9001', session_key: '20261201-10_CBSE_REG-PHYSICS-S1', effective_status: 'Present_Offline' },
    { ia_number: 'IA9001', session_key: '20261202-10_CBSE_REG-PHYSICS-S1', effective_status: 'Present_Offline' },
    { ia_number: 'IA9001', session_key: '20261203-10_CBSE_REG-PHYSICS-S1', effective_status: 'Present_Online' },
    { ia_number: 'IA9001', session_key: '20261204-10_CBSE_REG-PHYSICS-S1', effective_status: 'Excused_Leave' },
  ];

  const subjectWise = core.calculateBatchConductedAttendanceStats({
    iaNumber: 'IA9001',
    batchCode: '10-CBSE-REG',
    enrolledSubjects: ['MATHEMATICS', 'PHYSICS'],
    enrolments: [
      { ia_number: 'IA9001', subject_code: 'MATHEMATICS', enrolled_from: '2026-12-01' },
      { ia_number: 'IA9001', subject_code: 'PHYSICS', enrolled_from: '2026-12-01' },
    ],
    conductedSessions,
    studentAttendanceLogs: studentLogs,
    policy: { low_attendance_scope: 'subject_wise', exclude_excused_from_denominator: true, low_attendance_threshold_pct: 80 },
  });

  const bySubj = Object.fromEntries(subjectWise.map((r) => [r.subject_code, r]));
  assert.strictEqual(bySubj.MATHEMATICS.total_conducted, 5);
  assert.strictEqual(bySubj.MATHEMATICS.unlogged_absent, 1);
  assert.strictEqual(bySubj.MATHEMATICS.absent_classes, 2);
  assert.strictEqual(bySubj.MATHEMATICS.denominator_classes, 5);
  assert.strictEqual(bySubj.MATHEMATICS.percentage, 60);
  assert.strictEqual(bySubj.MATHEMATICS.below_threshold, true);

  assert.strictEqual(bySubj.PHYSICS.total_conducted, 4);
  assert.strictEqual(bySubj.PHYSICS.excused_classes, 1);
  assert.strictEqual(bySubj.PHYSICS.denominator_classes, 3);
  assert.strictEqual(bySubj.PHYSICS.percentage, 100);
  assert.strictEqual(bySubj.PHYSICS.below_threshold, false);

  // Also verify configurable 'overall' mode: (3+3) / (9 - 1) = 6 / 8 = 75.00% (< 80% ALERT!)
  const overall = core.calculateBatchConductedAttendanceStats({
    iaNumber: 'IA9001',
    batchCode: '10-CBSE-REG',
    enrolledSubjects: ['MATHEMATICS', 'PHYSICS'],
    enrolments: [
      { ia_number: 'IA9001', subject_code: 'MATHEMATICS', enrolled_from: '2026-12-01' },
      { ia_number: 'IA9001', subject_code: 'PHYSICS', enrolled_from: '2026-12-01' },
    ],
    conductedSessions,
    studentAttendanceLogs: studentLogs,
    policy: { low_attendance_scope: 'overall', exclude_excused_from_denominator: true, low_attendance_threshold_pct: 80 },
  });
  assert.strictEqual(overall.length, 1);
  assert.strictEqual(overall[0].subject_code, 'ALL');
  assert.strictEqual(overall[0].denominator_classes, 8);
  assert.strictEqual(overall[0].percentage, 75);
  assert.strictEqual(overall[0].below_threshold, true);
});

// 3c. Required Specific Attendance Edge Cases (Zero-submission session, Partial submission, Late Enrolment, Approved Leave)
runTest('Conducted session with ZERO attendance submissions counts as absent for eligible enrolled students', () => {
  const conductedSessions = [
    { session_key: '20261201-10_CBSE_REG-MATHEMATICS-S1', session_date: '2026-12-01', batch_code: '10-CBSE-REG', subject_code: 'MATHEMATICS' },
    { session_key: '20261202-10_CBSE_REG-MATHEMATICS-S1', session_date: '2026-12-02', batch_code: '10-CBSE-REG', subject_code: 'MATHEMATICS' },
  ];
  const enrolments = [{ ia_number: 'IA9010', subject_code: 'MATHEMATICS', enrolled_from: '2026-12-01', is_active: true }];
  const stats = core.calculateBatchConductedAttendanceStats({
    iaNumber: 'IA9010',
    batchCode: '10-CBSE-REG',
    enrolledSubjects: ['MATHEMATICS'],
    enrolments,
    conductedSessions,
    studentAttendanceLogs: [], // ZERO submissions
    policy: { low_attendance_scope: 'subject_wise', exclude_excused_from_denominator: true, low_attendance_threshold_pct: 80 },
  });
  assert.strictEqual(stats.length, 1);
  assert.strictEqual(stats[0].total_conducted, 2);
  assert.strictEqual(stats[0].unlogged_absent, 2);
  assert.strictEqual(stats[0].denominator_classes, 2);
  assert.strictEqual(stats[0].percentage, 0);
  assert.strictEqual(stats[0].below_threshold, true);
});

runTest('Session with partial attendance counts submitted student present and missing student absent', () => {
  const conductedSessions = [
    { session_key: '20261201-10_CBSE_REG-PHYSICS-S1', session_date: '2026-12-01', batch_code: '10-CBSE-REG', subject_code: 'PHYSICS' },
  ];
  const logs = [
    { ia_number: 'IA9011', session_key: '20261201-10_CBSE_REG-PHYSICS-S1', effective_status: 'Present_Offline' },
    // IA9012 has NO row for this session
  ];
  const resPresent = core.calculateBatchConductedAttendanceStats({
    iaNumber: 'IA9011',
    batchCode: '10-CBSE-REG',
    enrolledSubjects: ['PHYSICS'],
    enrolments: [{ ia_number: 'IA9011', subject_code: 'PHYSICS', enrolled_from: '2026-12-01' }],
    conductedSessions,
    studentAttendanceLogs: logs,
  });
  const resMissing = core.calculateBatchConductedAttendanceStats({
    iaNumber: 'IA9012',
    batchCode: '10-CBSE-REG',
    enrolledSubjects: ['PHYSICS'],
    enrolments: [{ ia_number: 'IA9012', subject_code: 'PHYSICS', enrolled_from: '2026-12-01' }],
    conductedSessions,
    studentAttendanceLogs: logs,
  });
  assert.strictEqual(resPresent[0].percentage, 100);
  assert.strictEqual(resMissing[0].unlogged_absent, 1);
  assert.strictEqual(resMissing[0].percentage, 0);
});

runTest('Student enrolled after earlier sessions is NOT penalized for sessions before enrolled_from', () => {
  const conductedSessions = [
    { session_key: '20261101-10_CBSE_REG-MATHEMATICS-S1', session_date: '2026-11-01', batch_code: '10-CBSE-REG', subject_code: 'MATHEMATICS' },
    { session_key: '20261108-10_CBSE_REG-MATHEMATICS-S1', session_date: '2026-11-08', batch_code: '10-CBSE-REG', subject_code: 'MATHEMATICS' },
    { session_key: '20261201-10_CBSE_REG-MATHEMATICS-S1', session_date: '2026-12-01', batch_code: '10-CBSE-REG', subject_code: 'MATHEMATICS' },
    { session_key: '20261208-10_CBSE_REG-MATHEMATICS-S1', session_date: '2026-12-08', batch_code: '10-CBSE-REG', subject_code: 'MATHEMATICS' },
  ];
  const enrolments = [{ ia_number: 'IA9013', subject_code: 'MATHEMATICS', enrolled_from: '2026-12-01' }];
  const logs = [
    { ia_number: 'IA9013', session_key: '20261201-10_CBSE_REG-MATHEMATICS-S1', effective_status: 'Present_Offline' },
    { ia_number: 'IA9013', session_key: '20261208-10_CBSE_REG-MATHEMATICS-S1', effective_status: 'Present_Online' },
  ];
  const stats = core.calculateBatchConductedAttendanceStats({
    iaNumber: 'IA9013',
    batchCode: '10-CBSE-REG',
    enrolledSubjects: ['MATHEMATICS'],
    enrolments,
    conductedSessions,
    studentAttendanceLogs: logs,
  });
  assert.strictEqual(stats[0].total_conducted, 2);
  assert.strictEqual(stats[0].present_classes, 2);
  assert.strictEqual(stats[0].percentage, 100);
  assert.strictEqual(stats[0].below_threshold, false);
});

runTest('Approved leave excludes unlogged AND logged-absent conducted sessions from denominator', () => {
  const conductedSessions = [
    { session_key: '20261201-10_CBSE_REG-PHYSICS-S1', session_date: '2026-12-01', batch_code: '10-CBSE-REG', subject_code: 'PHYSICS' },
    { session_key: '20261202-10_CBSE_REG-PHYSICS-S1', session_date: '2026-12-02', batch_code: '10-CBSE-REG', subject_code: 'PHYSICS' },
    { session_key: '20261203-10_CBSE_REG-PHYSICS-S1', session_date: '2026-12-03', batch_code: '10-CBSE-REG', subject_code: 'PHYSICS' },
  ];
  const logs = [
    { ia_number: 'IA9014', session_key: '20261201-10_CBSE_REG-PHYSICS-S1', effective_status: 'Present_Offline' },
    { ia_number: 'IA9014', session_key: '20261202-10_CBSE_REG-PHYSICS-S1', effective_status: 'Excused_Leave' },
    // 2026-12-03 unlogged, but covered by approved leave below
  ];
  const approvedLeaves = [
    { ia_number: 'IA9014', status: 'Approved', start_date: '2026-12-03', end_date: '2026-12-03', subject_code: null },
  ];
  const stats = core.calculateBatchConductedAttendanceStats({
    iaNumber: 'IA9014',
    batchCode: '10-CBSE-REG',
    enrolledSubjects: ['PHYSICS'],
    enrolments: [{ ia_number: 'IA9014', subject_code: 'PHYSICS', enrolled_from: '2026-12-01' }],
    conductedSessions,
    studentAttendanceLogs: logs,
    approvedLeaves,
  });
  assert.strictEqual(stats[0].total_conducted, 3);
  assert.strictEqual(stats[0].excused_classes, 2);
  assert.strictEqual(stats[0].denominator_classes, 1);
  assert.strictEqual(stats[0].percentage, 100);
});

// 4. Sunday Exam Processing (Absent vs Zero, Ranking 1,1,3, Average, Trend)
runTest('Sunday exam batch separates zero score from absent, ranks 1,1,3, excludes absent from average', () => {
  const results = core.processSundayExamBatch(examFixture, examFixture.prior_history);
  const byIa = Object.fromEntries(results.map((r) => [r.ia_number, r]));

  // Full marks (50/50) -> Rank 1
  assert.strictEqual(byIa.IA9001.percentage, 100);
  assert.strictEqual(byIa.IA9001.batch_rank, 1);
  assert.strictEqual(byIa.IA9001.remedial_flag, 'NONE');
  assert.strictEqual(byIa.IA9001.trend_last_3.length, 3);
  assert.strictEqual(byIa.IA9001.normalized_board, 'State Board');

  // Tied marks (40/50 & 40/50) -> Rank 2, Rank 2, next is Rank 4 (Standard Competition Ranking 1,2,2,4)
  assert.strictEqual(byIa.IA9002.batch_rank, 2);
  assert.strictEqual(byIa.IA9003.batch_rank, 2);
  assert.strictEqual(byIa.IA9004.batch_rank, 4);
  assert.strictEqual(byIa.IA9004.percentage, 40);
  assert.strictEqual(byIa.IA9004.remedial_flag, 'REMEDIAL_CLASS');

  // Zero score (0/50) is PRESENT, ranked 5, percentage 0, included in average, REMEDIAL_CLASS
  assert.strictEqual(byIa.IA9005.is_absent, false);
  assert.strictEqual(byIa.IA9005.marks_obtained, 0);
  assert.strictEqual(byIa.IA9005.percentage, 0);
  assert.strictEqual(byIa.IA9005.batch_rank, 5);
  assert.strictEqual(byIa.IA9005.remedial_flag, 'REMEDIAL_CLASS');

  // Absent -> NULL marks/percentage/rank, RETEST_REQUIRED, excluded from batch average
  assert.strictEqual(byIa.IA9006.is_absent, true);
  assert.strictEqual(byIa.IA9006.marks_obtained, null);
  assert.strictEqual(byIa.IA9006.percentage, null);
  assert.strictEqual(byIa.IA9006.batch_rank, null);
  assert.strictEqual(byIa.IA9006.remedial_flag, 'RETEST_REQUIRED');

  // Average over 5 present students: (100 + 80 + 80 + 40 + 0) / 5 = 60.00
  assert.strictEqual(byIa.IA9001.batch_average, 60);
});

runTest('Exam validation rejects invalid max_marks and out-of-range marks', () => {
  assert.throws(() => core.processSundayExamBatch({ ...examFixture, max_marks: 0 }), /positive/);
  assert.throws(
    () =>
      core.processSundayExamBatch({
        ...examFixture,
        records: [{ ia_number: 'IA9001', student_name: 'X', marks_obtained: 60, is_absent: false }],
      }),
    /Invalid marks/
  );
});

// 5. WhatsApp Phone Normalization, Idempotency Key & PII Sanitization
runTest('Phone normalization handles 10-digit, 0-prefix, spaces, and rejects invalid numbers', () => {
  assert.deepStrictEqual(core.normalizePhoneE164('9000000001'), { valid: true, e164: '+919000000001' });
  assert.deepStrictEqual(core.normalizePhoneE164('09000000004'), { valid: true, e164: '+919000000004' });
  assert.deepStrictEqual(core.normalizePhoneE164('+91 90000-00003'), { valid: true, e164: '+919000000003' });
  assert.strictEqual(core.normalizePhoneE164('12345').valid, false);
});

runTest('WhatsApp idempotency keys differentiate recipient_role and message_type', () => {
  const kParent = core.buildWhatsAppIdempotencyKey({
    workflow: 'wf6',
    recordKey: 'DUMMY-SUN-MATH-20261206',
    iaNumber: 'IA9001',
    recipientRole: 'parent',
    messageType: 'scorecard_pdf',
  });
  const kStudent = core.buildWhatsAppIdempotencyKey({
    workflow: 'wf6',
    recordKey: 'DUMMY-SUN-MATH-20261206',
    iaNumber: 'IA9001',
    recipientRole: 'student',
    messageType: 'scorecard_pdf',
  });
  assert.notStrictEqual(kParent, kStudent);
  assert.ok(kParent.includes(':PARENT:SCORECARD_PDF'));
  assert.ok(kStudent.includes(':STUDENT:SCORECARD_PDF'));
});

runTest('Error sanitizer redacts DB URLs, tokens, secrets, and full phone numbers', () => {
  const dirty = {
    error: 'Connection failed postgres://postgres:supersecret@db.railway.internal:5432/railway for +919876543210',
    authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.secret',
    parent_phone: '+919876543210',
    webhook_secret: 'my-secret-value',
  };
  const clean = core.sanitizeTextAndContext(dirty);
  const serialized = JSON.stringify(clean);
  assert.ok(!serialized.includes('supersecret'));
  assert.ok(!serialized.includes('9876543210'));
  assert.ok(!serialized.includes('eyJhbGciOiJIUzI1NiJ9'));
  assert.ok(!serialized.includes('my-secret-value'));
  assert.strictEqual(clean.authorization, '[REDACTED]');
  assert.strictEqual(clean.parent_phone, '******3210');
});

// 6. HTML Scorecard Rendering
runTest('Scorecard HTML renders student metrics, placeholder logo, and 3-exam trend safely', () => {
  const results = core.processSundayExamBatch(examFixture, examFixture.prior_history);
  const html = core.renderScorecardHtml(scorecardTpl, results[0]);
  assert.ok(html.includes('Dummy Topper A'));
  assert.ok(html.includes('IA9001'));
  assert.ok(html.includes('50 / 50'));
  assert.ok(html.includes('100%'));
  assert.ok(html.includes('#1'));
  assert.ok(html.includes('60%'));
  assert.ok(html.includes('Polynomials'));
  assert.ok(html.includes('LOGO PENDING'));
});

// 7. Static Validation of Workflows (WF1-WF8) & SQL Migrations
function parseStrictJsonNoDups(rawText, label = 'JSON') {
  let pos = 0;
  const skipWs = () => {
    while (pos < rawText.length && /[\s]/.test(rawText[pos])) pos += 1;
  };
  const parseStr = () => {
    const start = pos;
    pos += 1;
    while (pos < rawText.length) {
      const ch = rawText[pos];
      if (ch === '\\') {
        pos += rawText[pos + 1] === 'u' ? 6 : 2;
        continue;
      }
      if (ch === '"') {
        pos += 1;
        return JSON.parse(rawText.slice(start, pos));
      }
      pos += 1;
    }
    throw new Error(`Unterminated JSON string in ${label}`);
  };
  const parseVal = () => {
    skipWs();
    const ch = rawText[pos];
    if (ch === '"') return parseStr();
    if (ch === '{') {
      pos += 1;
      const obj = {};
      const seen = new Set();
      skipWs();
      if (rawText[pos] === '}') {
        pos += 1;
        return obj;
      }
      while (pos < rawText.length) {
        skipWs();
        const key = parseStr();
        if (seen.has(key)) throw new Error(`Duplicate JSON key in ${label}: "${key}"`);
        seen.add(key);
        skipWs();
        if (rawText[pos] !== ':') throw new Error(`Expected ':' after "${key}" in ${label}`);
        pos += 1;
        obj[key] = parseVal();
        skipWs();
        if (rawText[pos] === '}') {
          pos += 1;
          return obj;
        }
        if (rawText[pos] !== ',') throw new Error(`Expected ',' or '}' after "${key}" in ${label}`);
        pos += 1;
      }
      throw new Error(`Unterminated JSON object in ${label}`);
    }
    if (ch === '[') {
      pos += 1;
      const arr = [];
      skipWs();
      if (rawText[pos] === ']') {
        pos += 1;
        return arr;
      }
      while (pos < rawText.length) {
        arr.push(parseVal());
        skipWs();
        if (rawText[pos] === ']') {
          pos += 1;
          return arr;
        }
        if (rawText[pos] !== ',') throw new Error(`Expected ',' or ']' in ${label}`);
        pos += 1;
      }
      throw new Error(`Unterminated JSON array in ${label}`);
    }
    const m = /^(?:true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(rawText.slice(pos));
    if (!m) throw new Error(`Malformed JSON in ${label} near "${rawText.slice(pos, pos + 20)}"`);
    pos += m[0].length;
    return JSON.parse(m[0]);
  };
  const out = parseVal();
  skipWs();
  if (pos !== rawText.length) throw new Error(`Trailing non-whitespace characters in ${label}`);
  return out;
}

runTest('All 8 n8n workflow JSONs are valid, connected, and free of hardcoded secrets', () => {
  // Confirm strict parser catches duplicate nested/node properties before JSON.parse could silently overwrite them
  assert.throws(
    () => parseStrictJsonNoDups('{"parameters":{"jsCode":"old","jsCode":"new"}}', 'dup-check'),
    /Duplicate JSON key in dup-check: "jsCode"/
  );
  assert.throws(
    () => parseStrictJsonNoDups('{"a":1,"nested":{"k":1,"k":2}}', 'dup-nested'),
    /Duplicate JSON key in dup-nested: "k"/
  );

  const wfDir = path.join(ROOT, 'workflows');
  const files = fs.readdirSync(wfDir).filter((f) => f.endsWith('.json'));
  assert.strictEqual(files.length, 8);
  for (const file of files) {
    const raw = fs.readFileSync(path.join(wfDir, file), 'utf8');
    const wf = parseStrictJsonNoDups(raw, file);
    assert.ok(wf.name && Array.isArray(wf.nodes) && wf.nodes.length >= 3, `${file} missing nodes`);
    assert.ok(wf.connections && typeof wf.connections === 'object', `${file} missing connections`);
    assert.ok(!raw.includes('trustworthy-unity'), `${file} must not reference trustworthy-unity`);
    if (!file.startsWith('wf8_')) {
      assert.strictEqual(wf.settings?.errorWorkflow, 'WF8_ERROR_HANDLING_MONITORING', `${file} missing WF8 errorWorkflow`);
    }
  }
});

runTest('All SQL migrations have up/down pairs, zero ON DELETE CASCADE, and no trustworthy-unity refs', () => {
  const migDir = path.join(ROOT, 'db', 'migrations');
  const files = fs.readdirSync(migDir);
  const ups = files.filter((f) => f.endsWith('.up.sql'));
  assert.strictEqual(ups.length, 5);
  for (const up of ups) {
    const down = up.replace('.up.sql', '.down.sql');
    assert.ok(files.includes(down), `Missing rollback file ${down}`);
    const sql = fs.readFileSync(path.join(migDir, up), 'utf8');
    assert.ok(!/ON\s+DELETE\s+CASCADE/i.test(sql), `${up} must NOT use ON DELETE CASCADE`);
  }
});

runTest('Migration runner detects checksum mismatch, partial tables, already-applied skips, and blocks trustworthy-unity', () => {
  const migDir = path.join(ROOT, 'db', 'migrations');
  // 1. Clean plan applies all 5
  const cleanPlan = migrate.buildMigrationPlan({ migrationsDir: migDir, appliedRows: [], existingTables: [] });
  assert.strictEqual(cleanPlan.length, 5);
  assert.ok(cleanPlan.every((p) => p.action === 'APPLY'));

  // 2. Matching checksum skips already applied
  const partialApplied = migrate.buildMigrationPlan({
    migrationsDir: migDir,
    appliedRows: [{ version: '000', checksum: cleanPlan[0].checksum }],
    existingTables: ['phase2_schema_migrations'],
  });
  assert.strictEqual(partialApplied[0].action, 'SKIP_APPLIED');
  assert.strictEqual(partialApplied[1].action, 'APPLY');

  // 3. Modified previously applied migration aborts
  assert.throws(
    () =>
      migrate.buildMigrationPlan({
        migrationsDir: migDir,
        appliedRows: [{ version: '000', checksum: 'tampered_or_old_checksum' }],
        existingTables: ['phase2_schema_migrations'],
      }),
    /checksum mismatch/
  );

  // 4. Partially applied migration detection (table exists without migration record; partial 001+002)
  assert.throws(
    () =>
      migrate.buildMigrationPlan({
        migrationsDir: migDir,
        appliedRows: [{ version: '000', checksum: cleanPlan[0].checksum }],
        existingTables: ['phase2_schema_migrations', 'phase2_config'],
      }),
    /pre-existing Phase 2 table/
  );
  assert.throws(
    () =>
      migrate.buildMigrationPlan({
        migrationsDir: migDir,
        appliedRows: [
          { version: '000', checksum: cleanPlan[0].checksum },
          { version: '001', checksum: cleanPlan[1].checksum },
        ],
        existingTables: ['phase2_schema_migrations', 'phase2_config', 'phase2_student_contacts', 'phase2_approved_leave'],
      }),
    /unrecorded migration 002.*phase2_approved_leave/
  );

  // 5. Hardened target identity checks (project, projectId, service, serviceId, database, host, port)
  const validMetadata = {
    projectName: 'intellekt-testing',
    projectId: 'e6ed5fc6-c770-4d52-8ea3-726ea738e1e7',
    serviceName: 'Postgres',
    serviceId: 'c19cfa6c-5f48-4a1b-982d-a5d3491eb376',
    tcpProxyDomain: 'shortline.proxy.rlwy.net',
    tcpProxyPort: 34052,
    privateDomain: 'postgres.railway.internal',
  };
  const validCtx = {
    projectName: 'intellekt-testing',
    projectId: 'e6ed5fc6-c770-4d52-8ea3-726ea738e1e7',
    serviceName: 'Postgres',
    serviceId: 'c19cfa6c-5f48-4a1b-982d-a5d3491eb376',
    databaseUrl: 'postgres://u:p@shortline.proxy.rlwy.net:34052/railway',
    verifiedRailwayMetadata: validMetadata,
  };

  assert.doesNotThrow(() => migrate.assertSafeTargetContext(validCtx));

  // Incorrect project / service / IDs
  assert.throws(
    () => migrate.assertSafeTargetContext({ ...validCtx, projectName: 'other-project' }),
    /project must be "intellekt-testing"/
  );
  assert.throws(
    () => migrate.assertSafeTargetContext({ ...validCtx, projectId: '00000000-0000-0000-0000-000000000000' }),
    /project ID must be/
  );
  assert.throws(
    () => migrate.assertSafeTargetContext({ ...validCtx, serviceName: 'other-db' }),
    /service must be "Postgres"/
  );
  assert.throws(
    () => migrate.assertSafeTargetContext({ ...validCtx, serviceId: '11111111-1111-1111-1111-111111111111' }),
    /service ID must be/
  );

  // Incorrect database name
  assert.throws(
    () =>
      migrate.assertSafeTargetContext({
        ...validCtx,
        databaseUrl: 'postgres://u:p@shortline.proxy.rlwy.net:34052/other_db',
      }),
    /database must be "railway"/
  );

  // Incorrect hostname & port
  assert.throws(
    () =>
      migrate.assertSafeTargetContext({
        ...validCtx,
        databaseUrl: 'postgres://u:p@wrong.proxy.rlwy.net:34052/railway',
      }),
    /Unapproved database endpoint/
  );
  assert.throws(
    () =>
      migrate.assertSafeTargetContext({
        ...validCtx,
        databaseUrl: 'postgres://u:p@shortline.proxy.rlwy.net:5433/railway',
      }),
    /Unapproved database endpoint/
  );
  assert.throws(
    () =>
      migrate.assertSafeTargetContext({
        ...validCtx,
        databaseUrl: 'postgres://u:p@shortline.proxy.rlwy.net:99999/railway',
      }),
    /Invalid database URL format/
  );

  // Internal hostname rejected outside verified Railway runtime, accepted only inside verified context
  assert.throws(
    () =>
      migrate.assertSafeTargetContext({
        ...validCtx,
        databaseUrl: 'postgres://u:p@postgres.railway.internal:5432/railway',
        allowInternalRailwayRuntime: false,
      }),
    /rejected outside verified intellekt-testing Railway runtime/
  );
  assert.doesNotThrow(() =>
    migrate.assertSafeTargetContext({
      ...validCtx,
      databaseUrl: 'postgres://u:p@postgres.railway.internal:5432/railway',
      allowInternalRailwayRuntime: true,
    })
  );

  // Missing identity metadata
  assert.throws(
    () => migrate.assertSafeTargetContext({ ...validCtx, projectId: '' }),
    /project ID must be/
  );
  assert.throws(
    () => migrate.assertSafeTargetContext({ ...validCtx, serviceId: '' }),
    /service ID must be/
  );

  // trustworthy-unity blocked everywhere
  assert.throws(
    () => migrate.assertSafeTargetContext({ ...validCtx, projectName: 'trustworthy-unity' }),
    /trustworthy-unity/
  );
  assert.throws(
    () =>
      migrate.assertSafeTargetContext({
        ...validCtx,
        databaseUrl: 'postgres://u:p@trustworthy-unity.internal:5432/railway',
      }),
    /trustworthy-unity/
  );

  // 6. Env credential loader rejects env vars alone without independent metadata & never exposes password
  assert.throws(
    () =>
      migrate.loadDbConfigFromEnv({
        RAILWAY_TARGET_PROJECT: 'intellekt-testing',
        RAILWAY_TARGET_PROJECT_ID: 'e6ed5fc6-c770-4d52-8ea3-726ea738e1e7',
        RAILWAY_TARGET_SERVICE: 'Postgres',
        RAILWAY_TARGET_SERVICE_ID: 'c19cfa6c-5f48-4a1b-982d-a5d3491eb376',
        PGHOST: 'shortline.proxy.rlwy.net',
        PGPORT: '34052',
        PGDATABASE: 'railway',
        PGUSER: 'postgres',
        PGPASSWORD: 'dummy-password-not-logged',
      }),
    /Independent Railway metadata verification is required/
  );
  const cfg = migrate.loadDbConfigFromEnv(
    {
      RAILWAY_TARGET_PROJECT: 'intellekt-testing',
      RAILWAY_TARGET_PROJECT_ID: 'e6ed5fc6-c770-4d52-8ea3-726ea738e1e7',
      RAILWAY_TARGET_SERVICE: 'Postgres',
      RAILWAY_TARGET_SERVICE_ID: 'c19cfa6c-5f48-4a1b-982d-a5d3491eb376',
      PGHOST: 'shortline.proxy.rlwy.net',
      PGPORT: '34052',
      PGDATABASE: 'railway',
      PGUSER: 'postgres',
      PGPASSWORD: 'dummy-password-not-logged',
    },
    { verifiedRailwayMetadata: validMetadata }
  );
  assert.strictEqual(cfg.projectId, 'e6ed5fc6-c770-4d52-8ea3-726ea738e1e7');
  assert.strictEqual(cfg.serviceId, 'c19cfa6c-5f48-4a1b-982d-a5d3491eb376');
  assert.strictEqual(cfg.source, 'env:PGHOST+PGPORT+PGDATABASE+PGUSER+PGPASSWORD');
});

runAsyncTest('Migration runner records Migration 000 checksum atomically on Run 1 and skips all migrations on Run 2', async () => {
  const migDir = path.join(ROOT, 'db', 'migrations');
  const mockTables = new Set(['students', 'subjects', 'faculty', 'tests']);
  const mockApplied = [];
  const executedVersions = [];

  const mockDb = {
    async listExistingTables() {
      return Array.from(mockTables);
    },
    async listAppliedMigrations() {
      return mockApplied.map((r) => ({ ...r }));
    },
    async applyMigrationAtomically({ version, name, checksum, atomicBodySql, recordChecksumSql }) {
      assert.ok(!/^\s*BEGIN\s*;/i.test(atomicBodySql), `${version} inner SQL must not have outer BEGIN`);
      assert.ok(!/COMMIT\s*;\s*$/i.test(atomicBodySql), `${version} inner SQL must not have outer COMMIT`);
      assert.ok(recordChecksumSql.includes('INSERT INTO phase2_schema_migrations'), 'Must record checksum atomically');
      executedVersions.push(version);
      const manifestItem = migrate.MIGRATIONS_MANIFEST.find((m) => m.version === version);
      for (const tbl of manifestItem.createsTables) {
        mockTables.add(tbl);
      }
      mockApplied.push({ version, name, checksum });
    },
  };

  const baseCtx = {
    migrationsDir: migDir,
    projectName: 'intellekt-testing',
    projectId: 'e6ed5fc6-c770-4d52-8ea3-726ea738e1e7',
    serviceName: 'Postgres',
    serviceId: 'c19cfa6c-5f48-4a1b-982d-a5d3491eb376',
    pgHost: 'shortline.proxy.rlwy.net',
    pgPort: 34052,
    databaseName: 'railway',
    verifiedRailwayMetadata: {
      projectName: 'intellekt-testing',
      projectId: 'e6ed5fc6-c770-4d52-8ea3-726ea738e1e7',
      serviceName: 'Postgres',
      serviceId: 'c19cfa6c-5f48-4a1b-982d-a5d3491eb376',
      tcpProxyDomain: 'shortline.proxy.rlwy.net',
      tcpProxyPort: 34052,
      privateDomain: 'postgres.railway.internal',
    },
    dbAdapter: mockDb,
  };

  // Live executeMigrations unconditionally requires verifiedRailwayMetadata even on public endpoint
  await assert.rejects(
    () =>
      migrate.executeMigrations({
        ...baseCtx,
        verifiedRailwayMetadata: null,
        dryRun: false,
        explicitApproval: true,
      }),
    /unconditionally requires verifiedRailwayMetadata/
  );

  // Live execution refused without explicitApproval === true (and before touching dbAdapter)
  let adapterTouched = false;
  await assert.rejects(
    () =>
      migrate.executeMigrations({
        ...baseCtx,
        dbAdapter: {
          async listExistingTables() {
            adapterTouched = true;
            return [];
          },
          async listAppliedMigrations() {
            return [];
          },
          async applyMigrationAtomically() { },
        },
        dryRun: false,
        explicitApproval: false,
      }),
    /Live migration execution is disabled by default/
  );
  assert.strictEqual(adapterTouched, false, 'DB adapter must not be touched when explicitApproval is false');

  // CLI without --offline-dry-run refuses live execution
  assert.throws(
    () => execFileSync(process.execPath, [path.join(ROOT, 'db', 'migrate.js')], { stdio: 'pipe' }),
    /Command failed/
  );

  // Run 1 (simulated apply against mock DB with explicitApproval=true)
  const run1 = await migrate.executeMigrations({
    ...baseCtx,
    dryRun: false,
    explicitApproval: true,
  });
  assert.strictEqual(run1.length, 5);
  assert.ok(run1.every((r) => r.action === 'APPLIED'));
  assert.deepStrictEqual(executedVersions, ['000', '001', '002', '003', '004']);
  const mig000 = mockApplied.find((m) => m.version === '000');
  assert.ok(mig000 && /^[a-f0-9]{64}$/.test(mig000.checksum), 'Migration 000 must store SHA-256 checksum');

  // Run 2 (must verify checksums and skip all 5)
  executedVersions.length = 0;
  const run2 = await migrate.executeMigrations({
    ...baseCtx,
    dryRun: false,
    explicitApproval: true,
  });
  assert.strictEqual(run2.length, 5);
  assert.ok(run2.every((r) => r.action === 'SKIPPED'));
  assert.strictEqual(executedVersions.length, 0);

  // Run 3 with NULL checksum on 000 must halt
  mockApplied[0].checksum = null;
  await assert.rejects(
    () =>
      migrate.executeMigrations({
        ...baseCtx,
        dryRun: false,
        explicitApproval: true,
      }),
    /stored checksum is NULL/
  );
});

runAsyncTest('createPostgresAdapter executes atomic BEGIN -> DDL -> parameterized checksum -> COMMIT and ROLLBACK on failures', async () => {
  // 1. Success commit path
  const queriesCommit = [];
  const mockClientCommit = {
    async query(sql, params) {
      queriesCommit.push({ sql, params });
      return { rows: [] };
    },
  };
  const adapterCommit = migrate.createPostgresAdapter(mockClientCommit);
  await adapterCommit.applyMigrationAtomically({
    version: '000',
    name: 'phase2_schema_migrations',
    checksum: 'abc123',
    atomicBodySql: 'CREATE TABLE phase2_schema_migrations (version VARCHAR(50) PRIMARY KEY);',
    recordChecksumSql: 'INSERT INTO phase2_schema_migrations (version, name, checksum) VALUES ($1, $2, $3);',
  });
  assert.strictEqual(queriesCommit.length, 4);
  assert.strictEqual(queriesCommit[0].sql, 'BEGIN');
  assert.ok(queriesCommit[1].sql.includes('CREATE TABLE'));
  assert.deepStrictEqual(queriesCommit[2].params, ['000', 'phase2_schema_migrations', 'abc123']);
  assert.strictEqual(queriesCommit[3].sql, 'COMMIT');

  // 2. Rollback after migration SQL failure
  const queriesFailDdl = [];
  const mockClientFailDdl = {
    async query(sql, params) {
      queriesFailDdl.push({ sql, params });
      if (sql.includes('CREATE TABLE')) {
        throw new Error('simulated DDL syntax failure');
      }
      return { rows: [] };
    },
  };
  const adapterFailDdl = migrate.createPostgresAdapter(mockClientFailDdl);
  await assert.rejects(
    () =>
      adapterFailDdl.applyMigrationAtomically({
        version: '001',
        name: 'phase2_config_and_contacts',
        checksum: 'def456',
        atomicBodySql: 'CREATE TABLE bad_ddl ();',
        recordChecksumSql: 'INSERT INTO phase2_schema_migrations (version, name, checksum) VALUES ($1, $2, $3);',
      }),
    /simulated DDL syntax failure/
  );
  assert.deepStrictEqual(
    queriesFailDdl.map((q) => q.sql),
    ['BEGIN', 'CREATE TABLE bad_ddl ();', 'ROLLBACK']
  );

  // 3. Rollback after checksum recording failure
  const queriesFailChecksum = [];
  const mockClientFailChecksum = {
    async query(sql, params) {
      queriesFailChecksum.push({ sql, params });
      if (sql.includes('INSERT INTO phase2_schema_migrations')) {
        throw new Error('simulated checksum insert failure');
      }
      return { rows: [] };
    },
  };
  const adapterFailChecksum = migrate.createPostgresAdapter(mockClientFailChecksum);
  await assert.rejects(
    () =>
      adapterFailChecksum.applyMigrationAtomically({
        version: '001',
        name: 'phase2_config_and_contacts',
        checksum: 'def456',
        atomicBodySql: 'CREATE TABLE phase2_config (config_key VARCHAR(100) PRIMARY KEY);',
        recordChecksumSql: 'INSERT INTO phase2_schema_migrations (version, name, checksum) VALUES ($1, $2, $3);',
      }),
    /simulated checksum insert failure/
  );
  assert.strictEqual(queriesFailChecksum[0].sql, 'BEGIN');
  assert.strictEqual(queriesFailChecksum[3].sql, 'ROLLBACK');
  assert.ok(!queriesFailChecksum.some((q) => q.sql === 'COMMIT'));
});

runAsyncTest('run-migrations-live.js enforces explicit approval, real backup + SHA-256 verification, Railway CLI metadata, and client.end() cleanup', async () => {
  const migDir = path.join(ROOT, 'db', 'migrations');
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'intellekt_phase2_backup_test_'));
  const approvedDir = path.join(tmpBase, 'Backups');
  const outsideDir = path.join(tmpBase, 'OtherDir');
  const nestedSubDir = path.join(approvedDir, 'nested');
  fs.mkdirSync(approvedDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.mkdirSync(nestedSubDir, { recursive: true });

  try {
    const validDump = path.join(approvedDir, 'intellekt_testing_postgres_pre_phase2_20261207_100000.dump');
    const validContent = Buffer.from('PGDMP-DUMMY-ARCHIVE-CONTENT');
    fs.writeFileSync(validDump, validContent);
    const validSha = crypto.createHash('sha256').update(validContent).digest('hex');
    fs.writeFileSync(`${validDump}.sha256`, `${validSha}  ${path.basename(validDump)}\n`, 'utf8');

    const emptyDump = path.join(approvedDir, 'empty.dump');
    fs.writeFileSync(emptyDump, '');
    const emptySha = crypto.createHash('sha256').update(Buffer.alloc(0)).digest('hex');
    fs.writeFileSync(`${emptyDump}.sha256`, `${emptySha}  empty.dump\n`, 'utf8');

    const outsideDump = path.join(outsideDir, 'outside.dump');
    fs.writeFileSync(outsideDump, validContent);
    fs.writeFileSync(`${outsideDump}.sha256`, `${validSha}  outside.dump\n`, 'utf8');

    const nestedDump = path.join(nestedSubDir, 'nested.dump');
    fs.writeFileSync(nestedDump, validContent);
    fs.writeFileSync(`${nestedDump}.sha256`, `${validSha}  nested.dump\n`, 'utf8');

    const nonDump = path.join(approvedDir, 'not_a_dump.sql');
    fs.writeFileSync(nonDump, validContent);
    fs.writeFileSync(`${nonDump}.sha256`, `${validSha}  not_a_dump.sql\n`, 'utf8');

    const missingShaDump = path.join(approvedDir, 'missing_sha.dump');
    fs.writeFileSync(missingShaDump, validContent);

    const wrongShaDump = path.join(approvedDir, 'wrong_sha.dump');
    fs.writeFileSync(wrongShaDump, validContent);
    fs.writeFileSync(`${wrongShaDump}.sha256`, `${'0'.repeat(64)}  wrong_sha.dump\n`, 'utf8');

    const malformedShaDump = path.join(approvedDir, 'malformed_sha.dump');
    fs.writeFileSync(malformedShaDump, validContent);
    fs.writeFileSync(`${malformedShaDump}.sha256`, 'not-a-valid-sha256-line\n', 'utf8');

    const derLen = (len) => {
      if (len < 0x80) return Buffer.from([len]);
      const bytes = [];
      let n = len;
      while (n > 0) { bytes.unshift(n & 0xff); n >>= 8; }
      return Buffer.from([0x80 | bytes.length, ...bytes]);
    };
    const derTag = (tag, ...parts) => {
      const body = Buffer.concat(parts);
      return Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
    };
    const buildDummyX509Pem = (offsetStartDays, offsetEndDays) => {
      const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
      const spki = publicKey.export({ type: 'spki', format: 'der' });
      const alg = derTag(0x30, Buffer.from('06092a864886f70d01010b0500', 'hex'));
      const cn = derTag(0x31, derTag(0x30, Buffer.from('0603550403', 'hex'), derTag(0x0c, Buffer.from('DummyTestCA'))));
      const name = derTag(0x30, cn);
      const utc = (d) => derTag(0x17, Buffer.from(d.toISOString().replace(/[-:T]/g, '').slice(2, 14) + 'Z'));
      const now = Date.now();
      const d1 = new Date(now + offsetStartDays * 86400 * 1000);
      const d2 = new Date(now + offsetEndDays * 86400 * 1000);
      const tbs = derTag(
        0x30,
        derTag(0xa0, derTag(0x02, Buffer.from([0x02]))),
        derTag(0x02, Buffer.from([0x01])),
        alg,
        name,
        derTag(0x30, utc(d1), utc(d2)),
        name,
        spki
      );
      const sig = crypto.sign('sha256', tbs, privateKey);
      const der = derTag(0x30, tbs, alg, derTag(0x03, Buffer.concat([Buffer.from([0x00]), sig])));
      return '-----BEGIN CERTIFICATE-----\n' + der.toString('base64').match(/.{1,64}/g).join('\n') + '\n-----END CERTIFICATE-----\n';
    };

    const validCaPem = buildDummyX509Pem(-1, 365).trim();
    const expiredCaPem = buildDummyX509Pem(-30, -1).trim();
    const validCaPath = path.join(tmpBase, 'valid-root.crt');
    const invalidCaPath = path.join(tmpBase, 'invalid-root.crt');
    const badPemBodyCaPath = path.join(tmpBase, 'bad-asn1-root.crt');
    const expiredCaPath = path.join(tmpBase, 'expired-root.crt');
    const missingCaPath = path.join(tmpBase, 'missing-root.crt');
    fs.writeFileSync(validCaPath, validCaPem, 'utf8');
    fs.writeFileSync(invalidCaPath, 'NOT A CERTIFICATE', 'utf8');
    fs.writeFileSync(badPemBodyCaPath, '-----BEGIN CERTIFICATE-----\nQUFBQQ==\n-----END CERTIFICATE-----\n', 'utf8');
    fs.writeFileSync(expiredCaPath, expiredCaPem, 'utf8');

    const makeMockCli = (statusOverrides = {}, varOverrides = {}) => (args) => {
      if (args[0] === 'status') {
        return JSON.stringify({
          name: 'intellekt-testing',
          id: 'e6ed5fc6-c770-4d52-8ea3-726ea738e1e7',
          services: {
            edges: [
              {
                node: {
                  name: 'Postgres',
                  id: 'c19cfa6c-5f48-4a1b-982d-a5d3491eb376',
                  ...(statusOverrides.pgNode || {}),
                },
              },
            ],
          },
          ...statusOverrides,
        });
      }
      if (args[0] === 'variable') {
        return JSON.stringify({
          RAILWAY_PROJECT_NAME: 'intellekt-testing',
          RAILWAY_PROJECT_ID: 'e6ed5fc6-c770-4d52-8ea3-726ea738e1e7',
          RAILWAY_SERVICE_NAME: 'Postgres',
          RAILWAY_SERVICE_ID: 'c19cfa6c-5f48-4a1b-982d-a5d3491eb376',
          RAILWAY_ENVIRONMENT_NAME: 'production',
          RAILWAY_TCP_PROXY_DOMAIN: 'shortline.proxy.rlwy.net',
          RAILWAY_TCP_PROXY_PORT: '34052',
          RAILWAY_PRIVATE_DOMAIN: 'postgres.railway.internal',
          PGDATABASE: 'railway',
          POSTGRES_DB: 'railway',
          PGUSER: 'postgres',
          PGPASSWORD: 'mock_super_secret_password_never_logged',
          DATABASE_PUBLIC_URL: 'postgresql://postgres:mock_super_secret_password_never_logged@shortline.proxy.rlwy.net:34052/railway',
          ...varOverrides,
        });
      }
      throw new Error(`Unexpected CLI args: ${args.join(' ')}`);
    };

    // 1. Refuses by default & when approval phrase is missing/wrong (zero CLI or DB calls)
    let cliCalled = false;
    let pgCreated = false;
    await assert.rejects(
      () =>
        liveRunner.runMigrationsLive({
          migrationsDir: migDir,
          backupFilePath: validDump,
          approvedBackupDir: approvedDir,
          execCli: () => {
            cliCalled = true;
            return '{}';
          },
          createPgClient: () => {
            pgCreated = true;
            return {};
          },
        }),
      /Live migration execution is disabled by default/
    );
    await assert.rejects(
      () =>
        liveRunner.runMigrationsLive({
          migrationsDir: migDir,
          explicitApproval: true,
          approvalPhrase: '',
          backupFilePath: validDump,
          approvedBackupDir: approvedDir,
          execCli: () => {
            cliCalled = true;
            return '{}';
          },
        }),
      /Live migration execution is disabled by default/
    );
    assert.strictEqual(cliCalled, false);
    assert.strictEqual(pgCreated, false);

    // CLI without explicit flags refuses even when env vars attempt to supply approval or backup path
    assert.throws(
      () =>
        execFileSync(process.execPath, [path.join(ROOT, 'db', 'run-migrations-live.js')], {
          stdio: 'pipe',
          env: {
            ...process.env,
            PHASE2_MIGRATION_APPROVED: 'true',
            EXPLICIT_APPROVAL: 'true',
            APPROVAL_PHRASE: liveRunner.REQUIRED_APPROVAL_PHRASE,
            BACKUP_FILE: validDump,
            PHASE2_BACKUP_FILE: validDump,
          },
        }),
      /Command failed/
    );

    // CLI with --approve-live but without --backup-file refuses even if BACKUP_FILE env var is set
    assert.throws(
      () =>
        execFileSync(
          process.execPath,
          [
            path.join(ROOT, 'db', 'run-migrations-live.js'),
            `--approve-live=${liveRunner.REQUIRED_APPROVAL_PHRASE}`,
          ],
          {
            stdio: 'pipe',
            env: {
              ...process.env,
              BACKUP_FILE: validDump,
              PHASE2_BACKUP_FILE: validDump,
            },
          }
        ),
      /Command failed/
    );

    // 2. Backup artifact checks (missing, empty, outside folder, nested subfolder, non-.dump, missing sha, malformed sha, wrong sha)
    const backupFailureCases = [
      { name: 'missing backup path', path: '', err: /Explicit --backup-file=<path> argument is required/ },
      { name: 'missing backup file', path: path.join(approvedDir, 'does_not_exist.dump'), err: /Backup file does not exist/ },
      { name: 'empty backup file', path: emptyDump, err: /non-empty regular file/ },
      { name: 'backup outside approved folder', path: outsideDump, err: /must be directly inside/ },
      { name: 'backup in nested subfolder', path: nestedDump, err: /must be directly inside/ },
      { name: 'non-.dump extension', path: nonDump, err: /must have \.dump extension/ },
      { name: 'missing checksum file', path: missingShaDump, err: /Missing backup SHA-256 checksum file/ },
      { name: 'malformed checksum file', path: malformedShaDump, err: /Malformed backup SHA-256 checksum file/ },
      { name: 'incorrect checksum', path: wrongShaDump, err: /Backup SHA-256 checksum mismatch/ },
    ];

    for (const bc of backupFailureCases) {
      let cliInvoked = false;
      await assert.rejects(
        () =>
          liveRunner.runMigrationsLive({
            migrationsDir: migDir,
            explicitApproval: true,
            approvalPhrase: liveRunner.REQUIRED_APPROVAL_PHRASE,
            backupFilePath: bc.path,
            approvedBackupDir: approvedDir,
            execCli: () => {
              cliInvoked = true;
              return '{}';
            },
          }),
        bc.err,
        `Backup failure case: ${bc.name}`
      );
      assert.strictEqual(cliInvoked, false, `Railway CLI must NOT run when backup fails (${bc.name})`);
    }

    // Valid backup passes verifyBackupArtifact directly
    const verifiedBackup = liveRunner.verifyBackupArtifact(validDump, { approvedBackupDir: approvedDir });
    assert.strictEqual(verifiedBackup.sha256, validSha);
    assert.strictEqual(verifiedBackup.sizeBytes, validContent.length);

    const approvedOpts = {
      migrationsDir: migDir,
      explicitApproval: true,
      approvalPhrase: liveRunner.REQUIRED_APPROVAL_PHRASE,
      backupFilePath: validDump,
      approvedBackupDir: approvedDir,
      caCertPath: validCaPath,
    };

    // 2b. Strict TLS CA certificate checks (missing, invalid format, invalid ASN.1, expired, no rejectUnauthorized:false)
    assert.strictEqual(
      liveRunner.APPROVED_PG_CA_CERT_PATH,
      'D:\\Intellekt-Docker\\Phase2\\config\\intellekt-testing-pg-root.crt'
    );
    const liveRunnerSource = fs.readFileSync(path.join(ROOT, 'db', 'run-migrations-live.js'), 'utf8');
    assert.ok(
      !/rejectUnauthorized\s*:\s*false/.test(liveRunnerSource),
      'run-migrations-live.js must NEVER contain rejectUnauthorized: false'
    );

    const caFailureCases = [
      { name: 'missing CA file', caPath: missingCaPath, err: /CA certificate not found/ },
      { name: 'non-PEM CA file', caPath: invalidCaPath, err: /Invalid PostgreSQL CA certificate PEM format/ },
      { name: 'corrupt ASN.1 CA file', caPath: badPemBodyCaPath, err: /Invalid PostgreSQL CA certificate/ },
      { name: 'expired CA file', caPath: expiredCaPath, err: /CA certificate has expired/ },
    ];

    for (const cc of caFailureCases) {
      let cliInvokedOnBadCa = false;
      await assert.rejects(
        () =>
          liveRunner.runMigrationsLive({
            ...approvedOpts,
            caCertPath: cc.caPath,
            execCli: () => {
              cliInvokedOnBadCa = true;
              return '{}';
            },
          }),
        cc.err,
        `CA failure case: ${cc.name}`
      );
      assert.strictEqual(cliInvokedOnBadCa, false, `Railway CLI must NOT run for ${cc.name}`);
    }

    const loadedCa = liveRunner.loadApprovedPostgresCaCert(validCaPath);
    assert.strictEqual(loadedCa.caPem, validCaPem);

    // 3. Mismatched project ID / service ID / endpoint / database / missing metadata never create PG client
    const badCases = [
      {
        name: 'mismatched project ID',
        execCli: makeMockCli({ id: '00000000-0000-0000-0000-000000000000' }),
        err: /project mismatch/i,
      },
      {
        name: 'mismatched service ID',
        execCli: makeMockCli({ pgNode: { name: 'Postgres', id: '11111111-1111-1111-1111-111111111111' } }),
        err: /service mismatch/i,
      },
      {
        name: 'mismatched endpoint host/port',
        execCli: makeMockCli({}, {
          RAILWAY_TCP_PROXY_DOMAIN: 'evil.proxy.rlwy.net',
          DATABASE_PUBLIC_URL: 'postgresql://postgres:secret@evil.proxy.rlwy.net:34052/railway',
        }),
        err: /endpoint mismatch/i,
      },
      {
        name: 'mismatched database name',
        execCli: makeMockCli({}, {
          PGDATABASE: 'prod_db',
          DATABASE_PUBLIC_URL: 'postgresql://postgres:secret@shortline.proxy.rlwy.net:34052/prod_db',
        }),
        err: /Unexpected Postgres database name/i,
      },
      {
        name: 'missing PGPASSWORD metadata',
        execCli: makeMockCli({}, { PGPASSWORD: '' }),
        err: /Missing PGUSER or PGPASSWORD/i,
      },
      {
        name: 'trustworthy-unity blocked',
        execCli: makeMockCli({ name: 'trustworthy-unity' }),
        err: /trustworthy-unity/i,
      },
    ];

    for (const tc of badCases) {
      let clientBuilt = false;
      await assert.rejects(
        () =>
          liveRunner.runMigrationsLive({
            ...approvedOpts,
            execCli: tc.execCli,
            createPgClient: () => {
              clientBuilt = true;
              return {};
            },
          }),
        tc.err,
        `Failed case: ${tc.name}`
      );
      assert.strictEqual(clientBuilt, false, `PG client must NOT be created for ${tc.name}`);
    }

    // 4. Failed client.connect() still calls client.end() and redacts secrets from error
    let endedOnConnectFail = false;
    await assert.rejects(
      () =>
        liveRunner.runMigrationsLive({
          ...approvedOpts,
          execCli: makeMockCli(),
          createPgClient: () => ({
            async connect() {
              throw new Error('connect failed for postgresql://postgres:mock_super_secret_password_never_logged@shortline.proxy.rlwy.net:34052/railway');
            },
            async end() {
              endedOnConnectFail = true;
            },
            async query() {
              return { rows: [] };
            },
          }),
        }),
      (err) => {
        assert.ok(err.message.includes('[REDACTED_DB_URL]'));
        assert.ok(!err.message.includes('mock_super_secret_password_never_logged'));
        return true;
      }
    );
    assert.strictEqual(endedOnConnectFail, true, 'client.end() must run even when connect() fails');

    // 5. Transaction rollback on DDL failure still calls client.end()
    let rollbackCalled = false;
    let endedOnRollback = false;
    await assert.rejects(
      () =>
        liveRunner.runMigrationsLive({
          ...approvedOpts,
          execCli: makeMockCli(),
          createPgClient: () => ({
            async connect() { },
            async end() {
              endedOnRollback = true;
            },
            async query(sql) {
              if (sql.includes('information_schema.tables')) return { rows: [{ table_name: 'students' }] };
              if (sql === 'ROLLBACK') {
                rollbackCalled = true;
                return { rows: [] };
              }
              if (sql.includes('CREATE TABLE') && sql.includes('phase2_schema_migrations')) {
                throw new Error('simulated migration 000 DDL error');
              }
              return { rows: [] };
            },
          }),
        }),
      /simulated migration 000 DDL error/
    );
    assert.strictEqual(rollbackCalled, true, 'ROLLBACK must be executed on DDL failure');
    assert.strictEqual(endedOnRollback, true, 'client.end() must execute after transaction rollback');

    // 6. Full mock Run 1 (valid backup + valid CLI + atomic 000-004) + client.end()
    const mockTables = new Set(['students', 'subjects', 'faculty', 'tests']);
    const mockApplied = [];
    let commits = 0;
    let endedOnSuccess = false;
    const run1Results = await liveRunner.runMigrationsLive({
      ...approvedOpts,
      execCli: makeMockCli(),
      createPgClient: (connCfg) => {
        assert.strictEqual(connCfg.host, 'shortline.proxy.rlwy.net');
        assert.strictEqual(connCfg.port, 34052);
        assert.strictEqual(connCfg.database, 'railway');
        assert.strictEqual(connCfg.ssl.rejectUnauthorized, true);
        assert.strictEqual(connCfg.ssl.ca, validCaPem);
        assert.strictEqual(connCfg.ssl.minVersion, 'TLSv1.2');
        assert.strictEqual(typeof connCfg.ssl.checkServerIdentity, 'function');
        return {
          async connect() { },
          async end() {
            endedOnSuccess = true;
          },
          async query(sql, params) {
            if (sql.includes('information_schema.tables')) {
              return { rows: Array.from(mockTables).map((t) => ({ table_name: t })) };
            }
            if (sql.includes('FROM phase2_schema_migrations')) {
              return { rows: mockApplied.map((r) => ({ ...r })) };
            }
            if (sql === 'COMMIT') {
              commits += 1;
              return { rows: [] };
            }
            if (sql.includes('INSERT INTO phase2_schema_migrations') && Array.isArray(params)) {
              const [version, name, checksum] = params;
              const item = migrate.MIGRATIONS_MANIFEST.find((m) => m.version === version);
              for (const tbl of item.createsTables) mockTables.add(tbl);
              mockApplied.push({ version, name, checksum });
              return { rows: [] };
            }
            return { rows: [] };
          },
        };
      },
    });
    assert.strictEqual(run1Results.length, 5);
    assert.ok(run1Results.every((r) => r.action === 'APPLIED'));
    assert.strictEqual(commits, 5);
    assert.strictEqual(endedOnSuccess, true);

    // 7. package.json declares pg dependency without installing node_modules
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    assert.ok(pkg.dependencies && pkg.dependencies.pg, 'package.json must declare pg dependency');
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

runTest('Windows Railway CLI launcher resolves shims, rejects unsafe args, invokes cmd.exe /d /c with shell:false, and keeps non-Windows unchanged', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'intellekt_railway_shim_test_'));
  const cmdOnlyDir = path.join(tmpRoot, 'cmd_only');
  const exeDir = path.join(tmpRoot, 'exe_dir');
  const emptyDir = path.join(tmpRoot, 'empty_dir');
  fs.mkdirSync(cmdOnlyDir, { recursive: true });
  fs.mkdirSync(exeDir, { recursive: true });
  fs.mkdirSync(emptyDir, { recursive: true });

  try {
    const cmdShimPath = path.join(cmdOnlyDir, 'railway.cmd');
    const exePath = path.join(exeDir, 'railway.exe');
    fs.writeFileSync(cmdShimPath, '@echo off\n', 'utf8');
    fs.writeFileSync(exePath, 'MZ-DUMMY', 'utf8');

    // 1. Resolves railway.cmd from mocked Windows PATH
    const resolvedCmd = liveRunner.resolveWindowsRailwayShim(`${emptyDir}${path.delimiter}${cmdOnlyDir}`);
    assert.strictEqual(resolvedCmd.executable, cmdShimPath);
    assert.strictEqual(resolvedCmd.isBatch, true);

    // 2. Resolves railway.exe when available
    const resolvedExe = liveRunner.resolveWindowsRailwayShim(`${emptyDir}${path.delimiter}${exeDir}${path.delimiter}${cmdOnlyDir}`);
    assert.strictEqual(resolvedExe.executable, exePath);
    assert.strictEqual(resolvedExe.isBatch, false);

    // 3. Blocks when neither executable exists
    assert.throws(
      () => liveRunner.resolveWindowsRailwayShim(emptyDir),
      /Could not locate railway\.exe or railway\.cmd/
    );

    // 4. Rejects unsafe CLI arguments
    for (const badArgs of [['status&calc'], ['status;rm'], ['a b'], ['--flag=1'], [123]]) {
      assert.throws(
        () =>
          liveRunner.defaultExecRailwayCli(badArgs, {
            platform: 'win32',
            pathEnv: cmdOnlyDir,
            execFileSyncFn: () => {
              throw new Error('execFileSyncFn must not be called for unsafe args');
            },
          }),
        /Unsafe Railway CLI argument detected/
      );
    }

    // 5. Confirms .cmd invocation uses cmd.exe /d /c with shell: false
    const calls = [];
    const safeArgs = ['status', '--project', 'intellekt-testing', '--json'];
    liveRunner.defaultExecRailwayCli(safeArgs, {
      platform: 'win32',
      pathEnv: cmdOnlyDir,
      comSpec: 'C:\\Windows\\System32\\cmd.exe',
      execFileSyncFn: (file, args, opts) => {
        calls.push({ file, args, opts });
        return '{"ok":true}';
      },
    });
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].file, 'C:\\Windows\\System32\\cmd.exe');
    assert.deepStrictEqual(calls[0].args, ['/d', '/c', cmdShimPath, ...safeArgs]);
    assert.strictEqual(calls[0].opts.shell, false);

    // Also confirms .exe invocation runs directly with shell: false
    const exeCalls = [];
    liveRunner.defaultExecRailwayCli(safeArgs, {
      platform: 'win32',
      pathEnv: exeDir,
      execFileSyncFn: (file, args, opts) => {
        exeCalls.push({ file, args, opts });
        return '{"ok":true}';
      },
    });
    assert.strictEqual(exeCalls.length, 1);
    assert.strictEqual(exeCalls[0].file, exePath);
    assert.deepStrictEqual(exeCalls[0].args, safeArgs);
    assert.strictEqual(exeCalls[0].opts.shell, false);

    // 6. Confirms non-Windows execution remains unchanged (railway, args, shell: false)
    const linuxCalls = [];
    liveRunner.defaultExecRailwayCli(safeArgs, {
      platform: 'linux',
      execFileSyncFn: (file, args, opts) => {
        linuxCalls.push({ file, args, opts });
        return '{"ok":true}';
      },
    });
    assert.strictEqual(linuxCalls.length, 1);
    assert.strictEqual(linuxCalls[0].file, 'railway');
    assert.deepStrictEqual(linuxCalls[0].args, safeArgs);
    assert.strictEqual(linuxCalls[0].opts.shell, false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

runTest('WHATSAPP_DRY_RUN=true is enforced across env template, rules, migration 001, and compose proposal', () => {
  const envEx = fs.readFileSync(path.join(ROOT, 'config', '.env.example'), 'utf8');
  const rules = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'phase2_rules.json'), 'utf8'));
  const mig001 = fs.readFileSync(path.join(ROOT, 'db', 'migrations', '001_phase2_config_and_contacts.up.sql'), 'utf8');
  const composeRaw = fs.readFileSync(path.join(ROOT, 'docker', 'compose.proposal.yaml'), 'utf8');

  assert.ok(envEx.includes('WHATSAPP_DRY_RUN=true'));
  assert.strictEqual(rules.whatsapp_policy.dry_run, true);
  assert.ok(mig001.includes('"dry_run": true'));
  assert.ok(composeRaw.includes('WHATSAPP_DRY_RUN=${WHATSAPP_DRY_RUN:-true}'));
});

runTest('Docker Compose proposal relative volume paths exist relative to D:\\Intellekt-Docker\\', () => {
  const composeRaw = fs.readFileSync(path.join(ROOT, 'docker', 'compose.proposal.yaml'), 'utf8');
  const parentRoot = path.resolve(ROOT, '..');
  assert.ok(composeRaw.includes('./Phase2/templates:/data/phase2/templates:ro'));
  assert.ok(composeRaw.includes('./Phase2/config:/data/phase2/config:ro'));
  assert.ok(fs.existsSync(path.join(parentRoot, 'Phase2', 'templates', 'scorecard.html')));
  assert.ok(fs.existsSync(path.join(parentRoot, 'Phase2', 'config', 'phase2_rules.json')));
});

runAsyncTest('run-migrations-live.js verifies TLS identity against postgres.railway.internal and passes offline loopback handshake', async () => {
  const derLen = (len) => {
    if (len < 128) return Buffer.from([len]);
    const bytes = [];
    let n = len;
    while (n > 0) {
      bytes.unshift(n & 0xff);
      n >>= 8;
    }
    return Buffer.concat([Buffer.from([0x80 | bytes.length]), Buffer.from(bytes)]);
  };
  const derTag = (tag, ...parts) => {
    const body = Buffer.concat(parts);
    return Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
  };
  const sha256Alg = derTag(0x30, Buffer.from('06092a864886f70d01010b0500', 'hex'));
  const makeName = (cnText) =>
    derTag(0x30, derTag(0x31, derTag(0x30, Buffer.from('0603550403', 'hex'), derTag(0x0c, Buffer.from(cnText, 'utf8')))));
  const utc = (d) => derTag(0x17, Buffer.from(d.toISOString().replace(/[-:T]/g, '').slice(2, 14) + 'Z'));
  const signCert = ({ subjectCn, issuerCn, issuerKey, subjectPubKey, serialByte, isCa, sanDnsNames }) => {
    const now = Date.now();
    const d1 = new Date(now - 86400 * 1000);
    const d2 = new Date(now + 30 * 86400 * 1000);
    const spki = subjectPubKey.export({ type: 'spki', format: 'der' });
    const extensions = [];
    if (isCa) {
      extensions.push(
        derTag(0x30, Buffer.from('0603551d130101ff', 'hex'), derTag(0x04, Buffer.from('30030101ff', 'hex')))
      );
    }
    if (sanDnsNames && sanDnsNames.length > 0) {
      const sanSeq = derTag(0x30, ...sanDnsNames.map((dns) => derTag(0x82, Buffer.from(dns, 'ascii'))));
      extensions.push(derTag(0x30, Buffer.from('0603551d11', 'hex'), derTag(0x04, sanSeq)));
    }
    const tbs = derTag(
      0x30,
      derTag(0xa0, derTag(0x02, Buffer.from([0x02]))),
      derTag(0x02, Buffer.from([serialByte])),
      sha256Alg,
      makeName(issuerCn),
      derTag(0x30, utc(d1), utc(d2)),
      makeName(subjectCn),
      spki,
      derTag(0xa3, derTag(0x30, ...extensions))
    );
    const sig = crypto.sign('sha256', tbs, issuerKey);
    const der = derTag(0x30, tbs, sha256Alg, derTag(0x03, Buffer.concat([Buffer.from([0x00]), sig])));
    return (
      '-----BEGIN CERTIFICATE-----\n' +
      der.toString('base64').match(/.{1,64}/g).join('\n') +
      '\n-----END CERTIFICATE-----\n'
    );
  };

  const caKeys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const rogueCaKeys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const srvKeys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const wrongSrvKeys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });

  const caPem = signCert({
    subjectCn: 'OfflineTestCA',
    issuerCn: 'OfflineTestCA',
    issuerKey: caKeys.privateKey,
    subjectPubKey: caKeys.publicKey,
    serialByte: 1,
    isCa: true,
    sanDnsNames: [],
  });
  const rogueCaPem = signCert({
    subjectCn: 'RogueTestCA',
    issuerCn: 'RogueTestCA',
    issuerKey: rogueCaKeys.privateKey,
    subjectPubKey: rogueCaKeys.publicKey,
    serialByte: 2,
    isCa: true,
    sanDnsNames: [],
  });
  const validSrvPem = signCert({
    subjectCn: 'postgres.railway.internal',
    issuerCn: 'OfflineTestCA',
    issuerKey: caKeys.privateKey,
    subjectPubKey: srvKeys.publicKey,
    serialByte: 3,
    isCa: false,
    sanDnsNames: ['localhost', 'postgres.railway.internal'],
  });
  const wrongSanSrvPem = signCert({
    subjectCn: 'wrong.railway.internal',
    issuerCn: 'OfflineTestCA',
    issuerKey: caKeys.privateKey,
    subjectPubKey: wrongSrvKeys.publicKey,
    serialByte: 4,
    isCa: false,
    sanDnsNames: ['localhost', 'wrong.railway.internal'],
  });

  const validSrvKeyPem = srvKeys.privateKey.export({ type: 'pkcs8', format: 'pem' });
  const wrongSrvKeyPem = wrongSrvKeys.privateKey.export({ type: 'pkcs8', format: 'pem' });

  let capturedSsl = null;
  const connectLoopback = ({ port, servername, tlsOpts }) =>
    new Promise((resolve, reject) => {
      const sock = tls.connect(
        {
          host: '127.0.0.1',
          port,
          servername,
          ...tlsOpts,
        },
        () => {
          sock.end();
          resolve('connected');
        }
      );
      sock.on('error', (err) => {
        sock.destroy();
        reject(err);
      });
    });

  const makeMockRailwayCli = (overrideVars = {}) => (cliArgs) => {
    if (cliArgs[0] === 'status') {
      return JSON.stringify({
        id: migrate.ALLOWED_RAILWAY_PROJECT_ID,
        name: migrate.ALLOWED_RAILWAY_PROJECT,
        services: {
          edges: [
            {
              node: {
                id: migrate.ALLOWED_RAILWAY_SERVICE_ID,
                name: migrate.ALLOWED_RAILWAY_SERVICE,
              },
            },
          ],
        },
      });
    }
    return JSON.stringify({
      DATABASE_PUBLIC_URL: `postgresql://postgres:secret@${migrate.ALLOWED_PUBLIC_HOST}:${migrate.ALLOWED_PUBLIC_PORT}/${migrate.ALLOWED_DATABASE_NAME}`,
      PGDATABASE: migrate.ALLOWED_DATABASE_NAME,
      POSTGRES_DB: migrate.ALLOWED_DATABASE_NAME,
      PGUSER: 'postgres',
      PGPASSWORD: 'secret',
      RAILWAY_PROJECT_ID: migrate.ALLOWED_RAILWAY_PROJECT_ID,
      RAILWAY_PROJECT_NAME: migrate.ALLOWED_RAILWAY_PROJECT,
      RAILWAY_SERVICE_ID: migrate.ALLOWED_RAILWAY_SERVICE_ID,
      RAILWAY_SERVICE_NAME: migrate.ALLOWED_RAILWAY_SERVICE,
      RAILWAY_ENVIRONMENT_NAME: 'production',
      RAILWAY_TCP_PROXY_DOMAIN: migrate.ALLOWED_PUBLIC_HOST,
      RAILWAY_TCP_PROXY_PORT: String(migrate.ALLOWED_PUBLIC_PORT),
      RAILWAY_PRIVATE_DOMAIN: 'postgres.railway.internal',
      ...overrideVars,
    });
  };

  assert.throws(
    () =>
      liveRunner.acquireAndVerifyRailwayTarget({
        execCli: makeMockRailwayCli({ RAILWAY_PRIVATE_DOMAIN: 'evil.railway.internal' }),
        caCertPem: caPem,
      }),
    /Railway private domain mismatch/
  );

  const { pgConnectionConfig } = liveRunner.acquireAndVerifyRailwayTarget({
    execCli: makeMockRailwayCli(),
    caCertPem: caPem,
  });
  capturedSsl = pgConnectionConfig.ssl;

  // 4. Retained strict TLS config and approved CA constant
  assert.ok(capturedSsl);
  assert.strictEqual(capturedSsl.rejectUnauthorized, true);
  assert.strictEqual(capturedSsl.ca, caPem);
  assert.strictEqual(capturedSsl.minVersion, 'TLSv1.2');
  assert.strictEqual(typeof capturedSsl.checkServerIdentity, 'function');
  assert.strictEqual(
    liveRunner.APPROVED_PG_CA_CERT_PATH,
    'D:\\Intellekt-Docker\\Phase2\\config\\intellekt-testing-pg-root.crt'
  );

  // 1. Approved internal certificate identity passes for shortline.proxy.rlwy.net
  const internalPeerCert = {
    subject: { CN: 'postgres.railway.internal' },
    subjectaltname: 'DNS:localhost, DNS:postgres.railway.internal',
  };
  assert.strictEqual(
    capturedSsl.checkServerIdentity('shortline.proxy.rlwy.net', internalPeerCert),
    undefined
  );

  // 2. Unexpected public hostname is rejected
  const badHostErr = capturedSsl.checkServerIdentity('unexpected.proxy.rlwy.net', internalPeerCert);
  assert.ok(badHostErr instanceof Error);
  assert.ok(/Unexpected TLS connection hostname/.test(badHostErr.message));

  // 3. Incorrect certificate SAN is rejected even when public hostname matches
  const wrongSanPeerCert = {
    subject: { CN: 'wrong.railway.internal' },
    subjectaltname: 'DNS:localhost, DNS:wrong.railway.internal',
  };
  const badSanErr = capturedSsl.checkServerIdentity('shortline.proxy.rlwy.net', wrongSanPeerCert);
  assert.ok(badSanErr instanceof Error);

  // 5. Offline loopback TLS handshakes on 127.0.0.1
  const validServer = tls.createServer({ key: validSrvKeyPem, cert: validSrvPem }, (sock) => sock.end());
  await new Promise((resolve) => validServer.listen(0, '127.0.0.1', resolve));
  const validPort = validServer.address().port;

  const wrongSanServer = tls.createServer({ key: wrongSrvKeyPem, cert: wrongSanSrvPem }, (sock) => sock.end());
  await new Promise((resolve) => wrongSanServer.listen(0, '127.0.0.1', resolve));
  const wrongSanPort = wrongSanServer.address().port;

  try {
    const ok = await connectLoopback({
      port: validPort,
      servername: 'shortline.proxy.rlwy.net',
      tlsOpts: capturedSsl,
    });
    assert.strictEqual(ok, 'connected');

    await assert.rejects(
      () =>
        connectLoopback({
          port: validPort,
          servername: 'evil.proxy.rlwy.net',
          tlsOpts: capturedSsl,
        }),
      /Unexpected TLS connection hostname/
    );

    await assert.rejects(
      () =>
        connectLoopback({
          port: wrongSanPort,
          servername: 'shortline.proxy.rlwy.net',
          tlsOpts: capturedSsl,
        }),
      /ERR_TLS_CERT_ALTNAME_INVALID|Hostname\/IP does not match/
    );

    await assert.rejects(
      () =>
        connectLoopback({
          port: validPort,
          servername: 'shortline.proxy.rlwy.net',
          tlsOpts: {
            ...capturedSsl,
            ca: rogueCaPem,
          },
        }),
      (err) => Boolean(err && err.code)
    );
  } finally {
    await new Promise((resolve) => validServer.close(resolve));
    await new Promise((resolve) => wrongSanServer.close(resolve));
  }
});

runTest('WF3 JSON & offline simulation handle SQL params, dedup, leave EXISTS, batch_type_map, missing batch/enrolment, missing policy, and numeric alert IDs', () => {
  const wf3Path = path.join(ROOT, 'workflows', 'wf3_low_attendance_monitoring.json');
  const wf3 = JSON.parse(fs.readFileSync(wf3Path, 'utf8'));
  const rules = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'phase2_rules.json'), 'utf8'));
  const nodesById = Object.fromEntries(wf3.nodes.map((n) => [n.id, n]));

  // Dry-run & isolation assertions
  assert.strictEqual(wf3.nodes.some((n) => n.type === 'n8n-nodes-base.httpRequest'), false, 'WF3 must have no outbound HTTP send node');
  assert.strictEqual(wf3.settings?.errorWorkflow, 'WF8_ERROR_HANDLING_MONITORING');

  // 1. Coordinator SQL parameter count & replacement ($1, $2, $3; no $env_phone; masked phone)
  const coordNode = nodesById['wf3-notify-coord'];
  const coordSql = coordNode.parameters.query;
  const coordReplExpr = coordNode.parameters.options.queryReplacement;
  assert.ok(!/\$env_phone/.test(coordSql), 'Invalid $env_phone SQL placeholder must be removed');
  const coordPlaceholders = [...new Set(coordSql.match(/\$\d+/g) || [])].sort();
  assert.deepStrictEqual(coordPlaceholders, ['$1', '$2', '$3']);
  assert.ok(coordSql.includes("'******' || RIGHT("));
  assert.ok(coordSql.includes("'dry_run', 'dry_run'"));
  assert.ok(coordReplExpr.includes("$env.COORDINATOR_TEST_PHONE || '0000'"));
  const coordEvalFn = new Function(
    '$json',
    '$env',
    '$',
    `return (${coordReplExpr.replace(/^=\{\{\s*/, '').replace(/\s*\}\}$/, '')});`
  );
  const coordParams = coordEvalFn(
    { id: 42, ia_number: 'IA9001' },
    { COORDINATOR_TEST_PHONE: '+919876543210' },
    () => ({ item: { json: { ia_number: 'IA9001' } } })
  );
  assert.strictEqual(coordParams.length, 3);
  assert.strictEqual(coordParams[0], 'wa:WF3:42:IA9001:COORDINATOR:LOW_ATTENDANCE_ESCALATION');
  assert.strictEqual(coordParams[1], 'IA9001');
  assert.strictEqual(coordParams[2], '+919876543210');

  const coordParamsFallback = coordEvalFn(
    { id: 42, ia_number: 'IA9001' },
    {},
    () => ({ item: { json: { ia_number: 'IA9001' } } })
  );
  assert.strictEqual(coordParamsFallback.length, 3);
  assert.strictEqual(coordParamsFallback[2], '0000');

  // WF3 wf3-compute SQL structure assertions
  const computeSql = nodesById['wf3-compute'].parameters.query;
  assert.ok(/SELECT DISTINCT/i.test(computeSql), 'Must deduplicate student_subjects');
  assert.ok(/EXISTS\s*\(/i.test(computeSql) && computeSql.includes('FROM phase2_approved_leave lv'));
  assert.ok(!/LEFT JOIN phase2_approved_leave/i.test(computeSql), 'Must not LEFT JOIN phase2_approved_leave');
  assert.ok(computeSql.includes("TRIM(BOTH '_' FROM UPPER(REGEXP_REPLACE("));
  assert.ok(computeSql.includes("WHEN 'test batch' THEN 'TST'"));
  assert.ok(computeSql.includes("WHEN 'weekend batch' THEN 'WKD'"));
  assert.ok(computeSql.includes("WHEN 'regular batch' THEN 'REG'"));
  assert.ok(computeSql.includes('LEFT JOIN policy p ON TRUE'), 'Policy must have safe LEFT JOIN fallback');
  assert.ok(!/COALESCE\([^)]*class[^)]*'CLS'/i.test(computeSql), 'Must not invent CLS for NULL class');
  assert.ok(!/COALESCE\([^)]*batch[^)]*'REG'/i.test(computeSql), 'Must not invent REG for NULL batch');
  assert.ok(computeSql.includes('EXCLUDED_DATA_QUALITY'));
  assert.ok(computeSql.includes('EXCLUDED_MISSING_ENROLMENT'));
  assert.ok(computeSql.includes('POLICY_FALLBACK_WARNING'));

  // 10b. Numeric ID handling on wf3-new-alert-if
  const newAlertExpr = nodesById['wf3-new-alert-if'].parameters.conditions.conditions[0].leftValue
    .replace(/^=\{\{\s*/, '')
    .replace(/\s*\}\}$/, '');
  const evalNewAlert = new Function('$json', `return Boolean(${newAlertExpr});`);
  assert.strictEqual(evalNewAlert({ id: 42 }), true, 'Numeric BIGSERIAL id must pass');
  assert.strictEqual(evalNewAlert({ id: '42' }), true, 'String numeric id must pass');
  assert.strictEqual(evalNewAlert({ id: null }), false);
  assert.strictEqual(evalNewAlert({}), false);
  assert.strictEqual(evalNewAlert({ id: '' }), false);
  assert.strictEqual(evalNewAlert({ id: 0 }), false);

  // Offline WF3 SQL + workflow state simulator matching wf3_low_attendance_monitoring.json
  const normToken = (raw) => {
    const t = String(raw || '')
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '');
    return t || null;
  };
  const normBoardToken = (raw) => {
    const collapsed = String(raw || '').trim().replace(/\s+/g, ' ');
    if (!collapsed) return null;
    const mapped = rules.board_normalization_map[collapsed.toLowerCase()] || collapsed;
    return normToken(mapped);
  };
  const normBatchToken = (raw) => {
    const collapsed = String(raw || '').trim().replace(/\s+/g, ' ');
    if (!collapsed) return null;
    const mapped = rules.batch_type_map[collapsed.toLowerCase()];
    if (mapped) return mapped;
    return normToken(collapsed);
  };

  const simulateWf3 = ({
    configRows = [],
    students = [],
    studentSubjects = [],
    subjects = [],
    enrolments = [],
    conductedSessions = [],
    attendanceLogs = [],
    approvedLeaves = [],
    openAlerts = [],
    whatsappDispatch = [],
    coordinatorPhoneEnv = '',
    targetIaNumber = null,
  }) => {
    const policyRow = configRows.find((c) => c.config_key === 'attendance_policy');
    const policyConfigured = Boolean(policyRow);
    const pv = policyRow?.config_value || {};
    const cfg = {
      policy_configured: policyConfigured,
      policy_fallback_used: !policyConfigured,
      exclude_excused: pv.exclude_excused_from_denominator !== undefined ? Boolean(pv.exclude_excused_from_denominator) : true,
      threshold_pct: Number(pv.low_attendance_threshold_pct ?? 80),
      scope: pv.low_attendance_scope || 'subject_wise',
      require_enrolment: pv.require_explicit_enrolment_date !== undefined ? Boolean(pv.require_explicit_enrolment_date) : true,
    };

    const subjById = new Map(subjects.map((s) => [s.subject_id, s]));
    const stuByIa = new Map(students.map((s) => [String(s.roll_no).trim().toUpperCase(), s]));

    // Deduplicate student_subjects by (ia_number, subject_id)
    const dedupSubjMap = new Map();
    for (const ss of studentSubjects) {
      const ia = String(ss.roll_no || '').trim().toUpperCase();
      if (targetIaNumber && ia !== String(targetIaNumber).trim().toUpperCase()) continue;
      const stu = stuByIa.get(ia);
      const subj = subjById.get(ss.subject_id);
      if (!stu || !subj) continue;
      const key = `${ia}::${subj.subject_id}`;
      if (!dedupSubjMap.has(key)) {
        dedupSubjMap.set(key, {
          ia_number: ia,
          student_name: stu.name,
          raw_class: stu.class,
          raw_board: stu.board,
          raw_batch: stu.batch,
          subject_id: subj.subject_id,
          subject_code: normToken(subj.subject_name),
        });
      }
    }

    const computeRows = [];
    const evalBuckets = new Map();

    for (const item of dedupSubjMap.values()) {
      const nc = normToken(item.raw_class);
      const nb = normBoardToken(item.raw_board);
      const nbt = normBatchToken(item.raw_batch);
      const batchCode = nc && nb && nbt ? `${nc}-${nb}-${nbt}` : null;

      const activeEnr = enrolments.find(
        (e) =>
          String(e.ia_number).trim().toUpperCase() === item.ia_number &&
          e.subject_id === item.subject_id &&
          e.is_active !== false
      );
      const enrolledFrom = activeEnr ? activeEnr.enrolled_from : null;

      const missingFields = [];
      if (!nc) missingFields.push('class');
      if (!nb) missingFields.push('board');
      if (!nbt) missingFields.push('batch');
      if (cfg.require_enrolment && !enrolledFrom) missingFields.push('enrolled_from');

      if (!batchCode) {
        computeRows.push({
          record_status: 'EXCLUDED_DATA_QUALITY',
          exclusion_reason: 'MISSING_OR_INVALID_BATCH_MAPPING',
          missing_fields: missingFields,
          policy_configured: cfg.policy_configured,
          policy_fallback_used: cfg.policy_fallback_used,
          ia_number: item.ia_number,
          student_name: item.student_name,
          batch_code: null,
          scope: cfg.scope,
          scope_subject: item.subject_code,
          denominator_classes: 0,
          percentage: null,
        });
        continue;
      }

      if (cfg.require_enrolment && !enrolledFrom) {
        computeRows.push({
          record_status: 'EXCLUDED_MISSING_ENROLMENT',
          exclusion_reason: 'MISSING_EXPLICIT_ENROLMENT_DATE',
          missing_fields: missingFields,
          policy_configured: cfg.policy_configured,
          policy_fallback_used: cfg.policy_fallback_used,
          ia_number: item.ia_number,
          student_name: item.student_name,
          batch_code: batchCode,
          scope: cfg.scope,
          scope_subject: item.subject_code,
          denominator_classes: 0,
          percentage: null,
        });
        continue;
      }

      const scopeSubject = cfg.scope === 'subject_wise' ? item.subject_code : 'ALL';
      const bKey = `${item.ia_number}::${batchCode}::${cfg.scope}::${scopeSubject}`;
      if (!evalBuckets.has(bKey)) {
        evalBuckets.set(bKey, {
          record_status: 'EVALUATED',
          exclusion_reason: null,
          missing_fields: [],
          policy_configured: cfg.policy_configured,
          policy_fallback_used: cfg.policy_fallback_used,
          ia_number: item.ia_number,
          student_name: item.student_name,
          batch_code: batchCode,
          scope: cfg.scope,
          scope_subject: scopeSubject,
          total_conducted: 0,
          present_classes: 0,
          excused_classes: 0,
          threshold_pct: cfg.threshold_pct,
        });
      }
      const bucket = evalBuckets.get(bKey);

      const matchedSessions = conductedSessions.filter(
        (cs) =>
          cs.batch_code === batchCode &&
          cs.subject_code === item.subject_code &&
          (!enrolledFrom || cs.session_date >= enrolledFrom)
      );

      for (const cs of matchedSessions) {
        bucket.total_conducted += 1;
        const al = attendanceLogs.find(
          (l) => l.conducted_session_id === cs.id && String(l.ia_number).trim().toUpperCase() === item.ia_number
        );
        const hasLeave = approvedLeaves.some(
          (lv) =>
            String(lv.ia_number).trim().toUpperCase() === item.ia_number &&
            lv.status === 'Approved' &&
            cs.session_date >= lv.start_date &&
            cs.session_date <= lv.end_date &&
            (lv.subject_id === null || lv.subject_id === undefined || lv.subject_id === item.subject_id)
        );
        const eff = hasLeave ? 'Excused_Leave' : al ? al.effective_status : 'Absent';
        if (eff === 'Present_Offline' || eff === 'Present_Online') bucket.present_classes += 1;
        if (eff === 'Excused_Leave') bucket.excused_classes += 1;
      }
    }

    for (const b of evalBuckets.values()) {
      const denom = cfg.exclude_excused ? b.total_conducted - b.excused_classes : b.total_conducted;
      const pct = denom > 0 ? Number(((b.present_classes / denom) * 100).toFixed(2)) : 100;
      computeRows.push({
        ...b,
        denominator_classes: denom,
        percentage: pct,
      });
    }

    if (!cfg.policy_configured) {
      computeRows.push({
        record_status: 'POLICY_FALLBACK_WARNING',
        exclusion_reason: 'MISSING_ATTENDANCE_POLICY_CONFIG',
        missing_fields: ['attendance_policy'],
        policy_configured: false,
        policy_fallback_used: true,
        ia_number: null,
        student_name: null,
        batch_code: null,
        scope: cfg.scope,
        scope_subject: 'ALL',
        denominator_classes: 0,
        percentage: null,
      });
    }

    // Node flow: wf3-evaluable-if -> wf3-below-if / wf3-audit-exclusions -> wf3-open-alert / wf3-resolve-alert -> wf3-new-alert-if -> wf3-notify-coord
    const auditIssues = [];
    for (const row of computeRows) {
      if (!(row.record_status === 'EVALUATED' && Boolean(row.batch_code))) {
        auditIssues.push({
          audit_status: row.record_status,
          exclusion_reason: row.exclusion_reason,
          ia_number: row.ia_number,
          subject_code: row.scope_subject,
          missing_fields: row.missing_fields,
          policy_fallback_used: row.policy_fallback_used,
        });
        continue;
      }

      if (Number(row.denominator_classes) > 0 && Number(row.percentage) < Number(row.threshold_pct)) {
        const existingOpen = openAlerts.find(
          (a) =>
            a.ia_number === row.ia_number &&
            a.batch_code === row.batch_code &&
            a.scope === row.scope &&
            a.subject_code === row.scope_subject &&
            a.alert_status === 'OPEN'
        );
        if (!existingOpen) {
          const newId = openAlerts.length + 1;
          openAlerts.push({
            id: newId,
            ia_number: row.ia_number,
            batch_code: row.batch_code,
            scope: row.scope,
            subject_code: row.scope_subject,
            current_percentage: row.percentage,
            alert_status: 'OPEN',
          });
          if (evalNewAlert({ id: newId })) {
            const digits = String(coordinatorPhoneEnv || '0000').replace(/[^0-9]+/g, '') || '0000';
            whatsappDispatch.push({
              idempotency_key: `wa:WF3:${newId}:${row.ia_number}:COORDINATOR:LOW_ATTENDANCE_ESCALATION`,
              ia_number: row.ia_number,
              recipient_phone_masked: '******' + digits.slice(-4),
              gateway_provider: 'dry_run',
              delivery_status: 'dry_run',
            });
          }
        }
      } else {
        for (const a of openAlerts) {
          if (
            a.ia_number === row.ia_number &&
            a.batch_code === row.batch_code &&
            a.scope === row.scope &&
            a.subject_code === row.scope_subject &&
            a.alert_status === 'OPEN'
          ) {
            a.alert_status = 'RESOLVED';
          }
        }
      }
    }

    return { computeRows, auditIssues, openAlerts, whatsappDispatch };
  };

  // Scenarios 2, 3, 4, 5, 6, 7, 8:
  const defaultPolicyConfig = [
    {
      config_key: 'attendance_policy',
      config_value: {
        exclude_excused_from_denominator: true,
        low_attendance_threshold_pct: 80,
        low_attendance_scope: 'subject_wise',
        require_explicit_enrolment_date: true,
      },
    },
  ];
  const subjects = [
    { subject_id: 10, subject_name: ' Mathematics ' },
    { subject_id: 20, subject_name: 'Physics' },
    { subject_id: 30, subject_name: 'Chemistry' },
  ];
  const students = [
    // Duplicate student_subjects, TST batch, underscore trim (' 10th ')
    { roll_no: 'IA9101', name: 'Student One', class: ' 10th ', board: 'Stateboard', batch: 'Test Batch' },
    // WKD batch, missing enrolment on Chemistry
    { roll_no: 'IA9102', name: 'Student Two', class: '12', board: 'CBSE', batch: 'Weekend Batch' },
    // NULL/blank class & NULL batch -> must not invent CLS/REG or drop silently
    { roll_no: 'IA9103', name: 'Blank Class', class: '   ', board: 'CBSE', batch: null },
  ];
  const studentSubjects = [
    // Duplicate (IA9101, 10) three times!
    { roll_no: 'IA9101', subject_id: 10 },
    { roll_no: 'IA9101', subject_id: 10 },
    { roll_no: 'IA9101', subject_id: 10 },
    { roll_no: 'IA9101', subject_id: 20 },
    { roll_no: 'IA9102', subject_id: 30 },
    { roll_no: 'IA9103', subject_id: 10 },
  ];
  const enrolments = [
    // IA9101 enrolled from 2026-12-03 in Math (early 2026-12-01 session must NOT penalize)
    { ia_number: 'IA9101', subject_id: 10, enrolled_from: '2026-12-03', is_active: true },
    { ia_number: 'IA9101', subject_id: 20, enrolled_from: '2026-12-01', is_active: true },
    // IA9102 has NO enrolment row for Chemistry -> must appear in auditIssues
    { ia_number: 'IA9103', subject_id: 10, enrolled_from: '2026-12-01', is_active: true },
  ];
  const conductedSessions = [
    // 10TH-STATE_BOARD-TST Math: 1 pre-enrolment (12-01), 4 post-enrolment (12-03..12-06)
    { id: 1, session_date: '2026-12-01', batch_code: '10TH-STATE_BOARD-TST', subject_code: 'MATHEMATICS' },
    { id: 2, session_date: '2026-12-03', batch_code: '10TH-STATE_BOARD-TST', subject_code: 'MATHEMATICS' },
    { id: 3, session_date: '2026-12-04', batch_code: '10TH-STATE_BOARD-TST', subject_code: 'MATHEMATICS' },
    { id: 4, session_date: '2026-12-05', batch_code: '10TH-STATE_BOARD-TST', subject_code: 'MATHEMATICS' },
    { id: 5, session_date: '2026-12-06', batch_code: '10TH-STATE_BOARD-TST', subject_code: 'MATHEMATICS' },
    // 10TH-STATE_BOARD-TST Physics: 2 sessions (12-04 covered by subject leave for Physics=20, 12-06 unexcused)
    { id: 6, session_date: '2026-12-04', batch_code: '10TH-STATE_BOARD-TST', subject_code: 'PHYSICS' },
    { id: 7, session_date: '2026-12-06', batch_code: '10TH-STATE_BOARD-TST', subject_code: 'PHYSICS' },
    // 12-CBSE-WKD Chemistry session (IA9102 lacks enrolment date)
    { id: 8, session_date: '2026-12-05', batch_code: '12-CBSE-WKD', subject_code: 'CHEMISTRY' },
  ];
  const attendanceLogs = [
    // Math: 12-03 Present, 12-04 Present, 12-05 unlogged (overlapping approved leaves!), 12-06 Absent => 2/(4-1) = 66.67% (<80%)
    { conducted_session_id: 2, ia_number: 'IA9101', effective_status: 'Present_Offline' },
    { conducted_session_id: 3, ia_number: 'IA9101', effective_status: 'Present_Online' },
    { conducted_session_id: 5, ia_number: 'IA9101', effective_status: 'Absent' },
    // Physics: 12-04 Present, 12-06 unlogged (Wait: test subject-specific leave on Math doesn't excuse Physics 12-06!)
    { conducted_session_id: 6, ia_number: 'IA9101', effective_status: 'Present_Offline' },
  ];
  const approvedLeaves = [
    // Two OVERLAPPING approved leaves on 12-05 for IA9101 (general + Math subject-specific): must excuse 12-05 Math ONLY ONCE!
    { ia_number: 'IA9101', status: 'Approved', start_date: '2026-12-05', end_date: '2026-12-05', subject_id: null },
    { ia_number: 'IA9101', status: 'Approved', start_date: '2026-12-05', end_date: '2026-12-05', subject_id: 10 },
    // Subject-specific leave on 12-06 for Math only (NOT Physics): doesn't excuse Math logged 'Absent' (because log exists), doesn't excuse Physics (subject_id=20)
  ];

  const openAlerts = [];
  const dispatches = [];
  const res1 = simulateWf3({
    configRows: defaultPolicyConfig,
    students,
    studentSubjects,
    subjects,
    enrolments,
    conductedSessions,
    attendanceLogs,
    approvedLeaves,
    openAlerts,
    whatsappDispatch: dispatches,
    coordinatorPhoneEnv: '+91 98111-22334',
  });

  const evalMath = res1.computeRows.find((r) => r.ia_number === 'IA9101' && r.scope_subject === 'MATHEMATICS');
  assert.strictEqual(evalMath.batch_code, '10TH-STATE_BOARD-TST', 'Must trim spaces/underscores and map TST');
  assert.strictEqual(evalMath.total_conducted, 4, 'Dedup student_subjects & exclude pre-enrolment 12-01 session');
  assert.strictEqual(evalMath.excused_classes, 1, 'Overlapping approved leaves must count session as excused once');
  assert.strictEqual(evalMath.present_classes, 2);
  assert.strictEqual(evalMath.denominator_classes, 3);
  assert.strictEqual(evalMath.percentage, 66.67);

  const evalPhys = res1.computeRows.find((r) => r.ia_number === 'IA9101' && r.scope_subject === 'PHYSICS');
  assert.strictEqual(evalPhys.present_classes, 1);
  assert.strictEqual(evalPhys.excused_classes, 0, 'Math-only leave must not excuse Physics unlogged session');
  assert.strictEqual(evalPhys.denominator_classes, 2);
  assert.strictEqual(evalPhys.percentage, 50);

  // Missing batch & missing enrolment are surfaced in auditIssues, never dropped or alerted
  const auditBlank = res1.auditIssues.find((a) => a.ia_number === 'IA9103');
  assert.ok(auditBlank, 'NULL/blank class+batch student must be reported in auditIssues');
  assert.strictEqual(auditBlank.exclusion_reason, 'MISSING_OR_INVALID_BATCH_MAPPING');
  assert.ok(auditBlank.missing_fields.includes('class'));
  assert.ok(auditBlank.missing_fields.includes('batch'));

  const auditMissingEnr = res1.auditIssues.find((a) => a.ia_number === 'IA9102');
  assert.ok(auditMissingEnr, 'Missing enrolment date must be visible in auditIssues');
  assert.strictEqual(auditMissingEnr.exclusion_reason, 'MISSING_EXPLICIT_ENROLMENT_DATE');

  // 10. Alert creation, repeat suppression, masked dry-run dispatch, and recovery >= 80%
  assert.strictEqual(openAlerts.length, 2);
  assert.strictEqual(dispatches.length, 2);
  assert.strictEqual(dispatches[0].recipient_phone_masked, '******2334');
  assert.strictEqual(dispatches[0].delivery_status, 'dry_run');

  // Re-run without change: no duplicate alerts or dispatches
  simulateWf3({
    configRows: defaultPolicyConfig,
    students,
    studentSubjects,
    subjects,
    enrolments,
    conductedSessions,
    attendanceLogs,
    approvedLeaves,
    openAlerts,
    whatsappDispatch: dispatches,
    coordinatorPhoneEnv: '+91 98111-22334',
  });
  assert.strictEqual(openAlerts.length, 2);
  assert.strictEqual(dispatches.length, 2);

  // Update Math session 5 to Present_Offline -> 3/3 = 100% (>= 80%): Math alert resolves, Physics remains OPEN
  const updatedLogs = attendanceLogs.map((l) =>
    l.conducted_session_id === 5 ? { ...l, effective_status: 'Present_Offline' } : l
  );
  simulateWf3({
    configRows: defaultPolicyConfig,
    students,
    studentSubjects,
    subjects,
    enrolments,
    conductedSessions,
    attendanceLogs: updatedLogs,
    approvedLeaves,
    openAlerts,
    whatsappDispatch: dispatches,
  });
  const mathAlert = openAlerts.find((a) => a.subject_code === 'MATHEMATICS');
  const physAlert = openAlerts.find((a) => a.subject_code === 'PHYSICS');
  assert.strictEqual(mathAlert.alert_status, 'RESOLVED');
  assert.strictEqual(physAlert.alert_status, 'OPEN');

  // 9. Missing attendance_policy config: explicit fallback (80%, subject_wise) + POLICY_FALLBACK_WARNING
  const resNoPolicy = simulateWf3({
    configRows: [],
    students: [{ roll_no: 'IA9102', name: 'Wkd Student', class: '12', board: 'CBSE', batch: 'Weekend Batch' }],
    studentSubjects: [{ roll_no: 'IA9102', subject_id: 30 }],
    subjects,
    enrolments: [{ ia_number: 'IA9102', subject_id: 30, enrolled_from: '2026-12-01', is_active: true }],
    conductedSessions,
    attendanceLogs: [],
    approvedLeaves: [],
    openAlerts: [],
    whatsappDispatch: [],
  });
  const evalWkd = resNoPolicy.computeRows.find((r) => r.ia_number === 'IA9102' && r.record_status === 'EVALUATED');
  assert.strictEqual(evalWkd.batch_code, '12-CBSE-WKD', 'Weekend Batch must map to WKD');
  assert.strictEqual(evalWkd.policy_fallback_used, true);
  assert.strictEqual(evalWkd.threshold_pct, 80);
  assert.ok(
    resNoPolicy.auditIssues.some((a) => a.audit_status === 'POLICY_FALLBACK_WARNING' && a.exclusion_reason === 'MISSING_ATTENDANCE_POLICY_CONFIG')
  );
});

runTest('WF1 & WF3 normalization parity, explicit override, and approved-leave priority over stale Absent logs', () => {
  const wf1 = JSON.parse(fs.readFileSync(path.join(ROOT, 'workflows', 'wf1_attendance_submission.json'), 'utf8'));
  const wf3 = JSON.parse(fs.readFileSync(path.join(ROOT, 'workflows', 'wf3_low_attendance_monitoring.json'), 'utf8'));
  const rules = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'phase2_rules.json'), 'utf8'));
  const wf1Nodes = Object.fromEntries(wf1.nodes.map((n) => [n.id, n]));
  const wf3Nodes = Object.fromEntries(wf3.nodes.map((n) => [n.id, n]));

  const wf1SessSql = wf1Nodes['wf1-sess-insert'].parameters.query;
  const wf1AttSql = wf1Nodes['wf1-pg-insert'].parameters.query;
  const wf3Sql = wf3Nodes['wf3-compute'].parameters.query;

  // 1. Structural parity checks across WF1 & WF3 SQL
  for (const [label, sql] of [
    ['wf1-sess-insert', wf1SessSql],
    ['wf1-pg-insert', wf1AttSql],
    ['wf3-compute', wf3Sql],
  ]) {
    assert.ok(sql.includes("WHEN 'cbse' THEN 'CBSE'"), `${label} missing CBSE board map`);
    assert.ok(sql.includes("WHEN 'icse' THEN 'ICSE'"), `${label} missing ICSE board map`);
    assert.ok(sql.includes("WHEN 'isc' THEN 'ISC'"), `${label} missing ISC board map`);
    assert.ok(sql.includes("WHEN 'state board' THEN 'State Board'"), `${label} missing State Board map`);
    assert.ok(sql.includes("WHEN 'stateboard' THEN 'State Board'"), `${label} missing stateboard map`);
    assert.ok(sql.includes("WHEN 'state' THEN 'State Board'"), `${label} missing state map`);
    assert.ok(sql.includes("TRIM(BOTH '_' FROM UPPER(REGEXP_REPLACE("), `${label} must trim outer underscores`);
  }

  for (const [label, sql] of [
    ['wf1-pg-insert', wf1AttSql],
    ['wf3-compute', wf3Sql],
  ]) {
    assert.ok(sql.includes("WHEN 'regular batch' THEN 'REG'"), `${label} missing Regular Batch`);
    assert.ok(sql.includes("WHEN 'regular' THEN 'REG'"), `${label} missing Regular`);
    assert.ok(sql.includes("WHEN 'test batch' THEN 'TST'"), `${label} missing Test Batch`);
    assert.ok(sql.includes("WHEN 'weekend batch' THEN 'WKD'"), `${label} missing Weekend Batch`);
    assert.ok(!/COALESCE\([^)]*,'CLS'\)/i.test(sql), `${label} must not invent CLS`);
    assert.ok(!/COALESCE\([^)]*,'BRD'\)/i.test(sql), `${label} must not invent BRD`);
    assert.ok(!/COALESCE\([^)]*,'REG'\)/i.test(sql), `${label} must not invent REG`);
  }
  assert.ok(wf1AttSql.includes('WHERE stu.resolved_batch_code IS NOT NULL'), 'WF1 must guard against NULL batch_code');
  assert.ok(
    wf1AttSql.includes("CASE WHEN $9 = 'Absent' AND leave_match.id IS NOT NULL THEN 'Excused_Leave' ELSE $9 END"),
    'WF1 Excused_Leave submission behavior must remain unchanged'
  );

  // WF3 approved-leave priority check: EXISTS(approved leave) precedes WHEN al.effective_status IS NOT NULL
  const sessStatusesIdx = wf3Sql.indexOf('WHEN EXISTS (');
  const logFallbackIdx = wf3Sql.indexOf('WHEN al.effective_status IS NOT NULL');
  const absentFallbackIdx = wf3Sql.indexOf("ELSE 'Absent'");
  assert.ok(sessStatusesIdx > 0 && logFallbackIdx > sessStatusesIdx && absentFallbackIdx > logFallbackIdx);

  // 2. Execute WF1 Code nodes directly to verify explicit batch_code override, Excused_Leave, whitespace & blank rejection
  const runWf1Validate = new Function('$input', wf1Nodes['wf1-validate'].parameters.jsCode);
  const runWf1SessValidate = new Function('$input', '$env', wf1Nodes['wf1-sess-validate'].parameters.jsCode);

  const explicitOverrideOut = runWf1Validate({
    first: () => ({
      json: {
        body: {
          records: [
            {
              date: '2026-12-07',
              student_ia_number: 'ia9201',
              subject: '  __Physics - Part 1__ ',
              batch_code: '  _10-CBSE-CUSTOM_1_  ',
              session_id: ' _s2_ ',
              attendance_status: 'Excused_Leave',
            },
            {
              date: '2026-12-07',
              student_ia_number: 'ia9202',
              subject: 'Mathematics',
              batch_code: '   ',
              attendance_status: 'Absent',
            },
          ],
        },
      },
    }),
  });
  assert.strictEqual(explicitOverrideOut[0].json.batch_code, '10-CBSE-CUSTOM_1');
  assert.strictEqual(explicitOverrideOut[0].json.subject_code, 'PHYSICS_PART_1');
  assert.strictEqual(explicitOverrideOut[0].json.session_id, 'S2');
  assert.strictEqual(explicitOverrideOut[0].json.submitted_status, 'Excused_Leave');
  assert.strictEqual(explicitOverrideOut[1].json.batch_code, '');
  assert.strictEqual(explicitOverrideOut[1].json.session_key, null);
  assert.strictEqual(explicitOverrideOut[1].json.attendance_id, null);

  const invalidSubjOut = runWf1Validate({
    first: () => ({
      json: {
        body: {
          date: '2026-12-07',
          student_ia_number: 'IA9201',
          subject: '---',
          attendance_status: 'Present_Offline',
        },
      },
    }),
  });
  assert.strictEqual(invalidSubjOut[0].json._request_valid, false);
  assert.strictEqual(invalidSubjOut[0].json._http_status, 400);
  assert.strictEqual(invalidSubjOut[0].json.body.status, 'validation_error');

  const sessOut = runWf1SessValidate(
    {
      first: () => ({
        json: {
          headers: { 'x-webhook-secret': 'test-sec' },
          body: {
            date: '2026-12-07',
            batch_code: ' _12-STATE_BOARD-WKD_ ',
            subject: ' _Chemistry_ ',
            board: '  state   board  ',
          },
        },
      }),
    },
    { PHASE2_WEBHOOK_SECRET: 'test-sec' }
  );
  assert.strictEqual(sessOut[0].json.batch_code, '12-STATE_BOARD-WKD');
  assert.strictEqual(sessOut[0].json.subject_code, 'CHEMISTRY');
  assert.strictEqual(sessOut[0].json.normalized_board, 'state   board'); // normalized by wf1-sess-insert SQL CASE

  assert.throws(
    () =>
      runWf1SessValidate(
        {
          first: () => ({
            json: {
              headers: { 'x-webhook-secret': 'test-sec' },
              body: { date: '2026-12-07', batch_code: '___', subject: 'Physics' },
            },
          }),
        },
        { PHASE2_WEBHOOK_SECRET: 'test-sec' }
      ),
    /Validation failed/
  );

  // 3. WF1 fallback vs WF3 derived normalization parity across all mappings, whitespace, underscores & null/blank values
  const sqlTrimCollapse = (v) => String(v ?? '').trim().replace(/\s+/g, ' ');
  const sqlToken = (v) => {
    const cleaned = String(v ?? '')
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '');
    return cleaned || null;
  };
  const normalizeBoardDisplaySql = (raw) => {
    const t = sqlTrimCollapse(raw);
    if (!t) return null;
    const mapped = rules.board_normalization_map[t.toLowerCase()];
    return mapped || t;
  };
  const normalizeBatchTokenSql = (raw) => {
    const t = sqlTrimCollapse(raw);
    if (!t) return null;
    const mapped = rules.batch_type_map[t.toLowerCase()];
    return mapped || sqlToken(t);
  };
  const deriveWf1Fallback = (stu, explicitBatchCode = '') => {
    const explicit = String(explicitBatchCode || '')
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9-]+/g, '_')
      .replace(/^[_-]+|[_-]+$/g, '');
    const normBoardDisp = normalizeBoardDisplaySql(stu.board);
    if (explicit) return { resolved_batch_code: explicit, normalized_board: normBoardDisp };
    const nc = sqlToken(stu.class);
    const nb = sqlToken(normBoardDisp);
    const nbt = normalizeBatchTokenSql(stu.batch);
    return {
      resolved_batch_code: nc && nb && nbt ? `${nc}-${nb}-${nbt}` : null,
      normalized_board: normBoardDisp,
    };
  };
  const deriveWf3 = (stu) => {
    const nc = sqlToken(stu.class);
    const normBoardDisp = normalizeBoardDisplaySql(stu.board);
    const nb = sqlToken(normBoardDisp);
    const nbt = normalizeBatchTokenSql(stu.batch);
    return {
      batch_code: nc && nb && nbt ? `${nc}-${nb}-${nbt}` : null,
      normalized_board: normBoardDisp,
    };
  };

  const parityCases = [
    { stu: { class: '10', board: 'CBSE', batch: 'Regular Batch' }, expectedBatch: '10-CBSE-REG', expectedBoard: 'CBSE' },
    { stu: { class: '10', board: 'icse', batch: 'Regular' }, expectedBatch: '10-ICSE-REG', expectedBoard: 'ICSE' },
    { stu: { class: '11', board: 'isc', batch: 'Test Batch' }, expectedBatch: '11-ISC-TST', expectedBoard: 'ISC' },
    { stu: { class: '12', board: 'State Board', batch: 'Weekend Batch' }, expectedBatch: '12-STATE_BOARD-WKD', expectedBoard: 'State Board' },
    { stu: { class: '12', board: 'Stateboard', batch: 'Test  Batch' }, expectedBatch: '12-STATE_BOARD-TST', expectedBoard: 'State Board' },
    { stu: { class: ' __9th__ ', board: '  state   board ', batch: '  weekend   batch  ' }, expectedBatch: '9TH-STATE_BOARD-WKD', expectedBoard: 'State Board' },
    { stu: { class: '10', board: 'state', batch: 'Evening Batch' }, expectedBatch: '10-STATE_BOARD-EVENING_BATCH', expectedBoard: 'State Board' },
    { stu: { class: null, board: 'CBSE', batch: 'Regular' }, expectedBatch: null, expectedBoard: 'CBSE' },
    { stu: { class: '   ', board: 'CBSE', batch: 'Regular' }, expectedBatch: null, expectedBoard: 'CBSE' },
    { stu: { class: '___', board: 'CBSE', batch: 'Regular' }, expectedBatch: null, expectedBoard: 'CBSE' },
    { stu: { class: '10', board: '', batch: 'Regular' }, expectedBatch: null, expectedBoard: null },
    { stu: { class: '10', board: 'CBSE', batch: null }, expectedBatch: null, expectedBoard: 'CBSE' },
  ];

  for (const tc of parityCases) {
    const r1 = deriveWf1Fallback(tc.stu, '');
    const r3 = deriveWf3(tc.stu);
    assert.strictEqual(r1.resolved_batch_code, tc.expectedBatch);
    assert.strictEqual(r3.batch_code, tc.expectedBatch);
    assert.strictEqual(r1.resolved_batch_code, r3.batch_code, 'WF1 fallback and WF3 derived must be identical');
    assert.strictEqual(r1.normalized_board, tc.expectedBoard);
    assert.strictEqual(r3.normalized_board, tc.expectedBoard);
  }
  assert.strictEqual(
    deriveWf1Fallback({ class: null, board: null, batch: null }, ' _10-CBSE-REG_ ').resolved_batch_code,
    '10-CBSE-REG',
    'Explicit WF1 override must work even if student fields are NULL'
  );

  // 4. WF3 approved-leave precedence simulation (SQL-faithful 3-tier precedence + multiple overlapping leaves + denominator exclusion)
  const evalSessionStatuses = ({ sessions, logs, leaves, excludeExcused }) => {
    const presentSet = new Set(['Present_Offline', 'Present_Online']);
    let totalConducted = 0;
    let present = 0;
    let excused = 0;
    for (const cs of sessions) {
      totalConducted += 1;
      const hasApprovedLeave = leaves.some(
        (lv) =>
          lv.ia_number === cs.ia_number &&
          lv.status === 'Approved' &&
          cs.session_date >= lv.start_date &&
          cs.session_date <= lv.end_date &&
          (lv.subject_id === null || lv.subject_id === cs.subject_id)
      );
      const log = logs.find((l) => l.conducted_session_id === cs.id && l.ia_number === cs.ia_number);
      const resolved = hasApprovedLeave ? 'Excused_Leave' : log ? log.effective_status : 'Absent';
      if (presentSet.has(resolved)) present += 1;
      if (resolved === 'Excused_Leave') excused += 1;
    }
    const denominator = excludeExcused ? totalConducted - excused : totalConducted;
    const pct = denominator > 0 ? Number(((present / denominator) * 100).toFixed(2)) : 100;
    return { totalConducted, present, excused, denominator, pct };
  };

  const leaveSessions = [
    // S1: Present_Offline, no leave -> stays Present_Offline
    { id: 101, ia_number: 'IA9301', session_date: '2026-12-01', subject_id: 10 },
    // S2: Stale 'Absent' log + TWO overlapping Approved leaves (general + subject) -> Excused_Leave (counted once!)
    { id: 102, ia_number: 'IA9301', session_date: '2026-12-02', subject_id: 10 },
    // S3: No attendance log + matching Approved leave -> Excused_Leave (counted once!)
    { id: 103, ia_number: 'IA9301', session_date: '2026-12-03', subject_id: 10 },
    // S4: Explicit 'Excused_Leave' log with NO phase2_approved_leave row -> log stays authoritative
    { id: 104, ia_number: 'IA9301', session_date: '2026-12-04', subject_id: 10 },
    // S5: Stale 'Absent' log with NO matching leave (pending/other subject leave must NOT excuse) -> stays Absent
    { id: 105, ia_number: 'IA9301', session_date: '2026-12-05', subject_id: 10 },
    // S6: Unlogged session with NO leave -> Absent
    { id: 106, ia_number: 'IA9301', session_date: '2026-12-06', subject_id: 10 },
  ];
  const leaveLogs = [
    { conducted_session_id: 101, ia_number: 'IA9301', effective_status: 'Present_Offline' },
    { conducted_session_id: 102, ia_number: 'IA9301', effective_status: 'Absent' }, // Stale Absent!
    { conducted_session_id: 104, ia_number: 'IA9301', effective_status: 'Excused_Leave' },
    { conducted_session_id: 105, ia_number: 'IA9301', effective_status: 'Absent' },
  ];
  const leaveRecords = [
    // Three overlapping approved leaves covering S2 (12-02) and S3 (12-03)
    { ia_number: 'IA9301', status: 'Approved', start_date: '2026-12-02', end_date: '2026-12-03', subject_id: null },
    { ia_number: 'IA9301', status: 'Approved', start_date: '2026-12-02', end_date: '2026-12-02', subject_id: 10 },
    { ia_number: 'IA9301', status: 'Approved', start_date: '2026-12-03', end_date: '2026-12-03', subject_id: 10 },
    // Non-matching leaves on S5 (Pending, and Approved for wrong subject 20)
    { ia_number: 'IA9301', status: 'Pending', start_date: '2026-12-05', end_date: '2026-12-05', subject_id: null },
    { ia_number: 'IA9301', status: 'Approved', start_date: '2026-12-05', end_date: '2026-12-05', subject_id: 20 },
  ];

  // Option A (exclude_excused = true): 6 total, 1 present (S1), 3 excused (S2, S3, S4) -> denom = 3 (S1, S5, S6), pct = 33.33%
  const exclStats = evalSessionStatuses({ sessions: leaveSessions, logs: leaveLogs, leaves: leaveRecords, excludeExcused: true });
  assert.strictEqual(exclStats.totalConducted, 6);
  assert.strictEqual(exclStats.present, 1);
  assert.strictEqual(exclStats.excused, 3, 'S2 (stale Absent+leave), S3 (unlogged+leave), S4 (log Excused_Leave) each excluded once');
  assert.strictEqual(exclStats.denominator, 3, 'Each excused session excluded exactly once (6 - 3 = 3)');
  assert.strictEqual(exclStats.pct, 33.33);

  // When exclude_excused = false: denominator = 6 -> 1/6 = 16.67%
  const inclStats = evalSessionStatuses({ sessions: leaveSessions, logs: leaveLogs, leaves: leaveRecords, excludeExcused: false });
  assert.strictEqual(inclStats.denominator, 6);
  assert.strictEqual(inclStats.pct, 16.67);
});

runTest('WF1 redesigned pipeline handles writable CTE outcomes, single aggregated response, calendar dates, empty arrays, and all 12 webhook scenarios offline', () => {
  const wf1Raw = fs.readFileSync(path.join(ROOT, 'workflows', 'wf1_attendance_submission.json'), 'utf8');
  const wf1 = JSON.parse(wf1Raw);
  const nodesById = Object.fromEntries(wf1.nodes.map((n) => [n.id, n]));
  const nodesByName = Object.fromEntries(wf1.nodes.map((n) => [n.name, n]));

  // Structural guarantees
  assert.ok(!wf1Raw.includes('DERIVED'), 'WF1 must never emit or contain temporary DERIVED placeholder');
  assert.strictEqual(
    wf1.nodes.filter((n) => n.type === 'n8n-nodes-base.merge').length,
    0,
    'WF1 must not depend on dual-branch Merge nodes'
  );
  const pgInsertNode = nodesById['wf1-pg-insert'];
  assert.ok(!pgInsertNode.continueOnFail, 'wf1-pg-insert must fail loud on DB errors');
  assert.ok(!pgInsertNode.alwaysOutputData, 'wf1-pg-insert relies on top-level SELECT returning 1 outcome row');
  const pgSql = pgInsertNode.parameters.query;
  for (const outcome of ['INSERTED', 'DUPLICATE', 'MISSING_BATCH_METADATA', 'STUDENT_NOT_FOUND']) {
    assert.ok(pgSql.includes(`'${outcome}'`), `SQL must emit explicit outcome ${outcome}`);
  }
  assert.ok(pgSql.includes('FROM (SELECT 1) AS driver'));
  assert.strictEqual(nodesById['wf1-call-wf3'].continueOnFail, true);
  assert.strictEqual(nodesById['wf1-call-wf3'].alwaysOutputData, true);
  assert.strictEqual(nodesById['wf1-call-wf2'].continueOnFail, true);
  assert.strictEqual(nodesById['wf1-call-wf2'].alwaysOutputData, true);
  assert.ok(nodesById['wf1-record-sheet'].parameters.query.includes('sheet_synced = ($2::text IS NULL)'));

  // Compile real Code-node bodies from wf1_attendance_submission.json
  const compileCode = (nodeId, extraArgs = []) =>
    new Function('$input', '$env', '$', ...extraArgs, nodesById[nodeId].parameters.jsCode);

  const runAuth = compileCode('wf1-auth-check');
  const runValidate = compileCode('wf1-validate');
  const runEnvelope = compileCode('wf1-envelope');
  const runExpandInserted = compileCode('wf1-expand-inserted');
  const runPrepWf3 = compileCode('wf1-prep-wf3');
  const runCheckAbsent = compileCode('wf1-check-absent');
  const runExpandAbsent = compileCode('wf1-expand-absent');
  const runAggregate = compileCode('wf1-aggregate');

  const evalExpr = (expr, { $json = {}, $ = () => { throw new Error('unset'); } } = {}) => {
    const clean = expr.replace(/^=\{\{\s*/, '').replace(/\s*\}\}$/, '');
    return new Function('$json', '$', `return (${clean});`)($json, $);
  };

  // Offline WF1 execution harness exercising real node code + writable-CTE Postgres simulator
  const runWf1Simulated = ({
    headers = { 'x-webhook-secret': 'sec-123' },
    body,
    dbState,
    sheetBehavior = () => ({ ok: true }),
    wf3Behavior = () => [],
    wf2Behavior = () => [],
    injectPgOutput = null,
    forcePgError = null,
  }) => {
    const env = { PHASE2_WEBHOOK_SECRET: 'sec-123' };
    const snap = new Map();
    const makeDollar = () => (nodeName) => {
      if (!snap.has(nodeName)) {
        throw new Error(`Node hasn't been executed: ${nodeName}`);
      }
      const items = snap.get(nodeName);
      return {
        all: () => items,
        first: () => items[0],
        item: items[0],
      };
    };
    const wrapInput = (items) => ({
      all: () => items,
      first: () => items[0],
      item: items[0],
    });
    const responses = [];
    const sideEffectCalls = { pgInsert: 0, sheets: [], sheetUpdates: [], wf3: [], wf2: [] };

    // 1. Auth
    const authOut = runAuth(wrapInput([{ json: { headers, body } }]), env, makeDollar());
    snap.set('Verify Webhook Secret', authOut);
    if (!authOut[0].json._authorized) {
      responses.push({ code: 401, body: { status: 'unauthorized' } });
      return { responses, sideEffectCalls };
    }

    // 2. Validate
    const valOut = runValidate(wrapInput(authOut), env, makeDollar());
    snap.set('Validate & Build Attendance ID', valOut);
    if (!valOut[0].json._request_valid) {
      responses.push({ code: 400, body: valOut[0].json.body });
      return { responses, sideEffectCalls };
    }

    // 3. wf1-pg-insert writable-CTE simulation per validated record
    const pgOut = [];
    for (const item of valOut) {
      sideEffectCalls.pgInsert += 1;
      if (forcePgError) {
        throw new Error(forcePgError);
      }
      if (injectPgOutput) {
        pgOut.push({ json: injectPgOutput(item.json) });
        continue;
      }
      const r = item.json;
      const stu = dbState.students.find((s) => s.roll_no.trim().toUpperCase() === r.ia_number);
      if (!stu) {
        pgOut.push({
          json: {
            outcome: 'STUDENT_NOT_FOUND',
            id: null,
            attendance_id: null,
            session_key: null,
            ia_number: r.ia_number,
            student_name: r.student_name || null,
            batch_code: null,
            subject_code: r.subject_code,
            effective_status: null,
            approved_leave_id: null,
            attendance_date: r.attendance_date,
            missing_fields: [],
          },
        });
        continue;
      }

      const normTok = (v) =>
        String(v || '')
          .trim()
          .toUpperCase()
          .replace(/[^A-Z0-9]+/g, '_')
          .replace(/^_+|_+$/g, '') || null;
      const boardMap = { cbse: 'CBSE', icse: 'ICSE', isc: 'ISC', 'state board': 'State Board', stateboard: 'State Board', state: 'State Board' };
      const batchMap = { 'regular batch': 'REG', regular: 'REG', 'test batch': 'TST', 'weekend batch': 'WKD' };
      const nc = normTok(stu.class);
      const boardRaw = String(stu.board || '').trim().replace(/\s+/g, ' ');
      const normBoard = boardRaw ? boardMap[boardRaw.toLowerCase()] || boardRaw : null;
      const nb = normTok(normBoard);
      const batchRaw = String(stu.batch || '').trim().replace(/\s+/g, ' ');
      const nbt = batchRaw ? batchMap[batchRaw.toLowerCase()] || normTok(batchRaw) : null;
      const derivedBatch = nc && nb && nbt ? `${nc}-${nb}-${nbt}` : null;
      const resolvedBatch = r.batch_code || derivedBatch;
      const missingFields = r.batch_code
        ? []
        : [...(!nc ? ['class'] : []), ...(!nb ? ['board'] : []), ...(!nbt ? ['batch'] : [])];

      if (!resolvedBatch) {
        pgOut.push({
          json: {
            outcome: 'MISSING_BATCH_METADATA',
            id: null,
            attendance_id: null,
            session_key: null,
            ia_number: stu.roll_no,
            student_name: r.student_name || stu.name,
            batch_code: null,
            subject_code: r.subject_code,
            effective_status: null,
            approved_leave_id: null,
            attendance_date: r.attendance_date,
            missing_fields: missingFields,
          },
        });
        continue;
      }

      const subj = dbState.subjects.find((s) => s.subject_name.trim().toLowerCase() === r.subject_name.trim().toLowerCase());
      const resolvedSubjCode = subj ? normTok(subj.subject_name) : r.subject_code;
      const compactDate = r.attendance_date.replace(/-/g, '');
      const resolvedSessionKey = `${compactDate}-${resolvedBatch}-${resolvedSubjCode}-${r.session_id}`;
      const resolvedAttendanceId = `${resolvedSessionKey}-${stu.roll_no}`;

      let sess = dbState.conductedSessions.find((s) => s.session_key === resolvedSessionKey);
      if (!sess) {
        sess = { id: dbState.conductedSessions.length + 1, session_key: resolvedSessionKey };
        dbState.conductedSessions.push(sess);
      }

      const existingLog = dbState.attendanceLogs.find((l) => l.attendance_id === resolvedAttendanceId);
      if (existingLog) {
        pgOut.push({
          json: {
            outcome: 'DUPLICATE',
            id: null,
            attendance_id: resolvedAttendanceId,
            session_key: resolvedSessionKey,
            ia_number: stu.roll_no,
            student_name: r.student_name || stu.name,
            batch_code: resolvedBatch,
            subject_code: resolvedSubjCode,
            effective_status: null,
            approved_leave_id: null,
            attendance_date: r.attendance_date,
            missing_fields: [],
          },
        });
        continue;
      }

      const leave = dbState.approvedLeaves.find(
        (lv) =>
          lv.ia_number === stu.roll_no &&
          lv.status === 'Approved' &&
          r.attendance_date >= lv.start_date &&
          r.attendance_date <= lv.end_date &&
          (lv.subject_id === null || (subj && lv.subject_id === subj.subject_id))
      );
      const effStatus = r.submitted_status === 'Absent' && leave ? 'Excused_Leave' : r.submitted_status;
      const newRow = {
        id: dbState.attendanceLogs.length + 1,
        attendance_id: resolvedAttendanceId,
        session_key: resolvedSessionKey,
        ia_number: stu.roll_no,
        student_name: r.student_name || stu.name,
        batch_code: resolvedBatch,
        subject_code: resolvedSubjCode,
        effective_status: effStatus,
        approved_leave_id: leave ? leave.id : null,
        sheet_synced: false,
        sheet_sync_attempts: 0,
        sheet_last_error: null,
      };
      dbState.attendanceLogs.push(newRow);
      pgOut.push({
        json: {
          outcome: 'INSERTED',
          ...newRow,
          attendance_date: r.attendance_date,
          missing_fields: [],
        },
      });
    }
    snap.set('Insert Idempotent Attendance Log', pgOut);

    // 4. Execution Envelope & Has Inserted?
    const envOut = runEnvelope(wrapInput(pgOut), env, makeDollar());
    snap.set('Build Execution Envelope', envOut);

    if (envOut[0].json.has_inserted) {
      const expIns = runExpandInserted(wrapInput(envOut), env, makeDollar());
      snap.set('Expand Inserted Records', expIns);

      // Sheets sync (continueOnFail: true)
      const sheetSyncOut = [];
      for (const item of expIns) {
        sideEffectCalls.sheets.push(item.json.attendance_id);
        let errObj = null;
        try {
          const res = sheetBehavior(item.json);
          sheetSyncOut.push({ json: res });
        } catch (err) {
          errObj = { message: err.message };
          sheetSyncOut.push({ json: { error: errObj } });
        }
      }
      snap.set('Sync Row to Attendance_Log Sheet', sheetSyncOut);

      // Record Sheet Sync Result
      const sheetReplExpr = nodesById['wf1-record-sheet'].parameters.options.queryReplacement;
      const recordSheetOut = [];
      for (let i = 0; i < expIns.length; i++) {
        const sItem = sheetSyncOut[i];
        const params = new Function('$json', '$', `return (${sheetReplExpr.replace(/^=\{\{\s*/, '').replace(/\s*\}\}$/, '')});`)(
          sItem.json,
          (name) => (name === 'Expand Inserted Records' ? { item: expIns[i] } : makeDollar()(name))
        );
        const [attId, errMsg] = params;
        const dbRow = dbState.attendanceLogs.find((l) => l.attendance_id === attId);
        if (dbRow) {
          dbRow.sheet_synced = errMsg === null;
          dbRow.sheet_sync_attempts += 1;
          dbRow.sheet_last_error = errMsg;
        }
        sideEffectCalls.sheetUpdates.push({ attendance_id: attId, sheet_synced: errMsg === null, sheet_last_error: errMsg });
        recordSheetOut.push({ json: { attendance_id: attId, sheet_synced: errMsg === null, sheet_last_error: errMsg } });
      }
      snap.set('Record Sheet Sync Result', recordSheetOut);

      // WF3
      const wf3In = runPrepWf3(wrapInput(recordSheetOut), env, makeDollar());
      snap.set('Prepare WF3 Payloads', wf3In);
      const wf3Out = [];
      for (const item of wf3In) {
        sideEffectCalls.wf3.push(item.json.ia_number);
        try {
          const out = wf3Behavior(item.json);
          if (Array.isArray(out) && out.length > 0) wf3Out.push(...out.map((o) => ({ json: o })));
          else wf3Out.push({ json: {} }); // alwaysOutputData: true
        } catch (err) {
          wf3Out.push({ json: { error: { message: err.message } } }); // continueOnFail: true
        }
      }
      snap.set('Trigger WF3 Low Attendance Check', wf3Out);

      // Absent check -> WF2
      const absentState = runCheckAbsent(wrapInput(wf3Out), env, makeDollar());
      snap.set('Check Any Unexcused Absent', absentState);
      if (absentState[0].json.has_absent) {
        const expAbs = runExpandAbsent(wrapInput(absentState), env, makeDollar());
        snap.set('Expand Absent Records', expAbs);
        const wf2Out = [];
        for (const item of expAbs) {
          sideEffectCalls.wf2.push(item.json.ia_number);
          try {
            const out = wf2Behavior(item.json);
            if (Array.isArray(out) && out.length > 0) wf2Out.push(...out.map((o) => ({ json: o })));
            else wf2Out.push({ json: {} }); // alwaysOutputData: true
          } catch (err) {
            wf2Out.push({ json: { error: { message: err.message } } }); // continueOnFail: true
          }
        }
        snap.set('Trigger WF2 Absentee Notification', wf2Out);
      }
    }

    // Aggregate & Respond
    const aggOut = runAggregate(wrapInput([{}]), env, makeDollar());
    snap.set('Aggregate Webhook Response', aggOut);
    const is400 = evalExpr(nodesById['wf1-is-400-if'].parameters.conditions.conditions[0].leftValue, { $json: aggOut[0].json });
    responses.push({ code: is400 ? 400 : 200, body: aggOut[0].json.body });
    return { responses, sideEffectCalls };
  };

  const makeDb = () => ({
    students: [
      { roll_no: 'IA9501', name: 'Student Present', class: '10', board: 'CBSE', batch: 'Regular Batch' },
      { roll_no: 'IA9502', name: 'Student Absent', class: '10', board: 'Stateboard', batch: 'Test Batch' },
      { roll_no: 'IA9503', name: 'Student Incomplete', class: null, board: 'CBSE', batch: 'Regular' },
    ],
    subjects: [{ subject_id: 10, subject_name: 'Mathematics' }],
    conductedSessions: [],
    attendanceLogs: [],
    approvedLeaves: [],
  });

  // Scenario 1: All inserted (Present + Absent + explicit Excused_Leave)
  const db1 = makeDb();
  const s1 = runWf1Simulated({
    dbState: db1,
    body: {
      records: [
        { date: '2026-12-07', student_ia_number: 'IA9501', subject: 'Mathematics', attendance_status: 'Present_Offline' },
        { date: '2026-12-07', student_ia_number: 'IA9502', subject: 'Mathematics', attendance_status: 'Absent' },
        { date: '2026-12-07', student_ia_number: 'IA9503', batch_code: '10-CBSE-REG', subject: 'Mathematics', attendance_status: 'Excused_Leave' },
      ],
    },
  });
  assert.strictEqual(s1.responses.length, 1);
  assert.strictEqual(s1.responses[0].code, 200);
  assert.strictEqual(s1.responses[0].body.status, 'processed');
  assert.strictEqual(s1.responses[0].body.summary.inserted, 3);
  assert.deepStrictEqual(s1.sideEffectCalls.sheets.length, 3);
  assert.deepStrictEqual(s1.sideEffectCalls.wf3, ['IA9501', 'IA9502', 'IA9503']);
  assert.deepStrictEqual(s1.sideEffectCalls.wf2, ['IA9502']);
  assert.strictEqual(s1.responses[0].body.results[2].effective_status, 'Excused_Leave');
  assert.ok(!JSON.stringify(s1.responses[0].body).includes('DERIVED'));

  // Scenario 2 & 6: All duplicates (inserted branch receives 0 items) -> 0 Sheets/WF2/WF3 calls, real resolved IDs
  const s2 = runWf1Simulated({
    dbState: db1,
    body: {
      records: [
        { date: '2026-12-07', student_ia_number: 'IA9501', subject: 'Mathematics', attendance_status: 'Present_Offline' },
        { date: '2026-12-07', student_ia_number: 'IA9502', subject: 'Mathematics', attendance_status: 'Absent' },
      ],
    },
  });
  assert.strictEqual(s2.responses.length, 1);
  assert.strictEqual(s2.responses[0].code, 200);
  assert.strictEqual(s2.responses[0].body.status, 'skipped_duplicate');
  assert.strictEqual(s2.responses[0].body.results[0].attendance_id, '20261207-10-CBSE-REG-MATHEMATICS-S1-IA9501');
  assert.strictEqual(s2.responses[0].body.results[1].attendance_id, '20261207-10-STATE_BOARD-TST-MATHEMATICS-S1-IA9502');
  assert.strictEqual(s2.sideEffectCalls.sheets.length, 0);
  assert.strictEqual(s2.sideEffectCalls.wf2.length, 0);
  assert.strictEqual(s2.sideEffectCalls.wf3.length, 0);

  // Scenario 3: All missing student metadata -> HTTP 400 validation_error, 0 DB inserts
  const db3 = makeDb();
  const s3 = runWf1Simulated({
    dbState: db3,
    body: { date: '2026-12-07', student_ia_number: 'IA9503', subject: 'Mathematics', attendance_status: 'Present_Offline' },
  });
  assert.strictEqual(s3.responses.length, 1);
  assert.strictEqual(s3.responses[0].code, 400);
  assert.strictEqual(s3.responses[0].body.status, 'validation_error');
  assert.deepStrictEqual(s3.responses[0].body.results[0].outcome, 'MISSING_BATCH_METADATA');
  assert.deepStrictEqual(s3.responses[0].body.results[0].missing_fields, ['class']);
  assert.strictEqual(db3.attendanceLogs.length, 0);
  assert.strictEqual(s3.sideEffectCalls.sheets.length, 0);

  // Scenario 4: All unknown students -> HTTP 400 validation_error
  const s4 = runWf1Simulated({
    dbState: db3,
    body: { date: '2026-12-07', student_ia_number: 'IA9999', subject: 'Mathematics', attendance_status: 'Absent' },
  });
  assert.strictEqual(s4.responses.length, 1);
  assert.strictEqual(s4.responses[0].code, 400);
  assert.strictEqual(s4.responses[0].body.results[0].outcome, 'STUDENT_NOT_FOUND');

  // Scenario 5: Mixed results (1 inserted + 1 duplicate + 1 missing metadata + 1 unknown) -> HTTP 200 partial_success
  const s5 = runWf1Simulated({
    dbState: db1,
    body: {
      records: [
        { date: '2026-12-08', student_ia_number: 'IA9501', subject: 'Mathematics', attendance_status: 'Present_Offline' },
        { date: '2026-12-07', student_ia_number: 'IA9501', subject: 'Mathematics', attendance_status: 'Present_Offline' },
        { date: '2026-12-08', student_ia_number: 'IA9503', subject: 'Mathematics', attendance_status: 'Absent' },
        { date: '2026-12-08', student_ia_number: 'IA9999', subject: 'Mathematics', attendance_status: 'Present_Offline' },
      ],
    },
  });
  assert.strictEqual(s5.responses.length, 1);
  assert.strictEqual(s5.responses[0].code, 200);
  assert.strictEqual(s5.responses[0].body.status, 'partial_success');
  assert.strictEqual(s5.responses[0].body.summary.total, 4);
  assert.strictEqual(s5.responses[0].body.summary.inserted, 1);
  assert.strictEqual(s5.responses[0].body.summary.skipped_duplicate, 1);
  assert.strictEqual(s5.responses[0].body.summary.validation_errors, 2);
  assert.deepStrictEqual(s5.sideEffectCalls.sheets, ['20261208-10-CBSE-REG-MATHEMATICS-S1-IA9501']);
  assert.deepStrictEqual(s5.sideEffectCalls.wf3, ['IA9501']);
  assert.deepStrictEqual(s5.sideEffectCalls.wf2, []);

  // Scenario 7: All inserted (non-inserted branch has 0 items) & 0 absents -> 1 response
  const db7 = makeDb();
  const s7 = runWf1Simulated({
    dbState: db7,
    body: { date: '2026-12-09', student_ia_number: 'IA9501', subject: 'Mathematics', attendance_status: 'Present_Offline' },
  });
  assert.strictEqual(s7.responses.length, 1);
  assert.strictEqual(s7.responses[0].code, 200);
  assert.strictEqual(s7.responses[0].body.status, 'processed');

  // Scenario 8: Google Sheets failure -> sheet_synced remains false, sheet_last_error recorded, HTTP 200 warning
  const s8 = runWf1Simulated({
    dbState: db7,
    body: { date: '2026-12-10', student_ia_number: 'IA9501', subject: 'Mathematics', attendance_status: 'Present_Offline' },
    sheetBehavior: () => {
      throw new Error('Google Sheets quota exceeded postgres://user:secret@host/db');
    },
  });
  assert.strictEqual(s8.responses.length, 1);
  assert.strictEqual(s8.responses[0].code, 200);
  assert.strictEqual(s8.responses[0].body.status, 'processed_with_side_effect_warnings');
  assert.strictEqual(s8.responses[0].body.side_effects.sheets_failed, 1);
  assert.strictEqual(s8.sideEffectCalls.sheetUpdates[0].sheet_synced, false);
  assert.ok(s8.sideEffectCalls.sheetUpdates[0].sheet_last_error.includes('[REDACTED_DB_URL]'));
  assert.ok(!s8.sideEffectCalls.sheetUpdates[0].sheet_last_error.includes('secret'));

  // Scenario 9 & 10: WF3 empty/failure + WF2 failure -> distinct side_effects counts, WF2 still reached even when WF3 fails!
  const s910 = runWf1Simulated({
    dbState: db7,
    body: { date: '2026-12-10', student_ia_number: 'IA9502', subject: 'Mathematics', attendance_status: 'Absent' },
    wf3Behavior: () => {
      throw new Error('WF3 timeout');
    },
    wf2Behavior: () => {
      throw new Error('WF2 invalid parent phone');
    },
  });
  assert.strictEqual(s910.responses.length, 1);
  assert.strictEqual(s910.responses[0].code, 200);
  assert.strictEqual(s910.responses[0].body.status, 'processed_with_side_effect_warnings');
  assert.strictEqual(s910.responses[0].body.side_effects.wf3_failed, 1);
  assert.strictEqual(s910.responses[0].body.side_effects.wf2_failed, 1);
  assert.strictEqual(s910.responses[0].body.summary.validation_errors, 0);

  // Scenario 11: PostgreSQL error in wf1-pg-insert throws -> never misclassified as duplicate/validation failure
  assert.throws(
    () =>
      runWf1Simulated({
        dbState: db7,
        body: { date: '2026-12-11', student_ia_number: 'IA9501', subject: 'Mathematics', attendance_status: 'Present_Offline' },
        forcePgError: 'connection terminated unexpectedly',
      }),
    /connection terminated unexpectedly/
  );
  assert.throws(
    () =>
      runWf1Simulated({
        dbState: db7,
        body: { date: '2026-12-11', student_ia_number: 'IA9501', subject: 'Mathematics', attendance_status: 'Present_Offline' },
        injectPgOutput: () => ({ outcome: 'UNEXPECTED_ERROR' }),
      }),
    /unexpected outcome/
  );

  // Scenario 12: Empty records array & invalid real calendar dates -> HTTP 400 validation_error, 0 DB calls
  const s12Empty = runWf1Simulated({ dbState: db7, body: { records: [] } });
  assert.strictEqual(s12Empty.responses.length, 1);
  assert.strictEqual(s12Empty.responses[0].code, 400);
  assert.strictEqual(s12Empty.responses[0].body.status, 'validation_error');
  assert.strictEqual(s12Empty.sideEffectCalls.pgInsert, 0);

  for (const badDate of ['2026-02-31', '2025-02-29', '2026-13-01']) {
    const sBadDate = runWf1Simulated({
      dbState: db7,
      body: { date: badDate, student_ia_number: 'IA9501', subject: 'Mathematics', attendance_status: 'Present_Offline' },
    });
    assert.strictEqual(sBadDate.responses.length, 1);
    assert.strictEqual(sBadDate.responses[0].code, 400, `${badDate} must fail calendar validation`);
    assert.strictEqual(sBadDate.sideEffectCalls.pgInsert, 0);
  }
});

runTest('WF2 absentee notification processes multi-student batches, checks approved leave, tracks dispatch/message IDs, enforces dry-run, and isolates failures', () => {
  const wf2Raw = fs.readFileSync(path.join(ROOT, 'workflows', 'wf2_absentee_whatsapp_notifications.json'), 'utf8');
  const wf2 = parseStrictJsonNoDups(wf2Raw, 'wf2_absentee_whatsapp_notifications.json');
  const nodesById = Object.fromEntries(wf2.nodes.map((n) => [n.id, n]));

  // Structural guarantees
  assert.strictEqual(wf2.settings?.errorWorkflow, 'WF8_ERROR_HANDLING_MONITORING');
  assert.ok(!nodesById['wf2-prepare-msg'].parameters.jsCode.includes('$input.first()'), 'Must not restrict to $input.first()');
  assert.strictEqual(nodesById['wf2-waha-send'].continueOnFail, true);
  assert.strictEqual(nodesById['wf2-waha-send'].retryOnFail, false, 'HTTP auto-retry must be disabled so DB-controlled retries are unambiguous');
  assert.strictEqual(nodesById['wf2-waha-send'].maxTries, undefined, 'maxTries must not multiply DB retry attempts');
  assert.ok(nodesById['wf2-fetch-context'].parameters.query.includes('LEFT JOIN LATERAL'), 'Must use deterministic LATERAL contact selection');
  assert.ok(nodesById['wf2-fetch-context'].parameters.query.includes('sc0.is_active DESC'), 'Must prioritize active contacts');
  assert.ok(nodesById['wf2-fetch-context'].parameters.query.includes('contact_is_active'));
  assert.ok(nodesById['wf2-reserve-dispatch'].parameters.query.includes('WITH ins AS ('));
  assert.ok(nodesById['wf2-reserve-dispatch'].parameters.query.includes('retried AS ('));
  assert.ok(nodesById['wf2-reserve-dispatch'].parameters.query.includes('needs_attendance_reconcile'));
  assert.ok(nodesById['wf2-pair-delivery'], 'wf2-pair-delivery Code node must exist');
  assert.ok(nodesById['wf2-record-dispatch'].parameters.query.includes('gateway_message_id'));
  assert.ok(nodesById['wf2-record-dispatch'].parameters.query.includes('sent_at'));
  assert.ok(nodesById['wf2-record-dispatch'].parameters.query.includes('delivery_status'));
  assert.strictEqual(nodesById['wf2-update-log'].continueOnFail, true);
  assert.ok(nodesById['wf2-reconcile-log'], 'wf2-reconcile-log node must exist');
  assert.strictEqual(nodesById['wf2-reconcile-log'].continueOnFail, true);
  assert.ok(nodesById['wf2-reconcile-log'].parameters.query.includes("wd.delivery_status IN ('sent', 'delivered', 'read')"));
  assert.ok(!nodesById['wf2-reserve-dispatch'].continueOnFail, 'DB errors must fail to WF8');
  assert.strictEqual(new Set(wf2.nodes.map((n) => n.id)).size, wf2.nodes.length);
  assert.strictEqual(new Set(wf2.nodes.map((n) => n.name)).size, wf2.nodes.length);
  const wf2Names = new Set(wf2.nodes.map((n) => n.name));
  const expectedWf2Conns = {
    'Execute Workflow Trigger': [['Check Approved Leave & Parent Contact']],
    'Check Approved Leave & Parent Contact': [['Normalize Phone & Build Idempotent Payload']],
    'Normalize Phone & Build Idempotent Payload': [['Any Eligible Unexcused Absentees?']],
    'Any Eligible Unexcused Absentees?': [['Expand Eligible Absentees'], ['Summarize WF2 Outcomes']],
    'Expand Eligible Absentees': [['Reserve Idempotent WhatsApp Dispatch']],
    'Reserve Idempotent WhatsApp Dispatch': [['Filter Newly Reserved Dispatch']],
    'Filter Newly Reserved Dispatch': [['Any Newly Reserved Dispatch?']],
    'Any Newly Reserved Dispatch?': [['Expand Newly Reserved'], ['Check Reconciliation Needed']],
    'Expand Newly Reserved': [['Live Send Enabled (Not Dry Run)?']],
    'Live Send Enabled (Not Dry Run)?': [['WhatsApp Adapter Send Text'], ['Update Parent_Alert_Sent Flag (Dry Run)']],
    'WhatsApp Adapter Send Text': [['Pair Gateway Delivery Result']],
    'Pair Gateway Delivery Result': [['Record Gateway Dispatch Result']],
    'Record Gateway Dispatch Result': [['Update Parent_Alert_Sent Flag']],
    'Update Parent_Alert_Sent Flag': [['Check Reconciliation Needed']],
    'Update Parent_Alert_Sent Flag (Dry Run)': [['Check Reconciliation Needed']],
    'Check Reconciliation Needed': [['Any Attendance Flag Reconciliation Needed?']],
    'Any Attendance Flag Reconciliation Needed?': [['Expand Reconciliation Items'], ['Summarize WF2 Outcomes']],
    'Expand Reconciliation Items': [['Reconcile Attendance Alert Flag']],
    'Reconcile Attendance Alert Flag': [['Summarize WF2 Outcomes']],
  };
  assert.deepStrictEqual(Object.keys(wf2.connections).sort(), Object.keys(expectedWf2Conns).sort());
  for (const [src, exp] of Object.entries(expectedWf2Conns)) {
    assert.ok(wf2Names.has(src), `Missing source ${src}`);
    const actual = wf2.connections[src].main.map((b) => b.map((e) => e.node));
    assert.deepStrictEqual(actual, exp, `WF2 branch mismatch on ${src}`);
  }

  const compile = (id) => new Function('$input', '$env', '$', nodesById[id].parameters.jsCode);
  const runPrep = compile('wf2-prepare-msg');
  const runExpElig = compile('wf2-expand-eligible');
  const runFilterRes = compile('wf2-filter-reserved');
  const runExpRes = compile('wf2-expand-reserved');
  const runPairDelivery = compile('wf2-pair-delivery');
  const runCheckReconcile = compile('wf2-check-reconcile');
  const runExpReconcile = compile('wf2-expand-reconcile');
  const runSummary = compile('wf2-summary');
  const evalExpr = (expr, { $json = {}, $env = {}, $ = () => { throw new Error('unset'); } } = {}) => {
    const clean = String(expr).replace(/^=\{\{\s*/, '').replace(/\s*\}\}$/, '');
    return new Function('$json', '$env', '$', `return (${clean});`)($json, $env, $);
  };

  const runWf2Simulated = ({
    inputs,
    dbState,
    env = { WHATSAPP_DRY_RUN: 'true', WHATSAPP_PROVIDER: 'dry_run', WAHA_BASE_URL: 'http://waha:3000', WAHA_SESSION: 'default' },
    gatewayHandler = () => ({ id: 'waha-msg-1' }),
    forceDbError = false,
    forceAttUpdateError = null,
    forceReconcileError = null,
  }) => {
    const snap = new Map();
    const wrap = (items) => ({ all: () => items, first: () => items[0], item: items[0] });
    const makeDollar = () => (name) => {
      if (!snap.has(name)) throw new Error(`Node not run: ${name}`);
      const items = snap.get(name);
      return { all: () => items, first: () => items[0], item: items[0] };
    };
    const gatewayCalls = [];

    // 1. wf2-fetch-context (SQL simulation per input with deterministic LATERAL contact sort)
    const fetched = [];
    for (const inp of inputs) {
      if (forceDbError) throw new Error('Simulated Postgres error -> WF8');
      const al = dbState.attendanceLogs.find((a) => a.attendance_id === inp.attendance_id);
      if (!al) {
        fetched.push({ json: { req_attendance_id: inp.attendance_id, attendance_id: null } });
        continue;
      }
      const matchingContacts = dbState.contacts
        .filter((c) => c.ia_number.trim().toUpperCase() === al.ia_number.trim().toUpperCase())
        .slice()
        .sort((a, b) => {
          const activeDiff = (b.is_active === true ? 1 : 0) - (a.is_active === true ? 1 : 0);
          if (activeDiff !== 0) return activeDiff;
          const phoneA = String(a.parent_phone || '').trim() ? 0 : 1;
          const phoneB = String(b.parent_phone || '').trim() ? 0 : 1;
          if (phoneA !== phoneB) return phoneA - phoneB;
          const updDiff = String(b.updated_at || '').localeCompare(String(a.updated_at || ''));
          if (updDiff !== 0) return updDiff;
          const syncDiff = String(b.synced_at || '').localeCompare(String(a.synced_at || ''));
          if (syncDiff !== 0) return syncDiff;
          const crtDiff = String(b.created_at || '').localeCompare(String(a.created_at || ''));
          if (crtDiff !== 0) return crtDiff;
          return String(a.ia_number).localeCompare(String(b.ia_number));
        });
      const contact = matchingContacts[0] || null;
      const hasLeave = dbState.approvedLeaves.some(
        (lv) =>
          lv.ia_number.trim().toUpperCase() === al.ia_number.trim().toUpperCase() &&
          lv.status === 'Approved' &&
          al.attendance_date >= lv.start_date &&
          al.attendance_date <= lv.end_date &&
          (lv.subject_id === null || lv.subject_id === undefined || lv.subject_id === al.subject_id)
      );
      fetched.push({
        json: {
          req_attendance_id: inp.attendance_id,
          attendance_id: al.attendance_id,
          attendance_date: al.attendance_date,
          ia_number: al.ia_number,
          student_name: al.student_name,
          effective_status: al.effective_status,
          parent_alert_sent: Boolean(al.parent_alert_sent),
          contact_found: Boolean(contact),
          contact_is_active: contact ? contact.is_active === true : false,
          parent_phone: contact ? contact.parent_phone : null,
          has_approved_leave: hasLeave,
        },
      });
    }
    snap.set('Check Approved Leave & Parent Contact', fetched);

    // 2. wf2-prepare-msg
    const prepOut = runPrep(wrap(fetched), env, makeDollar());
    snap.set('Normalize Phone & Build Idempotent Payload', prepOut);

    if (evalExpr(nodesById['wf2-leave-if'].parameters.conditions.conditions[0].leftValue, { $json: prepOut[0].json })) {
      const eligOut = runExpElig(wrap(prepOut), env, makeDollar());
      snap.set('Expand Eligible Absentees', eligOut);

      // 3. wf2-reserve-dispatch atomic ins + retried CTE simulation per eligible item
      const resRepl = nodesById['wf2-reserve-dispatch'].parameters.options.queryReplacement;
      const resOut = [];
      for (const item of eligOut) {
        const [k, ia, masked, provider, status, attId, dryRunFlag, maxRetries, curAlertSent] = evalExpr(resRepl, { $json: item.json, $: makeDollar() });
        const existing = dbState.whatsappDispatch.find((d) => d.idempotency_key === k);
        if (existing) {
          if (dryRunFlag === false && existing.delivery_status === 'failed' && existing.retry_count < maxRetries) {
            existing.delivery_status = 'pending';
            existing.gateway_provider = provider;
            existing.recipient_phone_masked = masked;
            resOut.push({
              json: {
                reserved_new: true,
                is_retry: true,
                dispatch_id: existing.id,
                delivery_status: existing.delivery_status,
                existing_gateway_message_id: existing.gateway_message_id || null,
                existing_sent_at: existing.sent_at || null,
                retry_count: existing.retry_count,
                retry_exhausted: false,
                needs_attendance_reconcile: false,
                idempotency_key: k,
                attendance_id: attId,
                ia_number: ia,
                parent_masked: masked,
                dry_run: dryRunFlag,
              },
            });
          } else {
            const needsReconcile =
              dryRunFlag === false &&
              ['sent', 'delivered', 'read'].includes(existing.delivery_status) &&
              Boolean(String(existing.gateway_message_id || '').trim()) &&
              curAlertSent === false;
            resOut.push({
              json: {
                reserved_new: false,
                is_retry: false,
                dispatch_id: existing.id,
                delivery_status: existing.delivery_status,
                existing_gateway_message_id: existing.gateway_message_id || null,
                existing_sent_at: existing.sent_at || null,
                retry_count: existing.retry_count,
                retry_exhausted: existing.delivery_status === 'failed' && existing.retry_count >= maxRetries,
                needs_attendance_reconcile: needsReconcile,
                idempotency_key: k,
                attendance_id: attId,
                ia_number: ia,
                parent_masked: masked,
                dry_run: dryRunFlag,
              },
            });
          }
        } else {
          const newRow = {
            id: dbState.whatsappDispatch.length + 1,
            idempotency_key: k,
            workflow_name: 'WF2',
            ia_number: ia,
            recipient_role: 'parent',
            recipient_phone_masked: masked,
            message_type: 'absentee_alert',
            gateway_provider: provider,
            gateway_message_id: null,
            delivery_status: status,
            retry_count: 0,
            last_error: null,
            sent_at: null,
          };
          dbState.whatsappDispatch.push(newRow);
          resOut.push({
            json: {
              reserved_new: true,
              is_retry: false,
              dispatch_id: newRow.id,
              delivery_status: newRow.delivery_status,
              existing_gateway_message_id: null,
              existing_sent_at: null,
              retry_count: 0,
              retry_exhausted: false,
              needs_attendance_reconcile: false,
              idempotency_key: k,
              attendance_id: attId,
              ia_number: ia,
              parent_masked: masked,
              dry_run: dryRunFlag,
            },
          });
        }
      }
      snap.set('Reserve Idempotent WhatsApp Dispatch', resOut);

      const filterOut = runFilterRes(wrap(resOut), env, makeDollar());
      snap.set('Filter Newly Reserved Dispatch', filterOut);

      if (evalExpr(nodesById['wf2-new-dispatch-if'].parameters.conditions.conditions[0].leftValue, { $json: filterOut[0].json })) {
        const expRes = runExpRes(wrap(filterOut), env, makeDollar());
        snap.set('Expand Newly Reserved', expRes);

        const isLive = evalExpr(nodesById['wf2-dryrun-if'].parameters.conditions.conditions[0].leftValue, { $json: expRes[0].json });
        if (!isLive) {
          for (const item of expRes) {
            const logRow = dbState.attendanceLogs.find((l) => l.attendance_id === item.json.attendance_id);
            if (logRow) logRow.parent_alert_sent = false;
          }
        } else {
          const wahaOut = [];
          const wahaUrlExpr = nodesById['wf2-waha-send'].parameters.url;
          const wahaBodyExpr = nodesById['wf2-waha-send'].parameters.jsonBody;
          for (let idx = 0; idx < expRes.length; idx++) {
            const item = expRes[idx];
            const url = evalExpr(wahaUrlExpr, { $json: item.json, $env: env, $: makeDollar() });
            const bodyJson = JSON.parse(evalExpr(wahaBodyExpr, { $json: item.json, $env: env, $: makeDollar() }));
            gatewayCalls.push({ ia_number: item.json.ia_number, url, body: bodyJson });
            try {
              const resp = gatewayHandler(item.json, bodyJson);
              wahaOut.push({ json: resp, pairedItem: { item: idx } });
            } catch (err) {
              wahaOut.push({ json: { error: { message: err.message } }, pairedItem: { item: idx } }); // continueOnFail: true
            }
          }
          snap.set('WhatsApp Adapter Send Text', wahaOut);

          const pairedOut = runPairDelivery(wrap(wahaOut), env, makeDollar());
          snap.set('Pair Gateway Delivery Result', pairedOut);

          const recReplExpr = nodesById['wf2-record-dispatch'].parameters.options.queryReplacement;
          const recOut = [];
          for (let i = 0; i < pairedOut.length; i++) {
            const params = evalExpr(recReplExpr, {
              $json: pairedOut[i].json,
              $: makeDollar(),
            });
            const [dispId, msgId, errText] = params;
            const dRow = dbState.whatsappDispatch.find((d) => d.id === dispId);
            const hasValidId = typeof msgId === 'string' && msgId.trim().length > 0;
            if (dRow) {
              if (!errText && hasValidId) {
                dRow.delivery_status = 'sent';
                dRow.gateway_message_id = msgId.trim();
                dRow.sent_at = '2026-12-07T06:55:00Z';
                dRow.last_error = null;
              } else {
                dRow.delivery_status = 'failed';
                dRow.retry_count += 1;
                dRow.last_error = errText || 'Missing or invalid gateway_message_id';
              }
            }
            recOut.push({
              json: {
                dispatch_id: dRow.id,
                ia_number: dRow.ia_number,
                delivery_status: dRow.delivery_status,
                gateway_message_id: dRow.gateway_message_id,
                retry_count: dRow.retry_count,
                sent_at: dRow.sent_at,
                last_error: dRow.last_error,
              },
            });
          }
          snap.set('Record Gateway Dispatch Result', recOut);

          const updReplExpr = nodesById['wf2-update-log'].parameters.options.queryReplacement;
          const attUpdOut = [];
          for (let i = 0; i < recOut.length; i++) {
            const [attId, delivStatus, gwId] = evalExpr(updReplExpr, {
              $json: recOut[i].json,
              $: (name) => (name === 'Pair Gateway Delivery Result' ? { item: pairedOut[i] } : makeDollar()(name)),
            });
            const attErrMsg = typeof forceAttUpdateError === 'function' ? forceAttUpdateError(attId) : null;
            if (attErrMsg) {
              attUpdOut.push({ json: { error: { message: attErrMsg } } }); // continueOnFail: true
              continue;
            }
            const logRow = dbState.attendanceLogs.find((l) => l.attendance_id === attId);
            if (logRow) {
              if (delivStatus === 'sent' && typeof gwId === 'string' && gwId.trim().length > 0) {
                logRow.parent_alert_sent = true;
              }
              attUpdOut.push({ json: { attendance_id: logRow.attendance_id, ia_number: logRow.ia_number, parent_alert_sent: Boolean(logRow.parent_alert_sent) } });
            } else {
              attUpdOut.push({ json: {} });
            }
          }
          snap.set('Update Parent_Alert_Sent Flag', attUpdOut);
        }
      }

      // Check Reconciliation Needed -> Any Attendance Flag Reconciliation Needed?
      const checkRecOut = runCheckReconcile(wrap([{}]), env, makeDollar());
      snap.set('Check Reconciliation Needed', checkRecOut);
      if (evalExpr(nodesById['wf2-reconcile-if'].parameters.conditions.conditions[0].leftValue, { $json: checkRecOut[0].json })) {
        const expRecOut = runExpReconcile(wrap(checkRecOut), env, makeDollar());
        snap.set('Expand Reconciliation Items', expRecOut);
        const recRepl = nodesById['wf2-reconcile-log'].parameters.options.queryReplacement;
        const recLogOut = [];
        for (const rItem of expRecOut) {
          const [attId, dispId] = evalExpr(recRepl, { $json: rItem.json, $: makeDollar() });
          const recErrMsg = typeof forceReconcileError === 'function' ? forceReconcileError(attId) : null;
          if (recErrMsg) {
            recLogOut.push({ json: { error: { message: recErrMsg } } });
            continue;
          }
          const logRow = dbState.attendanceLogs.find((l) => l.attendance_id === attId);
          const dispRow = dbState.whatsappDispatch.find((d) => d.id === dispId);
          if (
            logRow &&
            dispRow &&
            ['sent', 'delivered', 'read'].includes(dispRow.delivery_status) &&
            Boolean(String(dispRow.gateway_message_id || '').trim())
          ) {
            logRow.parent_alert_sent = true;
            recLogOut.push({
              json: {
                attendance_id: logRow.attendance_id,
                ia_number: logRow.ia_number,
                parent_alert_sent: true,
                dispatch_id: dispRow.id,
                delivery_status: dispRow.delivery_status,
                gateway_message_id: dispRow.gateway_message_id,
                sent_at: dispRow.sent_at,
              },
            });
          } else {
            recLogOut.push({ json: {} });
          }
        }
        snap.set('Reconcile Attendance Alert Flag', recLogOut);
      }
    }

    const summaryOut = runSummary(wrap([{}]), env, makeDollar());
    return { summary: summaryOut[0].json, gatewayCalls };
  };

  const makeWf2Db = () => ({
    attendanceLogs: [
      { attendance_id: 'ATT-1', attendance_date: '2026-12-07', ia_number: 'IA9601', student_name: 'One', subject_id: 10, effective_status: 'Absent', parent_alert_sent: false },
      { attendance_id: 'ATT-2', attendance_date: '2026-12-07', ia_number: 'IA9602', student_name: 'Two', subject_id: 10, effective_status: 'Absent', parent_alert_sent: false },
      { attendance_id: 'ATT-LEAVE', attendance_date: '2026-12-07', ia_number: 'IA9603', student_name: 'Three', subject_id: 10, effective_status: 'Absent', parent_alert_sent: false },
      { attendance_id: 'ATT-EXCUSED', attendance_date: '2026-12-07', ia_number: 'IA9604', student_name: 'Four', subject_id: 10, effective_status: 'Excused_Leave', parent_alert_sent: false },
      { attendance_id: 'ATT-BADPHONE', attendance_date: '2026-12-07', ia_number: 'IA9605', student_name: 'Five', subject_id: 10, effective_status: 'Absent', parent_alert_sent: false },
    ],
    contacts: [
      { ia_number: 'IA9601', parent_phone: '9876543210', is_active: true },
      { ia_number: 'IA9602', parent_phone: '+91 98765-43211', is_active: true },
      { ia_number: 'IA9603', parent_phone: '9876543212', is_active: true },
      { ia_number: 'IA9604', parent_phone: '9876543213', is_active: true },
      { ia_number: 'IA9605', parent_phone: '123', is_active: true }, // invalid
    ],
    approvedLeaves: [
      { ia_number: 'IA9603', status: 'Approved', start_date: '2026-12-07', end_date: '2026-12-07', subject_id: null },
    ],
    whatsappDispatch: [],
  });

  // 1 & 5. Single absent student in dry-run (default env + provider=dry_run guard)
  const dbDry = makeWf2Db();
  const resSingleDry = runWf2Simulated({
    inputs: [{ attendance_id: 'ATT-1' }],
    dbState: dbDry,
    env: {}, // WHATSAPP_DRY_RUN unset -> must stay dry-run!
  });
  assert.strictEqual(resSingleDry.gatewayCalls.length, 0);
  assert.strictEqual(resSingleDry.summary.dry_run, true);
  assert.strictEqual(resSingleDry.summary.outcomes[0].outcome, 'DRY_RUN');
  assert.strictEqual(dbDry.whatsappDispatch[0].delivery_status, 'dry_run');
  assert.ok(dbDry.whatsappDispatch[0].idempotency_key.endsWith(':DRY_RUN'));
  assert.strictEqual(dbDry.attendanceLogs[0].parent_alert_sent, false);

  // Even if WHATSAPP_DRY_RUN='false', WHATSAPP_PROVIDER='dry_run' must STILL block live gateway!
  const resProviderGuard = runWf2Simulated({
    inputs: [{ attendance_id: 'ATT-2' }],
    dbState: dbDry,
    env: { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'dry_run' },
  });
  assert.strictEqual(resProviderGuard.gatewayCalls.length, 0);
  assert.strictEqual(resProviderGuard.summary.outcomes[0].outcome, 'DRY_RUN');
  assert.strictEqual(dbDry.whatsappDispatch.length, 2);

  // Prior dry-run record must NOT block a later approved live dispatch (and historical dry-run row remains untouched!)
  const drySnapshotId = dbDry.whatsappDispatch[0].id;
  const resLiveAfterDry = runWf2Simulated({
    inputs: [{ attendance_id: 'ATT-1' }],
    dbState: dbDry,
    env: { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'waha', WAHA_BASE_URL: 'http://waha:3000/' },
    gatewayHandler: () => ({ id: 'live_after_dry_1' }),
  });
  assert.strictEqual(resLiveAfterDry.gatewayCalls.length, 1);
  assert.strictEqual(resLiveAfterDry.gatewayCalls[0].url, 'http://waha:3000/api/sendText');
  assert.strictEqual(resLiveAfterDry.summary.outcomes[0].outcome, 'SENT');
  assert.strictEqual(dbDry.whatsappDispatch.length, 3, 'New live dispatch row must be created separately from dry-run row');
  assert.strictEqual(dbDry.whatsappDispatch.find((d) => d.id === drySnapshotId).delivery_status, 'dry_run');
  assert.strictEqual(dbDry.attendanceLogs[0].parent_alert_sent, true);

  // 2, 3, 6, 7 & 8. Live batch: ATT-BADPHONE fails validation, ATT-LEAVE skipped (approved leave), ATT-EXCUSED skipped,
  // ATT-1 fails gateway (500), ATT-2 succeeds & persists message ID -> remaining records still succeed!
  const dbLive = makeWf2Db();
  const resMixed = runWf2Simulated({
    inputs: [
      { attendance_id: 'ATT-BADPHONE' },
      { attendance_id: 'ATT-LEAVE' },
      { attendance_id: 'ATT-EXCUSED' },
      { attendance_id: 'ATT-1' },
      { attendance_id: 'ATT-2' },
    ],
    dbState: dbLive,
    env: { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'waha', WAHA_BASE_URL: 'http://waha:3000' },
    gatewayHandler: (item) => {
      if (item.ia_number === 'IA9601') {
        throw new Error('WAHA timeout postgres://postgres:supersecret@host/db "x-api-key":"waha-secret" +919876543210');
      }
      return { key: { id: 'waha_msg_9602' } };
    },
  });
  assert.strictEqual(resMixed.gatewayCalls.length, 2, 'Only ATT-1 and ATT-2 should reach WAHA');
  const byAtt = Object.fromEntries(resMixed.summary.outcomes.map((o) => [o.attendance_id, o]));
  assert.strictEqual(byAtt['ATT-BADPHONE'].outcome, 'INVALID_OR_MISSING_PHONE');
  assert.strictEqual(byAtt['ATT-LEAVE'].outcome, 'APPROVED_LEAVE_SKIPPED');
  assert.strictEqual(byAtt['ATT-EXCUSED'].outcome, 'APPROVED_LEAVE_SKIPPED');
  assert.strictEqual(byAtt['ATT-1'].outcome, 'GATEWAY_FAILED');
  assert.strictEqual(byAtt['ATT-1'].delivery_status, 'failed');
  assert.strictEqual(byAtt['ATT-1'].parent_alert_sent, false);
  assert.strictEqual(byAtt['ATT-2'].outcome, 'SENT');
  assert.strictEqual(byAtt['ATT-2'].delivery_status, 'sent');
  assert.strictEqual(byAtt['ATT-2'].gateway_message_id, 'waha_msg_9602');
  assert.ok(byAtt['ATT-2'].sent_at);
  assert.strictEqual(byAtt['ATT-2'].parent_alert_sent, true);

  const disp1 = dbLive.whatsappDispatch.find((d) => d.ia_number === 'IA9601');
  const disp2 = dbLive.whatsappDispatch.find((d) => d.ia_number === 'IA9602');
  assert.strictEqual(disp1.delivery_status, 'failed');
  assert.strictEqual(disp1.gateway_message_id, null);
  assert.strictEqual(disp1.sent_at, null);
  assert.strictEqual(disp1.retry_count, 1);
  assert.ok(disp1.last_error.includes('[REDACTED_DB_URL]'));
  assert.ok(!disp1.last_error.includes('supersecret'));
  assert.ok(!disp1.last_error.includes('waha-secret'));
  assert.ok(!disp1.last_error.includes('9876543210'));
  assert.strictEqual(disp2.delivery_status, 'sent');
  assert.strictEqual(disp2.gateway_message_id, 'waha_msg_9602');
  assert.ok(disp2.sent_at);
  assert.strictEqual(dbLive.attendanceLogs.find((l) => l.attendance_id === 'ATT-1').parent_alert_sent, false);
  assert.strictEqual(dbLive.attendanceLogs.find((l) => l.attendance_id === 'ATT-2').parent_alert_sent, true);

  // 4. Duplicate dispatch for already sent must NOT resend or overwrite parent_alert_sent
  const resDup = runWf2Simulated({
    inputs: [{ attendance_id: 'ATT-2' }],
    dbState: dbLive,
    env: { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'waha', WAHA_BASE_URL: 'http://waha:3000' },
  });
  assert.strictEqual(resDup.gatewayCalls.length, 0);
  assert.strictEqual(resDup.summary.outcomes[0].outcome, 'DUPLICATE_SKIPPED');
  assert.strictEqual(dbLive.attendanceLogs.find((l) => l.attendance_id === 'ATT-2').parent_alert_sent, true);

  // Multiple eligible students in one batch both succeed with distinct message IDs (verifying $input.first() removal)
  const dbBatchOk = makeWf2Db();
  const resBatchOk = runWf2Simulated({
    inputs: [{ attendance_id: 'ATT-1' }, { attendance_id: 'ATT-2' }],
    dbState: dbBatchOk,
    env: { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'waha', WAHA_BASE_URL: 'http://waha:3000' },
    gatewayHandler: (item) => ({ id: `msg_${item.ia_number}` }),
  });
  assert.strictEqual(resBatchOk.gatewayCalls.length, 2);
  assert.strictEqual(dbBatchOk.whatsappDispatch.find((d) => d.ia_number === 'IA9601').gateway_message_id, 'msg_IA9601');
  assert.strictEqual(dbBatchOk.whatsappDispatch.find((d) => d.ia_number === 'IA9602').gateway_message_id, 'msg_IA9602');
  assert.strictEqual(dbBatchOk.attendanceLogs[0].parent_alert_sent, true);
  assert.strictEqual(dbBatchOk.attendanceLogs[1].parent_alert_sent, true);

  // DB failure routes to WF8 error workflow (throws cleanly)
  assert.throws(
    () => runWf2Simulated({ inputs: [{ attendance_id: 'ATT-1' }], dbState: dbBatchOk, forceDbError: true }),
    /WF8/
  );

  // Stage 2 WF2 Regression A: Unsupported providers & missing WAHA_BASE_URL fail closed and NEVER call WAHA
  for (const badEnv of [
    { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'evolution', WAHA_BASE_URL: 'http://waha:3000' },
    { WHATSAPP_DRY_RUN: 'true', WHATSAPP_PROVIDER: 'evolution', WAHA_BASE_URL: 'http://waha:3000' },
    { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'meta_cloud_api', WAHA_BASE_URL: 'http://waha:3000' },
    { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: '', WAHA_BASE_URL: 'http://waha:3000' },
    { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'waha', WAHA_BASE_URL: '' },
  ]) {
    const dbBlocked = makeWf2Db();
    const resBlocked = runWf2Simulated({
      inputs: [{ attendance_id: 'ATT-1' }],
      dbState: dbBlocked,
      env: badEnv,
    });
    assert.strictEqual(resBlocked.gatewayCalls.length, 0, `Must never call WAHA for env ${JSON.stringify(badEnv)}`);
    assert.strictEqual(dbBlocked.whatsappDispatch.length, 0, 'Must not reserve dispatch when config is blocked');
    assert.strictEqual(resBlocked.summary.status, 'completed_with_failures');
    assert.ok(['UNSUPPORTED_PROVIDER', 'LIVE_SEND_BLOCKED'].includes(resBlocked.summary.outcomes[0].outcome));
    assert.strictEqual(resBlocked.summary.outcomes[0].parent_alert_sent, false);
  }

  // Stage 2 WF2 Regression B: Missing or invalid WAHA gateway_message_id records failed + keeps parent_alert_sent=false
  for (const badWahaResp of [{}, { id: '' }, { id: '   ' }, { id: null }, { id: 'null' }, { message_id: { nested: 1 } }]) {
    const dbBadGw = makeWf2Db();
    const resBadGw = runWf2Simulated({
      inputs: [{ attendance_id: 'ATT-1' }],
      dbState: dbBadGw,
      env: { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'waha', WAHA_BASE_URL: 'http://waha:3000' },
      gatewayHandler: () => badWahaResp,
    });
    assert.strictEqual(resBadGw.gatewayCalls.length, 1);
    assert.strictEqual(resBadGw.summary.outcomes[0].outcome, 'GATEWAY_FAILED');
    assert.strictEqual(resBadGw.summary.outcomes[0].delivery_status, 'failed');
    assert.strictEqual(resBadGw.summary.outcomes[0].gateway_message_id, null);
    assert.strictEqual(resBadGw.summary.outcomes[0].parent_alert_sent, false);
    assert.strictEqual(dbBadGw.whatsappDispatch[0].delivery_status, 'failed');
    assert.strictEqual(dbBadGw.whatsappDispatch[0].retry_count, 1);
    assert.strictEqual(dbBadGw.attendanceLogs[0].parent_alert_sent, false);
  }

  // Stage 2 WF2 Regression C: Controlled retries, concurrency guard ('pending'), and max retry cap
  const dbRetry = makeWf2Db();
  // Attempt 1 -> fails (retry_count = 1)
  const rTry1 = runWf2Simulated({
    inputs: [{ attendance_id: 'ATT-1' }],
    dbState: dbRetry,
    env: { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'waha', WAHA_BASE_URL: 'http://waha:3000', WHATSAPP_MAX_RETRIES: '2' },
    gatewayHandler: () => { throw new Error('502 Bad Gateway'); },
  });
  assert.strictEqual(rTry1.summary.outcomes[0].outcome, 'GATEWAY_FAILED');
  assert.strictEqual(dbRetry.whatsappDispatch[0].retry_count, 1);

  // Concurrent run while another execution holds 'pending' lock -> must skip without calling WAHA
  dbRetry.whatsappDispatch[0].delivery_status = 'pending';
  const rConcurrent = runWf2Simulated({
    inputs: [{ attendance_id: 'ATT-1' }],
    dbState: dbRetry,
    env: { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'waha', WAHA_BASE_URL: 'http://waha:3000', WHATSAPP_MAX_RETRIES: '2' },
  });
  assert.strictEqual(rConcurrent.gatewayCalls.length, 0);
  assert.strictEqual(rConcurrent.summary.outcomes[0].outcome, 'DUPLICATE_SKIPPED');

  // Attempt 2 (retry 1) -> fails again (retry_count = 2 == max_retries)
  dbRetry.whatsappDispatch[0].delivery_status = 'failed';
  const rTry2 = runWf2Simulated({
    inputs: [{ attendance_id: 'ATT-1' }],
    dbState: dbRetry,
    env: { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'waha', WAHA_BASE_URL: 'http://waha:3000', WHATSAPP_MAX_RETRIES: '2' },
    gatewayHandler: () => ({ id: '' }),
  });
  assert.strictEqual(rTry2.gatewayCalls.length, 1);
  assert.strictEqual(dbRetry.whatsappDispatch[0].retry_count, 2);

  // Attempt 3 -> retry_exhausted (must NOT call WAHA again!)
  const rExhausted = runWf2Simulated({
    inputs: [{ attendance_id: 'ATT-1' }],
    dbState: dbRetry,
    env: { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'waha', WAHA_BASE_URL: 'http://waha:3000', WHATSAPP_MAX_RETRIES: '2' },
  });
  assert.strictEqual(rExhausted.gatewayCalls.length, 0);
  assert.strictEqual(rExhausted.summary.retry_exhausted, 1);
  assert.strictEqual(rExhausted.summary.outcomes[0].outcome, 'RETRY_EXHAUSTED');

  // Failed dispatch with remaining retries (< max_retries) succeeds on retry and sets parent_alert_sent=true
  const dbRetryOk = makeWf2Db();
  runWf2Simulated({
    inputs: [{ attendance_id: 'ATT-1' }],
    dbState: dbRetryOk,
    env: { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'waha', WAHA_BASE_URL: 'http://waha:3000', WHATSAPP_MAX_RETRIES: '3' },
    gatewayHandler: () => { throw new Error('temporary network error'); },
  });
  assert.strictEqual(dbRetryOk.whatsappDispatch[0].delivery_status, 'failed');
  assert.strictEqual(dbRetryOk.attendanceLogs[0].parent_alert_sent, false);
  const rRetryWin = runWf2Simulated({
    inputs: [{ attendance_id: 'ATT-1' }],
    dbState: dbRetryOk,
    env: { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'waha', WAHA_BASE_URL: 'http://waha:3000', WHATSAPP_MAX_RETRIES: '3' },
    gatewayHandler: () => ({ id: 'waha_retry_ok_1' }),
  });
  assert.strictEqual(rRetryWin.gatewayCalls.length, 1);
  assert.strictEqual(rRetryWin.summary.outcomes[0].outcome, 'SENT');
  assert.strictEqual(rRetryWin.summary.outcomes[0].gateway_message_id, 'waha_retry_ok_1');
  assert.strictEqual(dbRetryOk.whatsappDispatch[0].delivery_status, 'sent');
  assert.strictEqual(dbRetryOk.whatsappDispatch[0].last_error, null);
  assert.strictEqual(dbRetryOk.attendanceLogs[0].parent_alert_sent, true);

  // Stage 2 WF2 Regression D: Active contact enforcement (missing contact, inactive contact, invalid phone vs active valid contact)
  const dbContacts = {
    attendanceLogs: [
      { attendance_id: 'ATT-MISS', attendance_date: '2026-12-07', ia_number: 'IA9701', student_name: 'Missing Contact', subject_id: 10, effective_status: 'Absent', parent_alert_sent: false },
      { attendance_id: 'ATT-INACT', attendance_date: '2026-12-07', ia_number: 'IA9702', student_name: 'Inactive Contact', subject_id: 10, effective_status: 'Absent', parent_alert_sent: false },
      { attendance_id: 'ATT-OK', attendance_date: '2026-12-07', ia_number: 'IA9703', student_name: 'Active Contact', subject_id: 10, effective_status: 'Absent', parent_alert_sent: false },
    ],
    contacts: [
      // IA9701 missing completely
      { ia_number: 'IA9702', parent_phone: '9876543299', is_active: false },
      { ia_number: 'IA9703', parent_phone: '9876543288', is_active: true },
    ],
    approvedLeaves: [],
    whatsappDispatch: [],
  };
  const rContacts = runWf2Simulated({
    inputs: [{ attendance_id: 'ATT-MISS' }, { attendance_id: 'ATT-INACT' }, { attendance_id: 'ATT-OK' }],
    dbState: dbContacts,
    env: { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'waha', WAHA_BASE_URL: 'http://waha:3000' },
    gatewayHandler: (item) => ({ id: `ok_${item.ia_number}` }),
  });
  assert.strictEqual(rContacts.gatewayCalls.length, 1);
  assert.strictEqual(rContacts.gatewayCalls[0].ia_number, 'IA9703');
  const byContactAtt = Object.fromEntries(rContacts.summary.outcomes.map((o) => [o.attendance_id, o]));
  assert.strictEqual(byContactAtt['ATT-MISS'].outcome, 'MISSING_CONTACTS');
  assert.strictEqual(byContactAtt['ATT-INACT'].outcome, 'INACTIVE_CONTACT');
  assert.strictEqual(byContactAtt['ATT-OK'].outcome, 'SENT');
  assert.strictEqual(dbContacts.attendanceLogs.find((l) => l.attendance_id === 'ATT-OK').parent_alert_sent, true);

  // Stage 3 WF2 Regression E: Duplicate contact records (active+inactive, inactive+active, multiple inactive, tie-breaking)
  // Inactive row listed BEFORE active row (both case/whitespace matches on IA9801) -> active MUST win!
  const dbDupContacts = {
    attendanceLogs: [
      { attendance_id: 'ATT-DUP-1', attendance_date: '2026-12-07', ia_number: 'IA9801', student_name: 'Dup Active Second', subject_id: 10, effective_status: 'Absent', parent_alert_sent: false },
      { attendance_id: 'ATT-DUP-2', attendance_date: '2026-12-07', ia_number: 'IA9802', student_name: 'Dup Active First', subject_id: 10, effective_status: 'Absent', parent_alert_sent: false },
      { attendance_id: 'ATT-DUP-INACT', attendance_date: '2026-12-07', ia_number: 'IA9803', student_name: 'All Inactive', subject_id: 10, effective_status: 'Absent', parent_alert_sent: false },
    ],
    contacts: [
      // IA9801: inactive comes first with newer updated_at, active comes second -> is_active DESC must choose active!
      { ia_number: 'ia9801', parent_phone: '9000000099', is_active: false, updated_at: '2026-12-07T10:00:00Z', synced_at: '2026-12-07T10:00:00Z', created_at: '2026-12-01T00:00:00Z' },
      { ia_number: 'IA9801', parent_phone: '9876541111', is_active: true, updated_at: '2026-12-06T10:00:00Z', synced_at: '2026-12-06T10:00:00Z', created_at: '2026-12-01T00:00:00Z' },
      // IA9802: two active duplicates -> non-empty phone and newer updated_at win deterministically
      { ia_number: 'ia9802', parent_phone: null, is_active: true, updated_at: '2026-12-07T10:00:00Z', synced_at: '2026-12-07T10:00:00Z', created_at: '2026-12-01T00:00:00Z' },
      { ia_number: 'IA9802', parent_phone: '9876542222', is_active: true, updated_at: '2026-12-06T10:00:00Z', synced_at: '2026-12-06T10:00:00Z', created_at: '2026-12-01T00:00:00Z' },
      // IA9803: multiple inactive rows only -> INACTIVE_CONTACT, zero sends
      { ia_number: 'IA9803', parent_phone: '9876543333', is_active: false, updated_at: '2026-12-06T10:00:00Z', synced_at: '2026-12-06T10:00:00Z', created_at: '2026-12-01T00:00:00Z' },
      { ia_number: 'ia9803', parent_phone: '9876543334', is_active: false, updated_at: '2026-12-07T10:00:00Z', synced_at: '2026-12-07T10:00:00Z', created_at: '2026-12-01T00:00:00Z' },
    ],
    approvedLeaves: [],
    whatsappDispatch: [],
  };
  const rDupContacts = runWf2Simulated({
    inputs: [{ attendance_id: 'ATT-DUP-1' }, { attendance_id: 'ATT-DUP-2' }, { attendance_id: 'ATT-DUP-INACT' }],
    dbState: dbDupContacts,
    env: { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'waha', WAHA_BASE_URL: 'http://waha:3000' },
    gatewayHandler: (item) => ({ id: `dup_${item.ia_number}` }),
  });
  assert.strictEqual(rDupContacts.gatewayCalls.length, 2);
  assert.strictEqual(rDupContacts.gatewayCalls[0].body.chatId, '919876541111@c.us');
  assert.strictEqual(rDupContacts.gatewayCalls[1].body.chatId, '919876542222@c.us');
  const byDupAtt = Object.fromEntries(rDupContacts.summary.outcomes.map((o) => [o.attendance_id, o]));
  assert.strictEqual(byDupAtt['ATT-DUP-1'].outcome, 'SENT');
  assert.strictEqual(byDupAtt['ATT-DUP-2'].outcome, 'SENT');
  assert.strictEqual(byDupAtt['ATT-DUP-INACT'].outcome, 'INACTIVE_CONTACT');
  assert.strictEqual(dbDupContacts.attendanceLogs[2].parent_alert_sent, false);

  // Stage 3 WF2 Regression F: Exact gateway attempt bound (WHATSAPP_MAX_RETRIES=1 -> strictly 1 call max; WHATSAPP_MAX_RETRIES=3 -> strictly 3 calls max)
  for (const limit of [1, 3]) {
    const dbCap = makeWf2Db();
    let totalWahaCalls = 0;
    for (let run = 1; run <= limit + 2; run++) {
      const rRun = runWf2Simulated({
        inputs: [{ attendance_id: 'ATT-1' }],
        dbState: dbCap,
        env: { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'waha', WAHA_BASE_URL: 'http://waha:3000', WHATSAPP_MAX_RETRIES: String(limit) },
        gatewayHandler: () => { throw new Error(`Failure #${run}`); },
      });
      totalWahaCalls += rRun.gatewayCalls.length;
      if (run <= limit) {
        assert.strictEqual(rRun.gatewayCalls.length, 1);
        assert.strictEqual(rRun.summary.outcomes[0].outcome, 'GATEWAY_FAILED');
      } else {
        assert.strictEqual(rRun.gatewayCalls.length, 0);
        assert.strictEqual(rRun.summary.outcomes[0].outcome, 'RETRY_EXHAUSTED');
      }
    }
    assert.strictEqual(totalWahaCalls, limit, `Gateway attempts must not exceed configured limit=${limit}`);
  }

  // Stage 3 WF2 Regression G: Attendance update failure vs honest reporting + safe reconciliation without resending WhatsApp
  const dbAttFail = makeWf2Db();
  const rAttFail = runWf2Simulated({
    inputs: [{ attendance_id: 'ATT-1' }, { attendance_id: 'ATT-2' }],
    dbState: dbAttFail,
    env: { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'waha', WAHA_BASE_URL: 'http://waha:3000' },
    gatewayHandler: (item) => ({ id: `sent_${item.ia_number}` }),
    forceAttUpdateError: (attId) =>
      attId === 'ATT-1'
        ? 'PG connection lost postgres://user:secret@host/db for +919876543210 "x-api-key":"leak-key"'
        : null,
  });
  // Both WhatsApp messages succeeded; ATT-1 attendance update failed while ATT-2 succeeded
  assert.strictEqual(rAttFail.gatewayCalls.length, 2);
  assert.strictEqual(rAttFail.summary.status, 'completed_with_failures');
  assert.strictEqual(rAttFail.summary.sent, 2, 'Both WhatsApp deliveries succeeded');
  assert.strictEqual(rAttFail.summary.attendance_update_failed, 1);
  assert.strictEqual(rAttFail.summary.failed, 1);
  const oAtt1 = rAttFail.summary.outcomes.find((o) => o.attendance_id === 'ATT-1');
  const oAtt2 = rAttFail.summary.outcomes.find((o) => o.attendance_id === 'ATT-2');
  assert.strictEqual(oAtt1.outcome, 'SENT_ATTENDANCE_UPDATE_FAILED');
  assert.strictEqual(oAtt1.delivery_status, 'sent', 'Dispatch must remain sent when only attendance_log update fails');
  assert.strictEqual(oAtt1.whatsapp_sent, true);
  assert.strictEqual(oAtt1.parent_alert_sent, false);
  assert.strictEqual(oAtt1.attendance_update_failed, true);
  assert.strictEqual(oAtt1.attendance_id, 'ATT-1');
  assert.strictEqual(oAtt1.ia_number, 'IA9601');
  assert.ok(oAtt1.error.includes('ATT-1') && oAtt1.error.includes('IA9601'));
  assert.ok(!JSON.stringify(rAttFail.summary).includes('9876543210'));
  assert.ok(!JSON.stringify(rAttFail.summary).includes('leak-key'));
  assert.ok(!JSON.stringify(rAttFail.summary).includes('user:secret'));
  assert.strictEqual(oAtt2.outcome, 'SENT');
  assert.strictEqual(oAtt2.parent_alert_sent, true);
  assert.strictEqual(dbAttFail.whatsappDispatch.find((d) => d.ia_number === 'IA9601').delivery_status, 'sent');
  assert.strictEqual(dbAttFail.attendanceLogs.find((l) => l.attendance_id === 'ATT-1').parent_alert_sent, false);
  assert.strictEqual(dbAttFail.attendanceLogs.find((l) => l.attendance_id === 'ATT-2').parent_alert_sent, true);

  // Re-running WF2 reconciles ATT-1.parent_alert_sent=true safely WITHOUT calling WAHA for ATT-1 or ATT-2!
  const rReconcile = runWf2Simulated({
    inputs: [{ attendance_id: 'ATT-1' }, { attendance_id: 'ATT-2' }],
    dbState: dbAttFail,
    env: { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'waha', WAHA_BASE_URL: 'http://waha:3000' },
  });
  assert.strictEqual(rReconcile.gatewayCalls.length, 0, 'Reconciliation must NEVER resend an already-delivered WhatsApp message');
  assert.strictEqual(rReconcile.summary.status, 'completed');
  assert.strictEqual(rReconcile.summary.sent, 0);
  assert.strictEqual(rReconcile.summary.attendance_reconciled, 1);
  assert.strictEqual(rReconcile.summary.duplicate_skipped, 1);
  const recOut1 = rReconcile.summary.outcomes.find((o) => o.attendance_id === 'ATT-1');
  const recOut2 = rReconcile.summary.outcomes.find((o) => o.attendance_id === 'ATT-2');
  assert.strictEqual(recOut1.outcome, 'ATTENDANCE_RECONCILED');
  assert.strictEqual(recOut1.whatsapp_sent, false);
  assert.strictEqual(recOut1.reconciled, true);
  assert.strictEqual(recOut1.parent_alert_sent, true);
  assert.strictEqual(recOut2.outcome, 'DUPLICATE_SKIPPED');
  assert.strictEqual(recOut2.parent_alert_sent, true);
  assert.strictEqual(dbAttFail.attendanceLogs.find((l) => l.attendance_id === 'ATT-1').parent_alert_sent, true);
});

// WF4 Sunday Exam Marks Processing (Multi-Student, Validation, Board Normalization, Sheet Sync, WF5/WF7 Gating, Single Response)
runTest('WF4 Sunday exam processing handles multi-student batches, validation, State Board mapping, Sheet tracking, duplicate/absent gating, WF5 payloads, and single aggregated response', () => {
  const wf4Raw = fs.readFileSync(path.join(ROOT, 'workflows', 'wf4_sunday_exam_marks_processing.json'), 'utf8');
  const wf4 = parseStrictJsonNoDups(wf4Raw, 'wf4_sunday_exam_marks_processing.json');
  const byId = Object.fromEntries(wf4.nodes.map((n) => [n.id, n]));
  // Confirm effective wf4-compute code retains cleanRequiredToken, absent contradiction guards, dynamic thresholdPct, and 0-vs-absent logic
  assert.ok(byId['wf4-compute'].parameters.jsCode.includes('cleanRequiredToken'));
  assert.ok(byId['wf4-compute'].parameters.jsCode.includes('explicitAbsentTrue'));
  assert.ok(byId['wf4-compute'].parameters.jsCode.includes("String(rawMarks).trim() !== '' && !marksIsA"));
  assert.ok(byId['wf4-compute'].parameters.jsCode.includes("flag = pct < thresholdPct ? 'REMEDIAL_CLASS' : 'NONE';"));
  assert.ok(!byId['wf4-compute'].parameters.jsCode.includes('pct < 50'), 'WF4 must not hardcode a 50% remedial threshold');
  assert.strictEqual(byId['wf4-load-policy'].type, 'n8n-nodes-base.postgres');
  assert.strictEqual(byId['wf4-load-policy'].executeOnce, true);
  assert.strictEqual(byId['wf4-load-policy'].continueOnFail, true);
  assert.strictEqual(byId['wf4-load-policy'].alwaysOutputData, true);
  assert.ok(byId['wf4-load-policy'].parameters.query.includes("config_key = 'exam_policy'"));

  // Static safety, topology & SQL placeholder assertions on WF4 workflow graph & nodes
  assert.strictEqual(wf4.settings.errorWorkflow, 'WF8_ERROR_HANDLING_MONITORING');
  assert.strictEqual(new Set(wf4.nodes.map((n) => n.id)).size, wf4.nodes.length);
  assert.strictEqual(new Set(wf4.nodes.map((n) => n.name)).size, wf4.nodes.length);
  const wf4NodeNames = new Set(wf4.nodes.map((n) => n.name));
  const expectedWf4Connections = {
    'Webhook Sunday Marks Uploaded': [['Verify Webhook Secret']],
    'Verify Webhook Secret': [['Is Authorized?']],
    'Is Authorized?': [['Fetch Authoritative Exam Policy'], ['Respond 401 Unauthorized']],
    'Fetch Authoritative Exam Policy': [['Validate, Rank (1,1,3) & Compute Batch Avg']],
    'Validate, Rank (1,1,3) & Compute Batch Avg': [['Is Payload Valid?']],
    'Is Payload Valid?': [['Insert Idempotent Exam Result + 3-Exam Trend'], ['Is Policy Configuration Error?']],
    'Is Policy Configuration Error?': [['Respond 500 Policy Configuration Error'], ['Respond 400 Validation Error']],
    'Insert Idempotent Exam Result + 3-Exam Trend': [['Build Exam Execution Envelope']],
    'Build Exam Execution Envelope': [['Has Inserted Exam Records?']],
    'Has Inserted Exam Records?': [['Expand Inserted Exam Records'], ['Aggregate Exam Webhook Response']],
    'Expand Inserted Exam Records': [['Sync Row to Exam_Tracker Sheet']],
    'Sync Row to Exam_Tracker Sheet': [['Record Exam Sheet Sync Result']],
    'Record Exam Sheet Sync Result': [['Check Present Exam Records']],
    'Check Present Exam Records': [['Present Student (Generate Scorecard)?']],
    'Present Student (Generate Scorecard)?': [['Expand Present Students'], ['Check Remedial or Retest Needed']],
    'Expand Present Students': [['Trigger WF5 Scorecard Generation']],
    'Trigger WF5 Scorecard Generation': [['Check Remedial or Retest Needed']],
    'Check Remedial or Retest Needed': [['Any Remedial or Retest Records?']],
    'Any Remedial or Retest Records?': [['Expand Remedial Records'], ['Aggregate Exam Webhook Response']],
    'Expand Remedial Records': [['Trigger WF7 Re-test & Remedial Management']],
    'Trigger WF7 Re-test & Remedial Management': [['Aggregate Exam Webhook Response']],
    'Aggregate Exam Webhook Response': [['Is Validation Failure (400)?']],
    'Is Validation Failure (400)?': [['Respond 400 Validation Error'], ['Respond 200 Processed']],
  };
  assert.deepStrictEqual(Object.keys(wf4.connections).sort(), Object.keys(expectedWf4Connections).sort());
  for (const [src, expBranches] of Object.entries(expectedWf4Connections)) {
    assert.ok(wf4NodeNames.has(src));
    assert.deepStrictEqual(Object.keys(wf4.connections[src]), ['main']);
    const actual = wf4.connections[src].main.map((b) => b.map((e) => e.node));
    assert.deepStrictEqual(actual, expBranches, `Branch mismatch for ${src}`);
  }
  const downstreamFirstRefs = wf4.nodes
    .filter((n) => !['wf4-auth', 'wf4-compute'].includes(n.id))
    .filter((n) => JSON.stringify(n.parameters || {}).includes('$input.first()'));
  assert.deepStrictEqual(downstreamFirstRefs.map((n) => n.id), [], 'Only wf4-auth and wf4-compute may read webhook $input.first()');

  const pgInsertSql = byId['wf4-pg-insert'].parameters.query;
  assert.deepStrictEqual(
    [...new Set((pgInsertSql.match(/\$\d+/g) || []).map((t) => Number(t.slice(1))))].sort((a, b) => a - b),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17]
  );
  assert.strictEqual(
    byId['wf4-pg-insert'].parameters.options.queryReplacement,
    '={{ [$json.test_id, $json.exam_date, $json.ia_number, $json.student_name, $json.class_name, $json.raw_board, $json.subject_name, $json.subject_topic, $json.marks_obtained, $json.max_marks, $json.is_absent, $json.percentage, $json.batch_rank, $json.batch_average, $json.exam_source_type, $json.normalized_board, $json.remedial_flag] }}'
  );
  assert.ok(pgInsertSql.includes('ON CONFLICT (test_id, ia_number) DO NOTHING'));
  assert.ok(pgInsertSql.includes("'STUDENT_NOT_FOUND'"));
  assert.ok(pgInsertSql.includes("'INSERTED'"));
  assert.ok(pgInsertSql.includes("'DUPLICATE'"));
  assert.notStrictEqual(byId['wf4-pg-insert'].continueOnFail, true);

  const recordSheetSql = byId['wf4-record-sheet'].parameters.query;
  assert.deepStrictEqual(
    [...new Set((recordSheetSql.match(/\$\d+/g) || []).map((t) => Number(t.slice(1))))].sort((a, b) => a - b),
    [1, 2, 3]
  );
  assert.ok(recordSheetSql.includes('sheet_synced = ($3::text IS NULL)'));
  assert.ok(recordSheetSql.includes('sheet_sync_attempts = sheet_sync_attempts + 1'));

  assert.strictEqual(byId['wf4-gsheet'].continueOnFail, true);
  assert.strictEqual(byId['wf4-gsheet'].retryOnFail, true);
  assert.strictEqual(byId['wf4-call-wf5'].continueOnFail, true);
  assert.strictEqual(byId['wf4-call-wf5'].alwaysOutputData, true);
  assert.strictEqual(byId['wf4-call-wf7'].continueOnFail, true);
  assert.strictEqual(byId['wf4-call-wf7'].alwaysOutputData, true);

  // Compile and execute actual WF4 Code nodes inside an n8n-compatible harness
  const compileNodeFn = (nodeId) =>
    new Function('$input', '$env', '$', `'use strict';\n${byId[nodeId].parameters.jsCode}`);

  const makeWf4Db = ({ policyConfigured = true, rawExamPolicy = { remedial_threshold_pct: 50 } } = {}) => ({
    policyConfigured,
    rawExamPolicy,
    students: [
      { roll_no: 'IA9701', name: 'Aarav Rao' },
      { roll_no: 'IA9702', name: 'Diya Sen' },
      { roll_no: 'IA9703', name: 'Kabir Das' },
      { roll_no: 'IA9704', name: 'Meera Nair' },
    ],
    subjects: [
      { subject_id: 1, subject_name: 'Physics' },
      { subject_id: 2, subject_name: 'Mathematics' },
    ],
    examResults: [
      {
        id: 10,
        exam_source_type: 'phase2_independent',
        test_id: 'SUN-PREV-1',
        exam_date: '2026-08-02',
        ia_number: 'IA9701',
        subject_name: 'Physics',
        subject_topic: 'Kinematics',
        marks_obtained: 72,
        max_marks: 100,
        is_absent: false,
        percentage: 72,
      },
    ],
  });

  const evalRecordSheetExpr = (insertedRow, sheetResultJson) => {
    const rawErr = sheetResultJson.error
      ? String(sheetResultJson.error.message || sheetResultJson.error)
        .replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, '[REDACTED_DB_URL]')
        .slice(0, 500)
      : null;
    return [insertedRow.test_id, insertedRow.ia_number, rawErr];
  };

  const runWf4Simulated = ({
    headers = { 'x-webhook-secret': 'wf4-secret' },
    body,
    dbState,
    env = { PHASE2_WEBHOOK_SECRET: 'wf4-secret' },
    sheetHandler = () => ({ ok: true }),
    wf5Handler = (items) => items.map((r) => ({ ...r })),
    wf7Handler = (items) => items.map((r) => ({ ...r })),
    forcePgInsertError = false,
    forcePolicyError = null,
  }) => {
    const state = {
      'Verify Webhook Secret': [],
      'Fetch Authoritative Exam Policy': [],
      'Build Exam Execution Envelope': [],
      'Expand Inserted Exam Records': [],
      'Record Exam Sheet Sync Result': [],
      'Check Present Exam Records': [],
      'Trigger WF5 Scorecard Generation': [],
      'Check Remedial or Retest Needed': [],
      'Trigger WF7 Re-test & Remedial Management': [],
    };
    const makeDollar = (currentIdx = 0) => (name) => {
      const list = (state[name] || []).map((json) => ({ json }));
      return {
        first: () => list[0],
        all: () => list,
        item: list[currentIdx] || list[0],
      };
    };

    let dbInsertCalls = 0;
    const sheetCalls = [];
    const wf5Calls = [];
    const wf7Calls = [];

    // 1. wf4-auth -> wf4-auth-if
    const authOut = compileNodeFn('wf4-auth')(
      { first: () => ({ json: { headers, body } }), all: () => [{ json: { headers, body } }] },
      env,
      makeDollar()
    );
    state['Verify Webhook Secret'] = authOut.map((i) => i.json);
    if (!authOut[0].json._authorized) {
      return {
        httpStatus: 401,
        responses: [{ statusCode: 401, body: { status: 'unauthorized' } }],
        dbInsertCalls,
        sheetCalls,
        wf5Calls,
        wf7Calls,
      };
    }

    // 1b. wf4-load-policy (continueOnFail + alwaysOutputData + executeOnce)
    const policyRows = forcePolicyError
      ? [{ json: { error: { message: forcePolicyError } } }]
      : dbState.policyConfigured === false
      ? [{ json: { policy_configured: false, raw_exam_policy: null } }]
      : [{ json: { policy_configured: true, raw_exam_policy: dbState.rawExamPolicy } }];
    state['Fetch Authoritative Exam Policy'] = policyRows.map((p) => p.json);

    // 2. wf4-compute -> wf4-valid-if -> wf4-policy-err-if
    const computeOut = compileNodeFn('wf4-compute')(
      { first: () => policyRows[0], all: () => policyRows },
      env,
      makeDollar()
    );
    if (computeOut.length === 1 && computeOut[0].json._request_valid === false) {
      const errStatus = computeOut[0].json._http_status === 500 ? 500 : 400;
      return {
        httpStatus: errStatus,
        responses: [{ statusCode: errStatus, body: computeOut[0].json.body }],
        dbInsertCalls,
        sheetCalls,
        wf5Calls,
        wf7Calls,
      };
    }

    // 3. wf4-pg-insert (writable CTE executed per item)
    if (forcePgInsertError) {
      throw new Error('WF8: PostgreSQL connection refused during exam insert');
    }
    const pgOut = computeOut.map((item) => {
      dbInsertCalls += 1;
      const j = item.json;
      const stu = dbState.students.find((s) => s.roll_no.trim().toUpperCase() === j.ia_number.trim().toUpperCase());
      if (!stu) {
        return {
          json: {
            outcome: 'STUDENT_NOT_FOUND',
            id: null,
            exam_source_type: j.exam_source_type,
            geniecampus_test_code: null,
            test_id: j.test_id,
            exam_date: j.exam_date,
            ia_number: j.ia_number,
            student_name: j.student_name || null,
            class_name: j.class_name,
            raw_board: j.raw_board,
            normalized_board: j.normalized_board,
            subject_id: null,
            subject_name: j.subject_name,
            subject_topic: j.subject_topic,
            marks_obtained: j.marks_obtained,
            max_marks: j.max_marks,
            is_absent: j.is_absent,
            percentage: j.percentage,
            batch_rank: j.batch_rank,
            batch_average: j.batch_average,
            trend_last_3: [],
            remedial_flag: j.remedial_flag,
          },
        };
      }
      const existing = dbState.examResults.find(
        (r) => r.test_id === j.test_id && r.ia_number === stu.roll_no
      );
      if (existing) {
        return {
          json: {
            outcome: 'DUPLICATE',
            id: null,
            exam_source_type: j.exam_source_type,
            geniecampus_test_code: null,
            test_id: j.test_id,
            exam_date: j.exam_date,
            ia_number: stu.roll_no,
            student_name: j.student_name || stu.name,
            class_name: j.class_name,
            raw_board: j.raw_board,
            normalized_board: j.normalized_board,
            subject_id: null,
            subject_name: j.subject_name,
            subject_topic: j.subject_topic,
            marks_obtained: j.marks_obtained,
            max_marks: j.max_marks,
            is_absent: j.is_absent,
            percentage: j.percentage,
            batch_rank: j.batch_rank,
            batch_average: j.batch_average,
            trend_last_3: [],
            remedial_flag: j.remedial_flag,
          },
        };
      }
      const subj = dbState.subjects.find(
        (s) => s.subject_name.trim().toLowerCase() === j.subject_name.trim().toLowerCase()
      );
      const trend = dbState.examResults
        .filter(
          (r) =>
            r.ia_number.trim().toUpperCase() === stu.roll_no.trim().toUpperCase() &&
            r.subject_name.trim().toLowerCase() === j.subject_name.trim().toLowerCase() &&
            r.is_absent === false &&
            r.test_id !== j.test_id
        )
        .sort((a, b) => b.exam_date.localeCompare(a.exam_date))
        .slice(0, 3)
        .map((r) => ({
          exam_date: r.exam_date,
          test_id: r.test_id,
          subject_topic: r.subject_topic,
          marks_obtained: r.marks_obtained,
          max_marks: r.max_marks,
          percentage: r.percentage,
        }));
      const inserted = {
        id: dbState.examResults.length + 100,
        exam_source_type: j.exam_source_type,
        geniecampus_test_code: j.exam_source_type === 'geniecampus_test' ? j.test_id : null,
        test_id: j.test_id,
        exam_date: j.exam_date,
        ia_number: stu.roll_no,
        student_name: j.student_name || stu.name,
        class_name: j.class_name,
        raw_board: j.raw_board,
        normalized_board: j.normalized_board,
        subject_id: subj ? subj.subject_id : null,
        subject_name: j.subject_name,
        subject_topic: j.subject_topic,
        marks_obtained: j.marks_obtained,
        max_marks: j.max_marks,
        is_absent: j.is_absent,
        percentage: j.percentage,
        batch_rank: j.batch_rank,
        batch_average: j.batch_average,
        trend_last_3: trend,
        remedial_flag: j.remedial_flag,
        sheet_synced: false,
        sheet_sync_attempts: 0,
        sheet_last_error: null,
      };
      dbState.examResults.push(inserted);
      return { json: { outcome: 'INSERTED', ...inserted } };
    });

    // 4. wf4-envelope
    const envOut = compileNodeFn('wf4-envelope')(
      { first: () => pgOut[0], all: () => pgOut },
      env,
      makeDollar()
    );
    state['Build Exam Execution Envelope'] = envOut.map((i) => i.json);

    // 5. wf4-has-inserted-if
    if (envOut[0].json.has_inserted) {
      const expandInserted = compileNodeFn('wf4-expand-inserted')(
        { first: () => envOut[0], all: () => envOut },
        env,
        makeDollar()
      );
      state['Expand Inserted Exam Records'] = expandInserted.map((i) => i.json);

      // wf4-gsheet (continueOnFail: true) -> wf4-record-sheet
      const sheetOut = expandInserted.map((item) => {
        sheetCalls.push(item.json);
        try {
          return sheetHandler(item.json);
        } catch (err) {
          return { error: { message: err.message } };
        }
      });
      state['Record Exam Sheet Sync Result'] = expandInserted.map((item, idx) => {
        const [tid, ia, errMsg] = evalRecordSheetExpr(item.json, sheetOut[idx]);
        const row = dbState.examResults.find((r) => r.test_id === tid && r.ia_number === ia);
        row.sheet_synced = errMsg === null;
        row.sheet_sync_attempts += 1;
        row.sheet_last_error = errMsg;
        return {
          test_id: tid,
          ia_number: ia,
          sheet_synced: row.sheet_synced,
          sheet_last_error: row.sheet_last_error,
        };
      });

      // wf4-check-present -> wf4-present-if -> wf4-expand-present -> wf4-call-wf5
      const checkPresent = compileNodeFn('wf4-check-present')(
        { all: () => state['Record Exam Sheet Sync Result'].map((json) => ({ json })) },
        env,
        makeDollar()
      );
      state['Check Present Exam Records'] = checkPresent.map((i) => i.json);

      if (checkPresent[0].json.has_present) {
        const expandPresent = compileNodeFn('wf4-expand-present')(
          { first: () => checkPresent[0], all: () => checkPresent },
          env,
          makeDollar()
        );
        const presentPayloads = expandPresent.map((i) => i.json);
        wf5Calls.push(...presentPayloads);
        try {
          state['Trigger WF5 Scorecard Generation'] = wf5Handler(presentPayloads);
        } catch (err) {
          state['Trigger WF5 Scorecard Generation'] = [{ error: { message: err.message } }];
        }
      }

      // wf4-check-remedial -> wf4-remedial-if -> wf4-expand-remedial -> wf4-call-wf7
      const checkRemedial = compileNodeFn('wf4-check-remedial')(
        { all: () => [] },
        env,
        makeDollar()
      );
      state['Check Remedial or Retest Needed'] = checkRemedial.map((i) => i.json);

      if (checkRemedial[0].json.has_remedial) {
        const expandRemedial = compileNodeFn('wf4-expand-remedial')(
          { first: () => checkRemedial[0], all: () => checkRemedial },
          env,
          makeDollar()
        );
        const remedialPayloads = expandRemedial.map((i) => i.json);
        wf7Calls.push(...remedialPayloads);
        try {
          state['Trigger WF7 Re-test & Remedial Management'] = wf7Handler(remedialPayloads);
        } catch (err) {
          state['Trigger WF7 Re-test & Remedial Management'] = [{ error: { message: err.message } }];
        }
      }
    }

    // 6. wf4-aggregate -> wf4-is-400-if -> respond once
    const aggOut = compileNodeFn('wf4-aggregate')(
      { all: () => envOut },
      env,
      makeDollar()
    );
    assert.strictEqual(aggOut.length, 1, 'Aggregate node must emit exactly 1 response item');
    const httpStatus = aggOut[0].json._http_status === 400 ? 400 : 200;
    return {
      httpStatus,
      responses: [{ statusCode: httpStatus, body: aggOut[0].json.body }],
      dbInsertCalls,
      sheetCalls,
      wf5Calls,
      wf7Calls,
    };
  };

  // A0. Missing or wrong webhook secret returns 401 with zero DB/Sheets/WF5 calls
  const dbAuth = makeWf4Db();
  for (const badHeaders of [{}, { 'x-webhook-secret': 'wrong-secret' }]) {
    const res401 = runWf4Simulated({
      headers: badHeaders,
      body: { test_id: 'T1', exam_date: '2026-08-09', class: '10', board: 'CBSE', subject: 'Physics', max_marks: 100, records: [{ ia_number: 'IA9701', marks_obtained: 80 }] },
      dbState: dbAuth,
    });
    assert.strictEqual(res401.httpStatus, 401);
    assert.strictEqual(res401.dbInsertCalls, 0);
    assert.strictEqual(res401.wf5Calls.length, 0);
  }

  // A. Invalid calendar dates, missing/literal-"undefined" fields, and contradictory absent/marks reject before DB
  const dbVal = makeWf4Db();
  for (const badBody of [
    { test_id: '', exam_date: '2026-08-09', class: '10', board: 'CBSE', subject: 'Physics', max_marks: 100, records: [{ ia_number: 'IA9701', marks_obtained: 80 }] },
    { test_id: 'undefined', exam_date: '2026-08-09', class: '10', board: 'CBSE', subject: 'Physics', max_marks: 100, records: [{ ia_number: 'IA9701', marks_obtained: 80 }] },
    { test_id: 'T1', exam_date: '2026-02-31', class: '10', board: 'CBSE', subject: 'Physics', max_marks: 100, records: [{ ia_number: 'IA9701', marks_obtained: 80 }] },
    { test_id: 'T1', exam_date: '2026-04-31', class: '10', board: 'CBSE', subject: 'Physics', max_marks: 100, records: [{ ia_number: 'IA9701', marks_obtained: 80 }] },
    { test_id: 'T1', exam_date: '2026-13-01', class: '10', board: 'CBSE', subject: 'Physics', max_marks: 100, records: [{ ia_number: 'IA9701', marks_obtained: 80 }] },
    { test_id: 'T1', exam_date: '2025-02-29', class: '10', board: 'CBSE', subject: 'Physics', max_marks: 100, records: [{ ia_number: 'IA9701', marks_obtained: 80 }] },
    { test_id: 'T1', exam_date: '2026-08-09', board: 'CBSE', subject: 'Physics', max_marks: 100, records: [{ ia_number: 'IA9701', marks_obtained: 80 }] },
    { test_id: 'T1', exam_date: '2026-08-09', class: '10', subject: 'Physics', max_marks: 100, records: [{ ia_number: 'IA9701', marks_obtained: 80 }] },
    { test_id: 'T1', exam_date: '2026-08-09', class: '10', board: 'null', subject: 'Physics', max_marks: 100, records: [{ ia_number: 'IA9701', marks_obtained: 80 }] },
    { test_id: 'T1', exam_date: '2026-08-09', class: '10', board: 'CBSE', max_marks: 100, records: [{ ia_number: 'IA9701', marks_obtained: 80 }] },
    { test_id: 'T1', exam_date: '2026-08-09', class: '10', board: 'CBSE', subject: 'Physics', max_marks: 0, records: [{ ia_number: 'IA9701', marks_obtained: 80 }] },
    { test_id: 'T1', exam_date: '2026-08-09', class: '10', board: 'CBSE', subject: 'Physics', max_marks: 100, records: [] },
    { test_id: 'T1', exam_date: '2026-08-09', class: '10', board: 'CBSE', subject: 'Physics', max_marks: 100, records: [{ ia_number: 'IA9701', marks_obtained: '' }] },
    { test_id: 'T1', exam_date: '2026-08-09', class: '10', board: 'CBSE', subject: 'Physics', max_marks: 100, records: [{ ia_number: 'IA9701', marks_obtained: 0, is_absent: true }] },
    { test_id: 'T1', exam_date: '2026-08-09', class: '10', board: 'CBSE', subject: 'Physics', max_marks: 100, records: [{ ia_number: 'IA9701', marks_obtained: 'A', is_absent: false }] },
  ]) {
    const res = runWf4Simulated({ body: badBody, dbState: dbVal });
    assert.strictEqual(res.httpStatus, 400);
    assert.strictEqual(res.responses.length, 1);
    assert.strictEqual(res.responses[0].body.status, 'validation_error');
    assert.strictEqual(res.dbInsertCalls, 0);
    assert.ok(!JSON.stringify(res.responses[0].body).includes('"undefined"'));
  }

  // B. Single-student submission with State normalization + Sheets success + WF5/WF7 payload
  const dbSingle = makeWf4Db();
  const resSingle = runWf4Simulated({
    body: {
      test_id: 'SUN-2026-08-09-PHY',
      exam_date: '2026-08-09',
      class: '10',
      board: '  state   ',
      subject: 'Physics',
      subject_topic: 'Optics',
      max_marks: 100,
      records: [{ ia_number: 'ia9701', marks_obtained: 85 }],
    },
    dbState: dbSingle,
  });
  assert.strictEqual(resSingle.httpStatus, 200);
  assert.strictEqual(resSingle.responses.length, 1);
  assert.strictEqual(resSingle.responses[0].body.status, 'processed');
  assert.strictEqual(resSingle.sheetCalls.length, 1);
  assert.strictEqual(resSingle.wf5Calls.length, 1);
  assert.strictEqual(resSingle.wf7Calls.length, 0);
  assert.strictEqual(dbSingle.examResults.find((r) => r.test_id === 'SUN-2026-08-09-PHY').normalized_board, 'State Board');
  assert.strictEqual(dbSingle.examResults.find((r) => r.test_id === 'SUN-2026-08-09-PHY').sheet_synced, true);
  assert.strictEqual(resSingle.wf5Calls[0].trend_last_3.length, 1);
  assert.strictEqual(resSingle.wf5Calls[0].trend_last_3[0].test_id, 'SUN-PREV-1');
  assert.strictEqual(resSingle.wf5Calls[0].ia_number, 'IA9701');
  assert.strictEqual(resSingle.wf5Calls[0].student_name, 'Aarav Rao');
  assert.strictEqual(resSingle.wf5Calls[0].normalized_board, 'State Board');
  assert.strictEqual(resSingle.wf5Calls[0].subject_id, 1);
  assert.strictEqual(resSingle.wf5Calls[0].marks_obtained, 85);
  assert.strictEqual(resSingle.wf5Calls[0].is_absent, false);
  assert.strictEqual(resSingle.wf5Calls[0].percentage, 85);
  assert.strictEqual(resSingle.wf5Calls[0].batch_rank, 1);
  assert.strictEqual(resSingle.wf5Calls[0].remedial_flag, 'NONE');

  // C. Multi-student batch: 1-1-3 tie ranking, 0 score vs Absent distinction, avg excludes absent, full WF5 payloads
  const dbMulti = makeWf4Db();
  const resMulti = runWf4Simulated({
    body: {
      test_id: 'SUN-2026-08-16-MTH',
      exam_date: '2026-08-16',
      class: '10',
      board: 'Stateboard',
      subject: 'Mathematics',
      subject_topic: 'Quadratic Equations',
      max_marks: 50,
      records: [
        { ia_number: 'IA9701', marks_obtained: 40 },
        { ia_number: 'IA9702', marks_obtained: 40 },
        { ia_number: 'IA9703', marks_obtained: 0 },
        { ia_number: 'IA9704', marks_obtained: 'A' },
      ],
    },
    dbState: dbMulti,
  });
  assert.strictEqual(resMulti.httpStatus, 200);
  assert.strictEqual(resMulti.responses.length, 1);
  assert.strictEqual(resMulti.responses[0].body.summary.inserted, 4);
  assert.strictEqual(resMulti.wf5Calls.length, 3, 'All 3 present students (including 0 marks) reach WF5 without $input.first() truncation');
  assert.strictEqual(resMulti.wf7Calls.length, 2, '0-score (REMEDIAL_CLASS) and Absent (RETEST_REQUIRED) reach WF7');

  const multiByIa = Object.fromEntries(resMulti.responses[0].body.results.map((r) => [r.ia_number, r]));
  assert.strictEqual(multiByIa.IA9701.batch_rank, 1);
  assert.strictEqual(multiByIa.IA9702.batch_rank, 1);
  assert.strictEqual(multiByIa.IA9703.batch_rank, 3);
  assert.strictEqual(multiByIa.IA9703.is_absent, false);
  assert.strictEqual(multiByIa.IA9703.marks_obtained, 0);
  assert.strictEqual(multiByIa.IA9703.remedial_flag, 'REMEDIAL_CLASS');
  assert.strictEqual(multiByIa.IA9704.is_absent, true);
  assert.strictEqual(multiByIa.IA9704.marks_obtained, null);
  assert.strictEqual(multiByIa.IA9704.batch_rank, null);
  assert.strictEqual(multiByIa.IA9704.remedial_flag, 'RETEST_REQUIRED');
  // Average of present: (80 + 80 + 0) / 3 = 53.33
  assert.strictEqual(resMulti.wf5Calls[0].batch_average, 53.33);
  assert.strictEqual(resMulti.wf5Calls[0].normalized_board, 'State Board');

  // D. Duplicate-only batch -> single HTTP 200 skipped_duplicate, 0 Sheets/WF5/WF7 calls
  const resDupOnly = runWf4Simulated({
    body: {
      test_id: 'SUN-2026-08-16-MTH',
      exam_date: '2026-08-16',
      class: '10',
      board: 'State Board',
      subject: 'Mathematics',
      max_marks: 50,
      records: [
        { ia_number: 'IA9701', marks_obtained: 40 },
        { ia_number: 'IA9702', marks_obtained: 40 },
      ],
    },
    dbState: dbMulti,
  });
  assert.strictEqual(resDupOnly.httpStatus, 200);
  assert.strictEqual(resDupOnly.responses.length, 1);
  assert.strictEqual(resDupOnly.responses[0].body.status, 'skipped_duplicate');
  assert.strictEqual(resDupOnly.responses[0].body.summary.skipped_duplicate, 2);
  assert.strictEqual(resDupOnly.sheetCalls.length, 0);
  assert.strictEqual(resDupOnly.wf5Calls.length, 0);
  assert.strictEqual(resDupOnly.wf7Calls.length, 0);

  // E. All-absent batch -> single HTTP 200 processed (never hangs), WF5 skipped, WF7 gets both
  const dbAllAbsent = makeWf4Db();
  const resAbsent = runWf4Simulated({
    body: {
      test_id: 'SUN-2026-08-23-ABS',
      exam_date: '2026-08-23',
      class: '10',
      board: 'CBSE',
      subject: 'Physics',
      max_marks: 100,
      records: [
        { ia_number: 'IA9701', marks_obtained: 'A' },
        { ia_number: 'IA9702', is_absent: true },
      ],
    },
    dbState: dbAllAbsent,
  });
  assert.strictEqual(resAbsent.httpStatus, 200);
  assert.strictEqual(resAbsent.responses.length, 1);
  assert.strictEqual(resAbsent.responses[0].body.status, 'processed');
  assert.strictEqual(resAbsent.sheetCalls.length, 2);
  assert.strictEqual(resAbsent.wf5Calls.length, 0);
  assert.strictEqual(resAbsent.wf7Calls.length, 2);

  // F. Mixed batch (INSERTED present + INSERTED absent + DUPLICATE + STUDENT_NOT_FOUND)
  // -> single HTTP 200 partial_success, Sheets/WF5/WF7 only receive newly inserted eligible rows
  const resMixed = runWf4Simulated({
    body: {
      test_id: 'SUN-2026-08-23-ABS',
      exam_date: '2026-08-23',
      class: '10',
      board: 'State',
      subject: 'Physics',
      max_marks: 100,
      records: [
        { ia_number: 'IA9701', marks_obtained: 'A' },
        { ia_number: 'IA9703', marks_obtained: 76 },
        { ia_number: 'IA9704', is_absent: true },
        { ia_number: 'IA9999', marks_obtained: 90 },
      ],
    },
    dbState: dbAllAbsent,
  });
  assert.strictEqual(resMixed.httpStatus, 200);
  assert.strictEqual(resMixed.responses.length, 1);
  assert.strictEqual(resMixed.responses[0].body.status, 'partial_success');
  assert.deepStrictEqual(resMixed.responses[0].body.summary, {
    total: 4,
    inserted: 2,
    skipped_duplicate: 1,
    validation_errors: 1,
    side_effect_warnings: 0,
  });
  assert.strictEqual(resMixed.sheetCalls.length, 2);
  assert.deepStrictEqual(resMixed.wf5Calls.map((r) => r.ia_number), ['IA9703']);
  assert.deepStrictEqual(resMixed.wf7Calls.map((r) => r.ia_number), ['IA9704']);

  // G. All unknown students -> HTTP 400 validation_error
  const resAllUnknown = runWf4Simulated({
    body: {
      test_id: 'SUN-2026-08-30-UNK',
      exam_date: '2026-08-30',
      class: '10',
      board: 'CBSE',
      subject: 'Physics',
      max_marks: 100,
      records: [{ ia_number: 'IA9998', marks_obtained: 55 }],
    },
    dbState: dbAllAbsent,
  });
  assert.strictEqual(resAllUnknown.httpStatus, 400);
  assert.strictEqual(resAllUnknown.responses.length, 1);
  assert.strictEqual(resAllUnknown.responses[0].body.status, 'validation_error');
  assert.strictEqual(resAllUnknown.sheetCalls.length, 0);

  // H. Google Sheets partial failure -> failed row keeps sheet_synced=false with redacted error,
  // other rows succeed, WF5/WF7 still receive eligible records, single HTTP 200 warning response returned
  const dbSheetFail = makeWf4Db();
  const resSheetFail = runWf4Simulated({
    body: {
      test_id: 'SUN-2026-09-06-SHT',
      exam_date: '2026-09-06',
      class: '10',
      board: 'stateboard',
      subject: 'Physics',
      max_marks: 100,
      records: [
        { ia_number: 'IA9701', marks_obtained: 35 },
        { ia_number: 'IA9702', marks_obtained: 88 },
      ],
    },
    dbState: dbSheetFail,
    sheetHandler: (row) => {
      if (row.ia_number === 'IA9701') {
        throw new Error('Sheets 503 near postgres://user:secretpass@host:5432/db');
      }
      return { ok: true };
    },
  });
  assert.strictEqual(resSheetFail.httpStatus, 200);
  assert.strictEqual(resSheetFail.responses.length, 1);
  assert.strictEqual(resSheetFail.responses[0].body.status, 'processed_with_side_effect_warnings');
  assert.strictEqual(resSheetFail.responses[0].body.side_effects.sheets_failed, 1);
  assert.strictEqual(resSheetFail.wf5Calls.length, 2, 'Sheets failure must not drop student results from WF5');
  assert.strictEqual(resSheetFail.wf7Calls.length, 1);
  const r9701 = dbSheetFail.examResults.find((r) => r.ia_number === 'IA9701' && r.test_id === 'SUN-2026-09-06-SHT');
  const r9702 = dbSheetFail.examResults.find((r) => r.ia_number === 'IA9702' && r.test_id === 'SUN-2026-09-06-SHT');
  assert.strictEqual(r9701.sheet_synced, false);
  assert.strictEqual(r9701.sheet_sync_attempts, 1);
  assert.ok(r9701.sheet_last_error.includes('[REDACTED_DB_URL]'));
  assert.ok(!r9701.sheet_last_error.includes('secretpass'));
  assert.strictEqual(r9702.sheet_synced, true);

  // I. PostgreSQL error aborts to WF8 rather than swallowing as duplicate/validation error
  assert.throws(
    () =>
      runWf4Simulated({
        body: {
          test_id: 'SUN-2026-09-13-ERR',
          exam_date: '2026-09-13',
          class: '10',
          board: 'CBSE',
          subject: 'Physics',
          max_marks: 100,
          records: [{ ia_number: 'IA9701', marks_obtained: 80 }],
        },
        dbState: dbSheetFail,
        forcePgInsertError: true,
      }),
    /WF8/
  );

  // J. WF5 sub-workflow failure isolates cleanly as processed_with_side_effect_warnings (single HTTP 200)
  const resWf5Fail = runWf4Simulated({
    body: {
      exam_source_type: 'geniecampus_test',
      test_id: 'GC-TEST-2026-09-20',
      exam_date: '2026-09-20',
      class: '10',
      board: 'State',
      subject: 'Physics',
      max_marks: 100,
      records: [{ ia_number: 'IA9701', marks_obtained: 92 }],
    },
    dbState: makeWf4Db(),
    wf5Handler: () => {
      throw new Error('Gotenberg offline during WF5 scorecard step');
    },
  });
  assert.strictEqual(resWf5Fail.httpStatus, 200);
  assert.strictEqual(resWf5Fail.responses.length, 1);
  assert.strictEqual(resWf5Fail.responses[0].body.status, 'processed_with_side_effect_warnings');
  assert.strictEqual(resWf5Fail.responses[0].body.side_effects.wf5_failed, 1);
  assert.strictEqual(resWf5Fail.wf5Calls[0].exam_source_type, 'geniecampus_test');
  assert.strictEqual(resWf5Fail.wf5Calls[0].geniecampus_test_code, 'GC-TEST-2026-09-20');
  assert.strictEqual(resWf5Fail.wf5Calls[0].normalized_board, 'State Board');

  // K. Missing / unavailable / invalid exam_policy fails closed with HTTP 500 and ZERO DB/sheet/WF5/WF7 calls (never assumes 50%)
  for (const simOpts of [
    { dbState: makeWf4Db({ policyConfigured: false }) },
    { dbState: makeWf4Db(), forcePolicyError: 'Postgres ECONNREFUSED postgres://u:topsecret@host:5432/db' },
    { dbState: makeWf4Db({ rawExamPolicy: { remedial_threshold_pct: null } }) },
    { dbState: makeWf4Db({ rawExamPolicy: { remedial_threshold_pct: 150 } }) },
  ]) {
    const resPolErr = runWf4Simulated({
      body: {
        test_id: 'SUN-2026-09-27-POLERR',
        exam_date: '2026-09-27',
        class: '10',
        board: 'CBSE',
        subject: 'Physics',
        max_marks: 100,
        records: [{ ia_number: 'IA9701', marks_obtained: 55 }],
      },
      ...simOpts,
    });
    assert.strictEqual(resPolErr.httpStatus, 500);
    assert.strictEqual(resPolErr.responses[0].body.status, 'policy_configuration_error');
    assert.ok(!JSON.stringify(resPolErr.responses[0].body).includes('topsecret'));
    assert.strictEqual(resPolErr.dbInsertCalls, 0);
    assert.strictEqual(resPolErr.sheetCalls.length, 0);
    assert.strictEqual(resPolErr.wf5Calls.length, 0);
    assert.strictEqual(resPolErr.wf7Calls.length, 0);
  }

  // L. Full simulated WF4 execution uses DB policy threshold (60%) rather than hardcoded 50%
  const dbPol60 = makeWf4Db({ rawExamPolicy: { remedial_threshold_pct: 60 } });
  const resSim60 = runWf4Simulated({
    body: {
      test_id: 'SUN-2026-09-27-POL60',
      exam_date: '2026-09-27',
      class: '10',
      board: 'CBSE',
      subject: 'Physics',
      max_marks: 100,
      records: [
        { ia_number: 'IA9701', marks_obtained: 55 },
        { ia_number: 'IA9702', marks_obtained: 60 },
      ],
    },
    dbState: dbPol60,
  });
  assert.strictEqual(resSim60.httpStatus, 200);
  assert.deepStrictEqual(resSim60.wf7Calls.map((r) => [r.ia_number, r.remedial_flag]), [['IA9701', 'REMEDIAL_CLASS']]);
});

runTest('WF4 and WF7 share phase2_config.exam_policy remedial_threshold_pct consistently (40%, 50%, 60%, boundaries, WF4->WF7 handoff, and fail-safe errors)', () => {
  const wf4 = JSON.parse(
    fs.readFileSync(path.join(ROOT, 'workflows', 'wf4_sunday_exam_marks_processing.json'), 'utf8')
  );
  const wf7 = JSON.parse(
    fs.readFileSync(path.join(ROOT, 'workflows', 'wf7_retest_and_remedial_management.json'), 'utf8')
  );
  const wf4ById = Object.fromEntries(wf4.nodes.map((n) => [n.id, n]));
  const wf7ById = Object.fromEntries(wf7.nodes.map((n) => [n.id, n]));

  const compileNodeFn = (nodeDef) => {
    const fn = new Function('$input', '$env', '$', nodeDef.parameters.jsCode);
    return (inputApi, envObj, dollarFn) => fn(inputApi, envObj, dollarFn);
  };

  const runWf4AndWf7Check = ({ thresholdPct, records, testId, wf7OverrideThreshold }) => {
    const students = [
      { roll_no: 'IA9801', name: 'Rohan Iyer' },
      { roll_no: 'IA9802', name: 'Neha Verma' },
      { roll_no: 'IA9803', name: 'Tara Kulkarni' },
      { roll_no: 'IA9804', name: 'Siddharth Rao' },
      { roll_no: 'IA9805', name: 'Ananya Joshi' },
      { roll_no: 'IA9806', name: 'Vikram Menon' },
    ];
    const wf4DollarState = {
      'Verify Webhook Secret': [{
        _authorized: true,
        headers: { 'x-webhook-secret': 'wf4-secret' },
        body: {
          test_id: testId,
          exam_date: '2026-09-27',
          class: '10',
          board: 'CBSE',
          subject: 'Mathematics',
          subject_topic: 'Quadratic Equations',
          max_marks: 100,
          records,
        },
      }],
    };
    const policyOut = [{ json: { policy_configured: true, raw_exam_policy: { remedial_threshold_pct: thresholdPct } } }];
    const wf4Out = compileNodeFn(wf4ById['wf4-compute'])(
      { first: () => policyOut[0], all: () => policyOut },
      { PHASE2_WEBHOOK_SECRET: 'wf4-secret' },
      (name) => {
        const list = (wf4DollarState[name] || []).map((json) => ({ json }));
        return { first: () => list[0], all: () => list, item: list[0] };
      }
    );
    assert.ok(wf4Out.every((i) => i.json._request_valid !== false), 'Valid batch must pass WF4 compute');

    const dbRows = wf4Out.map((item, idx) => {
      const r = item.json;
      const stu = students.find((s) => s.roll_no === r.ia_number);
      return {
        outcome: stu ? 'INSERTED' : 'STUDENT_NOT_FOUND',
        id: 8000 + idx + 1,
        test_id: r.test_id,
        exam_date: r.exam_date,
        ia_number: r.ia_number,
        student_name: stu ? stu.name : null,
        class_name: r.class_name,
        board: r.normalized_board,
        raw_board: r.raw_board,
        subject_name: r.subject_name,
        subject_topic: r.subject_topic,
        marks_obtained: r.marks_obtained,
        max_marks: r.max_marks,
        is_absent: r.is_absent,
        percentage: r.percentage,
        batch_rank: r.batch_rank,
        batch_average: r.batch_average,
        exam_source_type: r.exam_source_type,
        geniecampus_test_code: r.geniecampus_test_code,
        normalized_board: r.normalized_board,
        remedial_flag: r.remedial_flag,
        policy_threshold: r.policy_threshold,
        prior_3_exam_avg: null,
        exam_count_in_window: 1,
      };
    });

    const wf4EnvOut = compileNodeFn(wf4ById['wf4-envelope'])(
      { all: () => dbRows.map((json) => ({ json })) },
      {},
      () => ({ first: () => undefined, all: () => [] })
    );
    const insertedRows = wf4EnvOut[0].json.inserted_records;
    const wf4NodeDollar = (name) => {
      const list = (name === 'Expand Inserted Exam Records' ? insertedRows : []).map((json) => ({ json }));
      return { first: () => list[0], all: () => list, item: list[0] };
    };
    const wf5Records = compileNodeFn(wf4ById['wf4-check-present'])(
      { all: () => insertedRows.map((json) => ({ json })) },
      {},
      wf4NodeDollar
    )[0].json.present_records;
    const wf7Sent = compileNodeFn(wf4ById['wf4-check-remedial'])(
      { all: () => insertedRows.map((json) => ({ json })) },
      {},
      wf4NodeDollar
    )[0].json.remedial_records;

    // Run WF7 input validator directly on ALL WF4-emitted remedial_records AND on ALL computed dbRows
    const evalWf7Validate = (inputs, wf7Thresh) => {
      const polRows = [{ json: { policy_configured: true, raw_exam_policy: { remedial_threshold_pct: wf7Thresh } } }];
      const state = {
        'Execute Workflow Trigger': inputs.map((json) => ({ json })),
        'Fetch Authoritative Exam Policy': polRows,
      };
      return compileNodeFn(wf7ById['wf7-validate-inputs'])(
        { first: () => polRows[0], all: () => polRows },
        { WHATSAPP_DRY_RUN: 'true', WHATSAPP_PROVIDER: 'dry_run' },
        (name) => {
          const list = state[name] || [];
          return { first: () => list[0], all: () => list };
        }
      )[0].json;
    };

    const wf7FromWf4Handoff = evalWf7Validate(wf7Sent, wf7OverrideThreshold ?? thresholdPct);
    const wf7AllRowsCheck = evalWf7Validate(dbRows, wf7OverrideThreshold ?? thresholdPct);

    return { wf4Rows: wf4Out.map((i) => i.json), dbRows, wf5Records, wf7Sent, wf7FromWf4Handoff, wf7AllRowsCheck };
  };

  // 1. Threshold 40% (boundary: 39.99 -> REMEDIAL_CLASS, 40 -> NONE, 0 -> REMEDIAL_CLASS, A -> RETEST_REQUIRED)
  const r40 = runWf4AndWf7Check({
    thresholdPct: 40,
    testId: 'SUN-ALIGN-40',
    records: [
      { ia_number: 'IA9801', marks_obtained: 39.99 },
      { ia_number: 'IA9802', marks_obtained: 40 },
      { ia_number: 'IA9803', marks_obtained: 49.99 },
      { ia_number: 'IA9804', marks_obtained: 0 },
      { ia_number: 'IA9805', marks_obtained: 'A' },
    ],
  });
  assert.deepStrictEqual(
    r40.wf4Rows.map((r) => [r.ia_number, r.remedial_flag, r.batch_rank, r.policy_threshold]),
    [
      ['IA9801', 'REMEDIAL_CLASS', 3, 40],
      ['IA9802', 'NONE', 2, 40],
      ['IA9803', 'NONE', 1, 40],
      ['IA9804', 'REMEDIAL_CLASS', 4, 40],
      ['IA9805', 'RETEST_REQUIRED', null, 40],
    ]
  );
  // Absent student must stay excluded from batch_average ((39.99 + 40 + 49.99 + 0) / 4 = 32.495 -> 32.5) and WF5
  assert.strictEqual(r40.wf4Rows[0].batch_average, 32.5);
  assert.deepStrictEqual(r40.wf5Records.map((r) => r.ia_number), ['IA9801', 'IA9802', 'IA9803', 'IA9804']);
  assert.deepStrictEqual(r40.wf7Sent.map((r) => [r.ia_number, r.remedial_flag]), [
    ['IA9801', 'REMEDIAL_CLASS'],
    ['IA9804', 'REMEDIAL_CLASS'],
    ['IA9805', 'RETEST_REQUIRED'],
  ]);
  assert.strictEqual(r40.wf7FromWf4Handoff.eligible_items.length, 3);
  assert.deepStrictEqual(r40.wf7FromWf4Handoff.non_eligible_outcomes, []);
  assert.deepStrictEqual(
    r40.wf7AllRowsCheck.eligible_items.map((o) => [o.ia_number, o.remedial_flag]),
    [
      ['IA9801', 'REMEDIAL_CLASS'],
      ['IA9804', 'REMEDIAL_CLASS'],
      ['IA9805', 'RETEST_REQUIRED'],
    ]
  );
  assert.deepStrictEqual(
    r40.wf7AllRowsCheck.non_eligible_outcomes.map((o) => [o.ia_number, o.outcome, o.action_type]),
    [
      ['IA9802', 'SKIPPED_NONE', 'NONE'],
      ['IA9803', 'SKIPPED_NONE', 'NONE'],
    ]
  );

  // 2. Threshold 50% (boundary: 49.99 -> REMEDIAL_CLASS, 50 -> NONE)
  const r50 = runWf4AndWf7Check({
    thresholdPct: 50,
    testId: 'SUN-ALIGN-50',
    records: [
      { ia_number: 'IA9801', marks_obtained: 49.99 },
      { ia_number: 'IA9802', marks_obtained: 50 },
      { ia_number: 'IA9803', is_absent: true },
    ],
  });
  assert.deepStrictEqual(
    r50.wf4Rows.map((r) => [r.ia_number, r.remedial_flag, r.policy_threshold]),
    [
      ['IA9801', 'REMEDIAL_CLASS', 50],
      ['IA9802', 'NONE', 50],
      ['IA9803', 'RETEST_REQUIRED', 50],
    ]
  );
  assert.deepStrictEqual(
    r50.wf7AllRowsCheck.eligible_items.map((o) => [o.ia_number, o.remedial_flag]),
    [
      ['IA9801', 'REMEDIAL_CLASS'],
      ['IA9803', 'RETEST_REQUIRED'],
    ]
  );
  assert.deepStrictEqual(
    r50.wf7AllRowsCheck.non_eligible_outcomes.map((o) => [o.ia_number, o.outcome, o.action_type]),
    [['IA9802', 'SKIPPED_NONE', 'NONE']]
  );

  // 3. Threshold 60% (boundary: 55 & 59.99 -> REMEDIAL_CLASS, 60 -> NONE; numeric string threshold '60' also valid)
  const r60 = runWf4AndWf7Check({
    thresholdPct: '60',
    testId: 'SUN-ALIGN-60',
    records: [
      { ia_number: 'IA9801', marks_obtained: 55 },
      { ia_number: 'IA9802', marks_obtained: 59.99 },
      { ia_number: 'IA9803', marks_obtained: 60 },
      { ia_number: 'IA9804', marks_obtained: 0 },
      { ia_number: 'IA9805', marks_obtained: 'A' },
    ],
  });
  assert.deepStrictEqual(
    r60.wf4Rows.map((r) => [r.ia_number, r.remedial_flag, r.policy_threshold]),
    [
      ['IA9801', 'REMEDIAL_CLASS', 60],
      ['IA9802', 'REMEDIAL_CLASS', 60],
      ['IA9803', 'NONE', 60],
      ['IA9804', 'REMEDIAL_CLASS', 60],
      ['IA9805', 'RETEST_REQUIRED', 60],
    ]
  );
  assert.strictEqual(r60.wf7FromWf4Handoff.eligible_items.length, 4);
  assert.deepStrictEqual(r60.wf7FromWf4Handoff.non_eligible_outcomes, []);
  assert.deepStrictEqual(
    r60.wf7AllRowsCheck.eligible_items.map((o) => [o.ia_number, o.remedial_flag]),
    [
      ['IA9801', 'REMEDIAL_CLASS'],
      ['IA9802', 'REMEDIAL_CLASS'],
      ['IA9804', 'REMEDIAL_CLASS'],
      ['IA9805', 'RETEST_REQUIRED'],
    ]
  );
  assert.deepStrictEqual(
    r60.wf7AllRowsCheck.non_eligible_outcomes.map((o) => [o.ia_number, o.outcome, o.action_type]),
    [['IA9803', 'SKIPPED_NONE', 'NONE']]
  );

  // Cross-check: WF7 catches mismatched classification if threshold differs (e.g. WF4 ran @60% -> score 55 REMEDIAL_CLASS, WF7 configured @40%)
  const rMismatch = runWf4AndWf7Check({
    thresholdPct: 60,
    wf7OverrideThreshold: 40,
    testId: 'SUN-ALIGN-MISMATCH',
    records: [{ ia_number: 'IA9801', marks_obtained: 55 }],
  });
  assert.strictEqual(rMismatch.wf7FromWf4Handoff.eligible_items.length, 0);
  assert.strictEqual(rMismatch.wf7FromWf4Handoff.non_eligible_outcomes[0].outcome, 'VALIDATION_ERROR');
  assert.ok(rMismatch.wf7FromWf4Handoff.non_eligible_outcomes[0].error.includes('40%'));

  // 4. Fail-safe policy behavior: missing, DB-errored, or invalid/out-of-range exam_policy MUST fail with HTTP 500 and ZERO DB/sheet/WF5/WF7 writes (never assume 50%)
  const runWf4ComputeWithPolicy = (policyRow) => {
    const state = {
      'Verify Webhook Secret': [{
        _authorized: true,
        headers: { 'x-webhook-secret': 'wf4-secret' },
        body: {
          test_id: 'SUN-POL-FAIL',
          exam_date: '2026-09-27',
          class: '10',
          board: 'CBSE',
          subject: 'Physics',
          max_marks: 100,
          records: [
            { ia_number: 'IA9701', marks_obtained: 45 },
            { ia_number: 'IA9702', marks_obtained: 85 },
          ],
        },
      }],
    };
    return compileNodeFn(wf4ById['wf4-compute'])(
      { first: () => ({ json: policyRow }), all: () => [{ json: policyRow }] },
      { PHASE2_WEBHOOK_SECRET: 'wf4-secret' },
      (name) => {
        const list = (state[name] || []).map((json) => ({ json }));
        return { first: () => list[0], all: () => list, item: list[0] };
      }
    );
  };

  for (const badPolicyRow of [
    { policy_configured: false, raw_exam_policy: null },
    { error: { message: 'ECONNREFUSED postgres://admin:supersecret@db:5432/phase2' } },
    { policy_configured: true, raw_exam_policy: null },
    { policy_configured: true, raw_exam_policy: 'not-json' },
    { policy_configured: true, raw_exam_policy: {} },
    { policy_configured: true, raw_exam_policy: { remedial_threshold_pct: null } },
    { policy_configured: true, raw_exam_policy: { remedial_threshold_pct: '' } },
    { policy_configured: true, raw_exam_policy: { remedial_threshold_pct: 'abc' } },
    { policy_configured: true, raw_exam_policy: { remedial_threshold_pct: 0 } },
    { policy_configured: true, raw_exam_policy: { remedial_threshold_pct: -10 } },
    { policy_configured: true, raw_exam_policy: { remedial_threshold_pct: 100.01 } },
    { policy_configured: true, raw_exam_policy: { remedial_threshold_pct: true } },
    { policy_configured: true, raw_exam_policy: { remedial_threshold_pct: [] } },
  ]) {
    const out = runWf4ComputeWithPolicy(badPolicyRow);
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].json._request_valid, false);
    assert.strictEqual(out[0].json._http_status, 500);
    assert.strictEqual(out[0].json.body.status, 'policy_configuration_error');
    assert.ok(!JSON.stringify(out[0].json).includes('supersecret'), 'Policy errors must not leak credentials');
  }
});

// WF5 PDF Scorecard Generation (Multi-Student, Binary Reassociation, Postgres RETURNING + Binary Retention, Error Isolation, Sanitization, WF6 Handoff)
runTest('WF5 PDF scorecard generation processes multi-student batches, reassociates Gotenberg/Postgres binaries, isolates errors, sanitizes filenames/HTML, excludes absents, and hands off 1:1 to WF6', () => {
  const wf5 = JSON.parse(
    fs.readFileSync(path.join(ROOT, 'workflows', 'wf5_pdf_scorecard_generation.json'), 'utf8')
  );
  const byId = Object.fromEntries(wf5.nodes.map((n) => [n.id, n]));

  // Static structural & security checks
  assert.strictEqual(wf5.settings.errorWorkflow, 'WF8_ERROR_HANDLING_MONITORING');
  const firstRefs = wf5.nodes.filter((n) => JSON.stringify(n.parameters || {}).includes('$input.first()'));
  assert.deepStrictEqual(firstRefs.map((n) => n.id), [], 'WF5 must never use $input.first()');

  assert.strictEqual(byId['wf5-gotenberg'].continueOnFail, true);
  assert.strictEqual(byId['wf5-gotenberg'].retryOnFail, true);
  assert.strictEqual(byId['wf5-gotenberg'].parameters.options.response.response.outputPropertyName, 'scorecard_pdf');

  const markSql = byId['wf5-mark-pdf'].parameters.query;
  assert.ok(markSql.includes('UPDATE phase2_exam_results'));
  assert.ok(markSql.includes('is_absent = FALSE'));
  assert.ok(markSql.includes('RETURNING id, test_id, ia_number, pdf_generated'));
  assert.strictEqual(byId['wf5-mark-pdf'].continueOnFail, true);
  assert.strictEqual(byId['wf5-mark-pdf'].alwaysOutputData, true);

  assert.strictEqual(byId['wf5-call-wf6'].parameters.mode, 'each');
  assert.strictEqual(byId['wf5-call-wf6'].continueOnFail, true);
  assert.strictEqual(byId['wf5-call-wf6'].alwaysOutputData, true);

  const AsyncFunction = Object.getPrototypeOf(async function() {}).constructor;
  const compileNodeFn = (nodeId) => {
    const source = byId[nodeId].parameters.jsCode;
    new AsyncFunction('$input', '$env', '$', 'require', "'use strict';\\n" + source);
    const simulated = source.replace("await this.helpers.getBinaryDataBuffer(i, 'scorecard_pdf')", "Buffer.from(gotenbergOut[i].binary.scorecard_pdf.data, 'base64')");
    return new Function('$input', '$env', '$', 'require', "'use strict';\\n" + simulated);
  };
  const runWf5Simulated = ({
    inputs,
    dbExamRows = [],
    env = { SCORECARD_TEMPLATE_PATH: path.join(ROOT, 'templates', 'scorecard.html') },
    gotenbergHandler = (item, idx) => {
      const decodedHtml = Buffer.from(item.binary.index_html.data, 'base64').toString('utf8');
      const iaMatch = decodedHtml.match(/IA Number<\/div><div class="value">([^<]+)<\/div>/);
      const testMatch = decodedHtml.match(/Test ID:\s*([^<]+)<\/div>/);
      return {
        json: {}, // n8n httpRequest responseFormat='file' strips upstream JSON!
        binary: {
          scorecard_pdf: {
            data: Buffer.from(`PDF::${testMatch ? testMatch[1] : '?'}::${iaMatch ? iaMatch[1] : idx}`).toString('base64'),
            mimeType: 'application/pdf',
            fileName: 'scorecard_pdf.pdf',
          },
        },
        pairedItem: { item: idx },
      };
    },
    dbErrorFor = () => null,
    wf6Handler = (singleItem) => ({ dispatched: true, ia_number: singleItem.json.ia_number }),
  }) => {
    const state = {
      'Classify & Filter Eligible Students': [],
      'Render Branded Scorecard HTML': [],
      'Pair Gotenberg PDF with Student Metadata': [],
      'Check Gotenberg PDF Results': [],
      'Expand Verified PDFs': [],
      'Reattach PDF Binary & Verify DB Update': [],
      'Check Postgres Update Results': [],
      'Expand Ready Payloads for WF6': [],
      'Trigger WF6 Scorecard Dispatch': [],
    };
    const makeDollar = () => (name) => {
      const list = state[name] || [];
      return {
        first: () => list[0],
        all: () => list,
      };
    };

    const renderedHtmls = [];
    const gotenbergCalls = [];
    const dbUpdateCalls = [];
    const wf6Calls = [];

    // 1. wf5-classify
    const classifyOut = compileNodeFn('wf5-classify')(
      { all: () => inputs.map((r) => ({ json: r })) },
      env,
      makeDollar(),
      require
    );
    state['Classify & Filter Eligible Students'] = classifyOut;

    if (classifyOut[0].json.has_eligible) {
      // 2. wf5-render-html
      const renderOut = compileNodeFn('wf5-render-html')(
        { all: () => classifyOut },
        env,
        makeDollar(),
        require
      );
      state['Render Branded Scorecard HTML'] = renderOut;

      const allRenderedOk = renderOut.length > 0 && renderOut.every((i) => i.json._render_ok === true);
      if (allRenderedOk) {
        for (const rItem of renderOut) {
          renderedHtmls.push({
            ia_number: rItem.json.ia_number,
            test_id: rItem.json.test_id,
            html: Buffer.from(rItem.binary.index_html.data, 'base64').toString('utf8'),
          });
        }

        // 3. wf5-gotenberg (continueOnFail: true, HTTP Request strips json)
        const gotenbergOut = renderOut.map((item, idx) => {
          gotenbergCalls.push(item.json.ia_number);
          try {
            return gotenbergHandler(item, idx);
          } catch (err) {
            return { json: { error: { message: err.message } }, pairedItem: { item: idx } };
          }
        });

        // 4. wf5-pair-pdf
        const pairedOut = compileNodeFn('wf5-pair-pdf')(
          { all: () => gotenbergOut },
          env,
          makeDollar(),
          require
        );
        state['Pair Gotenberg PDF with Student Metadata'] = pairedOut;

        // 5. wf5-check-pdf-ok -> wf5-pdf-ok-if
        const checkPdf = compileNodeFn('wf5-check-pdf-ok')(
          { all: () => pairedOut },
          env,
          makeDollar(),
          require
        );
        state['Check Gotenberg PDF Results'] = checkPdf;

        if (checkPdf[0].json.has_pdf_ok) {
          // 6. wf5-expand-pdf-ok
          const expandPdf = compileNodeFn('wf5-expand-pdf-ok')(
            { all: () => checkPdf },
            env,
            makeDollar(),
            require
          );
          state['Expand Verified PDFs'] = expandPdf;

          // 7. wf5-mark-pdf (Postgres UPDATE ... RETURNING with CTE driver, strips binary!)
          const dbOut = expandPdf.map((item, idx) => {
            const testId = item.json.test_id;
            const ia = item.json.ia_number;
            dbUpdateCalls.push({ test_id: testId, ia_number: ia });
            const forcedErr = dbErrorFor(item.json);
            if (forcedErr) {
              return { json: { error: { message: forcedErr } }, pairedItem: { item: idx } };
            }
            const match = dbExamRows.find(
              (r) => r.test_id === testId && r.ia_number === ia && r.is_absent === false
            );
            if (!match) {
              return {
                json: { db_updated: false, db_id: null, test_id: testId, ia_number: ia, pdf_generated: false },
                pairedItem: { item: idx },
              };
            }
            match.pdf_generated = true;
            return {
              json: { db_updated: true, db_id: match.id, test_id: testId, ia_number: ia, pdf_generated: true },
              pairedItem: { item: idx },
            };
          });

          // 8. wf5-reattach-pdf
          const reattachOut = compileNodeFn('wf5-reattach-pdf')(
            { all: () => dbOut },
            env,
            makeDollar(),
            require
          );
          state['Reattach PDF Binary & Verify DB Update'] = reattachOut;

          // 9. wf5-check-db-ok -> wf5-db-ok-if
          const checkDb = compileNodeFn('wf5-check-db-ok')(
            { all: () => reattachOut },
            env,
            makeDollar(),
            require
          );
          state['Check Postgres Update Results'] = checkDb;

          if (checkDb[0].json.has_ready_for_wf6) {
            // 10. wf5-expand-for-wf6
            const expandWf6 = compileNodeFn('wf5-expand-for-wf6')(
              { all: () => checkDb },
              env,
              makeDollar(),
              require
            );
            state['Expand Ready Payloads for WF6'] = expandWf6;

            // 11. wf5-call-wf6 (mode: 'each', continueOnFail: true)
            const wf6Out = expandWf6.map((singleItem, idx) => {
              wf6Calls.push(singleItem);
              try {
                return { json: wf6Handler(singleItem, idx), pairedItem: { item: idx } };
              } catch (err) {
                return { json: { error: { message: err.message } }, pairedItem: { item: idx } };
              }
            });
            state['Trigger WF6 Scorecard Dispatch'] = wf6Out;
          }
        }
      }
    }

    // 12. wf5-final-outcomes (executes strictly once)
    const outcomes = compileNodeFn('wf5-final-outcomes')(
      { all: () => [] },
      env,
      makeDollar(),
      require
    ).map((i) => i.json);

    return {
      outcomes,
      renderedHtmls,
      gotenbergCalls,
      dbUpdateCalls,
      wf6Calls,
    };
  };

  // 1. Single student succeeds end-to-end with metadata & binary preserved into WF6
  const db1 = [
    { id: 101, test_id: 'SUN-WF5-01', ia_number: 'IA9801', is_absent: false, pdf_generated: false },
  ];
  const res1 = runWf5Simulated({
    inputs: [
      {
        test_id: 'SUN-WF5-01',
        exam_date: '2026-09-20',
        ia_number: 'IA9801',
        student_name: 'Ananya Rao',
        class_name: '10',
        normalized_board: 'State Board',
        subject_name: 'Physics',
        subject_topic: 'Optics',
        marks_obtained: 90,
        max_marks: 100,
        is_absent: false,
        percentage: 90,
        batch_rank: 1,
        batch_average: 78.5,
        remedial_flag: 'NONE',
        trend_last_3: [],
      },
    ],
    dbExamRows: db1,
  });
  assert.strictEqual(res1.gotenbergCalls.length, 1);
  assert.strictEqual(res1.dbUpdateCalls.length, 1);
  assert.strictEqual(db1[0].pdf_generated, true);
  assert.strictEqual(res1.wf6Calls.length, 1);
  assert.strictEqual(res1.wf6Calls[0].json.ia_number, 'IA9801');
  assert.strictEqual(res1.wf6Calls[0].json.pdf_generated, true);
  assert.strictEqual(res1.wf6Calls[0].binary.scorecard_pdf.fileName, 'SUN-WF5-01_IA9801_scorecard.pdf');
  assert.strictEqual(
    Buffer.from(res1.wf6Calls[0].binary.scorecard_pdf.data, 'base64').toString('utf8'),
    'PDF::SUN-WF5-01::IA9801'
  );
  assert.strictEqual(res1.outcomes.length, 1);
  assert.strictEqual(res1.outcomes[0].outcome, 'SENT_TO_WF6');
  assert.strictEqual(res1.outcomes[0].error, undefined);

  // 2. Multiple students + absent excluded + correct 1:1 student-to-PDF association
  const dbMulti = [
    { id: 201, test_id: 'SUN-WF5-02', ia_number: 'IA9801', is_absent: false, pdf_generated: false },
    { id: 202, test_id: 'SUN-WF5-02', ia_number: 'IA9802', is_absent: true, pdf_generated: false },
    { id: 203, test_id: 'SUN-WF5-02', ia_number: 'IA9803', is_absent: false, pdf_generated: false },
    { id: 204, test_id: 'SUN-WF5-02', ia_number: 'IA9804', is_absent: false, pdf_generated: false },
  ];
  const resMulti = runWf5Simulated({
    inputs: [
      { test_id: 'SUN-WF5-02', exam_date: '2026-09-27', ia_number: 'IA9801', student_name: 'Student One', class_name: '10', normalized_board: 'CBSE', subject_name: 'Math', marks_obtained: 85, max_marks: 100, is_absent: false, percentage: 85, batch_rank: 1, batch_average: 65, remedial_flag: 'NONE', trend_last_3: [] },
      { test_id: 'SUN-WF5-02', exam_date: '2026-09-27', ia_number: 'IA9802', student_name: 'Absent Two', class_name: '10', normalized_board: 'CBSE', subject_name: 'Math', marks_obtained: null, max_marks: 100, is_absent: true, percentage: null, batch_rank: null, batch_average: 65, remedial_flag: 'RETEST_REQUIRED', trend_last_3: [] },
      { test_id: 'SUN-WF5-02', exam_date: '2026-09-27', ia_number: 'IA9803', student_name: 'Student Three', class_name: '10', normalized_board: 'CBSE', subject_name: 'Math', marks_obtained: 40, max_marks: 100, is_absent: false, percentage: 40, batch_rank: 3, batch_average: 65, remedial_flag: 'REMEDIAL_CLASS', trend_last_3: [] },
      { test_id: 'SUN-WF5-02', exam_date: '2026-09-27', ia_number: 'IA9804', student_name: 'Student Four', class_name: '10', normalized_board: 'CBSE', subject_name: 'Math', marks_obtained: 70, max_marks: 100, is_absent: false, percentage: 70, batch_rank: 2, batch_average: 65, remedial_flag: 'NONE', trend_last_3: [] },
    ],
    dbExamRows: dbMulti,
  });
  assert.deepStrictEqual(resMulti.gotenbergCalls, ['IA9801', 'IA9803', 'IA9804']);
  assert.deepStrictEqual(
    resMulti.wf6Calls.map((c) => c.json.ia_number),
    ['IA9801', 'IA9803', 'IA9804'],
    'All 3 present students reach WF6 and absent student IA9802 is excluded'
  );
  assert.strictEqual(dbMulti.find((r) => r.ia_number === 'IA9802').pdf_generated, false);
  for (const call of resMulti.wf6Calls) {
    const decodedPdf = Buffer.from(call.binary.scorecard_pdf.data, 'base64').toString('utf8');
    assert.strictEqual(decodedPdf, `PDF::SUN-WF5-02::${call.json.ia_number}`);
    assert.strictEqual(call.binary.scorecard_pdf.fileName, `SUN-WF5-02_${call.json.ia_number}_scorecard.pdf`);
  }

  // 3. Gotenberg failure for one student does NOT drop remaining students or falsely mark Postgres/WF6
  const dbGotFail = [
    { id: 301, test_id: 'SUN-WF5-03', ia_number: 'IA9801', is_absent: false, pdf_generated: false },
    { id: 302, test_id: 'SUN-WF5-03', ia_number: 'IA9802', is_absent: false, pdf_generated: false },
    { id: 303, test_id: 'SUN-WF5-03', ia_number: 'IA9803', is_absent: false, pdf_generated: false },
  ];
  const resGotFail = runWf5Simulated({
    inputs: [
      { test_id: 'SUN-WF5-03', exam_date: '2026-10-04', ia_number: 'IA9801', student_name: 'A', class_name: '10', normalized_board: 'CBSE', subject_name: 'Sci', marks_obtained: 80, max_marks: 100, is_absent: false, percentage: 80, batch_rank: 1, batch_average: 70, remedial_flag: 'NONE', trend_last_3: [] },
      { test_id: 'SUN-WF5-03', exam_date: '2026-10-04', ia_number: 'IA9802', student_name: 'B', class_name: '10', normalized_board: 'CBSE', subject_name: 'Sci', marks_obtained: 60, max_marks: 100, is_absent: false, percentage: 60, batch_rank: 2, batch_average: 70, remedial_flag: 'NONE', trend_last_3: [] },
      { test_id: 'SUN-WF5-03', exam_date: '2026-10-04', ia_number: 'IA9803', student_name: 'C', class_name: '10', normalized_board: 'CBSE', subject_name: 'Sci', marks_obtained: 70, max_marks: 100, is_absent: false, percentage: 70, batch_rank: 3, batch_average: 70, remedial_flag: 'NONE', trend_last_3: [] },
    ],
    dbExamRows: dbGotFail,
    gotenbergHandler: (item, idx) => {
      const html = Buffer.from(item.binary.index_html.data, 'base64').toString('utf8');
      if (html.includes('IA9802')) {
        throw new Error('Gotenberg 502 Bad Gateway');
      }
      const ia = html.includes('IA9801') ? 'IA9801' : 'IA9803';
      return {
        json: {},
        binary: { scorecard_pdf: { data: Buffer.from(`PDF::SUN-WF5-03::${ia}`).toString('base64'), mimeType: 'application/pdf', fileName: 'out.pdf' } },
        pairedItem: { item: idx },
      };
    },
  });
  assert.deepStrictEqual(resGotFail.dbUpdateCalls.map((d) => d.ia_number), ['IA9801', 'IA9803']);
  assert.deepStrictEqual(resGotFail.wf6Calls.map((c) => c.json.ia_number), ['IA9801', 'IA9803']);
  assert.strictEqual(dbGotFail.find((r) => r.ia_number === 'IA9802').pdf_generated, false);
  const gotErrOut = resGotFail.outcomes.find((o) => o.ia_number === 'IA9802');
  assert.strictEqual(gotErrOut.outcome, 'GOTENBERG_FAILED');
  assert.strictEqual(gotErrOut.test_id, 'SUN-WF5-03');
  assert.strictEqual(gotErrOut.pdf_generated, false);
  assert.ok(gotErrOut.error.includes('Gotenberg 502'));

  // 4. DB zero matched rows + DB error both fail safely without dispatching WF6, while valid student succeeds
  const dbErrCases = [
    { id: 401, test_id: 'SUN-WF5-04', ia_number: 'IA9801', is_absent: false, pdf_generated: false },
    // IA9802 intentionally missing from DB (0 rows matched)
    { id: 403, test_id: 'SUN-WF5-04', ia_number: 'IA9803', is_absent: false, pdf_generated: false },
  ];
  const resDbFail = runWf5Simulated({
    inputs: [
      { test_id: 'SUN-WF5-04', exam_date: '2026-10-11', ia_number: 'IA9801', student_name: 'Ok', class_name: '10', normalized_board: 'ICSE', subject_name: 'Eng', marks_obtained: 88, max_marks: 100, is_absent: false, percentage: 88, batch_rank: 1, batch_average: 80, remedial_flag: 'NONE', trend_last_3: [] },
      { test_id: 'SUN-WF5-04', exam_date: '2026-10-11', ia_number: 'IA9802', student_name: 'ZeroRows', class_name: '10', normalized_board: 'ICSE', subject_name: 'Eng', marks_obtained: 72, max_marks: 100, is_absent: false, percentage: 72, batch_rank: 2, batch_average: 80, remedial_flag: 'NONE', trend_last_3: [] },
      { test_id: 'SUN-WF5-04', exam_date: '2026-10-11', ia_number: 'IA9803', student_name: 'DbErr', class_name: '10', normalized_board: 'ICSE', subject_name: 'Eng', marks_obtained: 66, max_marks: 100, is_absent: false, percentage: 66, batch_rank: 3, batch_average: 80, remedial_flag: 'NONE', trend_last_3: [] },
    ],
    dbExamRows: dbErrCases,
    dbErrorFor: (j) => (j.ia_number === 'IA9803' ? 'DB write failed postgres://admin:secret@db.internal/p2' : null),
  });
  assert.deepStrictEqual(resDbFail.wf6Calls.map((c) => c.json.ia_number), ['IA9801']);
  const byIaDb = Object.fromEntries(resDbFail.outcomes.map((o) => [o.ia_number, o]));
  assert.strictEqual(byIaDb.IA9801.outcome, 'SENT_TO_WF6');
  assert.strictEqual(byIaDb.IA9802.outcome, 'DB_UPDATE_FAILED');
  assert.strictEqual(byIaDb.IA9802.pdf_generated, false);
  assert.strictEqual(byIaDb.IA9803.outcome, 'DB_UPDATE_FAILED');
  assert.strictEqual(byIaDb.IA9803.pdf_generated, false);
  assert.ok(byIaDb.IA9803.error.includes('[REDACTED_DB_URL]'));
  assert.ok(!byIaDb.IA9803.error.includes('secret'));

  // 5. Filename sanitization + HTML $&, quotes, and special character safety
  const dbSafe = [
    { id: 501, test_id: 'SUN/2026:10\\../Test 1?', ia_number: 'IA 98/01', is_absent: false, pdf_generated: false },
  ];
  const resSafe = runWf5Simulated({
    inputs: [
      {
        test_id: 'SUN/2026:10\\../Test 1?',
        exam_date: '2026-10-18',
        ia_number: ' IA 98/01 ',
        student_name: 'O\'Brien "$& $1" <script>alert(1)</script>',
        class_name: '10',
        normalized_board: 'State Board',
        subject_name: 'Physics & Chemistry',
        subject_topic: 'Work $$ $` & Energy',
        marks_obtained: 91,
        max_marks: 100,
        is_absent: false,
        percentage: 91,
        batch_rank: 1,
        batch_average: 91,
        remedial_flag: 'NONE',
        trend_last_3: [
          { exam_date: '2026-10-11', test_id: 'T&$1', subject_topic: 'Laws <1>', marks_obtained: 45, max_marks: 50, percentage: 90 },
        ],
      },
    ],
    dbExamRows: dbSafe,
    gotenbergHandler: (item, idx) => ({
      json: {},
      binary: { scorecard_pdf: { data: Buffer.from('PDF::SAFE').toString('base64'), mimeType: 'application/pdf', fileName: 'ignored.pdf' } },
      pairedItem: { item: idx },
    }),
  });
  assert.strictEqual(resSafe.wf6Calls.length, 1);
  const safeName = resSafe.wf6Calls[0].json.pdf_filename;
  assert.strictEqual(safeName, 'SUN_2026_10_Test_1_IA_98_01_scorecard.pdf');
  assert.ok(!/[\/\\:?<>*"'\s]/.test(safeName), `Unsafe characters leaked into filename: ${safeName}`);
  assert.ok(!safeName.includes('..'), `Parent traversal leaked into filename: ${safeName}`);
  assert.strictEqual(resSafe.wf6Calls[0].binary.scorecard_pdf.fileName, safeName);

  const renderedSafeHtml = resSafe.renderedHtmls[0].html;
  assert.ok(!renderedSafeHtml.includes('<script>'));
  assert.ok(renderedSafeHtml.includes('O&#39;Brien &quot;$&amp; $1&quot; &lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(renderedSafeHtml.includes('Work $$ $` &amp; Energy'));
  assert.ok(!renderedSafeHtml.includes('{{STUDENT_NAME}}'));

  // 6. All-absent input triggers 0 Gotenberg / DB / WF6 calls cleanly
  const resAllAbs = runWf5Simulated({
    inputs: [
      { test_id: 'SUN-ABS', ia_number: 'IA9809', is_absent: true },
      { test_id: 'SUN-ABS', ia_number: 'IA9810', marks_obtained: 'A' },
    ],
    dbExamRows: [],
  });
  assert.strictEqual(resAllAbs.gotenbergCalls.length, 0);
  assert.strictEqual(resAllAbs.dbUpdateCalls.length, 0);
  assert.strictEqual(resAllAbs.wf6Calls.length, 0);
  assert.strictEqual(resAllAbs.outcomes.length, 2);
  assert.ok(resAllAbs.outcomes.every((o) => o.outcome === 'SKIPPED_ABSENT' && !o.error));

  // 7. Single WF6 dispatch failure isolates per-student failure without blocking sibling students
  const dbWf6Fail = [
    { id: 601, test_id: 'SUN-WF5-06', ia_number: 'IA9801', is_absent: false, pdf_generated: false },
    { id: 602, test_id: 'SUN-WF5-06', ia_number: 'IA9802', is_absent: false, pdf_generated: false },
  ];
  const resWf6Partial = runWf5Simulated({
    inputs: [
      { test_id: 'SUN-WF5-06', exam_date: '2026-10-25', ia_number: 'IA9801', student_name: 'S1', class_name: '10', normalized_board: 'CBSE', subject_name: 'Math', marks_obtained: 78, max_marks: 100, is_absent: false, percentage: 78, batch_rank: 2, batch_average: 84, remedial_flag: 'NONE', trend_last_3: [] },
      { test_id: 'SUN-WF5-06', exam_date: '2026-10-25', ia_number: 'IA9802', student_name: 'S2', class_name: '10', normalized_board: 'CBSE', subject_name: 'Math', marks_obtained: 90, max_marks: 100, is_absent: false, percentage: 90, batch_rank: 1, batch_average: 84, remedial_flag: 'NONE', trend_last_3: [] },
    ],
    dbExamRows: dbWf6Fail,
    wf6Handler: (singleItem) => {
      if (singleItem.json.ia_number === 'IA9801') {
        throw new Error('WF6 WAHA dispatch failed');
      }
      return { dispatched: true, ia_number: singleItem.json.ia_number };
    },
  });
  assert.strictEqual(resWf6Partial.wf6Calls.length, 2);
  const wf6ByIa = Object.fromEntries(resWf6Partial.outcomes.map((o) => [o.ia_number, o]));
  assert.strictEqual(wf6ByIa.IA9801.outcome, 'WF6_DISPATCH_FAILED');
  assert.strictEqual(wf6ByIa.IA9801.sent_to_wf6, false);
  assert.ok(wf6ByIa.IA9801.error.includes('WF6 WAHA dispatch failed'));
  assert.strictEqual(wf6ByIa.IA9802.outcome, 'SENT_TO_WF6');
  assert.strictEqual(wf6ByIa.IA9802.sent_to_wf6, true);
  assert.strictEqual(wf6ByIa.IA9802.error, undefined);
});

// WF6 WhatsApp Scorecard Dispatch & Authenticated /whatsapp-status ACK Webhook
runTest('WF6 WhatsApp scorecard dispatch preserves binaries, processes multi-student/multi-recipient batches, enforces fail-closed dry-run/provider rules, records delivery/retries, and secures ACK webhook', () => {
  const wf6Raw = fs.readFileSync(path.join(ROOT, 'workflows', 'wf6_whatsapp_scorecard_dispatch.json'), 'utf8');
  // Strict recursive JSON parse enforcing zero duplicate object keys
  (() => {
    let pos = 0;
    const skipWs = () => {
      while (pos < wf6Raw.length && /[\s]/.test(wf6Raw[pos])) pos += 1;
    };
    const parseStr = () => {
      const start = pos;
      pos += 1; // opening "
      while (pos < wf6Raw.length) {
        const ch = wf6Raw[pos];
        if (ch === '\\') {
          pos += wf6Raw[pos + 1] === 'u' ? 6 : 2;
          continue;
        }
        if (ch === '"') {
          pos += 1;
          return JSON.parse(wf6Raw.slice(start, pos));
        }
        pos += 1;
      }
      throw new Error('Unterminated JSON string');
    };
    const parseVal = () => {
      skipWs();
      const ch = wf6Raw[pos];
      if (ch === '"') return parseStr();
      if (ch === '{') {
        pos += 1;
        const seen = new Set();
        skipWs();
        if (wf6Raw[pos] === '}') {
          pos += 1;
          return;
        }
        while (pos < wf6Raw.length) {
          skipWs();
          const key = parseStr();
          if (seen.has(key)) throw new Error(`Duplicate JSON key detected: "${key}"`);
          seen.add(key);
          skipWs();
          if (wf6Raw[pos] !== ':') throw new Error(`Expected ':' after "${key}"`);
          pos += 1;
          parseVal();
          skipWs();
          if (wf6Raw[pos] === '}') {
            pos += 1;
            return;
          }
          if (wf6Raw[pos] !== ',') throw new Error(`Expected ',' or '}' after "${key}"`);
          pos += 1;
        }
        throw new Error('Unterminated JSON object');
      }
      if (ch === '[') {
        pos += 1;
        skipWs();
        if (wf6Raw[pos] === ']') {
          pos += 1;
          return;
        }
        while (pos < wf6Raw.length) {
          parseVal();
          skipWs();
          if (wf6Raw[pos] === ']') {
            pos += 1;
            return;
          }
          if (wf6Raw[pos] !== ',') throw new Error('Expected "," or "]" in array');
          pos += 1;
        }
        throw new Error('Unterminated JSON array');
      }
      const m = /^(?:true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(wf6Raw.slice(pos));
      if (!m) throw new Error(`Unexpected token at ${pos}: ${wf6Raw.slice(pos, pos + 20)}`);
      pos += m[0].length;
    };
    parseVal();
    skipWs();
    assert.strictEqual(pos, wf6Raw.length, 'Trailing non-whitespace characters in WF6 JSON');
  })();

  const wf6 = JSON.parse(wf6Raw);
  const byId = Object.fromEntries(wf6.nodes.map((n) => [n.id, n]));
  const nodeIds = wf6.nodes.map((n) => n.id);
  const nodeNames = wf6.nodes.map((n) => n.name);
  assert.strictEqual(new Set(nodeIds).size, nodeIds.length, 'WF6 node IDs must be unique');
  assert.strictEqual(new Set(nodeNames).size, nodeNames.length, 'WF6 node names must be unique');
  const nodeNameSet = new Set(nodeNames);
  for (const n of wf6.nodes) {
    assert.ok(Array.isArray(n.position) && n.position.length === 2, `Invalid position on ${n.id}`);
    if (n.type === 'n8n-nodes-base.postgres') {
      assert.strictEqual(typeof n.parameters.query, 'string');
      assert.strictEqual(typeof n.parameters.options?.queryReplacement, 'string');
    }
  }
  for (const [src, conn] of Object.entries(wf6.connections)) {
    assert.ok(nodeNameSet.has(src), `Unknown connection source ${src}`);
    assert.deepStrictEqual(Object.keys(conn), ['main'], `Connection ${src} must only have main`);
    for (const branch of conn.main) {
      for (const edge of branch) {
        assert.ok(nodeNameSet.has(edge.node), `Unknown connection target ${edge.node} from ${src}`);
      }
    }
  }

  // Static checks
  assert.strictEqual(wf6.settings.errorWorkflow, 'WF8_ERROR_HANDLING_MONITORING');
  const firstRefs = wf6.nodes
    .filter((n) => n.id !== 'wf6-ack-auth')
    .filter((n) => JSON.stringify(n.parameters || {}).includes('$input.first()'));
  assert.deepStrictEqual(firstRefs.map((n) => n.id), [], 'WF6 dispatch nodes must not use $input.first()');
  assert.ok(
    !byId['wf6-expand'].parameters.jsCode.includes("$('Execute Workflow Trigger').first()"),
    'Prepare Parent & Student Envelopes must not collapse Trigger with .first()'
  );
  assert.ok(
    !byId['wf6-expand'].parameters.jsCode.includes("$('Expand Valid Student Inputs').first()"),
    'Prepare Parent & Student Envelopes must read all student items rather than .first()'
  );
  assert.strictEqual(byId['wf6-waha-pdf'].continueOnFail, true);
  assert.strictEqual(byId['wf6-record-dispatch'].continueOnFail, true);
  assert.strictEqual(byId['wf6-record-dispatch'].alwaysOutputData, true);
  assert.ok(byId['wf6-reserve'].parameters.query.includes('ON CONFLICT (idempotency_key) DO NOTHING'));
  assert.ok(byId['wf6-record-dispatch'].parameters.query.includes('delivery_status = CASE WHEN $3::text IS NULL THEN \'sent\' ELSE \'failed\' END'));

  const AsyncFunction = Object.getPrototypeOf(async function() {}).constructor;
  const compileNodeFn = (nodeId) => {
    const source = byId[nodeId].parameters.jsCode;
    new AsyncFunction('$input', '$env', '$', "'use strict';\\n" + source);
    const simulated = source.replace("await this.helpers.getBinaryDataBuffer(idx, 'scorecard_pdf')", "Buffer.from(item.binary.scorecard_pdf.data, 'base64')");
    return new Function('$input', '$env', '$', "'use strict';\\n" + simulated);
  };
  const makeWf6Db = () => ({
    contacts: [
      { ia_number: 'IA9901', parent_phone: '+91 90000-00101', student_phone: '09000000102' },
      { ia_number: 'IA9902', parent_phone: '9000000103', student_phone: null },
      { ia_number: 'IA9903', parent_phone: '12345', student_phone: '' }, // invalid phone
      // IA9904 intentionally missing from phase2_student_contacts
    ],
    dispatchLog: [],
  });

  const makePdfItem = ({ test_id, ia_number, student_name, subject_name = 'Physics', is_absent = false, pdfText }) => ({
    json: {
      test_id,
      ia_number,
      student_name,
      subject_name,
      is_absent,
      pdf_filename: `${test_id}_${ia_number}_scorecard.pdf`,
    },
    ...(pdfText
      ? {
        binary: {
          scorecard_pdf: {
            data: Buffer.from(pdfText, 'utf8').toString('base64'),
            mimeType: 'application/pdf',
            fileName: `${test_id}_${ia_number}_scorecard.pdf`,
          },
        },
      }
      : {}),
  });

  const runWf6Simulated = ({
    inputs,
    dbState,
    env = { WHATSAPP_DRY_RUN: 'true', WHATSAPP_PROVIDER: 'dry_run' },
    wahaHandler = () => {
      throw new Error('Unexpected live WAHA HTTP call in dry-run/blocked test');
    },
  }) => {
    const state = {
      'Execute Workflow Trigger': inputs,
      'Validate Incoming Scorecard Items': [],
      'Expand Valid Student Inputs': [],
      'Fetch Parent & Student Phones': [],
      'Prepare Parent & Student Envelopes': [],
      'Expand Recipients for Reservation': [],
      'Reserve Idempotent PDF Dispatch': [],
      'Filter Newly Reserved Dispatches & Reattach Binary': [],
      'Expand Live Sends with PDF Binary': [],
      'Pair Delivery Result with Dispatch ID': [],
      'Record PDF Delivery Result': [],
    };
    const makeDollar = () => (name) => {
      const list = state[name] || [];
      return {
        first: () => list[0],
        all: () => list,
      };
    };

    const wahaCalls = [];
    const ackCalls = [];

    // 1. Validate inputs
    const valOut = compileNodeFn('wf6-validate-inputs')(
      { all: () => inputs },
      env,
      makeDollar()
    );
    state['Validate Incoming Scorecard Items'] = valOut;

    if (valOut[0].json.has_valid_students) {
      // 2. Expand valid student inputs (carries binary.scorecard_pdf)
      const expStu = compileNodeFn('wf6-expand-students')(
        { all: () => valOut },
        env,
        makeDollar()
      );
      state['Expand Valid Student Inputs'] = expStu;

      // 3. Postgres contacts lookup (strips binary, preserves driver 1:1 row)
      const contactOut = expStu.map((si) => {
        const j = si.json;
        const c = dbState.contacts.find(
          (row) => row.ia_number.trim().toUpperCase() === j.ia_number.trim().toUpperCase()
        );
        return {
          json: {
            req_ia_number: j.ia_number,
            req_test_id: j.test_id,
            req_trigger_index: j._trigger_index,
            parent_phone: c ? c.parent_phone : null,
            student_phone: c ? c.student_phone : null,
            contact_found: Boolean(c),
          },
          // Postgres node explicitly has NO binary!
        };
      });
      state['Fetch Parent & Student Phones'] = contactOut;

      // 4. Prepare envelopes
      const prepOut = compileNodeFn('wf6-expand')(
        { all: () => contactOut },
        env,
        makeDollar()
      );
      state['Prepare Parent & Student Envelopes'] = prepOut;

      if (prepOut[0].json.has_reserve) {
        // 5. Expand recipients for reservation (re-attaches binary)
        const expRes = compileNodeFn('wf6-expand-reserve')(
          { all: () => prepOut },
          env,
          makeDollar()
        );
        state['Expand Recipients for Reservation'] = expRes;

        // 6. Postgres reserve (strips binary + returns CTE row)
        const resOut = expRes.map((ri) => {
          const j = ri.json;
          const existing = dbState.dispatchLog.find((d) => d.idempotency_key === j.idempotency_key);
          if (existing) {
            return {
              json: {
                reserved_new: false,
                dispatch_id: existing.id,
                delivery_status: existing.delivery_status,
                idempotency_key: j.idempotency_key,
                ia_number: j.ia_number,
                test_id: j.test_id,
                recipient_role: j.recipient_role,
                recipient_masked: j.recipient_masked,
                dry_run: j.dry_run,
              },
            };
          }
          const newRow = {
            id: dbState.dispatchLog.length + 1,
            idempotency_key: j.idempotency_key,
            workflow_name: 'WF6',
            ia_number: j.ia_number,
            recipient_role: j.recipient_role,
            recipient_phone_masked: j.recipient_masked,
            message_type: 'scorecard_pdf',
            gateway_provider: j.gateway_provider,
            gateway_message_id: null,
            delivery_status: j.dry_run ? 'dry_run' : 'pending',
            retry_count: 0,
            last_error: null,
            sent_at: null,
            delivered_at: null,
          };
          dbState.dispatchLog.push(newRow);
          return {
            json: {
              reserved_new: true,
              dispatch_id: newRow.id,
              delivery_status: newRow.delivery_status,
              idempotency_key: j.idempotency_key,
              ia_number: j.ia_number,
              test_id: j.test_id,
              recipient_role: j.recipient_role,
              recipient_masked: j.recipient_masked,
              dry_run: j.dry_run,
            },
          };
        });
        state['Reserve Idempotent PDF Dispatch'] = resOut;

        // 7. Filter newly reserved & verify binary
        const filtOut = compileNodeFn('wf6-filter-reserved')(
          { all: () => resOut },
          env,
          makeDollar()
        );
        state['Filter Newly Reserved Dispatches & Reattach Binary'] = filtOut;

        if (filtOut[0].json.has_live_sends) {
          // 8. Expand live sends with binary
          const expLive = compileNodeFn('wf6-expand-live')(
            { all: () => filtOut },
            env,
            makeDollar()
          );
          state['Expand Live Sends with PDF Binary'] = expLive;

          // 9. WAHA send PDF (continueOnFail: true)
          const wahaOut = expLive.map((li, idx) => {
            assert.ok(li.binary && li.binary.scorecard_pdf && li.binary.scorecard_pdf.data, 'Live send must retain binary.scorecard_pdf');
            const payload = {
              session: env.WAHA_SESSION || 'default',
              chatId: li.json.recipient_e164.replace('+', '') + '@c.us',
              file: {
                mimetype: li.binary.scorecard_pdf.mimeType || 'application/pdf',
                filename: li.json.pdf_filename,
                data: li.binary.scorecard_pdf.data,
              },
              caption: `Intellekt Academy Scorecard - ${li.json.subject_name} (${li.json.test_id})`,
              meta: { ia_number: li.json.ia_number, test_id: li.json.test_id, role: li.json.recipient_role },
            };
            wahaCalls.push(payload);
            try {
              return { json: wahaHandler(li, payload, idx), pairedItem: { item: idx } };
            } catch (err) {
              return { json: { error: { message: err.message } }, pairedItem: { item: idx } };
            }
          });

          // 10. Pair delivery result
          const pairDel = compileNodeFn('wf6-pair-delivery')(
            { all: () => wahaOut },
            env,
            makeDollar()
          );
          state['Pair Delivery Result with Dispatch ID'] = pairDel;

          // 11. Record PDF delivery result in Postgres
          const dbRec = pairDel.map((p) => {
            const j = p.json;
            const row = dbState.dispatchLog.find((d) => d.id === j.dispatch_id);
            assert.ok(row, `Dispatch row ${j.dispatch_id} must exist`);
            if (j.sanitized_error === null) {
              row.delivery_status = 'sent';
              row.gateway_message_id = j.gateway_message_id || row.gateway_message_id;
              row.sent_at = new Date().toISOString();
              row.last_error = null;
            } else {
              row.delivery_status = 'failed';
              row.retry_count += 1;
              row.last_error = j.sanitized_error;
            }
            return { json: { dispatch_id: row.id, ...row } };
          });
          state['Record PDF Delivery Result'] = dbRec;
        }
      }
    }

    const summaryOut = compileNodeFn('wf6-summary')(
      { all: () => [] },
      env,
      makeDollar()
    );
    return {
      summary: summaryOut[0].json,
      wahaCalls,
      ackCalls,
    };
  };

  const runWf6AckWebhook = ({ headers = {}, body, env = { PHASE2_WEBHOOK_SECRET: 'ack-secret' }, dbState }) => {
    const authOut = compileNodeFn('wf6-ack-auth')(
      { first: () => ({ json: { headers, body } }), all: () => [{ json: { headers, body } }] },
      env,
      () => ({ first: () => undefined, all: () => [] })
    );
    const j = authOut[0].json;
    if (!j._authorized) {
      return { httpStatus: 401, body: { status: 'unauthorized' }, dbQueries: 0 };
    }
    if (!j._valid) {
      return { httpStatus: 400, body: j.body, dbQueries: 0 };
    }
    const row = dbState.dispatchLog.find((d) => d.gateway_message_id === j.gateway_message_id);
    if (!row) {
      return {
        httpStatus: 404,
        body: { status: 'not_found', error: 'No matching dispatch record updated for gateway_message_id' },
        dbQueries: 1,
      };
    }
    row.delivery_status = j.ack_status;
    if (['delivered', 'read'].includes(j.ack_status) && !row.delivered_at) {
      row.delivered_at = new Date().toISOString();
    }
    if (j.ack_status === 'sent' && !row.sent_at) {
      row.sent_at = new Date().toISOString();
    }
    return {
      httpStatus: 200,
      body: {
        status: 'ack_recorded',
        dispatch_id: row.id,
        gateway_message_id: row.gateway_message_id,
        delivery_status: row.delivery_status,
      },
      dbQueries: 1,
    };
  };

  // A. Fail-closed dry-run & provider enforcement (0 HTTP calls across default dry-run, provider=dry_run, missing/unsupported provider, missing WAHA URL)
  const dbSafety = makeWf6Db();
  const singleValidInput = [
    makePdfItem({ test_id: 'SUN-WF6-01', ia_number: 'IA9901', student_name: 'Student A', pdfText: 'PDF_DATA_IA9901' }),
  ];

  // Default env (WHATSAPP_DRY_RUN unset -> defaults true)
  const rDefaultDry = runWf6Simulated({ inputs: singleValidInput, dbState: makeWf6Db(), env: {} });
  assert.strictEqual(rDefaultDry.wahaCalls.length, 0);
  assert.strictEqual(rDefaultDry.summary.dry_run, true);
  assert.strictEqual(rDefaultDry.summary.dry_run_count, 2);

  // WHATSAPP_DRY_RUN='false' but WHATSAPP_PROVIDER='dry_run'
  const rProvDry = runWf6Simulated({
    inputs: singleValidInput,
    dbState: dbSafety,
    env: { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'dry_run', WAHA_BASE_URL: 'http://waha:3000' },
  });
  assert.strictEqual(rProvDry.wahaCalls.length, 0);
  assert.strictEqual(rProvDry.summary.dry_run, true);
  assert.strictEqual(rProvDry.summary.dry_run_count, 2);

  // Missing or unsupported provider with WHATSAPP_DRY_RUN='false' -> LIVE_SEND_BLOCKED, 0 HTTP calls
  for (const envBadProv of [
    { WHATSAPP_DRY_RUN: 'false', WAHA_BASE_URL: 'http://waha:3000' },
    { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'twilio', WAHA_BASE_URL: 'http://waha:3000' },
    { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'waha', WAHA_BASE_URL: '' },
  ]) {
    const rBlk = runWf6Simulated({
      inputs: singleValidInput,
      dbState: makeWf6Db(),
      env: envBadProv,
    });
    assert.strictEqual(rBlk.wahaCalls.length, 0, 'Must never call WAHA HTTP when provider/URL invalid');
    assert.strictEqual(rBlk.summary.blocked, 2);
    assert.ok(rBlk.summary.outcomes.every((o) => o.outcome === 'LIVE_SEND_BLOCKED'));
    assert.ok(rBlk.summary.error);
  }

  // B. Multi-student + multi-recipient + binary preservation + 0-prefix phone normalization + partial contact + error isolation
  const dbLive = makeWf6Db();
  const multiInputs = [
    makePdfItem({ test_id: 'SUN-WF6-LIVE', ia_number: 'IA9901', student_name: 'Student A', pdfText: 'PDF::IA9901' }),
    makePdfItem({ test_id: 'SUN-WF6-LIVE', ia_number: 'IA9902', student_name: 'Student B', pdfText: 'PDF::IA9902' }),
    makePdfItem({ test_id: 'SUN-WF6-LIVE', ia_number: 'IA9903', student_name: 'BadPhone', pdfText: 'PDF::IA9903' }),
    makePdfItem({ test_id: 'SUN-WF6-LIVE', ia_number: 'IA9904', student_name: 'NoContact', pdfText: 'PDF::IA9904' }),
  ];

  // 1st run: IA9901 parent fails WAHA (error includes secret + phone -> must redact), IA9901 student & IA9902 parent succeed
  const resLive = runWf6Simulated({
    inputs: multiInputs,
    dbState: dbLive,
    env: { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'waha', WAHA_BASE_URL: 'http://waha:3000/' },
    wahaHandler: (li) => {
      if (li.json.ia_number === 'IA9901' && li.json.recipient_role === 'parent') {
        throw new Error('WAHA timeout postgres://pg:supersecret@db/p2 for +919000000101');
      }
      return { id: `msg_${li.json.ia_number}_${li.json.recipient_role}` };
    },
  });

  // Assert exact PDF binaries & recipients reached WAHA without cross-student contamination
  assert.strictEqual(resLive.wahaCalls.length, 3); // IA9901 parent, IA9901 student, IA9902 parent
  const call9901Student = resLive.wahaCalls.find(
    (c) => c.meta.ia_number === 'IA9901' && c.meta.role === 'student'
  );
  const call9902Parent = resLive.wahaCalls.find(
    (c) => c.meta.ia_number === 'IA9902' && c.meta.role === 'parent'
  );
  assert.strictEqual(call9901Student.chatId, '919000000102@c.us'); // 09000000102 normalized!
  assert.strictEqual(call9901Student.file.filename, 'SUN-WF6-LIVE_IA9901_scorecard.pdf');
  assert.strictEqual(Buffer.from(call9901Student.file.data, 'base64').toString('utf8'), 'PDF::IA9901');
  assert.strictEqual(call9902Parent.chatId, '919000000103@c.us');
  assert.strictEqual(call9902Parent.file.filename, 'SUN-WF6-LIVE_IA9902_scorecard.pdf');
  assert.strictEqual(Buffer.from(call9902Parent.file.data, 'base64').toString('utf8'), 'PDF::IA9902');

  // Verify DB persistence: sent vs failed + retry_count + redacted last_error
  const d9901Parent = dbLive.dispatchLog.find((d) => d.ia_number === 'IA9901' && d.recipient_role === 'parent');
  const d9901Student = dbLive.dispatchLog.find((d) => d.ia_number === 'IA9901' && d.recipient_role === 'student');
  const d9902Parent = dbLive.dispatchLog.find((d) => d.ia_number === 'IA9902' && d.recipient_role === 'parent');
  assert.strictEqual(d9901Parent.delivery_status, 'failed');
  assert.strictEqual(d9901Parent.retry_count, 1);
  assert.strictEqual(d9901Parent.sent_at, null);
  assert.strictEqual(d9901Parent.gateway_message_id, null);
  assert.ok(d9901Parent.last_error.includes('[REDACTED_DB_URL]'));
  assert.ok(!d9901Parent.last_error.includes('supersecret'));
  assert.ok(!d9901Parent.last_error.includes('9000000101'));
  assert.strictEqual(d9901Student.delivery_status, 'sent');
  assert.strictEqual(d9901Student.gateway_message_id, 'msg_IA9901_student');
  assert.ok(d9901Student.sent_at);
  assert.strictEqual(d9902Parent.delivery_status, 'sent');
  assert.strictEqual(d9902Parent.gateway_message_id, 'msg_IA9902_parent');

  // Structured outcomes for invalid phones & missing contacts
  assert.strictEqual(resLive.summary.sent, 2);
  assert.ok(resLive.summary.outcomes.some((o) => o.ia_number === 'IA9903' && o.outcome === 'INVALID_OR_MISSING_PHONE'));
  assert.ok(resLive.summary.outcomes.some((o) => o.ia_number === 'IA9904' && o.outcome === 'MISSING_CONTACTS'));
  assert.ok(resLive.summary.outcomes.some((o) => o.ia_number === 'IA9902' && o.recipient_role === 'student' && o.outcome === 'NO_PHONE_SKIPPED'));

  // C. Partial-conflict & duplicate idempotency: IA9901 duplicated (0 live calls), IA9902 already has parent reserved
  // plus add IA9902 student phone so only the newly reserved recipient sends without mis-pairing!
  dbLive.contacts.find((c) => c.ia_number === 'IA9902').student_phone = '9000000104';
  const resPartialConflict = runWf6Simulated({
    inputs: [
      makePdfItem({ test_id: 'SUN-WF6-LIVE', ia_number: 'IA9901', student_name: 'Student A', pdfText: 'PDF::IA9901' }),
      makePdfItem({ test_id: 'SUN-WF6-LIVE', ia_number: 'IA9902', student_name: 'Student B', pdfText: 'PDF::IA9902' }),
    ],
    dbState: dbLive,
    env: { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'waha', WAHA_BASE_URL: 'http://waha:3000' },
    wahaHandler: (li) => ({ id: `msg_${li.json.ia_number}_${li.json.recipient_role}` }),
  });
  assert.strictEqual(resPartialConflict.wahaCalls.length, 1, 'Only newly reserved IA9902 student sends');
  assert.strictEqual(resPartialConflict.wahaCalls[0].chatId, '919000000104@c.us');
  assert.strictEqual(Buffer.from(resPartialConflict.wahaCalls[0].file.data, 'base64').toString('utf8'), 'PDF::IA9902');
  assert.strictEqual(resPartialConflict.summary.duplicate_skipped, 3);
  assert.strictEqual(resPartialConflict.summary.sent, 1);

  // D. /whatsapp-status ACK webhook security, validation, matched vs 404
  assert.strictEqual(
    runWf6AckWebhook({
      headers: {},
      body: { gateway_message_id: 'msg_IA9902_parent', ack_status: 'delivered' },
      dbState: dbLive,
    }).httpStatus,
    401
  );
  assert.strictEqual(
    runWf6AckWebhook({
      headers: { 'x-webhook-secret': 'ack-secret' },
      body: { gateway_message_id: 'msg_IA9902_parent', ack_status: 'delivered' },
      env: { PHASE2_WEBHOOK_SECRET: '' },
      dbState: dbLive,
    }).httpStatus,
    401
  );
  assert.strictEqual(
    runWf6AckWebhook({
      headers: { 'x-webhook-secret': 'wrong' },
      body: { gateway_message_id: 'msg_IA9902_parent', ack_status: 'delivered' },
      dbState: dbLive,
    }).httpStatus,
    401
  );

  // Invalid payloads -> 400 (0 DB queries)
  for (const badAck of [
    null,
    [],
    { ack_status: 'delivered' },
    { gateway_message_id: '   ', ack_status: 'delivered' },
    { gateway_message_id: 'msg_IA9902_parent', ack_status: 'queued' },
    { gateway_message_id: 'msg_IA9902_parent', ack_status: 'dry_run' },
  ]) {
    const res400 = runWf6AckWebhook({
      headers: { 'x-webhook-secret': 'ack-secret' },
      body: badAck,
      dbState: dbLive,
    });
    assert.strictEqual(res400.httpStatus, 400);
    assert.strictEqual(res400.body.status, 'validation_error');
    assert.strictEqual(res400.dbQueries, 0);
  }

  // Unknown gateway_message_id -> 404 (not 200 ack_recorded)
  const res404 = runWf6AckWebhook({
    headers: { 'x-webhook-secret': 'ack-secret' },
    body: { gateway_message_id: 'msg_UNKNOWN_999', ack_status: 'delivered' },
    dbState: dbLive,
  });
  assert.strictEqual(res404.httpStatus, 404);
  assert.strictEqual(res404.body.status, 'not_found');

  // Valid ACK -> 200 & updates delivered_at / delivery_status
  const res200 = runWf6AckWebhook({
    headers: { 'X-Webhook-Secret': 'ack-secret' },
    body: { gateway_message_id: 'msg_IA9902_parent', ack_status: 'delivered' },
    dbState: dbLive,
  });
  assert.strictEqual(res200.httpStatus, 200);
  assert.strictEqual(res200.body.status, 'ack_recorded');
  assert.strictEqual(d9902Parent.delivery_status, 'delivered');
  assert.ok(d9902Parent.delivered_at);
});

// WF7 Re-test & Remedial Management (Validation, Policy Threshold, Idempotent Action CTE, Parent/Faculty Contacts, Safe WAHA Adapter, Action Flags, WF4/WF8 Integration)
runTest('WF7 re-test and remedial management enforces eligibility rules, idempotency, real parent/faculty contacts, fail-closed WhatsApp safety, per-recipient isolation, and structured WF4 outcomes', () => {
  const wf7Raw = fs.readFileSync(path.join(ROOT, 'workflows', 'wf7_retest_and_remedial_management.json'), 'utf8');
  const parseStrictJsonNoDups = (rawText) => {
    let pos = 0;
    const skipWs = () => {
      while (pos < rawText.length && /[\s]/.test(rawText[pos])) pos += 1;
    };
    const parseStr = () => {
      const start = pos;
      pos += 1;
      while (pos < rawText.length) {
        const ch = rawText[pos];
        if (ch === '\\') {
          pos += rawText[pos + 1] === 'u' ? 6 : 2;
          continue;
        }
        if (ch === '"') {
          pos += 1;
          return JSON.parse(rawText.slice(start, pos));
        }
        pos += 1;
      }
      throw new Error('Unterminated JSON string');
    };
    const parseVal = () => {
      skipWs();
      const ch = rawText[pos];
      if (ch === '"') return parseStr();
      if (ch === '{') {
        pos += 1;
        const obj = {};
        const seen = new Set();
        skipWs();
        if (rawText[pos] === '}') {
          pos += 1;
          return obj;
        }
        while (pos < rawText.length) {
          skipWs();
          const key = parseStr();
          if (seen.has(key)) throw new Error(`Duplicate JSON key: "${key}"`);
          seen.add(key);
          skipWs();
          if (rawText[pos] !== ':') throw new Error(`Expected ':' after "${key}"`);
          pos += 1;
          obj[key] = parseVal();
          skipWs();
          if (rawText[pos] === '}') {
            pos += 1;
            return obj;
          }
          if (rawText[pos] !== ',') throw new Error(`Expected ',' or '}' after "${key}"`);
          pos += 1;
        }
        throw new Error('Unterminated JSON object');
      }
      if (ch === '[') {
        pos += 1;
        const arr = [];
        skipWs();
        if (rawText[pos] === ']') {
          pos += 1;
          return arr;
        }
        while (pos < rawText.length) {
          arr.push(parseVal());
          skipWs();
          if (rawText[pos] === ']') {
            pos += 1;
            return arr;
          }
          if (rawText[pos] !== ',') throw new Error('Expected "," or "]" in array');
          pos += 1;
        }
        throw new Error('Unterminated JSON array');
      }
      const m = /^(?:true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(rawText.slice(pos));
      if (!m) throw new Error(`Malformed JSON near "${rawText.slice(pos, pos + 20)}"`);
      pos += m[0].length;
      return JSON.parse(m[0]);
    };
    const out = parseVal();
    skipWs();
    if (pos !== rawText.length) throw new Error('Trailing characters after JSON root');
    return out;
  };

  // Verify strict JSON validator rejects malformed JSON and duplicate keys, and accepts saved WF7 file
  assert.throws(() => parseStrictJsonNoDups('{"bad": [1, 2}'), /Expected|Malformed/);
  assert.throws(() => parseStrictJsonNoDups('{"a": 1, "a": 2}'), /Duplicate JSON key: "a"/);
  const wf7 = parseStrictJsonNoDups(wf7Raw);
  const byId = Object.fromEntries(wf7.nodes.map((n) => [n.id, n]));

  // Static checks
  assert.strictEqual(wf7.settings.errorWorkflow, 'WF8_ERROR_HANDLING_MONITORING');
  assert.ok(!wf7Raw.includes('******0000'), 'WF7 must not hardcode fake phone ******0000');
  assert.strictEqual(new Set(wf7.nodes.map((n) => n.id)).size, wf7.nodes.length);
  assert.strictEqual(new Set(wf7.nodes.map((n) => n.name)).size, wf7.nodes.length);
  const nodeNameSet = new Set(wf7.nodes.map((n) => n.name));
  for (const n of wf7.nodes) {
    assert.ok(Array.isArray(n.position) && n.position.length === 2, `Invalid position on ${n.id}`);
  }

  // 1. Verify actual saved WF7 connections, branches & IF conditions
  const expectedConnections = {
    'Execute Workflow Trigger': [['Fetch Authoritative Exam Policy']],
    'Fetch Authoritative Exam Policy': [['Validate Student Eligibility & Safety Config']],
    'Validate Student Eligibility & Safety Config': [['Has Eligible Remedial/Retest Records?']],
    'Has Eligible Remedial/Retest Records?': [
      ['Expand Eligible Action Items'],
      ['Summarize WF7 Outcomes'],
    ],
    'Expand Eligible Action Items': [['Create Idempotent Remedial/Retest Record']],
    'Create Idempotent Remedial/Retest Record': [['Prepare Parent & Faculty Notifications']],
    'Prepare Parent & Faculty Notifications': [['Any Notifications to Reserve?']],
    'Any Notifications to Reserve?': [
      ['Expand Notification Reservations'],
      ['Summarize WF7 Outcomes'],
    ],
    'Expand Notification Reservations': [['Reserve Idempotent Remedial Alert']],
    'Reserve Idempotent Remedial Alert': [['Filter Newly Reserved Notifications']],
    'Filter Newly Reserved Notifications': [['Live Send Enabled (Not Dry Run)?']],
    'Live Send Enabled (Not Dry Run)?': [
      ['Expand Live Notifications'],
      ['Summarize WF7 Outcomes'],
    ],
    'Expand Live Notifications': [['WhatsApp Adapter Send Remedial Alert']],
    'WhatsApp Adapter Send Remedial Alert': [['Pair Remedial Delivery Result']],
    'Pair Remedial Delivery Result': [['Record Remedial Delivery & Action Flags']],
    'Record Remedial Delivery & Action Flags': [['Summarize WF7 Outcomes']],
  };
  assert.deepStrictEqual(
    Object.keys(wf7.connections).sort(),
    Object.keys(expectedConnections).sort(),
    'WF7 connection sources must match expected workflow topology exactly'
  );
  for (const [src, expectedBranches] of Object.entries(expectedConnections)) {
    assert.ok(nodeNameSet.has(src), `Connection source missing from nodes: ${src}`);
    const connObj = wf7.connections[src];
    assert.deepStrictEqual(Object.keys(connObj), ['main'], `Connection ${src} must contain only main`);
    const actualBranches = connObj.main.map((branch) =>
      branch.map((edge) => {
        assert.ok(nodeNameSet.has(edge.node), `Connection target missing from nodes: ${edge.node}`);
        assert.strictEqual(edge.type, 'main');
        assert.strictEqual(edge.index, 0);
        return edge.node;
      })
    );
    assert.deepStrictEqual(actualBranches, expectedBranches, `Branch mismatch on ${src}`);
  }
  assert.strictEqual(wf7.connections['Summarize WF7 Outcomes'], undefined, 'Summarize WF7 Outcomes must be terminal');
  assert.strictEqual(byId['wf7-flag-if'].parameters.conditions.conditions[0].leftValue, '={{ $json.has_eligible }}');
  assert.strictEqual(byId['wf7-has-reserve-if'].parameters.conditions.conditions[0].leftValue, '={{ $json.has_reserve }}');
  assert.strictEqual(byId['wf7-live-if'].parameters.conditions.conditions[0].leftValue, '={{ $json.has_live_sends }}');

  const extractSqlPlaceholders = (sql) => {
    const nums = [...new Set((sql.match(/\$\d+/g) || []).map((t) => Number(t.slice(1))))].sort((a, b) => a - b);
    return nums;
  };
  const extractN8nArrayBindings = (expr) => {
    assert.ok(typeof expr === 'string' && expr.startsWith('={{ [') && expr.endsWith('] }}'), `Expected n8n array expression, got ${expr}`);
    return expr.slice(5, -4).split(',').map((s) => s.trim());
  };

  // 2. Verify actual Postgres queryReplacement bindings match SQL $1..$N placeholders verbatim (safe static checks)
  assert.strictEqual(byId['wf7-load-policy'].executeOnce, true);
  assert.ok(byId['wf7-load-policy'].parameters.query.includes("config_key = 'exam_policy'"));
  assert.deepStrictEqual(extractSqlPlaceholders(byId['wf7-load-policy'].parameters.query), []);

  // wf7-insert-action: $1..$9
  assert.deepStrictEqual(
    extractSqlPlaceholders(byId['wf7-insert-action'].parameters.query),
    [1, 2, 3, 4, 5, 6, 7, 8, 9],
    'wf7-insert-action SQL must bind $1..$9'
  );
  assert.strictEqual(
    byId['wf7-insert-action'].parameters.options.queryReplacement,
    '={{ [$json.exam_result_id, $json.test_id, $json.ia_number, $json.remedial_flag, $json.subject_name || null, $json._input_index, $json.is_absent, $json.percentage, $json.policy_threshold] }}'
  );
  assert.deepStrictEqual(
    extractN8nArrayBindings(byId['wf7-insert-action'].parameters.options.queryReplacement),
    [
      '$json.exam_result_id',
      '$json.test_id',
      '$json.ia_number',
      '$json.remedial_flag',
      '$json.subject_name || null',
      '$json._input_index',
      '$json.is_absent',
      '$json.percentage',
      '$json.policy_threshold',
    ]
  );

  // wf7-log-notify: $1..$8
  assert.deepStrictEqual(
    extractSqlPlaceholders(byId['wf7-log-notify'].parameters.query),
    [1, 2, 3, 4, 5, 6, 7, 8],
    'wf7-log-notify SQL must bind $1..$8'
  );
  assert.strictEqual(
    byId['wf7-log-notify'].parameters.options.queryReplacement,
    "={{ [$json.idempotency_key, $json.ia_number, $json.recipient_role, $json.recipient_masked, $json.message_type, $json.gateway_provider, $json.dry_run ? 'dry_run' : 'pending', $json.action_id] }}"
  );
  assert.deepStrictEqual(
    extractN8nArrayBindings(byId['wf7-log-notify'].parameters.options.queryReplacement),
    [
      '$json.idempotency_key',
      '$json.ia_number',
      '$json.recipient_role',
      '$json.recipient_masked',
      '$json.message_type',
      '$json.gateway_provider',
      "$json.dry_run ? 'dry_run' : 'pending'",
      '$json.action_id',
    ]
  );

  // wf7-record-delivery: $1..$5
  assert.deepStrictEqual(
    extractSqlPlaceholders(byId['wf7-record-delivery'].parameters.query),
    [1, 2, 3, 4, 5],
    'wf7-record-delivery SQL must bind $1..$5'
  );
  assert.strictEqual(
    byId['wf7-record-delivery'].parameters.options.queryReplacement,
    '={{ [$json.dispatch_id, $json.gateway_message_id, $json.sanitized_error, $json.action_id, $json.recipient_role] }}'
  );
  assert.deepStrictEqual(
    extractN8nArrayBindings(byId['wf7-record-delivery'].parameters.options.queryReplacement),
    [
      '$json.dispatch_id',
      '$json.gateway_message_id',
      '$json.sanitized_error',
      '$json.action_id',
      '$json.recipient_role',
    ]
  );

  // 3. Verify actual saved wf7-waha-send URL, headers and body expressions (safe static checks)
  const wahaNodeParams = byId['wf7-waha-send'].parameters;
  assert.strictEqual(wahaNodeParams.method, 'POST');
  assert.strictEqual(wahaNodeParams.sendHeaders, true);
  assert.strictEqual(wahaNodeParams.sendBody, true);
  assert.strictEqual(wahaNodeParams.specifyBody, 'json');
  assert.strictEqual(
    wahaNodeParams.url,
    "={{ String($env.WAHA_BASE_URL || '').replace(/\\/+$/, '') + '/api/sendText' }}"
  );
  assert.strictEqual(wahaNodeParams.headerParameters.parameters.length, 1);
  assert.strictEqual(wahaNodeParams.headerParameters.parameters[0].name, 'X-Api-Key');
  assert.strictEqual(wahaNodeParams.headerParameters.parameters[0].value, '={{ $env.WAHA_API_KEY }}');
  assert.strictEqual(
    wahaNodeParams.jsonBody,
    "={{ JSON.stringify({ session: $env.WAHA_SESSION || 'default', chatId: $json.recipient_e164.replace('+','') + '@c.us', text: $json.message_text }) }}"
  );

  assert.ok(byId['wf7-insert-action'].parameters.query.includes('ON CONFLICT (exam_result_id, action_type) DO NOTHING'));
  assert.ok(byId['wf7-insert-action'].parameters.query.includes('EXAM_PERCENTAGE_MISMATCH'));
  assert.ok(byId['wf7-insert-action'].parameters.query.includes('EXAM_ABSENCE_MISMATCH'));
  assert.ok(byId['wf7-insert-action'].parameters.query.includes('phase2_student_contacts'));
  assert.ok(byId['wf7-insert-action'].parameters.query.includes('FROM (SELECT 1) AS driver'));
  assert.ok(!byId['wf7-insert-action'].parameters.query.includes('scheduled_date ='), 'WF7 must never fabricate scheduled_date');
  assert.strictEqual(byId['wf7-waha-send'].continueOnFail, true);
  assert.strictEqual(byId['wf7-waha-send'].retryOnFail, true);
  assert.strictEqual(byId['wf7-record-delivery'].continueOnFail, true);
  assert.strictEqual(byId['wf7-record-delivery'].alwaysOutputData, true);
  assert.ok(byId['wf7-record-delivery'].parameters.query.includes('UPDATE phase2_remedial_actions'));
  assert.ok(byId['wf7-record-delivery'].parameters.query.includes('parent_notified'));
  assert.ok(byId['wf7-record-delivery'].parameters.query.includes('faculty_notified'));

  const compileNodeFn = (nodeId) =>
    new Function('$input', '$env', '$', `'use strict';\n${byId[nodeId].parameters.jsCode}`);

  const makeWf7Db = ({ rawExamPolicy = { remedial_threshold_pct: 50 }, policyConfigured = true } = {}) => ({
    policyConfigured,
    rawExamPolicy,
    subjects: [
      { subject_id: 1, subject_name: 'Physics' },
      { subject_id: 2, subject_name: 'Mathematics' },
    ],
    faculty: [
      { faculty_id: 'FAC-PHY-1', name: 'Prof. Sharma', phone: '09876543210', subject_id: 1 },
      { faculty_id: 'FAC-MTH-BAD', name: 'Prof. BadPhone', phone: '999', subject_id: 2 },
    ],
    contacts: [
      { ia_number: 'IA9501', parent_phone: '+91 90000-00201', student_phone: '+919000000202' },
      { ia_number: 'IA9502', parent_phone: '9000000203', student_phone: null },
      { ia_number: 'IA9503', parent_phone: '12345', student_phone: null }, // invalid phone
      // IA9504 absent -> intentionally missing from phase2_student_contacts
    ],
    examResults: [
      { id: 7001, test_id: 'SUN-WF7-01', ia_number: 'IA9501', student_name: 'Absent A', subject_name: 'Physics', is_absent: true, percentage: null },
      { id: 7002, test_id: 'SUN-WF7-01', ia_number: 'IA9502', student_name: 'Zero Score B', subject_name: 'Physics', is_absent: false, percentage: 0 },
      { id: 7003, test_id: 'SUN-WF7-01', ia_number: 'IA9503', student_name: 'Bad Parent C', subject_name: 'Physics', is_absent: true, percentage: null },
      { id: 7004, test_id: 'SUN-WF7-01', ia_number: 'IA9504', student_name: 'No Contact D', subject_name: 'Physics', is_absent: true, percentage: null },
      { id: 7005, test_id: 'SUN-WF7-01', ia_number: 'IA9505', student_name: 'Math Bad Fac E', subject_name: 'Mathematics', is_absent: false, percentage: 30 },
      { id: 7006, test_id: 'SUN-WF7-01', ia_number: 'IA9506', student_name: 'Mid Score F', subject_name: 'Physics', is_absent: false, percentage: 55 },
    ],
    remedialActions: [],
    dispatchLog: [],
  });

  const runWf7Simulated = ({
    inputs,
    dbState,
    env = { WHATSAPP_DRY_RUN: 'true', WHATSAPP_PROVIDER: 'dry_run' },
    wahaHandler = () => {
      throw new Error('Unexpected live WAHA HTTP call in dry-run/blocked test');
    },
    forcePolicyDbError = false,
  }) => {
    const state = {
      'Execute Workflow Trigger': inputs.map((r) => ({ json: r })),
      'Fetch Authoritative Exam Policy': [],
      'Validate Student Eligibility & Safety Config': [],
      'Expand Eligible Action Items': [],
      'Create Idempotent Remedial/Retest Record': [],
      'Prepare Parent & Faculty Notifications': [],
      'Expand Notification Reservations': [],
      'Reserve Idempotent Remedial Alert': [],
      'Filter Newly Reserved Notifications': [],
      'Expand Live Notifications': [],
      'Pair Remedial Delivery Result': [],
      'Record Remedial Delivery & Action Flags': [],
    };
    const makeDollar = () => (name) => {
      const list = state[name] || [];
      return {
        first: () => list[0],
        all: () => list,
      };
    };

    const wahaCalls = [];

    // 1. Policy lookup
    if (forcePolicyDbError) {
      throw new Error('WF8: Postgres unavailable reading phase2_config');
    }
    const policyRows = [
      {
        json: {
          policy_configured: dbState.policyConfigured,
          raw_exam_policy: dbState.policyConfigured ? dbState.rawExamPolicy : null,
        },
      },
    ];
    state['Fetch Authoritative Exam Policy'] = policyRows;

    // 2. Validate eligibility + safety
    const valOut = compileNodeFn('wf7-validate-inputs')(
      { first: () => policyRows[0], all: () => policyRows },
      env,
      makeDollar()
    );
    state['Validate Student Eligibility & Safety Config'] = valOut;

    if (valOut[0].json.has_eligible) {
      // 3. Expand eligible items
      const expElig = compileNodeFn('wf7-expand-eligible')(
        { all: () => valOut },
        env,
        makeDollar()
      );
      state['Expand Eligible Action Items'] = expElig;

      // 4. Writable CTE upsert action + DB consistency comparison + contacts lookup ($1..$9 mapping verified statically above)
      const dbActionOut = expElig.map((item) => {
        const j = item.json;
        const pExamResultId = j.exam_result_id;
        const pTestId = j.test_id;
        const pIaNumber = j.ia_number;
        const pActionType = j.remedial_flag;
        const pSubjectName = j.subject_name || null;
        const pInputIndex = j._input_index;
        const pIsAbsent = j.is_absent;
        const pPercentage = j.percentage;
        const pThreshold = j.policy_threshold;
        const matches = dbState.examResults.filter((er) =>
          pExamResultId !== null
            ? er.id === pExamResultId
            : er.test_id.trim() === pTestId.trim() && er.ia_number.trim().toUpperCase() === pIaNumber
        );
        let consistencyError = null;
        const er = matches.length === 1 ? matches[0] : null;
        if (matches.length === 0) consistencyError = 'EXAM_RESULT_NOT_FOUND';
        else if (matches.length > 1) consistencyError = 'AMBIGUOUS_EXAM_RESULT';
        else if (er.test_id.trim() !== pTestId.trim() || er.ia_number.trim().toUpperCase() !== pIaNumber) {
          consistencyError = 'EXAM_IDENTITY_MISMATCH';
        } else if (er.is_absent !== pIsAbsent) {
          consistencyError = 'EXAM_ABSENCE_MISMATCH';
        } else if (pIsAbsent === true && (er.percentage !== null || pActionType !== 'RETEST_REQUIRED')) {
          consistencyError = 'EXAM_ABSENT_STATE_INCONSISTENT';
        } else if (
          pIsAbsent === false &&
          (er.percentage === null || pPercentage === null || Math.abs(er.percentage - pPercentage) > 0.01)
        ) {
          consistencyError = 'EXAM_PERCENTAGE_MISMATCH';
        } else if (pActionType === 'REMEDIAL_CLASS' && (pIsAbsent === true || er.percentage >= pThreshold)) {
          consistencyError = 'EXAM_THRESHOLD_MISMATCH';
        }

        if (consistencyError) {
          return {
            json: {
              exam_result_resolved: false,
              consistency_error: consistencyError,
              exam_match_count: matches.length,
              exam_result_id: er ? er.id : null,
              test_id: pTestId,
              ia_number: pIaNumber,
              action_type: pActionType,
              subject_name: pSubjectName || (er ? er.subject_name : null) || null,
              created_new: false,
              action_id: null,
              input_index: pInputIndex,
            },
          };
        }

        const subjName = (pSubjectName && pSubjectName.trim()) || er.subject_name;
        const subj = dbState.subjects.find((s) => s.subject_name.trim().toLowerCase() === subjName.trim().toLowerCase());
        const fac = subj
          ? dbState.faculty
            .filter((f) => f.subject_id === subj.subject_id)
            .sort((a, b) => a.faculty_id.localeCompare(b.faculty_id))[0] || null
          : null;
        const contact = dbState.contacts.find((c) => c.ia_number.trim().toUpperCase() === pIaNumber);

        let existing = dbState.remedialActions.find(
          (ra) => ra.exam_result_id === er.id && ra.action_type === pActionType
        );
        let createdNew = false;
        if (!existing) {
          existing = {
            id: dbState.remedialActions.length + 1,
            exam_result_id: er.id,
            ia_number: pIaNumber,
            action_type: pActionType,
            subject_name: subjName,
            assigned_faculty_id: fac ? fac.faculty_id : null,
            faculty_notified: false,
            parent_notified: false,
            scheduled_date: null,
            scheduled_slot: null,
            status: 'Pending',
          };
          dbState.remedialActions.push(existing);
          createdNew = true;
        }
        return {
          json: {
            exam_result_resolved: true,
            consistency_error: null,
            exam_match_count: 1,
            exam_result_id: er.id,
            student_name: er.student_name,
            db_is_absent: er.is_absent,
            db_percentage: er.percentage,
            test_id: pTestId,
            ia_number: pIaNumber,
            action_type: pActionType,
            subject_name: existing.subject_name,
            created_new: createdNew,
            action_id: existing.id,
            assigned_faculty_id: existing.assigned_faculty_id,
            faculty_notified: existing.faculty_notified,
            parent_notified: existing.parent_notified,
            scheduled_date: existing.scheduled_date,
            scheduled_slot: existing.scheduled_slot,
            action_status: existing.status,
            faculty_name: fac ? fac.name : null,
            faculty_phone: fac ? fac.phone : null,
            contact_found: Boolean(contact),
            parent_phone: contact ? contact.parent_phone : null,
            input_index: pInputIndex,
          },
        };
      });
      state['Create Idempotent Remedial/Retest Record'] = dbActionOut;

      // 5. Prepare notifications
      const prepOut = compileNodeFn('wf7-prepare-notifications')(
        { all: () => dbActionOut },
        env,
        makeDollar()
      );
      state['Prepare Parent & Faculty Notifications'] = prepOut;

      if (prepOut[0].json.has_reserve) {
        const expRes = compileNodeFn('wf7-expand-reserve')(
          { all: () => prepOut },
          env,
          makeDollar()
        );
        state['Expand Notification Reservations'] = expRes;

        // 6. Reserve dispatch ($1..$8 mapping verified statically above)
        const resOut = expRes.map((ri) => {
          const j = ri.json;
          const pIdempotencyKey = j.idempotency_key;
          const pIaNumber = j.ia_number;
          const pRecipientRole = j.recipient_role;
          const pRecipientMasked = j.recipient_masked;
          const pMessageType = j.message_type;
          const pGatewayProvider = j.gateway_provider;
          const pDeliveryStatus = j.dry_run ? 'dry_run' : 'pending';
          const pActionId = j.action_id;
          const existing = dbState.dispatchLog.find((d) => d.idempotency_key === pIdempotencyKey);
          if (existing) {
            return {
              json: {
                reserved_new: false,
                dispatch_id: existing.id,
                delivery_status: existing.delivery_status,
                idempotency_key: pIdempotencyKey,
                action_id: pActionId,
              },
            };
          }
          const newRow = {
            id: dbState.dispatchLog.length + 1,
            idempotency_key: pIdempotencyKey,
            workflow_name: 'WF7',
            ia_number: pIaNumber,
            recipient_role: pRecipientRole,
            recipient_phone_masked: pRecipientMasked,
            message_type: pMessageType,
            gateway_provider: pGatewayProvider,
            gateway_message_id: null,
            delivery_status: pDeliveryStatus,
            retry_count: 0,
            last_error: null,
            sent_at: null,
          };
          dbState.dispatchLog.push(newRow);
          return {
            json: {
              reserved_new: true,
              dispatch_id: newRow.id,
              delivery_status: newRow.delivery_status,
              idempotency_key: pIdempotencyKey,
              action_id: pActionId,
            },
          };
        });
        state['Reserve Idempotent Remedial Alert'] = resOut;

        // 7. Filter newly reserved
        const filtOut = compileNodeFn('wf7-filter-reserved')(
          { all: () => resOut },
          env,
          makeDollar()
        );
        state['Filter Newly Reserved Notifications'] = filtOut;

        if (filtOut[0].json.has_live_sends) {
          const expLive = compileNodeFn('wf7-expand-live')(
            { all: () => filtOut },
            env,
            makeDollar()
          );
          state['Expand Live Notifications'] = expLive;

          // 8. WAHA HTTP (URL, header & jsonBody expressions verified statically above)
          const wahaOut = expLive.map((li, idx) => {
            const payload = {
              url: String(env.WAHA_BASE_URL || '').replace(/\/+$/, '') + '/api/sendText',
              headers: { 'X-Api-Key': env.WAHA_API_KEY },
              session: env.WAHA_SESSION || 'default',
              chatId: li.json.recipient_e164.replace('+', '') + '@c.us',
              text: li.json.message_text,
              meta: {
                ia_number: li.json.ia_number,
                test_id: li.json.test_id,
                action_type: li.json.action_type,
                role: li.json.recipient_role,
              },
            };
            wahaCalls.push(payload);
            try {
              return { json: wahaHandler(li, payload, idx), pairedItem: { item: idx } };
            } catch (err) {
              return { json: { error: { message: err.message } }, pairedItem: { item: idx } };
            }
          });

          // 9. Pair delivery result
          const pairDel = compileNodeFn('wf7-pair-delivery')(
            { all: () => wahaOut },
            env,
            makeDollar()
          );
          state['Pair Remedial Delivery Result'] = pairDel;

          // 10. Record dispatch & action notification flags atomically ($1..$5 mapping verified statically above)
          const recDel = pairDel.map((p) => {
            const pDispatchId = p.json.dispatch_id;
            const pGatewayMsgId = p.json.gateway_message_id;
            const pSanitizedError = p.json.sanitized_error;
            const pActionId = p.json.action_id;
            const pRecipientRole = p.json.recipient_role;
            const dRow = dbState.dispatchLog.find((d) => d.id === pDispatchId);
            const aRow = dbState.remedialActions.find((a) => a.id === pActionId);
            if (pSanitizedError === null) {
              dRow.delivery_status = 'sent';
              dRow.gateway_message_id = pGatewayMsgId;
              dRow.sent_at = new Date().toISOString();
              dRow.last_error = null;
              if (pRecipientRole === 'parent') aRow.parent_notified = true;
              if (pRecipientRole === 'faculty') aRow.faculty_notified = true;
            } else {
              dRow.delivery_status = 'failed';
              dRow.retry_count += 1;
              dRow.last_error = pSanitizedError;
            }
            return {
              json: {
                dispatch_id: dRow.id,
                delivery_status: dRow.delivery_status,
                gateway_message_id: dRow.gateway_message_id,
                retry_count: dRow.retry_count,
                sent_at: dRow.sent_at,
                last_error: dRow.last_error,
                action_id: aRow.id,
                parent_notified: aRow.parent_notified,
                faculty_notified: aRow.faculty_notified,
              },
            };
          });
          state['Record Remedial Delivery & Action Flags'] = recDel;
        }
      }
    }

    const summaryOut = compileNodeFn('wf7-summary')(
      { all: () => [] },
      env,
      makeDollar()
    );
    return {
      summary: summaryOut[0].json,
      wahaCalls,
    };
  };

  // A. Invalid, null, missing, unknown attendance, missing marks/percentage, and contradictory records -> VALIDATION_ERROR
  const dbBad = makeWf7Db();
  const resVal = runWf7Simulated({
    inputs: [
      { test_id: 'SUN-WF7-01', ia_number: 'IA9501', is_absent: true, remedial_flag: null },
      { test_id: 'SUN-WF7-01', ia_number: 'IA9501', is_absent: true, remedial_flag: 'UNKNOWN_FLAG' },
      { test_id: 'SUN-WF7-01', ia_number: 'IA9501', remedial_flag: 'RETEST_REQUIRED' }, // missing is_absent (must NOT infer absence!)
      { test_id: 'SUN-WF7-01', ia_number: 'IA9501', marks_obtained: null, remedial_flag: 'RETEST_REQUIRED' }, // missing marks + unknown is_absent
      { test_id: 'SUN-WF7-01', ia_number: 'IA9501', is_absent: 'maybe', remedial_flag: 'RETEST_REQUIRED' }, // unknown attendance status
      { test_id: 'SUN-WF7-01', ia_number: 'IA9502', is_absent: false, marks_obtained: null, percentage: 0, remedial_flag: 'REMEDIAL_CLASS' }, // missing marks
      { test_id: 'SUN-WF7-01', ia_number: 'IA9502', is_absent: false, marks_obtained: 20, max_marks: 100, remedial_flag: 'REMEDIAL_CLASS' }, // missing percentage
      { test_id: 'SUN-WF7-01', ia_number: 'IA9502', marks_obtained: 0, max_marks: 100, percentage: 0, is_absent: false, remedial_flag: 'RETEST_REQUIRED' }, // zero score is present
      { test_id: 'SUN-WF7-01', ia_number: 'IA9501', is_absent: true, remedial_flag: 'REMEDIAL_CLASS' },
      { test_id: 'SUN-WF7-01', ia_number: 'IA9506', marks_obtained: 55, max_marks: 100, percentage: 55, is_absent: false, remedial_flag: 'REMEDIAL_CLASS' }, // 55 >= 50
      { test_id: 'SUN-WF7-01', ia_number: 'IA9501', is_absent: true, remedial_flag: 'NONE' },
      { test_id: 'SUN-WF7-01', ia_number: 'IA9502', marks_obtained: 0, max_marks: 100, percentage: 0, is_absent: false, remedial_flag: 'NONE' },
      { test_id: 'SUN-WF7-01', ia_number: 'IA9999', is_absent: true, remedial_flag: 'RETEST_REQUIRED' }, // unresolvable exam_result_id
    ],
    dbState: dbBad,
  });
  assert.strictEqual(resVal.wahaCalls.length, 0);
  assert.strictEqual(resVal.summary.outcomes.length, 13);
  assert.ok(resVal.summary.outcomes.every((o) => o.outcome === 'VALIDATION_ERROR' && Boolean(o.error)));
  assert.strictEqual(dbBad.remedialActions.length, 0);

  // A2. Inconsistent persisted phase2_exam_results checks (wrong exam_result_id identity, is_absent mismatch, percentage mismatch, ambiguous match)
  const dbMismatch = makeWf7Db();
  // Add ambiguous duplicate row for negative test
  dbMismatch.examResults.push({
    id: 7999,
    test_id: 'SUN-WF7-AMB',
    ia_number: 'IA9501',
    student_name: 'Dup A',
    subject_name: 'Physics',
    is_absent: true,
    percentage: null,
  });
  dbMismatch.examResults.push({
    id: 8000,
    test_id: 'SUN-WF7-AMB',
    ia_number: 'IA9501',
    student_name: 'Dup A2',
    subject_name: 'Physics',
    is_absent: true,
    percentage: null,
  });
  const resDbMismatch = runWf7Simulated({
    inputs: [
      { id: 7002, test_id: 'SUN-WF7-01', ia_number: 'IA9501', is_absent: true, remedial_flag: 'RETEST_REQUIRED' }, // id 7002 belongs to IA9502!
      { test_id: 'SUN-WF7-01', ia_number: 'IA9501', is_absent: false, marks_obtained: 10, max_marks: 100, percentage: 10, remedial_flag: 'REMEDIAL_CLASS' }, // DB says IA9501 is_absent=true!
      { test_id: 'SUN-WF7-01', ia_number: 'IA9502', is_absent: false, marks_obtained: 25, max_marks: 100, percentage: 25, remedial_flag: 'REMEDIAL_CLASS' }, // DB says IA9502 percentage=0!
      { test_id: 'SUN-WF7-AMB', ia_number: 'IA9501', is_absent: true, remedial_flag: 'RETEST_REQUIRED' }, // ambiguous 2 rows!
    ],
    dbState: dbMismatch,
  });
  assert.strictEqual(resDbMismatch.wahaCalls.length, 0);
  assert.strictEqual(dbMismatch.remedialActions.length, 0, 'No action may be created on inconsistent/ambiguous DB exam result');
  assert.ok(resDbMismatch.summary.outcomes[0].error.includes('EXAM_IDENTITY_MISMATCH'));
  assert.ok(resDbMismatch.summary.outcomes[1].error.includes('EXAM_ABSENCE_MISMATCH'));
  assert.ok(resDbMismatch.summary.outcomes[2].error.includes('EXAM_PERCENTAGE_MISMATCH'));
  assert.ok(resDbMismatch.summary.outcomes[3].error.includes('AMBIGUOUS_EXAM_RESULT'));

  // A3. Invalid stored exam_policy must return POLICY_CONFIGURATION_ERROR (never silently replace with 50!),
  // while genuinely absent exam_policy row falls back safely to approved default 50
  for (const invalidPolicy of [
    {},
    { remedial_threshold_pct: null },
    { remedial_threshold_pct: 'invalid' },
    { remedial_threshold_pct: 0 },
    { remedial_threshold_pct: -10 },
    { remedial_threshold_pct: 120 },
  ]) {
    const dbBadPol = makeWf7Db({ policyConfigured: true, rawExamPolicy: invalidPolicy });
    const resBadPol = runWf7Simulated({
      inputs: [{ id: 7001, test_id: 'SUN-WF7-01', ia_number: 'IA9501', is_absent: true, remedial_flag: 'RETEST_REQUIRED' }],
      dbState: dbBadPol,
    });
    assert.strictEqual(resBadPol.wahaCalls.length, 0);
    assert.strictEqual(dbBadPol.remedialActions.length, 0);
    assert.strictEqual(resBadPol.summary.status, 'failed');
    assert.ok(resBadPol.summary.policy_error);
    assert.strictEqual(resBadPol.summary.outcomes[0].outcome, 'POLICY_CONFIGURATION_ERROR');
  }
  const dbMissingPol = makeWf7Db({ policyConfigured: false });
  const resMissingPol = runWf7Simulated({
    inputs: [{ id: 7001, test_id: 'SUN-WF7-01', ia_number: 'IA9501', is_absent: true, remedial_flag: 'RETEST_REQUIRED' }],
    dbState: dbMissingPol,
  });
  assert.strictEqual(resMissingPol.summary.policy_configured, false);
  assert.strictEqual(resMissingPol.summary.policy_fallback_used, true);
  assert.strictEqual(resMissingPol.summary.policy_threshold, 50);
  assert.strictEqual(resMissingPol.summary.dry_run_count, 1);

  // B. Configured exam_policy.remedial_threshold_pct (e.g., 60%) overrides default 50% and NONE passes above threshold
  const dbPolicy60 = makeWf7Db({ rawExamPolicy: { remedial_threshold_pct: 60 } });
  const resPol60 = runWf7Simulated({
    inputs: [
      { test_id: 'SUN-WF7-01', ia_number: 'IA9506', marks_obtained: 55, max_marks: 100, percentage: 55, is_absent: false, remedial_flag: 'REMEDIAL_CLASS' }, // valid when threshold=60
      { test_id: 'SUN-WF7-01', ia_number: 'IA9502', marks_obtained: 75, max_marks: 100, percentage: 75, is_absent: false, remedial_flag: 'NONE' },
    ],
    dbState: dbPolicy60,
  });
  assert.strictEqual(resPol60.summary.policy_threshold, 60);
  assert.strictEqual(resPol60.summary.dry_run_count, 1);
  assert.strictEqual(resPol60.summary.skipped_none, 1);
  assert.strictEqual(dbPolicy60.remedialActions.length, 1);
  assert.strictEqual(dbPolicy60.remedialActions[0].exam_result_id, 7006); // resolved without id passed!
  assert.strictEqual(dbPolicy60.remedialActions[0].faculty_notified, false); // never marked notified on dry-run!

  // C. Fail-closed dry-run / unsupported provider / missing WAHA URL never call live WAHA HTTP & never set notified=true
  for (const unsafeEnv of [
    {},
    { WHATSAPP_DRY_RUN: 'true', WHATSAPP_PROVIDER: 'waha', WAHA_BASE_URL: 'http://waha:3000' },
    { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'dry_run', WAHA_BASE_URL: 'http://waha:3000' },
    { WHATSAPP_DRY_RUN: 'false', WAHA_BASE_URL: 'http://waha:3000' },
    { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'evolution', WAHA_BASE_URL: 'http://waha:3000' },
    { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'waha', WAHA_BASE_URL: '' },
  ]) {
    const dbSafe = makeWf7Db();
    const rSafe = runWf7Simulated({
      inputs: [{ id: 7001, test_id: 'SUN-WF7-01', ia_number: 'IA9501', is_absent: true, remedial_flag: 'RETEST_REQUIRED' }],
      dbState: dbSafe,
      env: unsafeEnv,
    });
    assert.strictEqual(rSafe.wahaCalls.length, 0);
    assert.strictEqual(dbSafe.remedialActions[0].parent_notified, false);
    assert.strictEqual(dbSafe.remedialActions[0].faculty_notified, false);
  }

  // C2. Dry-run-to-live transition: prior dry_run audit row is preserved untouched AND never blocks future authorized live dispatch
  const dbDryToLive = makeWf7Db();
  const rDry1 = runWf7Simulated({
    inputs: [{ id: 7001, test_id: 'SUN-WF7-01', ia_number: 'IA9501', is_absent: true, remedial_flag: 'RETEST_REQUIRED' }],
    dbState: dbDryToLive,
    env: { WHATSAPP_DRY_RUN: 'true', WHATSAPP_PROVIDER: 'dry_run' },
  });
  assert.strictEqual(rDry1.wahaCalls.length, 0);
  assert.strictEqual(rDry1.summary.dry_run_count, 1);
  assert.strictEqual(dbDryToLive.dispatchLog.length, 1);
  assert.strictEqual(dbDryToLive.dispatchLog[0].delivery_status, 'dry_run');
  assert.ok(dbDryToLive.dispatchLog[0].idempotency_key.endsWith(':DRY_RUN'));

  // Re-running in dry_run stays idempotent
  const rDry2 = runWf7Simulated({
    inputs: [{ id: 7001, test_id: 'SUN-WF7-01', ia_number: 'IA9501', is_absent: true, remedial_flag: 'RETEST_REQUIRED' }],
    dbState: dbDryToLive,
    env: { WHATSAPP_DRY_RUN: 'true', WHATSAPP_PROVIDER: 'dry_run' },
  });
  assert.strictEqual(rDry2.summary.duplicate_skipped, 1);
  assert.strictEqual(dbDryToLive.dispatchLog.length, 1);

  // Subsequent explicitly authorized live run preserves old dry_run row AND sends live!
  const rLiveAfterDry = runWf7Simulated({
    inputs: [{ id: 7001, test_id: 'SUN-WF7-01', ia_number: 'IA9501', is_absent: true, remedial_flag: 'RETEST_REQUIRED' }],
    dbState: dbDryToLive,
    env: { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'waha', WAHA_BASE_URL: 'http://waha:3000' },
    wahaHandler: () => ({ id: 'waha_live_after_dry_1' }),
  });
  assert.strictEqual(rLiveAfterDry.wahaCalls.length, 1);
  assert.strictEqual(rLiveAfterDry.summary.sent, 1);
  assert.strictEqual(dbDryToLive.dispatchLog.length, 2, 'Old dry_run row must remain intact alongside new live row');
  assert.strictEqual(dbDryToLive.dispatchLog[0].delivery_status, 'dry_run');
  assert.strictEqual(dbDryToLive.dispatchLog[1].delivery_status, 'sent');
  assert.strictEqual(dbDryToLive.remedialActions[0].parent_notified, true);

  // D. Multi-student live batch:
  // - IA9501 (RETEST_REQUIRED, missing exam_result_id resolved via (test_id, ia_number)) -> parent notified, parent_notified=true
  // - IA9502 (REMEDIAL_CLASS, zero score 0/100) -> faculty WAHA call fails with secret/phone -> redacted error, retry_count=1, faculty_notified=false (isolated!)
  // - IA9503 (RETEST_REQUIRED, invalid phone) -> INVALID_OR_MISSING_PHONE
  // - IA9504 (RETEST_REQUIRED, missing phase2_student_contacts) -> MISSING_CONTACTS
  // - IA9505 (REMEDIAL_CLASS, faculty phone invalid) -> INVALID_OR_MISSING_PHONE
  const dbLive = makeWf7Db();
  const resLive = runWf7Simulated({
    inputs: [
      { test_id: 'SUN-WF7-01', ia_number: 'IA9501', is_absent: true, remedial_flag: 'RETEST_REQUIRED' },
      { id: 7002, test_id: 'SUN-WF7-01', ia_number: 'IA9502', marks_obtained: 0, max_marks: 100, percentage: 0, is_absent: false, remedial_flag: 'REMEDIAL_CLASS' },
      { id: 7003, test_id: 'SUN-WF7-01', ia_number: 'IA9503', is_absent: true, remedial_flag: 'RETEST_REQUIRED' },
      { id: 7004, test_id: 'SUN-WF7-01', ia_number: 'IA9504', is_absent: true, remedial_flag: 'RETEST_REQUIRED' },
      { id: 7005, test_id: 'SUN-WF7-01', ia_number: 'IA9505', marks_obtained: 30, max_marks: 100, percentage: 30, is_absent: false, remedial_flag: 'REMEDIAL_CLASS' },
    ],
    dbState: dbLive,
    env: { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'waha', WAHA_BASE_URL: 'http://waha:3000/' },
    wahaHandler: (li) => {
      if (li.json.ia_number === 'IA9502') {
        throw new Error('WAHA error postgres://pg:secret7@db/p2 for +919876543210');
      }
      return { id: `waha_wf7_${li.json.ia_number}` };
    },
  });

  assert.strictEqual(resLive.wahaCalls.length, 2);
  assert.strictEqual(resLive.wahaCalls[0].chatId, '919000000201@c.us');
  assert.strictEqual(resLive.wahaCalls[1].chatId, '919876543210@c.us');

  const a9501 = dbLive.remedialActions.find((a) => a.ia_number === 'IA9501');
  const a9502 = dbLive.remedialActions.find((a) => a.ia_number === 'IA9502');
  assert.strictEqual(a9501.parent_notified, true);
  assert.strictEqual(a9501.faculty_notified, false);
  assert.strictEqual(a9501.scheduled_date, null);
  assert.strictEqual(a9502.faculty_notified, false);
  assert.strictEqual(a9502.parent_notified, false);

  const d9502 = dbLive.dispatchLog.find((d) => d.ia_number === 'IA9502');
  assert.strictEqual(d9502.delivery_status, 'failed');
  assert.strictEqual(d9502.retry_count, 1);
  assert.ok(d9502.last_error.includes('[REDACTED_DB_URL]'));
  assert.ok(!d9502.last_error.includes('secret7'));
  assert.ok(!d9502.last_error.includes('9876543210'));

  const outByIa = Object.fromEntries(resLive.summary.outcomes.map((o) => [o.ia_number, o]));
  assert.strictEqual(outByIa.IA9501.outcome, 'SENT');
  assert.strictEqual(outByIa.IA9501.parent_notified, true);
  assert.strictEqual(outByIa.IA9502.outcome, 'GATEWAY_FAILED');
  assert.strictEqual(outByIa.IA9502.faculty_notified, false);
  assert.strictEqual(outByIa.IA9503.outcome, 'INVALID_OR_MISSING_PHONE');
  assert.strictEqual(outByIa.IA9504.outcome, 'MISSING_CONTACTS');
  assert.strictEqual(outByIa.IA9505.outcome, 'INVALID_OR_MISSING_PHONE');
  assert.strictEqual(resLive.summary.status, 'completed_with_failures');
  assert.ok(resLive.summary.error);

  // E. Duplicate / mixed batch idempotency: IA9501 skipped without overwriting action_id or resending;
  // new below-threshold IA9506 (under threshold=60) inserts and dispatches cleanly!
  dbLive.rawExamPolicy = { remedial_threshold_pct: 60 };
  const resMixedDup = runWf7Simulated({
    inputs: [
      { id: 7001, test_id: 'SUN-WF7-01', ia_number: 'IA9501', is_absent: true, remedial_flag: 'RETEST_REQUIRED' },
      { id: 7006, test_id: 'SUN-WF7-01', ia_number: 'IA9506', marks_obtained: 55, max_marks: 100, percentage: 55, is_absent: false, remedial_flag: 'REMEDIAL_CLASS' },
    ],
    dbState: dbLive,
    env: { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'waha', WAHA_BASE_URL: 'http://waha:3000' },
    wahaHandler: (li) => ({ id: `waha_wf7_${li.json.ia_number}` }),
  });
  assert.strictEqual(resMixedDup.wahaCalls.length, 1);
  assert.strictEqual(resMixedDup.summary.duplicate_skipped, 1);
  assert.strictEqual(resMixedDup.summary.sent, 1);
  assert.strictEqual(resMixedDup.summary.error, undefined);
  const dupOut = resMixedDup.summary.outcomes.find((o) => o.ia_number === 'IA9501');
  assert.strictEqual(dupOut.outcome, 'DUPLICATE_SKIPPED');
  assert.strictEqual(dupOut.created_new, false);
  assert.strictEqual(dupOut.action_id, a9501.id);
  assert.strictEqual(dupOut.parent_notified, true);
  const newOut = resMixedDup.summary.outcomes.find((o) => o.ia_number === 'IA9506');
  assert.strictEqual(newOut.outcome, 'SENT');
  assert.strictEqual(newOut.faculty_notified, true);

  // F. Genuine DB execution failure routes cleanly to WF8
  assert.throws(
    () =>
      runWf7Simulated({
        inputs: [{ id: 7001, test_id: 'SUN-WF7-01', ia_number: 'IA9501', is_absent: true, remedial_flag: 'RETEST_REQUIRED' }],
        dbState: dbLive,
        forcePolicyDbError: true,
      }),
    /WF8/
  );
});

// Stage 1 Regressions: IF v2.2 condition schemas, WF8 & core sanitization, and Post-Import Binding docs
runTest('All 33 IF nodes across WF1-WF7 use n8n IfV2 (typeVersion 2.2) parameter schema without legacy conditions.boolean', () => {
  const wfFiles = [
    'wf1_attendance_submission.json',
    'wf2_absentee_whatsapp_notifications.json',
    'wf3_low_attendance_monitoring.json',
    'wf4_sunday_exam_marks_processing.json',
    'wf5_pdf_scorecard_generation.json',
    'wf6_whatsapp_scorecard_dispatch.json',
    'wf7_retest_and_remedial_management.json',
  ];
  const seenConditionIds = new Set();
  let totalIfNodes = 0;

  for (const file of wfFiles) {
    const raw = fs.readFileSync(path.join(ROOT, 'workflows', file), 'utf8');
    const wf = parseStrictJsonNoDups(raw, file);
    for (const node of wf.nodes || []) {
      if (node.type !== 'n8n-nodes-base.if') continue;
      totalIfNodes += 1;
      assert.strictEqual(node.typeVersion, 2.2, `${file}:${node.id} must have typeVersion 2.2`);
      const params = node.parameters || {};
      assert.deepStrictEqual(params.options, {}, `${file}:${node.id} missing top-level options: {}`);
      const condRoot = params.conditions || {};
      assert.strictEqual(condRoot.boolean, undefined, `${file}:${node.id} must not retain legacy conditions.boolean`);
      assert.strictEqual(condRoot.combinator, 'and', `${file}:${node.id} combinator must be 'and'`);
      assert.deepStrictEqual(
        condRoot.options,
        { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 2 },
        `${file}:${node.id} invalid v2.2 conditions.options`
      );
      assert.ok(Array.isArray(condRoot.conditions) && condRoot.conditions.length === 1, `${file}:${node.id} must have 1 v2 condition`);
      const rule = condRoot.conditions[0];
      assert.ok(rule.id && !seenConditionIds.has(rule.id), `${file}:${node.id} condition id missing or duplicate`);
      seenConditionIds.add(rule.id);
      assert.ok(typeof rule.leftValue === 'string' && rule.leftValue.startsWith('={{ ') && rule.leftValue.endsWith(' }}'), `${file}:${node.id} invalid leftValue expression`);
      assert.strictEqual(rule.rightValue, '', `${file}:${node.id} rightValue must be empty string for boolean singleValue`);
      assert.deepStrictEqual(
        rule.operator,
        { type: 'boolean', operation: 'true', singleValue: true },
        `${file}:${node.id} invalid boolean operator`
      );
    }
  }
  assert.strictEqual(totalIfNodes, 33, 'Expected 33 IF nodes across WF1-WF7');
});

runTest('phase2_core.sanitizeTextAndContext redacts quoted/hyphenated secrets & Bearer/Basic auth while preserving ISO dates and IDs', () => {
  const payload = {
    message:
      'HTTP 401 {"x-api-key":"waha-live-key-999","X-Webhook-Secret":"hook-secret-888","Authorization":"Basic dXNlcjpwYXNz"} & Bearer jwt.token.sig postgres://u:pw@host:5432/db x-api-key=qs_key123&student=IA9001 date=2026-12-06 att=20261206-10-CBSE-REG-MATHEMATICS-S1-IA9001 alt=20261206-10_CBSE_REG-MATHEMATICS-S1-IA9001 test=SUN-MATH-10CBSE-20261206 exec=1234567890 ts=1765012345678 phone=+919876543210 jid=919000000001@c.us fmt=90000-00003',
    headers: {
      'x-api-key': 'header-api-key',
      'X-Webhook-Secret': 'header-hook-secret',
      authorization: 'Basic dXNlcjpwYXNz',
    },
    exam_date: '2026-12-06',
    attendance_id: '20261206-10-CBSE-REG-MATHEMATICS-S1-IA9001',
    test_id: 'SUN-MATH-10CBSE-20261206',
    execution_id: '1234567890',
    parent_phone: '09000000004',
  };

  const clean = core.sanitizeTextAndContext(payload);
  const serialized = JSON.stringify(clean);

  assert.ok(!serialized.includes('waha-live-key-999'));
  assert.ok(!serialized.includes('hook-secret-888'));
  assert.ok(!serialized.includes('dXNlcjpwYXNz'));
  assert.ok(!serialized.includes('jwt.token.sig'));
  assert.ok(!serialized.includes('qs_key123'));
  assert.ok(!serialized.includes('header-api-key'));
  assert.ok(!serialized.includes('header-hook-secret'));
  assert.ok(!serialized.includes('u:pw@host'));
  assert.ok(!serialized.includes('9876543210'));
  assert.ok(!serialized.includes('919000000001'));
  assert.ok(!serialized.includes('90000-00003'));
  assert.ok(!serialized.includes('09000000004'));

  assert.strictEqual(clean.headers['x-api-key'], '[REDACTED]');
  assert.strictEqual(clean.headers['X-Webhook-Secret'], '[REDACTED]');
  assert.strictEqual(clean.headers.authorization, '[REDACTED]');
  assert.strictEqual(clean.parent_phone, '******0004');

  // ISO dates, attendance IDs, test IDs, and numeric IDs must NOT be corrupted
  assert.strictEqual(clean.exam_date, '2026-12-06');
  assert.strictEqual(clean.attendance_id, '20261206-10-CBSE-REG-MATHEMATICS-S1-IA9001');
  assert.strictEqual(clean.test_id, 'SUN-MATH-10CBSE-20261206');
  assert.strictEqual(clean.execution_id, '1234567890');
  assert.ok(clean.message.includes('date=2026-12-06'));
  assert.ok(clean.message.includes('att=20261206-10-CBSE-REG-MATHEMATICS-S1-IA9001'));
  assert.ok(clean.message.includes('alt=20261206-10_CBSE_REG-MATHEMATICS-S1-IA9001'));
  assert.ok(clean.message.includes('test=SUN-MATH-10CBSE-20261206'));
  assert.ok(clean.message.includes('exec=1234567890'));
  assert.ok(clean.message.includes('ts=1765012345678'));
  assert.ok(clean.message.includes('phone=******3210'));
  assert.ok(clean.message.includes('jid=******0001@c.us'));
  assert.ok(clean.message.includes('fmt=******0003'));
});

runTest('WF8 wf8-sanitize Code node redacts quoted/hyphenated secrets & Bearer/Basic tokens while preserving dates and IDs', () => {
  const raw = fs.readFileSync(path.join(ROOT, 'workflows', 'wf8_error_handling_monitoring.json'), 'utf8');
  const wf8 = parseStrictJsonNoDups(raw, 'wf8_error_handling_monitoring.json');
  const sanitizeNode = (wf8.nodes || []).find((n) => n.id === 'wf8-sanitize');
  assert.ok(sanitizeNode && sanitizeNode.parameters && sanitizeNode.parameters.jsCode, 'Missing wf8-sanitize node');

  const runWf8Sanitize = new Function(
    '$input',
    sanitizeNode.parameters.jsCode
  );
  const inputEvent = {
    workflow: { id: 'wf8-test-caller', name: 'Phase 2 - WF4 Sunday Exam Marks Processing' },
    execution: {
      id: '1122334455',
      lastNodeExecuted: 'WhatsApp Adapter Send PDF',
      url: 'https://waha.local/api/sendFile?x-api-key=url-secret-123&session=default',
      mode: 'webhook',
      error: {
        message:
          'Request failed on 2026-12-06 for 20261206-10-CBSE-REG-MATHEMATICS-S1-IA9001 (test SUN-MATH-10CBSE-20261206, id=4567890123): {"x-api-key":"waha-key-1","X-Webhook-Secret":"wh-sec-2","Authorization":"Basic dXNlcjpwYXNz"} Authorization: Bearer secret.jwt.tok phone=+91 90000-00003',
        description:
          '{"headers":{"x-api-key":"desc-key","x-webhook-secret":"desc-hook","authorization":"Bearer desc.bearer"},"parent_phone":"+919876543210","exam_date":"2026-12-06","ts":"2026-12-06T10:30:05+05:30"}',
      },
    },
  };

  const out = runWf8Sanitize({ first: () => ({ json: inputEvent }) });
  assert.strictEqual(out.length, 1);
  const res = out[0].json;
  const serialized = JSON.stringify(res);

  assert.ok(!serialized.includes('url-secret-123'));
  assert.ok(!serialized.includes('waha-key-1'));
  assert.ok(!serialized.includes('wh-sec-2'));
  assert.ok(!serialized.includes('dXNlcjpwYXNz'));
  assert.ok(!serialized.includes('secret.jwt.tok'));
  assert.ok(!serialized.includes('desc-key'));
  assert.ok(!serialized.includes('desc-hook'));
  assert.ok(!serialized.includes('desc.bearer'));
  assert.ok(!serialized.includes('90000-00003'));
  assert.ok(!serialized.includes('9876543210'));

  assert.strictEqual(res.execution_id, '1122334455');
  assert.ok(res.error_message.includes('2026-12-06'));
  assert.ok(res.error_message.includes('20261206-10-CBSE-REG-MATHEMATICS-S1-IA9001'));
  assert.ok(res.error_message.includes('SUN-MATH-10CBSE-20261206'));
  assert.ok(res.error_message.includes('id=4567890123'));
  assert.ok(res.error_message.includes('******0003'));
  assert.ok(res.error_message.includes('Basic [REDACTED_TOKEN]'));
  assert.ok(res.error_message.includes('Bearer [REDACTED_TOKEN]'));
  assert.ok(res.sanitized_context.url.includes('x-api-key=[REDACTED]&session=default'));
  assert.ok(res.sanitized_context.details.includes('"exam_date":"2026-12-06"'));
  assert.ok(res.sanitized_context.details.includes('******3210'));
});

runTest('Post-import binding runbook documents WF1-WF7 Execute Workflow, WF8 errorWorkflow, Postgres, and Google Sheets bindings', () => {
  const docPath = path.join(ROOT, 'docs', 'POST_IMPORT_BINDING.md');
  assert.ok(fs.existsSync(docPath), 'docs/POST_IMPORT_BINDING.md must exist');
  const doc = fs.readFileSync(docPath, 'utf8');
  for (const requiredToken of [
    'POSTGRES_PHASE2_CREDENTIAL',
    'GOOGLE_SHEETS_CREDENTIAL',
    'WF8_ERROR_HANDLING_MONITORING',
    'wf1-call-wf2',
    'wf1-call-wf3',
    'wf4-call-wf5',
    'wf4-call-wf7',
    'wf5-call-wf6',
    'intellekt-testing',
  ]) {
    assert.ok(doc.includes(requiredToken), `POST_IMPORT_BINDING.md missing ${requiredToken}`);
  }
});

(async () => {
  for (const t of asyncTests) {
    try {
      await t.fn();
      passed += 1;
      console.log(`PASS: ${t.name}`);
    } catch (err) {
      failed += 1;
      console.error(`FAIL: ${t.name}\n  -> ${err.message}`);
    }
  }
  console.log(`\nSummary: ${passed} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
})();
, 'require', `'use strict';\n${source}`);
    // Offline simulator uses a synchronous binary helper double; production n8n code remains unchanged.
    const simulated = source.replace(
      "await this.helpers.getBinaryDataBuffer(i, 'scorecard_pdf')",
      "Buffer.from(gotenbergOut[i].binary.scorecard_pdf.data, 'base64')"
    );
    return new Function('$input', '$env', '

  const runWf5Simulated = ({
    inputs,
    dbExamRows = [],
    env = { SCORECARD_TEMPLATE_PATH: path.join(ROOT, 'templates', 'scorecard.html') },
    gotenbergHandler = (item, idx) => {
      const decodedHtml = Buffer.from(item.binary.index_html.data, 'base64').toString('utf8');
      const iaMatch = decodedHtml.match(/IA Number<\/div><div class="value">([^<]+)<\/div>/);
      const testMatch = decodedHtml.match(/Test ID:\s*([^<]+)<\/div>/);
      return {
        json: {}, // n8n httpRequest responseFormat='file' strips upstream JSON!
        binary: {
          scorecard_pdf: {
            data: Buffer.from(`PDF::${testMatch ? testMatch[1] : '?'}::${iaMatch ? iaMatch[1] : idx}`).toString('base64'),
            mimeType: 'application/pdf',
            fileName: 'scorecard_pdf.pdf',
          },
        },
        pairedItem: { item: idx },
      };
    },
    dbErrorFor = () => null,
    wf6Handler = (singleItem) => ({ dispatched: true, ia_number: singleItem.json.ia_number }),
  }) => {
    const state = {
      'Classify & Filter Eligible Students': [],
      'Render Branded Scorecard HTML': [],
      'Pair Gotenberg PDF with Student Metadata': [],
      'Check Gotenberg PDF Results': [],
      'Expand Verified PDFs': [],
      'Reattach PDF Binary & Verify DB Update': [],
      'Check Postgres Update Results': [],
      'Expand Ready Payloads for WF6': [],
      'Trigger WF6 Scorecard Dispatch': [],
    };
    const makeDollar = () => (name) => {
      const list = state[name] || [];
      return {
        first: () => list[0],
        all: () => list,
      };
    };

    const renderedHtmls = [];
    const gotenbergCalls = [];
    const dbUpdateCalls = [];
    const wf6Calls = [];

    // 1. wf5-classify
    const classifyOut = compileNodeFn('wf5-classify')(
      { all: () => inputs.map((r) => ({ json: r })) },
      env,
      makeDollar(),
      require
    );
    state['Classify & Filter Eligible Students'] = classifyOut;

    if (classifyOut[0].json.has_eligible) {
      // 2. wf5-render-html
      const renderOut = compileNodeFn('wf5-render-html')(
        { all: () => classifyOut },
        env,
        makeDollar(),
        require
      );
      state['Render Branded Scorecard HTML'] = renderOut;

      const allRenderedOk = renderOut.length > 0 && renderOut.every((i) => i.json._render_ok === true);
      if (allRenderedOk) {
        for (const rItem of renderOut) {
          renderedHtmls.push({
            ia_number: rItem.json.ia_number,
            test_id: rItem.json.test_id,
            html: Buffer.from(rItem.binary.index_html.data, 'base64').toString('utf8'),
          });
        }

        // 3. wf5-gotenberg (continueOnFail: true, HTTP Request strips json)
        const gotenbergOut = renderOut.map((item, idx) => {
          gotenbergCalls.push(item.json.ia_number);
          try {
            return gotenbergHandler(item, idx);
          } catch (err) {
            return { json: { error: { message: err.message } }, pairedItem: { item: idx } };
          }
        });

        // 4. wf5-pair-pdf
        const pairedOut = compileNodeFn('wf5-pair-pdf')(
          { all: () => gotenbergOut },
          env,
          makeDollar(),
          require
        );
        state['Pair Gotenberg PDF with Student Metadata'] = pairedOut;

        // 5. wf5-check-pdf-ok -> wf5-pdf-ok-if
        const checkPdf = compileNodeFn('wf5-check-pdf-ok')(
          { all: () => pairedOut },
          env,
          makeDollar(),
          require
        );
        state['Check Gotenberg PDF Results'] = checkPdf;

        if (checkPdf[0].json.has_pdf_ok) {
          // 6. wf5-expand-pdf-ok
          const expandPdf = compileNodeFn('wf5-expand-pdf-ok')(
            { all: () => checkPdf },
            env,
            makeDollar(),
            require
          );
          state['Expand Verified PDFs'] = expandPdf;

          // 7. wf5-mark-pdf (Postgres UPDATE ... RETURNING with CTE driver, strips binary!)
          const dbOut = expandPdf.map((item, idx) => {
            const testId = item.json.test_id;
            const ia = item.json.ia_number;
            dbUpdateCalls.push({ test_id: testId, ia_number: ia });
            const forcedErr = dbErrorFor(item.json);
            if (forcedErr) {
              return { json: { error: { message: forcedErr } }, pairedItem: { item: idx } };
            }
            const match = dbExamRows.find(
              (r) => r.test_id === testId && r.ia_number === ia && r.is_absent === false
            );
            if (!match) {
              return {
                json: { db_updated: false, db_id: null, test_id: testId, ia_number: ia, pdf_generated: false },
                pairedItem: { item: idx },
              };
            }
            match.pdf_generated = true;
            return {
              json: { db_updated: true, db_id: match.id, test_id: testId, ia_number: ia, pdf_generated: true },
              pairedItem: { item: idx },
            };
          });

          // 8. wf5-reattach-pdf
          const reattachOut = compileNodeFn('wf5-reattach-pdf')(
            { all: () => dbOut },
            env,
            makeDollar(),
            require
          );
          state['Reattach PDF Binary & Verify DB Update'] = reattachOut;

          // 9. wf5-check-db-ok -> wf5-db-ok-if
          const checkDb = compileNodeFn('wf5-check-db-ok')(
            { all: () => reattachOut },
            env,
            makeDollar(),
            require
          );
          state['Check Postgres Update Results'] = checkDb;

          if (checkDb[0].json.has_ready_for_wf6) {
            // 10. wf5-expand-for-wf6
            const expandWf6 = compileNodeFn('wf5-expand-for-wf6')(
              { all: () => checkDb },
              env,
              makeDollar(),
              require
            );
            state['Expand Ready Payloads for WF6'] = expandWf6;

            // 11. wf5-call-wf6 (mode: 'each', continueOnFail: true)
            const wf6Out = expandWf6.map((singleItem, idx) => {
              wf6Calls.push(singleItem);
              try {
                return { json: wf6Handler(singleItem, idx), pairedItem: { item: idx } };
              } catch (err) {
                return { json: { error: { message: err.message } }, pairedItem: { item: idx } };
              }
            });
            state['Trigger WF6 Scorecard Dispatch'] = wf6Out;
          }
        }
      }
    }

    // 12. wf5-final-outcomes (executes strictly once)
    const outcomes = compileNodeFn('wf5-final-outcomes')(
      { all: () => [] },
      env,
      makeDollar(),
      require
    ).map((i) => i.json);

    return {
      outcomes,
      renderedHtmls,
      gotenbergCalls,
      dbUpdateCalls,
      wf6Calls,
    };
  };

  // 1. Single student succeeds end-to-end with metadata & binary preserved into WF6
  const db1 = [
    { id: 101, test_id: 'SUN-WF5-01', ia_number: 'IA9801', is_absent: false, pdf_generated: false },
  ];
  const res1 = runWf5Simulated({
    inputs: [
      {
        test_id: 'SUN-WF5-01',
        exam_date: '2026-09-20',
        ia_number: 'IA9801',
        student_name: 'Ananya Rao',
        class_name: '10',
        normalized_board: 'State Board',
        subject_name: 'Physics',
        subject_topic: 'Optics',
        marks_obtained: 90,
        max_marks: 100,
        is_absent: false,
        percentage: 90,
        batch_rank: 1,
        batch_average: 78.5,
        remedial_flag: 'NONE',
        trend_last_3: [],
      },
    ],
    dbExamRows: db1,
  });
  assert.strictEqual(res1.gotenbergCalls.length, 1);
  assert.strictEqual(res1.dbUpdateCalls.length, 1);
  assert.strictEqual(db1[0].pdf_generated, true);
  assert.strictEqual(res1.wf6Calls.length, 1);
  assert.strictEqual(res1.wf6Calls[0].json.ia_number, 'IA9801');
  assert.strictEqual(res1.wf6Calls[0].json.pdf_generated, true);
  assert.strictEqual(res1.wf6Calls[0].binary.scorecard_pdf.fileName, 'SUN-WF5-01_IA9801_scorecard.pdf');
  assert.strictEqual(
    Buffer.from(res1.wf6Calls[0].binary.scorecard_pdf.data, 'base64').toString('utf8'),
    'PDF::SUN-WF5-01::IA9801'
  );
  assert.strictEqual(res1.outcomes.length, 1);
  assert.strictEqual(res1.outcomes[0].outcome, 'SENT_TO_WF6');
  assert.strictEqual(res1.outcomes[0].error, undefined);

  // 2. Multiple students + absent excluded + correct 1:1 student-to-PDF association
  const dbMulti = [
    { id: 201, test_id: 'SUN-WF5-02', ia_number: 'IA9801', is_absent: false, pdf_generated: false },
    { id: 202, test_id: 'SUN-WF5-02', ia_number: 'IA9802', is_absent: true, pdf_generated: false },
    { id: 203, test_id: 'SUN-WF5-02', ia_number: 'IA9803', is_absent: false, pdf_generated: false },
    { id: 204, test_id: 'SUN-WF5-02', ia_number: 'IA9804', is_absent: false, pdf_generated: false },
  ];
  const resMulti = runWf5Simulated({
    inputs: [
      { test_id: 'SUN-WF5-02', exam_date: '2026-09-27', ia_number: 'IA9801', student_name: 'Student One', class_name: '10', normalized_board: 'CBSE', subject_name: 'Math', marks_obtained: 85, max_marks: 100, is_absent: false, percentage: 85, batch_rank: 1, batch_average: 65, remedial_flag: 'NONE', trend_last_3: [] },
      { test_id: 'SUN-WF5-02', exam_date: '2026-09-27', ia_number: 'IA9802', student_name: 'Absent Two', class_name: '10', normalized_board: 'CBSE', subject_name: 'Math', marks_obtained: null, max_marks: 100, is_absent: true, percentage: null, batch_rank: null, batch_average: 65, remedial_flag: 'RETEST_REQUIRED', trend_last_3: [] },
      { test_id: 'SUN-WF5-02', exam_date: '2026-09-27', ia_number: 'IA9803', student_name: 'Student Three', class_name: '10', normalized_board: 'CBSE', subject_name: 'Math', marks_obtained: 40, max_marks: 100, is_absent: false, percentage: 40, batch_rank: 3, batch_average: 65, remedial_flag: 'REMEDIAL_CLASS', trend_last_3: [] },
      { test_id: 'SUN-WF5-02', exam_date: '2026-09-27', ia_number: 'IA9804', student_name: 'Student Four', class_name: '10', normalized_board: 'CBSE', subject_name: 'Math', marks_obtained: 70, max_marks: 100, is_absent: false, percentage: 70, batch_rank: 2, batch_average: 65, remedial_flag: 'NONE', trend_last_3: [] },
    ],
    dbExamRows: dbMulti,
  });
  assert.deepStrictEqual(resMulti.gotenbergCalls, ['IA9801', 'IA9803', 'IA9804']);
  assert.deepStrictEqual(
    resMulti.wf6Calls.map((c) => c.json.ia_number),
    ['IA9801', 'IA9803', 'IA9804'],
    'All 3 present students reach WF6 and absent student IA9802 is excluded'
  );
  assert.strictEqual(dbMulti.find((r) => r.ia_number === 'IA9802').pdf_generated, false);
  for (const call of resMulti.wf6Calls) {
    const decodedPdf = Buffer.from(call.binary.scorecard_pdf.data, 'base64').toString('utf8');
    assert.strictEqual(decodedPdf, `PDF::SUN-WF5-02::${call.json.ia_number}`);
    assert.strictEqual(call.binary.scorecard_pdf.fileName, `SUN-WF5-02_${call.json.ia_number}_scorecard.pdf`);
  }

  // 3. Gotenberg failure for one student does NOT drop remaining students or falsely mark Postgres/WF6
  const dbGotFail = [
    { id: 301, test_id: 'SUN-WF5-03', ia_number: 'IA9801', is_absent: false, pdf_generated: false },
    { id: 302, test_id: 'SUN-WF5-03', ia_number: 'IA9802', is_absent: false, pdf_generated: false },
    { id: 303, test_id: 'SUN-WF5-03', ia_number: 'IA9803', is_absent: false, pdf_generated: false },
  ];
  const resGotFail = runWf5Simulated({
    inputs: [
      { test_id: 'SUN-WF5-03', exam_date: '2026-10-04', ia_number: 'IA9801', student_name: 'A', class_name: '10', normalized_board: 'CBSE', subject_name: 'Sci', marks_obtained: 80, max_marks: 100, is_absent: false, percentage: 80, batch_rank: 1, batch_average: 70, remedial_flag: 'NONE', trend_last_3: [] },
      { test_id: 'SUN-WF5-03', exam_date: '2026-10-04', ia_number: 'IA9802', student_name: 'B', class_name: '10', normalized_board: 'CBSE', subject_name: 'Sci', marks_obtained: 60, max_marks: 100, is_absent: false, percentage: 60, batch_rank: 2, batch_average: 70, remedial_flag: 'NONE', trend_last_3: [] },
      { test_id: 'SUN-WF5-03', exam_date: '2026-10-04', ia_number: 'IA9803', student_name: 'C', class_name: '10', normalized_board: 'CBSE', subject_name: 'Sci', marks_obtained: 70, max_marks: 100, is_absent: false, percentage: 70, batch_rank: 3, batch_average: 70, remedial_flag: 'NONE', trend_last_3: [] },
    ],
    dbExamRows: dbGotFail,
    gotenbergHandler: (item, idx) => {
      const html = Buffer.from(item.binary.index_html.data, 'base64').toString('utf8');
      if (html.includes('IA9802')) {
        throw new Error('Gotenberg 502 Bad Gateway');
      }
      const ia = html.includes('IA9801') ? 'IA9801' : 'IA9803';
      return {
        json: {},
        binary: { scorecard_pdf: { data: Buffer.from(`PDF::SUN-WF5-03::${ia}`).toString('base64'), mimeType: 'application/pdf', fileName: 'out.pdf' } },
        pairedItem: { item: idx },
      };
    },
  });
  assert.deepStrictEqual(resGotFail.dbUpdateCalls.map((d) => d.ia_number), ['IA9801', 'IA9803']);
  assert.deepStrictEqual(resGotFail.wf6Calls.map((c) => c.json.ia_number), ['IA9801', 'IA9803']);
  assert.strictEqual(dbGotFail.find((r) => r.ia_number === 'IA9802').pdf_generated, false);
  const gotErrOut = resGotFail.outcomes.find((o) => o.ia_number === 'IA9802');
  assert.strictEqual(gotErrOut.outcome, 'GOTENBERG_FAILED');
  assert.strictEqual(gotErrOut.test_id, 'SUN-WF5-03');
  assert.strictEqual(gotErrOut.pdf_generated, false);
  assert.ok(gotErrOut.error.includes('Gotenberg 502'));

  // 4. DB zero matched rows + DB error both fail safely without dispatching WF6, while valid student succeeds
  const dbErrCases = [
    { id: 401, test_id: 'SUN-WF5-04', ia_number: 'IA9801', is_absent: false, pdf_generated: false },
    // IA9802 intentionally missing from DB (0 rows matched)
    { id: 403, test_id: 'SUN-WF5-04', ia_number: 'IA9803', is_absent: false, pdf_generated: false },
  ];
  const resDbFail = runWf5Simulated({
    inputs: [
      { test_id: 'SUN-WF5-04', exam_date: '2026-10-11', ia_number: 'IA9801', student_name: 'Ok', class_name: '10', normalized_board: 'ICSE', subject_name: 'Eng', marks_obtained: 88, max_marks: 100, is_absent: false, percentage: 88, batch_rank: 1, batch_average: 80, remedial_flag: 'NONE', trend_last_3: [] },
      { test_id: 'SUN-WF5-04', exam_date: '2026-10-11', ia_number: 'IA9802', student_name: 'ZeroRows', class_name: '10', normalized_board: 'ICSE', subject_name: 'Eng', marks_obtained: 72, max_marks: 100, is_absent: false, percentage: 72, batch_rank: 2, batch_average: 80, remedial_flag: 'NONE', trend_last_3: [] },
      { test_id: 'SUN-WF5-04', exam_date: '2026-10-11', ia_number: 'IA9803', student_name: 'DbErr', class_name: '10', normalized_board: 'ICSE', subject_name: 'Eng', marks_obtained: 66, max_marks: 100, is_absent: false, percentage: 66, batch_rank: 3, batch_average: 80, remedial_flag: 'NONE', trend_last_3: [] },
    ],
    dbExamRows: dbErrCases,
    dbErrorFor: (j) => (j.ia_number === 'IA9803' ? 'DB write failed postgres://admin:secret@db.internal/p2' : null),
  });
  assert.deepStrictEqual(resDbFail.wf6Calls.map((c) => c.json.ia_number), ['IA9801']);
  const byIaDb = Object.fromEntries(resDbFail.outcomes.map((o) => [o.ia_number, o]));
  assert.strictEqual(byIaDb.IA9801.outcome, 'SENT_TO_WF6');
  assert.strictEqual(byIaDb.IA9802.outcome, 'DB_UPDATE_FAILED');
  assert.strictEqual(byIaDb.IA9802.pdf_generated, false);
  assert.strictEqual(byIaDb.IA9803.outcome, 'DB_UPDATE_FAILED');
  assert.strictEqual(byIaDb.IA9803.pdf_generated, false);
  assert.ok(byIaDb.IA9803.error.includes('[REDACTED_DB_URL]'));
  assert.ok(!byIaDb.IA9803.error.includes('secret'));

  // 5. Filename sanitization + HTML $&, quotes, and special character safety
  const dbSafe = [
    { id: 501, test_id: 'SUN/2026:10\\../Test 1?', ia_number: 'IA 98/01', is_absent: false, pdf_generated: false },
  ];
  const resSafe = runWf5Simulated({
    inputs: [
      {
        test_id: 'SUN/2026:10\\../Test 1?',
        exam_date: '2026-10-18',
        ia_number: ' IA 98/01 ',
        student_name: 'O\'Brien "$& $1" <script>alert(1)</script>',
        class_name: '10',
        normalized_board: 'State Board',
        subject_name: 'Physics & Chemistry',
        subject_topic: 'Work $$ $` & Energy',
        marks_obtained: 91,
        max_marks: 100,
        is_absent: false,
        percentage: 91,
        batch_rank: 1,
        batch_average: 91,
        remedial_flag: 'NONE',
        trend_last_3: [
          { exam_date: '2026-10-11', test_id: 'T&$1', subject_topic: 'Laws <1>', marks_obtained: 45, max_marks: 50, percentage: 90 },
        ],
      },
    ],
    dbExamRows: dbSafe,
    gotenbergHandler: (item, idx) => ({
      json: {},
      binary: { scorecard_pdf: { data: Buffer.from('PDF::SAFE').toString('base64'), mimeType: 'application/pdf', fileName: 'ignored.pdf' } },
      pairedItem: { item: idx },
    }),
  });
  assert.strictEqual(resSafe.wf6Calls.length, 1);
  const safeName = resSafe.wf6Calls[0].json.pdf_filename;
  assert.strictEqual(safeName, 'SUN_2026_10_Test_1_IA_98_01_scorecard.pdf');
  assert.ok(!/[\/\\:?<>*"'\s]/.test(safeName), `Unsafe characters leaked into filename: ${safeName}`);
  assert.ok(!safeName.includes('..'), `Parent traversal leaked into filename: ${safeName}`);
  assert.strictEqual(resSafe.wf6Calls[0].binary.scorecard_pdf.fileName, safeName);

  const renderedSafeHtml = resSafe.renderedHtmls[0].html;
  assert.ok(!renderedSafeHtml.includes('<script>'));
  assert.ok(renderedSafeHtml.includes('O&#39;Brien &quot;$&amp; $1&quot; &lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(renderedSafeHtml.includes('Work $$ $` &amp; Energy'));
  assert.ok(!renderedSafeHtml.includes('{{STUDENT_NAME}}'));

  // 6. All-absent input triggers 0 Gotenberg / DB / WF6 calls cleanly
  const resAllAbs = runWf5Simulated({
    inputs: [
      { test_id: 'SUN-ABS', ia_number: 'IA9809', is_absent: true },
      { test_id: 'SUN-ABS', ia_number: 'IA9810', marks_obtained: 'A' },
    ],
    dbExamRows: [],
  });
  assert.strictEqual(resAllAbs.gotenbergCalls.length, 0);
  assert.strictEqual(resAllAbs.dbUpdateCalls.length, 0);
  assert.strictEqual(resAllAbs.wf6Calls.length, 0);
  assert.strictEqual(resAllAbs.outcomes.length, 2);
  assert.ok(resAllAbs.outcomes.every((o) => o.outcome === 'SKIPPED_ABSENT' && !o.error));

  // 7. Single WF6 dispatch failure isolates per-student failure without blocking sibling students
  const dbWf6Fail = [
    { id: 601, test_id: 'SUN-WF5-06', ia_number: 'IA9801', is_absent: false, pdf_generated: false },
    { id: 602, test_id: 'SUN-WF5-06', ia_number: 'IA9802', is_absent: false, pdf_generated: false },
  ];
  const resWf6Partial = runWf5Simulated({
    inputs: [
      { test_id: 'SUN-WF5-06', exam_date: '2026-10-25', ia_number: 'IA9801', student_name: 'S1', class_name: '10', normalized_board: 'CBSE', subject_name: 'Math', marks_obtained: 78, max_marks: 100, is_absent: false, percentage: 78, batch_rank: 2, batch_average: 84, remedial_flag: 'NONE', trend_last_3: [] },
      { test_id: 'SUN-WF5-06', exam_date: '2026-10-25', ia_number: 'IA9802', student_name: 'S2', class_name: '10', normalized_board: 'CBSE', subject_name: 'Math', marks_obtained: 90, max_marks: 100, is_absent: false, percentage: 90, batch_rank: 1, batch_average: 84, remedial_flag: 'NONE', trend_last_3: [] },
    ],
    dbExamRows: dbWf6Fail,
    wf6Handler: (singleItem) => {
      if (singleItem.json.ia_number === 'IA9801') {
        throw new Error('WF6 WAHA dispatch failed');
      }
      return { dispatched: true, ia_number: singleItem.json.ia_number };
    },
  });
  assert.strictEqual(resWf6Partial.wf6Calls.length, 2);
  const wf6ByIa = Object.fromEntries(resWf6Partial.outcomes.map((o) => [o.ia_number, o]));
  assert.strictEqual(wf6ByIa.IA9801.outcome, 'WF6_DISPATCH_FAILED');
  assert.strictEqual(wf6ByIa.IA9801.sent_to_wf6, false);
  assert.ok(wf6ByIa.IA9801.error.includes('WF6 WAHA dispatch failed'));
  assert.strictEqual(wf6ByIa.IA9802.outcome, 'SENT_TO_WF6');
  assert.strictEqual(wf6ByIa.IA9802.sent_to_wf6, true);
  assert.strictEqual(wf6ByIa.IA9802.error, undefined);
});

// WF6 WhatsApp Scorecard Dispatch & Authenticated /whatsapp-status ACK Webhook
runTest('WF6 WhatsApp scorecard dispatch preserves binaries, processes multi-student/multi-recipient batches, enforces fail-closed dry-run/provider rules, records delivery/retries, and secures ACK webhook', () => {
  const wf6Raw = fs.readFileSync(path.join(ROOT, 'workflows', 'wf6_whatsapp_scorecard_dispatch.json'), 'utf8');
  // Strict recursive JSON parse enforcing zero duplicate object keys
  (() => {
    let pos = 0;
    const skipWs = () => {
      while (pos < wf6Raw.length && /[\s]/.test(wf6Raw[pos])) pos += 1;
    };
    const parseStr = () => {
      const start = pos;
      pos += 1; // opening "
      while (pos < wf6Raw.length) {
        const ch = wf6Raw[pos];
        if (ch === '\\') {
          pos += wf6Raw[pos + 1] === 'u' ? 6 : 2;
          continue;
        }
        if (ch === '"') {
          pos += 1;
          return JSON.parse(wf6Raw.slice(start, pos));
        }
        pos += 1;
      }
      throw new Error('Unterminated JSON string');
    };
    const parseVal = () => {
      skipWs();
      const ch = wf6Raw[pos];
      if (ch === '"') return parseStr();
      if (ch === '{') {
        pos += 1;
        const seen = new Set();
        skipWs();
        if (wf6Raw[pos] === '}') {
          pos += 1;
          return;
        }
        while (pos < wf6Raw.length) {
          skipWs();
          const key = parseStr();
          if (seen.has(key)) throw new Error(`Duplicate JSON key detected: "${key}"`);
          seen.add(key);
          skipWs();
          if (wf6Raw[pos] !== ':') throw new Error(`Expected ':' after "${key}"`);
          pos += 1;
          parseVal();
          skipWs();
          if (wf6Raw[pos] === '}') {
            pos += 1;
            return;
          }
          if (wf6Raw[pos] !== ',') throw new Error(`Expected ',' or '}' after "${key}"`);
          pos += 1;
        }
        throw new Error('Unterminated JSON object');
      }
      if (ch === '[') {
        pos += 1;
        skipWs();
        if (wf6Raw[pos] === ']') {
          pos += 1;
          return;
        }
        while (pos < wf6Raw.length) {
          parseVal();
          skipWs();
          if (wf6Raw[pos] === ']') {
            pos += 1;
            return;
          }
          if (wf6Raw[pos] !== ',') throw new Error('Expected "," or "]" in array');
          pos += 1;
        }
        throw new Error('Unterminated JSON array');
      }
      const m = /^(?:true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(wf6Raw.slice(pos));
      if (!m) throw new Error(`Unexpected token at ${pos}: ${wf6Raw.slice(pos, pos + 20)}`);
      pos += m[0].length;
    };
    parseVal();
    skipWs();
    assert.strictEqual(pos, wf6Raw.length, 'Trailing non-whitespace characters in WF6 JSON');
  })();

  const wf6 = JSON.parse(wf6Raw);
  const byId = Object.fromEntries(wf6.nodes.map((n) => [n.id, n]));
  const nodeIds = wf6.nodes.map((n) => n.id);
  const nodeNames = wf6.nodes.map((n) => n.name);
  assert.strictEqual(new Set(nodeIds).size, nodeIds.length, 'WF6 node IDs must be unique');
  assert.strictEqual(new Set(nodeNames).size, nodeNames.length, 'WF6 node names must be unique');
  const nodeNameSet = new Set(nodeNames);
  for (const n of wf6.nodes) {
    assert.ok(Array.isArray(n.position) && n.position.length === 2, `Invalid position on ${n.id}`);
    if (n.type === 'n8n-nodes-base.postgres') {
      assert.strictEqual(typeof n.parameters.query, 'string');
      assert.strictEqual(typeof n.parameters.options?.queryReplacement, 'string');
    }
  }
  for (const [src, conn] of Object.entries(wf6.connections)) {
    assert.ok(nodeNameSet.has(src), `Unknown connection source ${src}`);
    assert.deepStrictEqual(Object.keys(conn), ['main'], `Connection ${src} must only have main`);
    for (const branch of conn.main) {
      for (const edge of branch) {
        assert.ok(nodeNameSet.has(edge.node), `Unknown connection target ${edge.node} from ${src}`);
      }
    }
  }

  // Static checks
  assert.strictEqual(wf6.settings.errorWorkflow, 'WF8_ERROR_HANDLING_MONITORING');
  const firstRefs = wf6.nodes
    .filter((n) => n.id !== 'wf6-ack-auth')
    .filter((n) => JSON.stringify(n.parameters || {}).includes('$input.first()'));
  assert.deepStrictEqual(firstRefs.map((n) => n.id), [], 'WF6 dispatch nodes must not use $input.first()');
  assert.ok(
    !byId['wf6-expand'].parameters.jsCode.includes("$('Execute Workflow Trigger').first()"),
    'Prepare Parent & Student Envelopes must not collapse Trigger with .first()'
  );
  assert.ok(
    !byId['wf6-expand'].parameters.jsCode.includes("$('Expand Valid Student Inputs').first()"),
    'Prepare Parent & Student Envelopes must read all student items rather than .first()'
  );
  assert.strictEqual(byId['wf6-waha-pdf'].continueOnFail, true);
  assert.strictEqual(byId['wf6-record-dispatch'].continueOnFail, true);
  assert.strictEqual(byId['wf6-record-dispatch'].alwaysOutputData, true);
  assert.ok(byId['wf6-reserve'].parameters.query.includes('ON CONFLICT (idempotency_key) DO NOTHING'));
  assert.ok(byId['wf6-record-dispatch'].parameters.query.includes('delivery_status = CASE WHEN $3::text IS NULL THEN \'sent\' ELSE \'failed\' END'));

  const compileNodeFn = (nodeId) =>
    new Function('$input', '$env', '$', `'use strict';\n${byId[nodeId].parameters.jsCode}`);

  const makeWf6Db = () => ({
    contacts: [
      { ia_number: 'IA9901', parent_phone: '+91 90000-00101', student_phone: '09000000102' },
      { ia_number: 'IA9902', parent_phone: '9000000103', student_phone: null },
      { ia_number: 'IA9903', parent_phone: '12345', student_phone: '' }, // invalid phone
      // IA9904 intentionally missing from phase2_student_contacts
    ],
    dispatchLog: [],
  });

  const makePdfItem = ({ test_id, ia_number, student_name, subject_name = 'Physics', is_absent = false, pdfText }) => ({
    json: {
      test_id,
      ia_number,
      student_name,
      subject_name,
      is_absent,
      pdf_filename: `${test_id}_${ia_number}_scorecard.pdf`,
    },
    ...(pdfText
      ? {
        binary: {
          scorecard_pdf: {
            data: Buffer.from(pdfText, 'utf8').toString('base64'),
            mimeType: 'application/pdf',
            fileName: `${test_id}_${ia_number}_scorecard.pdf`,
          },
        },
      }
      : {}),
  });

  const runWf6Simulated = ({
    inputs,
    dbState,
    env = { WHATSAPP_DRY_RUN: 'true', WHATSAPP_PROVIDER: 'dry_run' },
    wahaHandler = () => {
      throw new Error('Unexpected live WAHA HTTP call in dry-run/blocked test');
    },
  }) => {
    const state = {
      'Execute Workflow Trigger': inputs,
      'Validate Incoming Scorecard Items': [],
      'Expand Valid Student Inputs': [],
      'Fetch Parent & Student Phones': [],
      'Prepare Parent & Student Envelopes': [],
      'Expand Recipients for Reservation': [],
      'Reserve Idempotent PDF Dispatch': [],
      'Filter Newly Reserved Dispatches & Reattach Binary': [],
      'Expand Live Sends with PDF Binary': [],
      'Pair Delivery Result with Dispatch ID': [],
      'Record PDF Delivery Result': [],
    };
    const makeDollar = () => (name) => {
      const list = state[name] || [];
      return {
        first: () => list[0],
        all: () => list,
      };
    };

    const wahaCalls = [];
    const ackCalls = [];

    // 1. Validate inputs
    const valOut = compileNodeFn('wf6-validate-inputs')(
      { all: () => inputs },
      env,
      makeDollar()
    );
    state['Validate Incoming Scorecard Items'] = valOut;

    if (valOut[0].json.has_valid_students) {
      // 2. Expand valid student inputs (carries binary.scorecard_pdf)
      const expStu = compileNodeFn('wf6-expand-students')(
        { all: () => valOut },
        env,
        makeDollar()
      );
      state['Expand Valid Student Inputs'] = expStu;

      // 3. Postgres contacts lookup (strips binary, preserves driver 1:1 row)
      const contactOut = expStu.map((si) => {
        const j = si.json;
        const c = dbState.contacts.find(
          (row) => row.ia_number.trim().toUpperCase() === j.ia_number.trim().toUpperCase()
        );
        return {
          json: {
            req_ia_number: j.ia_number,
            req_test_id: j.test_id,
            req_trigger_index: j._trigger_index,
            parent_phone: c ? c.parent_phone : null,
            student_phone: c ? c.student_phone : null,
            contact_found: Boolean(c),
          },
          // Postgres node explicitly has NO binary!
        };
      });
      state['Fetch Parent & Student Phones'] = contactOut;

      // 4. Prepare envelopes
      const prepOut = compileNodeFn('wf6-expand')(
        { all: () => contactOut },
        env,
        makeDollar()
      );
      state['Prepare Parent & Student Envelopes'] = prepOut;

      if (prepOut[0].json.has_reserve) {
        // 5. Expand recipients for reservation (re-attaches binary)
        const expRes = compileNodeFn('wf6-expand-reserve')(
          { all: () => prepOut },
          env,
          makeDollar()
        );
        state['Expand Recipients for Reservation'] = expRes;

        // 6. Postgres reserve (strips binary + returns CTE row)
        const resOut = expRes.map((ri) => {
          const j = ri.json;
          const existing = dbState.dispatchLog.find((d) => d.idempotency_key === j.idempotency_key);
          if (existing) {
            return {
              json: {
                reserved_new: false,
                dispatch_id: existing.id,
                delivery_status: existing.delivery_status,
                idempotency_key: j.idempotency_key,
                ia_number: j.ia_number,
                test_id: j.test_id,
                recipient_role: j.recipient_role,
                recipient_masked: j.recipient_masked,
                dry_run: j.dry_run,
              },
            };
          }
          const newRow = {
            id: dbState.dispatchLog.length + 1,
            idempotency_key: j.idempotency_key,
            workflow_name: 'WF6',
            ia_number: j.ia_number,
            recipient_role: j.recipient_role,
            recipient_phone_masked: j.recipient_masked,
            message_type: 'scorecard_pdf',
            gateway_provider: j.gateway_provider,
            gateway_message_id: null,
            delivery_status: j.dry_run ? 'dry_run' : 'pending',
            retry_count: 0,
            last_error: null,
            sent_at: null,
            delivered_at: null,
          };
          dbState.dispatchLog.push(newRow);
          return {
            json: {
              reserved_new: true,
              dispatch_id: newRow.id,
              delivery_status: newRow.delivery_status,
              idempotency_key: j.idempotency_key,
              ia_number: j.ia_number,
              test_id: j.test_id,
              recipient_role: j.recipient_role,
              recipient_masked: j.recipient_masked,
              dry_run: j.dry_run,
            },
          };
        });
        state['Reserve Idempotent PDF Dispatch'] = resOut;

        // 7. Filter newly reserved & verify binary
        const filtOut = compileNodeFn('wf6-filter-reserved')(
          { all: () => resOut },
          env,
          makeDollar()
        );
        state['Filter Newly Reserved Dispatches & Reattach Binary'] = filtOut;

        if (filtOut[0].json.has_live_sends) {
          // 8. Expand live sends with binary
          const expLive = compileNodeFn('wf6-expand-live')(
            { all: () => filtOut },
            env,
            makeDollar()
          );
          state['Expand Live Sends with PDF Binary'] = expLive;

          // 9. WAHA send PDF (continueOnFail: true)
          const wahaOut = expLive.map((li, idx) => {
            assert.ok(li.binary && li.binary.scorecard_pdf && li.binary.scorecard_pdf.data, 'Live send must retain binary.scorecard_pdf');
            const payload = {
              session: env.WAHA_SESSION || 'default',
              chatId: li.json.recipient_e164.replace('+', '') + '@c.us',
              file: {
                mimetype: li.binary.scorecard_pdf.mimeType || 'application/pdf',
                filename: li.json.pdf_filename,
                data: li.binary.scorecard_pdf.data,
              },
              caption: `Intellekt Academy Scorecard - ${li.json.subject_name} (${li.json.test_id})`,
              meta: { ia_number: li.json.ia_number, test_id: li.json.test_id, role: li.json.recipient_role },
            };
            wahaCalls.push(payload);
            try {
              return { json: wahaHandler(li, payload, idx), pairedItem: { item: idx } };
            } catch (err) {
              return { json: { error: { message: err.message } }, pairedItem: { item: idx } };
            }
          });

          // 10. Pair delivery result
          const pairDel = compileNodeFn('wf6-pair-delivery')(
            { all: () => wahaOut },
            env,
            makeDollar()
          );
          state['Pair Delivery Result with Dispatch ID'] = pairDel;

          // 11. Record PDF delivery result in Postgres
          const dbRec = pairDel.map((p) => {
            const j = p.json;
            const row = dbState.dispatchLog.find((d) => d.id === j.dispatch_id);
            assert.ok(row, `Dispatch row ${j.dispatch_id} must exist`);
            if (j.sanitized_error === null) {
              row.delivery_status = 'sent';
              row.gateway_message_id = j.gateway_message_id || row.gateway_message_id;
              row.sent_at = new Date().toISOString();
              row.last_error = null;
            } else {
              row.delivery_status = 'failed';
              row.retry_count += 1;
              row.last_error = j.sanitized_error;
            }
            return { json: { dispatch_id: row.id, ...row } };
          });
          state['Record PDF Delivery Result'] = dbRec;
        }
      }
    }

    const summaryOut = compileNodeFn('wf6-summary')(
      { all: () => [] },
      env,
      makeDollar()
    );
    return {
      summary: summaryOut[0].json,
      wahaCalls,
      ackCalls,
    };
  };

  const runWf6AckWebhook = ({ headers = {}, body, env = { PHASE2_WEBHOOK_SECRET: 'ack-secret' }, dbState }) => {
    const authOut = compileNodeFn('wf6-ack-auth')(
      { first: () => ({ json: { headers, body } }), all: () => [{ json: { headers, body } }] },
      env,
      () => ({ first: () => undefined, all: () => [] })
    );
    const j = authOut[0].json;
    if (!j._authorized) {
      return { httpStatus: 401, body: { status: 'unauthorized' }, dbQueries: 0 };
    }
    if (!j._valid) {
      return { httpStatus: 400, body: j.body, dbQueries: 0 };
    }
    const row = dbState.dispatchLog.find((d) => d.gateway_message_id === j.gateway_message_id);
    if (!row) {
      return {
        httpStatus: 404,
        body: { status: 'not_found', error: 'No matching dispatch record updated for gateway_message_id' },
        dbQueries: 1,
      };
    }
    row.delivery_status = j.ack_status;
    if (['delivered', 'read'].includes(j.ack_status) && !row.delivered_at) {
      row.delivered_at = new Date().toISOString();
    }
    if (j.ack_status === 'sent' && !row.sent_at) {
      row.sent_at = new Date().toISOString();
    }
    return {
      httpStatus: 200,
      body: {
        status: 'ack_recorded',
        dispatch_id: row.id,
        gateway_message_id: row.gateway_message_id,
        delivery_status: row.delivery_status,
      },
      dbQueries: 1,
    };
  };

  // A. Fail-closed dry-run & provider enforcement (0 HTTP calls across default dry-run, provider=dry_run, missing/unsupported provider, missing WAHA URL)
  const dbSafety = makeWf6Db();
  const singleValidInput = [
    makePdfItem({ test_id: 'SUN-WF6-01', ia_number: 'IA9901', student_name: 'Student A', pdfText: 'PDF_DATA_IA9901' }),
  ];

  // Default env (WHATSAPP_DRY_RUN unset -> defaults true)
  const rDefaultDry = runWf6Simulated({ inputs: singleValidInput, dbState: makeWf6Db(), env: {} });
  assert.strictEqual(rDefaultDry.wahaCalls.length, 0);
  assert.strictEqual(rDefaultDry.summary.dry_run, true);
  assert.strictEqual(rDefaultDry.summary.dry_run_count, 2);

  // WHATSAPP_DRY_RUN='false' but WHATSAPP_PROVIDER='dry_run'
  const rProvDry = runWf6Simulated({
    inputs: singleValidInput,
    dbState: dbSafety,
    env: { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'dry_run', WAHA_BASE_URL: 'http://waha:3000' },
  });
  assert.strictEqual(rProvDry.wahaCalls.length, 0);
  assert.strictEqual(rProvDry.summary.dry_run, true);
  assert.strictEqual(rProvDry.summary.dry_run_count, 2);

  // Missing or unsupported provider with WHATSAPP_DRY_RUN='false' -> LIVE_SEND_BLOCKED, 0 HTTP calls
  for (const envBadProv of [
    { WHATSAPP_DRY_RUN: 'false', WAHA_BASE_URL: 'http://waha:3000' },
    { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'twilio', WAHA_BASE_URL: 'http://waha:3000' },
    { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'waha', WAHA_BASE_URL: '' },
  ]) {
    const rBlk = runWf6Simulated({
      inputs: singleValidInput,
      dbState: makeWf6Db(),
      env: envBadProv,
    });
    assert.strictEqual(rBlk.wahaCalls.length, 0, 'Must never call WAHA HTTP when provider/URL invalid');
    assert.strictEqual(rBlk.summary.blocked, 2);
    assert.ok(rBlk.summary.outcomes.every((o) => o.outcome === 'LIVE_SEND_BLOCKED'));
    assert.ok(rBlk.summary.error);
  }

  // B. Multi-student + multi-recipient + binary preservation + 0-prefix phone normalization + partial contact + error isolation
  const dbLive = makeWf6Db();
  const multiInputs = [
    makePdfItem({ test_id: 'SUN-WF6-LIVE', ia_number: 'IA9901', student_name: 'Student A', pdfText: 'PDF::IA9901' }),
    makePdfItem({ test_id: 'SUN-WF6-LIVE', ia_number: 'IA9902', student_name: 'Student B', pdfText: 'PDF::IA9902' }),
    makePdfItem({ test_id: 'SUN-WF6-LIVE', ia_number: 'IA9903', student_name: 'BadPhone', pdfText: 'PDF::IA9903' }),
    makePdfItem({ test_id: 'SUN-WF6-LIVE', ia_number: 'IA9904', student_name: 'NoContact', pdfText: 'PDF::IA9904' }),
  ];

  // 1st run: IA9901 parent fails WAHA (error includes secret + phone -> must redact), IA9901 student & IA9902 parent succeed
  const resLive = runWf6Simulated({
    inputs: multiInputs,
    dbState: dbLive,
    env: { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'waha', WAHA_BASE_URL: 'http://waha:3000/' },
    wahaHandler: (li) => {
      if (li.json.ia_number === 'IA9901' && li.json.recipient_role === 'parent') {
        throw new Error('WAHA timeout postgres://pg:supersecret@db/p2 for +919000000101');
      }
      return { id: `msg_${li.json.ia_number}_${li.json.recipient_role}` };
    },
  });

  // Assert exact PDF binaries & recipients reached WAHA without cross-student contamination
  assert.strictEqual(resLive.wahaCalls.length, 3); // IA9901 parent, IA9901 student, IA9902 parent
  const call9901Student = resLive.wahaCalls.find(
    (c) => c.meta.ia_number === 'IA9901' && c.meta.role === 'student'
  );
  const call9902Parent = resLive.wahaCalls.find(
    (c) => c.meta.ia_number === 'IA9902' && c.meta.role === 'parent'
  );
  assert.strictEqual(call9901Student.chatId, '919000000102@c.us'); // 09000000102 normalized!
  assert.strictEqual(call9901Student.file.filename, 'SUN-WF6-LIVE_IA9901_scorecard.pdf');
  assert.strictEqual(Buffer.from(call9901Student.file.data, 'base64').toString('utf8'), 'PDF::IA9901');
  assert.strictEqual(call9902Parent.chatId, '919000000103@c.us');
  assert.strictEqual(call9902Parent.file.filename, 'SUN-WF6-LIVE_IA9902_scorecard.pdf');
  assert.strictEqual(Buffer.from(call9902Parent.file.data, 'base64').toString('utf8'), 'PDF::IA9902');

  // Verify DB persistence: sent vs failed + retry_count + redacted last_error
  const d9901Parent = dbLive.dispatchLog.find((d) => d.ia_number === 'IA9901' && d.recipient_role === 'parent');
  const d9901Student = dbLive.dispatchLog.find((d) => d.ia_number === 'IA9901' && d.recipient_role === 'student');
  const d9902Parent = dbLive.dispatchLog.find((d) => d.ia_number === 'IA9902' && d.recipient_role === 'parent');
  assert.strictEqual(d9901Parent.delivery_status, 'failed');
  assert.strictEqual(d9901Parent.retry_count, 1);
  assert.strictEqual(d9901Parent.sent_at, null);
  assert.strictEqual(d9901Parent.gateway_message_id, null);
  assert.ok(d9901Parent.last_error.includes('[REDACTED_DB_URL]'));
  assert.ok(!d9901Parent.last_error.includes('supersecret'));
  assert.ok(!d9901Parent.last_error.includes('9000000101'));
  assert.strictEqual(d9901Student.delivery_status, 'sent');
  assert.strictEqual(d9901Student.gateway_message_id, 'msg_IA9901_student');
  assert.ok(d9901Student.sent_at);
  assert.strictEqual(d9902Parent.delivery_status, 'sent');
  assert.strictEqual(d9902Parent.gateway_message_id, 'msg_IA9902_parent');

  // Structured outcomes for invalid phones & missing contacts
  assert.strictEqual(resLive.summary.sent, 2);
  assert.ok(resLive.summary.outcomes.some((o) => o.ia_number === 'IA9903' && o.outcome === 'INVALID_OR_MISSING_PHONE'));
  assert.ok(resLive.summary.outcomes.some((o) => o.ia_number === 'IA9904' && o.outcome === 'MISSING_CONTACTS'));
  assert.ok(resLive.summary.outcomes.some((o) => o.ia_number === 'IA9902' && o.recipient_role === 'student' && o.outcome === 'NO_PHONE_SKIPPED'));

  // C. Partial-conflict & duplicate idempotency: IA9901 duplicated (0 live calls), IA9902 already has parent reserved
  // plus add IA9902 student phone so only the newly reserved recipient sends without mis-pairing!
  dbLive.contacts.find((c) => c.ia_number === 'IA9902').student_phone = '9000000104';
  const resPartialConflict = runWf6Simulated({
    inputs: [
      makePdfItem({ test_id: 'SUN-WF6-LIVE', ia_number: 'IA9901', student_name: 'Student A', pdfText: 'PDF::IA9901' }),
      makePdfItem({ test_id: 'SUN-WF6-LIVE', ia_number: 'IA9902', student_name: 'Student B', pdfText: 'PDF::IA9902' }),
    ],
    dbState: dbLive,
    env: { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'waha', WAHA_BASE_URL: 'http://waha:3000' },
    wahaHandler: (li) => ({ id: `msg_${li.json.ia_number}_${li.json.recipient_role}` }),
  });
  assert.strictEqual(resPartialConflict.wahaCalls.length, 1, 'Only newly reserved IA9902 student sends');
  assert.strictEqual(resPartialConflict.wahaCalls[0].chatId, '919000000104@c.us');
  assert.strictEqual(Buffer.from(resPartialConflict.wahaCalls[0].file.data, 'base64').toString('utf8'), 'PDF::IA9902');
  assert.strictEqual(resPartialConflict.summary.duplicate_skipped, 3);
  assert.strictEqual(resPartialConflict.summary.sent, 1);

  // D. /whatsapp-status ACK webhook security, validation, matched vs 404
  assert.strictEqual(
    runWf6AckWebhook({
      headers: {},
      body: { gateway_message_id: 'msg_IA9902_parent', ack_status: 'delivered' },
      dbState: dbLive,
    }).httpStatus,
    401
  );
  assert.strictEqual(
    runWf6AckWebhook({
      headers: { 'x-webhook-secret': 'ack-secret' },
      body: { gateway_message_id: 'msg_IA9902_parent', ack_status: 'delivered' },
      env: { PHASE2_WEBHOOK_SECRET: '' },
      dbState: dbLive,
    }).httpStatus,
    401
  );
  assert.strictEqual(
    runWf6AckWebhook({
      headers: { 'x-webhook-secret': 'wrong' },
      body: { gateway_message_id: 'msg_IA9902_parent', ack_status: 'delivered' },
      dbState: dbLive,
    }).httpStatus,
    401
  );

  // Invalid payloads -> 400 (0 DB queries)
  for (const badAck of [
    null,
    [],
    { ack_status: 'delivered' },
    { gateway_message_id: '   ', ack_status: 'delivered' },
    { gateway_message_id: 'msg_IA9902_parent', ack_status: 'queued' },
    { gateway_message_id: 'msg_IA9902_parent', ack_status: 'dry_run' },
  ]) {
    const res400 = runWf6AckWebhook({
      headers: { 'x-webhook-secret': 'ack-secret' },
      body: badAck,
      dbState: dbLive,
    });
    assert.strictEqual(res400.httpStatus, 400);
    assert.strictEqual(res400.body.status, 'validation_error');
    assert.strictEqual(res400.dbQueries, 0);
  }

  // Unknown gateway_message_id -> 404 (not 200 ack_recorded)
  const res404 = runWf6AckWebhook({
    headers: { 'x-webhook-secret': 'ack-secret' },
    body: { gateway_message_id: 'msg_UNKNOWN_999', ack_status: 'delivered' },
    dbState: dbLive,
  });
  assert.strictEqual(res404.httpStatus, 404);
  assert.strictEqual(res404.body.status, 'not_found');

  // Valid ACK -> 200 & updates delivered_at / delivery_status
  const res200 = runWf6AckWebhook({
    headers: { 'X-Webhook-Secret': 'ack-secret' },
    body: { gateway_message_id: 'msg_IA9902_parent', ack_status: 'delivered' },
    dbState: dbLive,
  });
  assert.strictEqual(res200.httpStatus, 200);
  assert.strictEqual(res200.body.status, 'ack_recorded');
  assert.strictEqual(d9902Parent.delivery_status, 'delivered');
  assert.ok(d9902Parent.delivered_at);
});

// WF7 Re-test & Remedial Management (Validation, Policy Threshold, Idempotent Action CTE, Parent/Faculty Contacts, Safe WAHA Adapter, Action Flags, WF4/WF8 Integration)
runTest('WF7 re-test and remedial management enforces eligibility rules, idempotency, real parent/faculty contacts, fail-closed WhatsApp safety, per-recipient isolation, and structured WF4 outcomes', () => {
  const wf7Raw = fs.readFileSync(path.join(ROOT, 'workflows', 'wf7_retest_and_remedial_management.json'), 'utf8');
  const parseStrictJsonNoDups = (rawText) => {
    let pos = 0;
    const skipWs = () => {
      while (pos < rawText.length && /[\s]/.test(rawText[pos])) pos += 1;
    };
    const parseStr = () => {
      const start = pos;
      pos += 1;
      while (pos < rawText.length) {
        const ch = rawText[pos];
        if (ch === '\\') {
          pos += rawText[pos + 1] === 'u' ? 6 : 2;
          continue;
        }
        if (ch === '"') {
          pos += 1;
          return JSON.parse(rawText.slice(start, pos));
        }
        pos += 1;
      }
      throw new Error('Unterminated JSON string');
    };
    const parseVal = () => {
      skipWs();
      const ch = rawText[pos];
      if (ch === '"') return parseStr();
      if (ch === '{') {
        pos += 1;
        const obj = {};
        const seen = new Set();
        skipWs();
        if (rawText[pos] === '}') {
          pos += 1;
          return obj;
        }
        while (pos < rawText.length) {
          skipWs();
          const key = parseStr();
          if (seen.has(key)) throw new Error(`Duplicate JSON key: "${key}"`);
          seen.add(key);
          skipWs();
          if (rawText[pos] !== ':') throw new Error(`Expected ':' after "${key}"`);
          pos += 1;
          obj[key] = parseVal();
          skipWs();
          if (rawText[pos] === '}') {
            pos += 1;
            return obj;
          }
          if (rawText[pos] !== ',') throw new Error(`Expected ',' or '}' after "${key}"`);
          pos += 1;
        }
        throw new Error('Unterminated JSON object');
      }
      if (ch === '[') {
        pos += 1;
        const arr = [];
        skipWs();
        if (rawText[pos] === ']') {
          pos += 1;
          return arr;
        }
        while (pos < rawText.length) {
          arr.push(parseVal());
          skipWs();
          if (rawText[pos] === ']') {
            pos += 1;
            return arr;
          }
          if (rawText[pos] !== ',') throw new Error('Expected "," or "]" in array');
          pos += 1;
        }
        throw new Error('Unterminated JSON array');
      }
      const m = /^(?:true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(rawText.slice(pos));
      if (!m) throw new Error(`Malformed JSON near "${rawText.slice(pos, pos + 20)}"`);
      pos += m[0].length;
      return JSON.parse(m[0]);
    };
    const out = parseVal();
    skipWs();
    if (pos !== rawText.length) throw new Error('Trailing characters after JSON root');
    return out;
  };

  // Verify strict JSON validator rejects malformed JSON and duplicate keys, and accepts saved WF7 file
  assert.throws(() => parseStrictJsonNoDups('{"bad": [1, 2}'), /Expected|Malformed/);
  assert.throws(() => parseStrictJsonNoDups('{"a": 1, "a": 2}'), /Duplicate JSON key: "a"/);
  const wf7 = parseStrictJsonNoDups(wf7Raw);
  const byId = Object.fromEntries(wf7.nodes.map((n) => [n.id, n]));

  // Static checks
  assert.strictEqual(wf7.settings.errorWorkflow, 'WF8_ERROR_HANDLING_MONITORING');
  assert.ok(!wf7Raw.includes('******0000'), 'WF7 must not hardcode fake phone ******0000');
  assert.strictEqual(new Set(wf7.nodes.map((n) => n.id)).size, wf7.nodes.length);
  assert.strictEqual(new Set(wf7.nodes.map((n) => n.name)).size, wf7.nodes.length);
  const nodeNameSet = new Set(wf7.nodes.map((n) => n.name));
  for (const n of wf7.nodes) {
    assert.ok(Array.isArray(n.position) && n.position.length === 2, `Invalid position on ${n.id}`);
  }

  // 1. Verify actual saved WF7 connections, branches & IF conditions
  const expectedConnections = {
    'Execute Workflow Trigger': [['Fetch Authoritative Exam Policy']],
    'Fetch Authoritative Exam Policy': [['Validate Student Eligibility & Safety Config']],
    'Validate Student Eligibility & Safety Config': [['Has Eligible Remedial/Retest Records?']],
    'Has Eligible Remedial/Retest Records?': [
      ['Expand Eligible Action Items'],
      ['Summarize WF7 Outcomes'],
    ],
    'Expand Eligible Action Items': [['Create Idempotent Remedial/Retest Record']],
    'Create Idempotent Remedial/Retest Record': [['Prepare Parent & Faculty Notifications']],
    'Prepare Parent & Faculty Notifications': [['Any Notifications to Reserve?']],
    'Any Notifications to Reserve?': [
      ['Expand Notification Reservations'],
      ['Summarize WF7 Outcomes'],
    ],
    'Expand Notification Reservations': [['Reserve Idempotent Remedial Alert']],
    'Reserve Idempotent Remedial Alert': [['Filter Newly Reserved Notifications']],
    'Filter Newly Reserved Notifications': [['Live Send Enabled (Not Dry Run)?']],
    'Live Send Enabled (Not Dry Run)?': [
      ['Expand Live Notifications'],
      ['Summarize WF7 Outcomes'],
    ],
    'Expand Live Notifications': [['WhatsApp Adapter Send Remedial Alert']],
    'WhatsApp Adapter Send Remedial Alert': [['Pair Remedial Delivery Result']],
    'Pair Remedial Delivery Result': [['Record Remedial Delivery & Action Flags']],
    'Record Remedial Delivery & Action Flags': [['Summarize WF7 Outcomes']],
  };
  assert.deepStrictEqual(
    Object.keys(wf7.connections).sort(),
    Object.keys(expectedConnections).sort(),
    'WF7 connection sources must match expected workflow topology exactly'
  );
  for (const [src, expectedBranches] of Object.entries(expectedConnections)) {
    assert.ok(nodeNameSet.has(src), `Connection source missing from nodes: ${src}`);
    const connObj = wf7.connections[src];
    assert.deepStrictEqual(Object.keys(connObj), ['main'], `Connection ${src} must contain only main`);
    const actualBranches = connObj.main.map((branch) =>
      branch.map((edge) => {
        assert.ok(nodeNameSet.has(edge.node), `Connection target missing from nodes: ${edge.node}`);
        assert.strictEqual(edge.type, 'main');
        assert.strictEqual(edge.index, 0);
        return edge.node;
      })
    );
    assert.deepStrictEqual(actualBranches, expectedBranches, `Branch mismatch on ${src}`);
  }
  assert.strictEqual(wf7.connections['Summarize WF7 Outcomes'], undefined, 'Summarize WF7 Outcomes must be terminal');
  assert.strictEqual(byId['wf7-flag-if'].parameters.conditions.conditions[0].leftValue, '={{ $json.has_eligible }}');
  assert.strictEqual(byId['wf7-has-reserve-if'].parameters.conditions.conditions[0].leftValue, '={{ $json.has_reserve }}');
  assert.strictEqual(byId['wf7-live-if'].parameters.conditions.conditions[0].leftValue, '={{ $json.has_live_sends }}');

  const extractSqlPlaceholders = (sql) => {
    const nums = [...new Set((sql.match(/\$\d+/g) || []).map((t) => Number(t.slice(1))))].sort((a, b) => a - b);
    return nums;
  };
  const extractN8nArrayBindings = (expr) => {
    assert.ok(typeof expr === 'string' && expr.startsWith('={{ [') && expr.endsWith('] }}'), `Expected n8n array expression, got ${expr}`);
    return expr.slice(5, -4).split(',').map((s) => s.trim());
  };

  // 2. Verify actual Postgres queryReplacement bindings match SQL $1..$N placeholders verbatim (safe static checks)
  assert.strictEqual(byId['wf7-load-policy'].executeOnce, true);
  assert.ok(byId['wf7-load-policy'].parameters.query.includes("config_key = 'exam_policy'"));
  assert.deepStrictEqual(extractSqlPlaceholders(byId['wf7-load-policy'].parameters.query), []);

  // wf7-insert-action: $1..$9
  assert.deepStrictEqual(
    extractSqlPlaceholders(byId['wf7-insert-action'].parameters.query),
    [1, 2, 3, 4, 5, 6, 7, 8, 9],
    'wf7-insert-action SQL must bind $1..$9'
  );
  assert.strictEqual(
    byId['wf7-insert-action'].parameters.options.queryReplacement,
    '={{ [$json.exam_result_id, $json.test_id, $json.ia_number, $json.remedial_flag, $json.subject_name || null, $json._input_index, $json.is_absent, $json.percentage, $json.policy_threshold] }}'
  );
  assert.deepStrictEqual(
    extractN8nArrayBindings(byId['wf7-insert-action'].parameters.options.queryReplacement),
    [
      '$json.exam_result_id',
      '$json.test_id',
      '$json.ia_number',
      '$json.remedial_flag',
      '$json.subject_name || null',
      '$json._input_index',
      '$json.is_absent',
      '$json.percentage',
      '$json.policy_threshold',
    ]
  );

  // wf7-log-notify: $1..$8
  assert.deepStrictEqual(
    extractSqlPlaceholders(byId['wf7-log-notify'].parameters.query),
    [1, 2, 3, 4, 5, 6, 7, 8],
    'wf7-log-notify SQL must bind $1..$8'
  );
  assert.strictEqual(
    byId['wf7-log-notify'].parameters.options.queryReplacement,
    "={{ [$json.idempotency_key, $json.ia_number, $json.recipient_role, $json.recipient_masked, $json.message_type, $json.gateway_provider, $json.dry_run ? 'dry_run' : 'pending', $json.action_id] }}"
  );
  assert.deepStrictEqual(
    extractN8nArrayBindings(byId['wf7-log-notify'].parameters.options.queryReplacement),
    [
      '$json.idempotency_key',
      '$json.ia_number',
      '$json.recipient_role',
      '$json.recipient_masked',
      '$json.message_type',
      '$json.gateway_provider',
      "$json.dry_run ? 'dry_run' : 'pending'",
      '$json.action_id',
    ]
  );

  // wf7-record-delivery: $1..$5
  assert.deepStrictEqual(
    extractSqlPlaceholders(byId['wf7-record-delivery'].parameters.query),
    [1, 2, 3, 4, 5],
    'wf7-record-delivery SQL must bind $1..$5'
  );
  assert.strictEqual(
    byId['wf7-record-delivery'].parameters.options.queryReplacement,
    '={{ [$json.dispatch_id, $json.gateway_message_id, $json.sanitized_error, $json.action_id, $json.recipient_role] }}'
  );
  assert.deepStrictEqual(
    extractN8nArrayBindings(byId['wf7-record-delivery'].parameters.options.queryReplacement),
    [
      '$json.dispatch_id',
      '$json.gateway_message_id',
      '$json.sanitized_error',
      '$json.action_id',
      '$json.recipient_role',
    ]
  );

  // 3. Verify actual saved wf7-waha-send URL, headers and body expressions (safe static checks)
  const wahaNodeParams = byId['wf7-waha-send'].parameters;
  assert.strictEqual(wahaNodeParams.method, 'POST');
  assert.strictEqual(wahaNodeParams.sendHeaders, true);
  assert.strictEqual(wahaNodeParams.sendBody, true);
  assert.strictEqual(wahaNodeParams.specifyBody, 'json');
  assert.strictEqual(
    wahaNodeParams.url,
    "={{ String($env.WAHA_BASE_URL || '').replace(/\\/+$/, '') + '/api/sendText' }}"
  );
  assert.strictEqual(wahaNodeParams.headerParameters.parameters.length, 1);
  assert.strictEqual(wahaNodeParams.headerParameters.parameters[0].name, 'X-Api-Key');
  assert.strictEqual(wahaNodeParams.headerParameters.parameters[0].value, '={{ $env.WAHA_API_KEY }}');
  assert.strictEqual(
    wahaNodeParams.jsonBody,
    "={{ JSON.stringify({ session: $env.WAHA_SESSION || 'default', chatId: $json.recipient_e164.replace('+','') + '@c.us', text: $json.message_text }) }}"
  );

  assert.ok(byId['wf7-insert-action'].parameters.query.includes('ON CONFLICT (exam_result_id, action_type) DO NOTHING'));
  assert.ok(byId['wf7-insert-action'].parameters.query.includes('EXAM_PERCENTAGE_MISMATCH'));
  assert.ok(byId['wf7-insert-action'].parameters.query.includes('EXAM_ABSENCE_MISMATCH'));
  assert.ok(byId['wf7-insert-action'].parameters.query.includes('phase2_student_contacts'));
  assert.ok(byId['wf7-insert-action'].parameters.query.includes('FROM (SELECT 1) AS driver'));
  assert.ok(!byId['wf7-insert-action'].parameters.query.includes('scheduled_date ='), 'WF7 must never fabricate scheduled_date');
  assert.strictEqual(byId['wf7-waha-send'].continueOnFail, true);
  assert.strictEqual(byId['wf7-waha-send'].retryOnFail, true);
  assert.strictEqual(byId['wf7-record-delivery'].continueOnFail, true);
  assert.strictEqual(byId['wf7-record-delivery'].alwaysOutputData, true);
  assert.ok(byId['wf7-record-delivery'].parameters.query.includes('UPDATE phase2_remedial_actions'));
  assert.ok(byId['wf7-record-delivery'].parameters.query.includes('parent_notified'));
  assert.ok(byId['wf7-record-delivery'].parameters.query.includes('faculty_notified'));

  const compileNodeFn = (nodeId) =>
    new Function('$input', '$env', '$', `'use strict';\n${byId[nodeId].parameters.jsCode}`);

  const makeWf7Db = ({ rawExamPolicy = { remedial_threshold_pct: 50 }, policyConfigured = true } = {}) => ({
    policyConfigured,
    rawExamPolicy,
    subjects: [
      { subject_id: 1, subject_name: 'Physics' },
      { subject_id: 2, subject_name: 'Mathematics' },
    ],
    faculty: [
      { faculty_id: 'FAC-PHY-1', name: 'Prof. Sharma', phone: '09876543210', subject_id: 1 },
      { faculty_id: 'FAC-MTH-BAD', name: 'Prof. BadPhone', phone: '999', subject_id: 2 },
    ],
    contacts: [
      { ia_number: 'IA9501', parent_phone: '+91 90000-00201', student_phone: '+919000000202' },
      { ia_number: 'IA9502', parent_phone: '9000000203', student_phone: null },
      { ia_number: 'IA9503', parent_phone: '12345', student_phone: null }, // invalid phone
      // IA9504 absent -> intentionally missing from phase2_student_contacts
    ],
    examResults: [
      { id: 7001, test_id: 'SUN-WF7-01', ia_number: 'IA9501', student_name: 'Absent A', subject_name: 'Physics', is_absent: true, percentage: null },
      { id: 7002, test_id: 'SUN-WF7-01', ia_number: 'IA9502', student_name: 'Zero Score B', subject_name: 'Physics', is_absent: false, percentage: 0 },
      { id: 7003, test_id: 'SUN-WF7-01', ia_number: 'IA9503', student_name: 'Bad Parent C', subject_name: 'Physics', is_absent: true, percentage: null },
      { id: 7004, test_id: 'SUN-WF7-01', ia_number: 'IA9504', student_name: 'No Contact D', subject_name: 'Physics', is_absent: true, percentage: null },
      { id: 7005, test_id: 'SUN-WF7-01', ia_number: 'IA9505', student_name: 'Math Bad Fac E', subject_name: 'Mathematics', is_absent: false, percentage: 30 },
      { id: 7006, test_id: 'SUN-WF7-01', ia_number: 'IA9506', student_name: 'Mid Score F', subject_name: 'Physics', is_absent: false, percentage: 55 },
    ],
    remedialActions: [],
    dispatchLog: [],
  });

  const runWf7Simulated = ({
    inputs,
    dbState,
    env = { WHATSAPP_DRY_RUN: 'true', WHATSAPP_PROVIDER: 'dry_run' },
    wahaHandler = () => {
      throw new Error('Unexpected live WAHA HTTP call in dry-run/blocked test');
    },
    forcePolicyDbError = false,
  }) => {
    const state = {
      'Execute Workflow Trigger': inputs.map((r) => ({ json: r })),
      'Fetch Authoritative Exam Policy': [],
      'Validate Student Eligibility & Safety Config': [],
      'Expand Eligible Action Items': [],
      'Create Idempotent Remedial/Retest Record': [],
      'Prepare Parent & Faculty Notifications': [],
      'Expand Notification Reservations': [],
      'Reserve Idempotent Remedial Alert': [],
      'Filter Newly Reserved Notifications': [],
      'Expand Live Notifications': [],
      'Pair Remedial Delivery Result': [],
      'Record Remedial Delivery & Action Flags': [],
    };
    const makeDollar = () => (name) => {
      const list = state[name] || [];
      return {
        first: () => list[0],
        all: () => list,
      };
    };

    const wahaCalls = [];

    // 1. Policy lookup
    if (forcePolicyDbError) {
      throw new Error('WF8: Postgres unavailable reading phase2_config');
    }
    const policyRows = [
      {
        json: {
          policy_configured: dbState.policyConfigured,
          raw_exam_policy: dbState.policyConfigured ? dbState.rawExamPolicy : null,
        },
      },
    ];
    state['Fetch Authoritative Exam Policy'] = policyRows;

    // 2. Validate eligibility + safety
    const valOut = compileNodeFn('wf7-validate-inputs')(
      { first: () => policyRows[0], all: () => policyRows },
      env,
      makeDollar()
    );
    state['Validate Student Eligibility & Safety Config'] = valOut;

    if (valOut[0].json.has_eligible) {
      // 3. Expand eligible items
      const expElig = compileNodeFn('wf7-expand-eligible')(
        { all: () => valOut },
        env,
        makeDollar()
      );
      state['Expand Eligible Action Items'] = expElig;

      // 4. Writable CTE upsert action + DB consistency comparison + contacts lookup ($1..$9 mapping verified statically above)
      const dbActionOut = expElig.map((item) => {
        const j = item.json;
        const pExamResultId = j.exam_result_id;
        const pTestId = j.test_id;
        const pIaNumber = j.ia_number;
        const pActionType = j.remedial_flag;
        const pSubjectName = j.subject_name || null;
        const pInputIndex = j._input_index;
        const pIsAbsent = j.is_absent;
        const pPercentage = j.percentage;
        const pThreshold = j.policy_threshold;
        const matches = dbState.examResults.filter((er) =>
          pExamResultId !== null
            ? er.id === pExamResultId
            : er.test_id.trim() === pTestId.trim() && er.ia_number.trim().toUpperCase() === pIaNumber
        );
        let consistencyError = null;
        const er = matches.length === 1 ? matches[0] : null;
        if (matches.length === 0) consistencyError = 'EXAM_RESULT_NOT_FOUND';
        else if (matches.length > 1) consistencyError = 'AMBIGUOUS_EXAM_RESULT';
        else if (er.test_id.trim() !== pTestId.trim() || er.ia_number.trim().toUpperCase() !== pIaNumber) {
          consistencyError = 'EXAM_IDENTITY_MISMATCH';
        } else if (er.is_absent !== pIsAbsent) {
          consistencyError = 'EXAM_ABSENCE_MISMATCH';
        } else if (pIsAbsent === true && (er.percentage !== null || pActionType !== 'RETEST_REQUIRED')) {
          consistencyError = 'EXAM_ABSENT_STATE_INCONSISTENT';
        } else if (
          pIsAbsent === false &&
          (er.percentage === null || pPercentage === null || Math.abs(er.percentage - pPercentage) > 0.01)
        ) {
          consistencyError = 'EXAM_PERCENTAGE_MISMATCH';
        } else if (pActionType === 'REMEDIAL_CLASS' && (pIsAbsent === true || er.percentage >= pThreshold)) {
          consistencyError = 'EXAM_THRESHOLD_MISMATCH';
        }

        if (consistencyError) {
          return {
            json: {
              exam_result_resolved: false,
              consistency_error: consistencyError,
              exam_match_count: matches.length,
              exam_result_id: er ? er.id : null,
              test_id: pTestId,
              ia_number: pIaNumber,
              action_type: pActionType,
              subject_name: pSubjectName || (er ? er.subject_name : null) || null,
              created_new: false,
              action_id: null,
              input_index: pInputIndex,
            },
          };
        }

        const subjName = (pSubjectName && pSubjectName.trim()) || er.subject_name;
        const subj = dbState.subjects.find((s) => s.subject_name.trim().toLowerCase() === subjName.trim().toLowerCase());
        const fac = subj
          ? dbState.faculty
            .filter((f) => f.subject_id === subj.subject_id)
            .sort((a, b) => a.faculty_id.localeCompare(b.faculty_id))[0] || null
          : null;
        const contact = dbState.contacts.find((c) => c.ia_number.trim().toUpperCase() === pIaNumber);

        let existing = dbState.remedialActions.find(
          (ra) => ra.exam_result_id === er.id && ra.action_type === pActionType
        );
        let createdNew = false;
        if (!existing) {
          existing = {
            id: dbState.remedialActions.length + 1,
            exam_result_id: er.id,
            ia_number: pIaNumber,
            action_type: pActionType,
            subject_name: subjName,
            assigned_faculty_id: fac ? fac.faculty_id : null,
            faculty_notified: false,
            parent_notified: false,
            scheduled_date: null,
            scheduled_slot: null,
            status: 'Pending',
          };
          dbState.remedialActions.push(existing);
          createdNew = true;
        }
        return {
          json: {
            exam_result_resolved: true,
            consistency_error: null,
            exam_match_count: 1,
            exam_result_id: er.id,
            student_name: er.student_name,
            db_is_absent: er.is_absent,
            db_percentage: er.percentage,
            test_id: pTestId,
            ia_number: pIaNumber,
            action_type: pActionType,
            subject_name: existing.subject_name,
            created_new: createdNew,
            action_id: existing.id,
            assigned_faculty_id: existing.assigned_faculty_id,
            faculty_notified: existing.faculty_notified,
            parent_notified: existing.parent_notified,
            scheduled_date: existing.scheduled_date,
            scheduled_slot: existing.scheduled_slot,
            action_status: existing.status,
            faculty_name: fac ? fac.name : null,
            faculty_phone: fac ? fac.phone : null,
            contact_found: Boolean(contact),
            parent_phone: contact ? contact.parent_phone : null,
            input_index: pInputIndex,
          },
        };
      });
      state['Create Idempotent Remedial/Retest Record'] = dbActionOut;

      // 5. Prepare notifications
      const prepOut = compileNodeFn('wf7-prepare-notifications')(
        { all: () => dbActionOut },
        env,
        makeDollar()
      );
      state['Prepare Parent & Faculty Notifications'] = prepOut;

      if (prepOut[0].json.has_reserve) {
        const expRes = compileNodeFn('wf7-expand-reserve')(
          { all: () => prepOut },
          env,
          makeDollar()
        );
        state['Expand Notification Reservations'] = expRes;

        // 6. Reserve dispatch ($1..$8 mapping verified statically above)
        const resOut = expRes.map((ri) => {
          const j = ri.json;
          const pIdempotencyKey = j.idempotency_key;
          const pIaNumber = j.ia_number;
          const pRecipientRole = j.recipient_role;
          const pRecipientMasked = j.recipient_masked;
          const pMessageType = j.message_type;
          const pGatewayProvider = j.gateway_provider;
          const pDeliveryStatus = j.dry_run ? 'dry_run' : 'pending';
          const pActionId = j.action_id;
          const existing = dbState.dispatchLog.find((d) => d.idempotency_key === pIdempotencyKey);
          if (existing) {
            return {
              json: {
                reserved_new: false,
                dispatch_id: existing.id,
                delivery_status: existing.delivery_status,
                idempotency_key: pIdempotencyKey,
                action_id: pActionId,
              },
            };
          }
          const newRow = {
            id: dbState.dispatchLog.length + 1,
            idempotency_key: pIdempotencyKey,
            workflow_name: 'WF7',
            ia_number: pIaNumber,
            recipient_role: pRecipientRole,
            recipient_phone_masked: pRecipientMasked,
            message_type: pMessageType,
            gateway_provider: pGatewayProvider,
            gateway_message_id: null,
            delivery_status: pDeliveryStatus,
            retry_count: 0,
            last_error: null,
            sent_at: null,
          };
          dbState.dispatchLog.push(newRow);
          return {
            json: {
              reserved_new: true,
              dispatch_id: newRow.id,
              delivery_status: newRow.delivery_status,
              idempotency_key: pIdempotencyKey,
              action_id: pActionId,
            },
          };
        });
        state['Reserve Idempotent Remedial Alert'] = resOut;

        // 7. Filter newly reserved
        const filtOut = compileNodeFn('wf7-filter-reserved')(
          { all: () => resOut },
          env,
          makeDollar()
        );
        state['Filter Newly Reserved Notifications'] = filtOut;

        if (filtOut[0].json.has_live_sends) {
          const expLive = compileNodeFn('wf7-expand-live')(
            { all: () => filtOut },
            env,
            makeDollar()
          );
          state['Expand Live Notifications'] = expLive;

          // 8. WAHA HTTP (URL, header & jsonBody expressions verified statically above)
          const wahaOut = expLive.map((li, idx) => {
            const payload = {
              url: String(env.WAHA_BASE_URL || '').replace(/\/+$/, '') + '/api/sendText',
              headers: { 'X-Api-Key': env.WAHA_API_KEY },
              session: env.WAHA_SESSION || 'default',
              chatId: li.json.recipient_e164.replace('+', '') + '@c.us',
              text: li.json.message_text,
              meta: {
                ia_number: li.json.ia_number,
                test_id: li.json.test_id,
                action_type: li.json.action_type,
                role: li.json.recipient_role,
              },
            };
            wahaCalls.push(payload);
            try {
              return { json: wahaHandler(li, payload, idx), pairedItem: { item: idx } };
            } catch (err) {
              return { json: { error: { message: err.message } }, pairedItem: { item: idx } };
            }
          });

          // 9. Pair delivery result
          const pairDel = compileNodeFn('wf7-pair-delivery')(
            { all: () => wahaOut },
            env,
            makeDollar()
          );
          state['Pair Remedial Delivery Result'] = pairDel;

          // 10. Record dispatch & action notification flags atomically ($1..$5 mapping verified statically above)
          const recDel = pairDel.map((p) => {
            const pDispatchId = p.json.dispatch_id;
            const pGatewayMsgId = p.json.gateway_message_id;
            const pSanitizedError = p.json.sanitized_error;
            const pActionId = p.json.action_id;
            const pRecipientRole = p.json.recipient_role;
            const dRow = dbState.dispatchLog.find((d) => d.id === pDispatchId);
            const aRow = dbState.remedialActions.find((a) => a.id === pActionId);
            if (pSanitizedError === null) {
              dRow.delivery_status = 'sent';
              dRow.gateway_message_id = pGatewayMsgId;
              dRow.sent_at = new Date().toISOString();
              dRow.last_error = null;
              if (pRecipientRole === 'parent') aRow.parent_notified = true;
              if (pRecipientRole === 'faculty') aRow.faculty_notified = true;
            } else {
              dRow.delivery_status = 'failed';
              dRow.retry_count += 1;
              dRow.last_error = pSanitizedError;
            }
            return {
              json: {
                dispatch_id: dRow.id,
                delivery_status: dRow.delivery_status,
                gateway_message_id: dRow.gateway_message_id,
                retry_count: dRow.retry_count,
                sent_at: dRow.sent_at,
                last_error: dRow.last_error,
                action_id: aRow.id,
                parent_notified: aRow.parent_notified,
                faculty_notified: aRow.faculty_notified,
              },
            };
          });
          state['Record Remedial Delivery & Action Flags'] = recDel;
        }
      }
    }

    const summaryOut = compileNodeFn('wf7-summary')(
      { all: () => [] },
      env,
      makeDollar()
    );
    return {
      summary: summaryOut[0].json,
      wahaCalls,
    };
  };

  // A. Invalid, null, missing, unknown attendance, missing marks/percentage, and contradictory records -> VALIDATION_ERROR
  const dbBad = makeWf7Db();
  const resVal = runWf7Simulated({
    inputs: [
      { test_id: 'SUN-WF7-01', ia_number: 'IA9501', is_absent: true, remedial_flag: null },
      { test_id: 'SUN-WF7-01', ia_number: 'IA9501', is_absent: true, remedial_flag: 'UNKNOWN_FLAG' },
      { test_id: 'SUN-WF7-01', ia_number: 'IA9501', remedial_flag: 'RETEST_REQUIRED' }, // missing is_absent (must NOT infer absence!)
      { test_id: 'SUN-WF7-01', ia_number: 'IA9501', marks_obtained: null, remedial_flag: 'RETEST_REQUIRED' }, // missing marks + unknown is_absent
      { test_id: 'SUN-WF7-01', ia_number: 'IA9501', is_absent: 'maybe', remedial_flag: 'RETEST_REQUIRED' }, // unknown attendance status
      { test_id: 'SUN-WF7-01', ia_number: 'IA9502', is_absent: false, marks_obtained: null, percentage: 0, remedial_flag: 'REMEDIAL_CLASS' }, // missing marks
      { test_id: 'SUN-WF7-01', ia_number: 'IA9502', is_absent: false, marks_obtained: 20, max_marks: 100, remedial_flag: 'REMEDIAL_CLASS' }, // missing percentage
      { test_id: 'SUN-WF7-01', ia_number: 'IA9502', marks_obtained: 0, max_marks: 100, percentage: 0, is_absent: false, remedial_flag: 'RETEST_REQUIRED' }, // zero score is present
      { test_id: 'SUN-WF7-01', ia_number: 'IA9501', is_absent: true, remedial_flag: 'REMEDIAL_CLASS' },
      { test_id: 'SUN-WF7-01', ia_number: 'IA9506', marks_obtained: 55, max_marks: 100, percentage: 55, is_absent: false, remedial_flag: 'REMEDIAL_CLASS' }, // 55 >= 50
      { test_id: 'SUN-WF7-01', ia_number: 'IA9501', is_absent: true, remedial_flag: 'NONE' },
      { test_id: 'SUN-WF7-01', ia_number: 'IA9502', marks_obtained: 0, max_marks: 100, percentage: 0, is_absent: false, remedial_flag: 'NONE' },
      { test_id: 'SUN-WF7-01', ia_number: 'IA9999', is_absent: true, remedial_flag: 'RETEST_REQUIRED' }, // unresolvable exam_result_id
    ],
    dbState: dbBad,
  });
  assert.strictEqual(resVal.wahaCalls.length, 0);
  assert.strictEqual(resVal.summary.outcomes.length, 13);
  assert.ok(resVal.summary.outcomes.every((o) => o.outcome === 'VALIDATION_ERROR' && Boolean(o.error)));
  assert.strictEqual(dbBad.remedialActions.length, 0);

  // A2. Inconsistent persisted phase2_exam_results checks (wrong exam_result_id identity, is_absent mismatch, percentage mismatch, ambiguous match)
  const dbMismatch = makeWf7Db();
  // Add ambiguous duplicate row for negative test
  dbMismatch.examResults.push({
    id: 7999,
    test_id: 'SUN-WF7-AMB',
    ia_number: 'IA9501',
    student_name: 'Dup A',
    subject_name: 'Physics',
    is_absent: true,
    percentage: null,
  });
  dbMismatch.examResults.push({
    id: 8000,
    test_id: 'SUN-WF7-AMB',
    ia_number: 'IA9501',
    student_name: 'Dup A2',
    subject_name: 'Physics',
    is_absent: true,
    percentage: null,
  });
  const resDbMismatch = runWf7Simulated({
    inputs: [
      { id: 7002, test_id: 'SUN-WF7-01', ia_number: 'IA9501', is_absent: true, remedial_flag: 'RETEST_REQUIRED' }, // id 7002 belongs to IA9502!
      { test_id: 'SUN-WF7-01', ia_number: 'IA9501', is_absent: false, marks_obtained: 10, max_marks: 100, percentage: 10, remedial_flag: 'REMEDIAL_CLASS' }, // DB says IA9501 is_absent=true!
      { test_id: 'SUN-WF7-01', ia_number: 'IA9502', is_absent: false, marks_obtained: 25, max_marks: 100, percentage: 25, remedial_flag: 'REMEDIAL_CLASS' }, // DB says IA9502 percentage=0!
      { test_id: 'SUN-WF7-AMB', ia_number: 'IA9501', is_absent: true, remedial_flag: 'RETEST_REQUIRED' }, // ambiguous 2 rows!
    ],
    dbState: dbMismatch,
  });
  assert.strictEqual(resDbMismatch.wahaCalls.length, 0);
  assert.strictEqual(dbMismatch.remedialActions.length, 0, 'No action may be created on inconsistent/ambiguous DB exam result');
  assert.ok(resDbMismatch.summary.outcomes[0].error.includes('EXAM_IDENTITY_MISMATCH'));
  assert.ok(resDbMismatch.summary.outcomes[1].error.includes('EXAM_ABSENCE_MISMATCH'));
  assert.ok(resDbMismatch.summary.outcomes[2].error.includes('EXAM_PERCENTAGE_MISMATCH'));
  assert.ok(resDbMismatch.summary.outcomes[3].error.includes('AMBIGUOUS_EXAM_RESULT'));

  // A3. Invalid stored exam_policy must return POLICY_CONFIGURATION_ERROR (never silently replace with 50!),
  // while genuinely absent exam_policy row falls back safely to approved default 50
  for (const invalidPolicy of [
    {},
    { remedial_threshold_pct: null },
    { remedial_threshold_pct: 'invalid' },
    { remedial_threshold_pct: 0 },
    { remedial_threshold_pct: -10 },
    { remedial_threshold_pct: 120 },
  ]) {
    const dbBadPol = makeWf7Db({ policyConfigured: true, rawExamPolicy: invalidPolicy });
    const resBadPol = runWf7Simulated({
      inputs: [{ id: 7001, test_id: 'SUN-WF7-01', ia_number: 'IA9501', is_absent: true, remedial_flag: 'RETEST_REQUIRED' }],
      dbState: dbBadPol,
    });
    assert.strictEqual(resBadPol.wahaCalls.length, 0);
    assert.strictEqual(dbBadPol.remedialActions.length, 0);
    assert.strictEqual(resBadPol.summary.status, 'failed');
    assert.ok(resBadPol.summary.policy_error);
    assert.strictEqual(resBadPol.summary.outcomes[0].outcome, 'POLICY_CONFIGURATION_ERROR');
  }
  const dbMissingPol = makeWf7Db({ policyConfigured: false });
  const resMissingPol = runWf7Simulated({
    inputs: [{ id: 7001, test_id: 'SUN-WF7-01', ia_number: 'IA9501', is_absent: true, remedial_flag: 'RETEST_REQUIRED' }],
    dbState: dbMissingPol,
  });
  assert.strictEqual(resMissingPol.summary.policy_configured, false);
  assert.strictEqual(resMissingPol.summary.policy_fallback_used, true);
  assert.strictEqual(resMissingPol.summary.policy_threshold, 50);
  assert.strictEqual(resMissingPol.summary.dry_run_count, 1);

  // B. Configured exam_policy.remedial_threshold_pct (e.g., 60%) overrides default 50% and NONE passes above threshold
  const dbPolicy60 = makeWf7Db({ rawExamPolicy: { remedial_threshold_pct: 60 } });
  const resPol60 = runWf7Simulated({
    inputs: [
      { test_id: 'SUN-WF7-01', ia_number: 'IA9506', marks_obtained: 55, max_marks: 100, percentage: 55, is_absent: false, remedial_flag: 'REMEDIAL_CLASS' }, // valid when threshold=60
      { test_id: 'SUN-WF7-01', ia_number: 'IA9502', marks_obtained: 75, max_marks: 100, percentage: 75, is_absent: false, remedial_flag: 'NONE' },
    ],
    dbState: dbPolicy60,
  });
  assert.strictEqual(resPol60.summary.policy_threshold, 60);
  assert.strictEqual(resPol60.summary.dry_run_count, 1);
  assert.strictEqual(resPol60.summary.skipped_none, 1);
  assert.strictEqual(dbPolicy60.remedialActions.length, 1);
  assert.strictEqual(dbPolicy60.remedialActions[0].exam_result_id, 7006); // resolved without id passed!
  assert.strictEqual(dbPolicy60.remedialActions[0].faculty_notified, false); // never marked notified on dry-run!

  // C. Fail-closed dry-run / unsupported provider / missing WAHA URL never call live WAHA HTTP & never set notified=true
  for (const unsafeEnv of [
    {},
    { WHATSAPP_DRY_RUN: 'true', WHATSAPP_PROVIDER: 'waha', WAHA_BASE_URL: 'http://waha:3000' },
    { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'dry_run', WAHA_BASE_URL: 'http://waha:3000' },
    { WHATSAPP_DRY_RUN: 'false', WAHA_BASE_URL: 'http://waha:3000' },
    { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'evolution', WAHA_BASE_URL: 'http://waha:3000' },
    { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'waha', WAHA_BASE_URL: '' },
  ]) {
    const dbSafe = makeWf7Db();
    const rSafe = runWf7Simulated({
      inputs: [{ id: 7001, test_id: 'SUN-WF7-01', ia_number: 'IA9501', is_absent: true, remedial_flag: 'RETEST_REQUIRED' }],
      dbState: dbSafe,
      env: unsafeEnv,
    });
    assert.strictEqual(rSafe.wahaCalls.length, 0);
    assert.strictEqual(dbSafe.remedialActions[0].parent_notified, false);
    assert.strictEqual(dbSafe.remedialActions[0].faculty_notified, false);
  }

  // C2. Dry-run-to-live transition: prior dry_run audit row is preserved untouched AND never blocks future authorized live dispatch
  const dbDryToLive = makeWf7Db();
  const rDry1 = runWf7Simulated({
    inputs: [{ id: 7001, test_id: 'SUN-WF7-01', ia_number: 'IA9501', is_absent: true, remedial_flag: 'RETEST_REQUIRED' }],
    dbState: dbDryToLive,
    env: { WHATSAPP_DRY_RUN: 'true', WHATSAPP_PROVIDER: 'dry_run' },
  });
  assert.strictEqual(rDry1.wahaCalls.length, 0);
  assert.strictEqual(rDry1.summary.dry_run_count, 1);
  assert.strictEqual(dbDryToLive.dispatchLog.length, 1);
  assert.strictEqual(dbDryToLive.dispatchLog[0].delivery_status, 'dry_run');
  assert.ok(dbDryToLive.dispatchLog[0].idempotency_key.endsWith(':DRY_RUN'));

  // Re-running in dry_run stays idempotent
  const rDry2 = runWf7Simulated({
    inputs: [{ id: 7001, test_id: 'SUN-WF7-01', ia_number: 'IA9501', is_absent: true, remedial_flag: 'RETEST_REQUIRED' }],
    dbState: dbDryToLive,
    env: { WHATSAPP_DRY_RUN: 'true', WHATSAPP_PROVIDER: 'dry_run' },
  });
  assert.strictEqual(rDry2.summary.duplicate_skipped, 1);
  assert.strictEqual(dbDryToLive.dispatchLog.length, 1);

  // Subsequent explicitly authorized live run preserves old dry_run row AND sends live!
  const rLiveAfterDry = runWf7Simulated({
    inputs: [{ id: 7001, test_id: 'SUN-WF7-01', ia_number: 'IA9501', is_absent: true, remedial_flag: 'RETEST_REQUIRED' }],
    dbState: dbDryToLive,
    env: { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'waha', WAHA_BASE_URL: 'http://waha:3000' },
    wahaHandler: () => ({ id: 'waha_live_after_dry_1' }),
  });
  assert.strictEqual(rLiveAfterDry.wahaCalls.length, 1);
  assert.strictEqual(rLiveAfterDry.summary.sent, 1);
  assert.strictEqual(dbDryToLive.dispatchLog.length, 2, 'Old dry_run row must remain intact alongside new live row');
  assert.strictEqual(dbDryToLive.dispatchLog[0].delivery_status, 'dry_run');
  assert.strictEqual(dbDryToLive.dispatchLog[1].delivery_status, 'sent');
  assert.strictEqual(dbDryToLive.remedialActions[0].parent_notified, true);

  // D. Multi-student live batch:
  // - IA9501 (RETEST_REQUIRED, missing exam_result_id resolved via (test_id, ia_number)) -> parent notified, parent_notified=true
  // - IA9502 (REMEDIAL_CLASS, zero score 0/100) -> faculty WAHA call fails with secret/phone -> redacted error, retry_count=1, faculty_notified=false (isolated!)
  // - IA9503 (RETEST_REQUIRED, invalid phone) -> INVALID_OR_MISSING_PHONE
  // - IA9504 (RETEST_REQUIRED, missing phase2_student_contacts) -> MISSING_CONTACTS
  // - IA9505 (REMEDIAL_CLASS, faculty phone invalid) -> INVALID_OR_MISSING_PHONE
  const dbLive = makeWf7Db();
  const resLive = runWf7Simulated({
    inputs: [
      { test_id: 'SUN-WF7-01', ia_number: 'IA9501', is_absent: true, remedial_flag: 'RETEST_REQUIRED' },
      { id: 7002, test_id: 'SUN-WF7-01', ia_number: 'IA9502', marks_obtained: 0, max_marks: 100, percentage: 0, is_absent: false, remedial_flag: 'REMEDIAL_CLASS' },
      { id: 7003, test_id: 'SUN-WF7-01', ia_number: 'IA9503', is_absent: true, remedial_flag: 'RETEST_REQUIRED' },
      { id: 7004, test_id: 'SUN-WF7-01', ia_number: 'IA9504', is_absent: true, remedial_flag: 'RETEST_REQUIRED' },
      { id: 7005, test_id: 'SUN-WF7-01', ia_number: 'IA9505', marks_obtained: 30, max_marks: 100, percentage: 30, is_absent: false, remedial_flag: 'REMEDIAL_CLASS' },
    ],
    dbState: dbLive,
    env: { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'waha', WAHA_BASE_URL: 'http://waha:3000/' },
    wahaHandler: (li) => {
      if (li.json.ia_number === 'IA9502') {
        throw new Error('WAHA error postgres://pg:secret7@db/p2 for +919876543210');
      }
      return { id: `waha_wf7_${li.json.ia_number}` };
    },
  });

  assert.strictEqual(resLive.wahaCalls.length, 2);
  assert.strictEqual(resLive.wahaCalls[0].chatId, '919000000201@c.us');
  assert.strictEqual(resLive.wahaCalls[1].chatId, '919876543210@c.us');

  const a9501 = dbLive.remedialActions.find((a) => a.ia_number === 'IA9501');
  const a9502 = dbLive.remedialActions.find((a) => a.ia_number === 'IA9502');
  assert.strictEqual(a9501.parent_notified, true);
  assert.strictEqual(a9501.faculty_notified, false);
  assert.strictEqual(a9501.scheduled_date, null);
  assert.strictEqual(a9502.faculty_notified, false);
  assert.strictEqual(a9502.parent_notified, false);

  const d9502 = dbLive.dispatchLog.find((d) => d.ia_number === 'IA9502');
  assert.strictEqual(d9502.delivery_status, 'failed');
  assert.strictEqual(d9502.retry_count, 1);
  assert.ok(d9502.last_error.includes('[REDACTED_DB_URL]'));
  assert.ok(!d9502.last_error.includes('secret7'));
  assert.ok(!d9502.last_error.includes('9876543210'));

  const outByIa = Object.fromEntries(resLive.summary.outcomes.map((o) => [o.ia_number, o]));
  assert.strictEqual(outByIa.IA9501.outcome, 'SENT');
  assert.strictEqual(outByIa.IA9501.parent_notified, true);
  assert.strictEqual(outByIa.IA9502.outcome, 'GATEWAY_FAILED');
  assert.strictEqual(outByIa.IA9502.faculty_notified, false);
  assert.strictEqual(outByIa.IA9503.outcome, 'INVALID_OR_MISSING_PHONE');
  assert.strictEqual(outByIa.IA9504.outcome, 'MISSING_CONTACTS');
  assert.strictEqual(outByIa.IA9505.outcome, 'INVALID_OR_MISSING_PHONE');
  assert.strictEqual(resLive.summary.status, 'completed_with_failures');
  assert.ok(resLive.summary.error);

  // E. Duplicate / mixed batch idempotency: IA9501 skipped without overwriting action_id or resending;
  // new below-threshold IA9506 (under threshold=60) inserts and dispatches cleanly!
  dbLive.rawExamPolicy = { remedial_threshold_pct: 60 };
  const resMixedDup = runWf7Simulated({
    inputs: [
      { id: 7001, test_id: 'SUN-WF7-01', ia_number: 'IA9501', is_absent: true, remedial_flag: 'RETEST_REQUIRED' },
      { id: 7006, test_id: 'SUN-WF7-01', ia_number: 'IA9506', marks_obtained: 55, max_marks: 100, percentage: 55, is_absent: false, remedial_flag: 'REMEDIAL_CLASS' },
    ],
    dbState: dbLive,
    env: { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'waha', WAHA_BASE_URL: 'http://waha:3000' },
    wahaHandler: (li) => ({ id: `waha_wf7_${li.json.ia_number}` }),
  });
  assert.strictEqual(resMixedDup.wahaCalls.length, 1);
  assert.strictEqual(resMixedDup.summary.duplicate_skipped, 1);
  assert.strictEqual(resMixedDup.summary.sent, 1);
  assert.strictEqual(resMixedDup.summary.error, undefined);
  const dupOut = resMixedDup.summary.outcomes.find((o) => o.ia_number === 'IA9501');
  assert.strictEqual(dupOut.outcome, 'DUPLICATE_SKIPPED');
  assert.strictEqual(dupOut.created_new, false);
  assert.strictEqual(dupOut.action_id, a9501.id);
  assert.strictEqual(dupOut.parent_notified, true);
  const newOut = resMixedDup.summary.outcomes.find((o) => o.ia_number === 'IA9506');
  assert.strictEqual(newOut.outcome, 'SENT');
  assert.strictEqual(newOut.faculty_notified, true);

  // F. Genuine DB execution failure routes cleanly to WF8
  assert.throws(
    () =>
      runWf7Simulated({
        inputs: [{ id: 7001, test_id: 'SUN-WF7-01', ia_number: 'IA9501', is_absent: true, remedial_flag: 'RETEST_REQUIRED' }],
        dbState: dbLive,
        forcePolicyDbError: true,
      }),
    /WF8/
  );
});

// Stage 1 Regressions: IF v2.2 condition schemas, WF8 & core sanitization, and Post-Import Binding docs
runTest('All 33 IF nodes across WF1-WF7 use n8n IfV2 (typeVersion 2.2) parameter schema without legacy conditions.boolean', () => {
  const wfFiles = [
    'wf1_attendance_submission.json',
    'wf2_absentee_whatsapp_notifications.json',
    'wf3_low_attendance_monitoring.json',
    'wf4_sunday_exam_marks_processing.json',
    'wf5_pdf_scorecard_generation.json',
    'wf6_whatsapp_scorecard_dispatch.json',
    'wf7_retest_and_remedial_management.json',
  ];
  const seenConditionIds = new Set();
  let totalIfNodes = 0;

  for (const file of wfFiles) {
    const raw = fs.readFileSync(path.join(ROOT, 'workflows', file), 'utf8');
    const wf = parseStrictJsonNoDups(raw, file);
    for (const node of wf.nodes || []) {
      if (node.type !== 'n8n-nodes-base.if') continue;
      totalIfNodes += 1;
      assert.strictEqual(node.typeVersion, 2.2, `${file}:${node.id} must have typeVersion 2.2`);
      const params = node.parameters || {};
      assert.deepStrictEqual(params.options, {}, `${file}:${node.id} missing top-level options: {}`);
      const condRoot = params.conditions || {};
      assert.strictEqual(condRoot.boolean, undefined, `${file}:${node.id} must not retain legacy conditions.boolean`);
      assert.strictEqual(condRoot.combinator, 'and', `${file}:${node.id} combinator must be 'and'`);
      assert.deepStrictEqual(
        condRoot.options,
        { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 2 },
        `${file}:${node.id} invalid v2.2 conditions.options`
      );
      assert.ok(Array.isArray(condRoot.conditions) && condRoot.conditions.length === 1, `${file}:${node.id} must have 1 v2 condition`);
      const rule = condRoot.conditions[0];
      assert.ok(rule.id && !seenConditionIds.has(rule.id), `${file}:${node.id} condition id missing or duplicate`);
      seenConditionIds.add(rule.id);
      assert.ok(typeof rule.leftValue === 'string' && rule.leftValue.startsWith('={{ ') && rule.leftValue.endsWith(' }}'), `${file}:${node.id} invalid leftValue expression`);
      assert.strictEqual(rule.rightValue, '', `${file}:${node.id} rightValue must be empty string for boolean singleValue`);
      assert.deepStrictEqual(
        rule.operator,
        { type: 'boolean', operation: 'true', singleValue: true },
        `${file}:${node.id} invalid boolean operator`
      );
    }
  }
  assert.strictEqual(totalIfNodes, 33, 'Expected 33 IF nodes across WF1-WF7');
});

runTest('phase2_core.sanitizeTextAndContext redacts quoted/hyphenated secrets & Bearer/Basic auth while preserving ISO dates and IDs', () => {
  const payload = {
    message:
      'HTTP 401 {"x-api-key":"waha-live-key-999","X-Webhook-Secret":"hook-secret-888","Authorization":"Basic dXNlcjpwYXNz"} & Bearer jwt.token.sig postgres://u:pw@host:5432/db x-api-key=qs_key123&student=IA9001 date=2026-12-06 att=20261206-10-CBSE-REG-MATHEMATICS-S1-IA9001 alt=20261206-10_CBSE_REG-MATHEMATICS-S1-IA9001 test=SUN-MATH-10CBSE-20261206 exec=1234567890 ts=1765012345678 phone=+919876543210 jid=919000000001@c.us fmt=90000-00003',
    headers: {
      'x-api-key': 'header-api-key',
      'X-Webhook-Secret': 'header-hook-secret',
      authorization: 'Basic dXNlcjpwYXNz',
    },
    exam_date: '2026-12-06',
    attendance_id: '20261206-10-CBSE-REG-MATHEMATICS-S1-IA9001',
    test_id: 'SUN-MATH-10CBSE-20261206',
    execution_id: '1234567890',
    parent_phone: '09000000004',
  };

  const clean = core.sanitizeTextAndContext(payload);
  const serialized = JSON.stringify(clean);

  assert.ok(!serialized.includes('waha-live-key-999'));
  assert.ok(!serialized.includes('hook-secret-888'));
  assert.ok(!serialized.includes('dXNlcjpwYXNz'));
  assert.ok(!serialized.includes('jwt.token.sig'));
  assert.ok(!serialized.includes('qs_key123'));
  assert.ok(!serialized.includes('header-api-key'));
  assert.ok(!serialized.includes('header-hook-secret'));
  assert.ok(!serialized.includes('u:pw@host'));
  assert.ok(!serialized.includes('9876543210'));
  assert.ok(!serialized.includes('919000000001'));
  assert.ok(!serialized.includes('90000-00003'));
  assert.ok(!serialized.includes('09000000004'));

  assert.strictEqual(clean.headers['x-api-key'], '[REDACTED]');
  assert.strictEqual(clean.headers['X-Webhook-Secret'], '[REDACTED]');
  assert.strictEqual(clean.headers.authorization, '[REDACTED]');
  assert.strictEqual(clean.parent_phone, '******0004');

  // ISO dates, attendance IDs, test IDs, and numeric IDs must NOT be corrupted
  assert.strictEqual(clean.exam_date, '2026-12-06');
  assert.strictEqual(clean.attendance_id, '20261206-10-CBSE-REG-MATHEMATICS-S1-IA9001');
  assert.strictEqual(clean.test_id, 'SUN-MATH-10CBSE-20261206');
  assert.strictEqual(clean.execution_id, '1234567890');
  assert.ok(clean.message.includes('date=2026-12-06'));
  assert.ok(clean.message.includes('att=20261206-10-CBSE-REG-MATHEMATICS-S1-IA9001'));
  assert.ok(clean.message.includes('alt=20261206-10_CBSE_REG-MATHEMATICS-S1-IA9001'));
  assert.ok(clean.message.includes('test=SUN-MATH-10CBSE-20261206'));
  assert.ok(clean.message.includes('exec=1234567890'));
  assert.ok(clean.message.includes('ts=1765012345678'));
  assert.ok(clean.message.includes('phone=******3210'));
  assert.ok(clean.message.includes('jid=******0001@c.us'));
  assert.ok(clean.message.includes('fmt=******0003'));
});

runTest('WF8 wf8-sanitize Code node redacts quoted/hyphenated secrets & Bearer/Basic tokens while preserving dates and IDs', () => {
  const raw = fs.readFileSync(path.join(ROOT, 'workflows', 'wf8_error_handling_monitoring.json'), 'utf8');
  const wf8 = parseStrictJsonNoDups(raw, 'wf8_error_handling_monitoring.json');
  const sanitizeNode = (wf8.nodes || []).find((n) => n.id === 'wf8-sanitize');
  assert.ok(sanitizeNode && sanitizeNode.parameters && sanitizeNode.parameters.jsCode, 'Missing wf8-sanitize node');

  const runWf8Sanitize = new Function(
    '$input',
    sanitizeNode.parameters.jsCode
  );
  const inputEvent = {
    workflow: { id: 'wf8-test-caller', name: 'Phase 2 - WF4 Sunday Exam Marks Processing' },
    execution: {
      id: '1122334455',
      lastNodeExecuted: 'WhatsApp Adapter Send PDF',
      url: 'https://waha.local/api/sendFile?x-api-key=url-secret-123&session=default',
      mode: 'webhook',
      error: {
        message:
          'Request failed on 2026-12-06 for 20261206-10-CBSE-REG-MATHEMATICS-S1-IA9001 (test SUN-MATH-10CBSE-20261206, id=4567890123): {"x-api-key":"waha-key-1","X-Webhook-Secret":"wh-sec-2","Authorization":"Basic dXNlcjpwYXNz"} Authorization: Bearer secret.jwt.tok phone=+91 90000-00003',
        description:
          '{"headers":{"x-api-key":"desc-key","x-webhook-secret":"desc-hook","authorization":"Bearer desc.bearer"},"parent_phone":"+919876543210","exam_date":"2026-12-06","ts":"2026-12-06T10:30:05+05:30"}',
      },
    },
  };

  const out = runWf8Sanitize({ first: () => ({ json: inputEvent }) });
  assert.strictEqual(out.length, 1);
  const res = out[0].json;
  const serialized = JSON.stringify(res);

  assert.ok(!serialized.includes('url-secret-123'));
  assert.ok(!serialized.includes('waha-key-1'));
  assert.ok(!serialized.includes('wh-sec-2'));
  assert.ok(!serialized.includes('dXNlcjpwYXNz'));
  assert.ok(!serialized.includes('secret.jwt.tok'));
  assert.ok(!serialized.includes('desc-key'));
  assert.ok(!serialized.includes('desc-hook'));
  assert.ok(!serialized.includes('desc.bearer'));
  assert.ok(!serialized.includes('90000-00003'));
  assert.ok(!serialized.includes('9876543210'));

  assert.strictEqual(res.execution_id, '1122334455');
  assert.ok(res.error_message.includes('2026-12-06'));
  assert.ok(res.error_message.includes('20261206-10-CBSE-REG-MATHEMATICS-S1-IA9001'));
  assert.ok(res.error_message.includes('SUN-MATH-10CBSE-20261206'));
  assert.ok(res.error_message.includes('id=4567890123'));
  assert.ok(res.error_message.includes('******0003'));
  assert.ok(res.error_message.includes('Basic [REDACTED_TOKEN]'));
  assert.ok(res.error_message.includes('Bearer [REDACTED_TOKEN]'));
  assert.ok(res.sanitized_context.url.includes('x-api-key=[REDACTED]&session=default'));
  assert.ok(res.sanitized_context.details.includes('"exam_date":"2026-12-06"'));
  assert.ok(res.sanitized_context.details.includes('******3210'));
});

runTest('Post-import binding runbook documents WF1-WF7 Execute Workflow, WF8 errorWorkflow, Postgres, and Google Sheets bindings', () => {
  const docPath = path.join(ROOT, 'docs', 'POST_IMPORT_BINDING.md');
  assert.ok(fs.existsSync(docPath), 'docs/POST_IMPORT_BINDING.md must exist');
  const doc = fs.readFileSync(docPath, 'utf8');
  for (const requiredToken of [
    'POSTGRES_PHASE2_CREDENTIAL',
    'GOOGLE_SHEETS_CREDENTIAL',
    'WF8_ERROR_HANDLING_MONITORING',
    'wf1-call-wf2',
    'wf1-call-wf3',
    'wf4-call-wf5',
    'wf4-call-wf7',
    'wf5-call-wf6',
    'intellekt-testing',
  ]) {
    assert.ok(doc.includes(requiredToken), `POST_IMPORT_BINDING.md missing ${requiredToken}`);
  }
});

(async () => {
  for (const t of asyncTests) {
    try {
      await t.fn();
      passed += 1;
      console.log(`PASS: ${t.name}`);
    } catch (err) {
      failed += 1;
      console.error(`FAIL: ${t.name}\n  -> ${err.message}`);
    }
  }
  console.log(`\nSummary: ${passed} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
})();
, 'require', `'use strict';\n${simulated}`);
  };

  const runWf5Simulated = ({
    inputs,
    dbExamRows = [],
    env = { SCORECARD_TEMPLATE_PATH: path.join(ROOT, 'templates', 'scorecard.html') },
    gotenbergHandler = (item, idx) => {
      const decodedHtml = Buffer.from(item.binary.index_html.data, 'base64').toString('utf8');
      const iaMatch = decodedHtml.match(/IA Number<\/div><div class="value">([^<]+)<\/div>/);
      const testMatch = decodedHtml.match(/Test ID:\s*([^<]+)<\/div>/);
      return {
        json: {}, // n8n httpRequest responseFormat='file' strips upstream JSON!
        binary: {
          scorecard_pdf: {
            data: Buffer.from(`PDF::${testMatch ? testMatch[1] : '?'}::${iaMatch ? iaMatch[1] : idx}`).toString('base64'),
            mimeType: 'application/pdf',
            fileName: 'scorecard_pdf.pdf',
          },
        },
        pairedItem: { item: idx },
      };
    },
    dbErrorFor = () => null,
    wf6Handler = (singleItem) => ({ dispatched: true, ia_number: singleItem.json.ia_number }),
  }) => {
    const state = {
      'Classify & Filter Eligible Students': [],
      'Render Branded Scorecard HTML': [],
      'Pair Gotenberg PDF with Student Metadata': [],
      'Check Gotenberg PDF Results': [],
      'Expand Verified PDFs': [],
      'Reattach PDF Binary & Verify DB Update': [],
      'Check Postgres Update Results': [],
      'Expand Ready Payloads for WF6': [],
      'Trigger WF6 Scorecard Dispatch': [],
    };
    const makeDollar = () => (name) => {
      const list = state[name] || [];
      return {
        first: () => list[0],
        all: () => list,
      };
    };

    const renderedHtmls = [];
    const gotenbergCalls = [];
    const dbUpdateCalls = [];
    const wf6Calls = [];

    // 1. wf5-classify
    const classifyOut = compileNodeFn('wf5-classify')(
      { all: () => inputs.map((r) => ({ json: r })) },
      env,
      makeDollar(),
      require
    );
    state['Classify & Filter Eligible Students'] = classifyOut;

    if (classifyOut[0].json.has_eligible) {
      // 2. wf5-render-html
      const renderOut = compileNodeFn('wf5-render-html')(
        { all: () => classifyOut },
        env,
        makeDollar(),
        require
      );
      state['Render Branded Scorecard HTML'] = renderOut;

      const allRenderedOk = renderOut.length > 0 && renderOut.every((i) => i.json._render_ok === true);
      if (allRenderedOk) {
        for (const rItem of renderOut) {
          renderedHtmls.push({
            ia_number: rItem.json.ia_number,
            test_id: rItem.json.test_id,
            html: Buffer.from(rItem.binary.index_html.data, 'base64').toString('utf8'),
          });
        }

        // 3. wf5-gotenberg (continueOnFail: true, HTTP Request strips json)
        const gotenbergOut = renderOut.map((item, idx) => {
          gotenbergCalls.push(item.json.ia_number);
          try {
            return gotenbergHandler(item, idx);
          } catch (err) {
            return { json: { error: { message: err.message } }, pairedItem: { item: idx } };
          }
        });

        // 4. wf5-pair-pdf
        const pairedOut = compileNodeFn('wf5-pair-pdf')(
          { all: () => gotenbergOut },
          env,
          makeDollar(),
          require
        );
        state['Pair Gotenberg PDF with Student Metadata'] = pairedOut;

        // 5. wf5-check-pdf-ok -> wf5-pdf-ok-if
        const checkPdf = compileNodeFn('wf5-check-pdf-ok')(
          { all: () => pairedOut },
          env,
          makeDollar(),
          require
        );
        state['Check Gotenberg PDF Results'] = checkPdf;

        if (checkPdf[0].json.has_pdf_ok) {
          // 6. wf5-expand-pdf-ok
          const expandPdf = compileNodeFn('wf5-expand-pdf-ok')(
            { all: () => checkPdf },
            env,
            makeDollar(),
            require
          );
          state['Expand Verified PDFs'] = expandPdf;

          // 7. wf5-mark-pdf (Postgres UPDATE ... RETURNING with CTE driver, strips binary!)
          const dbOut = expandPdf.map((item, idx) => {
            const testId = item.json.test_id;
            const ia = item.json.ia_number;
            dbUpdateCalls.push({ test_id: testId, ia_number: ia });
            const forcedErr = dbErrorFor(item.json);
            if (forcedErr) {
              return { json: { error: { message: forcedErr } }, pairedItem: { item: idx } };
            }
            const match = dbExamRows.find(
              (r) => r.test_id === testId && r.ia_number === ia && r.is_absent === false
            );
            if (!match) {
              return {
                json: { db_updated: false, db_id: null, test_id: testId, ia_number: ia, pdf_generated: false },
                pairedItem: { item: idx },
              };
            }
            match.pdf_generated = true;
            return {
              json: { db_updated: true, db_id: match.id, test_id: testId, ia_number: ia, pdf_generated: true },
              pairedItem: { item: idx },
            };
          });

          // 8. wf5-reattach-pdf
          const reattachOut = compileNodeFn('wf5-reattach-pdf')(
            { all: () => dbOut },
            env,
            makeDollar(),
            require
          );
          state['Reattach PDF Binary & Verify DB Update'] = reattachOut;

          // 9. wf5-check-db-ok -> wf5-db-ok-if
          const checkDb = compileNodeFn('wf5-check-db-ok')(
            { all: () => reattachOut },
            env,
            makeDollar(),
            require
          );
          state['Check Postgres Update Results'] = checkDb;

          if (checkDb[0].json.has_ready_for_wf6) {
            // 10. wf5-expand-for-wf6
            const expandWf6 = compileNodeFn('wf5-expand-for-wf6')(
              { all: () => checkDb },
              env,
              makeDollar(),
              require
            );
            state['Expand Ready Payloads for WF6'] = expandWf6;

            // 11. wf5-call-wf6 (mode: 'each', continueOnFail: true)
            const wf6Out = expandWf6.map((singleItem, idx) => {
              wf6Calls.push(singleItem);
              try {
                return { json: wf6Handler(singleItem, idx), pairedItem: { item: idx } };
              } catch (err) {
                return { json: { error: { message: err.message } }, pairedItem: { item: idx } };
              }
            });
            state['Trigger WF6 Scorecard Dispatch'] = wf6Out;
          }
        }
      }
    }

    // 12. wf5-final-outcomes (executes strictly once)
    const outcomes = compileNodeFn('wf5-final-outcomes')(
      { all: () => [] },
      env,
      makeDollar(),
      require
    ).map((i) => i.json);

    return {
      outcomes,
      renderedHtmls,
      gotenbergCalls,
      dbUpdateCalls,
      wf6Calls,
    };
  };

  // 1. Single student succeeds end-to-end with metadata & binary preserved into WF6
  const db1 = [
    { id: 101, test_id: 'SUN-WF5-01', ia_number: 'IA9801', is_absent: false, pdf_generated: false },
  ];
  const res1 = runWf5Simulated({
    inputs: [
      {
        test_id: 'SUN-WF5-01',
        exam_date: '2026-09-20',
        ia_number: 'IA9801',
        student_name: 'Ananya Rao',
        class_name: '10',
        normalized_board: 'State Board',
        subject_name: 'Physics',
        subject_topic: 'Optics',
        marks_obtained: 90,
        max_marks: 100,
        is_absent: false,
        percentage: 90,
        batch_rank: 1,
        batch_average: 78.5,
        remedial_flag: 'NONE',
        trend_last_3: [],
      },
    ],
    dbExamRows: db1,
  });
  assert.strictEqual(res1.gotenbergCalls.length, 1);
  assert.strictEqual(res1.dbUpdateCalls.length, 1);
  assert.strictEqual(db1[0].pdf_generated, true);
  assert.strictEqual(res1.wf6Calls.length, 1);
  assert.strictEqual(res1.wf6Calls[0].json.ia_number, 'IA9801');
  assert.strictEqual(res1.wf6Calls[0].json.pdf_generated, true);
  assert.strictEqual(res1.wf6Calls[0].binary.scorecard_pdf.fileName, 'SUN-WF5-01_IA9801_scorecard.pdf');
  assert.strictEqual(
    Buffer.from(res1.wf6Calls[0].binary.scorecard_pdf.data, 'base64').toString('utf8'),
    'PDF::SUN-WF5-01::IA9801'
  );
  assert.strictEqual(res1.outcomes.length, 1);
  assert.strictEqual(res1.outcomes[0].outcome, 'SENT_TO_WF6');
  assert.strictEqual(res1.outcomes[0].error, undefined);

  // 2. Multiple students + absent excluded + correct 1:1 student-to-PDF association
  const dbMulti = [
    { id: 201, test_id: 'SUN-WF5-02', ia_number: 'IA9801', is_absent: false, pdf_generated: false },
    { id: 202, test_id: 'SUN-WF5-02', ia_number: 'IA9802', is_absent: true, pdf_generated: false },
    { id: 203, test_id: 'SUN-WF5-02', ia_number: 'IA9803', is_absent: false, pdf_generated: false },
    { id: 204, test_id: 'SUN-WF5-02', ia_number: 'IA9804', is_absent: false, pdf_generated: false },
  ];
  const resMulti = runWf5Simulated({
    inputs: [
      { test_id: 'SUN-WF5-02', exam_date: '2026-09-27', ia_number: 'IA9801', student_name: 'Student One', class_name: '10', normalized_board: 'CBSE', subject_name: 'Math', marks_obtained: 85, max_marks: 100, is_absent: false, percentage: 85, batch_rank: 1, batch_average: 65, remedial_flag: 'NONE', trend_last_3: [] },
      { test_id: 'SUN-WF5-02', exam_date: '2026-09-27', ia_number: 'IA9802', student_name: 'Absent Two', class_name: '10', normalized_board: 'CBSE', subject_name: 'Math', marks_obtained: null, max_marks: 100, is_absent: true, percentage: null, batch_rank: null, batch_average: 65, remedial_flag: 'RETEST_REQUIRED', trend_last_3: [] },
      { test_id: 'SUN-WF5-02', exam_date: '2026-09-27', ia_number: 'IA9803', student_name: 'Student Three', class_name: '10', normalized_board: 'CBSE', subject_name: 'Math', marks_obtained: 40, max_marks: 100, is_absent: false, percentage: 40, batch_rank: 3, batch_average: 65, remedial_flag: 'REMEDIAL_CLASS', trend_last_3: [] },
      { test_id: 'SUN-WF5-02', exam_date: '2026-09-27', ia_number: 'IA9804', student_name: 'Student Four', class_name: '10', normalized_board: 'CBSE', subject_name: 'Math', marks_obtained: 70, max_marks: 100, is_absent: false, percentage: 70, batch_rank: 2, batch_average: 65, remedial_flag: 'NONE', trend_last_3: [] },
    ],
    dbExamRows: dbMulti,
  });
  assert.deepStrictEqual(resMulti.gotenbergCalls, ['IA9801', 'IA9803', 'IA9804']);
  assert.deepStrictEqual(
    resMulti.wf6Calls.map((c) => c.json.ia_number),
    ['IA9801', 'IA9803', 'IA9804'],
    'All 3 present students reach WF6 and absent student IA9802 is excluded'
  );
  assert.strictEqual(dbMulti.find((r) => r.ia_number === 'IA9802').pdf_generated, false);
  for (const call of resMulti.wf6Calls) {
    const decodedPdf = Buffer.from(call.binary.scorecard_pdf.data, 'base64').toString('utf8');
    assert.strictEqual(decodedPdf, `PDF::SUN-WF5-02::${call.json.ia_number}`);
    assert.strictEqual(call.binary.scorecard_pdf.fileName, `SUN-WF5-02_${call.json.ia_number}_scorecard.pdf`);
  }

  // 3. Gotenberg failure for one student does NOT drop remaining students or falsely mark Postgres/WF6
  const dbGotFail = [
    { id: 301, test_id: 'SUN-WF5-03', ia_number: 'IA9801', is_absent: false, pdf_generated: false },
    { id: 302, test_id: 'SUN-WF5-03', ia_number: 'IA9802', is_absent: false, pdf_generated: false },
    { id: 303, test_id: 'SUN-WF5-03', ia_number: 'IA9803', is_absent: false, pdf_generated: false },
  ];
  const resGotFail = runWf5Simulated({
    inputs: [
      { test_id: 'SUN-WF5-03', exam_date: '2026-10-04', ia_number: 'IA9801', student_name: 'A', class_name: '10', normalized_board: 'CBSE', subject_name: 'Sci', marks_obtained: 80, max_marks: 100, is_absent: false, percentage: 80, batch_rank: 1, batch_average: 70, remedial_flag: 'NONE', trend_last_3: [] },
      { test_id: 'SUN-WF5-03', exam_date: '2026-10-04', ia_number: 'IA9802', student_name: 'B', class_name: '10', normalized_board: 'CBSE', subject_name: 'Sci', marks_obtained: 60, max_marks: 100, is_absent: false, percentage: 60, batch_rank: 2, batch_average: 70, remedial_flag: 'NONE', trend_last_3: [] },
      { test_id: 'SUN-WF5-03', exam_date: '2026-10-04', ia_number: 'IA9803', student_name: 'C', class_name: '10', normalized_board: 'CBSE', subject_name: 'Sci', marks_obtained: 70, max_marks: 100, is_absent: false, percentage: 70, batch_rank: 3, batch_average: 70, remedial_flag: 'NONE', trend_last_3: [] },
    ],
    dbExamRows: dbGotFail,
    gotenbergHandler: (item, idx) => {
      const html = Buffer.from(item.binary.index_html.data, 'base64').toString('utf8');
      if (html.includes('IA9802')) {
        throw new Error('Gotenberg 502 Bad Gateway');
      }
      const ia = html.includes('IA9801') ? 'IA9801' : 'IA9803';
      return {
        json: {},
        binary: { scorecard_pdf: { data: Buffer.from(`PDF::SUN-WF5-03::${ia}`).toString('base64'), mimeType: 'application/pdf', fileName: 'out.pdf' } },
        pairedItem: { item: idx },
      };
    },
  });
  assert.deepStrictEqual(resGotFail.dbUpdateCalls.map((d) => d.ia_number), ['IA9801', 'IA9803']);
  assert.deepStrictEqual(resGotFail.wf6Calls.map((c) => c.json.ia_number), ['IA9801', 'IA9803']);
  assert.strictEqual(dbGotFail.find((r) => r.ia_number === 'IA9802').pdf_generated, false);
  const gotErrOut = resGotFail.outcomes.find((o) => o.ia_number === 'IA9802');
  assert.strictEqual(gotErrOut.outcome, 'GOTENBERG_FAILED');
  assert.strictEqual(gotErrOut.test_id, 'SUN-WF5-03');
  assert.strictEqual(gotErrOut.pdf_generated, false);
  assert.ok(gotErrOut.error.includes('Gotenberg 502'));

  // 4. DB zero matched rows + DB error both fail safely without dispatching WF6, while valid student succeeds
  const dbErrCases = [
    { id: 401, test_id: 'SUN-WF5-04', ia_number: 'IA9801', is_absent: false, pdf_generated: false },
    // IA9802 intentionally missing from DB (0 rows matched)
    { id: 403, test_id: 'SUN-WF5-04', ia_number: 'IA9803', is_absent: false, pdf_generated: false },
  ];
  const resDbFail = runWf5Simulated({
    inputs: [
      { test_id: 'SUN-WF5-04', exam_date: '2026-10-11', ia_number: 'IA9801', student_name: 'Ok', class_name: '10', normalized_board: 'ICSE', subject_name: 'Eng', marks_obtained: 88, max_marks: 100, is_absent: false, percentage: 88, batch_rank: 1, batch_average: 80, remedial_flag: 'NONE', trend_last_3: [] },
      { test_id: 'SUN-WF5-04', exam_date: '2026-10-11', ia_number: 'IA9802', student_name: 'ZeroRows', class_name: '10', normalized_board: 'ICSE', subject_name: 'Eng', marks_obtained: 72, max_marks: 100, is_absent: false, percentage: 72, batch_rank: 2, batch_average: 80, remedial_flag: 'NONE', trend_last_3: [] },
      { test_id: 'SUN-WF5-04', exam_date: '2026-10-11', ia_number: 'IA9803', student_name: 'DbErr', class_name: '10', normalized_board: 'ICSE', subject_name: 'Eng', marks_obtained: 66, max_marks: 100, is_absent: false, percentage: 66, batch_rank: 3, batch_average: 80, remedial_flag: 'NONE', trend_last_3: [] },
    ],
    dbExamRows: dbErrCases,
    dbErrorFor: (j) => (j.ia_number === 'IA9803' ? 'DB write failed postgres://admin:secret@db.internal/p2' : null),
  });
  assert.deepStrictEqual(resDbFail.wf6Calls.map((c) => c.json.ia_number), ['IA9801']);
  const byIaDb = Object.fromEntries(resDbFail.outcomes.map((o) => [o.ia_number, o]));
  assert.strictEqual(byIaDb.IA9801.outcome, 'SENT_TO_WF6');
  assert.strictEqual(byIaDb.IA9802.outcome, 'DB_UPDATE_FAILED');
  assert.strictEqual(byIaDb.IA9802.pdf_generated, false);
  assert.strictEqual(byIaDb.IA9803.outcome, 'DB_UPDATE_FAILED');
  assert.strictEqual(byIaDb.IA9803.pdf_generated, false);
  assert.ok(byIaDb.IA9803.error.includes('[REDACTED_DB_URL]'));
  assert.ok(!byIaDb.IA9803.error.includes('secret'));

  // 5. Filename sanitization + HTML $&, quotes, and special character safety
  const dbSafe = [
    { id: 501, test_id: 'SUN/2026:10\\../Test 1?', ia_number: 'IA 98/01', is_absent: false, pdf_generated: false },
  ];
  const resSafe = runWf5Simulated({
    inputs: [
      {
        test_id: 'SUN/2026:10\\../Test 1?',
        exam_date: '2026-10-18',
        ia_number: ' IA 98/01 ',
        student_name: 'O\'Brien "$& $1" <script>alert(1)</script>',
        class_name: '10',
        normalized_board: 'State Board',
        subject_name: 'Physics & Chemistry',
        subject_topic: 'Work $$ $` & Energy',
        marks_obtained: 91,
        max_marks: 100,
        is_absent: false,
        percentage: 91,
        batch_rank: 1,
        batch_average: 91,
        remedial_flag: 'NONE',
        trend_last_3: [
          { exam_date: '2026-10-11', test_id: 'T&$1', subject_topic: 'Laws <1>', marks_obtained: 45, max_marks: 50, percentage: 90 },
        ],
      },
    ],
    dbExamRows: dbSafe,
    gotenbergHandler: (item, idx) => ({
      json: {},
      binary: { scorecard_pdf: { data: Buffer.from('PDF::SAFE').toString('base64'), mimeType: 'application/pdf', fileName: 'ignored.pdf' } },
      pairedItem: { item: idx },
    }),
  });
  assert.strictEqual(resSafe.wf6Calls.length, 1);
  const safeName = resSafe.wf6Calls[0].json.pdf_filename;
  assert.strictEqual(safeName, 'SUN_2026_10_Test_1_IA_98_01_scorecard.pdf');
  assert.ok(!/[\/\\:?<>*"'\s]/.test(safeName), `Unsafe characters leaked into filename: ${safeName}`);
  assert.ok(!safeName.includes('..'), `Parent traversal leaked into filename: ${safeName}`);
  assert.strictEqual(resSafe.wf6Calls[0].binary.scorecard_pdf.fileName, safeName);

  const renderedSafeHtml = resSafe.renderedHtmls[0].html;
  assert.ok(!renderedSafeHtml.includes('<script>'));
  assert.ok(renderedSafeHtml.includes('O&#39;Brien &quot;$&amp; $1&quot; &lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(renderedSafeHtml.includes('Work $$ $` &amp; Energy'));
  assert.ok(!renderedSafeHtml.includes('{{STUDENT_NAME}}'));

  // 6. All-absent input triggers 0 Gotenberg / DB / WF6 calls cleanly
  const resAllAbs = runWf5Simulated({
    inputs: [
      { test_id: 'SUN-ABS', ia_number: 'IA9809', is_absent: true },
      { test_id: 'SUN-ABS', ia_number: 'IA9810', marks_obtained: 'A' },
    ],
    dbExamRows: [],
  });
  assert.strictEqual(resAllAbs.gotenbergCalls.length, 0);
  assert.strictEqual(resAllAbs.dbUpdateCalls.length, 0);
  assert.strictEqual(resAllAbs.wf6Calls.length, 0);
  assert.strictEqual(resAllAbs.outcomes.length, 2);
  assert.ok(resAllAbs.outcomes.every((o) => o.outcome === 'SKIPPED_ABSENT' && !o.error));

  // 7. Single WF6 dispatch failure isolates per-student failure without blocking sibling students
  const dbWf6Fail = [
    { id: 601, test_id: 'SUN-WF5-06', ia_number: 'IA9801', is_absent: false, pdf_generated: false },
    { id: 602, test_id: 'SUN-WF5-06', ia_number: 'IA9802', is_absent: false, pdf_generated: false },
  ];
  const resWf6Partial = runWf5Simulated({
    inputs: [
      { test_id: 'SUN-WF5-06', exam_date: '2026-10-25', ia_number: 'IA9801', student_name: 'S1', class_name: '10', normalized_board: 'CBSE', subject_name: 'Math', marks_obtained: 78, max_marks: 100, is_absent: false, percentage: 78, batch_rank: 2, batch_average: 84, remedial_flag: 'NONE', trend_last_3: [] },
      { test_id: 'SUN-WF5-06', exam_date: '2026-10-25', ia_number: 'IA9802', student_name: 'S2', class_name: '10', normalized_board: 'CBSE', subject_name: 'Math', marks_obtained: 90, max_marks: 100, is_absent: false, percentage: 90, batch_rank: 1, batch_average: 84, remedial_flag: 'NONE', trend_last_3: [] },
    ],
    dbExamRows: dbWf6Fail,
    wf6Handler: (singleItem) => {
      if (singleItem.json.ia_number === 'IA9801') {
        throw new Error('WF6 WAHA dispatch failed');
      }
      return { dispatched: true, ia_number: singleItem.json.ia_number };
    },
  });
  assert.strictEqual(resWf6Partial.wf6Calls.length, 2);
  const wf6ByIa = Object.fromEntries(resWf6Partial.outcomes.map((o) => [o.ia_number, o]));
  assert.strictEqual(wf6ByIa.IA9801.outcome, 'WF6_DISPATCH_FAILED');
  assert.strictEqual(wf6ByIa.IA9801.sent_to_wf6, false);
  assert.ok(wf6ByIa.IA9801.error.includes('WF6 WAHA dispatch failed'));
  assert.strictEqual(wf6ByIa.IA9802.outcome, 'SENT_TO_WF6');
  assert.strictEqual(wf6ByIa.IA9802.sent_to_wf6, true);
  assert.strictEqual(wf6ByIa.IA9802.error, undefined);
});

// WF6 WhatsApp Scorecard Dispatch & Authenticated /whatsapp-status ACK Webhook
runTest('WF6 WhatsApp scorecard dispatch preserves binaries, processes multi-student/multi-recipient batches, enforces fail-closed dry-run/provider rules, records delivery/retries, and secures ACK webhook', () => {
  const wf6Raw = fs.readFileSync(path.join(ROOT, 'workflows', 'wf6_whatsapp_scorecard_dispatch.json'), 'utf8');
  // Strict recursive JSON parse enforcing zero duplicate object keys
  (() => {
    let pos = 0;
    const skipWs = () => {
      while (pos < wf6Raw.length && /[\s]/.test(wf6Raw[pos])) pos += 1;
    };
    const parseStr = () => {
      const start = pos;
      pos += 1; // opening "
      while (pos < wf6Raw.length) {
        const ch = wf6Raw[pos];
        if (ch === '\\') {
          pos += wf6Raw[pos + 1] === 'u' ? 6 : 2;
          continue;
        }
        if (ch === '"') {
          pos += 1;
          return JSON.parse(wf6Raw.slice(start, pos));
        }
        pos += 1;
      }
      throw new Error('Unterminated JSON string');
    };
    const parseVal = () => {
      skipWs();
      const ch = wf6Raw[pos];
      if (ch === '"') return parseStr();
      if (ch === '{') {
        pos += 1;
        const seen = new Set();
        skipWs();
        if (wf6Raw[pos] === '}') {
          pos += 1;
          return;
        }
        while (pos < wf6Raw.length) {
          skipWs();
          const key = parseStr();
          if (seen.has(key)) throw new Error(`Duplicate JSON key detected: "${key}"`);
          seen.add(key);
          skipWs();
          if (wf6Raw[pos] !== ':') throw new Error(`Expected ':' after "${key}"`);
          pos += 1;
          parseVal();
          skipWs();
          if (wf6Raw[pos] === '}') {
            pos += 1;
            return;
          }
          if (wf6Raw[pos] !== ',') throw new Error(`Expected ',' or '}' after "${key}"`);
          pos += 1;
        }
        throw new Error('Unterminated JSON object');
      }
      if (ch === '[') {
        pos += 1;
        skipWs();
        if (wf6Raw[pos] === ']') {
          pos += 1;
          return;
        }
        while (pos < wf6Raw.length) {
          parseVal();
          skipWs();
          if (wf6Raw[pos] === ']') {
            pos += 1;
            return;
          }
          if (wf6Raw[pos] !== ',') throw new Error('Expected "," or "]" in array');
          pos += 1;
        }
        throw new Error('Unterminated JSON array');
      }
      const m = /^(?:true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(wf6Raw.slice(pos));
      if (!m) throw new Error(`Unexpected token at ${pos}: ${wf6Raw.slice(pos, pos + 20)}`);
      pos += m[0].length;
    };
    parseVal();
    skipWs();
    assert.strictEqual(pos, wf6Raw.length, 'Trailing non-whitespace characters in WF6 JSON');
  })();

  const wf6 = JSON.parse(wf6Raw);
  const byId = Object.fromEntries(wf6.nodes.map((n) => [n.id, n]));
  const nodeIds = wf6.nodes.map((n) => n.id);
  const nodeNames = wf6.nodes.map((n) => n.name);
  assert.strictEqual(new Set(nodeIds).size, nodeIds.length, 'WF6 node IDs must be unique');
  assert.strictEqual(new Set(nodeNames).size, nodeNames.length, 'WF6 node names must be unique');
  const nodeNameSet = new Set(nodeNames);
  for (const n of wf6.nodes) {
    assert.ok(Array.isArray(n.position) && n.position.length === 2, `Invalid position on ${n.id}`);
    if (n.type === 'n8n-nodes-base.postgres') {
      assert.strictEqual(typeof n.parameters.query, 'string');
      assert.strictEqual(typeof n.parameters.options?.queryReplacement, 'string');
    }
  }
  for (const [src, conn] of Object.entries(wf6.connections)) {
    assert.ok(nodeNameSet.has(src), `Unknown connection source ${src}`);
    assert.deepStrictEqual(Object.keys(conn), ['main'], `Connection ${src} must only have main`);
    for (const branch of conn.main) {
      for (const edge of branch) {
        assert.ok(nodeNameSet.has(edge.node), `Unknown connection target ${edge.node} from ${src}`);
      }
    }
  }

  // Static checks
  assert.strictEqual(wf6.settings.errorWorkflow, 'WF8_ERROR_HANDLING_MONITORING');
  const firstRefs = wf6.nodes
    .filter((n) => n.id !== 'wf6-ack-auth')
    .filter((n) => JSON.stringify(n.parameters || {}).includes('$input.first()'));
  assert.deepStrictEqual(firstRefs.map((n) => n.id), [], 'WF6 dispatch nodes must not use $input.first()');
  assert.ok(
    !byId['wf6-expand'].parameters.jsCode.includes("$('Execute Workflow Trigger').first()"),
    'Prepare Parent & Student Envelopes must not collapse Trigger with .first()'
  );
  assert.ok(
    !byId['wf6-expand'].parameters.jsCode.includes("$('Expand Valid Student Inputs').first()"),
    'Prepare Parent & Student Envelopes must read all student items rather than .first()'
  );
  assert.strictEqual(byId['wf6-waha-pdf'].continueOnFail, true);
  assert.strictEqual(byId['wf6-record-dispatch'].continueOnFail, true);
  assert.strictEqual(byId['wf6-record-dispatch'].alwaysOutputData, true);
  assert.ok(byId['wf6-reserve'].parameters.query.includes('ON CONFLICT (idempotency_key) DO NOTHING'));
  assert.ok(byId['wf6-record-dispatch'].parameters.query.includes('delivery_status = CASE WHEN $3::text IS NULL THEN \'sent\' ELSE \'failed\' END'));

  const compileNodeFn = (nodeId) =>
    new Function('$input', '$env', '$', `'use strict';\n${byId[nodeId].parameters.jsCode}`);

  const makeWf6Db = () => ({
    contacts: [
      { ia_number: 'IA9901', parent_phone: '+91 90000-00101', student_phone: '09000000102' },
      { ia_number: 'IA9902', parent_phone: '9000000103', student_phone: null },
      { ia_number: 'IA9903', parent_phone: '12345', student_phone: '' }, // invalid phone
      // IA9904 intentionally missing from phase2_student_contacts
    ],
    dispatchLog: [],
  });

  const makePdfItem = ({ test_id, ia_number, student_name, subject_name = 'Physics', is_absent = false, pdfText }) => ({
    json: {
      test_id,
      ia_number,
      student_name,
      subject_name,
      is_absent,
      pdf_filename: `${test_id}_${ia_number}_scorecard.pdf`,
    },
    ...(pdfText
      ? {
        binary: {
          scorecard_pdf: {
            data: Buffer.from(pdfText, 'utf8').toString('base64'),
            mimeType: 'application/pdf',
            fileName: `${test_id}_${ia_number}_scorecard.pdf`,
          },
        },
      }
      : {}),
  });

  const runWf6Simulated = ({
    inputs,
    dbState,
    env = { WHATSAPP_DRY_RUN: 'true', WHATSAPP_PROVIDER: 'dry_run' },
    wahaHandler = () => {
      throw new Error('Unexpected live WAHA HTTP call in dry-run/blocked test');
    },
  }) => {
    const state = {
      'Execute Workflow Trigger': inputs,
      'Validate Incoming Scorecard Items': [],
      'Expand Valid Student Inputs': [],
      'Fetch Parent & Student Phones': [],
      'Prepare Parent & Student Envelopes': [],
      'Expand Recipients for Reservation': [],
      'Reserve Idempotent PDF Dispatch': [],
      'Filter Newly Reserved Dispatches & Reattach Binary': [],
      'Expand Live Sends with PDF Binary': [],
      'Pair Delivery Result with Dispatch ID': [],
      'Record PDF Delivery Result': [],
    };
    const makeDollar = () => (name) => {
      const list = state[name] || [];
      return {
        first: () => list[0],
        all: () => list,
      };
    };

    const wahaCalls = [];
    const ackCalls = [];

    // 1. Validate inputs
    const valOut = compileNodeFn('wf6-validate-inputs')(
      { all: () => inputs },
      env,
      makeDollar()
    );
    state['Validate Incoming Scorecard Items'] = valOut;

    if (valOut[0].json.has_valid_students) {
      // 2. Expand valid student inputs (carries binary.scorecard_pdf)
      const expStu = compileNodeFn('wf6-expand-students')(
        { all: () => valOut },
        env,
        makeDollar()
      );
      state['Expand Valid Student Inputs'] = expStu;

      // 3. Postgres contacts lookup (strips binary, preserves driver 1:1 row)
      const contactOut = expStu.map((si) => {
        const j = si.json;
        const c = dbState.contacts.find(
          (row) => row.ia_number.trim().toUpperCase() === j.ia_number.trim().toUpperCase()
        );
        return {
          json: {
            req_ia_number: j.ia_number,
            req_test_id: j.test_id,
            req_trigger_index: j._trigger_index,
            parent_phone: c ? c.parent_phone : null,
            student_phone: c ? c.student_phone : null,
            contact_found: Boolean(c),
          },
          // Postgres node explicitly has NO binary!
        };
      });
      state['Fetch Parent & Student Phones'] = contactOut;

      // 4. Prepare envelopes
      const prepOut = compileNodeFn('wf6-expand')(
        { all: () => contactOut },
        env,
        makeDollar()
      );
      state['Prepare Parent & Student Envelopes'] = prepOut;

      if (prepOut[0].json.has_reserve) {
        // 5. Expand recipients for reservation (re-attaches binary)
        const expRes = compileNodeFn('wf6-expand-reserve')(
          { all: () => prepOut },
          env,
          makeDollar()
        );
        state['Expand Recipients for Reservation'] = expRes;

        // 6. Postgres reserve (strips binary + returns CTE row)
        const resOut = expRes.map((ri) => {
          const j = ri.json;
          const existing = dbState.dispatchLog.find((d) => d.idempotency_key === j.idempotency_key);
          if (existing) {
            return {
              json: {
                reserved_new: false,
                dispatch_id: existing.id,
                delivery_status: existing.delivery_status,
                idempotency_key: j.idempotency_key,
                ia_number: j.ia_number,
                test_id: j.test_id,
                recipient_role: j.recipient_role,
                recipient_masked: j.recipient_masked,
                dry_run: j.dry_run,
              },
            };
          }
          const newRow = {
            id: dbState.dispatchLog.length + 1,
            idempotency_key: j.idempotency_key,
            workflow_name: 'WF6',
            ia_number: j.ia_number,
            recipient_role: j.recipient_role,
            recipient_phone_masked: j.recipient_masked,
            message_type: 'scorecard_pdf',
            gateway_provider: j.gateway_provider,
            gateway_message_id: null,
            delivery_status: j.dry_run ? 'dry_run' : 'pending',
            retry_count: 0,
            last_error: null,
            sent_at: null,
            delivered_at: null,
          };
          dbState.dispatchLog.push(newRow);
          return {
            json: {
              reserved_new: true,
              dispatch_id: newRow.id,
              delivery_status: newRow.delivery_status,
              idempotency_key: j.idempotency_key,
              ia_number: j.ia_number,
              test_id: j.test_id,
              recipient_role: j.recipient_role,
              recipient_masked: j.recipient_masked,
              dry_run: j.dry_run,
            },
          };
        });
        state['Reserve Idempotent PDF Dispatch'] = resOut;

        // 7. Filter newly reserved & verify binary
        const filtOut = compileNodeFn('wf6-filter-reserved')(
          { all: () => resOut },
          env,
          makeDollar()
        );
        state['Filter Newly Reserved Dispatches & Reattach Binary'] = filtOut;

        if (filtOut[0].json.has_live_sends) {
          // 8. Expand live sends with binary
          const expLive = compileNodeFn('wf6-expand-live')(
            { all: () => filtOut },
            env,
            makeDollar()
          );
          state['Expand Live Sends with PDF Binary'] = expLive;

          // 9. WAHA send PDF (continueOnFail: true)
          const wahaOut = expLive.map((li, idx) => {
            assert.ok(li.binary && li.binary.scorecard_pdf && li.binary.scorecard_pdf.data, 'Live send must retain binary.scorecard_pdf');
            const payload = {
              session: env.WAHA_SESSION || 'default',
              chatId: li.json.recipient_e164.replace('+', '') + '@c.us',
              file: {
                mimetype: li.binary.scorecard_pdf.mimeType || 'application/pdf',
                filename: li.json.pdf_filename,
                data: li.binary.scorecard_pdf.data,
              },
              caption: `Intellekt Academy Scorecard - ${li.json.subject_name} (${li.json.test_id})`,
              meta: { ia_number: li.json.ia_number, test_id: li.json.test_id, role: li.json.recipient_role },
            };
            wahaCalls.push(payload);
            try {
              return { json: wahaHandler(li, payload, idx), pairedItem: { item: idx } };
            } catch (err) {
              return { json: { error: { message: err.message } }, pairedItem: { item: idx } };
            }
          });

          // 10. Pair delivery result
          const pairDel = compileNodeFn('wf6-pair-delivery')(
            { all: () => wahaOut },
            env,
            makeDollar()
          );
          state['Pair Delivery Result with Dispatch ID'] = pairDel;

          // 11. Record PDF delivery result in Postgres
          const dbRec = pairDel.map((p) => {
            const j = p.json;
            const row = dbState.dispatchLog.find((d) => d.id === j.dispatch_id);
            assert.ok(row, `Dispatch row ${j.dispatch_id} must exist`);
            if (j.sanitized_error === null) {
              row.delivery_status = 'sent';
              row.gateway_message_id = j.gateway_message_id || row.gateway_message_id;
              row.sent_at = new Date().toISOString();
              row.last_error = null;
            } else {
              row.delivery_status = 'failed';
              row.retry_count += 1;
              row.last_error = j.sanitized_error;
            }
            return { json: { dispatch_id: row.id, ...row } };
          });
          state['Record PDF Delivery Result'] = dbRec;
        }
      }
    }

    const summaryOut = compileNodeFn('wf6-summary')(
      { all: () => [] },
      env,
      makeDollar()
    );
    return {
      summary: summaryOut[0].json,
      wahaCalls,
      ackCalls,
    };
  };

  const runWf6AckWebhook = ({ headers = {}, body, env = { PHASE2_WEBHOOK_SECRET: 'ack-secret' }, dbState }) => {
    const authOut = compileNodeFn('wf6-ack-auth')(
      { first: () => ({ json: { headers, body } }), all: () => [{ json: { headers, body } }] },
      env,
      () => ({ first: () => undefined, all: () => [] })
    );
    const j = authOut[0].json;
    if (!j._authorized) {
      return { httpStatus: 401, body: { status: 'unauthorized' }, dbQueries: 0 };
    }
    if (!j._valid) {
      return { httpStatus: 400, body: j.body, dbQueries: 0 };
    }
    const row = dbState.dispatchLog.find((d) => d.gateway_message_id === j.gateway_message_id);
    if (!row) {
      return {
        httpStatus: 404,
        body: { status: 'not_found', error: 'No matching dispatch record updated for gateway_message_id' },
        dbQueries: 1,
      };
    }
    row.delivery_status = j.ack_status;
    if (['delivered', 'read'].includes(j.ack_status) && !row.delivered_at) {
      row.delivered_at = new Date().toISOString();
    }
    if (j.ack_status === 'sent' && !row.sent_at) {
      row.sent_at = new Date().toISOString();
    }
    return {
      httpStatus: 200,
      body: {
        status: 'ack_recorded',
        dispatch_id: row.id,
        gateway_message_id: row.gateway_message_id,
        delivery_status: row.delivery_status,
      },
      dbQueries: 1,
    };
  };

  // A. Fail-closed dry-run & provider enforcement (0 HTTP calls across default dry-run, provider=dry_run, missing/unsupported provider, missing WAHA URL)
  const dbSafety = makeWf6Db();
  const singleValidInput = [
    makePdfItem({ test_id: 'SUN-WF6-01', ia_number: 'IA9901', student_name: 'Student A', pdfText: 'PDF_DATA_IA9901' }),
  ];

  // Default env (WHATSAPP_DRY_RUN unset -> defaults true)
  const rDefaultDry = runWf6Simulated({ inputs: singleValidInput, dbState: makeWf6Db(), env: {} });
  assert.strictEqual(rDefaultDry.wahaCalls.length, 0);
  assert.strictEqual(rDefaultDry.summary.dry_run, true);
  assert.strictEqual(rDefaultDry.summary.dry_run_count, 2);

  // WHATSAPP_DRY_RUN='false' but WHATSAPP_PROVIDER='dry_run'
  const rProvDry = runWf6Simulated({
    inputs: singleValidInput,
    dbState: dbSafety,
    env: { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'dry_run', WAHA_BASE_URL: 'http://waha:3000' },
  });
  assert.strictEqual(rProvDry.wahaCalls.length, 0);
  assert.strictEqual(rProvDry.summary.dry_run, true);
  assert.strictEqual(rProvDry.summary.dry_run_count, 2);

  // Missing or unsupported provider with WHATSAPP_DRY_RUN='false' -> LIVE_SEND_BLOCKED, 0 HTTP calls
  for (const envBadProv of [
    { WHATSAPP_DRY_RUN: 'false', WAHA_BASE_URL: 'http://waha:3000' },
    { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'twilio', WAHA_BASE_URL: 'http://waha:3000' },
    { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'waha', WAHA_BASE_URL: '' },
  ]) {
    const rBlk = runWf6Simulated({
      inputs: singleValidInput,
      dbState: makeWf6Db(),
      env: envBadProv,
    });
    assert.strictEqual(rBlk.wahaCalls.length, 0, 'Must never call WAHA HTTP when provider/URL invalid');
    assert.strictEqual(rBlk.summary.blocked, 2);
    assert.ok(rBlk.summary.outcomes.every((o) => o.outcome === 'LIVE_SEND_BLOCKED'));
    assert.ok(rBlk.summary.error);
  }

  // B. Multi-student + multi-recipient + binary preservation + 0-prefix phone normalization + partial contact + error isolation
  const dbLive = makeWf6Db();
  const multiInputs = [
    makePdfItem({ test_id: 'SUN-WF6-LIVE', ia_number: 'IA9901', student_name: 'Student A', pdfText: 'PDF::IA9901' }),
    makePdfItem({ test_id: 'SUN-WF6-LIVE', ia_number: 'IA9902', student_name: 'Student B', pdfText: 'PDF::IA9902' }),
    makePdfItem({ test_id: 'SUN-WF6-LIVE', ia_number: 'IA9903', student_name: 'BadPhone', pdfText: 'PDF::IA9903' }),
    makePdfItem({ test_id: 'SUN-WF6-LIVE', ia_number: 'IA9904', student_name: 'NoContact', pdfText: 'PDF::IA9904' }),
  ];

  // 1st run: IA9901 parent fails WAHA (error includes secret + phone -> must redact), IA9901 student & IA9902 parent succeed
  const resLive = runWf6Simulated({
    inputs: multiInputs,
    dbState: dbLive,
    env: { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'waha', WAHA_BASE_URL: 'http://waha:3000/' },
    wahaHandler: (li) => {
      if (li.json.ia_number === 'IA9901' && li.json.recipient_role === 'parent') {
        throw new Error('WAHA timeout postgres://pg:supersecret@db/p2 for +919000000101');
      }
      return { id: `msg_${li.json.ia_number}_${li.json.recipient_role}` };
    },
  });

  // Assert exact PDF binaries & recipients reached WAHA without cross-student contamination
  assert.strictEqual(resLive.wahaCalls.length, 3); // IA9901 parent, IA9901 student, IA9902 parent
  const call9901Student = resLive.wahaCalls.find(
    (c) => c.meta.ia_number === 'IA9901' && c.meta.role === 'student'
  );
  const call9902Parent = resLive.wahaCalls.find(
    (c) => c.meta.ia_number === 'IA9902' && c.meta.role === 'parent'
  );
  assert.strictEqual(call9901Student.chatId, '919000000102@c.us'); // 09000000102 normalized!
  assert.strictEqual(call9901Student.file.filename, 'SUN-WF6-LIVE_IA9901_scorecard.pdf');
  assert.strictEqual(Buffer.from(call9901Student.file.data, 'base64').toString('utf8'), 'PDF::IA9901');
  assert.strictEqual(call9902Parent.chatId, '919000000103@c.us');
  assert.strictEqual(call9902Parent.file.filename, 'SUN-WF6-LIVE_IA9902_scorecard.pdf');
  assert.strictEqual(Buffer.from(call9902Parent.file.data, 'base64').toString('utf8'), 'PDF::IA9902');

  // Verify DB persistence: sent vs failed + retry_count + redacted last_error
  const d9901Parent = dbLive.dispatchLog.find((d) => d.ia_number === 'IA9901' && d.recipient_role === 'parent');
  const d9901Student = dbLive.dispatchLog.find((d) => d.ia_number === 'IA9901' && d.recipient_role === 'student');
  const d9902Parent = dbLive.dispatchLog.find((d) => d.ia_number === 'IA9902' && d.recipient_role === 'parent');
  assert.strictEqual(d9901Parent.delivery_status, 'failed');
  assert.strictEqual(d9901Parent.retry_count, 1);
  assert.strictEqual(d9901Parent.sent_at, null);
  assert.strictEqual(d9901Parent.gateway_message_id, null);
  assert.ok(d9901Parent.last_error.includes('[REDACTED_DB_URL]'));
  assert.ok(!d9901Parent.last_error.includes('supersecret'));
  assert.ok(!d9901Parent.last_error.includes('9000000101'));
  assert.strictEqual(d9901Student.delivery_status, 'sent');
  assert.strictEqual(d9901Student.gateway_message_id, 'msg_IA9901_student');
  assert.ok(d9901Student.sent_at);
  assert.strictEqual(d9902Parent.delivery_status, 'sent');
  assert.strictEqual(d9902Parent.gateway_message_id, 'msg_IA9902_parent');

  // Structured outcomes for invalid phones & missing contacts
  assert.strictEqual(resLive.summary.sent, 2);
  assert.ok(resLive.summary.outcomes.some((o) => o.ia_number === 'IA9903' && o.outcome === 'INVALID_OR_MISSING_PHONE'));
  assert.ok(resLive.summary.outcomes.some((o) => o.ia_number === 'IA9904' && o.outcome === 'MISSING_CONTACTS'));
  assert.ok(resLive.summary.outcomes.some((o) => o.ia_number === 'IA9902' && o.recipient_role === 'student' && o.outcome === 'NO_PHONE_SKIPPED'));

  // C. Partial-conflict & duplicate idempotency: IA9901 duplicated (0 live calls), IA9902 already has parent reserved
  // plus add IA9902 student phone so only the newly reserved recipient sends without mis-pairing!
  dbLive.contacts.find((c) => c.ia_number === 'IA9902').student_phone = '9000000104';
  const resPartialConflict = runWf6Simulated({
    inputs: [
      makePdfItem({ test_id: 'SUN-WF6-LIVE', ia_number: 'IA9901', student_name: 'Student A', pdfText: 'PDF::IA9901' }),
      makePdfItem({ test_id: 'SUN-WF6-LIVE', ia_number: 'IA9902', student_name: 'Student B', pdfText: 'PDF::IA9902' }),
    ],
    dbState: dbLive,
    env: { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'waha', WAHA_BASE_URL: 'http://waha:3000' },
    wahaHandler: (li) => ({ id: `msg_${li.json.ia_number}_${li.json.recipient_role}` }),
  });
  assert.strictEqual(resPartialConflict.wahaCalls.length, 1, 'Only newly reserved IA9902 student sends');
  assert.strictEqual(resPartialConflict.wahaCalls[0].chatId, '919000000104@c.us');
  assert.strictEqual(Buffer.from(resPartialConflict.wahaCalls[0].file.data, 'base64').toString('utf8'), 'PDF::IA9902');
  assert.strictEqual(resPartialConflict.summary.duplicate_skipped, 3);
  assert.strictEqual(resPartialConflict.summary.sent, 1);

  // D. /whatsapp-status ACK webhook security, validation, matched vs 404
  assert.strictEqual(
    runWf6AckWebhook({
      headers: {},
      body: { gateway_message_id: 'msg_IA9902_parent', ack_status: 'delivered' },
      dbState: dbLive,
    }).httpStatus,
    401
  );
  assert.strictEqual(
    runWf6AckWebhook({
      headers: { 'x-webhook-secret': 'ack-secret' },
      body: { gateway_message_id: 'msg_IA9902_parent', ack_status: 'delivered' },
      env: { PHASE2_WEBHOOK_SECRET: '' },
      dbState: dbLive,
    }).httpStatus,
    401
  );
  assert.strictEqual(
    runWf6AckWebhook({
      headers: { 'x-webhook-secret': 'wrong' },
      body: { gateway_message_id: 'msg_IA9902_parent', ack_status: 'delivered' },
      dbState: dbLive,
    }).httpStatus,
    401
  );

  // Invalid payloads -> 400 (0 DB queries)
  for (const badAck of [
    null,
    [],
    { ack_status: 'delivered' },
    { gateway_message_id: '   ', ack_status: 'delivered' },
    { gateway_message_id: 'msg_IA9902_parent', ack_status: 'queued' },
    { gateway_message_id: 'msg_IA9902_parent', ack_status: 'dry_run' },
  ]) {
    const res400 = runWf6AckWebhook({
      headers: { 'x-webhook-secret': 'ack-secret' },
      body: badAck,
      dbState: dbLive,
    });
    assert.strictEqual(res400.httpStatus, 400);
    assert.strictEqual(res400.body.status, 'validation_error');
    assert.strictEqual(res400.dbQueries, 0);
  }

  // Unknown gateway_message_id -> 404 (not 200 ack_recorded)
  const res404 = runWf6AckWebhook({
    headers: { 'x-webhook-secret': 'ack-secret' },
    body: { gateway_message_id: 'msg_UNKNOWN_999', ack_status: 'delivered' },
    dbState: dbLive,
  });
  assert.strictEqual(res404.httpStatus, 404);
  assert.strictEqual(res404.body.status, 'not_found');

  // Valid ACK -> 200 & updates delivered_at / delivery_status
  const res200 = runWf6AckWebhook({
    headers: { 'X-Webhook-Secret': 'ack-secret' },
    body: { gateway_message_id: 'msg_IA9902_parent', ack_status: 'delivered' },
    dbState: dbLive,
  });
  assert.strictEqual(res200.httpStatus, 200);
  assert.strictEqual(res200.body.status, 'ack_recorded');
  assert.strictEqual(d9902Parent.delivery_status, 'delivered');
  assert.ok(d9902Parent.delivered_at);
});

// WF7 Re-test & Remedial Management (Validation, Policy Threshold, Idempotent Action CTE, Parent/Faculty Contacts, Safe WAHA Adapter, Action Flags, WF4/WF8 Integration)
runTest('WF7 re-test and remedial management enforces eligibility rules, idempotency, real parent/faculty contacts, fail-closed WhatsApp safety, per-recipient isolation, and structured WF4 outcomes', () => {
  const wf7Raw = fs.readFileSync(path.join(ROOT, 'workflows', 'wf7_retest_and_remedial_management.json'), 'utf8');
  const parseStrictJsonNoDups = (rawText) => {
    let pos = 0;
    const skipWs = () => {
      while (pos < rawText.length && /[\s]/.test(rawText[pos])) pos += 1;
    };
    const parseStr = () => {
      const start = pos;
      pos += 1;
      while (pos < rawText.length) {
        const ch = rawText[pos];
        if (ch === '\\') {
          pos += rawText[pos + 1] === 'u' ? 6 : 2;
          continue;
        }
        if (ch === '"') {
          pos += 1;
          return JSON.parse(rawText.slice(start, pos));
        }
        pos += 1;
      }
      throw new Error('Unterminated JSON string');
    };
    const parseVal = () => {
      skipWs();
      const ch = rawText[pos];
      if (ch === '"') return parseStr();
      if (ch === '{') {
        pos += 1;
        const obj = {};
        const seen = new Set();
        skipWs();
        if (rawText[pos] === '}') {
          pos += 1;
          return obj;
        }
        while (pos < rawText.length) {
          skipWs();
          const key = parseStr();
          if (seen.has(key)) throw new Error(`Duplicate JSON key: "${key}"`);
          seen.add(key);
          skipWs();
          if (rawText[pos] !== ':') throw new Error(`Expected ':' after "${key}"`);
          pos += 1;
          obj[key] = parseVal();
          skipWs();
          if (rawText[pos] === '}') {
            pos += 1;
            return obj;
          }
          if (rawText[pos] !== ',') throw new Error(`Expected ',' or '}' after "${key}"`);
          pos += 1;
        }
        throw new Error('Unterminated JSON object');
      }
      if (ch === '[') {
        pos += 1;
        const arr = [];
        skipWs();
        if (rawText[pos] === ']') {
          pos += 1;
          return arr;
        }
        while (pos < rawText.length) {
          arr.push(parseVal());
          skipWs();
          if (rawText[pos] === ']') {
            pos += 1;
            return arr;
          }
          if (rawText[pos] !== ',') throw new Error('Expected "," or "]" in array');
          pos += 1;
        }
        throw new Error('Unterminated JSON array');
      }
      const m = /^(?:true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(rawText.slice(pos));
      if (!m) throw new Error(`Malformed JSON near "${rawText.slice(pos, pos + 20)}"`);
      pos += m[0].length;
      return JSON.parse(m[0]);
    };
    const out = parseVal();
    skipWs();
    if (pos !== rawText.length) throw new Error('Trailing characters after JSON root');
    return out;
  };

  // Verify strict JSON validator rejects malformed JSON and duplicate keys, and accepts saved WF7 file
  assert.throws(() => parseStrictJsonNoDups('{"bad": [1, 2}'), /Expected|Malformed/);
  assert.throws(() => parseStrictJsonNoDups('{"a": 1, "a": 2}'), /Duplicate JSON key: "a"/);
  const wf7 = parseStrictJsonNoDups(wf7Raw);
  const byId = Object.fromEntries(wf7.nodes.map((n) => [n.id, n]));

  // Static checks
  assert.strictEqual(wf7.settings.errorWorkflow, 'WF8_ERROR_HANDLING_MONITORING');
  assert.ok(!wf7Raw.includes('******0000'), 'WF7 must not hardcode fake phone ******0000');
  assert.strictEqual(new Set(wf7.nodes.map((n) => n.id)).size, wf7.nodes.length);
  assert.strictEqual(new Set(wf7.nodes.map((n) => n.name)).size, wf7.nodes.length);
  const nodeNameSet = new Set(wf7.nodes.map((n) => n.name));
  for (const n of wf7.nodes) {
    assert.ok(Array.isArray(n.position) && n.position.length === 2, `Invalid position on ${n.id}`);
  }

  // 1. Verify actual saved WF7 connections, branches & IF conditions
  const expectedConnections = {
    'Execute Workflow Trigger': [['Fetch Authoritative Exam Policy']],
    'Fetch Authoritative Exam Policy': [['Validate Student Eligibility & Safety Config']],
    'Validate Student Eligibility & Safety Config': [['Has Eligible Remedial/Retest Records?']],
    'Has Eligible Remedial/Retest Records?': [
      ['Expand Eligible Action Items'],
      ['Summarize WF7 Outcomes'],
    ],
    'Expand Eligible Action Items': [['Create Idempotent Remedial/Retest Record']],
    'Create Idempotent Remedial/Retest Record': [['Prepare Parent & Faculty Notifications']],
    'Prepare Parent & Faculty Notifications': [['Any Notifications to Reserve?']],
    'Any Notifications to Reserve?': [
      ['Expand Notification Reservations'],
      ['Summarize WF7 Outcomes'],
    ],
    'Expand Notification Reservations': [['Reserve Idempotent Remedial Alert']],
    'Reserve Idempotent Remedial Alert': [['Filter Newly Reserved Notifications']],
    'Filter Newly Reserved Notifications': [['Live Send Enabled (Not Dry Run)?']],
    'Live Send Enabled (Not Dry Run)?': [
      ['Expand Live Notifications'],
      ['Summarize WF7 Outcomes'],
    ],
    'Expand Live Notifications': [['WhatsApp Adapter Send Remedial Alert']],
    'WhatsApp Adapter Send Remedial Alert': [['Pair Remedial Delivery Result']],
    'Pair Remedial Delivery Result': [['Record Remedial Delivery & Action Flags']],
    'Record Remedial Delivery & Action Flags': [['Summarize WF7 Outcomes']],
  };
  assert.deepStrictEqual(
    Object.keys(wf7.connections).sort(),
    Object.keys(expectedConnections).sort(),
    'WF7 connection sources must match expected workflow topology exactly'
  );
  for (const [src, expectedBranches] of Object.entries(expectedConnections)) {
    assert.ok(nodeNameSet.has(src), `Connection source missing from nodes: ${src}`);
    const connObj = wf7.connections[src];
    assert.deepStrictEqual(Object.keys(connObj), ['main'], `Connection ${src} must contain only main`);
    const actualBranches = connObj.main.map((branch) =>
      branch.map((edge) => {
        assert.ok(nodeNameSet.has(edge.node), `Connection target missing from nodes: ${edge.node}`);
        assert.strictEqual(edge.type, 'main');
        assert.strictEqual(edge.index, 0);
        return edge.node;
      })
    );
    assert.deepStrictEqual(actualBranches, expectedBranches, `Branch mismatch on ${src}`);
  }
  assert.strictEqual(wf7.connections['Summarize WF7 Outcomes'], undefined, 'Summarize WF7 Outcomes must be terminal');
  assert.strictEqual(byId['wf7-flag-if'].parameters.conditions.conditions[0].leftValue, '={{ $json.has_eligible }}');
  assert.strictEqual(byId['wf7-has-reserve-if'].parameters.conditions.conditions[0].leftValue, '={{ $json.has_reserve }}');
  assert.strictEqual(byId['wf7-live-if'].parameters.conditions.conditions[0].leftValue, '={{ $json.has_live_sends }}');

  const extractSqlPlaceholders = (sql) => {
    const nums = [...new Set((sql.match(/\$\d+/g) || []).map((t) => Number(t.slice(1))))].sort((a, b) => a - b);
    return nums;
  };
  const extractN8nArrayBindings = (expr) => {
    assert.ok(typeof expr === 'string' && expr.startsWith('={{ [') && expr.endsWith('] }}'), `Expected n8n array expression, got ${expr}`);
    return expr.slice(5, -4).split(',').map((s) => s.trim());
  };

  // 2. Verify actual Postgres queryReplacement bindings match SQL $1..$N placeholders verbatim (safe static checks)
  assert.strictEqual(byId['wf7-load-policy'].executeOnce, true);
  assert.ok(byId['wf7-load-policy'].parameters.query.includes("config_key = 'exam_policy'"));
  assert.deepStrictEqual(extractSqlPlaceholders(byId['wf7-load-policy'].parameters.query), []);

  // wf7-insert-action: $1..$9
  assert.deepStrictEqual(
    extractSqlPlaceholders(byId['wf7-insert-action'].parameters.query),
    [1, 2, 3, 4, 5, 6, 7, 8, 9],
    'wf7-insert-action SQL must bind $1..$9'
  );
  assert.strictEqual(
    byId['wf7-insert-action'].parameters.options.queryReplacement,
    '={{ [$json.exam_result_id, $json.test_id, $json.ia_number, $json.remedial_flag, $json.subject_name || null, $json._input_index, $json.is_absent, $json.percentage, $json.policy_threshold] }}'
  );
  assert.deepStrictEqual(
    extractN8nArrayBindings(byId['wf7-insert-action'].parameters.options.queryReplacement),
    [
      '$json.exam_result_id',
      '$json.test_id',
      '$json.ia_number',
      '$json.remedial_flag',
      '$json.subject_name || null',
      '$json._input_index',
      '$json.is_absent',
      '$json.percentage',
      '$json.policy_threshold',
    ]
  );

  // wf7-log-notify: $1..$8
  assert.deepStrictEqual(
    extractSqlPlaceholders(byId['wf7-log-notify'].parameters.query),
    [1, 2, 3, 4, 5, 6, 7, 8],
    'wf7-log-notify SQL must bind $1..$8'
  );
  assert.strictEqual(
    byId['wf7-log-notify'].parameters.options.queryReplacement,
    "={{ [$json.idempotency_key, $json.ia_number, $json.recipient_role, $json.recipient_masked, $json.message_type, $json.gateway_provider, $json.dry_run ? 'dry_run' : 'pending', $json.action_id] }}"
  );
  assert.deepStrictEqual(
    extractN8nArrayBindings(byId['wf7-log-notify'].parameters.options.queryReplacement),
    [
      '$json.idempotency_key',
      '$json.ia_number',
      '$json.recipient_role',
      '$json.recipient_masked',
      '$json.message_type',
      '$json.gateway_provider',
      "$json.dry_run ? 'dry_run' : 'pending'",
      '$json.action_id',
    ]
  );

  // wf7-record-delivery: $1..$5
  assert.deepStrictEqual(
    extractSqlPlaceholders(byId['wf7-record-delivery'].parameters.query),
    [1, 2, 3, 4, 5],
    'wf7-record-delivery SQL must bind $1..$5'
  );
  assert.strictEqual(
    byId['wf7-record-delivery'].parameters.options.queryReplacement,
    '={{ [$json.dispatch_id, $json.gateway_message_id, $json.sanitized_error, $json.action_id, $json.recipient_role] }}'
  );
  assert.deepStrictEqual(
    extractN8nArrayBindings(byId['wf7-record-delivery'].parameters.options.queryReplacement),
    [
      '$json.dispatch_id',
      '$json.gateway_message_id',
      '$json.sanitized_error',
      '$json.action_id',
      '$json.recipient_role',
    ]
  );

  // 3. Verify actual saved wf7-waha-send URL, headers and body expressions (safe static checks)
  const wahaNodeParams = byId['wf7-waha-send'].parameters;
  assert.strictEqual(wahaNodeParams.method, 'POST');
  assert.strictEqual(wahaNodeParams.sendHeaders, true);
  assert.strictEqual(wahaNodeParams.sendBody, true);
  assert.strictEqual(wahaNodeParams.specifyBody, 'json');
  assert.strictEqual(
    wahaNodeParams.url,
    "={{ String($env.WAHA_BASE_URL || '').replace(/\\/+$/, '') + '/api/sendText' }}"
  );
  assert.strictEqual(wahaNodeParams.headerParameters.parameters.length, 1);
  assert.strictEqual(wahaNodeParams.headerParameters.parameters[0].name, 'X-Api-Key');
  assert.strictEqual(wahaNodeParams.headerParameters.parameters[0].value, '={{ $env.WAHA_API_KEY }}');
  assert.strictEqual(
    wahaNodeParams.jsonBody,
    "={{ JSON.stringify({ session: $env.WAHA_SESSION || 'default', chatId: $json.recipient_e164.replace('+','') + '@c.us', text: $json.message_text }) }}"
  );

  assert.ok(byId['wf7-insert-action'].parameters.query.includes('ON CONFLICT (exam_result_id, action_type) DO NOTHING'));
  assert.ok(byId['wf7-insert-action'].parameters.query.includes('EXAM_PERCENTAGE_MISMATCH'));
  assert.ok(byId['wf7-insert-action'].parameters.query.includes('EXAM_ABSENCE_MISMATCH'));
  assert.ok(byId['wf7-insert-action'].parameters.query.includes('phase2_student_contacts'));
  assert.ok(byId['wf7-insert-action'].parameters.query.includes('FROM (SELECT 1) AS driver'));
  assert.ok(!byId['wf7-insert-action'].parameters.query.includes('scheduled_date ='), 'WF7 must never fabricate scheduled_date');
  assert.strictEqual(byId['wf7-waha-send'].continueOnFail, true);
  assert.strictEqual(byId['wf7-waha-send'].retryOnFail, true);
  assert.strictEqual(byId['wf7-record-delivery'].continueOnFail, true);
  assert.strictEqual(byId['wf7-record-delivery'].alwaysOutputData, true);
  assert.ok(byId['wf7-record-delivery'].parameters.query.includes('UPDATE phase2_remedial_actions'));
  assert.ok(byId['wf7-record-delivery'].parameters.query.includes('parent_notified'));
  assert.ok(byId['wf7-record-delivery'].parameters.query.includes('faculty_notified'));

  const compileNodeFn = (nodeId) =>
    new Function('$input', '$env', '$', `'use strict';\n${byId[nodeId].parameters.jsCode}`);

  const makeWf7Db = ({ rawExamPolicy = { remedial_threshold_pct: 50 }, policyConfigured = true } = {}) => ({
    policyConfigured,
    rawExamPolicy,
    subjects: [
      { subject_id: 1, subject_name: 'Physics' },
      { subject_id: 2, subject_name: 'Mathematics' },
    ],
    faculty: [
      { faculty_id: 'FAC-PHY-1', name: 'Prof. Sharma', phone: '09876543210', subject_id: 1 },
      { faculty_id: 'FAC-MTH-BAD', name: 'Prof. BadPhone', phone: '999', subject_id: 2 },
    ],
    contacts: [
      { ia_number: 'IA9501', parent_phone: '+91 90000-00201', student_phone: '+919000000202' },
      { ia_number: 'IA9502', parent_phone: '9000000203', student_phone: null },
      { ia_number: 'IA9503', parent_phone: '12345', student_phone: null }, // invalid phone
      // IA9504 absent -> intentionally missing from phase2_student_contacts
    ],
    examResults: [
      { id: 7001, test_id: 'SUN-WF7-01', ia_number: 'IA9501', student_name: 'Absent A', subject_name: 'Physics', is_absent: true, percentage: null },
      { id: 7002, test_id: 'SUN-WF7-01', ia_number: 'IA9502', student_name: 'Zero Score B', subject_name: 'Physics', is_absent: false, percentage: 0 },
      { id: 7003, test_id: 'SUN-WF7-01', ia_number: 'IA9503', student_name: 'Bad Parent C', subject_name: 'Physics', is_absent: true, percentage: null },
      { id: 7004, test_id: 'SUN-WF7-01', ia_number: 'IA9504', student_name: 'No Contact D', subject_name: 'Physics', is_absent: true, percentage: null },
      { id: 7005, test_id: 'SUN-WF7-01', ia_number: 'IA9505', student_name: 'Math Bad Fac E', subject_name: 'Mathematics', is_absent: false, percentage: 30 },
      { id: 7006, test_id: 'SUN-WF7-01', ia_number: 'IA9506', student_name: 'Mid Score F', subject_name: 'Physics', is_absent: false, percentage: 55 },
    ],
    remedialActions: [],
    dispatchLog: [],
  });

  const runWf7Simulated = ({
    inputs,
    dbState,
    env = { WHATSAPP_DRY_RUN: 'true', WHATSAPP_PROVIDER: 'dry_run' },
    wahaHandler = () => {
      throw new Error('Unexpected live WAHA HTTP call in dry-run/blocked test');
    },
    forcePolicyDbError = false,
  }) => {
    const state = {
      'Execute Workflow Trigger': inputs.map((r) => ({ json: r })),
      'Fetch Authoritative Exam Policy': [],
      'Validate Student Eligibility & Safety Config': [],
      'Expand Eligible Action Items': [],
      'Create Idempotent Remedial/Retest Record': [],
      'Prepare Parent & Faculty Notifications': [],
      'Expand Notification Reservations': [],
      'Reserve Idempotent Remedial Alert': [],
      'Filter Newly Reserved Notifications': [],
      'Expand Live Notifications': [],
      'Pair Remedial Delivery Result': [],
      'Record Remedial Delivery & Action Flags': [],
    };
    const makeDollar = () => (name) => {
      const list = state[name] || [];
      return {
        first: () => list[0],
        all: () => list,
      };
    };

    const wahaCalls = [];

    // 1. Policy lookup
    if (forcePolicyDbError) {
      throw new Error('WF8: Postgres unavailable reading phase2_config');
    }
    const policyRows = [
      {
        json: {
          policy_configured: dbState.policyConfigured,
          raw_exam_policy: dbState.policyConfigured ? dbState.rawExamPolicy : null,
        },
      },
    ];
    state['Fetch Authoritative Exam Policy'] = policyRows;

    // 2. Validate eligibility + safety
    const valOut = compileNodeFn('wf7-validate-inputs')(
      { first: () => policyRows[0], all: () => policyRows },
      env,
      makeDollar()
    );
    state['Validate Student Eligibility & Safety Config'] = valOut;

    if (valOut[0].json.has_eligible) {
      // 3. Expand eligible items
      const expElig = compileNodeFn('wf7-expand-eligible')(
        { all: () => valOut },
        env,
        makeDollar()
      );
      state['Expand Eligible Action Items'] = expElig;

      // 4. Writable CTE upsert action + DB consistency comparison + contacts lookup ($1..$9 mapping verified statically above)
      const dbActionOut = expElig.map((item) => {
        const j = item.json;
        const pExamResultId = j.exam_result_id;
        const pTestId = j.test_id;
        const pIaNumber = j.ia_number;
        const pActionType = j.remedial_flag;
        const pSubjectName = j.subject_name || null;
        const pInputIndex = j._input_index;
        const pIsAbsent = j.is_absent;
        const pPercentage = j.percentage;
        const pThreshold = j.policy_threshold;
        const matches = dbState.examResults.filter((er) =>
          pExamResultId !== null
            ? er.id === pExamResultId
            : er.test_id.trim() === pTestId.trim() && er.ia_number.trim().toUpperCase() === pIaNumber
        );
        let consistencyError = null;
        const er = matches.length === 1 ? matches[0] : null;
        if (matches.length === 0) consistencyError = 'EXAM_RESULT_NOT_FOUND';
        else if (matches.length > 1) consistencyError = 'AMBIGUOUS_EXAM_RESULT';
        else if (er.test_id.trim() !== pTestId.trim() || er.ia_number.trim().toUpperCase() !== pIaNumber) {
          consistencyError = 'EXAM_IDENTITY_MISMATCH';
        } else if (er.is_absent !== pIsAbsent) {
          consistencyError = 'EXAM_ABSENCE_MISMATCH';
        } else if (pIsAbsent === true && (er.percentage !== null || pActionType !== 'RETEST_REQUIRED')) {
          consistencyError = 'EXAM_ABSENT_STATE_INCONSISTENT';
        } else if (
          pIsAbsent === false &&
          (er.percentage === null || pPercentage === null || Math.abs(er.percentage - pPercentage) > 0.01)
        ) {
          consistencyError = 'EXAM_PERCENTAGE_MISMATCH';
        } else if (pActionType === 'REMEDIAL_CLASS' && (pIsAbsent === true || er.percentage >= pThreshold)) {
          consistencyError = 'EXAM_THRESHOLD_MISMATCH';
        }

        if (consistencyError) {
          return {
            json: {
              exam_result_resolved: false,
              consistency_error: consistencyError,
              exam_match_count: matches.length,
              exam_result_id: er ? er.id : null,
              test_id: pTestId,
              ia_number: pIaNumber,
              action_type: pActionType,
              subject_name: pSubjectName || (er ? er.subject_name : null) || null,
              created_new: false,
              action_id: null,
              input_index: pInputIndex,
            },
          };
        }

        const subjName = (pSubjectName && pSubjectName.trim()) || er.subject_name;
        const subj = dbState.subjects.find((s) => s.subject_name.trim().toLowerCase() === subjName.trim().toLowerCase());
        const fac = subj
          ? dbState.faculty
            .filter((f) => f.subject_id === subj.subject_id)
            .sort((a, b) => a.faculty_id.localeCompare(b.faculty_id))[0] || null
          : null;
        const contact = dbState.contacts.find((c) => c.ia_number.trim().toUpperCase() === pIaNumber);

        let existing = dbState.remedialActions.find(
          (ra) => ra.exam_result_id === er.id && ra.action_type === pActionType
        );
        let createdNew = false;
        if (!existing) {
          existing = {
            id: dbState.remedialActions.length + 1,
            exam_result_id: er.id,
            ia_number: pIaNumber,
            action_type: pActionType,
            subject_name: subjName,
            assigned_faculty_id: fac ? fac.faculty_id : null,
            faculty_notified: false,
            parent_notified: false,
            scheduled_date: null,
            scheduled_slot: null,
            status: 'Pending',
          };
          dbState.remedialActions.push(existing);
          createdNew = true;
        }
        return {
          json: {
            exam_result_resolved: true,
            consistency_error: null,
            exam_match_count: 1,
            exam_result_id: er.id,
            student_name: er.student_name,
            db_is_absent: er.is_absent,
            db_percentage: er.percentage,
            test_id: pTestId,
            ia_number: pIaNumber,
            action_type: pActionType,
            subject_name: existing.subject_name,
            created_new: createdNew,
            action_id: existing.id,
            assigned_faculty_id: existing.assigned_faculty_id,
            faculty_notified: existing.faculty_notified,
            parent_notified: existing.parent_notified,
            scheduled_date: existing.scheduled_date,
            scheduled_slot: existing.scheduled_slot,
            action_status: existing.status,
            faculty_name: fac ? fac.name : null,
            faculty_phone: fac ? fac.phone : null,
            contact_found: Boolean(contact),
            parent_phone: contact ? contact.parent_phone : null,
            input_index: pInputIndex,
          },
        };
      });
      state['Create Idempotent Remedial/Retest Record'] = dbActionOut;

      // 5. Prepare notifications
      const prepOut = compileNodeFn('wf7-prepare-notifications')(
        { all: () => dbActionOut },
        env,
        makeDollar()
      );
      state['Prepare Parent & Faculty Notifications'] = prepOut;

      if (prepOut[0].json.has_reserve) {
        const expRes = compileNodeFn('wf7-expand-reserve')(
          { all: () => prepOut },
          env,
          makeDollar()
        );
        state['Expand Notification Reservations'] = expRes;

        // 6. Reserve dispatch ($1..$8 mapping verified statically above)
        const resOut = expRes.map((ri) => {
          const j = ri.json;
          const pIdempotencyKey = j.idempotency_key;
          const pIaNumber = j.ia_number;
          const pRecipientRole = j.recipient_role;
          const pRecipientMasked = j.recipient_masked;
          const pMessageType = j.message_type;
          const pGatewayProvider = j.gateway_provider;
          const pDeliveryStatus = j.dry_run ? 'dry_run' : 'pending';
          const pActionId = j.action_id;
          const existing = dbState.dispatchLog.find((d) => d.idempotency_key === pIdempotencyKey);
          if (existing) {
            return {
              json: {
                reserved_new: false,
                dispatch_id: existing.id,
                delivery_status: existing.delivery_status,
                idempotency_key: pIdempotencyKey,
                action_id: pActionId,
              },
            };
          }
          const newRow = {
            id: dbState.dispatchLog.length + 1,
            idempotency_key: pIdempotencyKey,
            workflow_name: 'WF7',
            ia_number: pIaNumber,
            recipient_role: pRecipientRole,
            recipient_phone_masked: pRecipientMasked,
            message_type: pMessageType,
            gateway_provider: pGatewayProvider,
            gateway_message_id: null,
            delivery_status: pDeliveryStatus,
            retry_count: 0,
            last_error: null,
            sent_at: null,
          };
          dbState.dispatchLog.push(newRow);
          return {
            json: {
              reserved_new: true,
              dispatch_id: newRow.id,
              delivery_status: newRow.delivery_status,
              idempotency_key: pIdempotencyKey,
              action_id: pActionId,
            },
          };
        });
        state['Reserve Idempotent Remedial Alert'] = resOut;

        // 7. Filter newly reserved
        const filtOut = compileNodeFn('wf7-filter-reserved')(
          { all: () => resOut },
          env,
          makeDollar()
        );
        state['Filter Newly Reserved Notifications'] = filtOut;

        if (filtOut[0].json.has_live_sends) {
          const expLive = compileNodeFn('wf7-expand-live')(
            { all: () => filtOut },
            env,
            makeDollar()
          );
          state['Expand Live Notifications'] = expLive;

          // 8. WAHA HTTP (URL, header & jsonBody expressions verified statically above)
          const wahaOut = expLive.map((li, idx) => {
            const payload = {
              url: String(env.WAHA_BASE_URL || '').replace(/\/+$/, '') + '/api/sendText',
              headers: { 'X-Api-Key': env.WAHA_API_KEY },
              session: env.WAHA_SESSION || 'default',
              chatId: li.json.recipient_e164.replace('+', '') + '@c.us',
              text: li.json.message_text,
              meta: {
                ia_number: li.json.ia_number,
                test_id: li.json.test_id,
                action_type: li.json.action_type,
                role: li.json.recipient_role,
              },
            };
            wahaCalls.push(payload);
            try {
              return { json: wahaHandler(li, payload, idx), pairedItem: { item: idx } };
            } catch (err) {
              return { json: { error: { message: err.message } }, pairedItem: { item: idx } };
            }
          });

          // 9. Pair delivery result
          const pairDel = compileNodeFn('wf7-pair-delivery')(
            { all: () => wahaOut },
            env,
            makeDollar()
          );
          state['Pair Remedial Delivery Result'] = pairDel;

          // 10. Record dispatch & action notification flags atomically ($1..$5 mapping verified statically above)
          const recDel = pairDel.map((p) => {
            const pDispatchId = p.json.dispatch_id;
            const pGatewayMsgId = p.json.gateway_message_id;
            const pSanitizedError = p.json.sanitized_error;
            const pActionId = p.json.action_id;
            const pRecipientRole = p.json.recipient_role;
            const dRow = dbState.dispatchLog.find((d) => d.id === pDispatchId);
            const aRow = dbState.remedialActions.find((a) => a.id === pActionId);
            if (pSanitizedError === null) {
              dRow.delivery_status = 'sent';
              dRow.gateway_message_id = pGatewayMsgId;
              dRow.sent_at = new Date().toISOString();
              dRow.last_error = null;
              if (pRecipientRole === 'parent') aRow.parent_notified = true;
              if (pRecipientRole === 'faculty') aRow.faculty_notified = true;
            } else {
              dRow.delivery_status = 'failed';
              dRow.retry_count += 1;
              dRow.last_error = pSanitizedError;
            }
            return {
              json: {
                dispatch_id: dRow.id,
                delivery_status: dRow.delivery_status,
                gateway_message_id: dRow.gateway_message_id,
                retry_count: dRow.retry_count,
                sent_at: dRow.sent_at,
                last_error: dRow.last_error,
                action_id: aRow.id,
                parent_notified: aRow.parent_notified,
                faculty_notified: aRow.faculty_notified,
              },
            };
          });
          state['Record Remedial Delivery & Action Flags'] = recDel;
        }
      }
    }

    const summaryOut = compileNodeFn('wf7-summary')(
      { all: () => [] },
      env,
      makeDollar()
    );
    return {
      summary: summaryOut[0].json,
      wahaCalls,
    };
  };

  // A. Invalid, null, missing, unknown attendance, missing marks/percentage, and contradictory records -> VALIDATION_ERROR
  const dbBad = makeWf7Db();
  const resVal = runWf7Simulated({
    inputs: [
      { test_id: 'SUN-WF7-01', ia_number: 'IA9501', is_absent: true, remedial_flag: null },
      { test_id: 'SUN-WF7-01', ia_number: 'IA9501', is_absent: true, remedial_flag: 'UNKNOWN_FLAG' },
      { test_id: 'SUN-WF7-01', ia_number: 'IA9501', remedial_flag: 'RETEST_REQUIRED' }, // missing is_absent (must NOT infer absence!)
      { test_id: 'SUN-WF7-01', ia_number: 'IA9501', marks_obtained: null, remedial_flag: 'RETEST_REQUIRED' }, // missing marks + unknown is_absent
      { test_id: 'SUN-WF7-01', ia_number: 'IA9501', is_absent: 'maybe', remedial_flag: 'RETEST_REQUIRED' }, // unknown attendance status
      { test_id: 'SUN-WF7-01', ia_number: 'IA9502', is_absent: false, marks_obtained: null, percentage: 0, remedial_flag: 'REMEDIAL_CLASS' }, // missing marks
      { test_id: 'SUN-WF7-01', ia_number: 'IA9502', is_absent: false, marks_obtained: 20, max_marks: 100, remedial_flag: 'REMEDIAL_CLASS' }, // missing percentage
      { test_id: 'SUN-WF7-01', ia_number: 'IA9502', marks_obtained: 0, max_marks: 100, percentage: 0, is_absent: false, remedial_flag: 'RETEST_REQUIRED' }, // zero score is present
      { test_id: 'SUN-WF7-01', ia_number: 'IA9501', is_absent: true, remedial_flag: 'REMEDIAL_CLASS' },
      { test_id: 'SUN-WF7-01', ia_number: 'IA9506', marks_obtained: 55, max_marks: 100, percentage: 55, is_absent: false, remedial_flag: 'REMEDIAL_CLASS' }, // 55 >= 50
      { test_id: 'SUN-WF7-01', ia_number: 'IA9501', is_absent: true, remedial_flag: 'NONE' },
      { test_id: 'SUN-WF7-01', ia_number: 'IA9502', marks_obtained: 0, max_marks: 100, percentage: 0, is_absent: false, remedial_flag: 'NONE' },
      { test_id: 'SUN-WF7-01', ia_number: 'IA9999', is_absent: true, remedial_flag: 'RETEST_REQUIRED' }, // unresolvable exam_result_id
    ],
    dbState: dbBad,
  });
  assert.strictEqual(resVal.wahaCalls.length, 0);
  assert.strictEqual(resVal.summary.outcomes.length, 13);
  assert.ok(resVal.summary.outcomes.every((o) => o.outcome === 'VALIDATION_ERROR' && Boolean(o.error)));
  assert.strictEqual(dbBad.remedialActions.length, 0);

  // A2. Inconsistent persisted phase2_exam_results checks (wrong exam_result_id identity, is_absent mismatch, percentage mismatch, ambiguous match)
  const dbMismatch = makeWf7Db();
  // Add ambiguous duplicate row for negative test
  dbMismatch.examResults.push({
    id: 7999,
    test_id: 'SUN-WF7-AMB',
    ia_number: 'IA9501',
    student_name: 'Dup A',
    subject_name: 'Physics',
    is_absent: true,
    percentage: null,
  });
  dbMismatch.examResults.push({
    id: 8000,
    test_id: 'SUN-WF7-AMB',
    ia_number: 'IA9501',
    student_name: 'Dup A2',
    subject_name: 'Physics',
    is_absent: true,
    percentage: null,
  });
  const resDbMismatch = runWf7Simulated({
    inputs: [
      { id: 7002, test_id: 'SUN-WF7-01', ia_number: 'IA9501', is_absent: true, remedial_flag: 'RETEST_REQUIRED' }, // id 7002 belongs to IA9502!
      { test_id: 'SUN-WF7-01', ia_number: 'IA9501', is_absent: false, marks_obtained: 10, max_marks: 100, percentage: 10, remedial_flag: 'REMEDIAL_CLASS' }, // DB says IA9501 is_absent=true!
      { test_id: 'SUN-WF7-01', ia_number: 'IA9502', is_absent: false, marks_obtained: 25, max_marks: 100, percentage: 25, remedial_flag: 'REMEDIAL_CLASS' }, // DB says IA9502 percentage=0!
      { test_id: 'SUN-WF7-AMB', ia_number: 'IA9501', is_absent: true, remedial_flag: 'RETEST_REQUIRED' }, // ambiguous 2 rows!
    ],
    dbState: dbMismatch,
  });
  assert.strictEqual(resDbMismatch.wahaCalls.length, 0);
  assert.strictEqual(dbMismatch.remedialActions.length, 0, 'No action may be created on inconsistent/ambiguous DB exam result');
  assert.ok(resDbMismatch.summary.outcomes[0].error.includes('EXAM_IDENTITY_MISMATCH'));
  assert.ok(resDbMismatch.summary.outcomes[1].error.includes('EXAM_ABSENCE_MISMATCH'));
  assert.ok(resDbMismatch.summary.outcomes[2].error.includes('EXAM_PERCENTAGE_MISMATCH'));
  assert.ok(resDbMismatch.summary.outcomes[3].error.includes('AMBIGUOUS_EXAM_RESULT'));

  // A3. Invalid stored exam_policy must return POLICY_CONFIGURATION_ERROR (never silently replace with 50!),
  // while genuinely absent exam_policy row falls back safely to approved default 50
  for (const invalidPolicy of [
    {},
    { remedial_threshold_pct: null },
    { remedial_threshold_pct: 'invalid' },
    { remedial_threshold_pct: 0 },
    { remedial_threshold_pct: -10 },
    { remedial_threshold_pct: 120 },
  ]) {
    const dbBadPol = makeWf7Db({ policyConfigured: true, rawExamPolicy: invalidPolicy });
    const resBadPol = runWf7Simulated({
      inputs: [{ id: 7001, test_id: 'SUN-WF7-01', ia_number: 'IA9501', is_absent: true, remedial_flag: 'RETEST_REQUIRED' }],
      dbState: dbBadPol,
    });
    assert.strictEqual(resBadPol.wahaCalls.length, 0);
    assert.strictEqual(dbBadPol.remedialActions.length, 0);
    assert.strictEqual(resBadPol.summary.status, 'failed');
    assert.ok(resBadPol.summary.policy_error);
    assert.strictEqual(resBadPol.summary.outcomes[0].outcome, 'POLICY_CONFIGURATION_ERROR');
  }
  const dbMissingPol = makeWf7Db({ policyConfigured: false });
  const resMissingPol = runWf7Simulated({
    inputs: [{ id: 7001, test_id: 'SUN-WF7-01', ia_number: 'IA9501', is_absent: true, remedial_flag: 'RETEST_REQUIRED' }],
    dbState: dbMissingPol,
  });
  assert.strictEqual(resMissingPol.summary.policy_configured, false);
  assert.strictEqual(resMissingPol.summary.policy_fallback_used, true);
  assert.strictEqual(resMissingPol.summary.policy_threshold, 50);
  assert.strictEqual(resMissingPol.summary.dry_run_count, 1);

  // B. Configured exam_policy.remedial_threshold_pct (e.g., 60%) overrides default 50% and NONE passes above threshold
  const dbPolicy60 = makeWf7Db({ rawExamPolicy: { remedial_threshold_pct: 60 } });
  const resPol60 = runWf7Simulated({
    inputs: [
      { test_id: 'SUN-WF7-01', ia_number: 'IA9506', marks_obtained: 55, max_marks: 100, percentage: 55, is_absent: false, remedial_flag: 'REMEDIAL_CLASS' }, // valid when threshold=60
      { test_id: 'SUN-WF7-01', ia_number: 'IA9502', marks_obtained: 75, max_marks: 100, percentage: 75, is_absent: false, remedial_flag: 'NONE' },
    ],
    dbState: dbPolicy60,
  });
  assert.strictEqual(resPol60.summary.policy_threshold, 60);
  assert.strictEqual(resPol60.summary.dry_run_count, 1);
  assert.strictEqual(resPol60.summary.skipped_none, 1);
  assert.strictEqual(dbPolicy60.remedialActions.length, 1);
  assert.strictEqual(dbPolicy60.remedialActions[0].exam_result_id, 7006); // resolved without id passed!
  assert.strictEqual(dbPolicy60.remedialActions[0].faculty_notified, false); // never marked notified on dry-run!

  // C. Fail-closed dry-run / unsupported provider / missing WAHA URL never call live WAHA HTTP & never set notified=true
  for (const unsafeEnv of [
    {},
    { WHATSAPP_DRY_RUN: 'true', WHATSAPP_PROVIDER: 'waha', WAHA_BASE_URL: 'http://waha:3000' },
    { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'dry_run', WAHA_BASE_URL: 'http://waha:3000' },
    { WHATSAPP_DRY_RUN: 'false', WAHA_BASE_URL: 'http://waha:3000' },
    { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'evolution', WAHA_BASE_URL: 'http://waha:3000' },
    { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'waha', WAHA_BASE_URL: '' },
  ]) {
    const dbSafe = makeWf7Db();
    const rSafe = runWf7Simulated({
      inputs: [{ id: 7001, test_id: 'SUN-WF7-01', ia_number: 'IA9501', is_absent: true, remedial_flag: 'RETEST_REQUIRED' }],
      dbState: dbSafe,
      env: unsafeEnv,
    });
    assert.strictEqual(rSafe.wahaCalls.length, 0);
    assert.strictEqual(dbSafe.remedialActions[0].parent_notified, false);
    assert.strictEqual(dbSafe.remedialActions[0].faculty_notified, false);
  }

  // C2. Dry-run-to-live transition: prior dry_run audit row is preserved untouched AND never blocks future authorized live dispatch
  const dbDryToLive = makeWf7Db();
  const rDry1 = runWf7Simulated({
    inputs: [{ id: 7001, test_id: 'SUN-WF7-01', ia_number: 'IA9501', is_absent: true, remedial_flag: 'RETEST_REQUIRED' }],
    dbState: dbDryToLive,
    env: { WHATSAPP_DRY_RUN: 'true', WHATSAPP_PROVIDER: 'dry_run' },
  });
  assert.strictEqual(rDry1.wahaCalls.length, 0);
  assert.strictEqual(rDry1.summary.dry_run_count, 1);
  assert.strictEqual(dbDryToLive.dispatchLog.length, 1);
  assert.strictEqual(dbDryToLive.dispatchLog[0].delivery_status, 'dry_run');
  assert.ok(dbDryToLive.dispatchLog[0].idempotency_key.endsWith(':DRY_RUN'));

  // Re-running in dry_run stays idempotent
  const rDry2 = runWf7Simulated({
    inputs: [{ id: 7001, test_id: 'SUN-WF7-01', ia_number: 'IA9501', is_absent: true, remedial_flag: 'RETEST_REQUIRED' }],
    dbState: dbDryToLive,
    env: { WHATSAPP_DRY_RUN: 'true', WHATSAPP_PROVIDER: 'dry_run' },
  });
  assert.strictEqual(rDry2.summary.duplicate_skipped, 1);
  assert.strictEqual(dbDryToLive.dispatchLog.length, 1);

  // Subsequent explicitly authorized live run preserves old dry_run row AND sends live!
  const rLiveAfterDry = runWf7Simulated({
    inputs: [{ id: 7001, test_id: 'SUN-WF7-01', ia_number: 'IA9501', is_absent: true, remedial_flag: 'RETEST_REQUIRED' }],
    dbState: dbDryToLive,
    env: { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'waha', WAHA_BASE_URL: 'http://waha:3000' },
    wahaHandler: () => ({ id: 'waha_live_after_dry_1' }),
  });
  assert.strictEqual(rLiveAfterDry.wahaCalls.length, 1);
  assert.strictEqual(rLiveAfterDry.summary.sent, 1);
  assert.strictEqual(dbDryToLive.dispatchLog.length, 2, 'Old dry_run row must remain intact alongside new live row');
  assert.strictEqual(dbDryToLive.dispatchLog[0].delivery_status, 'dry_run');
  assert.strictEqual(dbDryToLive.dispatchLog[1].delivery_status, 'sent');
  assert.strictEqual(dbDryToLive.remedialActions[0].parent_notified, true);

  // D. Multi-student live batch:
  // - IA9501 (RETEST_REQUIRED, missing exam_result_id resolved via (test_id, ia_number)) -> parent notified, parent_notified=true
  // - IA9502 (REMEDIAL_CLASS, zero score 0/100) -> faculty WAHA call fails with secret/phone -> redacted error, retry_count=1, faculty_notified=false (isolated!)
  // - IA9503 (RETEST_REQUIRED, invalid phone) -> INVALID_OR_MISSING_PHONE
  // - IA9504 (RETEST_REQUIRED, missing phase2_student_contacts) -> MISSING_CONTACTS
  // - IA9505 (REMEDIAL_CLASS, faculty phone invalid) -> INVALID_OR_MISSING_PHONE
  const dbLive = makeWf7Db();
  const resLive = runWf7Simulated({
    inputs: [
      { test_id: 'SUN-WF7-01', ia_number: 'IA9501', is_absent: true, remedial_flag: 'RETEST_REQUIRED' },
      { id: 7002, test_id: 'SUN-WF7-01', ia_number: 'IA9502', marks_obtained: 0, max_marks: 100, percentage: 0, is_absent: false, remedial_flag: 'REMEDIAL_CLASS' },
      { id: 7003, test_id: 'SUN-WF7-01', ia_number: 'IA9503', is_absent: true, remedial_flag: 'RETEST_REQUIRED' },
      { id: 7004, test_id: 'SUN-WF7-01', ia_number: 'IA9504', is_absent: true, remedial_flag: 'RETEST_REQUIRED' },
      { id: 7005, test_id: 'SUN-WF7-01', ia_number: 'IA9505', marks_obtained: 30, max_marks: 100, percentage: 30, is_absent: false, remedial_flag: 'REMEDIAL_CLASS' },
    ],
    dbState: dbLive,
    env: { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'waha', WAHA_BASE_URL: 'http://waha:3000/' },
    wahaHandler: (li) => {
      if (li.json.ia_number === 'IA9502') {
        throw new Error('WAHA error postgres://pg:secret7@db/p2 for +919876543210');
      }
      return { id: `waha_wf7_${li.json.ia_number}` };
    },
  });

  assert.strictEqual(resLive.wahaCalls.length, 2);
  assert.strictEqual(resLive.wahaCalls[0].chatId, '919000000201@c.us');
  assert.strictEqual(resLive.wahaCalls[1].chatId, '919876543210@c.us');

  const a9501 = dbLive.remedialActions.find((a) => a.ia_number === 'IA9501');
  const a9502 = dbLive.remedialActions.find((a) => a.ia_number === 'IA9502');
  assert.strictEqual(a9501.parent_notified, true);
  assert.strictEqual(a9501.faculty_notified, false);
  assert.strictEqual(a9501.scheduled_date, null);
  assert.strictEqual(a9502.faculty_notified, false);
  assert.strictEqual(a9502.parent_notified, false);

  const d9502 = dbLive.dispatchLog.find((d) => d.ia_number === 'IA9502');
  assert.strictEqual(d9502.delivery_status, 'failed');
  assert.strictEqual(d9502.retry_count, 1);
  assert.ok(d9502.last_error.includes('[REDACTED_DB_URL]'));
  assert.ok(!d9502.last_error.includes('secret7'));
  assert.ok(!d9502.last_error.includes('9876543210'));

  const outByIa = Object.fromEntries(resLive.summary.outcomes.map((o) => [o.ia_number, o]));
  assert.strictEqual(outByIa.IA9501.outcome, 'SENT');
  assert.strictEqual(outByIa.IA9501.parent_notified, true);
  assert.strictEqual(outByIa.IA9502.outcome, 'GATEWAY_FAILED');
  assert.strictEqual(outByIa.IA9502.faculty_notified, false);
  assert.strictEqual(outByIa.IA9503.outcome, 'INVALID_OR_MISSING_PHONE');
  assert.strictEqual(outByIa.IA9504.outcome, 'MISSING_CONTACTS');
  assert.strictEqual(outByIa.IA9505.outcome, 'INVALID_OR_MISSING_PHONE');
  assert.strictEqual(resLive.summary.status, 'completed_with_failures');
  assert.ok(resLive.summary.error);

  // E. Duplicate / mixed batch idempotency: IA9501 skipped without overwriting action_id or resending;
  // new below-threshold IA9506 (under threshold=60) inserts and dispatches cleanly!
  dbLive.rawExamPolicy = { remedial_threshold_pct: 60 };
  const resMixedDup = runWf7Simulated({
    inputs: [
      { id: 7001, test_id: 'SUN-WF7-01', ia_number: 'IA9501', is_absent: true, remedial_flag: 'RETEST_REQUIRED' },
      { id: 7006, test_id: 'SUN-WF7-01', ia_number: 'IA9506', marks_obtained: 55, max_marks: 100, percentage: 55, is_absent: false, remedial_flag: 'REMEDIAL_CLASS' },
    ],
    dbState: dbLive,
    env: { WHATSAPP_DRY_RUN: 'false', WHATSAPP_PROVIDER: 'waha', WAHA_BASE_URL: 'http://waha:3000' },
    wahaHandler: (li) => ({ id: `waha_wf7_${li.json.ia_number}` }),
  });
  assert.strictEqual(resMixedDup.wahaCalls.length, 1);
  assert.strictEqual(resMixedDup.summary.duplicate_skipped, 1);
  assert.strictEqual(resMixedDup.summary.sent, 1);
  assert.strictEqual(resMixedDup.summary.error, undefined);
  const dupOut = resMixedDup.summary.outcomes.find((o) => o.ia_number === 'IA9501');
  assert.strictEqual(dupOut.outcome, 'DUPLICATE_SKIPPED');
  assert.strictEqual(dupOut.created_new, false);
  assert.strictEqual(dupOut.action_id, a9501.id);
  assert.strictEqual(dupOut.parent_notified, true);
  const newOut = resMixedDup.summary.outcomes.find((o) => o.ia_number === 'IA9506');
  assert.strictEqual(newOut.outcome, 'SENT');
  assert.strictEqual(newOut.faculty_notified, true);

  // F. Genuine DB execution failure routes cleanly to WF8
  assert.throws(
    () =>
      runWf7Simulated({
        inputs: [{ id: 7001, test_id: 'SUN-WF7-01', ia_number: 'IA9501', is_absent: true, remedial_flag: 'RETEST_REQUIRED' }],
        dbState: dbLive,
        forcePolicyDbError: true,
      }),
    /WF8/
  );
});

// Stage 1 Regressions: IF v2.2 condition schemas, WF8 & core sanitization, and Post-Import Binding docs
runTest('All 33 IF nodes across WF1-WF7 use n8n IfV2 (typeVersion 2.2) parameter schema without legacy conditions.boolean', () => {
  const wfFiles = [
    'wf1_attendance_submission.json',
    'wf2_absentee_whatsapp_notifications.json',
    'wf3_low_attendance_monitoring.json',
    'wf4_sunday_exam_marks_processing.json',
    'wf5_pdf_scorecard_generation.json',
    'wf6_whatsapp_scorecard_dispatch.json',
    'wf7_retest_and_remedial_management.json',
  ];
  const seenConditionIds = new Set();
  let totalIfNodes = 0;

  for (const file of wfFiles) {
    const raw = fs.readFileSync(path.join(ROOT, 'workflows', file), 'utf8');
    const wf = parseStrictJsonNoDups(raw, file);
    for (const node of wf.nodes || []) {
      if (node.type !== 'n8n-nodes-base.if') continue;
      totalIfNodes += 1;
      assert.strictEqual(node.typeVersion, 2.2, `${file}:${node.id} must have typeVersion 2.2`);
      const params = node.parameters || {};
      assert.deepStrictEqual(params.options, {}, `${file}:${node.id} missing top-level options: {}`);
      const condRoot = params.conditions || {};
      assert.strictEqual(condRoot.boolean, undefined, `${file}:${node.id} must not retain legacy conditions.boolean`);
      assert.strictEqual(condRoot.combinator, 'and', `${file}:${node.id} combinator must be 'and'`);
      assert.deepStrictEqual(
        condRoot.options,
        { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 2 },
        `${file}:${node.id} invalid v2.2 conditions.options`
      );
      assert.ok(Array.isArray(condRoot.conditions) && condRoot.conditions.length === 1, `${file}:${node.id} must have 1 v2 condition`);
      const rule = condRoot.conditions[0];
      assert.ok(rule.id && !seenConditionIds.has(rule.id), `${file}:${node.id} condition id missing or duplicate`);
      seenConditionIds.add(rule.id);
      assert.ok(typeof rule.leftValue === 'string' && rule.leftValue.startsWith('={{ ') && rule.leftValue.endsWith(' }}'), `${file}:${node.id} invalid leftValue expression`);
      assert.strictEqual(rule.rightValue, '', `${file}:${node.id} rightValue must be empty string for boolean singleValue`);
      assert.deepStrictEqual(
        rule.operator,
        { type: 'boolean', operation: 'true', singleValue: true },
        `${file}:${node.id} invalid boolean operator`
      );
    }
  }
  assert.strictEqual(totalIfNodes, 33, 'Expected 33 IF nodes across WF1-WF7');
});

runTest('phase2_core.sanitizeTextAndContext redacts quoted/hyphenated secrets & Bearer/Basic auth while preserving ISO dates and IDs', () => {
  const payload = {
    message:
      'HTTP 401 {"x-api-key":"waha-live-key-999","X-Webhook-Secret":"hook-secret-888","Authorization":"Basic dXNlcjpwYXNz"} & Bearer jwt.token.sig postgres://u:pw@host:5432/db x-api-key=qs_key123&student=IA9001 date=2026-12-06 att=20261206-10-CBSE-REG-MATHEMATICS-S1-IA9001 alt=20261206-10_CBSE_REG-MATHEMATICS-S1-IA9001 test=SUN-MATH-10CBSE-20261206 exec=1234567890 ts=1765012345678 phone=+919876543210 jid=919000000001@c.us fmt=90000-00003',
    headers: {
      'x-api-key': 'header-api-key',
      'X-Webhook-Secret': 'header-hook-secret',
      authorization: 'Basic dXNlcjpwYXNz',
    },
    exam_date: '2026-12-06',
    attendance_id: '20261206-10-CBSE-REG-MATHEMATICS-S1-IA9001',
    test_id: 'SUN-MATH-10CBSE-20261206',
    execution_id: '1234567890',
    parent_phone: '09000000004',
  };

  const clean = core.sanitizeTextAndContext(payload);
  const serialized = JSON.stringify(clean);

  assert.ok(!serialized.includes('waha-live-key-999'));
  assert.ok(!serialized.includes('hook-secret-888'));
  assert.ok(!serialized.includes('dXNlcjpwYXNz'));
  assert.ok(!serialized.includes('jwt.token.sig'));
  assert.ok(!serialized.includes('qs_key123'));
  assert.ok(!serialized.includes('header-api-key'));
  assert.ok(!serialized.includes('header-hook-secret'));
  assert.ok(!serialized.includes('u:pw@host'));
  assert.ok(!serialized.includes('9876543210'));
  assert.ok(!serialized.includes('919000000001'));
  assert.ok(!serialized.includes('90000-00003'));
  assert.ok(!serialized.includes('09000000004'));

  assert.strictEqual(clean.headers['x-api-key'], '[REDACTED]');
  assert.strictEqual(clean.headers['X-Webhook-Secret'], '[REDACTED]');
  assert.strictEqual(clean.headers.authorization, '[REDACTED]');
  assert.strictEqual(clean.parent_phone, '******0004');

  // ISO dates, attendance IDs, test IDs, and numeric IDs must NOT be corrupted
  assert.strictEqual(clean.exam_date, '2026-12-06');
  assert.strictEqual(clean.attendance_id, '20261206-10-CBSE-REG-MATHEMATICS-S1-IA9001');
  assert.strictEqual(clean.test_id, 'SUN-MATH-10CBSE-20261206');
  assert.strictEqual(clean.execution_id, '1234567890');
  assert.ok(clean.message.includes('date=2026-12-06'));
  assert.ok(clean.message.includes('att=20261206-10-CBSE-REG-MATHEMATICS-S1-IA9001'));
  assert.ok(clean.message.includes('alt=20261206-10_CBSE_REG-MATHEMATICS-S1-IA9001'));
  assert.ok(clean.message.includes('test=SUN-MATH-10CBSE-20261206'));
  assert.ok(clean.message.includes('exec=1234567890'));
  assert.ok(clean.message.includes('ts=1765012345678'));
  assert.ok(clean.message.includes('phone=******3210'));
  assert.ok(clean.message.includes('jid=******0001@c.us'));
  assert.ok(clean.message.includes('fmt=******0003'));
});

runTest('WF8 wf8-sanitize Code node redacts quoted/hyphenated secrets & Bearer/Basic tokens while preserving dates and IDs', () => {
  const raw = fs.readFileSync(path.join(ROOT, 'workflows', 'wf8_error_handling_monitoring.json'), 'utf8');
  const wf8 = parseStrictJsonNoDups(raw, 'wf8_error_handling_monitoring.json');
  const sanitizeNode = (wf8.nodes || []).find((n) => n.id === 'wf8-sanitize');
  assert.ok(sanitizeNode && sanitizeNode.parameters && sanitizeNode.parameters.jsCode, 'Missing wf8-sanitize node');

  const runWf8Sanitize = new Function(
    '$input',
    sanitizeNode.parameters.jsCode
  );
  const inputEvent = {
    workflow: { id: 'wf8-test-caller', name: 'Phase 2 - WF4 Sunday Exam Marks Processing' },
    execution: {
      id: '1122334455',
      lastNodeExecuted: 'WhatsApp Adapter Send PDF',
      url: 'https://waha.local/api/sendFile?x-api-key=url-secret-123&session=default',
      mode: 'webhook',
      error: {
        message:
          'Request failed on 2026-12-06 for 20261206-10-CBSE-REG-MATHEMATICS-S1-IA9001 (test SUN-MATH-10CBSE-20261206, id=4567890123): {"x-api-key":"waha-key-1","X-Webhook-Secret":"wh-sec-2","Authorization":"Basic dXNlcjpwYXNz"} Authorization: Bearer secret.jwt.tok phone=+91 90000-00003',
        description:
          '{"headers":{"x-api-key":"desc-key","x-webhook-secret":"desc-hook","authorization":"Bearer desc.bearer"},"parent_phone":"+919876543210","exam_date":"2026-12-06","ts":"2026-12-06T10:30:05+05:30"}',
      },
    },
  };

  const out = runWf8Sanitize({ first: () => ({ json: inputEvent }) });
  assert.strictEqual(out.length, 1);
  const res = out[0].json;
  const serialized = JSON.stringify(res);

  assert.ok(!serialized.includes('url-secret-123'));
  assert.ok(!serialized.includes('waha-key-1'));
  assert.ok(!serialized.includes('wh-sec-2'));
  assert.ok(!serialized.includes('dXNlcjpwYXNz'));
  assert.ok(!serialized.includes('secret.jwt.tok'));
  assert.ok(!serialized.includes('desc-key'));
  assert.ok(!serialized.includes('desc-hook'));
  assert.ok(!serialized.includes('desc.bearer'));
  assert.ok(!serialized.includes('90000-00003'));
  assert.ok(!serialized.includes('9876543210'));

  assert.strictEqual(res.execution_id, '1122334455');
  assert.ok(res.error_message.includes('2026-12-06'));
  assert.ok(res.error_message.includes('20261206-10-CBSE-REG-MATHEMATICS-S1-IA9001'));
  assert.ok(res.error_message.includes('SUN-MATH-10CBSE-20261206'));
  assert.ok(res.error_message.includes('id=4567890123'));
  assert.ok(res.error_message.includes('******0003'));
  assert.ok(res.error_message.includes('Basic [REDACTED_TOKEN]'));
  assert.ok(res.error_message.includes('Bearer [REDACTED_TOKEN]'));
  assert.ok(res.sanitized_context.url.includes('x-api-key=[REDACTED]&session=default'));
  assert.ok(res.sanitized_context.details.includes('"exam_date":"2026-12-06"'));
  assert.ok(res.sanitized_context.details.includes('******3210'));
});

runTest('Post-import binding runbook documents WF1-WF7 Execute Workflow, WF8 errorWorkflow, Postgres, and Google Sheets bindings', () => {
  const docPath = path.join(ROOT, 'docs', 'POST_IMPORT_BINDING.md');
  assert.ok(fs.existsSync(docPath), 'docs/POST_IMPORT_BINDING.md must exist');
  const doc = fs.readFileSync(docPath, 'utf8');
  for (const requiredToken of [
    'POSTGRES_PHASE2_CREDENTIAL',
    'GOOGLE_SHEETS_CREDENTIAL',
    'WF8_ERROR_HANDLING_MONITORING',
    'wf1-call-wf2',
    'wf1-call-wf3',
    'wf4-call-wf5',
    'wf4-call-wf7',
    'wf5-call-wf6',
    'intellekt-testing',
  ]) {
    assert.ok(doc.includes(requiredToken), `POST_IMPORT_BINDING.md missing ${requiredToken}`);
  }
});

(async () => {
  for (const t of asyncTests) {
    try {
      await t.fn();
      passed += 1;
      console.log(`PASS: ${t.name}`);
    } catch (err) {
      failed += 1;
      console.error(`FAIL: ${t.name}\n  -> ${err.message}`);
    }
  }
  console.log(`\nSummary: ${passed} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
})();
