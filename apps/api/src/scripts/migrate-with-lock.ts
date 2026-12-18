import { Client } from 'pg';

import { getErrorMessage } from '../common/error-utils';
import { syncClickPipesPublication } from './clickpipes-publication.helpers';
import { readExtraCa } from './extra-ca';
import { runCommand, withMigrationLock } from './migrate-with-lock.helpers';

async function main(): Promise<void> {
  const connectionString = process.env.DATABASE_URL?.trim() ?? '';
  if (connectionString === '') throw new Error('DATABASE_URL is required');
  const ca = readExtraCa();
  const client = new Client(ca === undefined ? { connectionString } : { connectionString, ssl: { ca } });
  await client.connect();
  try {
    const log = (message: string): void => console.info(message);
    process.exitCode = await withMigrationLock(
      client,
      async () => {
        const exitCode = await runCommand(process.argv.slice(2));
        if (exitCode === 0) await syncClickPipesPublication(client, log);
        return exitCode;
      },
      { pollMs: 2_000, timeoutMs: 15 * 60 * 1_000, log },
    );
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  console.error(getErrorMessage(error));
  process.exitCode = 1;
});
