import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';
import { EmailService, escapeHtml } from './email.service';

jest.mock('nodemailer', () => ({
  createTransport: jest.fn(),
}));

interface MockSentMail {
  html: string;
  subject: string;
}

describe('EmailService HTML escaping', () => {
  let sendMail: jest.Mock<Promise<{ messageId: string }>, [MockSentMail]>;
  let service: EmailService;

  beforeEach(() => {
    sendMail = jest
      .fn<Promise<{ messageId: string }>, [MockSentMail]>()
      .mockResolvedValue({ messageId: 'msg-1' });
    (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail });
    service = new EmailService(
      new ConfigService({
        SMTP_HOST: 'smtp.example.invalid',
        SMTP_PORT: 587,
        WEB_URL: 'https://app.example.com',
      }),
    );
  });

  it('escapes &, <, >, ", and single quotes cleanly', () => {
    expect(escapeHtml(`&<>"'`)).toBe('&amp;&lt;&gt;&quot;&#39;');
  });

  it('escapes XSS/HTML injection payloads in alert notification emails', async () => {
    await service.sendAlertNotification('sec@example.com', {
      alert_type: `<script>alert("xss")</script>'&`,
      severity: `HIGH"><img src=x onerror=alert(1)>`,
    });

    expect(sendMail).toHaveBeenCalledTimes(1);
    const mail = sendMail.mock.calls[0][0];
    expect(mail.html).not.toContain('<script>');
    expect(mail.html).not.toContain('<img');
    expect(mail.html).toContain(
      '&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;&#39;&amp;',
    );
    expect(mail.html).toContain(
      'HIGH&quot;&gt;&lt;img src=x onerror=alert(1)&gt;',
    );
  });

  it('encodes and escapes reset tokens in password reset email links', async () => {
    await service.sendPasswordReset(
      'user@example.com',
      `tok"'><script>alert(1)</script>`,
    );

    const mail = sendMail.mock.calls[0][0];
    expect(mail.html).not.toContain('<script>');
    expect(mail.html).toContain(
      'href="https://app.example.com/reset-password?token=tok%22&#39;%3E%3Cscript%3Ealert(1)%3C%2Fscript%3E"',
    );
  });
});
