import { resolve } from 'node:path';
import { captureMigrationSnapshot } from '../../src/config/migrationSnapshot';

try {
  const directory = resolve(import.meta.dirname, '..', '..', 'prisma', 'migrations');
  const snapshot = captureMigrationSnapshot(directory);
  console.log(JSON.stringify({ result: 'concluida', migrations: snapshot.migrations.map(item => item.name), remoteState: 'nao verificado', schemaReplay: 'nao executado' }));
} catch (error) {
  console.error(JSON.stringify({ result: 'falhou', message: error instanceof Error ? error.message : 'Falha ao verificar migrations.' }));
  process.exitCode = 1;
}
