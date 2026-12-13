/** DBA marketplace search through the JSON endpoint the search page itself uses. */

import { Http } from './http.js';
import { formatDate, formatPrice } from './format.js';

export const SEARCH_PATH = '/recommerce/forsale/search/api/search/SEARCH_ID_BAP_COMMON';

export const SORTS = ['RELEVANCE', 'PUBLISHED_DESC', 'PRICE_ASC', 'PRICE_DESC'] as const;
export type Sort = (typeof SORTS)[number];

export const CONDITIONS: Record<string, string> = {
  new: '1', // Helt ny - uåbnet/med prismærke
  like_new: '2', // Som ny - ingen synlige brugsspor
  good: '3', // Brugt - men i god stand
  worn: '4', // Brugt - med synlige brugsspor
  needs_repair: '5', // Skal repareres
};

export const TRADE_TYPES: Record<string, string> = { for_sale: '1', give_away: '2', wanted: '3' };
export const SELLERS: Record<string, string> = { private: '1', dealer: '3' };

export interface SearchInput {
  query?: string;
  category?: string; // filter value, e.g. "0.69", "1.69.3963" or "2.69.3963.257"
  priceFrom?: number;
  priceTo?: number;
  condition?: (keyof typeof CONDITIONS)[];
  seller?: keyof typeof SELLERS;
  tradeType?: keyof typeof TRADE_TYPES;
  location?: string[]; // region "0.200001" or town "1.200001.212620"
  newToday?: boolean;
  sort?: Sort;
  page?: number;
}

export interface RawDoc {
  id: string;
  heading?: string;
  location?: string;
  timestamp?: number;
  price?: { amount?: number; currency_code?: string; price_unit?: string };
  canonical_url?: string;
  trade_type?: string;
  flags?: string[];
  labels?: { id: string; text: string }[];
  image?: { url?: string };
  image_urls?: string[];
  coordinates?: { lat: number; lon: number };
  type?: string;
}

export interface RawFilterItem {
  display_name: string;
  name: string;
  value: string;
  hits?: number;
  selected?: boolean;
  filter_items?: RawFilterItem[];
}

export interface RawFilter {
  display_name: string;
  name: string;
  type: string;
  filter_items?: RawFilterItem[];
  min_value?: number;
  max_value?: number;
  name_from?: string;
  name_to?: string;
}

export interface RawSearch {
  docs: RawDoc[];
  filters: RawFilter[];
  metadata: {
    result_size?: { match_count?: number };
    paging?: { current?: number; last?: number };
    title?: string;
    sort?: string;
    is_end_of_paging?: boolean;
  };
}

export interface Listing {
  id: string;
  title: string;
  price: string;
  priceAmount?: number;
  location?: string;
  published?: string;
  publishedMs?: number;
  seller: 'private' | 'dealer' | 'unknown';
  tradeType?: string;
  url: string;
  image?: string;
}

/** Category values encode their level: "0.x" category, "1.x.y" sub_category, "2.x.y.z" product_category. */
export function categoryParam(value: string): string {
  const level = value.split('.')[0];
  if (level === '0') return 'category';
  if (level === '1') return 'sub_category';
  if (level === '2') return 'product_category';
  throw new Error(`Unknown category value "${value}". Use dba_filters to look up category values.`);
}

export function buildSearchParams(input: SearchInput): URLSearchParams {
  const p = new URLSearchParams();
  if (input.query?.trim()) p.set('q', input.query.trim());
  if (input.category) p.set(categoryParam(input.category), input.category);
  if (input.priceFrom !== undefined) p.set('price_from', String(Math.round(input.priceFrom)));
  if (input.priceTo !== undefined) p.set('price_to', String(Math.round(input.priceTo)));
  for (const c of input.condition ?? []) {
    const v = CONDITIONS[c];
    if (v) p.append('condition', v);
  }
  if (input.seller) p.set('dealer_segment', SELLERS[input.seller]!);
  if (input.tradeType) p.set('trade_type', TRADE_TYPES[input.tradeType]!);
  for (const l of input.location ?? []) p.append('location', l);
  if (input.newToday) p.set('published', '1');
  if (input.sort && input.sort !== 'RELEVANCE') p.set('sort', input.sort);
  if (input.page && input.page > 1) p.set('page', String(input.page));
  return p;
}

export function toListing(d: RawDoc): Listing {
  const flags = d.flags ?? [];
  const amount = d.price?.amount;
  return {
    id: String(d.id),
    title: d.heading?.trim() || '(no title)',
    price: formatPrice(amount, d.price?.price_unit ?? 'kr.'),
    priceAmount: amount,
    location: d.location,
    published: d.timestamp ? formatDate(d.timestamp) : undefined,
    publishedMs: d.timestamp,
    seller: flags.includes('private') ? 'private' : flags.includes('dealer') || flags.includes('company') ? 'dealer' : 'unknown',
    tradeType: d.trade_type,
    url: d.canonical_url ?? `https://www.dba.dk/recommerce/forsale/item/${d.id}`,
    image: d.image?.url,
  };
}

export async function search(http: Http, input: SearchInput, opts: { noCache?: boolean } = {}) {
  const params = buildSearchParams(input);
  const raw = await http.getJson<RawSearch>(`${SEARCH_PATH}?${params}`, opts);
  const docs = (raw.docs ?? []).filter((d) => d && d.id);
  return {
    params,
    webUrl: `https://www.dba.dk/recommerce/forsale/search?${params}`,
    total: raw.metadata?.result_size?.match_count ?? docs.length,
    page: raw.metadata?.paging?.current ?? input.page ?? 1,
    lastPage: raw.metadata?.paging?.last ?? 1,
    title: raw.metadata?.title,
    listings: docs.map(toListing),
    filters: raw.filters ?? [],
  };
}

/** A price DBA shows that is really "no price" (0) or a placeholder (123456789 and the like). */
export function isPlaceholderPrice(amount: number | undefined): boolean {
  return amount === undefined || amount <= 0 || /^(\d)\1{5,}$|^123456/.test(String(amount));
}

export function renderListing(l: Listing): string {
  const bits = [
    isPlaceholderPrice(l.priceAmount) ? `${l.price} (placeholder price)` : l.price,
    l.location,
    l.published,
    l.seller === 'dealer' ? 'dealer' : undefined,
    l.tradeType && l.tradeType !== 'Til salg' ? l.tradeType : undefined,
  ].filter(Boolean);
  return `- [${l.id}] ${l.title} | ${bits.join(' | ')}\n  ${l.url}`;
}

/** Flatten a filter tree for lookups (categories, locations, brands...). */
export function flattenFilter(f: RawFilter, match?: string, limit = 60): string[] {
  const out: string[] = [];
  const needle = match ? fold(match) : undefined;
  const walk = (items: RawFilterItem[] | undefined, depth: number) => {
    for (const it of items ?? []) {
      if (out.length >= limit) return;
      if (!needle || fold(it.display_name).includes(needle)) {
        const hits = it.hits !== undefined && it.hits >= 0 ? ` (${it.hits} hits)` : '';
        out.push(`${'  '.repeat(needle ? 0 : depth)}${it.display_name}: ${it.value}${hits}`);
      }
      walk(it.filter_items, depth + 1);
    }
  };
  walk(f.filter_items, 0);
  return out;
}

function fold(s: string): string {
  return s
    .toLowerCase()
    .replace(/æ/g, 'ae')
    .replace(/ø/g, 'o')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/aa/g, 'a');
}
