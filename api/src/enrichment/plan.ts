import type { EmailKind } from './email-extract.js';

/** Stan kontaktowy firmy przed wzbogacaniem (kolumny companies). */
export interface CompanyContactState {
  website: string | null;
  domain: string | null;
  email: string | null;
}

export interface SiteFinding {
  url: string;
  domain: string;
  level: 'confirmed' | 'probable';
}

export interface EmailFinding {
  email: string;
  kind: EmailKind;
  sourcePageUrl: string;
  mxStatus: 'ok' | 'missing' | 'unknown';
}

export interface ContactConflict {
  field: 'website' | 'email' | 'domain';
  existing: string;
  incoming: string;
  sourceUrl: string;
}

export interface ContactPlan {
  websiteStatus: 'confirmed' | 'probable' | 'not_found' | 'conflict';
  setWebsite: { website: string; domain: string } | null;
  setDomain: string | null;
  setEmail: { email: string; sourcePageUrl: string } | null;
  conflicts: ContactConflict[];
}

/**
 * Czysta reguła: wypełnia tylko puste pola i zgłasza konflikty zamiast nadpisywać.
 * Adres do ustawienia w companies.email wybiera się spośród adresów z sprawną domeną pocztową (MX),
 * ogólne przed imiennymi. Imienne adresy nigdy nie są ustawiane automatycznie, jeśli istnieje ogólny.
 */
export function planCompanyUpdate(
  state: CompanyContactState,
  site: SiteFinding | null,
  emails: EmailFinding[],
): ContactPlan {
  // Dopasowanie „probable” (nazwa + kod pocztowy, bez numeru rejestrowego) nie identyfikuje spółki.
  // Strona zostaje tylko w kolejce ręcznej weryfikacji: bez zapisu WWW, domeny i e-maili.
  if (site?.level === 'probable') {
    return { websiteStatus: 'probable', setWebsite: null, setDomain: null, setEmail: null, conflicts: [] };
  }

  const conflicts: ContactConflict[] = [];
  const siteUrl = site?.url ?? '';
  let websiteStatus: ContactPlan['websiteStatus'] = site ? site.level : 'not_found';
  let setWebsite: ContactPlan['setWebsite'] = null;
  let setDomain: string | null = null;

  if (site) {
    if (state.domain !== null && state.domain !== site.domain) {
      conflicts.push({ field: 'domain', existing: state.domain, incoming: site.domain, sourceUrl: siteUrl });
      websiteStatus = 'conflict';
    } else if (state.website === null) {
      setWebsite = { website: site.url, domain: site.domain };
    } else if (state.domain === null) {
      setDomain = site.domain;
    }
  }

  const deliverable = emails.filter((e) => e.mxStatus !== 'missing');
  const best = [...deliverable].sort((a, b) => rank(a) - rank(b))[0] ?? null;

  let setEmail: ContactPlan['setEmail'] = null;
  if (best) {
    if (state.email === null) {
      setEmail = { email: best.email, sourcePageUrl: best.sourcePageUrl };
    } else if (state.email.toLowerCase() !== best.email) {
      conflicts.push({ field: 'email', existing: state.email, incoming: best.email, sourceUrl: best.sourcePageUrl });
    }
  }

  return { websiteStatus, setWebsite, setDomain, setEmail, conflicts };
}

function rank(entry: EmailFinding): number {
  const kindRank = entry.kind === 'general' ? 0 : 2;
  const mxRank = entry.mxStatus === 'ok' ? 0 : 1;
  return kindRank + mxRank;
}
