#!/usr/bin/env node
/** Entry point: no arguments runs the MCP server on stdio; otherwise a CLI command. */

import { runStdio } from './server.js';

const HELP = `dba-mcp: MCP server for DBA.dk

  dba-mcp            run the MCP server on stdio
  dba-mcp login      log in to DBA in Chrome and save the session (encrypted)
  dba-mcp status     show whether a session is saved and still works
  dba-mcp logout     delete the saved session
`;

async function main(args: string[]): Promise<number> {
  const cmd = args[0] ?? 'serve';
  switch (cmd) {
    case 'serve':
      await runStdio();
      return -1; // keep running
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
