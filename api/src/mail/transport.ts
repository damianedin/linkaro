import nodemailer, { type Transporter } from 'nodemailer';
import type { MailConfig } from './config.js';

/**
 * Tworzy transport SMTP. Sam obiekt nie łączy się z serwerem; połączenie następuje dopiero przy
 * verify() lub sendMail(). Wywołania verify() są celowo poza tym modułem (osobna zgoda).
 */
export function createSmtpTransport(config: MailConfig, password: string): Transporter {
  return nodemailer.createTransport({
    host: config.smtpHost,
    port: config.smtpPort,
    secure: config.smtpMode === 'implicit_tls',
    requireTLS: config.smtpMode === 'starttls',
    auth: { user: config.smtpUser, pass: password },
    tls: { minVersion: 'TLSv1.2', servername: config.smtpHost },
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
  });
}
