/** Ręczna decyzja o kandydacie „probable”. Czysta reguła: bez dostępu do bazy, więc testowalna offline. */

export type WebsiteDecisionAction = 'accept' | 'reject';

export interface WebsiteDecisionState {
  websiteStatus: string;
  website: string | null;
  domain: string | null;
}

export interface ProbableCandidate {
  url: string;
  domain: string;
}

export type WebsiteDecisionError = 'NOT_PROBABLE' | 'WEBSITE_ALREADY_SET' | 'DOMAIN_MISMATCH';

export type WebsiteDecision =
  | {
      ok: true;
      websiteStatus: 'confirmed' | 'not_found';
      setWebsite: { website: string; domain: string } | null;
      setDomain: string | null;
      auditAction: 'website_accepted_manually' | 'website_rejected_manually';
    }
  | { ok: false; code: WebsiteDecisionError };

/**
 * Akceptacja: tylko dla firmy ze statusem „probable”, bez istniejącej strony i bez innej domeny.
 * Odrzucenie: status not_found, bez zmiany pól firmy. Obie decyzje są jawnie oznaczone w audycie.
 */
export function decideWebsite(state: WebsiteDecisionState, candidate: ProbableCandidate, action: WebsiteDecisionAction): WebsiteDecision {
  if (state.websiteStatus !== 'probable') return { ok: false, code: 'NOT_PROBABLE' };

  if (action === 'reject') {
    return { ok: true, websiteStatus: 'not_found', setWebsite: null, setDomain: null, auditAction: 'website_rejected_manually' };
  }

  if (state.website !== null) return { ok: false, code: 'WEBSITE_ALREADY_SET' };
  if (state.domain !== null && state.domain !== candidate.domain) return { ok: false, code: 'DOMAIN_MISMATCH' };

  return {
    ok: true,
    websiteStatus: 'confirmed',
    setWebsite: { website: candidate.url, domain: candidate.domain },
    setDomain: state.domain === null ? candidate.domain : null,
    auditAction: 'website_accepted_manually',
  };
}
