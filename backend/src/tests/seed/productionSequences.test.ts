import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SeedDatabase } from '../../seed/config/context';
import { synchronizeProductionSequences } from '../../seed/utils/sequences';
import { SUPABASE_RESERVED_ROLES } from '../../config/productionAdmin';

const targets = {
  Status: 'Status_id_seq', Genero: 'Genero_id_seq', Estudio: 'Estudio_id_seq', Plataforma: 'Plataforma_id_seq',
  AnimeTag: 'AnimeTag_id_seq', Franquia: 'Franquia_id_seq', Capas: 'Capas_id_seq', Estacao: 'Estacao_id_seq',
  Anime: 'Anime_id_seq', Personagem: 'Personagem_id_seq', Episodio: 'Episodio_id_seq',
};
const expected = { database: 'postgres', role: 'postgres', host: 'db.abcdefghijklmnopqrst.supabase.co', port: 5432 };
const completeIdentity = { ...expected, version: '180004', pid: 4321, backend_start: '2026-11-24T12:00:00.123456Z' };

const mocks = vi.hoisted(() => ({ identity: vi.fn(), query: vi.fn(), execute: vi.fn() }));
const db = { $queryRaw: mocks.identity, $queryRawUnsafe: mocks.query, $executeRawUnsafe: mocks.execute } as unknown as SeedDatabase;

function fixture() {
  const states = new Map(Object.entries(targets).map(([table, sequence], index) => [
    `"public"."${sequence}"`,
    { table, max: BigInt(index + 10), last_value: 1n, is_called: false, authorized: true, increment: 1n, cache: 1n, cycle: false },
  ]));
  mocks.query.mockImplementation(async (sql: string, ...args: unknown[]) => {
    if (sql.includes('pg_stat_activity')) return [];
    if (sql.includes('pg_get_serial_sequence')) {
      const state = states.get(String(args[0]));
      if (!state) return [];
      return [{
        authorized: state.authorized, max_id: state.max, increment: state.increment,
        min_value: 1n, max_value: 2147483647n, cache: state.cache, cycle: state.cycle,
      }];
    }
    if (sql.includes('SELECT last_value')) {
      const match = [...states.keys()].find(key => sql.includes(key));
      const state = match ? states.get(match) : undefined;
      return state ? [{ last_value: state.last_value, is_called: state.is_called }] : [];
    }
    if (sql.includes('setval(')) {
      const state = states.get(String(args[0]));
      if (state) {
        state.last_value = args[1] as bigint;
        state.is_called = true;
      }
      return [{ value: args[1] }];
    }
    return [];
  });
  return { states };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.identity.mockResolvedValue([completeIdentity]);
  mocks.execute.mockResolvedValue(0);
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => vi.restoreAllMocks());

describe('synchronizeProductionSequences', () => {
  it('confirma identidade completa, audita sessoes concorrentes e sincroniza as 11 sequences', async () => {
    fixture();
    await synchronizeProductionSequences(db, expected);
    expect(mocks.identity.mock.invocationCallOrder[0]).toBeLessThan(mocks.query.mock.invocationCallOrder[0]);
    const concurrentCall = mocks.query.mock.calls.find(([sql]) => String(sql).includes('pg_stat_activity'));
    expect(concurrentCall).toBeDefined();
    expect(mocks.execute).toHaveBeenCalledTimes(11);
  });

  it.each([
    ['banco', { database: 'outro' }], ['role', { role: 'outro' }], ['host', { host: 'outro.supabase.co' }],
    ['porta', { port: 9999 }], ['PID ausente', { pid: null }], ['inicio ausente', { backend_start: null }],
  ])('bloqueia identidade divergente em %s antes de qualquer escrita', async (_label, change) => {
    mocks.identity.mockResolvedValue([{ ...completeIdentity, ...change }]);
    await expect(synchronizeProductionSequences(db, expected)).rejects.toThrow('Identidade completa');
    expect(mocks.query).not.toHaveBeenCalled();
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it('permite sessoes concorrentes somente com roles reservados do Supabase', async () => {
    fixture();
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes('pg_stat_activity')) {
        return SUPABASE_RESERVED_ROLES.map(usename => ({ pid: 1, usename, state: 'idle' }));
      }
      return [];
    });
    await expect(synchronizeProductionSequences(db, expected)).rejects.not.toThrow(/concorrente/);
  });

  it('bloqueia sessao concorrente com role nao reservado antes de qualquer lock', async () => {
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes('pg_stat_activity')) return [{ pid: 777, usename: 'outro_role', state: 'active' }];
      return [];
    });
    await expect(synchronizeProductionSequences(db, expected)).rejects.toThrow(/concorrente/);
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it('detecta mudanca de PID apos a checagem de sessoes concorrentes', async () => {
    fixture();
    let calls = 0;
    mocks.identity.mockImplementation(async () => {
      calls += 1;
      return [calls > 2 ? { ...completeIdentity, pid: 9999 } : completeIdentity];
    });
    await expect(synchronizeProductionSequences(db, expected)).rejects.toThrow('alterada');
  });
});
