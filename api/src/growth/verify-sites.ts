import type pg from 'pg';
import type { PageFetcher } from '../enrichment/fetcher.js';
import { resolveSite } from './site-resolver.js';
import { upsertFinding } from './findings-store.js';
import { fetcherDeps } from './reevaluate.js';
import type { EvidenceCategory } from './evidence-scorer.js';

/**
 * Trwała weryfikacja stron firm LINKARO: sprawdza adres zapisany w `companies.website` (strona + podstrony kontakt/o nas/
 * prywatność, robots.txt, limit tempa) i zapisuje dowód w `candidate_site_findings` (company_id). BEZ Brave, BEZ zgadywania
 * innych domen, BEZ zmiany firmy (status, website, e-mail pozostają). Company 360 czyta ten dowód jako „weryfikację”.
 * Zapis: baza mala_test* albo produkcja po zgodzie właściciela (osobna flaga).
 */

export interface VerifyRow {
  company_id: string;
  name: string;
  website: string;
  category: EvidenceCategory | 'UNREACHABLE';
  score: number | null;
  hard_evidence: string[];
  stored: boolean;
}

export interface VerifyOptions {
  fetcher: PageFetcher;
  databaseName: string;
  apply: boolean;
  productionApproved?: boolean;
  limit: number;
  /** Ponowne sprawdzenie dowodów starszych niż N dni (domyślnie tylko firmy bez dowodu). */
  recheckDays?: number;
  hasDns?: (host: string) => Promise<boolean>;
}

export async function verifyCompanySites(pool: pg.Pool, options: VerifyOptions): Promise<{ rows: VerifyRow[]; counts: Record<string, number>; applied: boolean }> {
  if (options.apply && !options.productionApproved && !/^mala_test[a-z0-9_]*$/.test(options.databaseName)) {
    throw new Error(`Zapis dozwolony tylko na bazie mala_test* (bez zgody właściciela), nie na ${options.databaseName}`);
  }
  const recheck = options.recheckDays && options.recheckDays > 0 ? Math.floor(options.recheckDays) : null;
  const companies = (await pool.query<{ id: string; name: string; website: string; company_number: string | null; postcode: string | null; city: string | null }>(
    `SELECT c.id::text AS id, c.name, c.website, c.company_number, c.postcode, c.city
       FROM companies c
      WHERE c.website ~* '^https?://'
        AND NOT EXISTS (SELECT 1 FROM candidate_site_findings f WHERE f.company_id = c.id
                         AND ($2::int IS NULL OR f.last_checked_at > now() - make_interval(days => $2::int)))
      ORDER BY c.updated_at DESC
      LIMIT $1`,
    [Math.min(Math.max(options.limit, 1), 1000), recheck],
  )).rows;

  const deps = fetcherDeps(options.fetcher, options.hasDns);
  const rows: VerifyRow[] = [];
  for (const company of companies) {
    const result = await resolveSite(
      {
        company: { name: company.name, companyNumber: company.company_number, postcode: company.postcode, city: company.city, addressLine: null },
        subjectId: company.id,
        knownUrls: [company.website],
        allowPaidSearch: false,
        maxGuesses: 0,
      },
      { fetchPages: deps.fetchPages, hasDns: deps.hasDns },
    );
    const best = result.best;
    if (options.apply && best) await upsertFinding(pool, { companyId: company.id }, best);
    rows.push({
      company_id: company.id,
      name: company.name,
      website: company.website,
      category: best?.evidence.category ?? 'UNREACHABLE',
      score: best?.evidence.score ?? null,
      hard_evidence: best?.evidence.hardEvidence ?? [],
      stored: Boolean(options.apply && best),
    });
  }
  const counts: Record<string, number> = {};
  for (const row of rows) counts[row.category] = (counts[row.category] ?? 0) + 1;
  return { rows, counts, applied: options.apply };
}
