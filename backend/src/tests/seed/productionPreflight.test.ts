import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  capture: vi.fn(),
  validate: vi.fn(),
  loadEnvironment: vi.fn(),
  withImport: vi.fn(),
}));

vi.mock('../../seed/utils/fontes', async importOriginal => ({
  ...await importOriginal<typeof import('../../seed/utils/fontes')>(),
  captureSources: mocks.capture,
}));
vi.mock('../../seed/validacoes/Entrada', () => ({ validateInputs: mocks.validate }));
vi.mock('../../config/environment', async importOriginal => ({
  ...await importOriginal<typeof import('../../config/environment')>(),
  loadEnvironment: mocks.loadEnvironment,
}));
vi.mock('../../../scripts/prod-admin-common', () => ({
  assertCleanInvocation: vi.fn(),
  readUsedNonces: () => new Set(),
  safeMessage: (error: unknown) => (error instanceof Error ? error.message : 'bloqueada'),
  consumeAuthorizationNonce: vi.fn(),
  writeAudit: vi.fn(),
}));

import {
  BACKUP_CONFIRMATIONS, RISK_ACKNOWLEDGEMENTS, confirmationFor,
} from '../../config/productionAdmin';
import { assertSeedContext, createSeedContext } from '../../seed/config/context';
import { allSeedSources } from '../../seed/utils/fontes';
import { consumeAuthorizationNonce, writeAudit } from '../../../scripts/prod-admin-common';
import { main } from '../../../scripts/prod-seed';

let argv: string[];
beforeEach(() => {
  vi.clearAllMocks();
  argv = process.argv;
  process.argv = ['node', 'prod-seed', 'animes'];
  vi.stubEnv('APP_ENV', 'production');
  vi.stubEnv('PROD_ADMIN_OPERATION', 'seed:animes');
  vi.stubEnv('PROD_ADMIN_CONFIRMATION', confirmationFor('seed:animes'));
  vi.stubEnv('PROD_ADMIN_REASON', 'Preparar importacao aprovada');
  vi.stubEnv('PROD_ADMIN_EXPIRES_AT', new Date(Date.now() + 600_000).toISOString());
  vi.stubEnv('PROD_ADMIN_RISK_ACK', RISK_ACKNOWLEDGEMENTS.seed);
  vi.stubEnv('PROD_ADMIN_BACKUP_CONFIRMATION', BACKUP_CONFIRMATIONS.reconstruction);
  vi.stubEnv('SUPABASE_PROJECT_REF', 'abcdefghijklmnopqrst');
  vi.stubEnv('DATABASE_URL', 'postgresql://postgres@db.abcdefghijklmnopqrst.supabase.co:5432/postgres?sslmode=verify-full');
  vi.stubEnv('DATABASE_URL_UNPOOLED', 'postgresql://postgres@db.abcdefghijklmnopqrst.supabase.co:5432/postgres?sslmode=verify-full');
  mocks.capture.mockResolvedValue(() => '[]');
  mocks.validate.mockResolvedValue({});
  mocks.loadEnvironment.mockReturnValue({
    values: { DATABASE_URL_UNPOOLED: 'postgresql://postgres@db.abcdefghijklmnopqrst.supabase.co:5432/postgres?sslmode=verify-full' },
  });
  mocks.withImport.mockResolvedValue({
    modulo: 'Animes', lidos: 1, validos: 1, inseridos: 1, atualizados: 0, inalterados: 0, naoExecutados: 0, avisos: [], erros: [], estado: 'concluido',
  });
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  process.argv = argv;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('Seed de producao supervisionado', () => {
  it('valida as 16 fontes pelo snapshot antes de qualquer conexao', async () => {
    const snapshot = () => '[]';
    mocks.capture.mockResolvedValue(snapshot);
    await main({ withImport: mocks.withImport });
    expect(mocks.capture).toHaveBeenCalledWith(allSeedSources);
    expect(mocks.validate).toHaveBeenCalledWith(undefined, snapshot);
    expect(mocks.withImport.mock.invocationCallOrder[0]).toBeGreaterThan(mocks.validate.mock.invocationCallOrder[0]);
  });

  it('interrompe a pre-validacao se uma fonte divergir, sem abrir importacao', async () => {
    mocks.capture.mockRejectedValue(new Error('SHA-256 divergente'));
    await expect(main({ withImport: mocks.withImport })).rejects.toThrow('SHA-256 divergente');
    expect(mocks.validate).not.toHaveBeenCalled();
    expect(mocks.withImport).not.toHaveBeenCalled();
  });

  it('bloqueia sem autorizacao completa, antes de validar fontes', async () => {
    vi.stubEnv('PROD_ADMIN_CONFIRMATION', 'invalida');
    await expect(main({ withImport: mocks.withImport })).rejects.toThrow('CONFIRMATION');
    expect(mocks.capture).not.toHaveBeenCalled();
    expect(mocks.withImport).not.toHaveBeenCalled();
  });

  it('bloqueia sem reconhecimento do risco residual de seed', async () => {
    vi.stubEnv('PROD_ADMIN_RISK_ACK', 'incorreto');
    await expect(main({ withImport: mocks.withImport })).rejects.toThrow('risco residual de seed');
    expect(mocks.withImport).not.toHaveBeenCalled();
  });

  it('bloqueia sem confirmacao de backup ou reconstrucao', async () => {
    vi.stubEnv('PROD_ADMIN_BACKUP_CONFIRMATION', 'incorreto');
    await expect(main({ withImport: mocks.withImport })).rejects.toThrow('PROD_ADMIN_BACKUP_CONFIRMATION');
    expect(mocks.withImport).not.toHaveBeenCalled();
  });

  it('executa a importacao supervisionada e audita inicio e conclusao', async () => {
    await main({ withImport: mocks.withImport });
    expect(mocks.withImport).toHaveBeenCalledWith('animes', expect.any(Function));
    expect(consumeAuthorizationNonce).toHaveBeenCalledTimes(1);
    expect(writeAudit).toHaveBeenCalledWith(
      expect.anything(), 'db.abcdefghijklmnopqrst.supabase.co', 'iniciada', expect.any(String), expect.any(Date), 'seed', 'reconstruction',
    );
    expect(writeAudit).toHaveBeenLastCalledWith(expect.anything(), 'db.abcdefghijklmnopqrst.supabase.co', 'concluida', expect.any(String), expect.any(Date));
  });

  it('audita falha quando a importacao supervisionada rejeita (ex.: dados inesperados)', async () => {
    mocks.withImport.mockRejectedValue(new Error('Dados inesperados encontrados antes da importacao: Usuario.'));
    await expect(main({ withImport: mocks.withImport })).rejects.toThrow('Dados inesperados');
    expect(writeAudit).toHaveBeenLastCalledWith(expect.anything(), 'db.abcdefghijklmnopqrst.supabase.co', 'falhou', expect.any(String), expect.any(Date));
  });

  it('createSeedContext continua bloqueado em producao e assertSeedContext exige contexto supervisionado', () => {
    expect(() => createSeedContext()).toThrow('bloqueados');
    expect(() => assertSeedContext({ kind: 'standard', prisma: {} as never, log: () => {} }))
      .toThrow('transacao supervisionada');
  });
});
