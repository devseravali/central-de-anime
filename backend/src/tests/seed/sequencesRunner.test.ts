import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  constructor: vi.fn(),
  transaction: vi.fn(),
  disconnect: vi.fn(),
  synchronize: vi.fn(),
}));

vi.mock('../../../generated/prisma/client', () => ({
  PrismaClient: class {
    constructor() { mocks.constructor(); }
    $transaction = mocks.transaction;
    $disconnect = mocks.disconnect;
  },
}));
vi.mock('@prisma/adapter-pg', () => ({ PrismaPg: class {} }));
vi.mock('../../seed/utils/sequences', async importOriginal => ({
  ...await importOriginal<typeof import('../../seed/utils/sequences')>(),
  synchronizeProductionSequences: mocks.synchronize,
}));

import {
  BACKUP_CONFIRMATIONS, OPERATOR_ATTESTATIONS, RISK_ACKNOWLEDGEMENTS, SEQUENCE_SYNC_OPERATION, confirmationFor,
} from '../../config/productionAdmin';
import { main } from '../../../scripts/seed/sequences';

const testNow = new Date('2030-01-01T12:00:00.000Z');

function baseEnv(): NodeJS.ProcessEnv {
  return {
    APP_ENV: 'production',
    PROD_ADMIN_OPERATION: SEQUENCE_SYNC_OPERATION,
    PROD_ADMIN_CONFIRMATION: confirmationFor(SEQUENCE_SYNC_OPERATION),
    PROD_ADMIN_REASON: 'Sincronizar sequences apos importacao aprovada',
    PROD_ADMIN_EXPIRES_AT: new Date(testNow.getTime() + 600_000).toISOString(),
    PROD_ADMIN_RISK_ACK: RISK_ACKNOWLEDGEMENTS.sequences,
    PROD_ADMIN_BACKUP_CONFIRMATION: BACKUP_CONFIRMATIONS.reconstruction,
    PROD_SEQUENCE_RENDER_NOT_CONNECTED: OPERATOR_ATTESTATIONS.renderNotConnected,
    PROD_SEQUENCE_NO_APP_CLIENTS: OPERATOR_ATTESTATIONS.noApplicationClients,
    SUPABASE_PROJECT_REF: 'abcdefghijklmnopqrst',
    DATABASE_URL: 'postgresql://postgres@db.abcdefghijklmnopqrst.supabase.co:5432/postgres?sslmode=verify-full',
    DATABASE_URL_UNPOOLED: 'postgresql://postgres@db.abcdefghijklmnopqrst.supabase.co:5432/postgres?sslmode=verify-full',
  };
}

let argv: string[];
beforeEach(() => {
  vi.clearAllMocks();
  argv = process.argv;
  process.argv = ['node', 'sequences'];
  for (const [key, value] of Object.entries(baseEnv())) vi.stubEnv(key, value);
  mocks.transaction.mockImplementation(async (work: (tx: unknown) => Promise<unknown>) => work({}));
  mocks.disconnect.mockResolvedValue(undefined);
  mocks.synchronize.mockResolvedValue(undefined);
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  process.argv = argv;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function buildDeps() {
  return {
    now: () => new Date('2030-01-01T12:00:00.000Z'),
    usedNonces: new Set<string>(),
    consumeNonce: vi.fn(),
    writeAuditRecord: vi.fn(),
  };
}

describe('Runner de sequences em producao', () => {
  it.each([
    ['sem risco reconhecido', { PROD_ADMIN_RISK_ACK: 'incorreto' }, 'risco residual de sequences'],
    ['sem confirmacao de backup', { PROD_ADMIN_BACKUP_CONFIRMATION: 'incorreto' }, 'PROD_ADMIN_BACKUP_CONFIRMATION'],
    ['sem atestacao do Render', { PROD_SEQUENCE_RENDER_NOT_CONNECTED: 'incorreto' }, 'PROD_SEQUENCE_RENDER_NOT_CONNECTED'],
    ['sem atestacao de clientes', { PROD_SEQUENCE_NO_APP_CLIENTS: 'incorreto' }, 'PROD_SEQUENCE_NO_APP_CLIENTS'],
  ])('bloqueia %s antes de consumir nonce ou conectar', async (_label, overrides, expectedMessage) => {
    for (const [key, value] of Object.entries(overrides)) vi.stubEnv(key, value);
    const deps = buildDeps();
    await expect(main(deps)).rejects.toThrow(expectedMessage);
    expect(deps.consumeNonce).not.toHaveBeenCalled();
    expect(mocks.constructor).not.toHaveBeenCalled();
    expect(mocks.synchronize).not.toHaveBeenCalled();
  });

  it('executa a sincronizacao supervisionada e audita inicio e conclusao', async () => {
    const deps = buildDeps();
    await main(deps);
    expect(deps.consumeNonce).toHaveBeenCalledTimes(1);
    expect(mocks.synchronize).toHaveBeenCalledWith({}, {
      database: 'postgres', role: 'postgres', host: 'db.abcdefghijklmnopqrst.supabase.co', port: 5432,
    });
    expect(deps.writeAuditRecord).toHaveBeenCalledWith(
      expect.anything(), 'db.abcdefghijklmnopqrst.supabase.co', 'iniciada', expect.any(String), expect.any(Date),
      'sequences', 'reconstruction',
    );
    expect(deps.writeAuditRecord).toHaveBeenLastCalledWith(
      expect.anything(), 'db.abcdefghijklmnopqrst.supabase.co', 'concluida', expect.any(String), expect.any(Date),
    );
    expect(mocks.disconnect).toHaveBeenCalledTimes(1);
  });

  it('audita falha e preserva o aviso de resultado parcial quando a sincronizacao rejeita', async () => {
    mocks.synchronize.mockRejectedValue(new Error('Sessao de sequences de producao alterada; operacao interrompida.'));
    const deps = buildDeps();
    await expect(main(deps)).rejects.toThrow('alterada');
    expect(deps.writeAuditRecord).toHaveBeenLastCalledWith(
      expect.anything(), 'db.abcdefghijklmnopqrst.supabase.co', 'falhou', expect.stringContaining('parcial'), expect.any(Date),
    );
    expect(mocks.disconnect).toHaveBeenCalledTimes(1);
  });
});
