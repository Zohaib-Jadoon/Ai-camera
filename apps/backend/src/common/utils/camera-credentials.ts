import {
  BadRequestException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from 'crypto';
import * as dns from 'dns/promises';
import * as net from 'net';

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
  'metadata',
  'postgres',
  'valkey',
  'redis',
  'minio',
  'nginx',
  'backend',
  'ai-engine',
  'web',
]);

function ipv4ToInt(ip: string): number {
  const parts = ip.split('.').map(Number);
  return (
    ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0
  );
}

/** Returns true when an IPv4 or IPv6 literal targets loopback, link-local, metadata, or private ranges. */
export function isBlockedIpAddress(rawIp: string): boolean {
  const normalized = rawIp
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .split('%')[0];
  if (net.isIPv4(normalized)) {
    const n = ipv4ToInt(normalized);
    return (
      n >>> 24 === 127 || // 127.0.0.0/8 loopback
      n >>> 24 === 0 || // 0.0.0.0/8 current network
      n >>> 24 === 10 || // 10.0.0.0/8 RFC1918
      (n >>> 16 >= 0xac10 && n >>> 16 <= 0xac1f) || // 172.16.0.0/12 RFC1918
      n >>> 16 === 0xc0a8 || // 192.168.0.0/16 RFC1918
      n >>> 16 === 0xa9fe || // 169.254.0.0/16 link-local & cloud metadata
      n >>> 22 === (100 << 2) + 1 // 100.64.0.0/10 CGNAT
    );
  }
  if (net.isIPv6(normalized)) {
    if (normalized === '::' || normalized === '::1') return true;
    const v4DottedMatch = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (v4DottedMatch) return isBlockedIpAddress(v4DottedMatch[1]);
    const v4HexMatch = normalized.match(
      /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/,
    );
    if (v4HexMatch) {
      const hi = parseInt(v4HexMatch[1], 16);
      const lo = parseInt(v4HexMatch[2], 16);
      return isBlockedIpAddress(
        `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`,
      );
    }
    if (/^(?:0{0,4}:){5}ffff:[0-9a-f]{1,4}:[0-9a-f]{1,4}$/.test(normalized)) {
      const parts = normalized.split(':');
      const hi = parseInt(parts[6], 16);
      const lo = parseInt(parts[7], 16);
      return isBlockedIpAddress(
        `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`,
      );
    }
    if (
      /^0+(?::0+){0,6}:1$/.test(normalized) ||
      /^0+(?::0+){0,7}$/.test(normalized)
    ) {
      return true;
    }
    if (/^fe[89ab][0-9a-f]:/.test(normalized) || normalized.startsWith('fe80:'))
      return true;
    if (/^f[cd][0-9a-f]{2}:/.test(normalized)) return true; // fc00::/7 ULA
    if (normalized.startsWith('64:ff9b:')) return true; // NAT64
    return false;
  }
  return false;
}

/** Rejects loopback, metadata, private CIDR literals, internal Docker service names, and .local/.internal domains. */
export function isBlockedInternalHost(hostname: string): boolean {
  const host = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
  if (!host) return true;
  if (net.isIP(host)) return isBlockedIpAddress(host);
  if (
    BLOCKED_HOSTNAMES.has(host) ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    !host.includes('.')
  ) {
    return true;
  }
  return false;
}

/** Validates an external network URL (protects against SSRF & header/control-char injection). */
export function validateSafeNetworkUrl(
  value: string,
  allowedProtocols: string[],
  errorMessage: string,
): URL {
  try {
    if (
      typeof value !== 'string' ||
      value.length > 4096 ||
      /[\r\n\0]/.test(value)
    ) {
      throw new Error();
    }
    const url = new URL(value);
    if (!allowedProtocols.includes(url.protocol) || !url.hostname || url.hash) {
      throw new Error();
    }
    if (isBlockedInternalHost(url.hostname)) {
      throw new Error();
    }
    return url;
  } catch {
    throw new BadRequestException(errorMessage);
  }
}

/** Resolves DNS at dispatch time to defeat DNS-rebinding attacks against internal IPs. */
export async function assertResolvedHostSafe(hostname: string): Promise<void> {
  if (isBlockedInternalHost(hostname)) {
    throw new BadRequestException('Target host is not permitted');
  }
  if (net.isIP(hostname.replace(/^\[|\]$/g, ''))) return;
  let records: Array<{ address: string }>;
  try {
    records = await dns.lookup(hostname, { all: true });
  } catch {
    throw new BadRequestException('Target host could not be resolved');
  }
  if (!records.length || records.some((r) => isBlockedIpAddress(r.address))) {
    throw new BadRequestException(
      'Target host resolved to a restricted address',
    );
  }
}

export function validateCameraUrl(value: string): URL {
  try {
    const url = validateSafeNetworkUrl(
      value,
      ['rtsp:', 'rtsps:'],
      'A valid RTSP URL pointing to a permitted host is required',
    );
    if (
      decodeURIComponent(url.username).includes('***') ||
      decodeURIComponent(url.password).includes('***')
    ) {
      throw new Error();
    }
    return url;
  } catch {
    throw new BadRequestException(
      'A valid RTSP URL with actual camera credentials is required',
    );
  }
}

export function validateWebhookUrl(value: string): URL {
  return validateSafeNetworkUrl(
    value,
    ['https:', 'http:'],
    'A valid webhook HTTP(S) URL pointing to a public host is required',
  );
}

/** Versioned authenticated encryption. Legacy reads are explicit migration support. */
export class CameraCredentials {
  private readonly keys: Record<string, Buffer>;
  private readonly keyId: string;
  private readonly legacySecret?: string;

  constructor(config: ConfigService) {
    this.keyId = config.get<string>('CAMERA_ENCRYPTION_KEY_ID', 'primary');
    if (!/^[a-zA-Z0-9_-]{1,40}$/.test(this.keyId))
      throw new Error('Invalid CAMERA_ENCRYPTION_KEY_ID');
    const current = config.getOrThrow<string>('CAMERA_ENCRYPTION_KEY');
    const previous = JSON.parse(
      config.get<string>('CAMERA_ENCRYPTION_PREVIOUS_KEYS') || '{}',
    ) as unknown;
    if (!previous || typeof previous !== 'object' || Array.isArray(previous)) {
      throw new Error('Invalid camera key ring');
    }
    const configured: Record<string, unknown> = {
      ...(previous as Record<string, unknown>),
      [this.keyId]: current,
    };
    this.keys = Object.create(null) as Record<string, Buffer>;
    for (const [id, value] of Object.entries(configured)) {
      if (
        !/^[a-zA-Z0-9_-]{1,40}$/.test(id) ||
        typeof value !== 'string' ||
        !/^[a-fA-F0-9]{64}$/.test(value)
      ) {
        throw new Error(
          'Camera encryption keys must be 32-byte hex values with valid IDs',
        );
      }
      this.keys[id] = Buffer.from(value, 'hex');
    }
    if (
      config.get<string>('ALLOW_LEGACY_CAMERA_CREDENTIALS', 'true') === 'true'
    ) {
      this.legacySecret = config.getOrThrow<string>('JWT_SECRET');
    }
  }

  encrypt(value: string): string {
    validateCameraUrl(value);
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.keys[this.keyId], iv);
    cipher.setAAD(Buffer.from(`madad-camera:v2:${this.keyId}`));
    const encrypted = Buffer.concat([
      cipher.update(value, 'utf8'),
      cipher.final(),
    ]);
    return [
      'v2',
      this.keyId,
      iv.toString('hex'),
      cipher.getAuthTag().toString('hex'),
      encrypted.toString('hex'),
    ].join(':');
  }

  decrypt(value: string): string {
    try {
      let plain: string;
      if (value.startsWith('v2:')) {
        const [version, id, iv, tag, encrypted, extra] = value.split(':');
        if (
          extra !== undefined ||
          !this.keys[id] ||
          !/^[a-f0-9]{24}$/.test(iv) ||
          !/^[a-f0-9]{32}$/.test(tag) ||
          !/^(?:[a-f0-9]{2})+$/.test(encrypted)
        )
          throw new Error();
        const decipher = createDecipheriv(
          'aes-256-gcm',
          this.keys[id],
          Buffer.from(iv, 'hex'),
        );
        decipher.setAAD(Buffer.from(`madad-camera:${version}:${id}`));
        decipher.setAuthTag(Buffer.from(tag, 'hex'));
        plain = Buffer.concat([
          decipher.update(Buffer.from(encrypted, 'hex')),
          decipher.final(),
        ]).toString('utf8');
      } else if (this.legacySecret) {
        if (/^rtsps?:\/\//.test(value)) plain = value;
        else {
          const [iv, encrypted, extra] = value.split(':');
          if (
            extra !== undefined ||
            !/^[a-f0-9]{32}$/.test(iv) ||
            !/^(?:[a-f0-9]{32})+$/.test(encrypted)
          )
            throw new Error();
          const key = createHash('sha256').update(this.legacySecret).digest();
          const decipher = createDecipheriv(
            'aes-256-cbc',
            key,
            Buffer.from(iv, 'hex'),
          );
          plain = Buffer.concat([
            decipher.update(Buffer.from(encrypted, 'hex')),
            decipher.final(),
          ]).toString('utf8');
        }
      } else throw new Error();
      validateCameraUrl(plain);
      return plain;
    } catch {
      throw new ServiceUnavailableException(
        'Camera credentials are unavailable; verify the encryption key configuration',
      );
    }
  }
}
