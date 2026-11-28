import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolve } from 'node:path';
import { EventEmitter } from 'node:events';
import {
  BACKUP_CONFIRMATIONS, RISK_ACKNOWLEDGEMENTS, confirmationFor, migrationOperation,
} from '../../config/productionAdmin';
import { captureMigrationSnapshot } from '../../config/migrationSnapshot';

const mocks = vi.hoisted(() => ({ loadEnvironment: vi.fn() }));
vi.mock('../../config/environment', async importOriginal => ({
  ...await importOriginal<typeof import('../../config/environment')>(),
  loadEnvironment: mocks.loadEnvironment,
}));

import { main, type ProdMigrateDeps } from '../../../scripts/prod-migrate';

const MIGRATION = '20261103220000_add_estacao_anime';
const operation = migrationOperation(MIGRATION);
const snapshot = captureMigrationSnapshot(resolve('prisma', 'migrations'));
const expectedNames = snapshot.migrations.map(item => item.name);
const now = new Date('2030-01-01T12:00:00.000Z');

function baseEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    APP_ENV: 'production',
    PROD_ADMIN_OPERATION: operation,
    PROD_ADMIN_CONFIRMATION: confirmationFor(operation),
    PROD_ADMIN_REASON: 'Aplicar migration Estacao aprovada em producao',
    PROD_ADMIN_EXPIRES_AT: new Date(now.getTime() + 10 * 60_000).toISOString(),
    PROD_ADMIN_RISK_ACK: RISK_ACKNOWLEDGEMENTS.migrate,
    PROD_ADMIN_BACKUP_CONFIRMATION: BACKUP_CONFIRMATIONS.reconstruction,
    ...overrides,
  };
}

function fakeChild(exitCode: number | null, failToStart = false): EventEmitter {
  const child = new EventEmitter();
  setImmediate(() => {
    if (failToStart) child.emit('error', new Error('spawn ENOENT'));
    else child.emit('exit', exitCode);
  });
  return child;
}

function auditedMigrationRows(options: { missing?: string; incomplete?: boolean; rolledBack?: boolean; badChecksum?: boolean } = {}) {
  return expectedNames
    .filter(name => name !== options.missing)
    .map(name => {
      const migration = snapshot.migrations.find(item => item.name === name)!;
      return {
        migration_name: name,
        checksum: options.badChecksum && name === expectedNames[0] ? 'f'.repeat(64) : migration.sha256,
        finished_at: options.incomplete && name === expectedNames[0] ? null : new Date(),
        rolled_back_at: options.rolledBack && name === expectedNames[0] ? new Date() : null,
      };
    });
}

function buildDeps(overrides: Partial<ProdMigrateDeps> = {}): ProdMigrateDeps & {
  writeTicketFile: ReturnType<typeof vi.fn>;
  removeTicketFile: ReturnType<typeof vi.fn>;
  consumeNonce: ReturnType<typeof vi.fn>;
  writeAuditRecord: ReturnType<typeof vi.fn>;
  openClient: ReturnType<typeof vi.fn>;
  spawnChild: ReturnType<typeof vi.fn>;
} {
  const client = { query: vi.fn().mockResolvedValue({ rows: auditedMigrationRows() }), end: vi.fn() };
  return {
    now: () => now,
    usedNonces: new Set<string>(),
    randomToken: () => 'a'.repeat(64),
    ensureTicketDirectory: vi.fn(),
    writeTicketFile: vi.fn(),
    removeTicketFile: vi.fn(),
    consumeNonce: vi.fn(),
    writeAuditRecord: vi.fn(),
    spawnChild: vi.fn(() => fakeChild(0)) as unknown as ProdMigrateDeps['spawnChild'],
    openClient: vi.fn().mockResolvedValue({ client, hostname: 'db.test.supabase.co', identity: { database: 'postgres', role: 'postgres' } }),
    ...overrides,
  } as never;
}

let originalArgv: string[];

describe('prod-migrate: execucao supervisionada', () => {
  beforeEach(() => {
    originalArgv = process.argv;
    process.argv = ['node', 'prod-migrate'];
    vi.unstubAllEnvs();
    for (const [key, value] of Object.entries(baseEnv())) vi.stubEnv(key, value);
    mocks.loadEnvironment.mockReturnValue({ values: { DATABASE_URL_UNPOOLED: 'postgresql://postgres@db.test.supabase.co:5432/postgres?sslmode=verify-full' } });
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    process.argv = originalArgv;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('bloqueia sem reconhecimento explicito do risco, antes de qualquer escrita', async () => {
    vi.stubEnv('PROD_ADMIN_RISK_ACK', 'texto incorreto');
    const deps = buildDeps();
    await expect(main(deps)).rejects.toThrow('risco residual de migrate');
    expect(deps.consumeNonce).not.toHaveBeenCalled();
    expect(deps.writeTicketFile).not.toHaveBeenCalled();
    expect(deps.spawnChild).not.toHaveBeenCalled();
    expect(deps.openClient).not.toHaveBeenCalled();
  });

  it('bloqueia sem confirmacao de backup ou reconstrucao, antes de qualquer escrita', async () => {
    vi.stubEnv('PROD_ADMIN_BACKUP_CONFIRMATION', '');
    const deps = buildDeps();
    await expect(main(deps)).rejects.toThrow('PROD_ADMIN_BACKUP_CONFIRMATION');
    expect(deps.consumeNonce).not.toHaveBeenCalled();
    expect(deps.spawnChild).not.toHaveBeenCalled();
  });

  it('executa migrate deploy supervisionado e aprova apos auditoria das 13 migrations', async () => {
    const deps = buildDeps();
    await main(deps);
    expect(deps.consumeNonce).toHaveBeenCalledTimes(1);
    expect(deps.writeAuditRecord).toHaveBeenCalledWith(
      expect.anything(), 'db.test.supabase.co', 'iniciada', expect.any(String), now, 'migrate', 'reconstruction',
    );
    expect(deps.writeAuditRecord).toHaveBeenLastCalledWith(
      expect.anything(), 'db.test.supabase.co', 'concluida', expect.any(String), now,
    );
    expect(deps.writeTicketFile).toHaveBeenCalledTimes(1);
    expect(deps.removeTicketFile).toHaveBeenCalledTimes(1);
    const ticket = JSON.parse(deps.writeTicketFile.mock.calls[0][1] as string);
    expect(ticket.migrationNames).toEqual(expectedNames);
    expect(ticket.parentPid).toBe(process.pid);
  });

  it('nao audita o pos-migration e marca falha quando o Prisma CLI sai com erro', async () => {
    const deps = buildDeps({ spawnChild: vi.fn(() => fakeChild(1)) as never });
    await expect(main(deps)).rejects.toThrow('migrate deploy falhou');
    expect(deps.openClient).not.toHaveBeenCalled();
    expect(deps.removeTicketFile).toHaveBeenCalledTimes(1);
    expect(deps.writeAuditRecord).toHaveBeenLastCalledWith(expect.anything(), expect.any(String), 'falhou', expect.any(String), now);
  });

  it('remove o ticket mesmo quando o processo filho falha ao iniciar', async () => {
    const deps = buildDeps({ spawnChild: vi.fn(() => fakeChild(null, true)) as never });
    await expect(main(deps)).rejects.toThrow('spawn ENOENT');
    expect(deps.removeTicketFile).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['migration ausente', { missing: expectedNames[0] }],
    ['migration incompleta', { incomplete: true }],
    ['migration revertida', { rolledBack: true }],
    ['checksum divergente', { badChecksum: true }],
  ])('bloqueia como divergente quando a auditoria pos-migration encontra %s', async (_label, variant) => {
    const client = { query: vi.fn().mockResolvedValue({ rows: auditedMigrationRows(variant) }), end: vi.fn() };
    const deps = buildDeps({
      openClient: vi.fn().mockResolvedValue({ client, hostname: 'db.test.supabase.co', identity: { database: 'postgres', role: 'postgres' } }) as never,
    });
    await expect(main(deps)).rejects.toThrow('Auditoria pos-migration');
    expect(deps.writeAuditRecord).toHaveBeenLastCalledWith(expect.anything(), expect.any(String), 'falhou', expect.any(String), now);
    expect(client.end).toHaveBeenCalledTimes(1);
  });
});
