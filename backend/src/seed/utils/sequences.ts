import type { SeedDatabase } from '../config/context';
import {
  validationDatabases, validationHost, validationPort, validationRole,
} from '../../config/validationEnvironment.mjs';
import { assertNoUnexpectedConcurrentSessions, type ConcurrentSession } from '../../config/productionAdmin';
import { SeedInputError } from './relatorio';
import { assertSequenceIsolation } from './sequenceIsolation';

export const SEQUENCE_TARGETS = Object.freeze({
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
} as const);

export const SEQUENCE_TABLES = Object.freeze(Object.keys(SEQUENCE_TARGETS));

type SequenceState = { last_value: bigint; is_called: boolean };
type SequenceMetadata = {
  authorized: boolean | null;
  max_id: bigint | null;
  increment: bigint;
  min_value: bigint;
  max_value: bigint;
  cache: bigint;
  cycle: boolean;
};

type SessionIdentity = {
  database: string | null;
  role: string | null;
  host: string | null;
  port: number | null;
  version: string | null;
  pid: number | null;
  backend_start: string | null;
};

// Nucleo comum: audita as 11 sequences, bloqueia antes de qualquer escrita se
// alguma estiver invalida, adiantada ou com configuracao insegura, aplica
// setval apenas onde necessario e reconfirma o estado final. `verifySession`
// e chamado antes de cada etapa sensivel; o chamador decide o que ele verifica
// (identidade local de validation ou identidade de producao).
async function synchronizeSequencesCore(db: SeedDatabase, verifySession: () => Promise<void>): Promise<void> {
  const targets = Object.entries(SEQUENCE_TARGETS);
  for (const [table] of targets) {
    await verifySession();
    await db.$executeRawUnsafe(`LOCK TABLE public."${table}" IN ACCESS EXCLUSIVE MODE`);
  }

  const inspected: { table: string; quoted: string; metadata?: SequenceMetadata; state?: SequenceState }[] = [];
  for (const [table, sequence] of targets) {
    await verifySession();
    const quoted = `"public"."${sequence}"`;
    const [metadata] = await db.$queryRawUnsafe<SequenceMetadata[]>(
      `SELECT pg_get_serial_sequence('public."${table}"', 'id')::regclass = to_regclass($1) AS authorized,
       (SELECT max(id)::bigint FROM public."${table}") AS max_id,
       s.seqincrement::bigint AS increment, s.seqmin::bigint AS min_value,
       s.seqmax::bigint AS max_value, s.seqcache::bigint AS cache, s.seqcycle AS cycle
       FROM pg_catalog.pg_sequence s WHERE s.seqrelid = to_regclass($1)`,
      quoted,
    );
    const [state] = metadata
      ? await db.$queryRawUnsafe<SequenceState[]>(`SELECT last_value::bigint, is_called FROM ${quoted}`)
      : [];
    inspected.push({ table, quoted, metadata, state });
  }

  for (const { table, metadata, state } of inspected) {
    if (!metadata || !state || metadata.authorized !== true || metadata.max_id === null ||
        metadata.increment !== 1n || metadata.cache !== 1n || metadata.cycle ||
        metadata.max_id < metadata.min_value || metadata.max_id >= metadata.max_value ||
        metadata.max_id >= 2147483647n || state.last_value > metadata.max_id) {
      throw new SeedInputError(`Sequence invalida, adiantada ou sem ID utilizavel: ${table}. Nenhuma sequence foi alterada.`);
    }
  }

  for (const { quoted, metadata, state } of inspected) {
    if (!metadata || metadata.max_id === null || !state) {
      throw new SeedInputError('Inspecao de sequences incompleta.');
    }
    await verifySession();
    if (state.last_value !== metadata.max_id || !state.is_called) {
      await db.$queryRawUnsafe(
        'SELECT setval($1::regclass, $2::bigint, true)::bigint AS value',
        quoted, metadata.max_id,
      );
    }
  }

  for (const { table, quoted, metadata } of inspected) {
    await verifySession();
    const [state] = await db.$queryRawUnsafe<SequenceState[]>(
      `SELECT last_value::bigint, is_called FROM ${quoted}`,
    );
    if (!metadata || !state || state.last_value !== metadata.max_id || !state.is_called) {
      throw new SeedInputError(`Estado final divergente: ${table}. Audite todas as sequences antes de reexecutar.`);
    }
  }
  await verifySession();
}

async function readValidationSequenceIdentity(db: SeedDatabase): Promise<SessionIdentity> {
  const rows = await db.$queryRaw<SessionIdentity[]>`
    SELECT current_database() AS "database", current_user AS "role",
      host(inet_server_addr()) AS "host", inet_server_port() AS "port",
      current_setting('server_version_num') AS "version", pg_backend_pid() AS "pid",
      to_char(backend_start AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "backend_start"
    FROM pg_catalog.pg_stat_activity WHERE pid = pg_backend_pid()`;
  const identity = rows.length === 1 ? rows[0] : undefined;
  if (!identity || identity.database !== validationDatabases.import ||
      identity.role !== validationRole || identity.host !== validationHost ||
      identity.port !== Number(validationPort) || identity.version !== '180004' ||
      typeof identity.pid !== 'number' || !Number.isSafeInteger(identity.pid) || identity.pid <= 0 ||
      typeof identity.backend_start !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(identity.backend_start)) {
    throw new SeedInputError('Identidade completa da sessao de sequences divergente ou ausente.');
  }
  return identity;
}

export async function synchronizeValidationSequences(db: SeedDatabase): Promise<void> {
  const initial = await readValidationSequenceIdentity(db);
  console.log(JSON.stringify({ operation: 'sequence_identity', ...initial }));
  const verifySession = async () => {
    const actual = await readValidationSequenceIdentity(db);
    if (actual.pid !== initial.pid || actual.backend_start !== initial.backend_start) {
      throw new SeedInputError('Sessao de sequences alterada; operacao interrompida.');
    }
  };
  assertSequenceIsolation();
  await verifySession();
  await synchronizeSequencesCore(db, verifySession);
}

export type ExpectedProductionSequenceIdentity = Readonly<{
  database: string; role: string; host: string; port: number;
}>;

async function readProductionSequenceIdentity(
  db: SeedDatabase,
  expected: ExpectedProductionSequenceIdentity,
): Promise<SessionIdentity> {
  const rows = await db.$queryRaw<SessionIdentity[]>`
    SELECT current_database() AS "database", current_user AS "role",
      host(inet_server_addr()) AS "host", inet_server_port() AS "port",
      current_setting('server_version_num') AS "version", pg_backend_pid() AS "pid",
      to_char(backend_start AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "backend_start"
    FROM pg_catalog.pg_stat_activity WHERE pid = pg_backend_pid()`;
  const identity = rows.length === 1 ? rows[0] : undefined;
  if (!identity || identity.database !== expected.database || identity.role !== expected.role ||
      identity.host !== expected.host || identity.port !== expected.port ||
      typeof identity.pid !== 'number' || !Number.isSafeInteger(identity.pid) || identity.pid <= 0 ||
      typeof identity.backend_start !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(identity.backend_start)) {
    throw new SeedInputError('Identidade completa da sessao de sequences de producao divergente ou ausente.');
  }
  return identity;
}

// Caminho supervisionado de producao (Supabase). Audita e bloqueia sessoes
// concorrentes cujo role nao seja um dos reservados ao provedor antes de
// qualquer alteracao, mas nunca declara exclusividade comprovada: a ausencia
// de sessoes inesperadas no momento da consulta nao garante que nenhuma
// aparecera durante a operacao (ver docs/supabase.md).
export async function synchronizeProductionSequences(
  db: SeedDatabase,
  expected: ExpectedProductionSequenceIdentity,
): Promise<void> {
  const initial = await readProductionSequenceIdentity(db, expected);
  console.log(JSON.stringify({ operation: 'sequence_identity_production', ...initial }));
  const verifySession = async () => {
    const actual = await readProductionSequenceIdentity(db, expected);
    if (actual.pid !== initial.pid || actual.backend_start !== initial.backend_start) {
      throw new SeedInputError('Sessao de sequences de producao alterada; operacao interrompida.');
    }
  };
  await verifySession();
  const sessions = await db.$queryRawUnsafe<ConcurrentSession[]>(
    'SELECT pid, usename, state FROM pg_catalog.pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()',
  );
  console.log(JSON.stringify({ operation: 'sequence_concurrent_sessions', sessions }));
  assertNoUnexpectedConcurrentSessions(sessions);
  await verifySession();
  await synchronizeSequencesCore(db, verifySession);
}

export async function synchronizeSequences(db: SeedDatabase): Promise<void> {
  if (process.env.APP_ENV === 'validation' || process.env.APP_ENV === 'production' || process.env.APP_ENV === 'staging') {
    throw new SeedInputError(`Sequences padrao nao autorizadas em ${process.env.APP_ENV}.`);
  }
  for (const [table, sequence] of Object.entries(SEQUENCE_TARGETS)) {
    await db.$executeRawUnsafe(`LOCK TABLE public."${table}" IN ACCESS EXCLUSIVE MODE`);
    const quoted = `"public"."${sequence}"`;
    const [identity] = await db.$queryRawUnsafe<{ authorized: boolean | null; next: bigint }[]>(
      `SELECT pg_get_serial_sequence('public."${table}"', 'id')::regclass = to_regclass($1) as authorized,
       greatest(coalesce(max(id), 0) + 1, 1)::bigint as next FROM public."${table}"`,
      quoted,
    );
    if (identity?.authorized !== true || identity.next > 2147483647n) {
      throw new Error(`Sequence invalida ou esgotada: ${table}.`);
    }
    // ALTER SEQUENCE RESTART is transactional, unlike setval.
    const [current] = await db.$queryRawUnsafe<{ last_value: bigint; is_called: boolean }[]>(
      `SELECT last_value::bigint,is_called FROM ${quoted}`,
    );
    if (!current) throw new Error(`Estado de sequence ausente: ${table}.`);
    const allocated = current.last_value + (current.is_called ? 1n : 0n);
    const next = allocated > identity.next ? allocated : identity.next;
    if (next > 2147483647n) throw new Error(`Sequence esgotada: ${table}.`);
    await db.$executeRawUnsafe(`ALTER SEQUENCE ${quoted} RESTART WITH ${next}`);
  }
}
