/**
 * Do kogo może pisać automat (AUTO MODE i przypomnienia): tylko do spółek (Ltd, Limited, LLP, PLC, CIC
 * albo firma z numerem Companies House) z adresem we własnej domenie. Jednoosobowe działalności i skrzynki
 * u darmowych dostawców mogą należeć do osoby prywatnej (PECR), więc zostają tylko do wysyłki ręcznej.
 */
const COMPANY_SUFFIX = String.raw`(ltd|limited|llp|plc|cic|c\.i\.c)\.?\s*$`;

const FREE_MAIL = [
  'gmail', 'googlemail', 'outlook', 'hotmail', 'live', 'msn', 'yahoo', 'ymail', 'icloud', 'me', 'mac', 'aol',
  'btinternet', 'btopenworld', 'sky', 'talktalk', 'virginmedia', 'ntlworld', 'blueyonder', 'tiscali',
  'protonmail', 'proton', 'gmx', 'mail',
] as const;

const FREE_MAIL_DOMAIN = String.raw`@(${FREE_MAIL.join('|')})\.(com|net|org|me|co\.uk|uk)$`;
const FREE_MAIL_REGEX = new RegExp(FREE_MAIL_DOMAIN, 'i');
const SUFFIX_REGEX = new RegExp(String.raw`(?:^|[^a-z0-9])${COMPANY_SUFFIX}`, 'i');

export interface AudienceFacts {
  name: string;
  email: string | null;
  companyNumber: string | null;
}

export type AudienceBlocker = 'not_a_company' | 'private_mailbox';

export const AUDIENCE_LABEL: Record<AudienceBlocker, string> = {
  not_a_company: 'nie jest spółką (Ltd, LLP, PLC, CIC)',
  private_mailbox: 'adres u darmowego dostawcy (może być prywatny)',
};

/** Ten sam wzorzec co w SQL: rozjazd obu reguł zatrzymałby kolejkę AUTO MODE na jednej firmie. */
export function isPrivateMailbox(email: string): boolean {
  return FREE_MAIL_REGEX.test(email);
}

export function audienceBlockers(facts: AudienceFacts): AudienceBlocker[] {
  const blockers: AudienceBlocker[] = [];
  if (!facts.companyNumber && !SUFFIX_REGEX.test(facts.name)) blockers.push('not_a_company');
  if (facts.email && isPrivateMailbox(facts.email)) blockers.push('private_mailbox');
  return blockers;
}

/** Ta sama reguła jako warunek SQL (stałe z tego pliku, bez danych użytkownika). */
export function audienceSql(alias: string): string {
  return `(nullif(${alias}.company_number, '') IS NOT NULL OR ${alias}.name ~* '(^|[^a-z0-9])${COMPANY_SUFFIX}')
   AND ${alias}.email IS NOT NULL
   AND ${alias}.email !~* '${FREE_MAIL_DOMAIN}'`;
}
