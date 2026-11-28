import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SeedDatabase } from '../../seed/config/context';
import { synchronizeSequences, synchronizeValidationSequences } from '../../seed/utils/sequences';

afterEach(() => vi.unstubAllEnvs());

describe('Isolamento de sequences em validation', () => {
  it('bloqueia sem evidencia verificavel, mesmo com identidade correta', async () => {
    const queryRaw = vi.fn().mockResolvedValue([{
      database: 'centraldeanime_import_validation_20261112',
      role: 'centraldeanime_validation', host: '127.0.0.1', port: 55432,
      version: '180004', pid: 123, backend_start: '2026-11-24T12:00:00.123456Z',
    }]);
    const execute = vi.fn();
    const query = vi.fn();
    const db = { $queryRaw: queryRaw, $executeRawUnsafe: execute, $queryRawUnsafe: query };
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await expect(synchronizeValidationSequences(db as unknown as SeedDatabase))
        .rejects.toThrow('isolamento operacional do host ainda nao comprovado');
      expect(queryRaw).toHaveBeenCalledTimes(1);
      expect(execute).not.toHaveBeenCalled();
      expect(query).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it.each(['validation', 'staging', 'production'])('impede o helper padrao de contornar a protecao em %s', async environment => {
    vi.stubEnv('APP_ENV', environment);
    const execute = vi.fn();
    await expect(synchronizeSequences({ $executeRawUnsafe: execute } as unknown as SeedDatabase))
      .rejects.toThrow(`nao autorizadas em ${environment}`);
    expect(execute).not.toHaveBeenCalled();
  });
});
