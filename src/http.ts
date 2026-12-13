/**
 * Polite HTTP client for dba.dk: one request at a time, a minimum gap between
 * requests, a small in-memory cache, timeouts and backoff on 429/5xx.
 * Personal, low-volume use only (DBA forbids systematic data collection).
 */

export const BASE = 'https://www.dba.dk';

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

export class DbaError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = 'DbaError';
  }
}

export interface HttpOptions {
  minGapMs?: number;
  cacheTtlMs?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  session?: SessionProvider;
}

/** Supplies the login cookies for authenticated requests and receives updates. */
export interface SessionProvider {
  cookieHeader(url: string): Promise<string | undefined>;
  onSetCookie(url: string, lines: string[]): Promise<void>;
}

export interface AuthResponse {
  status: number;
  text: string;
  url: string;
}

interface CacheEntry {
  at: number;
  body: string;
}

export class Http {
  private last = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private cache = new Map<string, CacheEntry>();
  private readonly minGapMs: number;
  private readonly cacheTtlMs: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: HttpOptions = {}) {
    this.minGapMs = opts.minGapMs ?? 1500;
    this.cacheTtlMs = opts.cacheTtlMs ?? 5 * 60_000;
    this.timeoutMs = opts.timeoutMs ?? 20_000;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  /** GET a dba.dk path (or absolute dba.dk URL) and return the body as text. */
  async getText(pathOrUrl: string, init: { accept?: string; noCache?: boolean } = {}): Promise<string> {
    const url = toDbaUrl(pathOrUrl);
    const key = url;
    const hit = this.cache.get(key);
    if (!init.noCache && hit && Date.now() - hit.at < this.cacheTtlMs) return hit.body;

    const body = await this.serial(() => this.fetchWithRetry(url, init));
    this.cache.set(key, { at: Date.now(), body });
    if (this.cache.size > 200) this.cache.delete(this.cache.keys().next().value as string);
    return body;
  }

  async getJson<T>(pathOrUrl: string, init: { noCache?: boolean } = {}): Promise<T> {
    const text = await this.getText(pathOrUrl, { ...init, accept: 'application/json' });
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new DbaError(`DBA returned something that is not JSON for ${pathOrUrl}`);
    }
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(async () => {
      const wait = this.last + this.minGapMs - Date.now();
      if (wait > 0) await sleep(wait);
      try {
        return await fn();
      } finally {
        this.last = Date.now();
      }
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  /**
   * An authenticated request with the stored DBA session. Never cached. Redirects are
   * followed by hand so cookies set along the way are kept; a redirect to the login
   * page means the session is gone.
   */
  async authed(
    method: string,
    pathOrUrl: string,
    init: { body?: string | FormData; headers?: Record<string, string>; accept?: string } = {},
  ): Promise<AuthResponse> {
    const session = this.opts.session;
    if (!session) throw new DbaError('Not logged in to DBA. Run `dba-mcp login` in a terminal first.');
    return this.serial(async () => {
      let url = toDbaUrl(pathOrUrl);
      let m = method.toUpperCase();
      let body = init.body;
      for (let hop = 0; hop < 6; hop++) {
        const cookie = await session.cookieHeader(url);
        if (!cookie) throw new DbaError('Not logged in to DBA. Run `dba-mcp login` in a terminal first.');
        const headers: Record<string, string> = {
          'user-agent': UA,
          accept: init.accept ?? 'application/json',
          'accept-language': 'da-DK,da;q=0.9,en;q=0.6',
          origin: BASE,
          referer: `${BASE}/my-items`,
          ...init.headers,
          cookie,
        };
        if (typeof body === 'string' && !Object.keys(headers).some((h) => h.toLowerCase() === 'content-type')) {
          headers['content-type'] = 'application/json';
        }
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
        try {
          let res: Response;
          try {
            res = await this.fetchImpl(url, { method: m, headers, body, signal: ctrl.signal, redirect: 'manual' });
          } catch (e) {
            throw new DbaError(`Could not reach DBA: ${(e as Error).message}`);
          }
          const sc = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
          if (sc.length) await session.onSetCookie(url, sc);
          if (res.status >= 300 && res.status < 400) {
            const loc = res.headers.get('location');
            if (!loc) break;
            const next = new URL(loc, url);
            if (/\/auth\/login|login\.vend\.dk|login\.schibsted/.test(next.href)) {
              throw new DbaError('Your DBA login has expired. Run `dba-mcp login` in a terminal.', 401);
            }
            url = toDbaUrl(next.href);
            if (res.status !== 307 && res.status !== 308) {
              m = 'GET';
              body = undefined;
            }
            continue;
          }
          if (res.status === 401) throw new DbaError('DBA says you are not logged in. Run `dba-mcp login` in a terminal.', 401);
          let text: string;
          try {
            text = await res.text();
          } catch (e) {
            throw new DbaError(`Could not reach DBA: ${(e as Error).message}`);
          }
          return { status: res.status, text, url };
        } finally {
          clearTimeout(timer);
        }
      }
      throw new DbaError('Too many redirects from DBA.');
    });
  }

  private async fetchWithRetry(url: string, init: { accept?: string }): Promise<string> {
    const headers: Record<string, string> = {
      'user-agent': UA,
      accept: init.accept ?? 'text/html,application/xhtml+xml',
      'accept-language': 'da-DK,da;q=0.9,en;q=0.6',
    };
    let delay = 2000;
    for (let attempt = 0; ; attempt++) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
      let res: Response | undefined;
      let retryDelay: number | undefined;
      try {
        let currentUrl = url;
        let hopRes: Response | undefined;
        for (let hop = 0; hop <= 5; hop++) {
          hopRes = await this.fetchImpl(currentUrl, { headers, signal: ctrl.signal, redirect: 'manual' });
          if (hopRes.status >= 300 && hopRes.status < 400) {
            const loc = hopRes.headers.get('location');
            if (!loc) break;
            if (hop === 5) throw new DbaError('Too many redirects from DBA.');
            currentUrl = toDbaUrl(new URL(loc, currentUrl).href);
            continue;
          }
          break;
        }
        res = hopRes!;
        if (res.ok) return await res.text();
      } catch (e) {
        if (e instanceof DbaError) throw e;
        if (attempt < 2) {
          retryDelay = delay;
          delay *= 2;
        } else {
          throw new DbaError(`Could not reach DBA: ${(e as Error).message}`);
        }
      } finally {
        clearTimeout(timer);
      }
      if (retryDelay !== undefined) {
        await sleep(retryDelay);
        continue;
      }
      if ((res!.status === 429 || res!.status >= 500) && attempt < 2) {
        const ra = Number(res!.headers.get('retry-after'));
        await sleep(Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 30_000) : delay);
        delay *= 2;
        continue;
      }
      if (res!.status === 404) throw new DbaError('Not found on DBA (the listing may be sold or removed).', 404);
      if (res!.status === 401 || res!.status === 403)
        throw new DbaError(`DBA refused the request (${res!.status}). If this needs your account, run \`dba-mcp login\` again.`, res!.status);
      throw new DbaError(`DBA answered ${res!.status} ${res!.statusText}`, res!.status);
    }
  }
}

export function toDbaUrl(pathOrUrl: string): string {
  const u = new URL(pathOrUrl, BASE);
  if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443') || !/(^|\.)dba\.dk$/.test(u.hostname)) {
    throw new DbaError(`Refusing to fetch a non-DBA address: ${u.hostname}`);
  }
  return u.href;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
