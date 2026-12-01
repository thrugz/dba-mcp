/** Read-only tools on your own DBA account. Need `dba-mcp login`. */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { FACETS, getEditorItem, getMyAd, getStats, listMyAds, renderSummary } from '../account.js';
import { formatDate, formatPrice } from '../format.js';
import { Http } from '../http.js';
import { parseItemId } from '../item.js';
import { fail, ok } from './result.js';

export function registerAccountTools(server: McpServer, http: Http): void {
  server.registerTool(
    'dba_my_ads',
    {
      title: 'My DBA ads',
      description:
        'List the user\'s own DBA ads ("Mine annoncer") with status, price, days left and last edit. ' +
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
        return ok([`${r.total} ads (${status ?? 'ACTIVE'}). Totals: ${counts}.`, ...r.summaries.map(renderSummary)].join('\n'));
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
