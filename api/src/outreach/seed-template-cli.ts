import { loadConfig } from '../config.js';
import { createPool } from '../db.js';
import { DEFAULT_TEMPLATE_CONTENT } from './template-content.js';
import { ACTOR_SEED, seedInitialTemplate, TemplateAlreadySeededError } from './template-store.js';

/**
 * Kontrolowany seed pierwszej wersji szablonu (wersja 1, od razu aktywna).
 * Uruchamiany ręcznie: `node dist/outreach/seed-template-cli.js`. Nie jest wywoływany przez API ani przy starcie.
 * Działa tylko, gdy historia szablonu jest pusta; drugie uruchomienie kończy się błędem bez zmian w bazie.
 */
async function main(): Promise<void> {
  const pool = createPool(loadConfig());
  try {
    const version = await seedInitialTemplate(pool, { content: DEFAULT_TEMPLATE_CONTENT, actor: ACTOR_SEED });
    console.log(`Zasiano wersję ${version.versionNo} (aktywna). Odcisk: ${version.templateHash}`);
  } catch (error) {
    if (error instanceof TemplateAlreadySeededError) {
      console.error(error.message);
      process.exitCode = 1;
      return;
    }
    throw error;
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
