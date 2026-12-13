/**
 * Public, stateless, read-only Streamable HTTP MCP server (`dba-mcp serve-http`).
 *
 * Exposes ONLY public DBA tools (dba_search, dba_get_listing, dba_filters, dba_price_check):
 *   - Zero login, zero cookies, zero user data stored or processed.
 *   - Per-IP sliding-window rate limiter on top of Http's polite 1.5 s serial queue and 5 min cache.
 *   - Built on Node's standard `node:http` + MCP SDK's StreamableHTTPServerTransport (no extra deps).
 */

import { createServer as createHttpServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { Http } from './http.js';
import { createReadOnlyServer } from './server.js';
import { VERSION } from './version.js';

export interface HttpServerOptions {
  port?: number;
  host?: string;
  corsOrigin?: string;
  rateLimitPerMin?: number;
  trustProxy?: boolean;
  http?: Http;
  log?: (s: string) => void;
}

export function parseRateLimit(raw: string | undefined, fallback = 30): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

export function parsePort(raw: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid port "${raw}": expected an integer between 1 and 65535.`);
  }
  const port = Number(trimmed);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port "${raw}": expected an integer between 1 and 65535.`);
  }
  return port;
}

/** Simple sliding-window per-IP rate limiter (in memory, bounded, no PII persisted). */
export class RateLimiter {
  private hits = new Map<string, number[]>();

  constructor(
    private readonly maxRequests: number,
    private readonly windowMs = 60_000,
    private readonly maxEntries = 5000,
  ) {}

  get size(): number {
    return this.hits.size;
  }

  allow(ip: string, now = Date.now()): boolean {
    if (this.maxRequests <= 0) return true;
    const cutoff = now - this.windowMs;
    const list = (this.hits.get(ip) ?? []).filter((t) => t > cutoff);
    if (list.length >= this.maxRequests) {
      this.hits.delete(ip);
      this.hits.set(ip, list);
      return false;
    }
    list.push(now);
    this.hits.delete(ip);
    this.hits.set(ip, list);
    if (this.hits.size > this.maxEntries) {
      for (const [k, v] of this.hits) {
        if (!v.some((t) => t > cutoff)) this.hits.delete(k);
      }
      while (this.hits.size > this.maxEntries) {
        const oldest = this.hits.keys().next().value;
        if (oldest === undefined) break;
        this.hits.delete(oldest);
      }
    }
    return true;
  }
}

export function clientIp(req: IncomingMessage, trustProxy = false): string {
  if (trustProxy) {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0]!.trim();
  }
  return req.socket.remoteAddress ?? 'unknown';
}

function setCors(res: ServerResponse, origin: string, methods: string): void {
  res.setHeader('access-control-allow-origin', origin);
  res.setHeader('access-control-allow-methods', methods);
  res.setHeader('access-control-allow-headers', 'content-type, accept, mcp-session-id, mcp-protocol-version');
  res.setHeader('access-control-expose-headers', 'mcp-session-id');
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

export function createReadOnlyHttpApp(opts: HttpServerOptions = {}): Server {
  const corsOrigin = opts.corsOrigin ?? process.env.DBA_HTTP_CORS_ORIGIN ?? '*';
  const rateLimit = opts.rateLimitPerMin ?? parseRateLimit(process.env.DBA_HTTP_RATE_LIMIT, 30);
  const trustProxy = opts.trustProxy ?? /^(1|true|yes|on)$/i.test(process.env.DBA_HTTP_TRUST_PROXY ?? '');
  const limiter = new RateLimiter(rateLimit);
  // Shared public-only Http client (no session provider): preserves DBA's 1.5 s gap and 5 min cache.
  const dbaHttp = opts.http ?? new Http();

  return createHttpServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    setCors(res, corsOrigin, url.pathname === '/mcp' ? 'POST, OPTIONS' : 'GET, OPTIONS');

    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }

    if (url.pathname === '/health' && req.method === 'GET') {
      sendJson(res, 200, { status: 'ok', name: 'dba-mcp', mode: 'read-only', version: VERSION });
      return;
    }

    if (url.pathname === '/' && req.method === 'GET') {
      sendJson(res, 200, {
        name: 'dba-mcp',
        version: VERSION,
        mode: 'read-only',
        mcpEndpoint: '/mcp',
        tools: ['dba_search', 'dba_get_listing', 'dba_filters', 'dba_price_check'],
        privacy: 'Public read-only DBA search and price checks. No login, no cookies, no user data stored.',
      });
      return;
    }

    if (url.pathname === '/mcp') {
      if (req.method !== 'POST') {
        // Stateless mode does not keep server-initiated SSE streams or sessions.
        res.setHeader('allow', 'POST, OPTIONS');
        sendJson(res, 405, {
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Method not allowed. Use POST /mcp (stateless Streamable HTTP).' },
          id: null,
        });
        return;
      }

      if (!limiter.allow(clientIp(req, trustProxy))) {
        res.setHeader('retry-after', '60');
        sendJson(res, 429, {
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Rate limit exceeded. Please slow down.' },
          id: null,
        });
        return;
      }

      const mcpServer = createReadOnlyServer(dbaHttp);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on('close', () => {
        void transport.close().catch(() => undefined);
        void mcpServer.close().catch(() => undefined);
      });
      try {
        await mcpServer.connect(transport);
        await transport.handleRequest(req, res);
      } catch (e) {
        if (!res.headersSent) {
          sendJson(res, 500, {
            jsonrpc: '2.0',
            error: { code: -32603, message: (e as Error).message || 'Internal server error' },
            id: null,
          });
        }
      }
      return;
    }

    sendJson(res, 404, { error: 'Not found. MCP endpoint is POST /mcp; health check is GET /health.' });
  });
}

export async function runReadOnlyHttp(opts: HttpServerOptions = {}): Promise<Server> {
  const envPort = process.env.DBA_HTTP_PORT || process.env.PORT;
  const port = opts.port ?? (envPort ? parsePort(envPort) : 3000);
  const host = opts.host ?? process.env.DBA_HTTP_HOST ?? process.env.HOST ?? '0.0.0.0';
  const log = opts.log ?? ((s: string) => process.stderr.write(`${s}\n`));
  const server = createReadOnlyHttpApp(opts);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });
  log(`dba-mcp (read-only Streamable HTTP) listening on http://${host}:${port}/mcp`);
  log('Privacy mode: public search, listings, filters & price checks only (no login, no cookies, no user data).');
  return server;
}
