/**
 * Konfiguracja wysyłki LINKARO. Ta część NIE łączy się z SMTP i niczego nie wysyła.
 * Hasło nigdy nie trafia do konfiguracji: jest tylko ścieżką do pliku Docker secret (/run/secrets/...).
 */

export const MAIL_FROM_NAME = 'LINKARO';
export const MAIL_FROM_ADDRESS = 'info@linkaro.co.uk';
export const MAIL_REPLY_TO = 'info@linkaro.co.uk';
export const SMTP_ALLOWED_HOSTS = ['smtp.ionos.co.uk'] as const;
export const SECRETS_ROOT = '/run/secrets/';

export type SmtpMode = 'starttls' | 'implicit_tls';

export interface MailConfig {
  fromName: string;
  fromAddress: string;
  replyTo: string;
  smtpHost: string;
  smtpPort: 587 | 465;
  smtpMode: SmtpMode;
  smtpUser: string;
  /** Ścieżka do pliku z hasłem (Docker secret). Sam plik nie jest czytany przez ten moduł. */
  passwordFile: string;
  /** LEGAL_RULES_APPROVED: dopóki false, wysyłka jest zablokowana. */
  legalRulesApproved: boolean;
}

export class MailConfigError extends Error {}

type Env = Record<string, string | undefined>;

function required(env: Env, key: string): string {
  const value = env[key]?.trim();
  if (!value) throw new MailConfigError(`${key}: brak wartości`);
  return value;
}

export function loadMailConfig(env: Env): MailConfig {
  const fromAddress = env.MAIL_FROM_ADDRESS?.trim() || MAIL_FROM_ADDRESS;
  const replyTo = env.MAIL_REPLY_TO?.trim() || MAIL_REPLY_TO;
  if (fromAddress !== MAIL_FROM_ADDRESS) {
    throw new MailConfigError('MAIL_FROM_ADDRESS musi być dokładnie info@linkaro.co.uk');
  }
  if (replyTo !== MAIL_REPLY_TO) {
    throw new MailConfigError('MAIL_REPLY_TO musi być dokładnie info@linkaro.co.uk');
  }

  const smtpHost = required(env, 'SMTP_HOST');
  if (!(SMTP_ALLOWED_HOSTS as readonly string[]).includes(smtpHost)) {
    throw new MailConfigError(`SMTP_HOST niedozwolony: ${smtpHost}`);
  }

  const port = Number(env.SMTP_PORT ?? '587');
  if (port !== 587 && port !== 465) throw new MailConfigError('SMTP_PORT: dozwolone 587 (STARTTLS) lub 465 (TLS)');
  const smtpMode: SmtpMode = port === 587 ? 'starttls' : 'implicit_tls';

  const smtpUser = env.SMTP_USER?.trim() || MAIL_FROM_ADDRESS;
  if (smtpUser !== MAIL_FROM_ADDRESS) throw new MailConfigError('SMTP_USER musi być info@linkaro.co.uk');

  const passwordFile = required(env, 'SMTP_PASSWORD_FILE');
  if (!passwordFile.startsWith(SECRETS_ROOT) || passwordFile.includes('..')) {
    throw new MailConfigError('SMTP_PASSWORD_FILE musi wskazywać plik w /run/secrets/');
  }

  return {
    fromName: MAIL_FROM_NAME,
    fromAddress,
    replyTo,
    smtpHost,
    smtpPort: port,
    smtpMode,
    smtpUser,
    passwordFile,
    legalRulesApproved: env.LEGAL_RULES_APPROVED === 'true',
  };
}

/** Jedyna brama przed wysyłką: wymaga zatwierdzenia prawnego. Ręczna akceptacja każdej wiadomości jest osobnym krokiem. */
export function assertSendingAllowed(config: MailConfig): void {
  if (!config.legalRulesApproved) {
    throw new MailConfigError('Wysyłka zablokowana: LEGAL_RULES_APPROVED=false');
  }
}
