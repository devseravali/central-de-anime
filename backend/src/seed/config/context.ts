import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, type Prisma } from '../../../generated/prisma/client';
import {
  assertAdministrativeWrite, loadEnvironment, selectEnvironment, validateDatabaseUrls,
} from '../../config/environment';
import {
  ALL_APPLICATION_TABLES, assertBackupOrReconstructionConfirmed, assertExpectedEmptyTables,
  assertResidualRiskAcknowledged, authorizeProductionAdmin, seedOperation, type ProductionSeed,
} from '../../config/productionAdmin';
import {
  loadValidationEnvironment, validationDatabases, validationHost, validationPort, validationRole,
} from '../../config/validationEnvironment.mjs';
import { SeedInputError } from '../utils/relatorio';
import { allSeedSources, captureSources, type SourceSnapshot } from '../utils/fontes';

export type SeedDatabase = Prisma.TransactionClient;
type StandardSeedContext = {
  kind: 'standard';
  prisma: PrismaClient;
  log: (message: string) => void;
  insertOnly?: boolean;
};
type ValidationSeedContext = {
  kind: 'validation';
  prisma: SeedDatabase;
  log: (message: string) => void;
  insertOnly: true;
  source: SourceSnapshot;
};
type ProductionSeedContext = {
  kind: 'production';
  prisma: SeedDatabase;
  log: (message: string) => void;
  insertOnly: true;
  source: SourceSnapshot;
};
export type SeedContext = StandardSeedContext | ValidationSeedContext | ProductionSeedContext;

const activeValidationContexts = new WeakMap<ValidationSeedContext, string>();
const activeProductionContexts = new WeakMap<ProductionSeedContext, string>();

export class ValidationCleanupAfterCommitError extends SeedInputError {
  constructor(message = 'Importacao confirmada, mas falhou o encerramento do cliente Prisma.') {
    super(message);
  }
}

export function assertSeedContext(context: SeedContext): void {
  if (process.env.APP_ENV === 'production') {
    if (context.kind !== 'production') {
      throw new SeedInputError('Contexto de importacao de producao exige transacao supervisionada.');
    }
    const expected = activeProductionContexts.get(context);
    const current = validateDatabaseUrls('production', process.env).direct.toString();
    if (!expected || expected !== current) {
      throw new SeedInputError('Contexto de importacao de producao expirado ou destino divergente.');
    }
    return;
  }
  if (process.env.APP_ENV !== 'validation' && context.kind !== 'validation') return;
  if (context.kind !== 'validation') throw new SeedInputError('Contexto de importacao nao validado.');
  const expected = activeValidationContexts.get(context);
  if (!expected || loadValidationEnvironment('import', process.env).connectionUrl !== expected) {
    throw new SeedInputError('Contexto de importacao expirado ou destino divergente.');
  }
}

export async function inSeedTransaction<T>(
  context: SeedContext,
  work: (db: SeedDatabase) => Promise<T>,
  options?: { isolationLevel?: Prisma.TransactionIsolationLevel; timeout?: number },
): Promise<T> {
  assertSeedContext(context);
  if (context.kind === 'validation' || context.kind === 'production') return work(context.prisma);
  return context.prisma.$transaction(work, options);
}

export async function withValidatedImport<T>(
  work: (context: SeedContext) => Promise<T>,
): Promise<T> {
  const { connectionUrl } = loadValidationEnvironment('import', process.env);
  const client = new PrismaClient({ adapter: new PrismaPg({ connectionString: connectionUrl }), log: [] });
  const messages: string[] = [];
  let committed = false;
  try {
    const result = await client.$transaction(async tx => {
      const rows = await tx.$queryRaw<{
        database: string | null; role: string | null; host: string | null; port: number | null;
      }[]>`SELECT current_database() AS "database", current_user AS "role",
        host(inet_server_addr()) AS "host", inet_server_port() AS "port"`;
      const identity = rows.length === 1 ? rows[0] : undefined;
      if (!identity || identity.database !== validationDatabases.import ||
          identity.role !== validationRole || identity.host !== validationHost ||
          identity.port !== Number(validationPort)) {
        throw new SeedInputError('Identidade da sessao de importacao divergente ou ausente.');
      }
      const source = await captureSources(allSeedSources);
      const context: ValidationSeedContext = Object.freeze({
        kind: 'validation', prisma: tx, insertOnly: true, source, log: message => messages.push(message),
      });
      activeValidationContexts.set(context, connectionUrl);
      try {
        assertSeedContext(context);
        return await work(context);
      } finally {
        activeValidationContexts.delete(context);
      }
    }, { isolationLevel: 'Serializable', timeout: 600000 });
    committed = true;
    try {
      for (const message of messages) console.log(message);
    } catch {
      throw new ValidationCleanupAfterCommitError('Importacao confirmada, mas falhou a emissao dos relatorios.');
    }
    return result;
  } finally {
    try {
      await client.$disconnect();
    } catch {
      if (committed) throw new ValidationCleanupAfterCommitError();
      console.error('Falha ao encerrar cliente Prisma apos erro na importacao.');
    }
  }
}

export function assertSeedDestination(env: NodeJS.ProcessEnv): string {
  if (env.APP_ENV === 'validation') return loadValidationEnvironment('import', env).connectionUrl;
  const environment = selectEnvironment(env.APP_ENV);
  assertAdministrativeWrite(environment);
  return validateDatabaseUrls(environment, env).application.toString();
}

export class ProductionImportCleanupAfterCommitError extends SeedInputError {
  constructor(message = 'Importacao de producao confirmada, mas falhou o encerramento do cliente Prisma.') {
    super(message);
  }
}

// Contexto supervisionado de producao: exige autorizacao, reconhecimento
// explicito do risco residual de identidade/exclusividade e confirmacao de
// backup/reconstrucao ja validados pelo runner. Confirma a identidade dentro
// da propria transacao efetiva e bloqueia se qualquer tabela fora da cadeia
// de dependencias ja seedada contiver dados inesperados. Nunca declara
// exclusividade comprovada: apenas que a identidade observada corresponde
// ao destino configurado no momento da transacao.
export async function withSupervisedProductionImport<T>(
  seed: ProductionSeed,
  work: (context: SeedContext) => Promise<T>,
): Promise<T> {
  authorizeProductionAdmin(seedOperation(seed), process.env);
  assertResidualRiskAcknowledged('seed', process.env);
  assertBackupOrReconstructionConfirmed(process.env);
  if (selectEnvironment(process.env.APP_ENV) !== 'production') {
    throw new SeedInputError('Contexto de importacao supervisionada so existe em producao.');
  }
  const urls = validateDatabaseUrls('production', process.env);
  const connectionUrl = urls.direct.toString();
  const expectedRole = decodeURIComponent(urls.direct.username);
  const expectedPort = Number(urls.direct.port || '5432');
  const client = new PrismaClient({ adapter: new PrismaPg({ connectionString: connectionUrl }), log: [] });
  const messages: string[] = [];
  let committed = false;
  try {
    const result = await client.$transaction(async tx => {
      const rows = await tx.$queryRaw<{
        database: string | null; role: string | null; host: string | null; port: number | null;
        pid: number | null; backend_start: string | null;
      }[]>`SELECT current_database() AS "database", current_user AS "role",
        host(inet_server_addr()) AS "host", inet_server_port() AS "port",
        pg_backend_pid() AS "pid",
        to_char(backend_start AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "backend_start"
        FROM pg_catalog.pg_stat_activity WHERE pid = pg_backend_pid()`;
      const identity = rows.length === 1 ? rows[0] : undefined;
      if (!identity || identity.database !== 'postgres' || identity.role !== expectedRole ||
          identity.host !== urls.direct.hostname || identity.port !== expectedPort ||
          typeof identity.pid !== 'number' || !Number.isSafeInteger(identity.pid) || identity.pid <= 0 ||
          typeof identity.backend_start !== 'string') {
        throw new SeedInputError('Identidade da sessao de importacao de producao divergente ou ausente.');
      }
      const counts: Record<string, string> = {};
      for (const table of ALL_APPLICATION_TABLES) {
        const [row] = await tx.$queryRawUnsafe<{ count: string }[]>(
          `SELECT count(*)::text AS count FROM public."${table}"`,
        );
        counts[table] = row?.count ?? '0';
      }
      assertExpectedEmptyTables(counts, seed);
      const source = await captureSources(allSeedSources);
      const context: ProductionSeedContext = Object.freeze({
        kind: 'production', prisma: tx, insertOnly: true, source, log: message => messages.push(message),
      });
      activeProductionContexts.set(context, connectionUrl);
      try {
        assertSeedContext(context);
        return await work(context);
      } finally {
        activeProductionContexts.delete(context);
      }
    }, { isolationLevel: 'Serializable', timeout: 600000 });
    committed = true;
    try {
      for (const message of messages) console.log(message);
    } catch {
      throw new ProductionImportCleanupAfterCommitError('Importacao de producao confirmada, mas falhou a emissao dos relatorios.');
    }
    return result;
  } finally {
    try {
      await client.$disconnect();
    } catch {
      if (committed) throw new ProductionImportCleanupAfterCommitError();
      console.error('Falha ao encerrar cliente Prisma apos erro na importacao de producao.');
    }
  }
}

export function createSeedContext(): StandardSeedContext {
  if (process.env.APP_ENV === 'validation') {
    throw new SeedInputError('Validation exige transacao de importacao com identidade comprovada.');
  }
  assertAdministrativeWrite(selectEnvironment(process.env.APP_ENV));
  loadEnvironment();
  const adapter = new PrismaPg({ connectionString: assertSeedDestination(process.env) });
  return {
    kind: 'standard',
    prisma: new PrismaClient({ adapter, log: [] }),
    log: (message) => console.log(message),
    insertOnly: true,
  };
}
