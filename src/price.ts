/** Price check: summarise asking prices of comparable listings. */

import { formatPrice } from './format.js';
import { Listing, isPlaceholderPrice } from './search.js';

export interface PriceStats {
  count: number;
  min: number;
  p25: number;
  median: number;
  p75: number;
  max: number;
}

export function priceStats(listings: Listing[]): PriceStats | undefined {
  const prices = listings
    .map((l) => l.priceAmount)
    .filter((p): p is number => !isPlaceholderPrice(p))
    .sort((a, b) => a - b);
  if (prices.length === 0) return undefined;
  // Drop extreme outliers (more than 5x the median either way): joke prices and mislabelled bundles.
  const med0 = quantile(prices, 0.5);
  const kept = prices.filter((p) => p <= med0 * 5 && p >= med0 / 5);
  const xs = kept.length >= 3 ? kept : prices;
  return {
    count: xs.length,
    min: xs[0]!,
    p25: quantile(xs, 0.25),
    median: quantile(xs, 0.5),
    p75: quantile(xs, 0.75),
    max: xs[xs.length - 1]!,
  };
}

export function quantile(sorted: number[], q: number): number {
  if (sorted.length === 1) return sorted[0]!;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const v = sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
  return Math.round(v);
}

export function renderStats(s: PriceStats): string {
  return [
    `Asking prices of ${s.count} comparable listings:`,
    `  median ${formatPrice(s.median)} (middle half ${formatPrice(s.p25)} to ${formatPrice(s.p75)})`,
    `  range ${formatPrice(s.min)} to ${formatPrice(s.max)}`,
    'These are asking prices, not sale prices; items that sell fast are under-represented.',
  ].join('\n');
}

/** Words that mark a listing as an accessory or spare part rather than the item itself. */
export const ACCESSORY_WORDS = [
  'rem', 'remme', 'strap', 'armbånd', 'cover', 'covers', 'etui', 'case', 'taske', 'sleeve', 'oplader', 'lader', 'kabel',
  'skærmbeskyttelse', 'beskyttelsesglas', 'panserglas', 'beskyttelse', 'holder', 'stativ', 'dock', 'adapter', 'reservedel',
  'reservedele', 'defekt', 'kasse', 'æske', 'tom æske', 'byttes', 'købes', 'søges',
];

function norm(s: string): string {
  return s.toLowerCase().normalize('NFC');
}

function words(s: string): string[] {
  return norm(s).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

export interface ComparableFilter {
  query?: string;
  mustContain?: string[];
  exclude?: string[];
  dropAccessories?: boolean;
}

/** Keep listings that are the same kind of item: every mustContain term in the title, no excluded word. */
export function filterComparable<T extends { title: string }>(listings: T[], f: ComparableFilter): { kept: T[]; dropped: number } {
  const must = (f.mustContain ?? []).map(norm).filter(Boolean);
  const explicitTexts = [f.query ?? '', ...(f.mustContain ?? [])].map(norm).filter(Boolean);
  const explicitWords = new Set(explicitTexts.flatMap(words));
  const accessories = f.dropAccessories
    ? ACCESSORY_WORDS.filter((a) => (a.includes(' ') ? !explicitTexts.some((t) => t.includes(a)) : !explicitWords.has(a)))
    : [];
  const excl = new Set([...(f.exclude ?? []).map(norm), ...accessories]);
  const kept = listings.filter((l) => {
    const t = norm(l.title);
    const w = words(l.title);
    if (must.some((m) => (m.includes(' ') ? !t.includes(m) : !w.includes(m) && !t.includes(m)))) return false;
    for (const x of excl) if (x.includes(' ') ? t.includes(x) : w.includes(x)) return false;
    return true;
  });
  return { kept, dropped: listings.length - kept.length };
}
