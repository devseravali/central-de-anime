import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { spawn as nodeSpawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  APPROVED_MIGRATION_SHA256, AdminAuthorizationError, approvedMigrationFromEnv, assertApprovedMigrationChecksum,
  assertBackupOrReconstructionConfirmed, assertResidualRiskAcknowledged, authorizeProductionAdmin, migrationOperation,
  type MigrationPreflightTicket,
} from '../src/config/productionAdmin';
import { captureMigrationSnapshot } from '../src/config/migrationSnapshot';
import { loadEnvironment } from '../src/config/environment';
import { isDirectExecution } from '../src/seed/utils/caminhos';
import {
  assertCleanInvocation, consumeAuthorizationNonce, openReadOnlyClient, readUsedNonces, safeMessage, writeAudit,
} from './prod-admin-common';

const migrationsPath = resolve(import.meta.dirname, '..', 'prisma', 'migrations');
const ticketDirectory = resolve(import.meta.dirname, '..', '.prod-admin-tickets');

type PostAuditRow = { migration_name: string; checksum: string; finished_at: unknown; rolled_back_at: unknown };

export type ProdMigrateDeps = Partial<{
  spawnChild: typeof nodeSpawn;
  writeTicketFile: (path: string, contents: string) => void;
  removeTicketFile: (path: string) => void;
  ensureTicketDirectory: (path: string) => void;
  randomToken: () => string;
  consumeNonce: typeof consumeAuthorizationNonce;
  writeAuditRecord: typeof writeAudit;
  usedNonces: ReturnType<typeof readUsedNonces>;
  openClient: typeof openReadOnlyClient;
  now: () => Date;
}>;

function buildChildEnv(token: string, ticketPath: string): NodeJS.ProcessEnv {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(?:SystemRoot|WINDIR|PATH|TEMP|TMP|HOME|USERPROFILE|LOCALAPPDATA|APPDATA)$/i.test(key)));
  return {
    ...inherited,
    APP_ENV: 'production',
    PROD_ADMIN_OPERATION: process.env.PROD_ADMIN_OPERATION,
    PROD_ADMIN_CONFIRMATION: process.env.PROD_ADMIN_CONFIRMATION,
    PROD_ADMIN_REASON: process.env.PROD_ADMIN_REASON,
    PROD_ADMIN_EXPIRES_AT: process.env.PROD_ADMIN_EXPIRES_AT,
    PROD_ADMIN_RISK_ACK: process.env.PROD_ADMIN_RISK_ACK,
    PROD_ADMIN_PREFLIGHT_FILE: ticketPath,
    PROD_ADMIN_PREFLIGHT_TOKEN: token,
    CHECKPOINT_DISABLE: '1',
    PRISMA_HIDE_UPDATE_MESSAGE: '1',
  };
}

// Executa supervisionadamente "prisma migrate deploy" em producao. Nunca
// declara a identidade da sessao interna do Schema Engine como comprovada:
// exige reconhecimento explicito do risco residual e so prossegue apos
// autorizacao, confirmacao humana, checksum e snapshot aprovados. Audita
// as 13 migrations depois da execucao, antes de considerar o resultado valido.
export async function main(deps: ProdMigrateDeps = {}): Promise<void> {
  const spawnChild = deps.spawnChild ?? nodeSpawn;
  const writeTicketFile = deps.writeTicketFile ?? ((path, contents) => writeFileSync(path, contents, { mode: 0o600 }));
  const removeTicketFile = deps.removeTicketFile ?? (path => {
    try {
      rmSync(path, { force: true });
    } catch {
      // Melhor esforco: a auditoria ja registra o resultado da operacao.
    }
  });
  const ensureTicketDirectory = deps.ensureTicketDirectory ?? (path => mkdirSync(path, { recursive: true, mode: 0o700 }));
  const randomToken = deps.randomToken ?? (() => randomBytes(32).toString('hex'));
  const consumeNonce = deps.consumeNonce ?? consumeAuthorizationNonce;
  const writeAuditRecord = deps.writeAuditRecord ?? writeAudit;
  const now = deps.now ?? (() => new Date());
  const openClient = deps.openClient ?? openReadOnlyClient;

  assertCleanInvocation();
  const approved = approvedMigrationFromEnv(process.env);
  const operation = migrationOperation(approved);
  const usedNonces = deps.usedNonces ?? readUsedNonces();
  const auth = authorizeProductionAdmin(operation, process.env, now(), usedNonces);
  assertResidualRiskAcknowledged('migrate', process.env);
  const backupMode = assertBackupOrReconstructionConfirmed(process.env);

  const snapshot = captureMigrationSnapshot(migrationsPath);
  assertApprovedMigrationChecksum(approved, snapshot.readMigration(approved));

  const environment = loadEnvironment();
  const administrativeUrl = environment.values.DATABASE_URL_UNPOOLED;
  if (!administrativeUrl) throw new AdminAuthorizationError('DATABASE_URL_UNPOOLED obrigatoria para migrate deploy.');
  const hostname = new URL(administrativeUrl).hostname;

  consumeNonce(auth);
  writeAuditRecord(auth, hostname, 'iniciada',
    'Execucao supervisionada de migrate deploy iniciada; identidade do Schema Engine nao verificavel.',
    now(), 'migrate', backupMode);

  const token = randomToken();
  ensureTicketDirectory(ticketDirectory);
  const ticketPath = resolve(ticketDirectory, `${auth.nonce}.json`);
  const ticket: MigrationPreflightTicket = Object.freeze({
    token, parentPid: process.pid, operation, nonce: auth.nonce, expiresAt: process.env.PROD_ADMIN_EXPIRES_AT ?? '',
    migration: approved, migrationSha256: APPROVED_MIGRATION_SHA256[approved as keyof typeof APPROVED_MIGRATION_SHA256],
    migrationsPath, migrationNames: snapshot.migrations.map(item => item.name),
    migrationBytesSha256: Object.freeze(Object.fromEntries(snapshot.migrations.map(item => [item.name, item.sha256]))),
    lockSha256: createHash('sha256').update(snapshot.readLock()).digest('hex'),
  });

  let exitCode: number;
  try {
    writeTicketFile(ticketPath, JSON.stringify(ticket));
    const childEnv = buildChildEnv(token, ticketPath);
    const require = createRequire(import.meta.url);
    exitCode = await new Promise<number>((resolvePromise, rejectPromise) => {
      const child = spawnChild(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'], {
        stdio: 'pipe', cwd: resolve(import.meta.dirname, '..'), env: childEnv, shell: false,
      });
      child.on('error', rejectPromise);
      child.on('exit', code => resolvePromise(code ?? 1));
    });
  } finally {
    removeTicketFile(ticketPath);
  }

  if (exitCode !== 0) {
    writeAuditRecord(auth, hostname, 'falhou', 'Prisma CLI (migrate deploy) retornou codigo diferente de zero.', now());
    throw new AdminAuthorizationError('Execucao de migrate deploy falhou; audite _prisma_migrations antes de qualquer nova tentativa.');
  }

  const { client, identity } = await openClient('DATABASE_URL_UNPOOLED');
  try {
    const { rows } = await client.query<PostAuditRow>(
      'select migration_name, checksum, finished_at, rolled_back_at from public._prisma_migrations order by migration_name',
    );
    const expectedNames = snapshot.migrations.map(item => item.name);
    const appliedNames = [...rows.map(row => row.migration_name)].sort();
    const incomplete = rows.filter(row => row.finished_at == null || row.rolled_back_at != null);
    const checksumMismatch = rows.filter(row => {
      const migration = snapshot.migrations.find(item => item.name === row.migration_name);
      return !migration || migration.sha256 !== row.checksum;
    });
    const ok = JSON.stringify(appliedNames) === JSON.stringify(expectedNames) &&
      incomplete.length === 0 && checksumMismatch.length === 0;
    console.log(JSON.stringify({
      result: ok ? 'concluida' : 'divergente',
      migrations: appliedNames,
      incomplete: incomplete.map(row => row.migration_name),
      checksumMismatch: checksumMismatch.map(row => row.migration_name),
      identity: { database: identity.database, role: identity.role },
      limitacao: 'Identidade da sessao interna do Schema Engine nao foi, e nao pode ser, verificada por este processo.',
    }));
    writeAuditRecord(auth, hostname, ok ? 'concluida' : 'falhou',
      ok ? 'Auditoria pos-migration aprovada (13 migrations, ordem e checksums conferidos).' : 'Divergencia na auditoria pos-migration.',
      now());
    if (!ok) throw new AdminAuthorizationError('Auditoria pos-migration encontrou divergencia; investigar antes de prosseguir.');
  } finally {
    await client.query('ROLLBACK');
    await client.end();
  }
}

if (isDirectExecution(import.meta.url)) {
  void main().catch(error => {
    console.error(JSON.stringify({ result: 'falhou', message: safeMessage(error) }));
    process.exitCode = 1;
  });
}
