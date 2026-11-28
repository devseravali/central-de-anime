import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MIGRATION_MANIFEST } from '../../config/migrationManifest';
import { captureMigrationSnapshot } from '../../config/migrationSnapshot';

const source = resolve('prisma', 'migrations');

describe('Snapshot de migrations historicas', () => {
  it('captura as 13 migrations na ordem aprovada e preserva os bytes originais', () => {
    const snapshot = captureMigrationSnapshot(source);
    expect(snapshot.migrations.map(migration => migration.name)).toEqual(Object.keys(MIGRATION_MANIFEST).sort());
    expect(snapshot.migrations).toHaveLength(13);
    for (const migration of snapshot.migrations) {
      const original = readFileSync(join(source, migration.name, 'migration.sql'));
      expect(snapshot.readMigration(migration.name)).toEqual(original);
      expect(migration.sha256).toBe(createHash('sha256').update(original).digest('hex'));
      expect(migration.canonicalSha256).toBe(MIGRATION_MANIFEST[migration.name]);
    }
    const name = snapshot.migrations[0].name;
    const changed = snapshot.readMigration(name);
    changed.fill(0);
    expect(snapshot.readMigration(name)).toEqual(readFileSync(join(source, name, 'migration.sql')));
    const lock = snapshot.readLock();
    lock.fill(0);
    expect(snapshot.readLock()).toEqual(readFileSync(join(source, 'migration_lock.toml')));
    expect(() => snapshot.readMigration('outra')).toThrow('ausente do snapshot');
  });

  it('retém o snapshot se os arquivos de origem mudarem depois da captura', () => {
    const directory = mkdtempSync(join(tmpdir(), 'migration-snapshot-'));
    try {
      const root = join(directory, 'migrations');
      cpSync(source, root, { recursive: true });
      const snapshot = captureMigrationSnapshot(root);
      const name = snapshot.migrations[0].name;
      const original = snapshot.readMigration(name);
      writeFileSync(join(root, name, 'migration.sql'), '-- alterado');
      expect(snapshot.readMigration(name)).toEqual(original);
      expect(() => captureMigrationSnapshot(root)).toThrow('Checksum divergente');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('rejeita arquivo inesperado ou lock de provedor divergente', () => {
    const directory = mkdtempSync(join(tmpdir(), 'migration-snapshot-'));
    try {
      const root = join(directory, 'migrations');
      cpSync(source, root, { recursive: true });
      writeFileSync(join(root, 'extra.sql'), '-- inesperado');
      expect(() => captureMigrationSnapshot(root)).toThrow('Lista de migrations diverge');
      rmSync(join(root, 'extra.sql'));
      writeFileSync(join(root, 'migration_lock.toml'), 'provider = "sqlite"\n');
      expect(() => captureMigrationSnapshot(root)).toThrow('Provedor do lock');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
