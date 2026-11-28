import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../generated/prisma/client';
import { validateDatabaseUrls } from '../../src/config/environment';
import {
  SEQUENCE_SYNC_OPERATION, assertBackupOrReconstructionConfirmed, assertOperatorAttestations,
  assertResidualRiskAcknowledged, authorizeProductionAdmin,
} from '../../src/config/productionAdmin';
import { createSeedContext, withValidatedImport } from '../../src/seed/config/context';
import {
  synchronizeProductionSequences, synchronizeSequences, synchronizeValidationSequences,
} from '../../src/seed/utils/sequences';
import { isDirectExecution } from '../../src/seed/utils/caminhos';
import { safeError, SeedInputError } from '../../src/seed/utils/relatorio';
import { consumeAuthorizationNonce, readUsedNonces, writeAudit } from '../prod-admin-common';

export type SequencesRunnerDeps = Partial<{
  now: () => Date;
  usedNonces: ReturnType<typeof readUsedNonces>;
  consumeNonce: typeof consumeAuthorizationNonce;
  writeAuditRecord: typeof writeAudit;
}>;

// Caminho supervisionado de producao: exige autorizacao, reconhecimento
// explicito do risco residual de exclusividade, confirmacao de backup ou
// reconstrucao e as duas atestacoes operacionais (Render e clientes da
// aplicacao). Nunca declara exclusividade comprovada; registra o resultado
// na auditoria antes de qualquer setval e novamente depois.
async function runProductionSequences(deps: SequencesRunnerDeps): Promise<void> {
  const now = deps.now ?? (() => new Date());
  const usedNonces = deps.usedNonces ?? readUsedNonces();
  const consumeNonce = deps.consumeNonce ?? consumeAuthorizationNonce;
  const writeAuditRecord = deps.writeAuditRecord ?? writeAudit;

  const auth = authorizeProductionAdmin(SEQUENCE_SYNC_OPERATION, process.env, now(), usedNonces);
  assertResidualRiskAcknowledged('sequences', process.env);
  const backupMode = assertBackupOrReconstructionConfirmed(process.env);
  assertOperatorAttestations(process.env);

  const urls = validateDatabaseUrls('production', process.env);
  const hostname = urls.direct.hostname;
  consumeNonce(auth);
  writeAuditRecord(auth, hostname, 'iniciada',
    'Execucao supervisionada de sequences iniciada; exclusividade operacional nao verificavel.',
    now(), 'sequences', backupMode);

  const client = new PrismaClient({ adapter: new PrismaPg({ connectionString: urls.direct.toString() }), log: [] });
  try {
    await client.$transaction(tx => synchronizeProductionSequences(tx, {
      database: 'postgres', role: decodeURIComponent(urls.direct.username),
      host: urls.direct.hostname, port: Number(urls.direct.port || '5432'),
    }), { timeout: 60000 });
    writeAuditRecord(auth, hostname, 'concluida', 'Auditoria pos-sequences aprovada (11 sequences).', now());
    console.log(JSON.stringify({
      result: 'concluida', operation: 'sequences',
      limitacao: 'Exclusividade operacional no Supabase nao foi, e nao pode ser, comprovada por este processo.',
    }));
  } catch (error) {
    writeAuditRecord(auth, hostname, 'falhou',
      'Resultado pode ser parcial ou incerto; audite as 11 sequences antes de qualquer nova tentativa.', now());
    throw error;
  } finally {
    await client.$disconnect();
  }
}

export async function main(deps: SequencesRunnerDeps = {}): Promise<void> {
  if (process.argv.slice(2).length || process.env.NODE_OPTIONS) {
    throw new SeedInputError('Argumentos e NODE_OPTIONS nao permitidos.');
  }
  if (process.env.APP_ENV === 'production') {
    return runProductionSequences(deps);
  }
  if (process.env.SEED_SEQUENCE_CONFIRMATION !== 'CONFIRMO SINCRONIZAR SEQUENCES LOCAIS') {
    throw new SeedInputError('Confirmacao explicita de sequences obrigatoria.');
  }
  let context: ReturnType<typeof createSeedContext> | undefined;
  try {
    if (process.env.APP_ENV === 'validation') {
      try {
        await withValidatedImport(async validated => {
          await synchronizeValidationSequences(validated.prisma);
        });
      } catch (error) {
        console.error('Resultado de sequences pode ser parcial ou incerto: audite todas as 11 sequences antes de reexecutar; rollback nao desfaz setval.');
        throw error;
      }
    } else {
      context = createSeedContext();
      await context.prisma.$transaction(synchronizeSequences, { timeout: 60000 });
    }
    console.log(JSON.stringify({ result: 'concluida', operation: 'sequences' }));
  } finally {
    if (context) await context.prisma.$disconnect();
  }
}

if (isDirectExecution(import.meta.url)) {
  void main().catch(error => {
    console.error(JSON.stringify({
      result: process.env.APP_ENV === 'validation' ? 'indeterminado' : 'bloqueada',
      message: safeError(error),
    }));
    process.exitCode = 1;
  });
}
