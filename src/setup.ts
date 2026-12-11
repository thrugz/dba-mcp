/**
 * `dba-mcp setup`: configures Claude Desktop (preserving existing servers) and
 * optionally runs `dba-mcp login` so non-technical users don't have to edit JSON.
 */

import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DbaError } from './http.js';
import { readIfExists, writeFileAtomic } from './store/files.js';

export interface McpServerEntry {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export interface DesktopConfig {
  mcpServers?: Record<string, McpServerEntry>;
  [k: string]: unknown;
}

export function claudeDesktopConfigPath(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  if (platform === 'darwin') {
    return join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  }
  if (platform === 'win32') {
    const appData = env.APPDATA || join(home, 'AppData', 'Roaming');
    return join(appData, 'Claude', 'claude_desktop_config.json');
  }
  return join(home, '.config', 'Claude', 'claude_desktop_config.json');
}

export function buildServerEntry(opts: { writeEnabled: boolean; useNpx?: boolean; entryScript?: string }): McpServerEntry {
  const entry: McpServerEntry = opts.useNpx
    ? { command: 'npx', args: ['-y', 'dba-mcp'] }
    : { command: process.execPath, args: [opts.entryScript ?? resolve(fileURLToPath(new URL('./index.js', import.meta.url)))] };
  if (opts.writeEnabled) {
    entry.env = { DBA_ENABLE_WRITE: '1' };
  }
  return entry;
}

/** Merge the `dba` server into existing Claude Desktop JSON without disturbing other servers. */
export function mergeDesktopConfig(existingText: string | undefined, entry: McpServerEntry): string {
  let config: DesktopConfig = {};
  if (existingText && existingText.trim()) {
    try {
      const parsed = JSON.parse(existingText);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        config = parsed as DesktopConfig;
      } else {
        throw new DbaError('claude_desktop_config.json does not contain a JSON object.');
      }
    } catch (e) {
      if (e instanceof DbaError) throw e;
      throw new DbaError(`Could not parse existing claude_desktop_config.json: ${(e as Error).message}`);
    }
  }
  const servers = config.mcpServers && typeof config.mcpServers === 'object' ? { ...config.mcpServers } : {};
  servers.dba = entry;
  return `${JSON.stringify({ ...config, mcpServers: servers }, null, 2)}\n`;
}

export interface SetupOptions {
  writeEnabled: boolean;
  useNpx: boolean;
  skipLogin: boolean;
  configPath?: string;
  log?: (s: string) => void;
}

export async function runSetup(opts: SetupOptions): Promise<void> {
  const log = opts.log ?? ((s: string) => process.stderr.write(`${s}\n`));
  const cfgPath = opts.configPath ?? claudeDesktopConfigPath();
  const entry = buildServerEntry({ writeEnabled: opts.writeEnabled, useNpx: opts.useNpx });
  const existing = (await readIfExists(cfgPath))?.toString('utf8');
  const next = mergeDesktopConfig(existing, entry);
  await writeFileAtomic(cfgPath, next);

  log(`Configured Claude Desktop: ${cfgPath}`);
  log(`  command: ${entry.command} ${entry.args.join(' ')}`);
  log(`  write tools: ${opts.writeEnabled ? 'enabled (DBA_ENABLE_WRITE=1)' : 'read-only (pass --write to enable selling & messaging)'}`);

  const codeCmd = opts.useNpx
    ? `claude mcp add dba${opts.writeEnabled ? ' -e DBA_ENABLE_WRITE=1' : ''} -- npx -y dba-mcp`
    : `claude mcp add dba${opts.writeEnabled ? ' -e DBA_ENABLE_WRITE=1' : ''} -- node ${entry.args[0]}`;
  log(`\nFor Claude Code, run:\n  ${codeCmd}`);

  if (!opts.skipLogin) {
    const { loadSession } = await import('./store/session.js');
    const existingSession = await loadSession().catch(() => undefined);
    if (existingSession) {
      log('\nExisting DBA login session found. Run `dba-mcp status` to verify or `dba-mcp login` to refresh.');
    } else {
      log('\nOpening your browser to log in to DBA.dk (close or pass --no-login to skip)...');
      const { login } = await import('./login.js');
      await login(log);
    }
  }

  log('\nDone! Restart Claude Desktop to start using dba-mcp.');
}
