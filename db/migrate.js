/**
 * Safe Phase 2 Migration Planner & Runner.
 *
 * Target & Credential Safety:
 *  1. Positively requires:
 *       - Railway project: "intellekt-testing" (ID: e6ed5fc6-c770-4d52-8ea3-726ea738e1e7)
 *       - Railway service: "Postgres"          (ID: c19cfa6c-5f48-4a1b-982d-a5d3491eb376)
 *       - Database name:   "railway"
 *       - Endpoint:        "shortline.proxy.rlwy.net:34052" (or "postgres.railway.internal:5432"
 *                          ONLY when independently verified inside the intellekt-testing runtime)
 *  2. Blocks "trustworthy-unity" and any unapproved or missing identity metadata.
 *  3. Never trusts env-var names alone: verifies independent target metadata + parsed endpoint
 *     before any database client is created or opened.
 *  4. Never prints credentials, passwords, or connection strings.
 *  5. Live execution is disabled by default and requires explicitApproval === true.
 *  6. Concrete PostgreSQL adapter runs each migration's DDL + SHA-256 checksum insert inside
 *     ONE atomic transaction (BEGIN -> DDL -> parameterized checksum write -> COMMIT / ROLLBACK).
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ALLOWED_RAILWAY_PROJECT = 'intellekt-testing';
const ALLOWED_RAILWAY_PROJECT_ID = 'e6ed5fc6-c770-4d52-8ea3-726ea738e1e7';
const ALLOWED_RAILWAY_SERVICE = 'Postgres';
const ALLOWED_RAILWAY_SERVICE_ID = 'c19cfa6c-5f48-4a1b-982d-a5d3491eb376';
const ALLOWED_DATABASE_NAME = 'railway';
const ALLOWED_PUBLIC_HOST = 'shortline.proxy.rlwy.net';
const ALLOWED_PUBLIC_PORT = 34052;
const ALLOWED_INTERNAL_HOST = 'postgres.railway.internal';
const ALLOWED_INTERNAL_PORT = 5432;

const MIGRATIONS_MANIFEST = [
  {
    version: '000',
    name: 'phase2_schema_migrations',
    file: '000_phase2_schema_migrations.up.sql',
    createsTables: ['phase2_schema_migrations'],
    constraintsAdded: ['PRIMARY KEY (version)'],
  },
  {
    version: '001',
    name: 'phase2_config_and_contacts',
    file: '001_phase2_config_and_contacts.up.sql',
    createsTables: ['phase2_config', 'phase2_student_contacts'],
    constraintsAdded: [
      'phase2_config PRIMARY KEY (config_key)',
      'phase2_student_contacts PRIMARY KEY (ia_number)',
      'phase2_student_contacts FK ia_number -> students(roll_no) ON DELETE RESTRICT',
    ],
  },
  {
    version: '002',
    name: 'phase2_attendance_and_leave',
    file: '002_phase2_attendance_and_leave.up.sql',
    createsTables: [
      'phase2_approved_leave',
      'phase2_conducted_sessions',
      'phase2_attendance_log',
      'phase2_low_attendance_alerts',
    ],
    constraintsAdded: [
      'phase2_approved_leave FK ia_number -> students(roll_no) ON DELETE RESTRICT, FK subject_id -> subjects(subject_id) ON DELETE RESTRICT, CHECK (status IN Pending/Approved/Rejected), CHECK (end_date >= start_date)',
      'phase2_conducted_sessions UNIQUE (session_key), UNIQUE (session_date, batch_code, subject_code, session_id), FK subject_id -> subjects(subject_id) ON DELETE RESTRICT',
      'phase2_attendance_log UNIQUE (attendance_id), UNIQUE (attendance_date, batch_code, subject_code, session_id, ia_number), FK conducted_session_id -> phase2_conducted_sessions(id) ON DELETE RESTRICT, FK ia_number -> students(roll_no) ON DELETE RESTRICT, FK subject_id -> subjects(subject_id) ON DELETE RESTRICT, FK approved_leave_id -> phase2_approved_leave(id) ON DELETE RESTRICT',
      'phase2_low_attendance_alerts FK ia_number -> students(roll_no) ON DELETE RESTRICT, partial UNIQUE uq_phase2_open_low_att (ia_number, batch_code, scope, subject_code) WHERE alert_status = OPEN',
    ],
  },
  {
    version: '003',
    name: 'phase2_exams_remedials_and_logs',
    file: '003_phase2_exams_remedials_and_logs.up.sql',
    createsTables: [
      'phase2_exam_results',
      'phase2_remedial_actions',
      'phase2_whatsapp_dispatch',
      'phase2_error_logs',
    ],
    constraintsAdded: [
      'phase2_exam_results UNIQUE (test_id, ia_number), FK geniecampus_test_code -> tests(test_code) ON DELETE RESTRICT, FK ia_number -> students(roll_no) ON DELETE RESTRICT, FK subject_id -> subjects(subject_id) ON DELETE RESTRICT, CHECK absent vs present marks',
      'phase2_remedial_actions UNIQUE (exam_result_id, action_type), FK exam_result_id -> phase2_exam_results(id) ON DELETE RESTRICT, FK ia_number -> students(roll_no) ON DELETE RESTRICT, FK assigned_faculty_id -> faculty(faculty_id) ON DELETE RESTRICT',
      'phase2_whatsapp_dispatch UNIQUE (idempotency_key), FK ia_number -> students(roll_no) ON DELETE RESTRICT',
      'phase2_error_logs PRIMARY KEY (id)',
    ],
  },
  {
    version: '004',
    name: 'phase2_enrolments_and_exam_constraints',
    file: '004_phase2_enrolments_and_exam_constraints.up.sql',
    createsTables: ['phase2_student_subject_enrolments'],
    constraintsAdded: [
      'phase2_student_subject_enrolments UNIQUE (ia_number, subject_id), FK ia_number -> students(roll_no) ON DELETE RESTRICT, FK subject_id -> subjects(subject_id) ON DELETE RESTRICT',
      'ALTER TABLE phase2_exam_results ADD CONSTRAINT chk_phase2_exam_source_test_code CHECK ((exam_source_type=geniecampus_test AND geniecampus_test_code IS NOT NULL) OR (exam_source_type=phase2_independent AND geniecampus_test_code IS NULL))',
    ],
  },
];

function computeSha256(content) {
  return crypto.createHash('sha256').update(content.replace(/\r\n/g, '\n'), 'utf8').digest('hex');
}

function stripOuterTransaction(sql) {
  return sql
    .replace(/^\s*(?:--[^\n]*\n|\s)*BEGIN\s*;\s*/i, '')
    .replace(/\s*COMMIT\s*;\s*(?:--[^\n]*\n|\s)*$/i, '')
    .trim();
}

function parseEndpoint({ databaseUrl, pgHost, pgPort, databaseName }) {
  if (databaseUrl) {
    let parsed;
    try {
      parsed = new URL(databaseUrl);
    } catch (_) {
      throw new Error('BLOCKED: Invalid database URL format (credentials redacted).');
    }
    return {
      host: String(parsed.hostname || '').trim().toLowerCase(),
      port: Number(parsed.port || 5432),
      databaseName: String(parsed.pathname || '').replace(/^\/+/, '').trim(),
    };
  }

  return {
    host: String(pgHost || '').trim().toLowerCase(),
    port: Number(pgPort || 0),
    databaseName: String(databaseName || '').trim(),
  };
}

/**
 * Validates target identity + connection endpoint without relying only on env-var names.
 * Rejects missing, inconsistent, or unapproved project IDs, service IDs, DB names, or hosts.
 */
function assertSafeTargetContext({
  projectName,
  projectId,
  serviceName,
  serviceId,
  environmentName,
  databaseUrl,
  pgHost,
  pgPort,
  databaseName,
  verifiedRailwayMetadata = null,
  allowInternalRailwayRuntime = false,
  skipEndpointCheckForOfflineDryRun = false,
}) {
  const rawFields = [
    projectName,
    projectId,
    serviceName,
    serviceId,
    environmentName,
    databaseUrl,
    pgHost,
    databaseName,
  ]
    .map((x) => String(x || ''))
    .join(' ')
    .toLowerCase();

  if (rawFields.includes('trustworthy-unity')) {
    throw new Error('BLOCKED: Refusing to target production Railway project trustworthy-unity.');
  }

  if (String(projectName || '').trim() !== ALLOWED_RAILWAY_PROJECT) {
    throw new Error(
      `BLOCKED: Target Railway project must be "${ALLOWED_RAILWAY_PROJECT}", got "${projectName || '(missing)'}".`
    );
  }
  if (String(projectId || '').trim() !== ALLOWED_RAILWAY_PROJECT_ID) {
    throw new Error(
      `BLOCKED: Target Railway project ID must be "${ALLOWED_RAILWAY_PROJECT_ID}", got "${projectId || '(missing)'}".`
    );
  }
  if (String(serviceName || '').trim() !== ALLOWED_RAILWAY_SERVICE) {
    throw new Error(
      `BLOCKED: Target Railway service must be "${ALLOWED_RAILWAY_SERVICE}", got "${serviceName || '(missing)'}".`
    );
  }
  if (String(serviceId || '').trim() !== ALLOWED_RAILWAY_SERVICE_ID) {
    throw new Error(
      `BLOCKED: Target Railway service ID must be "${ALLOWED_RAILWAY_SERVICE_ID}", got "${serviceId || '(missing)'}".`
    );
  }

  if (!skipEndpointCheckForOfflineDryRun) {
    const endpoint = parseEndpoint({ databaseUrl, pgHost, pgPort, databaseName });
    if (endpoint.databaseName !== ALLOWED_DATABASE_NAME) {
      throw new Error(
        `BLOCKED: Target database must be "${ALLOWED_DATABASE_NAME}", got "${endpoint.databaseName || '(missing)'}".`
      );
    }

    const isPublicMatch =
      endpoint.host === ALLOWED_PUBLIC_HOST && endpoint.port === ALLOWED_PUBLIC_PORT;
    const isInternalMatch =
      endpoint.host === ALLOWED_INTERNAL_HOST && endpoint.port === ALLOWED_INTERNAL_PORT;

    if (!isPublicMatch && !isInternalMatch) {
      throw new Error(
        `BLOCKED: Unapproved database endpoint "${endpoint.host || '(missing)'}:${endpoint.port || 0}". Expected "${ALLOWED_PUBLIC_HOST}:${ALLOWED_PUBLIC_PORT}".`
      );
    }

    if (isInternalMatch) {
      const hasVerifiedInternalContext =
        allowInternalRailwayRuntime === true &&
        verifiedRailwayMetadata &&
        verifiedRailwayMetadata.projectId === ALLOWED_RAILWAY_PROJECT_ID &&
        verifiedRailwayMetadata.serviceId === ALLOWED_RAILWAY_SERVICE_ID &&
        verifiedRailwayMetadata.privateDomain === ALLOWED_INTERNAL_HOST;

      if (!hasVerifiedInternalContext) {
        throw new Error(
          `BLOCKED: Internal host "${ALLOWED_INTERNAL_HOST}" is rejected outside verified intellekt-testing Railway runtime.`
        );
      }
    }

    if (verifiedRailwayMetadata) {
      if (
        verifiedRailwayMetadata.projectName !== ALLOWED_RAILWAY_PROJECT ||
        verifiedRailwayMetadata.projectId !== ALLOWED_RAILWAY_PROJECT_ID ||
        verifiedRailwayMetadata.serviceName !== ALLOWED_RAILWAY_SERVICE ||
        verifiedRailwayMetadata.serviceId !== ALLOWED_RAILWAY_SERVICE_ID
      ) {
        throw new Error('BLOCKED: Independent Railway metadata mismatch against intellekt-testing/Postgres.');
      }
      if (isPublicMatch) {
        if (
          verifiedRailwayMetadata.tcpProxyDomain !== ALLOWED_PUBLIC_HOST ||
          Number(verifiedRailwayMetadata.tcpProxyPort) !== ALLOWED_PUBLIC_PORT
        ) {
          throw new Error('BLOCKED: Independent Railway TCP proxy metadata does not match endpoint.');
        }
      }
    }
  }
}

/**
 * Builds and verifies target DB configuration from environment + independent metadata
 * WITHOUT trusting env-var names alone and WITHOUT ever returning/logging credentials in errors.
 */
function loadDbConfigFromEnv(env = process.env, options = {}) {
  const { verifiedRailwayMetadata = null, allowInternalRailwayRuntime = false } = options;

  // Independent metadata must agree with env vars when provided
  const projectName = env.RAILWAY_TARGET_PROJECT || env.RAILWAY_PROJECT_NAME || '';
  const projectId = env.RAILWAY_TARGET_PROJECT_ID || env.RAILWAY_PROJECT_ID || '';
  const serviceName = env.RAILWAY_TARGET_SERVICE || env.RAILWAY_SERVICE_NAME || '';
  const serviceId = env.RAILWAY_TARGET_SERVICE_ID || env.RAILWAY_SERVICE_ID || '';
  const environmentName = env.RAILWAY_TARGET_ENVIRONMENT || env.RAILWAY_ENVIRONMENT_NAME || '';

  const databaseUrl = env.DATABASE_PUBLIC_URL || env.DATABASE_URL || '';
  const pgHost = env.PGHOST || '';
  const pgPort = Number(env.PGPORT || 0);
  const pgDatabase = env.PGDATABASE || '';
  const pgUser = env.PGUSER || '';
  const pgPassword = env.PGPASSWORD || '';

  if (!verifiedRailwayMetadata) {
    throw new Error(
      'BLOCKED: Independent Railway metadata verification is required (env vars alone are not trusted).'
    );
  }

  assertSafeTargetContext({
    projectName,
    projectId,
    serviceName,
    serviceId,
    environmentName,
    databaseUrl,
    pgHost,
    pgPort,
    databaseName: pgDatabase,
    verifiedRailwayMetadata,
    allowInternalRailwayRuntime,
  });

  if (databaseUrl) {
    return {
      source: env.DATABASE_PUBLIC_URL ? 'env:DATABASE_PUBLIC_URL' : 'env:DATABASE_URL',
      projectName,
      projectId,
      serviceName,
      serviceId,
      connectionString: databaseUrl,
      ssl: { rejectUnauthorized: false },
    };
  }

  if (!pgHost || !pgPort || !pgDatabase || !pgUser || !pgPassword) {
    throw new Error(
      'Missing database credentials in environment (provide DATABASE_PUBLIC_URL or PGHOST/PGPORT/PGDATABASE/PGUSER/PGPASSWORD).'
    );
  }

  return {
    source: 'env:PGHOST+PGPORT+PGDATABASE+PGUSER+PGPASSWORD',
    projectName,
    projectId,
    serviceName,
    serviceId,
    host: pgHost,
    port: pgPort,
    database: pgDatabase,
    user: pgUser,
    password: pgPassword,
    ssl: (env.PGSSLMODE || 'require') !== 'disable' ? { rejectUnauthorized: false } : false,
  };
}

function buildMigrationPlan({ migrationsDir, appliedRows = [], existingTables = [] }) {
  const appliedByVersion = new Map(appliedRows.map((r) => [String(r.version), r]));
  const existingSet = new Set(existingTables.map((t) => String(t).toLowerCase()));
  const plan = [];

  for (const item of MIGRATIONS_MANIFEST) {
    const fullPath = path.join(migrationsDir, item.file);
    if (!fs.existsSync(fullPath)) {
      throw new Error(`Missing migration file: ${item.file}`);
    }
    const sql = fs.readFileSync(fullPath, 'utf8');
    const checksum = computeSha256(sql);
    const applied = appliedByVersion.get(item.version);

    if (applied) {
      if (!applied.checksum) {
        throw new Error(
          `Safety halt on migration ${item.version}: stored checksum is NULL. Refusing to assume integrity.`
        );
      }
      if (applied.checksum !== checksum) {
        throw new Error(
          `Safety halt on migration ${item.version} (${item.file}): checksum mismatch (applied=${applied.checksum}, disk=${checksum}).`
        );
      }
      plan.push({
        version: item.version,
        name: item.name,
        file: item.file,
        action: 'SKIP_APPLIED',
        checksum,
        createsTables: item.createsTables,
        constraintsAdded: item.constraintsAdded,
      });
      continue;
    }

    const collidingTables = item.createsTables.filter((t) => existingSet.has(t.toLowerCase()));
    if (collidingTables.length > 0) {
      throw new Error(
        `Safety halt on unrecorded migration ${item.version}: pre-existing Phase 2 table(s) found without migration record: ${collidingTables.join(', ')}`
      );
    }

    plan.push({
      version: item.version,
      name: item.name,
      file: item.file,
      action: 'APPLY',
      checksum,
      sql,
      atomicBodySql: stripOuterTransaction(sql),
      createsTables: item.createsTables,
      constraintsAdded: item.constraintsAdded,
    });
  }

  return plan;
}

/**
 * Concrete PostgreSQL Transaction Adapter wrapping any node-pg compatible client
 * (`{ query(sql, params?) }`). Executes DDL + parameterized checksum record inside
 * one atomic transaction with ROLLBACK on any failure.
 */
function createPostgresAdapter(pgClient) {
  if (!pgClient || typeof pgClient.query !== 'function') {
    throw new Error('createPostgresAdapter requires a client with a query(sql, params) method.');
  }

  return {
    async listExistingTables() {
      const res = await pgClient.query(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name;"
      );
      return (res.rows || []).map((r) => r.table_name);
    },

    async listAppliedMigrations() {
      const res = await pgClient.query(
        'SELECT version, name, checksum FROM phase2_schema_migrations ORDER BY version;'
      );
      return res.rows || [];
    },

    async applyMigrationAtomically({ version, name, checksum, atomicBodySql, recordChecksumSql }) {
      await pgClient.query('BEGIN');
      try {
        await pgClient.query(atomicBodySql);
        await pgClient.query(recordChecksumSql, [version, name, checksum]);
        await pgClient.query('COMMIT');
      } catch (err) {
        try {
          await pgClient.query('ROLLBACK');
        } catch (_) {
          // Preserve original failure reason
        }
        throw err;
      }
    },
  };
}

/**
 * Executes a migration plan atomically per migration.
 * - Verifies target BEFORE any dbAdapter method is called.
 * - Live execution (dryRun === false) is disabled by default unless explicitApproval === true.
 */
async function executeMigrations({
  migrationsDir,
  projectName,
  projectId,
  serviceName,
  serviceId,
  environmentName,
  databaseUrl,
  pgHost,
  pgPort,
  databaseName,
  verifiedRailwayMetadata = null,
  allowInternalRailwayRuntime = false,
  dbAdapter,
  dryRun = true,
  explicitApproval = false,
}) {
  assertSafeTargetContext({
    projectName,
    projectId,
    serviceName,
    serviceId,
    environmentName,
    databaseUrl,
    pgHost,
    pgPort,
    databaseName,
    verifiedRailwayMetadata,
    allowInternalRailwayRuntime,
  });

  if (dryRun === false && explicitApproval !== true) {
    throw new Error(
      'BLOCKED: Live migration execution is disabled by default and requires explicitApproval === true.'
    );
  }
  if (dryRun === false && !verifiedRailwayMetadata) {
    throw new Error(
      'BLOCKED: Live migration execution unconditionally requires verifiedRailwayMetadata.'
    );
  }

  const existingTables = await dbAdapter.listExistingTables();
  const hasMigrationsTable = existingTables.map((t) => t.toLowerCase()).includes('phase2_schema_migrations');
  const appliedRows = hasMigrationsTable ? await dbAdapter.listAppliedMigrations() : [];

  const plan = buildMigrationPlan({ migrationsDir, appliedRows, existingTables });
  const results = [];

  for (const step of plan) {
    if (step.action === 'SKIP_APPLIED') {
      results.push({ version: step.version, file: step.file, action: 'SKIPPED', checksum: step.checksum });
      continue;
    }
    if (dryRun) {
      results.push({
        version: step.version,
        file: step.file,
        action: 'DRY_RUN_WOULD_APPLY',
        checksum: step.checksum,
        createsTables: step.createsTables,
      });
      continue;
    }
    const recordChecksumSql = `
      INSERT INTO phase2_schema_migrations (version, name, checksum)
      VALUES ($1, $2, $3)
      ON CONFLICT (version) DO UPDATE
      SET checksum = EXCLUDED.checksum
      WHERE phase2_schema_migrations.checksum IS NULL;
    `.trim();

    await dbAdapter.applyMigrationAtomically({
      version: step.version,
      name: step.name,
      checksum: step.checksum,
      atomicBodySql: step.atomicBodySql,
      recordChecksumSql,
    });
    results.push({ version: step.version, file: step.file, action: 'APPLIED', checksum: step.checksum });
  }

  return results;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.includes('--offline-dry-run')) {
    const migDir = path.join(__dirname, 'migrations');
    assertSafeTargetContext({
      projectName: ALLOWED_RAILWAY_PROJECT,
      projectId: ALLOWED_RAILWAY_PROJECT_ID,
      serviceName: ALLOWED_RAILWAY_SERVICE,
      serviceId: ALLOWED_RAILWAY_SERVICE_ID,
      environmentName: 'production',
      skipEndpointCheckForOfflineDryRun: true,
    });
    const plan = buildMigrationPlan({ migrationsDir: migDir, appliedRows: [], existingTables: [] });
    console.log(
      JSON.stringify(
        {
          mode: 'offline_dry_run_no_sql_executed',
          verified_project: ALLOWED_RAILWAY_PROJECT,
          verified_project_id: ALLOWED_RAILWAY_PROJECT_ID,
          verified_service: ALLOWED_RAILWAY_SERVICE,
          verified_service_id: ALLOWED_RAILWAY_SERVICE_ID,
          steps: plan.map((p) => ({
            order: p.version,
            file: p.file,
            action: p.action,
            sha256: p.checksum,
            createsTables: p.createsTables,
            constraintsAdded: p.constraintsAdded,
          })),
        },
        null,
        2
      )
    );
  } else {
    console.error(
      'BLOCKED: Live migration execution is disabled by default. Use --offline-dry-run for read-only inspection.'
    );
    process.exit(1);
  }
}

module.exports = {
  ALLOWED_RAILWAY_PROJECT,
  ALLOWED_RAILWAY_PROJECT_ID,
  ALLOWED_RAILWAY_SERVICE,
  ALLOWED_RAILWAY_SERVICE_ID,
  ALLOWED_DATABASE_NAME,
  ALLOWED_PUBLIC_HOST,
  ALLOWED_PUBLIC_PORT,
  ALLOWED_INTERNAL_HOST,
  ALLOWED_INTERNAL_PORT,
  MIGRATIONS_MANIFEST,
  computeSha256,
  stripOuterTransaction,
  parseEndpoint,
  assertSafeTargetContext,
  loadDbConfigFromEnv,
  buildMigrationPlan,
  createPostgresAdapter,
  executeMigrations,
};
