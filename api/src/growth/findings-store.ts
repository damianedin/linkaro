import type pg from 'pg';
import type { ResolvedFinding } from './site-resolver.js';

/**
 * Growth v2: zapis sprawdzonych stron (tabela candidate_site_findings, migracja 018).
 * Zapis NIE zmienia statusu kandydata ani firmy – to wyłącznie pamięć dowodów (adres strony już nie ginie).
 * Dowody zawierają tylko sygnały i punkty, bez treści stron.
 */

export interface FindingOwner {
  candidateId?: string | null;
  companyId?: string | null;
}

const clampScore = (score: number) => Math.max(-100, Math.min(200, Math.round(score)));

export async function upsertFinding(db: pg.Pool | pg.PoolClient, owner: FindingOwner, finding: ResolvedFinding): Promise<void> {
  if (!owner.candidateId && !owner.companyId) throw new Error('Zapis dowodu wymaga kandydata lub firmy');
  const evidence = {
    signals: finding.evidence.signals,
    hard: finding.evidence.hardEvidence,
    blockers: finding.evidence.blockers,
    reject_reason: finding.evidence.rejectReason,
    name: finding.evidence.nameEvidence,
    // Koszt i czas sprawdzenia źródła (P4): ile płatnych zapytań kosztował ten adres i kiedy go oceniono.
    cost_units: finding.costUnits ?? 0,
    checked_at: finding.checkedAt ?? null,
  };
  const conflictTarget = owner.candidateId ? '(candidate_id, domain) WHERE candidate_id IS NOT NULL' : '(company_id, domain) WHERE company_id IS NOT NULL';
  await db.query(
    `INSERT INTO candidate_site_findings (candidate_id, company_id, url, domain, source, level, score, evidence, scorer_version)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT ${conflictTarget}
     DO UPDATE SET url = EXCLUDED.url, source = EXCLUDED.source, level = EXCLUDED.level, score = EXCLUDED.score,
                   evidence = EXCLUDED.evidence, scorer_version = EXCLUDED.scorer_version, last_checked_at = now()
       -- Wpis ręczny (decyzja człowieka) nigdy nie jest nadpisywany automatyczną oceną.
       WHERE candidate_site_findings.source <> 'manual' OR EXCLUDED.source = 'manual'`,
    [
      owner.candidateId ?? null,
      owner.candidateId ? null : owner.companyId ?? null,
      finding.url,
      finding.domain.toLowerCase(),
      finding.source,
      finding.evidence.category.toLowerCase(),
      clampScore(finding.evidence.score),
      JSON.stringify(evidence),
      finding.evidence.version,
    ],
  );
}

export interface StoredFinding {
  url: string;
  domain: string;
  source: string;
  level: string;
  score: number;
}

/** Znane adresy kandydata: zapisane dowody (bez odrzuconych) i źródła e-maili z kolejki przeglądu. */
export async function knownUrlsForCandidate(db: pg.Pool | pg.PoolClient, candidateId: string, opts: { findings: boolean }): Promise<string[]> {
  const urls: string[] = [];
  if (opts.findings) {
    const rows = await db.query<{ url: string }>(
      `SELECT url FROM candidate_site_findings WHERE candidate_id = $1 AND level <> 'reject' ORDER BY score DESC`,
      [candidateId],
    );
    urls.push(...rows.rows.map((row) => row.url));
  }
  const review = await db.query<{ source_url: string }>(
    `SELECT source_url FROM email_review WHERE candidate_id = $1 AND source_url IS NOT NULL ORDER BY created_at`,
    [candidateId],
  );
  urls.push(...review.rows.map((row) => row.source_url));
  return [...new Set(urls)];
}
