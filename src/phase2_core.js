/**
 * Core deterministic business logic for Intellekt Academy Phase 2.
 * Mirrors the logic embedded in n8n Code nodes so every rule can be
 * thoroughly unit-tested offline using dummy data.
 */

const BOARD_MAP = {
  cbse: 'CBSE',
  icse: 'ICSE',
  isc: 'ISC',
  'state board': 'State Board',
  stateboard: 'State Board',
  state: 'State Board',
};

const BATCH_TYPE_MAP = {
  'regular batch': 'REG',
  regular: 'REG',
  'test batch': 'TST',
  'weekend batch': 'WKD',
};

function normalizeBoard(rawBoard) {
  const key = String(rawBoard || '').trim().toLowerCase().replace(/\s+/g, ' ');
  return BOARD_MAP[key] || String(rawBoard || '').trim();
}

function normalizeToken(value, fallback = 'NA') {
  const cleaned = String(value || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned || fallback;
}

function deriveBatchCode({ className, board, batchName, explicitBatchCode }) {
  if (explicitBatchCode && String(explicitBatchCode).trim()) {
    return normalizeToken(explicitBatchCode);
  }
  const cls = normalizeToken(className, 'CLS');
  const normBoard = normalizeToken(normalizeBoard(board), 'BRD');
  const rawBatch = String(batchName || 'Regular Batch').trim().toLowerCase();
  const batchShort = BATCH_TYPE_MAP[rawBatch] || normalizeToken(rawBatch, 'REG');
  return `${cls}-${normBoard}-${batchShort}`;
}

function buildAttendanceId({ date, batchCode, subject, sessionId, iaNumber }) {
  const compactDate = String(date || '').replace(/-/g, '');
  if (!/^\d{8}$/.test(compactDate)) {
    throw new Error(`Invalid attendance date format: ${date}`);
  }
  const batch = normalizeToken(batchCode);
  const subj = normalizeToken(subject);
  const sess = normalizeToken(sessionId || 'S1', 'S1');
  const ia = String(iaNumber || '').trim().toUpperCase();
  if (!ia) {
    throw new Error('student_ia_number is required');
  }
  return `${compactDate}-${batch}-${subj}-${sess}-${ia}`;
}

function normalizePhoneE164(rawPhone, defaultCountryCode = '91') {
  if (rawPhone === null || rawPhone === undefined) return { valid: false, reason: 'empty' };
  const trimmed = String(rawPhone).trim();
  if (!trimmed) return { valid: false, reason: 'empty' };

  let digits = trimmed.replace(/[^\d+]/g, '');
  if (digits.startsWith('+')) {
    digits = digits.slice(1).replace(/\D/g, '');
  } else {
    digits = digits.replace(/\D/g, '');
    if (digits.startsWith('0') && digits.length === 11) {
      digits = defaultCountryCode + digits.slice(1);
    } else if (digits.length === 10) {
      digits = defaultCountryCode + digits;
    }
  }

  if (digits.length < 10 || digits.length > 15) {
    return { valid: false, reason: 'invalid_length' };
  }
  return { valid: true, e164: `+${digits}` };
}

function maskPhone(phone) {
  const str = String(phone ?? '').trim();
  if (!str) return '[NO_PHONE]';
  const digits = str.replace(/\D/g, '');
  if (digits.length <= 4) return '****';
  return `******${digits.slice(-4)}`;
}

function sanitizeTextAndContext(input) {
  const maskString = (text) => {
    let out = String(text ?? '')
      .replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, '[REDACTED_DB_URL]')
      .replace(/(\b(?:Bearer|Basic)\s+)[A-Za-z0-9\-._~+/]+=*/gi, '$1[REDACTED_TOKEN]')
      .replace(
        /((?:["']?)[A-Za-z0-9_-]*(?:password|secret|token|api[_-]?key|webhook[_-]?secret|authorization)[A-Za-z0-9_-]*(?:["']?)\s*[:=]\s*)(["'])(?!(?:Bearer|Basic)\s+\[REDACTED_TOKEN\]|\[REDACTED\])[^"'\r\n]*\2/gi,
        '$1$2[REDACTED]$2'
      )
      .replace(
        /((?:["']?)[A-Za-z0-9_-]*(?:password|secret|token|api[_-]?key|webhook[_-]?secret|authorization)[A-Za-z0-9_-]*(?:["']?)\s*[:=]\s*)(?!["']|(?:Bearer|Basic)\s+\[REDACTED_TOKEN\]|\[REDACTED\])[^\s,;&'"}\]]+/gi,
        '$1[REDACTED]'
      );

    out = out.replace(/(?<![A-Za-z0-9_.+-])\+\d[\d\s-]{8,17}\d(?![A-Za-z0-9_]|-[A-Za-z])/g, (m) => {
      const d = m.replace(/\D/g, '');
      return d.length >= 10 && d.length <= 15 ? maskPhone(d) : m;
    });
    out = out.replace(/(?<![A-Za-z0-9_-])(\d{10,15})(?=@(?:c\.us|s\.whatsapp\.net)\b)/gi, (m) => maskPhone(m));
    out = out.replace(
      /((?:["']?[A-Za-z0-9_-]*(?:phone|mobile|contact|whatsapp|tel|cell|sms)[A-Za-z0-9_-]*["']?\s*[:=]\s*["']?)|(?:\b(?:phone|mobile|contact|whatsapp)\s+(?:number\s+)?(?:is\s+)?))(\+?\d[\d\s-]{8,17}\d)/gi,
      (full, prefix, num) => {
        if (/^\d{4}-\d{2}-\d{2}$/.test(num.trim())) return full;
        const d = num.replace(/\D/g, '');
        return d.length >= 10 && d.length <= 15 ? `${prefix}${maskPhone(d)}` : full;
      }
    );
    out = out.replace(/(?<![A-Za-z0-9_-])\d{5}[\s-]\d{5}(?![A-Za-z0-9_-])/g, (m) => maskPhone(m));
    return out;
  };

  const walk = (val) => {
    if (val === null || val === undefined) return val;
    if (typeof val === 'string') return maskString(val);
    if (Array.isArray(val)) return val.map(walk);
    if (typeof val === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(val)) {
        if (/password|secret|token|api[_-]?key|authorization|cookie|set-cookie|database[_-]?url/i.test(k)) {
          out[k] = '[REDACTED]';
        } else if (/phone|mobile|contact|whatsapp/i.test(k)) {
          out[k] = maskPhone(v);
        } else {
          out[k] = walk(v);
        }
      }
      return out;
    }
    return val;
  };

  return walk(input);
}

function resolveEffectiveAttendanceStatus(submittedStatus, hasApprovedLeave) {
  const validStatuses = ['Present_Offline', 'Present_Online', 'Absent', 'Excused_Leave'];
  if (!validStatuses.includes(submittedStatus)) {
    throw new Error(`Unsupported attendance_status: ${submittedStatus}`);
  }
  if (submittedStatus === 'Absent' && hasApprovedLeave) {
    return 'Excused_Leave';
  }
  return submittedStatus;
}

function calculateAttendanceStats(records, policy = {}) {
  const presentStatuses = new Set(policy.present_statuses || ['Present_Offline', 'Present_Online']);
  const excusedStatuses = new Set(policy.excused_statuses || ['Excused_Leave']);
  const excludeExcused = policy.exclude_excused_from_denominator !== false;
  const threshold = Number(policy.low_attendance_threshold_pct ?? 80);

  let present = 0;
  let excused = 0;
  let absent = 0;
  const total = records.length;

  for (const r of records) {
    const status = r.effective_status || r.status;
    if (presentStatuses.has(status)) present += 1;
    else if (excusedStatuses.has(status)) excused += 1;
    else if (status === 'Absent') absent += 1;
  }

  const denominator = excludeExcused ? total - excused : total;
  const percentage = denominator > 0 ? Number(((present / denominator) * 100).toFixed(2)) : 100.0;

  return {
    total_classes: total,
    present_classes: present,
    excused_classes: excused,
    absent_classes: absent,
    denominator_classes: denominator,
    percentage,
    below_threshold: denominator > 0 && percentage < threshold,
  };
}

function buildSessionKey({ date, batchCode, subject, sessionId }) {
  const compactDate = String(date || '').replace(/-/g, '');
  if (!/^\d{8}$/.test(compactDate)) {
    throw new Error(`Invalid session date format: ${date}`);
  }
  return `${compactDate}-${normalizeToken(batchCode)}-${normalizeToken(subject)}-${normalizeToken(sessionId || 'S1', 'S1')}`;
}

/**
 * Computes subject_wise or overall attendance stats using batch_conducted_sessions
 * as the denominator so explicit Absent rows AND unlogged sessions both count.
 * Enrolment dates (enrolled_from) prevent sessions conducted before a student's
 * subject enrolment from affecting their percentage (never invented).
 */
function calculateBatchConductedAttendanceStats({
  iaNumber,
  batchCode,
  enrolledSubjects,
  enrolments = [],
  conductedSessions,
  studentAttendanceLogs,
  approvedLeaves = [],
  policy = {},
}) {
  const presentStatuses = new Set(policy.present_statuses || ['Present_Offline', 'Present_Online']);
  const excusedStatuses = new Set(policy.excused_statuses || ['Excused_Leave']);
  const excludeExcused = policy.exclude_excused_from_denominator !== false;
  const threshold = Number(policy.low_attendance_threshold_pct ?? 80);
  const scope = policy.low_attendance_scope || 'subject_wise';
  const requireExplicitEnrolment = policy.require_explicit_enrolment_date !== false;

  const targetBatch = normalizeToken(batchCode);
  const targetIa = String(iaNumber || '').trim().toUpperCase();
  const allowedSubjects = new Set((enrolledSubjects || []).map((s) => normalizeToken(s)));

  const enrolmentBySubj = new Map();
  for (const e of enrolments) {
    if (String(e.ia_number || '').trim().toUpperCase() !== targetIa) continue;
    if (e.is_active === false) continue;
    if (!e.enrolled_from) continue;
    enrolmentBySubj.set(normalizeToken(e.subject_code), String(e.enrolled_from));
  }

  const relevantSessions = conductedSessions.filter((cs) => {
    const subjCode = normalizeToken(cs.subject_code);
    if (normalizeToken(cs.batch_code) !== targetBatch || !allowedSubjects.has(subjCode)) {
      return false;
    }
    const enrolledFrom = enrolmentBySubj.get(subjCode);
    if (!enrolledFrom) {
      return !requireExplicitEnrolment;
    }
    const sessionDate = String(cs.session_date || cs.session_key?.slice(0, 8) || '');
    const normalizedSessionDate = /^\d{8}$/.test(sessionDate)
      ? `${sessionDate.slice(0, 4)}-${sessionDate.slice(4, 6)}-${sessionDate.slice(6, 8)}`
      : sessionDate;
    return normalizedSessionDate >= enrolledFrom;
  });

  const logsBySessionKey = new Map();
  for (const log of studentAttendanceLogs) {
    if (String(log.ia_number || '').trim().toUpperCase() !== targetIa) continue;
    const sk = log.session_key || buildSessionKey({
      date: log.attendance_date,
      batchCode: log.batch_code,
      subject: log.subject_code,
      sessionId: log.session_id,
    });
    logsBySessionKey.set(sk, log.effective_status || log.status);
  }

  const hasApprovedLeaveForSession = (cs) => {
    const sessionDate = String(cs.session_date || cs.session_key?.slice(0, 8) || '');
    const d = /^\d{8}$/.test(sessionDate)
      ? `${sessionDate.slice(0, 4)}-${sessionDate.slice(4, 6)}-${sessionDate.slice(6, 8)}`
      : sessionDate;
    const subjCode = normalizeToken(cs.subject_code);
    return approvedLeaves.some(
      (l) =>
        String(l.ia_number || '').trim().toUpperCase() === targetIa &&
        l.status === 'Approved' &&
        d >= String(l.start_date) &&
        d <= String(l.end_date) &&
        (!l.subject_code || normalizeToken(l.subject_code) === subjCode)
    );
  };

  const buckets = new Map();
  for (const cs of relevantSessions) {
    const subjCode = normalizeToken(cs.subject_code);
    const bucketKey = scope === 'overall' ? 'ALL' : subjCode;
    if (!buckets.has(bucketKey)) {
      buckets.set(bucketKey, {
        scope,
        subject_code: bucketKey,
        total_conducted: 0,
        present_classes: 0,
        excused_classes: 0,
        explicit_absent: 0,
        unlogged_absent: 0,
      });
    }
    const b = buckets.get(bucketKey);
    b.total_conducted += 1;
    let status = logsBySessionKey.get(cs.session_key);
    if (!status) {
      if (hasApprovedLeaveForSession(cs)) {
        status = 'Excused_Leave';
      } else {
        b.unlogged_absent += 1;
      }
    }
    if (status) {
      if (presentStatuses.has(status)) b.present_classes += 1;
      else if (excusedStatuses.has(status)) b.excused_classes += 1;
      else if (status === 'Absent') b.explicit_absent += 1;
    }
  }

  const results = [];
  for (const b of buckets.values()) {
    const denominator = excludeExcused ? b.total_conducted - b.excused_classes : b.total_conducted;
    const percentage = denominator > 0 ? Number(((b.present_classes / denominator) * 100).toFixed(2)) : 100.0;
    results.push({
      ia_number: targetIa,
      batch_code: targetBatch,
      scope: b.scope,
      subject_code: b.subject_code,
      total_conducted: b.total_conducted,
      present_classes: b.present_classes,
      excused_classes: b.excused_classes,
      absent_classes: b.explicit_absent + b.unlogged_absent,
      unlogged_absent: b.unlogged_absent,
      denominator_classes: denominator,
      percentage,
      below_threshold: denominator > 0 && percentage < threshold,
    });
  }
  return results;
}

function processSundayExamBatch(payload, priorHistoryByStudent = {}) {
  const maxMarks = Number(payload.max_marks);
  if (!Number.isFinite(maxMarks) || maxMarks <= 0) {
    throw new Error('max_marks must be a positive number');
  }
  if (!Array.isArray(payload.records) || payload.records.length === 0) {
    throw new Error('records must be a non-empty array');
  }

  const normalizedBoard = normalizeBoard(payload.board);
  const processed = [];

  for (const rec of payload.records) {
    const ia = String(rec.ia_number || '').trim().toUpperCase();
    if (!ia) throw new Error('ia_number is required for every exam record');

    const rawMarks = rec.marks_obtained;
    const isAbsent =
      rec.is_absent === true ||
      (typeof rawMarks === 'string' && rawMarks.trim().toUpperCase() === 'A');

    let marksObtained = null;
    let percentage = null;
    let remedialFlag = 'RETEST_REQUIRED';

    if (!isAbsent) {
      if (rawMarks === null || rawMarks === undefined || rawMarks === '') {
        throw new Error(`marks_obtained missing for present student ${ia}`);
      }
      marksObtained = Number(rawMarks);
      if (!Number.isFinite(marksObtained) || marksObtained < 0 || marksObtained > maxMarks) {
        throw new Error(`Invalid marks_obtained (${rawMarks}) for ${ia} with max_marks=${maxMarks}`);
      }
      percentage = Number(((marksObtained / maxMarks) * 100).toFixed(2));
      remedialFlag = percentage < 50 ? 'REMEDIAL_CLASS' : 'NONE';
    }

    const history = Array.isArray(priorHistoryByStudent[ia]) ? priorHistoryByStudent[ia].slice(0, 3) : [];

    processed.push({
      test_id: payload.test_id,
      exam_date: payload.exam_date,
      ia_number: ia,
      student_name: rec.student_name,
      class_name: String(payload.class),
      raw_board: payload.board,
      normalized_board: normalizedBoard,
      subject_name: payload.subject,
      subject_topic: payload.subject_topic,
      marks_obtained: marksObtained,
      max_marks: maxMarks,
      is_absent: isAbsent,
      percentage,
      batch_rank: null,
      batch_average: null,
      trend_last_3: history,
      remedial_flag: remedialFlag,
    });
  }

  // Batch average & Standard Competition Ranking (1, 1, 3) ONLY for non-absent students
  const presentRows = processed.filter((r) => !r.is_absent);
  const batchAvg =
    presentRows.length > 0
      ? Number((presentRows.reduce((sum, r) => sum + r.percentage, 0) / presentRows.length).toFixed(2))
      : null;

  presentRows.sort((a, b) => b.marks_obtained - a.marks_obtained);
  let lastMarks = null;
  let lastRank = 0;
  presentRows.forEach((row, idx) => {
    if (lastMarks === null || row.marks_obtained !== lastMarks) {
      lastRank = idx + 1;
      lastMarks = row.marks_obtained;
    }
    row.batch_rank = lastRank;
  });

  for (const row of processed) {
    row.batch_average = batchAvg;
  }

  return processed;
}

function buildWhatsAppIdempotencyKey({ workflow, recordKey, iaNumber, recipientRole, messageType }) {
  return [
    'wa',
    normalizeToken(workflow),
    normalizeToken(recordKey),
    normalizeToken(iaNumber),
    normalizeToken(recipientRole),
    normalizeToken(messageType),
  ].join(':');
}

function renderScorecardHtml(templateHtml, examRow) {
  const escapeHtml = (val) =>
    String(val ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

  const statusText =
    examRow.remedial_flag === 'REMEDIAL_CLASS'
      ? 'REMEDIAL CLASS RECOMMENDED (< 50%)'
      : examRow.percentage >= 75
        ? 'DISTINCTION / GOOD STANDING'
        : 'SATISFACTORY';

  const statusClass = examRow.remedial_flag === 'REMEDIAL_CLASS' ? 'status-remedial' : 'status-good';

  const trend = Array.isArray(examRow.trend_last_3) ? examRow.trend_last_3 : [];
  const trendTable =
    trend.length === 0
      ? '<p style="color:#64748b;margin:4px 0;">No prior Sunday examination records available.</p>'
      : `<table class="trend-table">
          <thead><tr><th>Exam Date</th><th>Test ID</th><th>Topic</th><th>Marks</th><th>Percentage</th></tr></thead>
          <tbody>
            ${trend
              .map(
                (t) =>
                  `<tr><td>${escapeHtml(t.exam_date)}</td><td>${escapeHtml(t.test_id)}</td><td>${escapeHtml(t.subject_topic || '-')}</td><td>${escapeHtml(t.marks_obtained)} / ${escapeHtml(t.max_marks)}</td><td>${escapeHtml(t.percentage)}%</td></tr>`
              )
              .join('')}
          </tbody>
        </table>`;

  return templateHtml
    .replace('{{LOGO_SLOT}}', 'LOGO PENDING')
    .replace('{{TEST_ID}}', escapeHtml(examRow.test_id))
    .replace('{{STUDENT_NAME}}', escapeHtml(examRow.student_name))
    .replace('{{IA_NUMBER}}', escapeHtml(examRow.ia_number))
    .replace('{{CLASS_NAME}}', escapeHtml(examRow.class_name))
    .replace('{{BOARD}}', escapeHtml(examRow.normalized_board))
    .replace('{{SUBJECT_NAME}}', escapeHtml(examRow.subject_name))
    .replace('{{EXAM_DATE}}', escapeHtml(examRow.exam_date))
    .replace('{{SUBJECT_TOPIC}}', escapeHtml(examRow.subject_topic || 'General'))
    .replace('{{MARKS_OBTAINED}}', escapeHtml(examRow.marks_obtained))
    .replace('{{MAX_MARKS}}', escapeHtml(examRow.max_marks))
    .replace('{{PERCENTAGE}}', escapeHtml(examRow.percentage))
    .replace('{{BATCH_RANK}}', escapeHtml(examRow.batch_rank))
    .replace('{{BATCH_AVERAGE}}', escapeHtml(examRow.batch_average ?? 'N/A'))
    .replace('{{STATUS_CLASS}}', statusClass)
    .replace('{{PERFORMANCE_STATUS}}', escapeHtml(statusText))
    .replace('{{TREND_TABLE_HTML}}', trendTable);
}

module.exports = {
  normalizeBoard,
  deriveBatchCode,
  buildAttendanceId,
  normalizePhoneE164,
  maskPhone,
  sanitizeTextAndContext,
  resolveEffectiveAttendanceStatus,
  calculateAttendanceStats,
  buildSessionKey,
  calculateBatchConductedAttendanceStats,
  processSundayExamBatch,
  buildWhatsAppIdempotencyKey,
  renderScorecardHtml,
};
