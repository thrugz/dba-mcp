/** Read-only tools: search, listing details, filter lookup, price check. No login needed. */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { Http } from '../http.js';
import { getItem, renderItem } from '../item.js';
import { filterComparable, priceStats, renderStats } from '../price.js';
import { CONDITIONS, SELLERS, SORTS, TRADE_TYPES, flattenFilter, renderListing, search, SearchInput } from '../search.js';
import { ok, fail } from './result.js';

const conditionEnum = z.enum(Object.keys(CONDITIONS) as [string, ...string[]]);

const searchShape = {
  query: z.string().optional().describe('Free text, Danish works best (e.g. "ladcykel", "sofa")'),
  category: z
    .string()
    .optional()
    .describe('Category value from dba_filters, e.g. "0.69" (Sport og friluftsliv) or "2.69.3963.257" (Cykler)'),
  priceFrom: z.number().int().nonnegative().optional().describe('Minimum price in DKK'),
  priceTo: z.number().int().nonnegative().optional().describe('Maximum price in DKK'),
  condition: z
    .array(conditionEnum)
    .optional()
    .describe('new = unopened, like_new = no visible wear, good = used but good, worn = visible wear, needs_repair = needs repair'),
  seller: z.enum(Object.keys(SELLERS) as [string, ...string[]]).optional(),
  tradeType: z.enum(Object.keys(TRADE_TYPES) as [string, ...string[]]).optional().describe('Default: all'),
  location: z
    .array(z.string())
    .optional()
    .describe('Region or town values from dba_filters filter="location", e.g. "0.200001" (København og omegn)'),
  newToday: z.boolean().optional().describe('Only listings published today'),
};

export function registerReadTools(server: McpServer, http: Http): void {
  server.registerTool(
    'dba_search',
    {
      title: 'Search DBA',
      description:
        'Search the DBA.dk marketplace (Markedspladsen). Returns listings with id, title, price, town, publish time (Copenhagen) and link. ' +
        'Use dba_filters first to find category or location values. Prices of 0 or 123456789 are placeholders sellers use.',
      inputSchema: {
        ...searchShape,
        sort: z.enum(SORTS).optional().describe('Default RELEVANCE; PUBLISHED_DESC = newest first'),
        page: z.number().int().min(1).max(50).optional(),
        limit: z.number().int().min(1).max(60).optional().describe('Listings to show, default 20'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        const r = await search(http, args as SearchInput);
        const shown = r.listings.slice(0, args.limit ?? 20);
        const head = `${r.total.toLocaleString('da-DK')} results${r.title ? ` for "${r.title}"` : ''} (page ${r.page} of ${r.lastPage}). Showing ${shown.length}.`;
        return ok([head, ...shown.map(renderListing), `Open on DBA: ${r.webUrl}`].join('\n'));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'dba_get_listing',
    {
      title: 'Get a DBA listing',
      description:
        'Full details of one DBA listing: price, condition and other attributes, the seller\'s description, town, category, last edited, image links. ' +
        'Takes the listing id or its dba.dk URL.',
      inputSchema: { listing: z.string().describe('Listing id (e.g. "12345678") or dba.dk URL') },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ listing }) => {
      try {
        return ok(renderItem(await getItem(http, listing)));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'dba_filters',
    {
      title: 'Look up DBA filter values',
      description:
        'Find the values dba_search needs: categories, locations (regions and towns), brands, with hit counts for the given search. ' +
        'Example: filter="location", match="Aarhus"; or filter="category" with query="barnevogn" to see where those listings sit.',
      inputSchema: {
        filter: z.enum(['category', 'location', 'brand', 'condition', 'shipping_types']),
        match: z.string().optional().describe('Only values whose name contains this text'),
        query: z.string().optional().describe('Search text, so counts and categories reflect it'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ filter, match, query }) => {
      try {
        const r = await search(http, { query });
        const f = r.filters.find((x) => x.name === filter);
        if (!f) return ok(`DBA did not return a "${filter}" filter for this search.`);
        const rows = flattenFilter(f, match, 80);
        if (rows.length === 0) return ok(`No ${filter} values match "${match}".`);
        return ok([`${f.display_name} (${filter}) values:`, ...rows].join('\n'));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'dba_price_check',
    {
      title: 'Price check on DBA',
      description:
        'Summarise asking prices of comparable DBA listings (median, middle half, range) and list a few examples. ' +
        'Use it to suggest a price for something the user wants to sell or buy. Narrow with category and condition for a fair comparison.',
      inputSchema: {
        ...searchShape,
        query: z.string().describe('What the item is, e.g. "Bugaboo Fox 3"'),
        pages: z.number().int().min(1).max(3).optional().describe('Result pages to sample (about 50 each), default 1'),
        mustContain: z
          .array(z.string().min(1).max(40))
          .max(8)
          .optional()
          .describe('Words every compared title must contain, e.g. ["series 5", "44"] to leave out other models and sizes'),
        exclude: z.array(z.string().min(1).max(40)).max(20).optional().describe('Leave out titles with any of these words, e.g. ["40mm"]'),
        dropAccessories: z
          .boolean()
          .optional()
          .describe('Leave out straps, covers, chargers, empty boxes, wanted ads and similar (default true)'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        const { pages = 1, mustContain, exclude, dropAccessories = true, ...input } = args;
        const all = [];
        let total = 0;
        let webUrl = '';
        for (let page = 1; page <= pages; page++) {
          const r = await search(http, { ...(input as SearchInput), tradeType: (input.tradeType as SearchInput['tradeType']) ?? 'for_sale', page });
          total = r.total;
          webUrl = r.webUrl;
          all.push(...r.listings);
          if (page >= r.lastPage) break;
        }
        const { kept, dropped } = filterComparable(all, { query: input.query, mustContain, exclude, dropAccessories });
        const stats = priceStats(kept);
        if (!stats) return ok(`No priced comparable listings (${total} results, ${dropped} left out as accessories or other models). Loosen mustContain or exclude.`);
        const excludedPrices = kept.length - stats.count;
        const notes = [
          dropped ? `${dropped} left out as accessories or other models` : undefined,
          excludedPrices ? `${excludedPrices} without valid price or extreme outliers` : undefined,
        ].filter(Boolean);
        const examples = kept.filter((l) => l.priceAmount && l.priceAmount >= stats.p25 && l.priceAmount <= stats.p75).slice(0, 8);
        return ok(
          [
            `${total.toLocaleString('da-DK')} matching listings, sampled ${all.length}, compared ${stats.count}${notes.length ? ` (${notes.join('; ')})` : ''}.`,
            renderStats(stats),
            '',
            'Examples around the median:',
            ...examples.map(renderListing),
            `Search on DBA: ${webUrl}`,
          ].join('\n'),
        );
      } catch (e) {
        return fail(e);
      }
    },
  );
}
