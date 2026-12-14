import { z } from 'zod';

/**
 * Edytowalna treść uniwersalnego szablonu e-maila (tylko tekst). Układ, stopka prawna, link wypisu
 * i link rejestracyjny są stałe i zarządzane przez system, więc nie da się ich usunąć z treści.
 * Treść e-maila jest po angielsku; interfejs panelu jest po polsku.
 */

export const COMPANY_NAME_PLACEHOLDER = '{{company_name}}';

export const TEMPLATE_LIMITS = {
  subject: 150,
  greeting: 200,
  intro: 1000,
  benefitsLead: 200,
  benefitItem: 200,
  benefitsMin: 1,
  benefitsMax: 8,
  closing: 500,
  ctaLabel: 60,
  signOff: 200,
} as const;

/** Frazy, których nie wolno użyć w e-mailu (brak gwarancji, cen, nieweryfikowalnych obietnic). */
export const BANNED_PHRASES = ['guarantee', 'guaranteed', '£', 'free', 'per month', 'risk-free', 'it\'s not'] as const;

export interface TemplateContent {
  subject: string;
  /** Musi zawierać dokładnie jeden znacznik {{company_name}}. */
  greeting: string;
  intro: string;
  benefitsLead: string;
  benefits: string[];
  closing: string;
  ctaLabel: string;
  /** Może zawierać znaki nowej linii (zamieniane na <br> w HTML). */
  signOff: string;
}

export const DEFAULT_SUBJECT = 'Get found by local customers on LINKARO';

export const DEFAULT_TEMPLATE_CONTENT: TemplateContent = {
  subject: DEFAULT_SUBJECT,
  greeting: `Hello ${COMPANY_NAME_PLACEHOLDER},`,
  intro:
    'LINKARO is a UK business directory. We help businesses across the United Kingdom present their services in one place, so people looking for a local provider can find them more easily.',
  benefitsLead: 'A LINKARO profile can help your business:',
  benefits: [
    'be listed where customers search for local services;',
    'show clearly what you do, where you work and how to contact you;',
    'give potential customers a way to enquire about your services.',
  ],
  closing: 'If you would like to see your business in the directory, you can register on our website.',
  ctaLabel: 'Register your business on LINKARO',
  signOff: 'Kind regards,\nThe LINKARO team',
};

/** Jedno przypomnienie po zaproszeniu bez odpowiedzi. Włączane osobno, po akceptacji treści w panelu. */
export const FOLLOWUP_TEMPLATE_CONTENT: TemplateContent = {
  subject: 'A short reminder about your LINKARO listing',
  greeting: `Hello ${COMPANY_NAME_PLACEHOLDER},`,
  intro:
    'We recently wrote to you about LINKARO, a UK business directory. We are sending one short reminder in case the message was missed. This is the only follow-up we will send.',
  benefitsLead: 'A LINKARO profile can help your business:',
  benefits: [
    'be listed where customers search for local services;',
    'show clearly what you do, where you work and how to contact you.',
  ],
  closing: 'If it is not for you, there is nothing you need to do.',
  ctaLabel: 'Register your business on LINKARO',
  signOff: 'Kind regards,\nThe LINKARO team',
};

const FORBIDDEN_MARKUP = /[<>]/;
const TEMPLATE_TOKEN = /\{\{|\}\}/;

export interface TemplateIssue {
  field: keyof TemplateContent | 'benefits';
  message: string;
}

export class TemplateContentError extends Error {
  constructor(readonly issues: TemplateIssue[]) {
    super(issues.map((issue) => `${issue.field}: ${issue.message}`).join('; '));
  }
}

function hasBannedPhrase(value: string): string | null {
  const lower = value.toLowerCase();
  return BANNED_PHRASES.find((phrase) => lower.includes(phrase.toLowerCase())) ?? null;
}

const tooLong = (max: number) => `za długie (maks. ${max} znaków)`;

function plainLineSchema(max: number) {
  return z
    .string()
    .trim()
    .min(1, 'pole jest wymagane')
    .max(max, tooLong(max))
    .refine((v) => !/[\r\n]/.test(v), 'nie może zawierać znaków nowej linii')
    .refine((v) => !FORBIDDEN_MARKUP.test(v), 'nie może zawierać znaków < lub >')
    .refine((v) => !TEMPLATE_TOKEN.test(v), 'nie może zawierać znaczników {{ }}')
    .refine((v) => hasBannedPhrase(v) === null, 'zawiera niedozwoloną frazę (np. gwarancja, cena, „free”)');
}

const greetingSchema = z
  .string()
  .trim()
  .min(1, 'pole jest wymagane')
  .max(TEMPLATE_LIMITS.greeting, tooLong(TEMPLATE_LIMITS.greeting))
  .refine((v) => !/[\r\n<>]/.test(v), 'nie może zawierać znaków nowej linii ani < >')
  .refine((v) => v.split(COMPANY_NAME_PLACEHOLDER).length === 2, `musi zawierać dokładnie jeden znacznik ${COMPANY_NAME_PLACEHOLDER}`)
  .refine((v) => v.replace(COMPANY_NAME_PLACEHOLDER, '').match(TEMPLATE_TOKEN) === null, 'zawiera nieznany znacznik {{ }}');

const signOffSchema = z
  .string()
  .trim()
  .min(1, 'pole jest wymagane')
  .max(TEMPLATE_LIMITS.signOff, tooLong(TEMPLATE_LIMITS.signOff))
  .refine((v) => !FORBIDDEN_MARKUP.test(v), 'nie może zawierać znaków < lub >')
  .refine((v) => !TEMPLATE_TOKEN.test(v), 'nie może zawierać znaczników {{ }}')
  .refine((v) => hasBannedPhrase(v) === null, 'zawiera niedozwoloną frazę');

export const templateContentSchema = z.object({
  subject: plainLineSchema(TEMPLATE_LIMITS.subject),
  greeting: greetingSchema,
  intro: plainLineSchema(TEMPLATE_LIMITS.intro),
  benefitsLead: plainLineSchema(TEMPLATE_LIMITS.benefitsLead),
  benefits: z
    .array(plainLineSchema(TEMPLATE_LIMITS.benefitItem))
    .min(TEMPLATE_LIMITS.benefitsMin, 'wymagany co najmniej jeden punkt')
    .max(TEMPLATE_LIMITS.benefitsMax, `dozwolone najwyżej ${TEMPLATE_LIMITS.benefitsMax} punkty`),
  closing: plainLineSchema(TEMPLATE_LIMITS.closing),
  ctaLabel: plainLineSchema(TEMPLATE_LIMITS.ctaLabel),
  signOff: signOffSchema,
});

/** Waliduje treść (np. z żądania API) i zwraca ją znormalizowaną. Rzuca TemplateContentError z listą problemów. */
export function parseTemplateContent(input: unknown): TemplateContent {
  const result = templateContentSchema.safeParse(input);
  if (result.success) return result.data;
  const issues: TemplateIssue[] = result.error.issues.map((issue) => ({
    field: (issue.path[0] === 'benefits' ? 'benefits' : String(issue.path[0] ?? 'subject')) as TemplateIssue['field'],
    message: issue.message,
  }));
  throw new TemplateContentError(issues);
}

/** Zamienia znacznik nazwy firmy. Wartość musi być już zwalidowana lub zescapowana przez wywołującego. */
export function fillGreeting(greeting: string, companyName: string): string {
  return greeting.replace(COMPANY_NAME_PLACEHOLDER, companyName);
}
