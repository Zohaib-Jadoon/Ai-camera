import { Logger } from '@nestjs/common';
import { EventEmitter } from 'events';
import * as net from 'net';
import * as tls from 'tls';

interface MemoryEntry {
  value: string | undefined;
  expiresAt?: number;
}

interface RespReply {
  value: string | null | number;
  consumed: number;
}

function encodeCommand(args: string[]): Buffer {
  const parts = [`*${args.length}\r\n`];
  for (const arg of args) {
    const buf = Buffer.from(arg, 'utf8');
    parts.push(`$${buf.length}\r\n`);
    return Buffer.concat([
      Buffer.from(`*${args.length}\r\n`, 'utf8'),
      ...args.map((item) => {
        const b = Buffer.from(item, 'utf8');
        return Buffer.concat([
          Buffer.from(`$${b.length}\r\n`, 'utf8'),
          b,
          Buffer.from('\r\n', 'utf8'),
        ]);
      }),
    ]);
  }
  return Buffer.from(parts.join(''), 'utf8');
}

function parseRespReply(buf: Buffer): RespReply | null {
  const str = buf.toString('utf8');
  const lineEnd = str.indexOf('\r\n');
  if (lineEnd < 0) return null;
  const prefix = str[0];
  const line = str.slice(1, lineEnd);
  if (prefix === '+' || prefix === ':') {
    return {
      value: prefix === ':' ? Number(line) : line,
      consumed: Buffer.byteLength(str.slice(0, lineEnd + 2), 'utf8'),
    };
  }
  if (prefix === '-') {
    throw new Error(`Valkey error: ${line}`);
  }
  if (prefix === '$') {
    const len = Number(line);
    if (len === -1) {
      return {
        value: null,
        consumed: Buffer.byteLength(str.slice(0, lineEnd + 2), 'utf8'),
      };
    }
    const headerBytes = Buffer.byteLength(str.slice(0, lineEnd + 2), 'utf8');
    const totalBytes = headerBytes + len + 2;
    if (buf.length < totalBytes) return null;
    return {
      value: buf.subarray(headerBytes, headerBytes + len).toString('utf8'),
      consumed: totalBytes,
    };
  }
  throw new Error('Unsupported RESP reply');
}

/**
 * Lightweight Keyv-compatible store adapter for Valkey (RESP2) with bounded
 * timeout and transparent in-memory fallback when Valkey is unreachable.
 */
export class ValkeyCacheStore extends EventEmitter {
  private readonly logger = new Logger(ValkeyCacheStore.name);
  private readonly fallback = new Map<string, MemoryEntry>();
  private readonly maxEntries: number;
  private readonly timeoutMs: number;
  private readonly host: string;
  private readonly port: number;
  private readonly useTls: boolean;
  private readonly username?: string;
  private readonly password?: string;
  private readonly dbIndex: number;
  private warnedFallback = false;

  constructor(
    cacheUrl: string,
    opts?: { maxEntries?: number; timeoutMs?: number },
  ) {
    super();
    const parsed = new URL(cacheUrl);
    if (!['redis:', 'rediss:'].includes(parsed.protocol) || !parsed.hostname) {
      throw new Error(
        'Invalid CACHE_URL scheme; expected redis:// or rediss://',
      );
    }
    this.host = parsed.hostname;
    this.port = parsed.port ? Number(parsed.port) : 6379;
    this.useTls = parsed.protocol === 'rediss:';
    this.username = parsed.username
      ? decodeURIComponent(parsed.username)
      : undefined;
    this.password = parsed.password
      ? decodeURIComponent(parsed.password)
      : undefined;
    const rawDb = parsed.pathname.replace('/', '').trim();
    this.dbIndex = rawDb && /^\d+$/.test(rawDb) ? Number(rawDb) : 0;
    this.maxEntries = opts?.maxEntries ?? 1000;
    this.timeoutMs = opts?.timeoutMs ?? 250;
  }

  private exec(commands: string[][]): Promise<Array<string | number | null>> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const socket: net.Socket = this.useTls
        ? tls.connect({
            host: this.host,
            port: this.port,
            servername: this.host,
          })
        : net.createConnection({ host: this.host, port: this.port });

      const finish = (err?: Error, replies?: Array<string | number | null>) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        if (err) reject(err);
        else resolve(replies ?? []);
      };

      const timer = setTimeout(
        () => finish(new Error(`Valkey request exceeded ${this.timeoutMs} ms`)),
        this.timeoutMs,
      );

      const batch: string[][] = [];
      if (this.password) {
        batch.push(
          this.username
            ? ['AUTH', this.username, this.password]
            : ['AUTH', this.password],
        );
      }
      if (this.dbIndex > 0) batch.push(['SELECT', String(this.dbIndex)]);
      const authOffset = batch.length;
      batch.push(...commands);

      let buffer = Buffer.alloc(0);
      const replies: Array<string | number | null> = [];

      socket.once('error', (err) => finish(err));
      socket.once('connect', () => {
        socket.write(Buffer.concat(batch.map((cmd) => encodeCommand(cmd))));
      });
      socket.on('data', (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk]);
        try {
          while (replies.length < batch.length) {
            const parsed = parseRespReply(buffer);
            if (!parsed) break;
            replies.push(parsed.value);
            buffer = buffer.subarray(parsed.consumed);
          }
          if (replies.length === batch.length) {
            finish(undefined, replies.slice(authOffset));
          }
        } catch (err: any) {
          finish(err instanceof Error ? err : new Error(String(err)));
        }
      });
    });
  }

  private noteFallback(operation: string, err: unknown) {
    if (!this.warnedFallback) {
      this.warnedFallback = true;
      this.logger.warn(
        `Valkey ${operation} unavailable (${err instanceof Error ? err.message : 'connection error'}); using bounded in-memory cache fallback`,
      );
    }
  }

  private getMemory(key: string): string | undefined {
    const entry = this.fallback.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt !== undefined && Date.now() > entry.expiresAt) {
      this.fallback.delete(key);
      return undefined;
    }
    return entry.value;
  }

  private setMemory(
    key: string,
    value: string | undefined,
    ttl?: number,
  ): true {
    if (this.fallback.size >= this.maxEntries && !this.fallback.has(key)) {
      const oldest = this.fallback.keys().next();
      if (!oldest.done) this.fallback.delete(oldest.value);
    }
    this.fallback.set(key, {
      value,
      expiresAt: ttl && ttl > 0 ? Date.now() + ttl : undefined,
    });
    return true;
  }

  async get(key: string): Promise<string | undefined> {
    try {
      const [reply] = await this.exec([['GET', key]]);
      return typeof reply === 'string' ? reply : undefined;
    } catch (err) {
      this.noteFallback('GET', err);
      return this.getMemory(key);
    }
  }

  async set(key: string, value: string, ttl?: number): Promise<boolean> {
    this.setMemory(key, value, ttl);
    try {
      const cmd =
        ttl && ttl > 0
          ? ['SET', key, value, 'PX', String(Math.max(1, Math.round(ttl)))]
          : ['SET', key, value];
      await this.exec([cmd]);
      return true;
    } catch (err) {
      this.noteFallback('SET', err);
      return true;
    }
  }

  async delete(key: string): Promise<boolean> {
    const deletedLocal = this.fallback.delete(key);
    try {
      const [reply] = await this.exec([['DEL', key]]);
      return Number(reply) > 0 || deletedLocal;
    } catch (err) {
      this.noteFallback('DEL', err);
      return deletedLocal;
    }
  }

  async clear(): Promise<void> {
    this.fallback.clear();
    try {
      await this.exec([['FLUSHDB']]);
    } catch (err) {
      this.noteFallback('FLUSHDB', err);
    }
  }
}
