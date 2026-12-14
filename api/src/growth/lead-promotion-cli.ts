import { readFileSync } from 'node:fs';
import pg from 'pg';
import { promotionBundleSchema } from './promotion-data.js';
import { planLeadPromotion, promoteLead } from './lead-promotion.js';

/**
 * GROWTH_DATABASE_URL=… node dist/growth/lead-promotion-cli.js <id>... [--data=plik|-]                 # dry-run (READ ONLY)
 * GROWTH_DATABASE_URL=… node dist/growth/lead-promotion-cli.js  <id> --apply --by=Imię --data=plik|-    # jeden lead naraz; pakiet z Tidyrow (promotion-bundle) jest wymagany
 */
async function main(): Promise<void> {
  const url = process.env.GROWTH_DATABASE_URL;
  if (!url) throw new Error('Wymagane GROWTH_DATABASE_URL');
  const ids = process.argv.slice(2).filter((a) => /^\d+$/.test(a)).map(Number);
  const apply = process.argv.includes('--apply');
  const by = process.argv.find((a) => a.startsWith('--by='))?.slice(5) ?? '';
  if (ids.length === 0) throw new Error('Podaj numery leadów');
  if (apply && ids.length !== 1) throw new Error('--apply działa na jednym leadzie naraz');
  const source = process.argv.find((a) => a.startsWith('--data='))?.slice(7);
  if (apply && !source) throw new Error('--apply wymaga --data=plik|- (ręczne dane z Tidyrow; może być bez pól)');
  const bundle = source ? promotionBundleSchema.parse(JSON.parse(readFileSync(source === '-' ? 0 : source, 'utf8'))) : null;
  const pool = new pg.Pool({ connectionString: url, max: 2 });
  try {
    const plans = [];
    if (apply) plans.push(await promoteLead(pool, ids[0]!, by, bundle!));
    else {
      const client = await pool.connect();
      try {
        await client.query('BEGIN READ ONLY');
        for (const id of ids) plans.push(await planLeadPromotion(client, id, bundle?.lead_id === id ? bundle : null));
        await client.query('ROLLBACK');
      } finally {
        client.release();
      }
    }
    process.stdout.write(`${JSON.stringify(plans, null, 2)}\n`);
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
