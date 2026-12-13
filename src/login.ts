/**
 * `dba-mcp login`: opens an installed Chromium-based browser (Chrome, Brave, Edge,
 * Vivaldi, Chromium; through playwright-core)
 * on DBA's login page with a fresh, throwaway profile. You log in with the email
 * code as usual; once DBA shows you as logged in, the cookies are saved encrypted
 * and the browser closes. Nothing is typed for you.
 */

import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DbaError } from './http.js';
import { CookieJar, StoredCookie, saveSession } from './store/session.js';

const TIMEOUT_MS = 10 * 60_000;

const MAC_BROWSERS = [
  'Google Chrome.app/Contents/MacOS/Google Chrome',
  'Brave Browser.app/Contents/MacOS/Brave Browser',
  'Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  'Vivaldi.app/Contents/MacOS/Vivaldi',
  'Chromium.app/Contents/MacOS/Chromium',
];

const WIN_BROWSERS = [
  'Google\\Chrome\\Application\\chrome.exe',
  'BraveSoftware\\Brave-Browser\\Application\\brave.exe',
  'Microsoft\\Edge\\Application\\msedge.exe',
  'Vivaldi\\Application\\vivaldi.exe',
  'Chromium\\Application\\chrome.exe',
];

const LINUX_BROWSERS = [
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/brave-browser',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/microsoft-edge',
  '/usr/bin/vivaldi',
  '/snap/bin/chromium',
];

export interface FindBrowserOpts {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  exists?: (p: string) => boolean;
}

/** DBA_MCP_BROWSER (path to a Chromium-based browser) or the first one installed. */
export function findBrowser(opts: FindBrowserOpts = {}): string | undefined {
  const envMap = opts.env ?? process.env;
  const exists = opts.exists ?? existsSync;
  const platform = opts.platform ?? process.platform;

  const env = envMap.DBA_MCP_BROWSER?.trim();
  if (env) {
    if (!exists(env)) throw new DbaError(`DBA_MCP_BROWSER points to ${env}, which does not exist.`);
    return env;
  }
  if (platform === 'darwin') {
    for (const root of ['/Applications', join(homedir(), 'Applications')]) {
      for (const rel of MAC_BROWSERS) {
        const p = join(root, rel);
        if (exists(p)) return p;
      }
    }
  } else if (platform === 'win32') {
    const roots = [envMap.PROGRAMFILES, envMap['PROGRAMFILES(X86)'], envMap.LOCALAPPDATA].filter(
      (r): r is string => Boolean(r),
    );
    for (const root of roots) {
      for (const rel of WIN_BROWSERS) {
        const p = `${root.replace(/[\\/]+$/, '')}\\${rel}`;
        if (exists(p)) return p;
      }
    }
  } else if (platform === 'linux') {
    for (const p of LINUX_BROWSERS) {
      if (exists(p)) return p;
    }
  }
  return undefined;
}

interface PwCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  secure: boolean;
  httpOnly: boolean;
}

export async function login(log: (s: string) => void = (s) => process.stderr.write(`${s}\n`)): Promise<void> {
  let pw: typeof import('playwright-core');
  try {
    pw = await import('playwright-core');
  } catch {
    throw new DbaError('playwright-core is not installed. Run `npm install` in the dba-mcp folder.');
  }
  const executablePath = findBrowser();
  const profile = await mkdtemp(join(tmpdir(), 'dba-mcp-login-'));
  const ctx = await pw.chromium
    .launchPersistentContext(profile, {
      // Without an installed browser, fall back to Playwright's own Chromium if it was installed.
      ...(executablePath ? { executablePath } : {}),
      headless: false,
      viewport: null,
      locale: 'da-DK',
    })
    .catch(async (e: Error) => {
      await rm(profile, { recursive: true, force: true }).catch(() => undefined);
      throw new DbaError(
        `Could not open a browser for login (${e.message.split('\n')[0]}). ` +
          'Set DBA_MCP_BROWSER to the path of a Chromium-based browser, or run `npx playwright-core install chromium`.',
      );
    });
  if (executablePath) log(`Using ${basename(executablePath)}.`);
  try {
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    await page.goto('https://www.dba.dk/auth/login?redirectUrl=https%3A%2F%2Fwww.dba.dk%2Fmy-items');
    log('Log in to DBA in the browser window that opened (email + code). Waiting up to 10 minutes...');
    const deadline = Date.now() + TIMEOUT_MS;
    let ok = false;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 2000));
      if (page.isClosed()) throw new DbaError('The login window was closed before you finished.');
      const url = page.url();
      if (!/^https:\/\/www\.dba\.dk\//.test(url)) continue;
      const status = await page
        .evaluate(async () => (await fetch('/my-items/api/summary?limit=1&offset=0', { credentials: 'include' })).status)
        .catch(() => 0);
      if (status === 200) {
        ok = true;
        break;
      }
    }
    if (!ok) throw new DbaError('Timed out waiting for the DBA login.');
    const cookies = ((await ctx.cookies()) as PwCookie[])
      .filter((c) => /(^|\.)dba\.dk$/.test(c.domain.replace(/^\./, '')))
      .map<StoredCookie>((c) => ({
        name: c.name,
        value: c.value,
        domain: c.domain.startsWith('.') || c.domain === 'dba.dk' ? `.${c.domain.replace(/^\./, '')}` : c.domain,
        path: c.path,
        expires: c.expires,
        secure: c.secure,
        httpOnly: c.httpOnly,
      }));
    await saveSession(new CookieJar(cookies));
    log(`Logged in. Saved ${cookies.length} cookies, encrypted.`);
  } finally {
    await ctx.close().catch(() => undefined);
    await rm(profile, { recursive: true, force: true }).catch(() => undefined);
  }
}
