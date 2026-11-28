import { createHash, timingSafeEqual } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { sanitizeAdministrativeText } from './sanitization';
import { MIGRATION_MANIFEST } from './migrationManifest';

// Operacoes administrativas em producao exigem autorizacao explicita, restrita
// a UMA operacao aprovada, com confirmacao textual, motivo e expiracao curta.
// APP_ENV=production sozinho nunca autoriza nada.

export const APPROVED_MIGRATION_SHA256 = Object.freeze({
  '20261103220000_add_estacao_anime': '88aef3166236823d52ac5a131492ab61e048fe83ce89d831b87df42066e15bda',
});
export const APPROVED_MIGRATIONS: readonly (keyof typeof APPROVED_MIGRATION_SHA256)[] = [
  '20261103220000_add_estacao_anime',
];

export const PRODUCTION_DATABASE = 'postgres';
export const MAX_AUTHORIZATION_MINUTES = 30;

// Seeds individuais permitidos em producao, na ordem de dependencia.
// Tabelas listadas em `requires` precisam conter registros antes da execucao.
// `anime-status` e `fixtures` ficam de fora: atualizam/criam dados existentes.
export const PRODUCTION_SEEDS = {
  status: { requires: [] },
  generos: { requires: [] },
  estudios: { requires: [] },
  plataformas: { requires: [] },
  tags: { requires: [] },
  franquias: { requires: [] },
  capas: { requires: [] },
  estacoes: { requires: [] },
  animes: { requires: ['status', 'estudios', 'franquias', 'capas', 'estacoes'] },
  personagens: { requires: [] },
  episodios: { requires: ['animes'] },
  'anime-genero': { requires: ['animes', 'generos'] },
  'anime-personagem': { requires: ['animes', 'personagens'] },
  'anime-plataforma': { requires: ['animes', 'plataformas'] },
  'anime-tag': { requires: ['animes', 'tags'] },
} as const satisfies Record<string, { requires: readonly string[] }>;

export type ProductionSeed = keyof typeof PRODUCTION_SEEDS;

// Tabela(s) que cada seed popula, usada para exigir que as demais tabelas de
// aplicacao estejam vazias antes da primeira escrita em producao.
export const SEED_TARGET_TABLES: Readonly<Record<ProductionSeed, readonly string[]>> = Object.freeze({
  status: ['Status'], generos: ['Genero'], estudios: ['Estudio'], plataformas: ['Plataforma'],
  tags: ['AnimeTag'], franquias: ['Franquia'], capas: ['Capas'], estacoes: ['Estacao'],
  animes: ['Anime'], personagens: ['Personagem'], episodios: ['Episodio'],
  'anime-genero': ['AnimeGenero'], 'anime-personagem': ['AnimePersonagem'],
  'anime-plataforma': ['AnimePlataforma'], 'anime-tag': ['AnimeTagAnime'],
});

export const SEQUENCE_SYNC_OPERATION = 'sequences:sync';

// As 24 tabelas de aplicacao do schema atual (prisma/schema.prisma), usada
// para verificar ausencia de dados inesperados antes da primeira escrita.
export const ALL_APPLICATION_TABLES: readonly string[] = Object.freeze([
  'Anime', 'Franquia', 'Estudio', 'Status', 'Estacao', 'Episodio', 'Usuario', 'WatchProgress',
  'CacheAnime', 'AnimeTag', 'AnimeTagAnime', 'UsuarioFavoritoAnime', 'NotaAnimeUsuario', 'Personagem',
  'AnimePersonagem', 'AnimeGenero', 'AnimePlataforma', 'PersonagemFavorito', 'Admin', 'Sessao',
  'Capas', 'Genero', 'Plataforma', 'Filtro',
]);

// Fraseado exato que o operador precisa reconhecer para cada categoria de
// risco residual que nao pode ser eliminado pelos mecanismos atualmente
// disponiveis (ver investigacao da Etapa anterior). Isto nunca e aceito como
// prova de identidade ou exclusividade: e apenas o reconhecimento explicito,
// sempre registrado na auditoria, de que a limitacao existe e permanece.
export const RISK_ACKNOWLEDGEMENTS = Object.freeze({
  migrate: 'ACEITO RISCO MIGRATE: IDENTIDADE DA SESSAO DO SCHEMA ENGINE PRISMA NAO E VERIFICAVEL',
  seed: 'ACEITO RISCO SEED: EXCLUSIVIDADE DE ACESSO DURANTE A IMPORTACAO NAO E COMPROVAVEL',
  sequences: 'ACEITO RISCO SEQUENCES: EXCLUSIVIDADE OPERACIONAL NO SUPABASE NAO E COMPROVAVEL',
} as const);
export type RiskCategory = keyof typeof RISK_ACKNOWLEDGEMENTS;

export function assertResidualRiskAcknowledged(category: RiskCategory, env: NodeJS.ProcessEnv): string {
  const expected = RISK_ACKNOWLEDGEMENTS[category];
  if (env.PROD_ADMIN_RISK_ACK !== expected) {
    throw new AdminAuthorizationError(
      `PROD_ADMIN_RISK_ACK deve reconhecer explicitamente o risco residual de ${category}.`,
    );
  }
  return expected;
}

// Nao presume backup automatico do provedor (ausente no plano Free). Para um
// banco comprovadamente vazio, aceita a reconstrucao documentada em vez de um
// backup restauravel, nunca como substituto geral.
export const BACKUP_CONFIRMATIONS = Object.freeze({
  backup: 'BACKUP CONFIRMADO: ARQUIVO VALIDADO E RESTAURACAO ENSAIADA EM BANCO SEPARADO',
  reconstruction: 'RECONSTRUCAO CONFIRMADA: BANCO COMPROVADAMENTE VAZIO, SEM BACKUP RESTAURAVEL DISPONIVEL',
} as const);
export type BackupConfirmationMode = keyof typeof BACKUP_CONFIRMATIONS;

export function assertBackupOrReconstructionConfirmed(env: NodeJS.ProcessEnv): BackupConfirmationMode {
  const value = env.PROD_ADMIN_BACKUP_CONFIRMATION;
  if (value === BACKUP_CONFIRMATIONS.backup) return 'backup';
  if (value === BACKUP_CONFIRMATIONS.reconstruction) return 'reconstruction';
  throw new AdminAuthorizationError('PROD_ADMIN_BACKUP_CONFIRMATION deve confirmar backup validado ou reconstrucao de banco vazio.');
}

// Atestacoes operacionais que o codigo nao consegue verificar sozinho (estado
// do Render, clientes da aplicacao). Sao reconhecidas explicitamente como
// atestacao do operador, nunca apresentadas como fato verificado pelo sistema.
export const OPERATOR_ATTESTATIONS = Object.freeze({
  renderNotConnected: 'ATESTO: O SERVICO RENDER AINDA NAO ESTA CONECTADO A ESTE BANCO',
  noApplicationClients: 'ATESTO: NENHUM CLIENTE DA APLICACAO ESTA USANDO ESTE BANCO',
} as const);

export function assertOperatorAttestations(env: NodeJS.ProcessEnv): void {
  if (env.PROD_SEQUENCE_RENDER_NOT_CONNECTED !== OPERATOR_ATTESTATIONS.renderNotConnected) {
    throw new AdminAuthorizationError('PROD_SEQUENCE_RENDER_NOT_CONNECTED: atestacao obrigatoria de que o Render ainda nao esta conectado.');
  }
  if (env.PROD_SEQUENCE_NO_APP_CLIENTS !== OPERATOR_ATTESTATIONS.noApplicationClients) {
    throw new AdminAuthorizationError('PROD_SEQUENCE_NO_APP_CLIENTS: atestacao obrigatoria de que nenhum cliente da aplicacao esta ativo.');
  }
}

// Roles que o proprio Supabase mantem para automacoes e servicos internos
// (ver docs/supabase.md). A presenca delas em pg_stat_activity nunca e
// eliminavel pela aplicacao; qualquer outro role concorrente bloqueia.
export const SUPABASE_RESERVED_ROLES: readonly string[] = Object.freeze([
  'supabase_admin', 'supabase_auth_admin', 'supabase_storage_admin', 'supabase_etl_admin',
  'authenticator', 'anon', 'authenticated', 'service_role', 'pgbouncer', 'dashboard_user',
]);

export class AdminAuthorizationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AdminAuthorizationError';
  }
}

export type AdminAuthorization = Readonly<{
  operation: string;
  reason: string;
  expiresAt: Date;
  nonce: string;
}>;

export type MigrationPreflightTicket = Readonly<{
  token: string;
  parentPid: number;
  operation: string;
  nonce: string;
  expiresAt: string;
  migration: string;
  migrationSha256: string;
  migrationsPath: string;
  migrationNames: readonly string[];
  migrationBytesSha256: Readonly<Record<string, string>>;
  lockSha256: string;
}>;

export const migrationOperation = (name: string): string => `migrate:${name}`;
export const seedOperation = (name: string): string => `seed:${name}`;
export const confirmationFor = (operation: string): string => `CONFIRMO ${operation} EM ${PRODUCTION_DATABASE}`;

export function isApprovedOperation(operation: string): boolean {
  if (operation.startsWith('migrate:')) return APPROVED_MIGRATIONS.some(name => name === operation.slice(8));
  if (operation.startsWith('seed:')) return Object.hasOwn(PRODUCTION_SEEDS, operation.slice(5));
  return operation === SEQUENCE_SYNC_OPERATION;
}

export function authorizeProductionAdmin(
  expectedOperation: string,
  env: NodeJS.ProcessEnv,
  now: Date = new Date(),
  usedNonces: ReadonlySet<string> = new Set(),
): AdminAuthorization {
  if (env.APP_ENV !== 'production') {
    throw new AdminAuthorizationError('Operacoes administrativas de producao exigem APP_ENV=production explicito; local, staging e test nao sao alvos.');
  }
  if (env.APP_RUNTIME === 'production-deploy') {
    throw new AdminAuthorizationError('Operacoes administrativas nao rodam no runtime de deploy.');
  }
  if (!isApprovedOperation(expectedOperation)) {
    throw new AdminAuthorizationError('Operacao fora da lista de operacoes aprovadas.');
  }
  if (env.PROD_ADMIN_OPERATION !== expectedOperation) {
    throw new AdminAuthorizationError('PROD_ADMIN_OPERATION ausente ou diferente da operacao solicitada.');
  }
  if (env.PROD_ADMIN_CONFIRMATION !== confirmationFor(expectedOperation)) {
    throw new AdminAuthorizationError('PROD_ADMIN_CONFIRMATION ausente ou invalida para a operacao.');
  }
  const reason = env.PROD_ADMIN_REASON?.trim() ?? '';
  if (reason.length < 10 || reason.length > 200) {
    throw new AdminAuthorizationError('PROD_ADMIN_REASON deve ter entre 10 e 200 caracteres.');
  }
  const raw = env.PROD_ADMIN_EXPIRES_AT ?? '';
  const expiresAt = new Date(raw);
  if (!/^\d{4}-\d{2}-\d{2}T/.test(raw) || Number.isNaN(expiresAt.getTime())) {
    throw new AdminAuthorizationError('PROD_ADMIN_EXPIRES_AT deve ser uma data ISO-8601.');
  }
  if (expiresAt.getTime() <= now.getTime()) {
    throw new AdminAuthorizationError('Autorizacao expirada.');
  }
  if (expiresAt.getTime() - now.getTime() > MAX_AUTHORIZATION_MINUTES * 60_000) {
    throw new AdminAuthorizationError(`Autorizacao nao pode durar mais de ${MAX_AUTHORIZATION_MINUTES} minutos.`);
  }
  const nonce = createHash('sha256').update(`${expectedOperation}|${raw}|${reason}`).digest('hex').slice(0, 16);
  if (usedNonces.has(nonce)) {
    throw new AdminAuthorizationError('Autorizacao ja utilizada; emita uma nova.');
  }
  return Object.freeze({ operation: expectedOperation, reason, expiresAt, nonce });
}

// Unico comando Prisma CLI aceito em producao: aplicar migrations pendentes,
// sem flags. Qualquer outro argumento (inclusive reset, push, execute, seed) falha.
export function assertApprovedMigrationCommand(args: readonly string[]): void {
  if (args.length !== 2 || args[0] !== 'migrate' || args[1] !== 'deploy') {
    throw new AdminAuthorizationError('Somente "prisma migrate deploy" sem argumentos adicionais e permitido em producao.');
  }
}

export function approvedMigrationFromEnv(env: NodeJS.ProcessEnv): string {
  const operation = env.PROD_ADMIN_OPERATION ?? '';
  if (!operation.startsWith('migrate:')) {
    throw new AdminAuthorizationError('A autorizacao informada nao e de migration.');
  }
  return operation.slice(8);
}

export function assertApprovedMigrationChecksum(migration: string, sql: string | Uint8Array): void {
  const expected = APPROVED_MIGRATION_SHA256[migration as keyof typeof APPROVED_MIGRATION_SHA256];
  // Git checkout pode converter LF em CRLF; nenhuma outra diferenca e normalizada.
  const canonicalSql = (typeof sql === 'string' ? sql : Buffer.from(sql).toString('utf8')).replace(/\r\n/g, '\n');
  const actual = createHash('sha256').update(canonicalSql).digest('hex');
  if (!expected || actual !== expected) {
    throw new AdminAuthorizationError('Conteudo da migration nao corresponde ao SQL aprovado.');
  }
}

export function assertProductionMigrationPreflight(
  value: unknown,
  providedToken: string | undefined,
  actualParentPid: number,
  env: NodeJS.ProcessEnv,
): MigrationPreflightTicket {
  if (!value || typeof value !== 'object') {
    throw new AdminAuthorizationError('Ticket de preflight administrativo ausente ou invalido.');
  }
  const ticket = value as Partial<MigrationPreflightTicket>;
  const migration = approvedMigrationFromEnv(env);
  const operation = migrationOperation(migration);
  const authorization = authorizeProductionAdmin(operation, env);
  const token = ticket.token;
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/i.test(token) ||
      typeof providedToken !== 'string' || !/^[a-f0-9]{64}$/i.test(providedToken)) {
    throw new AdminAuthorizationError('Ticket de preflight administrativo invalido.');
  }
  const ticketToken = Buffer.from(token, 'hex');
  const childToken = Buffer.from(providedToken, 'hex');
  if (ticketToken.length !== childToken.length || !timingSafeEqual(ticketToken, childToken)) {
    throw new AdminAuthorizationError('Ticket de preflight administrativo invalido.');
  }
  if (ticket.parentPid !== actualParentPid ||
      ticket.operation !== operation ||
      ticket.nonce !== authorization.nonce ||
      ticket.expiresAt !== env.PROD_ADMIN_EXPIRES_AT ||
      ticket.migration !== migration ||
      ticket.migrationSha256 !== APPROVED_MIGRATION_SHA256[migration as keyof typeof APPROVED_MIGRATION_SHA256] ||
      typeof ticket.migrationsPath !== 'string' || !isAbsolute(ticket.migrationsPath) ||
      !Array.isArray(ticket.migrationNames) ||
      JSON.stringify(ticket.migrationNames) !== JSON.stringify(Object.keys(MIGRATION_MANIFEST).sort()) ||
      !ticket.migrationBytesSha256 || typeof ticket.migrationBytesSha256 !== 'object' ||
      Array.isArray(ticket.migrationBytesSha256) ||
      JSON.stringify(Object.keys(ticket.migrationBytesSha256).sort()) !== JSON.stringify(ticket.migrationNames) ||
      !ticket.migrationNames.every(name => typeof ticket.migrationBytesSha256![name] === 'string' &&
        /^[a-f0-9]{64}$/.test(ticket.migrationBytesSha256![name])) ||
      typeof ticket.lockSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(ticket.lockSha256)) {
    throw new AdminAuthorizationError('Ticket de preflight administrativo nao corresponde a operacao aprovada.');
  }
  return ticket as MigrationPreflightTicket;
}

export type MigrationRow = { migration_name: string; finished_at: unknown; rolled_back_at: unknown };

// Garante que a unica migration pendente e a aprovada.
export function assertOnlyApprovedPending(
  localMigrations: readonly string[],
  applied: readonly MigrationRow[],
  approved: string,
): void {
  if (!APPROVED_MIGRATIONS.some(name => name === approved)) {
    throw new AdminAuthorizationError('Migration nao aprovada.');
  }
  const broken = applied.filter(row => row.finished_at == null && row.rolled_back_at == null);
  if (broken.length) throw new AdminAuthorizationError('Existem migrations incompletas em _prisma_migrations.');
  const done = new Set(applied.filter(row => row.finished_at != null).map(row => row.migration_name));
  const unknown = [...done].filter(name => !localMigrations.includes(name));
  if (unknown.length) throw new AdminAuthorizationError('Banco possui migrations ausentes localmente (divergencia).');
  const pending = localMigrations.filter(name => !done.has(name));
  if (pending.length !== 1 || pending[0] !== approved) {
    throw new AdminAuthorizationError(`Pendentes divergem da migration autorizada: [${pending.join(', ')}].`);
  }
}

export type DatabaseIdentity = {
  database: unknown;
  role: unknown;
  transaction_read_only?: unknown;
};

// Valida identidade retornada pelo servidor antes de qualquer operacao.
export function assertProductionIdentity(identity: DatabaseIdentity, readOnlyExpected: boolean): void {
  if (identity.database !== PRODUCTION_DATABASE) {
    throw new AdminAuthorizationError('Banco conectado nao e o banco esperado (postgres).');
  }
  if (typeof identity.role !== 'string' || !identity.role) {
    throw new AdminAuthorizationError('Role de conexao nao identificada.');
  }
  if (readOnlyExpected && identity.transaction_read_only !== 'on') {
    throw new AdminAuthorizationError('Sessao de inspecao deve ser somente leitura.');
  }
}

export function fingerprint(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 12);
}

export type AuditRecord = {
  provider: 'supabase';
  timestamp: string;
  operation: string;
  environment: string;
  database: string;
  hostFingerprint: string;
  reason: string;
  nonce: string;
  result: 'iniciada' | 'concluida' | 'falhou';
  detail?: string;
  riskAcknowledged?: RiskCategory;
  backupMode?: BackupConfirmationMode;
};

// Nunca inclui URL, senha ou host em claro. riskAcknowledged e backupMode sao
// registrados sempre que presentes, para que o risco residual aceito nunca
// fique oculto da auditoria.
export function auditRecord(
  auth: AdminAuthorization,
  hostname: string,
  result: AuditRecord['result'],
  detail?: string,
  now: Date = new Date(),
  riskAcknowledged?: RiskCategory,
  backupMode?: BackupConfirmationMode,
): AuditRecord {
  return {
    provider: 'supabase',
    timestamp: now.toISOString(), operation: auth.operation, environment: 'production',
    database: PRODUCTION_DATABASE, hostFingerprint: fingerprint(hostname),
    reason: `sha256:${createHash('sha256').update(auth.reason).digest('hex')}`, nonce: auth.nonce, result,
    ...(detail ? { detail: sanitizeAdministrativeText(detail).slice(0, 200) } : {}),
    ...(riskAcknowledged ? { riskAcknowledged } : {}),
    ...(backupMode ? { backupMode } : {}),
  };
}

export type ConcurrentSession = { pid: unknown; usename: unknown; state: unknown };

// Nunca declara exclusividade: apenas bloqueia sessoes concorrentes cujo role
// nao esteja na lista de roles internos do provedor (sempre presentes e fora
// do controle da aplicacao). A ausencia de sessoes inesperadas no momento da
// consulta nao prova que nenhuma outra aparecera durante a operacao.
export function assertNoUnexpectedConcurrentSessions(sessions: readonly ConcurrentSession[]): void {
  const unexpected = sessions.filter(session =>
    typeof session.usename !== 'string' || !SUPABASE_RESERVED_ROLES.includes(session.usename));
  if (unexpected.length) {
    throw new AdminAuthorizationError(
      `Sessao concorrente inesperada detectada (pid=${String(unexpected[0].pid)}, role=${String(unexpected[0].usename)}); operacao interrompida antes de qualquer escrita.`,
    );
  }
}

// Tabelas que ainda nao fazem parte da cadeia de seeds ja executada precisam
// estar vazias: dados preexistentes indicariam trafego real ou estado
// desconhecido do banco, contrariando a premissa de importacao inicial.
export function assertExpectedEmptyTables(
  counts: Readonly<Record<string, string | number>>,
  seed: ProductionSeed,
): void {
  const allowedNonEmpty = new Set<string>();
  const visit = (name: ProductionSeed) => {
    for (const table of SEED_TARGET_TABLES[name]) allowedNonEmpty.add(table);
    for (const dependency of PRODUCTION_SEEDS[name].requires) visit(dependency as ProductionSeed);
  };
  visit(seed);
  const unexpected = Object.entries(counts).filter(([table, count]) =>
    !allowedNonEmpty.has(table) && Number(count) > 0);
  if (unexpected.length) {
    throw new AdminAuthorizationError(
      `Dados inesperados encontrados antes da importacao: ${unexpected.map(([table]) => table).join(', ')}.`,
    );
  }
}
