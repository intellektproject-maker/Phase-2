/**
 * Live Migration Execution Wrapper for Intellekt Academy Phase 2.
 *
 * Safety Architecture:
 *  1. Live execution is DISABLED by default and NEVER reads approval or backup paths
 *     from environment variables. Callers must pass explicitApproval === true, the exact
 *     approvalPhrase, and an explicit backupFilePath (--approve-live=<PHRASE> and
 *     --backup-file=<PATH>).
 *  2. Verifies the backup archive on disk BEFORE calling Railway CLI or PostgreSQL:
 *       - Exists, is a regular file, extension is .dump, size > 0
 *       - Canonical path (realpath) is directly inside D:\Intellekt-Docker\Backups
 *       - Corresponding .dump.sha256 exists, is well-formed, and matches recalculated SHA-256
 *  3. Acquires target identity directly from Railway CLI (`railway status --json` and
 *     `railway variable list --json`), cross-checking both responses against:
 *       - Project: intellekt-testing (e6ed5fc6-c770-4d52-8ea3-726ea738e1e7)
 *       - Service: Postgres          (c19cfa6c-5f48-4a1b-982d-a5d3491eb376)
 *       - Database: railway
 *       - Public endpoint: shortline.proxy.rlwy.net:34052
 *  4. Blocks "trustworthy-unity" and rejects missing or inconsistent metadata BEFORE any
 *     PostgreSQL client is created or connected.
 *  5. Preserves db/migrate.js single-transaction adapter and SHA-256 checksum logic.
 *  6. Guarantees client.end() inside try/finally and redacts any credentials/URLs from errors.
 */

const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const tls = require('tls');

const {
  ALLOWED_RAILWAY_PROJECT,
  ALLOWED_RAILWAY_PROJECT_ID,
  ALLOWED_RAILWAY_SERVICE,
  ALLOWED_RAILWAY_SERVICE_ID,
  ALLOWED_DATABASE_NAME,
  ALLOWED_PUBLIC_HOST,
  ALLOWED_PUBLIC_PORT,
  ALLOWED_INTERNAL_HOST,
  parseEndpoint,
  assertSafeTargetContext,
  createPostgresAdapter,
  executeMigrations,
} = require('./migrate');

const REQUIRED_APPROVAL_PHRASE = 'APPLY_PHASE2_MIGRATIONS_TO_INTELLEKT_TESTING_E6ED5FC6';
const APPROVED_BACKUP_DIR = 'D:\\Intellekt-Docker\\Backups';
const APPROVED_PG_CA_CERT_PATH = 'D:\\Intellekt-Docker\\Phase2\\config\\intellekt-testing-pg-root.crt';

function sanitizeErrorText(text) {
  return String(text || '')
    .replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, '[REDACTED_DB_URL]')
    .replace(/(password\s*[:=]\s*)[^\s,;]+/gi, '$1[REDACTED]')
    .replace(/(token|secret|api[_-]?key)\s*[:=]\s*[^\s,;]+/gi, '$1=[REDACTED]');
}

function resolveWindowsRailwayShim(pathEnv = process.env.PATH || '') {
  const dirs = String(pathEnv)
    .split(path.delimiter)
    .map((d) => d.trim().replace(/^"|"$/g, ''))
    .filter(Boolean);

  for (const dir of dirs) {
    for (const candidate of ['railway.exe', 'railway.cmd']) {
      const fullPath = path.join(dir, candidate);
      if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
        return { executable: fullPath, isBatch: candidate.endsWith('.cmd') };
      }
    }
  }
  throw new Error('BLOCKED: Could not locate railway.exe or railway.cmd on Windows PATH.');
}

function defaultExecRailwayCli(
  args,
  {
    platform = process.platform,
    pathEnv = process.env.PATH || '',
    execFileSyncFn = execFileSync,
    comSpec = process.env.ComSpec || 'cmd.exe',
  } = {}
) {
  if (!Array.isArray(args) || args.some((a) => typeof a !== 'string' || !/^[A-Za-z0-9_.-]+$/.test(a))) {
    throw new Error('BLOCKED: Unsafe Railway CLI argument detected.');
  }

  if (platform === 'win32') {
    const resolved = resolveWindowsRailwayShim(pathEnv);
    if (!resolved.isBatch) {
      return execFileSyncFn(resolved.executable, args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
      });
    }
    return execFileSyncFn(comSpec, ['/d', '/c', resolved.executable, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
    });
  }

  return execFileSyncFn('railway', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
  });
}

function defaultCreatePgClient(connConfig) {
  let PgClient;
  try {
    ({ Client: PgClient } = require('pg'));
  } catch (err) {
    throw new Error('The "pg" package is required for live PostgreSQL execution (not installed).');
  }
  return new PgClient(connConfig);
}

function assertExplicitLiveApproval({ explicitApproval, approvalPhrase }) {
  if (explicitApproval !== true || approvalPhrase !== REQUIRED_APPROVAL_PHRASE) {
    throw new Error(
      `BLOCKED: Live migration execution is disabled by default. Explicit approval and exact phrase "${REQUIRED_APPROVAL_PHRASE}" are required.`
    );
  }
}

/**
 * Verifies the pre-migration PostgreSQL backup artifact and its SHA-256 checksum sidecar.
 */
function verifyBackupArtifact(backupFilePath, { approvedBackupDir = APPROVED_BACKUP_DIR } = {}) {
  if (!backupFilePath || typeof backupFilePath !== 'string' || !backupFilePath.trim()) {
    throw new Error('BLOCKED: Explicit --backup-file=<path> argument is required.');
  }

  if (!fs.existsSync(approvedBackupDir)) {
    throw new Error(`BLOCKED: Approved backup directory does not exist: ${approvedBackupDir}`);
  }
  const canonicalDir = fs.realpathSync(approvedBackupDir);

  if (!fs.existsSync(backupFilePath)) {
    throw new Error(`BLOCKED: Backup file does not exist: ${backupFilePath}`);
  }
  const canonicalBackup = fs.realpathSync(backupFilePath);

  const backupParent = path.dirname(canonicalBackup);
  if (backupParent.toLowerCase() !== canonicalDir.toLowerCase()) {
    throw new Error(
      `BLOCKED: Backup file must be directly inside ${canonicalDir} (got parent ${backupParent}).`
    );
  }

  if (path.extname(canonicalBackup).toLowerCase() !== '.dump') {
    throw new Error(`BLOCKED: Backup file must have .dump extension (got ${path.basename(canonicalBackup)}).`);
  }

  const dumpStat = fs.statSync(canonicalBackup);
  if (!dumpStat.isFile() || dumpStat.size <= 0) {
    throw new Error(`BLOCKED: Backup file must be a non-empty regular file (size=${dumpStat.size}).`);
  }

  const shaPath = `${canonicalBackup}.sha256`;
  if (!fs.existsSync(shaPath) || !fs.statSync(shaPath).isFile()) {
    throw new Error(`BLOCKED: Missing backup SHA-256 checksum file: ${shaPath}`);
  }

  const shaContent = fs.readFileSync(shaPath, 'utf8').trim();
  const match = shaContent.match(/^([a-f0-9]{64})(?:\s+\*?([^\r\n]+))?$/i);
  if (!match) {
    throw new Error(`BLOCKED: Malformed backup SHA-256 checksum file: ${shaPath}`);
  }

  const expectedHash = match[1].toLowerCase();
  const recordedName = match[2] ? match[2].trim() : null;
  if (recordedName && path.basename(recordedName).toLowerCase() !== path.basename(canonicalBackup).toLowerCase()) {
    throw new Error(
      `BLOCKED: Checksum file filename mismatch (expected ${path.basename(canonicalBackup)}, got ${recordedName}).`
    );
  }

  const dumpBytes = fs.readFileSync(canonicalBackup);
  const actualHash = crypto.createHash('sha256').update(dumpBytes).digest('hex').toLowerCase();
  if (actualHash !== expectedHash) {
    throw new Error(
      `BLOCKED: Backup SHA-256 checksum mismatch (expected ${expectedHash}, actual ${actualHash}).`
    );
  }

  return {
    backupFile: canonicalBackup,
    shaFile: shaPath,
    sizeBytes: dumpStat.size,
    sha256: actualHash,
  };
}

/**
 * Loads and validates the approved PostgreSQL Root CA PEM certificate.
 * Fails closed if missing, unreadable, malformed, or expired. Never weakens
 * strict TLS verification.
 */
function loadApprovedPostgresCaCert(caCertPath = APPROVED_PG_CA_CERT_PATH) {
  if (!caCertPath || typeof caCertPath !== 'string' || !caCertPath.trim()) {
    throw new Error('BLOCKED: Approved PostgreSQL CA certificate path is required.');
  }
  if (!fs.existsSync(caCertPath) || !fs.statSync(caCertPath).isFile()) {
    throw new Error(`BLOCKED: Approved PostgreSQL CA certificate not found: ${caCertPath}`);
  }

  let pem;
  try {
    pem = fs.readFileSync(caCertPath, 'utf8').trim();
  } catch (err) {
    throw new Error(`BLOCKED: Unable to read PostgreSQL CA certificate (${err.message}).`);
  }

  if (!pem || !pem.includes('-----BEGIN CERTIFICATE-----') || !pem.includes('-----END CERTIFICATE-----')) {
    throw new Error(`BLOCKED: Invalid PostgreSQL CA certificate PEM format: ${caCertPath}`);
  }

  let cert;
  try {
    cert = new crypto.X509Certificate(pem);
  } catch (err) {
    throw new Error(`BLOCKED: Invalid PostgreSQL CA certificate (${err.message}).`);
  }

  const validToMs = Date.parse(cert.validTo);
  if (Number.isFinite(validToMs) && Date.now() > validToMs) {
    throw new Error(`BLOCKED: Approved PostgreSQL CA certificate has expired (${cert.validTo}).`);
  }

  return {
    caCertPath: fs.realpathSync(caCertPath),
    caPem: pem,
    subject: cert.subject,
    validTo: cert.validTo,
  };
}

/**
 * Fetches and cross-checks Railway project/service/endpoint metadata directly from Railway CLI.
 * Credentials stay in memory only and are never returned in logs or error messages.
 */
function acquireAndVerifyRailwayTarget({ execCli = defaultExecRailwayCli, caCertPem } = {}) {
  if (!caCertPem || typeof caCertPem !== 'string') {
    throw new Error('BLOCKED: Verified PostgreSQL CA certificate PEM is required.');
  }
  const statusRaw = execCli([
    'status',
    '--project',
    ALLOWED_RAILWAY_PROJECT,
    '--environment',
    'production',
    '--json',
  ]);
  const statusJson = JSON.parse(statusRaw);

  const statusJoined = JSON.stringify({
    name: statusJson.name,
    id: statusJson.id,
  }).toLowerCase();
  if (statusJoined.includes('trustworthy-unity')) {
    throw new Error('BLOCKED: Refusing to target trustworthy-unity.');
  }

  if (statusJson.name !== ALLOWED_RAILWAY_PROJECT || statusJson.id !== ALLOWED_RAILWAY_PROJECT_ID) {
    throw new Error(
      `BLOCKED: Railway status project mismatch (got name="${statusJson.name}", id="${statusJson.id}").`
    );
  }

  const services = (statusJson.services && statusJson.services.edges) || [];
  const pgNode = services.map((e) => e && e.node).find((n) => n && n.name === ALLOWED_RAILWAY_SERVICE);
  if (!pgNode || pgNode.id !== ALLOWED_RAILWAY_SERVICE_ID) {
    throw new Error(
      `BLOCKED: Railway status Postgres service mismatch (got id="${pgNode ? pgNode.id : 'missing'}").`
    );
  }

  const varsRaw = execCli([
    'variable',
    'list',
    '-p',
    ALLOWED_RAILWAY_PROJECT,
    '-e',
    'production',
    '-s',
    ALLOWED_RAILWAY_SERVICE,
    '--json',
  ]);
  const pgVars = JSON.parse(varsRaw);

  const rawGuardText = `${pgVars.RAILWAY_PROJECT_NAME || ''} ${pgVars.RAILWAY_TCP_PROXY_DOMAIN || ''} ${pgVars.DATABASE_PUBLIC_URL || ''}`.toLowerCase();
  if (rawGuardText.includes('trustworthy-unity')) {
    throw new Error('BLOCKED: Refusing to target trustworthy-unity.');
  }

  if (
    pgVars.RAILWAY_PROJECT_NAME !== ALLOWED_RAILWAY_PROJECT ||
    pgVars.RAILWAY_PROJECT_ID !== ALLOWED_RAILWAY_PROJECT_ID ||
    pgVars.RAILWAY_SERVICE_NAME !== ALLOWED_RAILWAY_SERVICE ||
    pgVars.RAILWAY_SERVICE_ID !== ALLOWED_RAILWAY_SERVICE_ID
  ) {
    throw new Error('BLOCKED: Railway Postgres variable metadata does not match intellekt-testing/Postgres IDs.');
  }

  if (
    pgVars.PGDATABASE !== ALLOWED_DATABASE_NAME ||
    pgVars.POSTGRES_DB !== ALLOWED_DATABASE_NAME
  ) {
    throw new Error(
      `BLOCKED: Unexpected Postgres database name (PGDATABASE="${pgVars.PGDATABASE || 'missing'}", POSTGRES_DB="${pgVars.POSTGRES_DB || 'missing'}").`
    );
  }

  const endpoint = parseEndpoint({ databaseUrl: pgVars.DATABASE_PUBLIC_URL });
  if (
    pgVars.RAILWAY_TCP_PROXY_DOMAIN !== ALLOWED_PUBLIC_HOST ||
    Number(pgVars.RAILWAY_TCP_PROXY_PORT) !== ALLOWED_PUBLIC_PORT ||
    endpoint.host !== ALLOWED_PUBLIC_HOST ||
    endpoint.port !== ALLOWED_PUBLIC_PORT ||
    endpoint.databaseName !== ALLOWED_DATABASE_NAME
  ) {
    throw new Error(
      `BLOCKED: Railway public endpoint mismatch (got ${endpoint.host}:${endpoint.port}/${endpoint.databaseName}).`
    );
  }

  if (!pgVars.PGUSER || !pgVars.PGPASSWORD) {
    throw new Error('BLOCKED: Missing PGUSER or PGPASSWORD in Railway Postgres variables.');
  }

  const verifiedRailwayMetadata = {
    projectName: statusJson.name,
    projectId: statusJson.id,
    serviceName: pgNode.name,
    serviceId: pgNode.id,
    tcpProxyDomain: pgVars.RAILWAY_TCP_PROXY_DOMAIN,
    tcpProxyPort: Number(pgVars.RAILWAY_TCP_PROXY_PORT),
    privateDomain: pgVars.RAILWAY_PRIVATE_DOMAIN || '',
  };

  assertSafeTargetContext({
    projectName: statusJson.name,
    projectId: statusJson.id,
    serviceName: pgNode.name,
    serviceId: pgNode.id,
    environmentName: pgVars.RAILWAY_ENVIRONMENT_NAME || 'production',
    databaseUrl: pgVars.DATABASE_PUBLIC_URL,
    verifiedRailwayMetadata,
  });

  if (ALLOWED_INTERNAL_HOST !== 'postgres.railway.internal') {
    throw new Error('BLOCKED: Unexpected ALLOWED_INTERNAL_HOST configuration.');
  }
  if (pgVars.RAILWAY_PRIVATE_DOMAIN && pgVars.RAILWAY_PRIVATE_DOMAIN !== ALLOWED_INTERNAL_HOST) {
    throw new Error(
      `BLOCKED: Railway private domain mismatch (got "${pgVars.RAILWAY_PRIVATE_DOMAIN}").`
    );
  }

  const pgConnectionConfig = {
    host: endpoint.host,
    port: endpoint.port,
    database: endpoint.databaseName,
    user: pgVars.PGUSER,
    password: pgVars.PGPASSWORD,
    ssl: {
      rejectUnauthorized: true,
      ca: caCertPem,
      minVersion: 'TLSv1.2',
      checkServerIdentity: (hostname, cert) => {
        if (hostname !== ALLOWED_PUBLIC_HOST) {
          return new Error(
            `BLOCKED: Unexpected TLS connection hostname "${hostname}". Expected "${ALLOWED_PUBLIC_HOST}".`
          );
        }
        return tls.checkServerIdentity(ALLOWED_INTERNAL_HOST, cert);
      },
    },
  };

  return { verifiedRailwayMetadata, pgConnectionConfig };
}

/**
 * Executes Phase 2 migrations against verified Railway Postgres ONLY when explicitly approved
 * and after verifying the .dump backup file + SHA-256 checksum on disk.
 */
async function runMigrationsLive({
  migrationsDir = path.join(__dirname, 'migrations'),
  explicitApproval = false,
  approvalPhrase = '',
  backupFilePath = '',
  approvedBackupDir = APPROVED_BACKUP_DIR,
  caCertPath = APPROVED_PG_CA_CERT_PATH,
  execCli = defaultExecRailwayCli,
  createPgClient = defaultCreatePgClient,
} = {}) {
  // 1. Refuse immediately before any backup IO, CLI, or DB call unless explicitly approved
  assertExplicitLiveApproval({ explicitApproval, approvalPhrase });

  // 2. Verify backup .dump file and SHA-256 checksum inside approved backup directory
  verifyBackupArtifact(backupFilePath, { approvedBackupDir });

  // 3. Load and validate PostgreSQL Root CA certificate (fail closed before Railway CLI or DB)
  const { caPem } = loadApprovedPostgresCaCert(caCertPath);

  // 4. Acquire and verify target metadata directly via Railway CLI
  const { verifiedRailwayMetadata, pgConnectionConfig } = acquireAndVerifyRailwayTarget({ execCli, caCertPem: caPem });

  // 5. Only after all identity, backup, and CA checks pass, instantiate client and connect
  const client = createPgClient(pgConnectionConfig);
  try {
    await client.connect();
    const adapter = createPostgresAdapter(client);

    return await executeMigrations({
      migrationsDir,
      projectName: verifiedRailwayMetadata.projectName,
      projectId: verifiedRailwayMetadata.projectId,
      serviceName: verifiedRailwayMetadata.serviceName,
      serviceId: verifiedRailwayMetadata.serviceId,
      environmentName: 'production',
      pgHost: pgConnectionConfig.host,
      pgPort: pgConnectionConfig.port,
      databaseName: pgConnectionConfig.database,
      verifiedRailwayMetadata,
      dbAdapter: adapter,
      dryRun: false,
      explicitApproval: true,
    });
  } catch (err) {
    throw new Error(sanitizeErrorText(err.message));
  } finally {
    pgConnectionConfig.password = undefined;
    try {
      await client.end();
    } catch (_) {
      // Do not mask primary error with cleanup error
    }
  }
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const approveArg = args.find((a) => a.startsWith('--approve-live='));
  const backupArg = args.find((a) => a.startsWith('--backup-file='));
  const approvalPhrase = approveArg ? approveArg.slice('--approve-live='.length) : '';
  const backupFilePath = backupArg ? backupArg.slice('--backup-file='.length) : '';
  const explicitApproval = Boolean(approveArg) && Boolean(backupArg);

  runMigrationsLive({ explicitApproval, approvalPhrase, backupFilePath })
    .then((results) => {
      console.log(
        JSON.stringify(
          {
            status: 'completed',
            project: ALLOWED_RAILWAY_PROJECT,
            project_id: ALLOWED_RAILWAY_PROJECT_ID,
            service: ALLOWED_RAILWAY_SERVICE,
            service_id: ALLOWED_RAILWAY_SERVICE_ID,
            results,
          },
          null,
          2
        )
      );
    })
    .catch((err) => {
      console.error(sanitizeErrorText(err.message));
      process.exit(1);
    });
}

module.exports = {
  REQUIRED_APPROVAL_PHRASE,
  APPROVED_BACKUP_DIR,
  APPROVED_PG_CA_CERT_PATH,
  sanitizeErrorText,
  resolveWindowsRailwayShim,
  defaultExecRailwayCli,
  assertExplicitLiveApproval,
  verifyBackupArtifact,
  loadApprovedPostgresCaCert,
  acquireAndVerifyRailwayTarget,
  runMigrationsLive,
};
