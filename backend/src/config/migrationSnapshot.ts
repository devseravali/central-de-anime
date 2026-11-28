import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { MIGRATION_MANIFEST } from './migrationManifest';

type MigrationInfo = Readonly<{ name: string; sha256: string; canonicalSha256: string }>;

export function captureMigrationSnapshot(directory: string): {
  migrations: readonly MigrationInfo[];
  readMigration: (name: string) => Buffer;
  readLock: () => Buffer;
} {
  if (!lstatSync(directory).isDirectory()) throw new Error('Diretorio de migrations invalido.');
  const entries = readdirSync(directory, { withFileTypes: true });
  const names = entries.filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
  if (JSON.stringify(names) !== JSON.stringify(Object.keys(MIGRATION_MANIFEST).sort()) ||
      entries.length !== names.length + 1 ||
      !entries.some(entry => entry.name === 'migration_lock.toml' && entry.isFile())) {
    throw new Error('Lista de migrations diverge do manifesto revisado.');
  }

  const lock = readFileSync(join(directory, 'migration_lock.toml'));
  if (!/^\s*provider\s*=\s*"postgresql"\s*$/m.test(lock.toString('utf8'))) {
    throw new Error('Provedor do lock de migrations divergente.');
  }
  const contents = new Map<string, Buffer>();
  const migrations = names.map(name => {
    const files = readdirSync(join(directory, name), { withFileTypes: true });
    if (files.length !== 1 || files[0].name !== 'migration.sql' || !files[0].isFile()) {
      throw new Error(`Arquivos inesperados na migration: ${name}.`);
    }
    const bytes = readFileSync(join(directory, name, 'migration.sql'));
    const canonicalSha256 = createHash('sha256')
      .update(bytes.toString('utf8').replace(/\r\n/g, '\n')).digest('hex');
    if (canonicalSha256 !== MIGRATION_MANIFEST[name]) throw new Error(`Checksum divergente: ${name}.`);
    contents.set(name, bytes);
    return Object.freeze({ name, sha256: createHash('sha256').update(bytes).digest('hex'), canonicalSha256 });
  });

  return Object.freeze({
    migrations: Object.freeze(migrations),
    readMigration(name: string) {
      const bytes = contents.get(name);
      if (!bytes) throw new Error('Migration ausente do snapshot.');
      return Buffer.from(bytes);
    },
    readLock: () => Buffer.from(lock),
  });
}
