import type pg from 'pg';

/**
 * Wykrywanie kandydatów na duplikaty. Tylko zapis kandydata; nic nie jest scalane ani usuwane.
 * Para jest unikalna dla reguły (UNIQUE company_low, company_high, rule), więc ponowne wykrycie nie tworzy duplikatu wpisu.
 * Zwraca liczbę nowo utworzonych kandydatów.
 */
export async function detectDuplicates(
  client: pg.PoolClient,
  companyId: string,
  email: string | null,
  sharedDomain: string | null,
  nameNorm: string,
  postcodeOutward: string | null,
): Promise<number> {
  let created = 0;
  const rules: Array<{ rule: string; confidence: string; sql: string; params: unknown[] }> = [
    {
      rule: 'email_exact',
      confidence: 'strong',
      sql: `SELECT id FROM companies WHERE id <> $1 AND $2::text IS NOT NULL AND email = $2`,
      params: [companyId, email],
    },
    {
      rule: 'domain_shared',
      confidence: 'weak',
      sql: `SELECT id FROM companies WHERE id <> $1 AND $2::text IS NOT NULL AND domain = $2`,
      params: [companyId, sharedDomain],
    },
    {
      rule: 'name_postcode',
      confidence: 'medium',
      sql: `SELECT id FROM companies WHERE id <> $1 AND $2::text <> '' AND name_norm = $2 AND $3::text IS NOT NULL AND postcode_outward = $3`,
      params: [companyId, nameNorm, postcodeOutward],
    },
  ];
  for (const { rule, confidence, sql, params } of rules) {
    const matches = await client.query<{ id: string }>(sql, params);
    for (const match of matches.rows) {
      const inserted = await client.query(
        `INSERT INTO duplicate_candidates (company_low, company_high, rule, confidence)
         VALUES (LEAST($1::uuid, $2::uuid), GREATEST($1::uuid, $2::uuid), $3, $4)
         ON CONFLICT (company_low, company_high, rule) DO NOTHING`,
        [companyId, match.id, rule, confidence],
      );
      created += inserted.rowCount ?? 0;
    }
  }
  return created;
}
