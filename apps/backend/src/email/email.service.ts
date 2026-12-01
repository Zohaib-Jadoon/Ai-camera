import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';

export interface AlertEmailPayload {
  id?: string;
  alert_type?: string;
  severity?: string;
  message?: string | null;
  [key: string]: unknown;
}

/** Escapes HTML special characters to prevent injection inside email templates. */
export function escapeHtml(value: unknown): string {
  let str: string;
  if (value === null || value === undefined) {
    str = '';
  } else if (typeof value === 'string') {
    str = value;
  } else if (typeof value === 'number' || typeof value === 'boolean') {
    str = String(value);
  } else {
    str = JSON.stringify(value) ?? '';
  }
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);
  private readonly transporter: nodemailer.Transporter;
  private readonly from: string;

  constructor(private readonly config: ConfigService) {
    this.transporter = nodemailer.createTransport({
      host: this.config.get<string>('SMTP_HOST'),
      port: this.config.get<number>('SMTP_PORT', 587),
      auth: {
        user: this.config.get<string>('SMTP_USER'),
        pass: this.config.get<string>('SMTP_PASS'),
      },
    });
    this.from = this.config.get<string>('SMTP_FROM', 'no-reply@madad.ai');
  }

  async sendPasswordReset(email: string, token: string): Promise<void> {
    const webUrl = this.config.get<string>('WEB_URL', 'http://localhost:3000');
    const resetUrl = `${webUrl}/reset-password?token=${encodeURIComponent(token)}`;
    const safeHref = escapeHtml(resetUrl);

    await this.transporter.sendMail({
      from: this.from,
      to: email,
      subject: 'Password Reset Request',
      html: `<p>You requested a password reset. Click <a href="${safeHref}">here</a> to reset your password. This link expires in 24 hours.</p>`,
    });

    this.logger.log('Password reset email sent');
  }

  async sendAlertNotification(
    email: string,
    alertData: AlertEmailPayload,
  ): Promise<void> {
    const rawType = String(alertData?.alert_type ?? 'ALERT').replace(
      /[\r\n]+/g,
      ' ',
    );
    const safeType = escapeHtml(rawType);
    const safeSeverity = escapeHtml(alertData?.severity ?? 'MEDIUM');

    await this.transporter.sendMail({
      from: this.from,
      to: email,
      subject: `Alert: ${rawType}`,
      html: `<p>A new ${safeSeverity} alert has been triggered: ${safeType}</p>`,
    });

    this.logger.log('Alert notification email sent');
  }
}
