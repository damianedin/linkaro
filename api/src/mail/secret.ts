import { readFileSync } from 'node:fs';
import { SECRETS_ROOT } from './config.js';

export class SmtpSecretError extends Error {}

type FileReader = (path: string) => string;

/**
 * Odczytuje hasło SMTP z pliku Docker secret. Komunikaty błędów nigdy nie zawierają treści pliku.
 * Ścieżka musi leżeć w /run/secrets/ (sprawdzone ponownie tutaj, nie tylko w konfiguracji).
 */
export function readSmtpPassword(passwordFile: string, read: FileReader = (p) => readFileSync(p, 'utf8')): string {
  if (!passwordFile.startsWith(SECRETS_ROOT) || passwordFile.includes('..')) {
    throw new SmtpSecretError('Ścieżka secretu SMTP poza /run/secrets/');
  }
  let raw: string;
  try {
    raw = read(passwordFile);
  } catch {
    throw new SmtpSecretError('Nie można odczytać secretu SMTP');
  }
  const value = raw.trim();
  if (value === '') throw new SmtpSecretError('Secret SMTP jest pusty');
  return value;
}
