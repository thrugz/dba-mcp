/**
 * Where the session encryption key comes from, first match wins (ported from aula-mcp):
 *
 *   1. DBA_MCP_KEY: 64 hex chars.
 *   2. macOS Keychain item service "dba-mcp", account "session-key". Created on
 *      first use, written through `security -i` on stdin so it never appears in
 *      a process listing.
 *   3. A `key` file (0600) in the config dir, for platforms without a keychain.
 */

import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { DbaError } from '../http.js';
import { paths, readIfExists, writeFileAtomic } from './files.js';

const run = promisify(execFile);
const SERVICE = 'dba-mcp';
const ACCOUNT = 'session-key';

export type KeySource = 'env' | 'keychain' | 'file';

export async function resolveKey(opts: { create: boolean }): Promise<{ source: KeySource; key: Buffer } | undefined> {
  const env = process.env.DBA_MCP_KEY?.trim();
  if (env) {
    if (!/^[0-9a-f]{64}$/i.test(env)) throw new DbaError('DBA_MCP_KEY must be 64 hex characters.');
    return { source: 'env', key: Buffer.from(env, 'hex') };
  }
  if (process.platform === 'darwin' && process.env.DBA_MCP_NO_KEYCHAIN !== '1') {
    const existing = await keychainRead();
    if (existing) return { source: 'keychain', key: existing };
    if (!opts.create) return undefined;
    const key = randomBytes(32);
    await keychainWrite(key);
    return { source: 'keychain', key };
  }
  const fromFile = (await readIfExists(paths.keyFile()))?.toString('utf8').trim();
  if (fromFile && /^[0-9a-f]{64}$/i.test(fromFile)) return { source: 'file', key: Buffer.from(fromFile, 'hex') };
  if (!opts.create) return undefined;
  const key = randomBytes(32);
  await writeFileAtomic(paths.keyFile(), key.toString('hex'));
  return { source: 'file', key };
}

async function keychainRead(): Promise<Buffer | undefined> {
  try {
    const { stdout } = await run('/usr/bin/security', ['find-generic-password', '-s', SERVICE, '-a', ACCOUNT, '-w']);
    const hex = stdout.trim();
    return /^[0-9a-f]{64}$/i.test(hex) ? Buffer.from(hex, 'hex') : undefined;
  } catch (e) {
    const err = e as { code?: number; stderr?: string };
    if (err.code === 44 || /could not be found/i.test(err.stderr ?? '')) return undefined;
    throw new DbaError(`Reading the dba-mcp key from the Keychain failed: ${(err.stderr ?? String(e)).trim()}`);
  }
}

async function keychainWrite(key: Buffer): Promise<void> {
  const command = `add-generic-password -U -s ${SERVICE} -a ${ACCOUNT} -l "dba-mcp session key" -w ${key.toString('hex')}\n`;
  await new Promise<void>((resolve, reject) => {
    const child = spawn('/usr/bin/security', ['-i'], { stdio: ['pipe', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (d: Buffer) => {
      stderr += d.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0 && !/error|fail/i.test(stderr)) resolve();
      else reject(new DbaError(`Saving the dba-mcp key to the Keychain failed: ${stderr.trim() || `exit ${code}`}`));
    });
    child.stdin.end(command);
  });
  if (!(await keychainRead())?.equals(key)) throw new DbaError('Saved the dba-mcp key to the Keychain but could not read it back.');
}
