/**
 * The DBA login session: a cookie jar, stored AES-256-GCM encrypted at
 * ~/.config/dba-mcp/session.enc with the key from the Keychain.
 * Cookies are matched to requests like a browser would (domain, path, secure, expiry)
 * and updated from Set-Cookie headers so a refreshed session is kept.
 */

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { DbaError } from '../http.js';
import { paths, readIfExists, writeFileAtomic } from './files.js';
import { resolveKey } from './key.js';

export interface StoredCookie {
  name: string;
  value: string;
  domain: string; // ".dba.dk" or "www.dba.dk"
  path: string;
  expires: number; // unix seconds, -1 = session cookie
  secure: boolean;
  httpOnly?: boolean;
}

interface SessionFile {
  v: 1;
  savedAt: number;
  cookies: StoredCookie[];
}

export function seal(key: Buffer, plaintext: Buffer): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([c.update(plaintext), c.final()]);
  return Buffer.concat([iv, body, c.getAuthTag()]);
}

export function open(key: Buffer, sealed: Buffer): Buffer {
  if (sealed.length < 28) throw new Error('session file too short');
  const d = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, 12));
  d.setAuthTag(sealed.subarray(sealed.length - 16));
  return Buffer.concat([d.update(sealed.subarray(12, sealed.length - 16)), d.final()]);
}

function pathMatches(reqPath: string, cookiePath: string): boolean {
  const cp = cookiePath || '/';
  if (reqPath === cp) return true;
  if (!reqPath.startsWith(cp)) return false;
  return cp.endsWith('/') || reqPath[cp.length] === '/';
}

export class CookieJar {
  constructor(public cookies: StoredCookie[] = []) {}

  header(url: string, now = Date.now() / 1000): string | undefined {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    const out = this.cookies.filter((c) => {
      if (c.expires > 0 && c.expires < now) return false;
      if (c.secure && u.protocol !== 'https:') return false;
      const cDomain = c.domain.toLowerCase();
      const d = cDomain.replace(/^\./, '');
      const domainOk = cDomain.startsWith('.') ? host === d || host.endsWith(`.${d}`) : host === d;
      return domainOk && pathMatches(u.pathname, c.path);
    });
    return out.length ? out.map((c) => `${c.name}=${c.value}`).join('; ') : undefined;
  }

  /** Apply Set-Cookie headers from a response to `url`. Returns true if anything changed. */
  update(url: string, setCookies: string[]): boolean {
    const host = new URL(url).hostname.toLowerCase();
    let changed = false;
    for (const line of setCookies) {
      const [pair, ...attrs] = line.split(';');
      const eq = pair!.indexOf('=');
      if (eq <= 0) continue;
      const name = pair!.slice(0, eq).trim();
      const value = pair!.slice(eq + 1).trim();
      const c: StoredCookie = { name, value, domain: host, path: '/', expires: -1, secure: false };
      let hasMaxAge = false;
      for (const a of attrs) {
        const [k, ...v] = a.trim().split('=');
        const key = k!.toLowerCase();
        const val = v.join('=').trim();
        if (key === 'domain' && val) {
          const lower = val.toLowerCase();
          c.domain = lower.startsWith('.') ? lower : `.${lower}`;
        } else if (key === 'path' && val) c.path = val;
        else if (key === 'max-age') {
          if (/^-?\d+$/.test(val)) {
            const secs = Number(val);
            if (Number.isFinite(secs)) {
              c.expires = Date.now() / 1000 + secs;
              hasMaxAge = true;
            }
          }
        } else if (key === 'expires' && !hasMaxAge) {
          const t = Date.parse(val);
          if (Number.isFinite(t)) c.expires = t / 1000;
        } else if (key === 'secure') c.secure = true;
        else if (key === 'httponly') c.httpOnly = true;
      }
      const i = this.cookies.findIndex(
        (x) => x.name === c.name && x.domain.toLowerCase() === c.domain && x.path === c.path,
      );
      const deleted = c.expires !== -1 && c.expires <= Date.now() / 1000;
      if (i >= 0) {
        if (deleted) this.cookies.splice(i, 1);
        else if (this.cookies[i]!.value !== c.value || this.cookies[i]!.expires !== c.expires) this.cookies[i] = c;
        else continue;
        changed = true;
      } else if (!deleted) {
        this.cookies.push(c);
        changed = true;
      }
    }
    return changed;
  }
}

export async function saveSession(jar: CookieJar): Promise<void> {
  const k = await resolveKey({ create: true });
  if (!k) throw new DbaError('No encryption key available.');
  const file: SessionFile = { v: 1, savedAt: Date.now(), cookies: jar.cookies };
  await writeFileAtomic(paths.session(), seal(k.key, Buffer.from(JSON.stringify(file))));
}

export async function loadSession(): Promise<{ jar: CookieJar; savedAt: number } | undefined> {
  const sealed = await readIfExists(paths.session());
  if (!sealed) return undefined;
  const k = await resolveKey({ create: false });
  if (!k) throw new DbaError('Found a saved DBA session but no key to open it. Run `dba-mcp login` again.');
  let file: SessionFile;
  try {
    file = JSON.parse(open(k.key, sealed).toString('utf8')) as SessionFile;
  } catch {
    throw new DbaError('The saved DBA session could not be decrypted. Run `dba-mcp login` again.');
  }
  return { jar: new CookieJar(file.cookies), savedAt: file.savedAt };
}

export async function deleteSession(): Promise<void> {
  await rm(paths.session(), { force: true });
}
