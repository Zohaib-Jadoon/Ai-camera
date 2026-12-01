import { ConfigService } from '@nestjs/config';
import * as net from 'net';
import { EmailService } from './email.service';

interface CapturedMail {
  envelopeFrom: string;
  envelopeTo: string[];
  rawData: string;
}

/**
 * Starts a minimal RFC-5321 loopback SMTP server over TCP to verify the real
 * unmocked nodemailer v10 transport without external network dependencies.
 */
async function startLoopbackSmtpServer(): Promise<{
  port: number;
  messages: CapturedMail[];
  close: () => Promise<void>;
}> {
  const messages: CapturedMail[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {
      // Ignore client resets after teardown in local loopback test.
    });
    socket.on('close', () => sockets.delete(socket));
    socket.setEncoding('utf8');
    let buffer = '';
    let readingData = false;
    let dataLines: string[] = [];
    let envelopeFrom = '';
    let envelopeTo: string[] = [];

    socket.write('220 localhost ESMTP loopback ready\r\n');

    socket.on('data', (chunk: string) => {
      buffer += chunk;
      while (true) {
        const idx = buffer.indexOf('\r\n');
        if (idx === -1) break;
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);

        if (readingData) {
          if (line === '.') {
            readingData = false;
            messages.push({
              envelopeFrom,
              envelopeTo: [...envelopeTo],
              rawData: dataLines.join('\r\n'),
            });
            dataLines = [];
            socket.write('250 2.0.0 OK queued\r\n');
          } else {
            dataLines.push(line.startsWith('..') ? line.slice(1) : line);
          }
          continue;
        }

        const upper = line.toUpperCase();
        if (upper.startsWith('EHLO')) {
          socket.write('250-localhost\r\n250 AUTH PLAIN LOGIN\r\n');
        } else if (upper.startsWith('HELO')) {
          socket.write('250 localhost\r\n');
        } else if (upper.startsWith('AUTH ')) {
          socket.write('235 2.7.0 Authentication successful\r\n');
        } else if (upper.startsWith('MAIL FROM:')) {
          envelopeFrom = line.slice(10).trim();
          envelopeTo = [];
          socket.write('250 2.1.0 Originator OK\r\n');
        } else if (upper.startsWith('RCPT TO:')) {
          envelopeTo.push(line.slice(8).trim());
          socket.write('250 2.1.5 Recipient OK\r\n');
        } else if (upper === 'DATA') {
          readingData = true;
          dataLines = [];
          socket.write('354 Start mail input; end with <CRLF>.<CRLF>\r\n');
        } else if (upper === 'RSET') {
          envelopeFrom = '';
          envelopeTo = [];
          socket.write('250 2.0.0 Reset OK\r\n');
        } else if (upper === 'QUIT') {
          socket.write('221 2.0.0 Bye\r\n');
          socket.end();
        } else {
          socket.write('250 OK\r\n');
        }
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind ephemeral loopback SMTP port');
  }

  return {
    port: address.port,
    messages,
    close: () =>
      new Promise<void>((resolve, reject) => {
        for (const socket of sockets) {
          socket.destroy();
        }
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function decodeQuotedPrintable(mime: string): string {
  return mime.replace(/=\r\n/g, '').replace(/=3D/g, '=');
}

describe('EmailService real nodemailer v10 SMTP handshake', () => {
  it('delivers escaped password reset and alert notification emails over loopback TCP', async () => {
    const smtp = await startLoopbackSmtpServer();
    try {
      const service = new EmailService(
        new ConfigService({
          SMTP_HOST: '127.0.0.1',
          SMTP_PORT: smtp.port,
          SMTP_USER: 'smtp-test-user',
          SMTP_PASS: `loopback-${Date.now()}`,
          SMTP_FROM: 'alerts@madad.example',
          WEB_URL: 'https://portal.madad.example',
        }),
      );

      await service.sendPasswordReset('operator@madad.example', 'tok"<>123');
      await service.sendAlertNotification('sec@madad.example', {
        alert_type: 'INTRUSION\r\nBcc: spoofed@evil.example',
        severity: 'CRITICAL"<script>',
      });

      expect(smtp.messages).toHaveLength(2);

      const resetMail = smtp.messages[0];
      expect(resetMail.envelopeFrom).toContain('alerts@madad.example');
      expect(resetMail.envelopeTo[0]).toContain('operator@madad.example');
      expect(resetMail.rawData).toContain('Subject: Password Reset Request');
      expect(decodeQuotedPrintable(resetMail.rawData)).toContain(
        'href="https://portal.madad.example/reset-password?token=tok%22%3C%3E123"',
      );

      const alertMail = smtp.messages[1];
      const [alertHeaders] = alertMail.rawData.split('\r\n\r\n');
      expect(alertMail.envelopeTo).toHaveLength(1);
      expect(alertMail.envelopeTo[0]).toContain('sec@madad.example');
      expect(alertHeaders).not.toMatch(/^Bcc:/im);
      expect(alertHeaders).toContain(
        'Subject: Alert: INTRUSION Bcc: spoofed@evil.example',
      );
      expect(decodeQuotedPrintable(alertMail.rawData)).toContain(
        '&lt;script&gt;',
      );
    } finally {
      await smtp.close();
    }
  });
});
