import {
  AdminAuthorizationError, PRODUCTION_SEEDS, assertBackupOrReconstructionConfirmed,
  assertResidualRiskAcknowledged, authorizeProductionAdmin, seedOperation, type ProductionSeed,
} from '../src/config/productionAdmin';
import { loadEnvironment, validateDatabaseUrls } from '../src/config/environment';
import { withSupervisedProductionImport } from '../src/seed/config/context';
import { namedModules } from '../src/seed/config/modulos';
import { allSeedSources, captureSources } from '../src/seed/utils/fontes';
import { validateInputs } from '../src/seed/validacoes/Entrada';
import { isDirectExecution } from '../src/seed/utils/caminhos';
import type { SeedReport } from '../src/seed/utils/relatorio';
import {
  assertCleanInvocation, consumeAuthorizationNonce, readUsedNonces, safeMessage, writeAudit,
} from './prod-admin-common';

export type ProdSeedDeps = Partial<{
  now: () => Date;
  usedNonces: ReturnType<typeof readUsedNonces>;
  consumeNonce: typeof consumeAuthorizationNonce;
  writeAuditRecord: typeof writeAudit;
  captureSourcesFn: typeof captureSources;
  validateInputsFn: typeof validateInputs;
  withImport: typeof withSupervisedProductionImport;
}>;

// Executa supervisionadamente um unico seed de producao: valida os 16 hashes
// antes de qualquer conexao, exige reconhecimento explicito do risco residual
// de exclusividade e confirmacao de backup/reconstrucao, e so entao abre a
// transacao de importacao com identidade e tabelas vazias verificadas.
export async function main(deps: ProdSeedDeps = {}): Promise<void> {
  const now = deps.now ?? (() => new Date());
  const consumeNonce = deps.consumeNonce ?? consumeAuthorizationNonce;
  const writeAuditRecord = deps.writeAuditRecord ?? writeAudit;
  const captureSourcesFn = deps.captureSourcesFn ?? captureSources;
  const validateInputsFn = deps.validateInputsFn ?? validateInputs;
  const withImport = deps.withImport ?? withSupervisedProductionImport;

  assertCleanInvocation(1);
  const seed = process.argv[2] ?? '';
  if (!Object.hasOwn(PRODUCTION_SEEDS, seed)) throw new AdminAuthorizationError('Seed nao permitido em producao.');
  const typedSeed = seed as ProductionSeed;
  const operation = seedOperation(typedSeed);
  const usedNonces = deps.usedNonces ?? readUsedNonces();
  const auth = authorizeProductionAdmin(operation, process.env, now(), usedNonces);
  assertResidualRiskAcknowledged('seed', process.env);
  const backupMode = assertBackupOrReconstructionConfirmed(process.env);

  // Falha rapido, sem abrir conexao, se qualquer um dos 16 JSONs divergir.
  const source = await captureSourcesFn(allSeedSources);
  await validateInputsFn(undefined, source);

  const environment = loadEnvironment();
  const administrativeUrl = environment.values.DATABASE_URL_UNPOOLED;
  if (!administrativeUrl) throw new AdminAuthorizationError('DATABASE_URL_UNPOOLED obrigatoria para importacao de producao.');
  const hostname = validateDatabaseUrls('production', process.env).direct.hostname;

  consumeNonce(auth);
  writeAuditRecord(auth, hostname, 'iniciada',
    `Execucao supervisionada do seed ${typedSeed} iniciada; exclusividade de acesso nao verificavel.`,
    now(), 'seed', backupMode);

  try {
    const report = await withImport(typedSeed, context => namedModules[typedSeed](context)) as SeedReport;
    writeAuditRecord(auth, hostname, 'concluida',
      `Seed ${typedSeed}: ${report.inseridos} inseridos, ${report.atualizados} atualizados, ${report.inalterados} inalterados.`,
      now());
    console.log(JSON.stringify({
      result: 'concluida', seed: typedSeed, report,
      limitacao: 'Exclusividade de acesso durante a importacao nao foi, e nao pode ser, comprovada por este processo.',
    }));
  } catch (error) {
    writeAuditRecord(auth, hostname, 'falhou', safeMessage(error), now());
    throw error;
  }
}

if (isDirectExecution(import.meta.url)) {
  void main().catch(error => {
    console.error(JSON.stringify({ result: 'falhou', message: safeMessage(error) }));
    process.exitCode = 1;
  });
}
