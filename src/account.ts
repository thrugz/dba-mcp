/**
 * The logged-in side of DBA: your own ads ("Mine annoncer"), their statistics,
 * the ad actions (sold, hide, delete) and the ad editor. These are the same
 * endpoints DBA's own web pages call.
 */

import * as cheerio from 'cheerio';
import { formatDate, formatPrice } from './format.js';
import { DbaError, Http, SessionProvider } from './http.js';
import { CookieJar, loadSession, saveSession } from './store/session.js';

/** Lazily loads the encrypted session and writes it back when DBA refreshes cookies. */
export class StoredSession implements SessionProvider {
  private jar?: CookieJar;
  private loaded = false;

  async cookieHeader(url: string): Promise<string | undefined> {
    if (!this.loaded || !this.jar) {
      this.jar = (await loadSession())?.jar;
      this.loaded = true;
    }
    return this.jar?.header(url);
  }

  async onSetCookie(url: string, lines: string[]): Promise<void> {
    if (this.jar?.update(url, lines)) await saveSession(this.jar);
  }

  /** Drop the in-memory jar so the next request re-reads session.enc from disk. */
  reset(): void {
    this.jar = undefined;
    this.loaded = false;
  }
}

export const FACETS = ['ACTIVE', 'DRAFT', 'EXPIRED', 'DISPOSED', 'ALL'] as const;
export type Facet = (typeof FACETS)[number];

export interface AdAction {
  name: string; // DISPOSE, EDIT, OBJECT_PAGE, PAUSE, STATISTICS, DELETE, ...
  label: string;
  method: string;
  url: string;
  path: string;
}

export interface AdSummary {
  id: number;
  state: { type: string; label: string };
  mode?: string; // PLAY = visible
  created?: string;
  updated?: string;
  expires?: string;
  daysUntilExpires?: number;
  review?: string;
  actions: AdAction[];
  data: { title?: string; subtitle?: string; image?: string };
}

interface SummaryResponse {
  total: number;
  facets: { name: string; label: string; total: number }[];
  summaries: AdSummary[];
}

export interface EditorItem {
  data: {
    title?: string;
    description?: string;
    price?: { price_amount?: number };
    trade_type?: string;
    category?: number;
    condition?: number;
    address?: { postalcode?: string; postalname?: string; country?: string };
    image?: { uri: string }[];
    [k: string]: unknown;
  };
  etag: string;
  violations?: Violation[];
  model?: string;
}

export interface Violation {
  id?: string;
  field?: string;
  detail?: string;
  message?: string;
  [k: string]: unknown;
}

export function parseJson<T>(text: string, what: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new DbaError(`DBA returned something unexpected for ${what}.`);
  }
}

function check(status: number, text: string, what: string): void {
  if (status >= 200 && status < 300) return;
  if (status === 404) throw new DbaError(`${what}: not found. Is this one of your own ads?`, 404);
  if (status === 403) throw new DbaError(`${what}: DBA refused (403). It may not be your ad, or the login is stale.`, 403);
  throw new DbaError(`${what}: DBA answered ${status}. ${text.slice(0, 200)}`, status);
}

export async function listMyAds(http: Http, opts: { facet?: Facet; search?: string; limit?: number; offset?: number } = {}) {
  const p = new URLSearchParams({ limit: String(opts.limit ?? 30), offset: String(opts.offset ?? 0) });
  if (opts.search) p.set('search', opts.search);
  if (opts.facet) p.set('facet', opts.facet);
  const r = await http.authed('GET', `/my-items/api/summary?${p}`);
  check(r.status, r.text, 'Listing your ads');
  return parseJson<SummaryResponse>(r.text, 'your ads');
}

export async function getMyAd(http: Http, id: string): Promise<AdSummary> {
  const r = await http.authed('GET', `/my-items/api/single?adId=${encodeURIComponent(id)}`);
  check(r.status, r.text, `Ad ${id}`);
  return parseJson<AdSummary>(r.text, `ad ${id}`);
}

export function renderSummary(a: AdSummary): string {
  const bits = [
    a.state.label,
    a.mode && a.mode !== 'PLAY' ? 'hidden from search' : undefined,
    a.daysUntilExpires !== undefined && a.state.type === 'ACTIVE' ? `${a.daysUntilExpires} days left` : undefined,
    a.updated ? `edited ${formatDate(Date.parse(a.updated))}` : undefined,
    a.review && a.review !== 'APPROVED' ? `review: ${a.review}` : undefined,
  ].filter(Boolean);
  return `- [${a.id}] ${a.data.title ?? '(no title)'} | ${a.data.subtitle ?? ''}\n  ${bits.join(' | ')}\n  https://www.dba.dk/recommerce/forsale/item/${a.id}`;
}

/** The CSRF token DBA's My items page embeds; needed for ad actions. */
export async function csrfToken(http: Http): Promise<string> {
  const r = await http.authed('GET', '/my-items', { accept: 'text/html' });
  check(r.status, '', 'Opening My items');
  const m = r.text.match(/"csrfToken"\s*:\s*"([^"]+)"/);
  if (!m) throw new DbaError('Could not find the security token on My items (page changed, or not logged in).');
  return m[1]!;
}

/** Friendly action names and the DBA action names they map to, in order of preference. */
// Mapped 09/12 2026 from /my-items/api/summary. What DBA offers per state:
//   active (mode PLAY): DISPOSE (PUT /items/<id>/dispose-and-pause), PAUSE (PUT /items/<id>/pause),
//                       EDIT, OBJECT_PAGE, STATISTICS, DELETE (DELETE /items/<id>)
//   sold (DISPOSED):    UNDISPOSE (DELETE /items/<id>/undispose-and-play), EDIT, OBJECT_PAGE, STATISTICS, DELETE
//   expired:            DISPOSE, EDIT, OBJECT_PAGE, STATISTICS, DELETE (no renew action; DBA renews via the editor)
//   draft:              EDIT ("Færdiggør annonce"), DELETE
// The action that shows a hidden ad again has not been seen yet; the names below are DBA's likely ones,
// and dba_ad_action lists what DBA actually offers when none of them match.
export const ACTIONS: Record<string, { names: string[]; describe: string }> = {
  sold: { names: ['DISPOSE'], describe: 'mark as sold (it leaves search and moves to "Afsluttet")' },
  unsold: { names: ['UNDISPOSE'], describe: 'undo "sold": the ad goes back in search' },
  hide: { names: ['PAUSE'], describe: 'hide from search results (can be shown again)' },
  unhide: { names: ['PLAY', 'UNPAUSE', 'RESUME'], describe: 'show in search results again' },
  delete: { names: ['DELETE'], describe: 'delete the ad permanently' },
};

export function pickAction(ad: AdSummary, wanted: string): AdAction | undefined {
  const names = ACTIONS[wanted]?.names ?? [wanted.toUpperCase()];
  for (const n of names) {
    const a = ad.actions.find((x) => x.name === n);
    if (a) return a;
  }
  return undefined;
}

export async function performAction(http: Http, ad: AdSummary, action: AdAction): Promise<void> {
  if (!/^(PUT|POST|DELETE)$/i.test(action.method)) throw new DbaError(`${action.name} is not an action DBA lets you perform here.`);
  if (!/^\/items\/\d+(\/[a-z-]+)?$/.test(action.path)) throw new DbaError(`Unexpected action path from DBA: ${action.path}`);
  const token = await csrfToken(http);
  const r = await http.authed(action.method, `/my-items/api/action${action.path}`, { headers: { 'CSRF-Token': token } });
  check(r.status, r.text, `${action.label} on ad ${ad.id}`);
}

export interface AdStats {
  [label: string]: number;
}

const STAT_LABELS = [
  'Klik i alt',
  'Kontakter',
  'Gemt som favorit',
  'Klik som et resultat af ekstra synlighed',
  'E-mailnotifikationer',
  'Push-notifikationer',
  'Annoncens besøgende',
];

export function parseStats(html: string): AdStats {
  const $ = cheerio.load(html.replace(/<template\b[^>]*>/gi, '').replace(/<\/template>/gi, ''));
  const text = $('main').text().replace(/\s+/g, ' ');
  const out: AdStats = {};
  for (const label of STAT_LABELS) {
    const re = new RegExp(`${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*([\\d.]+)`);
    const m = text.match(re);
    if (m) out[label] = Number(m[1]!.replace(/\./g, ''));
  }
  return out;
}

export async function getStats(http: Http, id: string): Promise<AdStats> {
  const r = await http.authed('GET', `/recommerce/statistics/${encodeURIComponent(id)}`, { accept: 'text/html' });
  check(r.status, '', `Statistics for ad ${id}`);
  return parseStats(r.text);
}

// ---- Ad editor -------------------------------------------------------------

const EDITOR = '/recommerce/create/api/item';

export async function getEditorItem(http: Http, id: string): Promise<EditorItem> {
  const r = await http.authed('GET', `${EDITOR}/${encodeURIComponent(id)}`);
  check(r.status, r.text, `Loading ad ${id} for editing`);
  return parseJson<EditorItem>(r.text, `ad ${id}`);
}

export interface Changes {
  title?: string;
  description?: string;
  price?: number;
}

export function applyChanges(data: EditorItem['data'], c: Changes): EditorItem['data'] {
  const next = structuredClone(data);
  if (c.title !== undefined) next.title = c.title;
  if (c.description !== undefined) next.description = c.description;
  if (c.price !== undefined) next.price = { ...(next.price ?? {}), price_amount: c.price };
  return next;
}

export function describeChanges(before: EditorItem['data'], c: Changes): string[] {
  const lines: string[] = [];
  if (c.title !== undefined && c.title !== before.title) lines.push(`Title: "${before.title}" → "${c.title}"`);
  if (c.price !== undefined && c.price !== before.price?.price_amount)
    lines.push(`Price: ${formatPrice(before.price?.price_amount)} → ${formatPrice(c.price)}`);
  if (c.description !== undefined && c.description !== before.description)
    lines.push(`Description: replaced (${before.description?.length ?? 0} → ${c.description.length} characters)\n---\n${c.description}\n---`);
  return lines;
}

/** Dry run: DBA checks the edited ad and returns violations without saving. */
export async function validateEdit(http: Http, id: string, item: EditorItem, data: EditorItem['data']): Promise<Violation[]> {
  const r = await http.authed('PUT', `${EDITOR}/${encodeURIComponent(id)}/validate`, {
    headers: { 'E-Tag': item.etag, referer: `https://www.dba.dk/recommerce/create/${id}` },
    body: JSON.stringify(data),
  });
  check(r.status, r.text, `Checking the edit of ad ${id}`);
  return parseJson<{ violations?: Violation[] }>(r.text, 'the edit check').violations ?? [];
}

export async function saveEdit(http: Http, id: string, item: EditorItem, data: EditorItem['data']) {
  const r = await http.authed('PUT', `${EDITOR}/${encodeURIComponent(id)}`, {
    headers: { 'E-Tag': item.etag, referer: `https://www.dba.dk/recommerce/create/${id}` },
    body: JSON.stringify({ commit: true, data, itemState: 'edit' }),
  });
  if (r.status === 412) throw new DbaError('The ad changed since it was loaded. Try again.', 412);
  const res = r.text ? parseJson<{ violations?: Violation[]; redirectUrl?: string; requiredVerification?: boolean }>(r.text, 'the save') : {};
  if (r.status === 409) return { saved: false, violations: res.violations ?? [], redirectUrl: undefined };
  check(r.status, r.text, `Saving ad ${id}`);
  if (res.requiredVerification) throw new DbaError('DBA wants you to verify your account before this change. Do it once on dba.dk.');
  return { saved: (res.violations ?? []).length === 0, violations: res.violations ?? [], redirectUrl: res.redirectUrl };
}

export function renderViolations(v: Violation[]): string {
  return v.map((x) => `- ${x.field ?? x.id ?? 'field'}: ${x.detail ?? x.message ?? JSON.stringify(x)}`).join('\n');
}
