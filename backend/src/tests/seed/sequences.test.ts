import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SeedDatabase } from '../../seed/config/context';

const mocks = vi.hoisted(() => {
  const identity = vi.fn();
  const query = vi.fn();
  const execute = vi.fn();
  const transaction = vi.fn();
  const disconnect = vi.fn();
  const constructor = vi.fn();
  const captureSources = vi.fn();
  const isolation = vi.fn();
  const tx = { $queryRaw: identity, $queryRawUnsafe: query, $executeRawUnsafe: execute };
  return { identity, query, execute, transaction, disconnect, constructor, captureSources, isolation, tx };
});

vi.mock('../../seed/utils/sequenceIsolation', () => ({ assertSequenceIsolation: mocks.isolation }));
vi.mock('../../../generated/prisma/client', () => ({
  PrismaClient: class {
    constructor() { mocks.constructor(); }
    $transaction = mocks.transaction;
    $disconnect = mocks.disconnect;
  },
}));
vi.mock('@prisma/adapter-pg', () => ({ PrismaPg: class {} }));
vi.mock('../../config/environment', async importOriginal => ({
  ...await importOriginal<typeof import('../../config/environment')>(),
  loadEnvironment: vi.fn(),
}));
vi.mock('../../seed/utils/fontes', () => ({
  allSeedSources: ['fixture.json'],
  captureSources: mocks.captureSources,
}));

import {
  SEQUENCE_TABLES, SEQUENCE_TARGETS, synchronizeSequences, synchronizeValidationSequences,
} from '../../seed/utils/sequences';
import { createSeedContext } from '../../seed/config/context';
import { main } from '../../../scripts/seed/sequences';

const targets = {
  Status: 'Status_id_seq',
  Genero: 'Genero_id_seq',
  Estudio: 'Estudio_id_seq',
  Plataforma: 'Plataforma_id_seq',
  AnimeTag: 'AnimeTag_id_seq',
  Franquia: 'Franquia_id_seq',
  Capas: 'Capas_id_seq',
  Estacao: 'Estacao_id_seq',
  Anime: 'Anime_id_seq',
  Personagem: 'Personagem_id_seq',
  Episodio: 'Episodio_id_seq',
};
const password = 'a1'.repeat(48);
const url = `postgresql://centraldeanime_validation:${password}@127.0.0.1:55432/centraldeanime_import_validation_20261112`;
const validIdentity = {
  database: 'centraldeanime_import_validation_20261112',
  role: 'centraldeanime_validation',
  host: '127.0.0.1',
  port: 55432,
};
const completeIdentity = {
  ...validIdentity, version: '180004', pid: 4321, backend_start: '2026-11-24T12:00:00.123456Z',
};
let originalArgv: string[];

function validationSequenceFixture() {
  const states = new Map(Object.entries(targets).map(([table, sequence], index) => [
    `"public"."${sequence}"`,
    {
      table, max: BigInt(index + 10), last_value: 1n, is_called: false, authorized: true,
      increment: 1n, cache: 1n, cycle: false,
    },
  ]));
  let writes = 0;
  let failAfterWrite: number | undefined;
  mocks.query.mockImplementation(async (sql: string, ...args: unknown[]) => {
    if (sql.includes('pg_get_serial_sequence')) {
      const state = states.get(String(args[0]));
      if (!state) return [];
      return [{
        authorized: state.authorized, max_id: state.max, increment: state.increment,
        min_value: 1n, max_value: 2147483647n, cache: state.cache, cycle: state.cycle,
      }];
    }
    if (sql.includes('setval(')) {
      const state = states.get(String(args[0]));
      if (!state || typeof args[1] !== 'bigint') throw new Error('Destino inesperado');
      state.last_value = args[1];
      state.is_called = true;
      writes++;
      if (writes === failAfterWrite) throw new Error('Resultado da escrita incerto');
      return [{ value: state.last_value }];
    }
    const state = [...states.entries()].find(([quoted]) => sql.includes(`FROM ${quoted}`))?.[1];
    if (!state) throw new Error('Consulta inesperada');
    return [{ last_value: state.last_value, is_called: state.is_called }];
  });
  return {
    states,
    failAfterWrite: (number: number | undefined) => { failAfterWrite = number; },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  originalArgv = process.argv;
  process.argv = process.argv.slice(0, 2);
  vi.stubEnv('APP_ENV', 'validation');
  vi.stubEnv('VALIDATION_OPERATION', 'import');
  vi.stubEnv('DATABASE_URL', url);
  vi.stubEnv('DATABASE_URL_UNPOOLED', url);
  vi.stubEnv('SEED_SEQUENCE_CONFIRMATION', 'CONFIRMO SINCRONIZAR SEQUENCES LOCAIS');
  vi.stubEnv('NODE_OPTIONS', undefined);
  mocks.identity.mockResolvedValue([completeIdentity]);
  mocks.isolation.mockReset();
  mocks.query.mockImplementation(async (sql: string) => sql.includes('pg_get_serial_sequence')
    ? [{ authorized: true, next: 152n }]
    : [{ last_value: 200n, is_called: true }]);
  mocks.execute.mockResolvedValue(0);
  mocks.transaction.mockImplementation(async (work: (tx: typeof mocks.tx) => Promise<unknown>) => work(mocks.tx));
  mocks.disconnect.mockResolvedValue(undefined);
  mocks.captureSources.mockResolvedValue(() => '[]');
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  process.argv = originalArgv;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('Sequences do catalogo', () => {
  beforeEach(() => vi.stubEnv('APP_ENV', 'local'));

  it('usa somente as 11 associacoes fixas, locks e restart transacional sem reduzir sequence existente', async () => {
    expect(SEQUENCE_TARGETS).toEqual(targets);
    expect(SEQUENCE_TABLES).toEqual(Object.keys(targets));
    expect(Object.isFrozen(SEQUENCE_TARGETS)).toBe(true);
    expect(Object.isFrozen(SEQUENCE_TABLES)).toBe(true);

    await synchronizeSequences(mocks.tx as unknown as SeedDatabase);

    expect(mocks.execute).toHaveBeenCalledTimes(22);
    for (const [index, [table, sequence]] of Object.entries(targets).entries()) {
      expect(mocks.execute.mock.calls[index * 2]).toEqual([`LOCK TABLE public."${table}" IN ACCESS EXCLUSIVE MODE`]);
      expect(mocks.query.mock.calls[index * 2][1]).toBe(`"public"."${sequence}"`);
      expect(mocks.execute.mock.calls[index * 2 + 1])
        .toEqual([`ALTER SEQUENCE "public"."${sequence}" RESTART WITH 201`]);
    }
    expect(JSON.stringify(mocks.execute.mock.calls)).not.toContain('setval');
  });

  it('interrompe com sequence ausente', async () => {
    mocks.query.mockResolvedValueOnce([{ authorized: null, next: 1n }]);
    await expect(synchronizeSequences(mocks.tx as unknown as SeedDatabase)).rejects.toThrow('invalida');
    expect(mocks.execute).toHaveBeenCalledTimes(1);
  });

  it.each([
    'Admin_id_seq', 'CacheAnime_id_seq', 'Filtro_id_seq', 'NotaAnimeUsuario_id_seq',
    'PersonagemFavorito_id_seq', 'Sessao_id_seq', 'Usuario_id_seq', 'WatchProgress_id_seq',
    'outra_id_seq',
  ])('rejeita associacao com sequence nao autorizada %s antes do ALTER', async sequence => {
    mocks.query.mockImplementationOnce(async (sql: string, expected: string) => {
      expect(sql).toContain('pg_get_serial_sequence');
      expect(sql).toContain('to_regclass($1)');
      return [{ authorized: expected === `"public"."${sequence}"`, next: 1n }];
    });
    await expect(synchronizeSequences(mocks.tx as unknown as SeedDatabase)).rejects.toThrow('invalida');
    expect(mocks.execute).toHaveBeenCalledTimes(1);
    expect(mocks.execute.mock.calls[0][0]).not.toContain('ALTER SEQUENCE');
  });

  it('usa o maior ID quando supera a posicao alocada', async () => {
    mocks.query.mockImplementation(async (sql: string) => sql.includes('pg_get_serial_sequence')
      ? [{ authorized: true, next: 152n }]
      : [{ last_value: 1n, is_called: false }]);
    await synchronizeSequences(mocks.tx as unknown as SeedDatabase);
    expect(mocks.execute.mock.calls[1]).toEqual(['ALTER SEQUENCE "public"."Status_id_seq" RESTART WITH 152']);
  });
});

describe('Sincronizacao exata em validation', () => {
  it.each([
    ['banco', { database: 'outro' }],
    ['usuario', { role: 'outro' }],
    ['host', { host: '127.0.0.2' }],
    ['porta', { port: 5432 }],
    ['versao', { version: '180005' }],
    ['PID ausente', { pid: null }],
    ['PID invalido', { pid: 0 }],
    ['inicio ausente', { backend_start: null }],
    ['inicio invalido', { backend_start: 'invalido' }],
  ])('rejeita %s antes de qualquer alteracao', async (_label, change) => {
    mocks.identity.mockResolvedValue([{ ...completeIdentity, ...change }]);
    await expect(synchronizeValidationSequences(mocks.tx as unknown as SeedDatabase)).rejects.toThrow('Identidade completa');
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(mocks.query).not.toHaveBeenCalled();
  });

  it.each([
    ['PID', { pid: 4322 }],
    ['inicio', { backend_start: '2026-11-24T12:00:01.123456Z' }],
    ['sessao ausente', null],
  ])('rejeita mudanca de %s antes da primeira escrita', async (_label, change) => {
    validationSequenceFixture();
    mocks.identity.mockImplementation(async () => {
      const completed = mocks.query.mock.calls.filter(([sql]) => String(sql).includes('pg_get_serial_sequence')).length;
      return completed === 11 ? (change ? [{ ...completeIdentity, ...change }] : []) : [completeIdentity];
    });
    await expect(synchronizeValidationSequences(mocks.tx as unknown as SeedDatabase)).rejects.toThrow();
    expect(mocks.query.mock.calls.some(([sql]) => String(sql).includes('setval('))).toBe(false);
  });

  it('interrompe se a conexao for perdida durante a validacao', async () => {
    validationSequenceFixture();
    mocks.identity.mockResolvedValueOnce([completeIdentity]).mockRejectedValueOnce(new Error('Conexao perdida'));
    await expect(synchronizeValidationSequences(mocks.tx as unknown as SeedDatabase)).rejects.toThrow('Conexao perdida');
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(mocks.query).not.toHaveBeenCalled();
  });

  it('nao esconde falha de identidade apos setval parcial', async () => {
    const fixture = validationSequenceFixture();
    mocks.identity.mockImplementation(async () => {
      const writes = mocks.query.mock.calls.filter(([sql]) => String(sql).includes('setval(')).length;
      return [{ ...completeIdentity, pid: writes ? 4322 : 4321 }];
    });
    await expect(synchronizeValidationSequences(mocks.tx as unknown as SeedDatabase)).rejects.toThrow('Sessao de sequences alterada');
    expect([...fixture.states.values()].filter(state => state.is_called)).toHaveLength(1);
  });

  it('inspeciona todas as 11 sequencias e persiste o maior ID com is_called verdadeiro', async () => {
    const { states } = validationSequenceFixture();
    await synchronizeValidationSequences(mocks.tx as unknown as SeedDatabase);

    const calls = mocks.query.mock.calls;
    const firstWrite = calls.findIndex(([sql]) => String(sql).includes('setval('));
    expect(calls.slice(0, firstWrite).filter(([sql]) => String(sql).includes('pg_get_serial_sequence'))).toHaveLength(11);
    expect(calls.slice(0, firstWrite).filter(([sql]) => String(sql).includes('SELECT last_value'))).toHaveLength(11);
    const writes = calls.filter(([sql]) => String(sql).includes('setval('));
    expect(writes).toHaveLength(11);
    for (const [quoted, state] of states) {
      expect(writes).toContainEqual(['SELECT setval($1::regclass, $2::bigint, true)::bigint AS value', quoted, state.max]);
      expect(state.last_value).toBe(state.max);
      expect(state.is_called).toBe(true);
      expect(state.last_value + 1n).toBeGreaterThan(state.max);
    }
    expect(mocks.execute).toHaveBeenCalledTimes(11);
    for (const sequence of [
      'Admin_id_seq', 'CacheAnime_id_seq', 'Filtro_id_seq', 'NotaAnimeUsuario_id_seq',
      'PersonagemFavorito_id_seq', 'Sessao_id_seq', 'Usuario_id_seq', 'WatchProgress_id_seq',
      'outra_id_seq',
    ]) {
      expect(writes.some(([, quoted]) => quoted === `"public"."${sequence}"`)).toBe(false);
    }
    expect(JSON.stringify(mocks.execute.mock.calls)).not.toContain('ALTER SEQUENCE');
  });

  it('rejeita associacao divergente mesmo na ultima tabela, antes de qualquer alteracao', async () => {
    const { states } = validationSequenceFixture();
    const last = states.get('"public"."Episodio_id_seq"');
    if (!last) throw new Error('Fixture incompleta');
    last.authorized = false;
    await expect(synchronizeValidationSequences(mocks.tx as unknown as SeedDatabase)).rejects.toThrow('Nenhuma sequence foi alterada');
    expect(mocks.query.mock.calls.filter(([sql]) => String(sql).includes('pg_get_serial_sequence'))).toHaveLength(11);
    expect(mocks.query.mock.calls.some(([sql]) => String(sql).includes('setval('))).toBe(false);
  });

  it('bloqueia sequence adiantada sem reduzir seu valor nem alterar as demais', async () => {
    const { states } = validationSequenceFixture();
    const state = states.get('"public"."Anime_id_seq"');
    if (!state) throw new Error('Fixture incompleta');
    state.last_value = state.max + 1n;
    await expect(synchronizeValidationSequences(mocks.tx as unknown as SeedDatabase)).rejects.toThrow('adiantada');
    expect(mocks.query.mock.calls.some(([sql]) => String(sql).includes('setval('))).toBe(false);
  });

  it.each(['increment', 'cache', 'cycle'] as const)('bloqueia configuracao insegura de %s', async field => {
    const { states } = validationSequenceFixture();
    const state = states.get('"public"."Anime_id_seq"');
    if (!state) throw new Error('Fixture incompleta');
    if (field === 'cycle') state.cycle = true;
    else state[field] = 2n;
    await expect(synchronizeValidationSequences(mocks.tx as unknown as SeedDatabase)).rejects.toThrow('Nenhuma sequence foi alterada');
    expect(mocks.query.mock.calls.some(([sql]) => String(sql).includes('setval('))).toBe(false);
  });

  it('interrompe antes da primeira alteracao quando uma consulta de preflight falha', async () => {
    validationSequenceFixture();
    mocks.query.mockRejectedValueOnce(new Error('Falha de leitura'));
    await expect(synchronizeValidationSequences(mocks.tx as unknown as SeedDatabase)).rejects.toThrow('Falha de leitura');
    expect(mocks.query.mock.calls.some(([sql]) => String(sql).includes('setval('))).toBe(false);
  });

  it('inspeciona novamente todas as sequences apos resultado parcial e retoma somente as pendentes', async () => {
    const fixture = validationSequenceFixture();
    fixture.failAfterWrite(4);
    await expect(synchronizeValidationSequences(mocks.tx as unknown as SeedDatabase)).rejects.toThrow('incerto');
    expect([...fixture.states.values()].filter(state => state.is_called)).toHaveLength(4);

    fixture.failAfterWrite(undefined);
    mocks.query.mockClear();
    await synchronizeValidationSequences(mocks.tx as unknown as SeedDatabase);
    const calls = mocks.query.mock.calls;
    const firstWrite = calls.findIndex(([sql]) => String(sql).includes('setval('));
    expect(calls.slice(0, firstWrite).filter(([sql]) => String(sql).includes('SELECT last_value'))).toHaveLength(11);
    expect(calls.filter(([sql]) => String(sql).includes('setval('))).toHaveLength(7);
    for (const state of fixture.states.values()) {
      expect(state.last_value).toBe(state.max);
      expect(state.is_called).toBe(true);
    }

    mocks.query.mockClear();
    await synchronizeValidationSequences(mocks.tx as unknown as SeedDatabase);
    expect(mocks.query.mock.calls.some(([sql]) => String(sql).includes('setval('))).toBe(false);
  });
});

describe('Runner de sequences em validation', () => {
  it('aceita import e usa a identidade e as alteracoes no mesmo tx validado', async () => {
    validationSequenceFixture();
    await main();
    expect(mocks.constructor).toHaveBeenCalledTimes(1);
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
    expect(mocks.identity.mock.calls.length).toBeGreaterThan(1);
    expect(mocks.identity.mock.invocationCallOrder[0]).toBeLessThan(mocks.execute.mock.invocationCallOrder[0]);
    expect(mocks.captureSources).toHaveBeenCalledWith(['fixture.json']);
    expect(mocks.execute).toHaveBeenCalledTimes(11);
    const firstWrite = mocks.query.mock.calls.findIndex(([sql]) => String(sql).includes('setval('));
    expect(firstWrite).toBeGreaterThanOrEqual(0);
    expect(mocks.identity.mock.invocationCallOrder[0]).toBeLessThan(mocks.query.mock.invocationCallOrder[firstWrite]);
    expect(mocks.disconnect).toHaveBeenCalledTimes(1);
    expect(console.log).toHaveBeenCalledWith(JSON.stringify({ result: 'concluida', operation: 'sequences' }));
  });

  it('avisa que uma falha de sincronizacao pode ter deixado efeitos parciais', async () => {
    const fixture = validationSequenceFixture();
    fixture.failAfterWrite(2);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(main()).rejects.toThrow('incerto');
    expect([...fixture.states.values()].filter(state => state.is_called)).toHaveLength(2);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('rollback nao desfaz setval'));
    expect(mocks.disconnect).toHaveBeenCalledTimes(1);
  });

  it('valida versao e identidade completa no proprio tx antes de qualquer escrita', async () => {
    mocks.identity.mockResolvedValueOnce([completeIdentity])
      .mockResolvedValueOnce([{ ...completeIdentity, version: '180005' }]);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(main()).rejects.toThrow('Identidade completa');
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
    expect(mocks.isolation).not.toHaveBeenCalled();
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(mocks.query).not.toHaveBeenCalled();
    expect(mocks.disconnect).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['banco', { ...validIdentity, database: 'outro' }],
    ['usuario', { ...validIdentity, role: 'outro' }],
    ['host', { ...validIdentity, host: '127.0.0.2' }],
    ['porta', { ...validIdentity, port: 5432 }],
    ['ausente', null],
  ])('bloqueia identidade efetiva divergente: %s', async (_label, actual) => {
    mocks.identity.mockResolvedValue(actual ? [actual] : []);
    await expect(main()).rejects.toThrow();
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(mocks.disconnect).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['operacao ausente', 'VALIDATION_OPERATION', undefined],
    ['replay', 'VALIDATION_OPERATION', 'replay'],
    ['URL ausente', 'DATABASE_URL', undefined],
    ['URL direta ausente', 'DATABASE_URL_UNPOOLED', undefined],
    ['URL malformada', 'DATABASE_URL', 'invalid'],
    ['outra senha', 'DATABASE_URL_UNPOOLED', url.replace(password, 'b2'.repeat(48))],
    ['outro banco', 'DATABASE_URL', url.replace('centraldeanime_import_validation_20261112', 'centraldeanime')],
    ['outro usuario', 'DATABASE_URL', url.replace('centraldeanime_validation', 'postgres')],
    ['outro host', 'DATABASE_URL', url.replace('127.0.0.1', 'localhost')],
    ['outra porta', 'DATABASE_URL', url.replace('55432', '5432')],
  ])('rejeita %s antes de criar cliente', async (_label, key, value) => {
    vi.stubEnv(key, value);
    await expect(main()).rejects.toThrow();
    expect(mocks.constructor).not.toHaveBeenCalled();
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it('mantem staging bloqueado', async () => {
    vi.stubEnv('APP_ENV', 'staging');
    await expect(main()).rejects.toThrow(/bloqueados em producao e staging/);
    expect(mocks.constructor).not.toHaveBeenCalled();
  });

  it('mantem producao bloqueada sem autorizacao administrativa completa', async () => {
    vi.stubEnv('APP_ENV', 'production');
    await expect(main()).rejects.toThrow('PROD_ADMIN_OPERATION');
    expect(mocks.constructor).not.toHaveBeenCalled();
  });

  it.each([['local', 'centraldeanime'], ['test', 'centraldeanimetest']])(
    'mantem a transacao padrao para %s', async (environment, database) => {
      const localUrl = `postgresql://localhost:5432/${database}`;
      vi.stubEnv('APP_ENV', environment);
      vi.stubEnv('DATABASE_URL', localUrl);
      vi.stubEnv('DATABASE_URL_UNPOOLED', localUrl);
      await main();
      expect(mocks.identity).not.toHaveBeenCalled();
      expect(mocks.transaction).toHaveBeenCalledWith(synchronizeSequences, { timeout: 60000 });
      expect(mocks.execute).toHaveBeenCalledTimes(22);
      expect(mocks.disconnect).toHaveBeenCalledTimes(1);
    },
  );

  it('mantem o contexto padrao bloqueado em validation', () => {
    expect(() => createSeedContext()).toThrow(/Validation exige transacao/);
    expect(mocks.constructor).not.toHaveBeenCalled();
  });

  it('rejeita argumentos, NODE_OPTIONS e confirmacao ausente', async () => {
    process.argv.push('--url=outro');
    await expect(main()).rejects.toThrow(/Argumentos/);
    process.argv.pop();
    vi.stubEnv('NODE_OPTIONS', '--inspect');
    await expect(main()).rejects.toThrow(/NODE_OPTIONS/);
    vi.stubEnv('NODE_OPTIONS', undefined);
    vi.stubEnv('SEED_SEQUENCE_CONFIRMATION', undefined);
    await expect(main()).rejects.toThrow(/Confirmacao/);
    expect(mocks.constructor).not.toHaveBeenCalled();
  });
});
