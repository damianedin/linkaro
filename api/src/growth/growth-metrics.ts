import type pg from 'pg';

/**
 * Growth v2 / P9: dane do panelu kontrolnego (backend; bez UI). Wyłącznie odczyt w transakcji READ ONLY.
 * Tabele v2 mogą nie istnieć (wdrożenie etapami) – wtedy sekcja zwraca null zamiast błędu.
 * Koszt Brave pochodzi z księgi zapytań (search_usage), nie z sumy findingów (jedno zapytanie daje wiele adresów).
 */

export interface GrowthMetrics {
  generatedAt: string;
  companies: { total: number; byWebsiteStatus: Record<string, number>; byPresence: Record<string, number> };
  candidates: { total: number; byStatus: Record<string, number>; bySource: Record<string, number>; byPrefilter: Record<string, number> };
  findings: { byLevel: Record<string, number>; bySource: Record<string, number> } | null;
  sourceEffectiveness: Record<string, { findings: number; candidates: number; confirmed: number; probable: number; hitRate: number }> | null;
  bestLevelByCandidate: Record<string, number> | null;
  brave: { month: string; units: number; byOutcome: Record<string, number> } | null;
  identity: { identities: number; pendingProposals: number } | null;
  pipelineErrors: { candidatesWithError: number; enrichmentErrors: number };
}

type Db = pg.PoolClient;

async function grouped(db: Db, sql: string, params: unknown[] = []): Promise<Record<string, number>> {
  const rows = (await db.query<{ k: string | null; n: string }>(sql, params)).rows;
  return Object.fromEntries(rows.map((row) => [row.k ?? 'null', Number(row.n)]));
}

async function tableExists(db: Db, name: string): Promise<boolean> {
  return (await db.query<{ ok: boolean }>('SELECT to_regclass($1) IS NOT NULL AS ok', [`public.${name}`])).rows[0]?.ok === true;
}

async function columnExists(db: Db, table: string, column: string): Promise<boolean> {
  return (await db.query<{ ok: boolean }>(
    'SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = $1 AND column_name = $2) AS ok',
    [table, column],
  )).rows[0]?.ok === true;
}

const sum = (record: Record<string, number>) => Object.values(record).reduce((a, b) => a + b, 0);

export async function collectGrowthMetrics(pool: pg.Pool, now: Date = new Date()): Promise<GrowthMetrics> {
  const db = await pool.connect();
  try {
    await db.query('BEGIN READ ONLY');
    const byWebsiteStatus = await grouped(db, 'SELECT website_status AS k, count(*) AS n FROM companies GROUP BY 1');
    const byPresence = (await columnExists(db, 'companies', 'presence_class'))
      ? await grouped(db, 'SELECT presence_class AS k, count(*) AS n FROM companies GROUP BY 1')
      : {};
    const byStatus = await grouped(db, 'SELECT status AS k, count(*) AS n FROM discovery_candidates GROUP BY 1');
    const bySource = await grouped(db, 'SELECT source_code AS k, count(*) AS n FROM discovery_candidates GROUP BY 1');
    const byPrefilter = (await columnExists(db, 'discovery_candidates', 'prefilter_status'))
      ? await grouped(db, 'SELECT prefilter_status AS k, count(*) AS n FROM discovery_candidates GROUP BY 1')
      : {};

    const findings = (await tableExists(db, 'candidate_site_findings'))
      ? {
          byLevel: await grouped(db, 'SELECT level AS k, count(*) AS n FROM candidate_site_findings GROUP BY 1'),
          bySource: await grouped(db, 'SELECT source AS k, count(*) AS n FROM candidate_site_findings GROUP BY 1'),
        }
      : null;

    // Skuteczność źródeł: ile adresów dało każde źródło i jaki odsetek to CONFIRMED/PROBABLE.
    const sourceEffectiveness = findings
      ? Object.fromEntries((await db.query<{ source: string; total: string; confirmed: string; probable: string; candidates: string }>(
          `SELECT source, count(*) AS total,
                  count(*) FILTER (WHERE level = 'confirmed') AS confirmed,
                  count(*) FILTER (WHERE level = 'probable') AS probable,
                  count(DISTINCT candidate_id) AS candidates
             FROM candidate_site_findings GROUP BY source`,
        )).rows.map((row) => [row.source, {
          findings: Number(row.total), candidates: Number(row.candidates), confirmed: Number(row.confirmed), probable: Number(row.probable),
          hitRate: Number(row.total) ? Math.round(((Number(row.confirmed) + Number(row.probable)) / Number(row.total)) * 1000) / 1000 : 0,
        }]))
      : null;
    // Najlepsza klasa dowodu na kandydata (CONFIRMED > PROBABLE > REVIEW > REJECT; brak findingów = none).
    const bestLevelByCandidate = findings
      ? await grouped(db, `SELECT coalesce(upper(best), 'NONE') AS k, count(*) AS n FROM (
            SELECT c.id, (SELECT f.level FROM candidate_site_findings f WHERE f.candidate_id = c.id
                          ORDER BY array_position(ARRAY['confirmed','probable','review','reject'], f.level) LIMIT 1) AS best
              FROM discovery_candidates c) t GROUP BY 1`)
      : null;

    const month = now.toISOString().slice(0, 7);
    const brave = (await tableExists(db, 'search_usage'))
      ? {
          month,
          units: Number((await db.query<{ n: string }>(
            `SELECT coalesce(sum(units), 0) AS n FROM search_usage WHERE provider = 'brave' AND usage_month = $1`, [month],
          )).rows[0]!.n),
          byOutcome: await grouped(db, `SELECT outcome AS k, count(*) AS n FROM search_usage WHERE provider = 'brave' AND usage_month = $1 GROUP BY 1`, [month]),
        }
      : null;

    const identity = (await tableExists(db, 'company_identities'))
      ? {
          identities: Number((await db.query<{ n: string }>('SELECT count(*) AS n FROM company_identities')).rows[0]!.n),
          pendingProposals: Number((await db.query<{ n: string }>(`SELECT count(*) AS n FROM identity_merge_proposals WHERE status = 'pending'`)).rows[0]!.n),
        }
      : null;

    const errors = (await db.query<{ c: string; e: string }>(
      `SELECT (SELECT count(*) FROM discovery_candidates WHERE last_error IS NOT NULL) AS c,
              (SELECT count(*) FROM companies WHERE enrichment_last_error IS NOT NULL) AS e`,
    )).rows[0]!;
    await db.query('ROLLBACK');

    return {
      generatedAt: now.toISOString(),
      companies: { total: sum(byWebsiteStatus), byWebsiteStatus, byPresence },
      candidates: { total: sum(byStatus), byStatus, bySource, byPrefilter },
      findings,
      sourceEffectiveness,
      bestLevelByCandidate,
      brave,
      identity,
      pipelineErrors: { candidatesWithError: Number(errors.c), enrichmentErrors: Number(errors.e) },
    };
  } catch (error) {
    await db.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    db.release();
  }
}
