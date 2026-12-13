/** Read-only and auth tools on your own DBA account. */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { AdSummary, FACETS, StoredSession, getEditorItem, getMyAd, getStats, listMyAds, renderSummary } from '../account.js';
import { formatDate, formatPrice } from '../format.js';
import { Http } from '../http.js';
import { parseItemId } from '../item.js';
import { clearUserIdCache } from '../messages.js';
import { loadSession } from '../store/session.js';
import { fail, ok } from './result.js';

export interface AccountToolsOptions {
  writeEnabled?: boolean;
  session?: StoredSession;
  allowLocalLogin?: boolean;
  loginFn?: (log: (s: string) => void) => Promise<void>;
}

export function summarizeAttention(ads: AdSummary[]): string[] {
  const notes: string[] = [];
  const expiring = ads.filter((a) => a.state.type === 'ACTIVE' && a.daysUntilExpires !== undefined && a.daysUntilExpires <= 7);
  if (expiring.length) {
    notes.push(`Expiring within 7 days (${expiring.length}): ${expiring.map((a) => `[${a.id}] ${a.data.title ?? '(no title)'} (${a.daysUntilExpires}d)`).join(', ')}`);
  }
  const hidden = ads.filter((a) => a.state.type === 'ACTIVE' && a.mode && a.mode !== 'PLAY');
  if (hidden.length) {
    notes.push(`Hidden from search (${hidden.length}): ${hidden.map((a) => `[${a.id}] ${a.data.title ?? '(no title)'}`).join(', ')}`);
  }
  const reviewing = ads.filter((a) => a.review && a.review !== 'APPROVED');
  if (reviewing.length) {
    notes.push(`Under review (${reviewing.length}): ${reviewing.map((a) => `[${a.id}] ${a.data.title ?? '(no title)'} (${a.review})`).join(', ')}`);
  }
  return notes;
}

export function registerAccountTools(server: McpServer, http: Http, opts: AccountToolsOptions = {}): void {
  let loginInFlight = false;

  server.registerTool(
    'dba_status',
    {
      title: 'DBA login & server status',
      description:
        'Check whether a local DBA.dk login session is saved and still valid, and whether write tools (drafting, publishing, editing, messaging) are enabled.',
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () => {
      try {
        const writeLine = `Write tools: ${opts.writeEnabled ? 'enabled (DBA_ENABLE_WRITE=1)' : 'disabled (read-only mode; set DBA_ENABLE_WRITE=1 to draft, publish, edit, or reply)'}`;
        const saved = await loadSession().catch((e) => {
          return { error: (e as Error).message };
        });
        if (!saved) {
          opts.session?.reset();
          clearUserIdCache();
          return ok(
            [
              'Login: not logged in (no saved session).',
              writeLine,
              opts.allowLocalLogin
                ? 'Call dba_login to open your browser and sign in to DBA.dk, or run `dba-mcp login` in a terminal.'
                : 'Run `dba-mcp login` in a terminal to sign in.',
            ].join('\n'),
          );
        }
        if ('error' in saved) {
          return ok([`Login: session file could not be opened (${saved.error}).`, writeLine].join('\n'));
        }
        opts.session?.reset();
        clearUserIdCache();
        try {
          const r = await listMyAds(http, { facet: 'ALL', limit: 1 });
          const counts = r.facets.map((f) => `${f.label} ${f.total}`).join(', ');
          return ok(
            [
              `Login: active (saved ${formatDate(saved.savedAt)}).`,
              `Ads: ${counts}.`,
              writeLine,
            ].join('\n'),
          );
        } catch (e) {
          return ok(
            [
              `Login: session saved ${formatDate(saved.savedAt)}, but DBA rejected it (${(e as Error).message}).`,
              writeLine,
              opts.allowLocalLogin
                ? 'Call dba_login to sign in again, or run `dba-mcp login` in a terminal.'
                : 'Run `dba-mcp login` in a terminal to sign in again.',
            ].join('\n'),
          );
        }
      } catch (e) {
        return fail(e);
      }
    },
  );

  if (opts.allowLocalLogin) {
    server.registerTool(
      'dba_login',
      {
        title: 'Log in to DBA.dk',
        description:
          'Open a local browser window on DBA.dk so the user can log in with their email and one-time code. ' +
          'Cookies are saved locally and encrypted (AES-256-GCM). Only call this when the user asks to log in or after their session expired.',
        inputSchema: {},
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      },
      async () => {
        if (loginInFlight) {
          return ok('A DBA login window is already open. Finish signing in there.');
        }
        loginInFlight = true;
        const logs: string[] = [];
        try {
          const runLogin = opts.loginFn ?? (await import('../login.js')).login;
          await runLogin((line) => logs.push(line));
          opts.session?.reset();
          clearUserIdCache();
          return ok(['Logged in to DBA.dk and saved encrypted session locally.', ...logs].join('\n'));
        } catch (e) {
          return fail(e);
        } finally {
          loginInFlight = false;
        }
      },
    );
  }

  server.registerTool(
    'dba_my_ads',
    {
      title: 'My DBA ads',
      description:
        'List the user\'s own DBA ads ("Mine annoncer") with status, price, days left and last edit, plus highlights for ads expiring soon or hidden. ' +
        'status: ACTIVE (default), DRAFT (Kladde: unpublished drafts), EXPIRED (Udløbet), DISPOSED (Afsluttet: sold or ended), ALL.',
      inputSchema: {
        status: z.enum(FACETS).optional(),
        search: z.string().optional().describe('Text in the ad'),
        limit: z.number().int().min(1).max(50).optional(),
        offset: z.number().int().min(0).optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ status, search, limit, offset }) => {
      try {
        const r = await listMyAds(http, { facet: status ?? 'ACTIVE', search, limit, offset });
        const counts = r.facets.map((f) => `${f.label} ${f.total}`).join(', ');
        if (r.summaries.length === 0) return ok(`No ads with status ${status ?? 'ACTIVE'}. Totals: ${counts}.`);
        const attention = summarizeAttention(r.summaries);
        const parts = [`${r.total} ads (${status ?? 'ACTIVE'}). Totals: ${counts}.`, ...r.summaries.map(renderSummary)];
        if (attention.length) {
          parts.push('', 'Needs attention:', ...attention.map((n) => `- ${n}`));
        }
        return ok(parts.join('\n'));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'dba_my_ad',
    {
      title: 'One of my DBA ads',
      description:
        'Everything about one of the user\'s own ads: status, dates, the full text, price, category and condition codes, postcode, images, ' +
        'statistics (clicks, contacts, favourites, visitors) and which actions DBA allows right now.',
      inputSchema: { ad: z.string().describe('Ad id or dba.dk URL') },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ ad }) => {
      try {
        const id = parseItemId(ad);
        const summary = await getMyAd(http, id);
        const item = await getEditorItem(http, id).catch(() => undefined);
        const stats = await getStats(http, id).catch(() => undefined);
        const d = item?.data;
        const lines = [
          `# ${d?.title ?? summary.data.title}`,
          renderSummary(summary),
          summary.created ? `Created: ${formatDate(Date.parse(summary.created))}` : undefined,
          summary.expires ? `Expires: ${formatDate(Date.parse(summary.expires))}` : undefined,
          d ? `Price: ${formatPrice(d.price?.price_amount)} | trade type ${d.trade_type ?? '?'} | category ${d.category ?? '?'} | condition ${d.condition ?? '?'}` : undefined,
          d?.address ? `Location: ${d.address.postalcode ?? ''} ${d.address.postalname ?? ''}` : undefined,
          d?.image ? `Images: ${d.image.length}` : undefined,
          stats && Object.keys(stats).length ? `Statistics: ${Object.entries(stats).map(([k, v]) => `${k} ${v}`).join(', ')}` : undefined,
          `Actions DBA allows now: ${summary.actions.map((a) => `${a.name} (${a.label})`).join(', ')}`,
          '',
          '## Description',
          d?.description ?? '(could not load)',
        ];
        return ok(lines.filter((l) => l !== undefined).join('\n'));
      } catch (e) {
        return fail(e);
      }
    },
  );
}
