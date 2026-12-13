#!/usr/bin/env node
/** Entry point: no arguments runs the MCP server on stdio; otherwise a CLI command. */

import { runStdio } from './server.js';

const HELP = `dba-mcp: MCP server for DBA.dk

  dba-mcp                        run the MCP server on stdio (local, full features)
  dba-mcp setup [--write]        configure Claude Desktop & log in to DBA
                [--npx] [--no-login]
  dba-mcp login                  log in to DBA in your browser and save the session (encrypted)
  dba-mcp status                 show whether a session is saved and still works
  dba-mcp logout                 delete the saved session
  dba-mcp serve-http [--port N] [--host H]
                                 run the public read-only Streamable HTTP server (no login, no PII)
`;

function flagValue(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

async function main(args: string[]): Promise<number> {
  const cmd = args[0] ?? 'serve';
  const rest = args.slice(1);
  switch (cmd) {
    case 'serve':
      await runStdio();
      return -1; // keep running
    case 'serve-http': {
      const { parsePort, runReadOnlyHttp } = await import('./http-server.js');
      let port: number | undefined;
      if (rest.includes('--port')) {
        const portArg = flagValue(rest, '--port');
        if (!portArg || portArg.startsWith('-')) {
          throw new Error('Missing value for --port.');
        }
        port = parsePort(portArg);
      }
      let host: string | undefined;
      if (rest.includes('--host')) {
        const hostArg = flagValue(rest, '--host');
        if (!hostArg || hostArg.startsWith('-')) {
          throw new Error('Missing value for --host.');
        }
        host = hostArg;
      }
      await runReadOnlyHttp({
        ...(port !== undefined ? { port } : {}),
        ...(host !== undefined ? { host } : {}),
      });
      return -1; // keep running
    }
    case 'setup': {
      const { runSetup } = await import('./setup.js');
      await runSetup({
        writeEnabled: rest.includes('--write'),
        useNpx: rest.includes('--npx'),
        skipLogin: rest.includes('--no-login'),
      });
      return 0;
    }
    case 'login': {
      const { login } = await import('./login.js');
      await login();
      return 0;
    }
    case 'logout': {
      const { deleteSession } = await import('./store/session.js');
      await deleteSession();
      process.stderr.write('Deleted the saved DBA session.\n');
      return 0;
    }
    case 'status': {
      const { loadSession } = await import('./store/session.js');
      const s = await loadSession();
      if (!s) {
        process.stderr.write('No saved session. Run `dba-mcp login`.\n');
        return 1;
      }
      const { Http } = await import('./http.js');
      const { StoredSession, listMyAds } = await import('./account.js');
      const { formatDate } = await import('./format.js');
      process.stderr.write(`Session saved ${formatDate(s.savedAt)}.\n`);
      const r = await listMyAds(new Http({ session: new StoredSession() }), { facet: 'ALL', limit: 1 });
      process.stderr.write(`Logged in. ${r.facets.map((f) => `${f.label} ${f.total}`).join(', ')}.\n`);
      return 0;
    }
    case 'help':
    case '--help':
    case '-h':
      process.stdout.write(HELP);
      return 0;
    default:
      process.stderr.write(`Unknown command "${cmd}".\n${HELP}`);
      return 2;
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    if (code >= 0) process.exit(code);
  },
  (e) => {
    process.stderr.write(`dba-mcp: ${(e as Error).message}\n`);
    process.exit(1);
  },
);
