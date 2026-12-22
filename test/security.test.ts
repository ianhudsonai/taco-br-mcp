import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createConnection } from 'node:net';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/http-app.js';
import { startHttpServer } from '../src/node-http.js';
import { createMemoryRateLimiter } from '../src/rate-limit.js';
import { searchFoods } from '../src/search.js';

const root = fileURLToPath(new URL('..', import.meta.url));

function sendRawHttp(port: number, rawRequest: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port }, () => {
      socket.write(rawRequest);
    });
    let data = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      data += chunk;
    });
    socket.on('end', () => resolve(data));
    socket.on('error', reject);
    socket.setTimeout(3000, () => {
      socket.destroy(new Error('raw http timeout'));
    });
  });
}

function mcpInitRequest(url: string, extraHeaders: Record<string, string> = {}) {
  return fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...extraHeaders
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list'
    })
  });
}

describe('security hardening: search CPU DoS bounds', () => {
  it('handles adversarial 200-char synonym-heavy queries in < 10 ms', () => {
    // 197 chars of short synonym triggers that previously exploded 2-ply BFS into hundreds of variants
    const adversarial =
      'ata bife kibe refri pinga jaba aipim miojo penne suino papaya beiju garapa galinha salsinha arugula quiui mignon bolacha mussarela caupi macaxeira jerimum cabotia ponkan bergamota mexerica';

    // Warm up JIT with a normal query
    searchFoods('arroz');

    const start = performance.now();
    const hits = searchFoods(adversarial);
    const elapsedMs = performance.now() - start;

    expect(Array.isArray(hits)).toBe(true);
    expect(elapsedMs).toBeLessThan(10);
  });

  it('handles adversarial synonym + typo queries triggering correction path in < 10 ms', () => {
    // Combines short synonym triggers with typo words that yield multiple vocabulary candidates
    const adversarialWithTypos =
      'ata bife kibe refri pinga jaba aipim miojo penne suino papaya beiju garapa galinha salsinha arugula quiui beringelax mandiocaa';

    searchFoods('arroz');

    const start = performance.now();
    const hits = searchFoods(adversarialWithTypos);
    const elapsedMs = performance.now() - start;

    expect(Array.isArray(hits)).toBe(true);
    expect(elapsedMs).toBeLessThan(10);
  });

  it('handles oversized direct queries (> 200 chars) in < 10 ms', () => {
    const huge = 'ata bife kibe refri pinga jaba aipim '.repeat(30);

    const start = performance.now();
    const hits = searchFoods(huge);
    const elapsedMs = performance.now() - start;

    expect(Array.isArray(hits)).toBe(true);
    expect(elapsedMs).toBeLessThan(10);
  });
});

describe('security hardening: Node HTTP malformed Host crash resistance', () => {
  let child: ChildProcess;
  let port: number;
  let exited: number | null = null;

  beforeAll(async () => {
    child = spawn('node', ['dist/server.js', '--http', '--port', '0'], {
      cwd: root,
      stdio: ['ignore', 'ignore', 'pipe']
    });
    child.once('exit', (code) => {
      exited = code ?? -1;
    });
    const base = await new Promise<string>((resolve, reject) => {
      let stderr = '';
      child.once('exit', (code) => reject(new Error(`server exited (${code}): ${stderr}`)));
      child.stderr!.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
        const match = /ready at (http:\/\/\S+?)\/mcp/.exec(stderr);
        if (match) resolve(match[1]!);
      });
    });
    port = Number(new URL(base).port);
  });

  afterAll(() => {
    child.kill();
  });

  it.each(['bad host', 'evil:abc', 'a@b', '127.0.0.1:99999'])(
    'returns 400 without crashing on malformed Host: %s',
    async (badHost) => {
      const raw = await sendRawHttp(
        port,
        `GET /health HTTP/1.1\r\nHost: ${badHost}\r\nConnection: close\r\n\r\n`
      );
      expect(raw).toMatch(/^HTTP\/1\.1 400 /);
      expect(exited).toBeNull();

      // Verify the server process is still alive and serving valid requests
      const health = await fetch(`http://127.0.0.1:${port}/health`);
      expect(health.status).toBe(200);
    }
  );
});

describe('security hardening: local Host/Origin validation and CORS', () => {
  it('blocks non-loopback Host (DNS rebinding) and non-loopback Origin on loopback binding', async () => {
    const server = await startHttpServer({
      port: 0,
      host: '127.0.0.1',
      limitPerMinute: 120,
      trustProxy: false
    });
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Expected TCP address');
      const port = address.port;

      // DNS rebinding: attacker domain pointing to 127.0.0.1
      const rebindRaw = await sendRawHttp(
        port,
        `GET /health HTTP/1.1\r\nHost: evil.example:${port}\r\nConnection: close\r\n\r\n`
      );
      expect(rebindRaw).toMatch(/^HTTP\/1\.1 403 /);
      expect(rebindRaw.toLowerCase()).not.toContain('access-control-allow-origin');

      // Cross-origin browser request from untrusted origin
      const crossOrigin = await fetch(`http://127.0.0.1:${port}/health`, {
        headers: { Origin: 'https://evil.example' }
      });
      expect(crossOrigin.status).toBe(403);
      expect(crossOrigin.headers.get('access-control-allow-origin')).toBeNull();

      // Null origin must also be rejected on loopback binding
      const nullOrigin = await fetch(`http://127.0.0.1:${port}/health`, {
        headers: { Origin: 'null' }
      });
      expect(nullOrigin.status).toBe(403);

      // Legitimate local browser origin is allowed
      const localOrigin = await fetch(`http://127.0.0.1:${port}/health`, {
        headers: { Origin: 'http://localhost:5173' }
      });
      expect(localOrigin.status).toBe(200);
      expect(localOrigin.headers.get('access-control-allow-origin')).toBe('http://localhost:5173');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('uses a fixed CORS allow-headers allowlist instead of reflecting arbitrary request headers', async () => {
    const app = createApp();
    const res = await app(
      new Request('http://127.0.0.1/mcp', {
        method: 'OPTIONS',
        headers: {
          'access-control-request-headers': 'content-type, mcp-protocol-version, x-attacker-header'
        }
      }),
      { clientKey: 'test' }
    );
    expect(res.status).toBe(204);
    const allowed = res.headers.get('access-control-allow-headers') ?? '';
    expect(allowed).toContain('content-type');
    expect(allowed).toContain('mcp-protocol-version');
    expect(allowed).not.toContain('x-attacker-header');
  });
});

describe('security hardening: rate-limit XFF spoofing and bounded Map', () => {
  it('uses the rightmost proxy-appended IP in X-Forwarded-For when trustProxy is true', async () => {
    const server = await startHttpServer({
      port: 0,
      host: '127.0.0.1',
      limitPerMinute: 2,
      trustProxy: true
    });
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Expected TCP address');
      const url = `http://127.0.0.1:${address.port}/mcp`;

      // Attacker rotates the leftmost spoofed IP while the real proxy-appended rightmost IP stays constant
      const r1 = await mcpInitRequest(url, { 'x-forwarded-for': '198.51.100.1, 203.0.113.42' });
      const r2 = await mcpInitRequest(url, { 'x-forwarded-for': '198.51.100.2, 203.0.113.42' });
      const r3 = await mcpInitRequest(url, { 'x-forwarded-for': '198.51.100.3, 203.0.113.42' });

      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      expect(r3.status).toBe(429);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('caps in-memory rate-limit Map size to prevent unbounded memory growth', async () => {
    const limiter = createMemoryRateLimiter(5, 30, 3);
    expect(limiter.allow('ip-1')).toBe(true);
    expect(limiter.allow('ip-2')).toBe(true);
    expect(limiter.allow('ip-3')).toBe(true);
    // 4th distinct key within same window must be rejected (bounded capacity)
    expect(limiter.allow('ip-4')).toBe(false);
    // Existing keys still work within their limit
    expect(limiter.allow('ip-1')).toBe(true);

    // After window expires, expired entries are swept and new keys are accepted again
    await new Promise((r) => setTimeout(r, 40));
    expect(limiter.allow('ip-4')).toBe(true);
  });
});
