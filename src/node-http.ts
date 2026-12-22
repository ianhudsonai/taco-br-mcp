import { createServer as createHttpServer, type Server, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createApp } from './http-app.js';
import { createMemoryRateLimiter } from './rate-limit.js';

export interface NodeHttpOptions {
  port: number;
  host: string;
  /** Requests per minute allowed for each client address. */
  limitPerMinute: number;
  /** Read the client address from X-Forwarded-For (only behind a proxy you control). */
  trustProxy: boolean;
  /** Number of trusted reverse-proxy hops appending to X-Forwarded-For (default 1). */
  trustedProxyHops?: number;
}

const HOST_IPV6_RE = /^\[[0-9a-fA-F:.]+\](?::(\d{1,5}))?$/;
const HOST_NAME_RE = /^[a-zA-Z0-9.-]+(?::(\d{1,5}))?$/;
const LOOPBACK_IPV4_RE = /^127(?:\.\d{1,3}){3}$/;
const CONTROL_CHAR_RE = /[\r\n\0]/;

function isLoopbackAddress(host: string): boolean {
  const normalized = host.toLowerCase().replace(/^\[|\]$/g, '');
  return (
    normalized === 'localhost' ||
    normalized === '::1' ||
    normalized === '::ffff:127.0.0.1' ||
    LOOPBACK_IPV4_RE.test(normalized)
  );
}

function parseHostHeader(rawHost: string): { host: string; hostname: string } | null {
  if (!rawHost || rawHost.length > 255) return null;
  const match = HOST_IPV6_RE.exec(rawHost) ?? HOST_NAME_RE.exec(rawHost);
  if (!match) return null;
  if (match[1] !== undefined) {
    const port = Number(match[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  }
  try {
    const parsed = new URL(`http://${rawHost}/`);
    if (parsed.username || parsed.password || !parsed.host) return null;
    return { host: parsed.host, hostname: parsed.hostname };
  } catch {
    return null;
  }
}

function isValidRequestTarget(rawUrl: string): boolean {
  return rawUrl.startsWith('/') && !rawUrl.startsWith('//') && !CONTROL_CHAR_RE.test(rawUrl);
}

function isAllowedLoopbackOrigin(origin: string): boolean {
  if (!origin || origin === 'null') return false;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.origin !== origin) return false;
    return isLoopbackAddress(parsed.hostname);
  } catch {
    return false;
  }
}

function extractClientKey(
  headers: Headers,
  remoteAddress: string | undefined,
  trustProxy: boolean,
  trustedHops = 1
): string {
  if (trustProxy) {
    const parts = (headers.get('x-forwarded-for') ?? '')
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean);
    const hops = Math.max(1, Math.floor(trustedHops));
    const forwarded = parts.at(-hops);
    if (forwarded) return forwarded;
  }
  return remoteAddress || 'anonymous';
}

function writeJsonError(res: ServerResponse, status: number, error: string, message: string): void {
  if (res.headersSent) {
    if (!res.writableEnded) res.destroy();
    return;
  }
  const body = JSON.stringify({ error, message });
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body)
  });
  res.end(body);
}

/** Plain node:http server around the web-standard app, for local use or self-hosting. */
export function startHttpServer(options: NodeHttpOptions): Promise<Server> {
  const localOnly = isLoopbackAddress(options.host);
  const app = createApp({
    onerror: (error) => console.error('[taco-br] error:', error),
    allowOrigin: localOnly ? (req) => req.headers.get('origin') ?? '*' : undefined
  });
  const rateLimiter = createMemoryRateLimiter(options.limitPerMinute, 60_000);

  const server = createHttpServer(async (req, res) => {
    try {
      const headers = new Headers();
      try {
        for (const [name, value] of Object.entries(req.headers)) {
          if (value !== undefined) {
            headers.set(name, Array.isArray(value) ? value.join(', ') : value);
          }
        }
      } catch {
        writeJsonError(res, 400, 'bad_request', 'Invalid HTTP headers.');
        return;
      }

      const rawHost = headers.get('host');
      const parsedHost =
        rawHost === null ? { host: 'localhost', hostname: 'localhost' } : parseHostHeader(rawHost);
      if (!parsedHost) {
        writeJsonError(res, 400, 'bad_request', 'Invalid Host header.');
        return;
      }

      const rawUrl = req.url ?? '/';
      if (!isValidRequestTarget(rawUrl)) {
        writeJsonError(res, 400, 'bad_request', 'Invalid request URL.');
        return;
      }

      if (localOnly && !isLoopbackAddress(parsedHost.hostname)) {
        writeJsonError(res, 403, 'forbidden_host', 'Host header must be a loopback address.');
        return;
      }

      const origin = headers.get('origin');
      if (localOnly && origin !== null && !isAllowedLoopbackOrigin(origin)) {
        writeJsonError(res, 403, 'forbidden_origin', 'Origin header must be a loopback address.');
        return;
      }

      const clientKey = extractClientKey(
        headers,
        req.socket.remoteAddress,
        options.trustProxy,
        options.trustedProxyHops
      );

      const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
      const abort = new AbortController();
      res.on('close', () => abort.abort());

      let request: Request;
      try {
        request = new Request(`http://${parsedHost.host}${rawUrl}`, {
          method: req.method,
          headers,
          signal: abort.signal,
          ...(hasBody ? { body: Readable.toWeb(req) as ReadableStream, duplex: 'half' } : {})
        } as RequestInit);
      } catch {
        writeJsonError(res, 400, 'bad_request', 'Invalid HTTP request.');
        return;
      }

      const response = await app(request, { clientKey, rateLimiter });
      res.writeHead(response.status, Object.fromEntries(response.headers));
      if (!response.body) {
        res.end();
        return;
      }
      try {
        await pipeline(
          Readable.fromWeb(response.body as import('node:stream/web').ReadableStream),
          res
        );
      } catch (streamError) {
        const code = (streamError as NodeJS.ErrnoException | null)?.code;
        if (code !== 'ERR_STREAM_PREMATURE_CLOSE' && !abort.signal.aborted) {
          console.error('[taco-br] stream error:', streamError);
        }
        if (!res.writableEnded) res.destroy();
      }
    } catch (error) {
      console.error('[taco-br] error:', error);
      writeJsonError(res, 500, 'internal_error', 'Internal server error.');
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.host, () => resolve(server));
  });
}
