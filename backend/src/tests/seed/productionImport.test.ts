import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const identity = vi.fn();
  const query = vi.fn();
  const transaction = vi.fn();
  const disconnect = vi.fn();
  const constructor = vi.fn();
  const captureSources = vi.fn();
  const tx = { $queryRaw: identity, $queryRawUnsafe: query };
  return { identity, query, transaction, disconnect, constructor, captureSources, tx };
});

vi.mock('../../../generated/prisma/client', () => ({
  PrismaClient: class {
    constructor() { mocks.constructor(); }
    $transaction = mocks.transaction;
    $disconnect = mocks.disconnect;
  },
}));
vi.mock('@prisma/adapter-pg', () => ({ PrismaPg: class {} }));
vi.mock('../../seed/utils/fontes', () => ({
  allSeedSources: ['fixture.json'],
  captureSources: mocks.captureSources,
}));

import {
  BACKUP_CONFIRMATIONS, RISK_ACKNOWLEDGEMENTS, confirmationFor, seedOperation,
} from '../../config/productionAdmin';
import { assertSeedContext, withSupervisedProductionImport } from '../../seed/config/context';

const url = 'postgresql://postgres@db.abcdefghijklmnopqrst.supabase.co:5432/postgres?sslmode=verify-full';
const validIdentity = {
  database: 'postgres', role: 'postgres', host: 'db.abcdefghijklmnopqrst.supabase.co', port: 5432,
  pid: 4321, backend_start: '2026-11-24T12:00:00.123456Z',
};

function emptyCounts(nonEmpty: readonly string[] = []) {
  mocks.query.mockImplementation(async (sql: string) => {
    const match = /FROM public\."(\w+)"/.exec(sql);
    const table = match?.[1] ?? '';
    return [{ count: nonEmpty.includes(table) ? '1' : '0' }];
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('APP_ENV', 'production');
  vi.stubEnv('PROD_ADMIN_OPERATION', seedOperation('animes'));
  vi.stubEnv('PROD_ADMIN_CONFIRMATION', confirmationFor(seedOperation('animes')));
  vi.stubEnv('PROD_ADMIN_REASON', 'Importar animes em producao');
  vi.stubEnv('PROD_ADMIN_EXPIRES_AT', new Date(Date.now() + 600_000).toISOString());
  vi.stubEnv('PROD_ADMIN_RISK_ACK', RISK_ACKNOWLEDGEMENTS.seed);
  vi.stubEnv('PROD_ADMIN_BACKUP_CONFIRMATION', BACKUP_CONFIRMATIONS.reconstruction);
  vi.stubEnv('SUPABASE_PROJECT_REF', 'abcdefghijklmnopqrst');
  vi.stubEnv('DATABASE_URL', url);
  vi.stubEnv('DATABASE_URL_UNPOOLED', url);
  mocks.identity.mockResolvedValue([validIdentity]);
  mocks.transaction.mockImplementation(async (work: (tx: typeof mocks.tx) => Promise<unknown>) => work(mocks.tx));
  mocks.disconnect.mockResolvedValue(undefined);
  mocks.captureSources.mockResolvedValue(() => '[]');
  emptyCounts();
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('Importacao de producao supervisionada: identidade e tabelas vazias', () => {
  it('confirma identidade no proprio tx, verifica tabelas vazias e entrega contexto insertOnly ao work', async () => {
    const work = vi.fn().mockResolvedValue('ok');
    const result = await withSupervisedProductionImport('animes', work);
    expect(result).toBe('ok');
    expect(mocks.constructor).toHaveBeenCalledTimes(1);
    expect(work).toHaveBeenCalledTimes(1);
    const context = work.mock.calls[0][0];
    expect(context.kind).toBe('production');
    expect(context.insertOnly).toBe(true);
    expect(mocks.identity.mock.invocationCallOrder[0]).toBeLessThan(mocks.query.mock.invocationCallOrder[0]);
    expect(mocks.disconnect).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['banco', { database: 'outro' }],
    ['role', { role: 'outro' }],
    ['host', { host: 'outro.supabase.co' }],
    ['porta', { port: 6543 }],
    ['PID ausente', { pid: null }],
    ['inicio ausente', { backend_start: null }],
  ])('bloqueia %s divergente antes de verificar tabelas', async (_label, change) => {
    mocks.identity.mockResolvedValue([{ ...validIdentity, ...change }]);
    const work = vi.fn();
    await expect(withSupervisedProductionImport('animes', work)).rejects.toThrow('Identidade da sessao de importacao de producao');
    expect(mocks.query).not.toHaveBeenCalled();
    expect(work).not.toHaveBeenCalled();
  });

  it('bloqueia quando uma tabela fora da cadeia de dependencias contem dados', async () => {
    emptyCounts(['Usuario']);
    const work = vi.fn();
    await expect(withSupervisedProductionImport('animes', work)).rejects.toThrow('Dados inesperados encontrados antes da importacao: Usuario');
    expect(work).not.toHaveBeenCalled();
  });

  it('permite tabelas ja seedadas pela cadeia de dependencias do seed solicitado', async () => {
    emptyCounts(['Status', 'Estudio', 'Franquia', 'Capas', 'Estacao']);
    const work = vi.fn().mockResolvedValue('ok');
    await expect(withSupervisedProductionImport('animes', work)).resolves.toBe('ok');
    expect(work).toHaveBeenCalledTimes(1);
  });

  it('bloqueia sem reconhecimento do risco ou confirmacao de backup, sem abrir transacao', async () => {
    vi.stubEnv('PROD_ADMIN_RISK_ACK', 'incorreto');
    await expect(withSupervisedProductionImport('animes', vi.fn())).rejects.toThrow('risco residual de seed');
    expect(mocks.constructor).not.toHaveBeenCalled();
    vi.stubEnv('PROD_ADMIN_RISK_ACK', RISK_ACKNOWLEDGEMENTS.seed);
    vi.stubEnv('PROD_ADMIN_BACKUP_CONFIRMATION', 'incorreto');
    await expect(withSupervisedProductionImport('animes', vi.fn())).rejects.toThrow('PROD_ADMIN_BACKUP_CONFIRMATION');
    expect(mocks.constructor).not.toHaveBeenCalled();
  });

  it('assertSeedContext detecta destino divergente durante a operacao', async () => {
    let capturedContext: Parameters<typeof assertSeedContext>[0] | undefined;
    await withSupervisedProductionImport('animes', async context => {
      capturedContext = context;
      return undefined;
    });
    expect(capturedContext).toBeDefined();
    const otherProject = 'z'.repeat(20);
    const otherUrl = `postgresql://postgres@db.${otherProject}.supabase.co:5432/postgres?sslmode=verify-full`;
    vi.stubEnv('DATABASE_URL', otherUrl);
    vi.stubEnv('DATABASE_URL_UNPOOLED', otherUrl);
    vi.stubEnv('SUPABASE_PROJECT_REF', otherProject);
    expect(() => assertSeedContext(capturedContext!)).toThrow('expirado ou destino divergente');
  });

  it('rejeita contexto standard em producao', () => {
    expect(() => assertSeedContext({ kind: 'standard', prisma: {} as never, log: () => {} }))
      .toThrow('transacao supervisionada');
  });
});
