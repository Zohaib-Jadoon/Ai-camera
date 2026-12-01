import * as net from 'net';
import { ValkeyCacheStore } from './valkey-store';

describe('ValkeyCacheStore resilience', () => {
  it('falls back cleanly within timeout when Valkey is unreachable', async () => {
    const server = net.createServer();
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const { port } = server.address() as net.AddressInfo;
    // Close immediately so port actively refuses connections without waiting 2s
    await new Promise<void>((resolve) => server.close(() => resolve()));

    const store = new ValkeyCacheStore(`redis://127.0.0.1:${port}`, {
      timeoutMs: 150,
    });
    const startedAt = Date.now();
    await store.set('analytics:summary', '{"ok":true}', 5000);
    const hit = await store.get('analytics:summary');
    const elapsed = Date.now() - startedAt;

    expect(hit).toBe('{"ok":true}');
    expect(elapsed).toBeLessThan(500);
  });

  it('bounds latency on stalled Valkey sockets', async () => {
    const sockets: net.Socket[] = [];
    const server = net.createServer((sock) => {
      sockets.push(sock);
      // Intentionally swallow bytes without responding to simulate timeout
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const { port } = server.address() as net.AddressInfo;

    try {
      const store = new ValkeyCacheStore(`redis://127.0.0.1:${port}`, {
        timeoutMs: 80,
      });
      const startedAt = Date.now();
      const value = await store.get('analytics:missing');
      const elapsed = Date.now() - startedAt;
      expect(value).toBeUndefined();
      expect(elapsed).toBeLessThan(500);
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
