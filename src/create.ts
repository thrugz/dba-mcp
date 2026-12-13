/**
 * Creating a new ad ("Ny annonce" on Markedspladsen), the way DBA's own web app does it:
 *
 * 1. POST /create-item/start/podium-resource/ad-insertion-frontpage-private-podlet/api/create
 *    (form field adType=recommerce) creates an empty private draft and redirects to
 *    /recommerce/create/<id>.
 * 2. Images: POST /recommerce/create/api/image/<id>?type=<mime>&size=<bytes>, multipart field
 *    "image"; the answer's data.path/width/height go into data.image[] as {uri, width, height}.
 * 3. PUT /recommerce/create/api/item/<id> with {commit: false, data, itemState: "draft"} saves the
 *    draft; PUT .../validate is the dry run.
 * 4. Publishing is the same PUT with commit: true. DBA answers with redirectUrl when it took it.
 *
 * A draft is only visible to the user (My items, "Kladde") until it is published.
 */

import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, extname, isAbsolute, join } from 'node:path';
import * as cheerio from 'cheerio';
import { EditorItem, getEditorItem, parseJson, renderViolations, Violation } from './account.js';
import { formatPrice } from './format.js';
import { DbaError, Http } from './http.js';

const EDITOR = '/recommerce/create/api/item';
const CREATE = '/create-item/start/podium-resource/ad-insertion-frontpage-private-podlet/api/create';

export const IMAGE_TYPES: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.avif': 'image/avif',
};
export const MAX_IMAGES = 30;
const MAX_IMAGE_BYTES = 25 * 1024 * 1024;

export interface DraftInput {
  title?: string;
  description?: string;
  price?: number;
  giveaway?: boolean;
  category?: string | number;
  attributes?: Record<string, string | number>;
  postalcode?: string;
}

/** Category from dba_filters ("2.93.3215.43") or a bare editor id ("43"): the editor wants the last number. */
export function editorCategory(c: string | number): number {
  const s = String(c).trim();
  const m = s.match(/^(?:[0-2]\.)?(?:\d+\.)*(\d+)$/);
  if (!m) throw new DbaError(`"${c}" is not a DBA category. Use a value from dba_filters, e.g. "2.93.3215.43".`);
  return Number(m[1]);
}

/** Make a new empty draft. Returns its id. */
export async function newDraft(http: Http): Promise<string> {
  const r = await http.authed('POST', CREATE, {
    body: 'adType=recommerce',
    headers: { 'content-type': 'application/x-www-form-urlencoded', referer: 'https://www.dba.dk/create-item/start' },
    accept: 'text/html',
  });
  const m = r.url.match(/\/recommerce\/create\/(\d{5,})/);
  if (!m) throw new DbaError(`DBA did not open a new draft (${r.status}). The create page may have changed.`);
  return m[1]!;
}

export function applyDraft(data: EditorItem['data'], d: DraftInput): EditorItem['data'] {
  const next = structuredClone(data);
  if (d.giveaway !== undefined) next.trade_type = d.giveaway ? 'GIVEAWAY' : 'SELL';
  if (d.title !== undefined) next.title = d.title;
  if (d.description !== undefined) next.description = d.description;
  if (d.price !== undefined) next.price = { ...(next.price ?? {}), price_amount: d.price };
  if (next.trade_type === 'GIVEAWAY') delete next.price;
  if (d.category !== undefined) next.category = editorCategory(d.category);
  if (d.postalcode !== undefined) next.address = { postalcode: d.postalcode, country: 'DK' };
  for (const [k, v] of Object.entries(d.attributes ?? {})) {
    if (!/^[a-z][a-z0-9_]{1,60}$/.test(k) || ['title', 'description', 'price', 'category', 'image', 'address', 'trade_type'].includes(k)) {
      throw new DbaError(`"${k}" is not an ad attribute. Use the field names the draft preview lists.`);
    }
    if (v === '' || v === null) delete next[k];
    else next[k] = typeof v === 'number' || !/^\d+$/.test(v) ? v : Number(v);
  }
  return next;
}

async function putDraft(http: Http, id: string, etag: string, data: EditorItem['data'], commit: boolean) {
  const r = await http.authed('PUT', `${EDITOR}/${id}`, {
    headers: { 'E-Tag': etag, referer: `https://www.dba.dk/recommerce/create/${id}` },
    body: JSON.stringify({ commit, data, itemState: 'draft' }),
  });
  if (r.status === 412) throw new DbaError('The draft changed since it was loaded (open in a browser?). Try again.', 412);
  const res = r.text ? parseJson<{ violations?: Violation[]; redirectUrl?: string; requiredVerification?: boolean; etag?: string }>(r.text, 'the draft') : {};
  if (r.status === 409) return { ok: false, status: r.status, violations: res.violations ?? [], res };
  if (r.status < 200 || r.status >= 300) throw new DbaError(`DBA did not save the draft (${r.status}).`, r.status);
  if (res.requiredVerification) throw new DbaError('DBA wants you to verify your account (MitID) before publishing. Do it once on dba.dk.');
  return { ok: (res.violations ?? []).length === 0, status: r.status, violations: res.violations ?? [], res };
}

export async function saveDraft(http: Http, id: string, data: EditorItem['data']): Promise<void> {
  const item = await getEditorItem(http, id);
  const res = await putDraft(http, id, item.etag, data, false);
  if (!res.ok) {
    const details = res.violations.length ? `:\n${renderViolations(res.violations)}` : '.';
    throw new DbaError(`DBA did not save the draft (${res.status})${details}`, res.status);
  }
}

export async function validateDraft(http: Http, id: string): Promise<{ item: EditorItem; violations: Violation[] }> {
  const item = await getEditorItem(http, id);
  const r = await http.authed('PUT', `${EDITOR}/${id}/validate`, {
    headers: { 'E-Tag': item.etag, referer: `https://www.dba.dk/recommerce/create/${id}` },
    body: JSON.stringify(item.data),
  });
  if (r.status < 200 || r.status >= 300) throw new DbaError(`DBA could not check the draft (${r.status}).`, r.status);
  return { item, violations: parseJson<{ violations?: Violation[] }>(r.text, 'the draft check').violations ?? [] };
}

/** Expand folders to the image files in them (sorted by name); files stay in the order given. */
export async function expandImagePaths(paths: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const p of paths) {
    if (!isAbsolute(p)) throw new DbaError(`Image path must be absolute: ${p}`);
    const s = await stat(p).catch(() => undefined);
    if (!s) throw new DbaError(`Image not found: ${p}`);
    if (s.isDirectory()) {
      const names = (await readdir(p))
        .filter((n) => !n.startsWith('.') && IMAGE_TYPES[extname(n).toLowerCase()])
        .sort((a, b) => a.localeCompare(b, 'da', { numeric: true }));
      if (names.length === 0) throw new DbaError(`No images (jpg, png, gif, webp, heic, avif) in ${p}`);
      for (const n of names) {
        const full = join(p, n);
        const fs = await stat(full).catch(() => undefined);
        if (!fs?.isFile()) throw new DbaError(`Image not found: ${full}`);
        if (fs.size > MAX_IMAGE_BYTES) throw new DbaError(`Image too large (over 25 MB): ${n}`);
        out.push(full);
      }
    } else {
      if (!s.isFile()) throw new DbaError(`Image not found: ${p}`);
      if (!IMAGE_TYPES[extname(p).toLowerCase()]) {
        throw new DbaError(`Not a supported image (jpg, png, gif, webp, heic, avif): ${basename(p)}`);
      }
      if (s.size > MAX_IMAGE_BYTES) throw new DbaError(`Image too large (over 25 MB): ${basename(p)}`);
      out.push(p);
    }
  }
  if (out.length > MAX_IMAGES) throw new DbaError(`At most ${MAX_IMAGES} images (found ${out.length}).`);
  return out;
}

/** Upload local image files to a draft. Returns the image entries in the order given. */
export async function uploadImages(http: Http, id: string, paths: string[]): Promise<{ uri: string; width?: number; height?: number }[]> {
  if (paths.length > MAX_IMAGES) throw new DbaError(`At most ${MAX_IMAGES} images.`);
  const out: { uri: string; width?: number; height?: number }[] = [];
  for (const p of paths) {
    if (!isAbsolute(p)) throw new DbaError(`Image path must be absolute: ${p}`);
    const type = IMAGE_TYPES[extname(p).toLowerCase()];
    if (!type) throw new DbaError(`Not a supported image (jpg, png, gif, webp, heic, avif): ${basename(p)}`);
    const s = await stat(p).catch(() => undefined);
    if (!s?.isFile()) throw new DbaError(`Image not found: ${p}`);
    if (s.size > MAX_IMAGE_BYTES) throw new DbaError(`Image too large (over 25 MB): ${basename(p)}`);
    const form = new FormData();
    form.append('image', new Blob([await readFile(p)], { type }), basename(p));
    const q = new URLSearchParams({ type, size: String(s.size) });
    const r = await http.authed('POST', `/recommerce/create/api/image/${id}?${q}`, {
      body: form,
      headers: { referer: `https://www.dba.dk/recommerce/create/${id}` },
    });
    const res = r.status >= 200 && r.status < 300 ? parseJson<{ data?: { path?: string; width?: number; height?: number } }>(r.text, 'the image upload') : {};
    if (!res.data?.path) throw new DbaError(`DBA did not take the image ${basename(p)} (${r.status}).`, r.status);
    out.push({ uri: res.data.path, width: res.data.width, height: res.data.height });
  }
  return out;
}

export interface FieldOption {
  value: string;
  label: string;
}
export interface FormField {
  name: string;
  label: string;
  value: string;
  options: FieldOption[];
}

/** The category-specific choice fields (brand, condition, size, ...) DBA renders for this draft's category. */
export function parseFormFields(html: string): FormField[] {
  const $ = cheerio.load(html);
  const fields: FormField[] = [];
  $('w-select[id$="-select"], select[id$="-select"]').each((_, el) => {
    const name = ($(el).attr('id') ?? '').replace(/-select$/, '');
    if (!/^[a-z][a-z0-9_]+$/.test(name)) return;
    const options = $(el)
      .find('option')
      .toArray()
      .map((o) => ({ value: $(o).attr('value') ?? '', label: $(o).text().trim() }))
      .filter((o) => o.value !== '');
    fields.push({ name, label: $(el).attr('aria-label') ?? name, value: $(el).attr('value') ?? '', options });
  });
  return fields;
}

export async function formFields(http: Http, id: string): Promise<FormField[]> {
  const r = await http.authed('GET', `/recommerce/create/${id}`, { accept: 'text/html' });
  if (r.status !== 200) return [];
  return parseFormFields(r.text);
}

export function renderFields(fields: FormField[]): string {
  if (fields.length === 0) return '';
  return fields
    .map((f) => {
      const opts = f.options.slice(0, 40).map((o) => `${o.value}=${o.label}`).join(', ');
      const more = f.options.length > 40 ? `, ... (${f.options.length - 40} more)` : '';
      const cur = f.value ? ` (now ${f.options.find((o) => o.value === f.value)?.label ?? f.value})` : '';
      return `- ${f.name} "${f.label}"${cur}: ${opts}${more}`;
    })
    .join('\n');
}

export function renderDraft(id: string, data: EditorItem['data'], fields: FormField[] = []): string {
  const label = (name: string, v: unknown) => fields.find((f) => f.name === name)?.options.find((o) => o.value === String(v))?.label;
  const core = new Set(['title', 'description', 'price', 'trade_type', 'category', 'image', 'address', 'edited_by_system_tmp']);
  const attrs = Object.entries(data)
    .filter(([k]) => !core.has(k))
    .map(([k, v]) => `${k}: ${label(k, v) ?? (typeof v === 'object' ? JSON.stringify(v) : String(v))}`);
  return [
    `Draft ${id} (private until published)`,
    `Title: ${data.title ?? '(none)'}`,
    data.trade_type === 'GIVEAWAY' ? 'Price: give away (gives væk)' : `Price: ${formatPrice(data.price?.price_amount)}`,
    `Category: ${data.category ?? '(none)'}`,
    attrs.length ? `Details: ${attrs.join(' | ')}` : undefined,
    `Location: ${[data.address?.postalcode, data.address?.postalname].filter(Boolean).join(' ') || '(none)'}`,
    `Images: ${data.image?.length ?? 0}`,
    'Description:',
    '---',
    data.description ?? '(none)',
    '---',
  ]
    .filter((x) => x !== undefined)
    .join('\n');
}

/** Publish the draft exactly as stored. */
export async function publishDraft(http: Http, id: string) {
  const item = await getEditorItem(http, id);
  const r = await putDraft(http, id, item.etag, item.data, true);
  return { published: r.ok, violations: r.violations, redirectUrl: r.res.redirectUrl, data: item.data };
}

/*
 * After the commit, DBA's web app takes a new ad through two more pages before it is live
 * (mapped 09/12 2026 on a real ad):
 *
 * 1. Delivery ("Fiks færdig fragt og betaling", /recommerce/delivery/<id>):
 *    POST /recommerce/delivery/api/delivery?finnkode=<id> with JSON {meetup: true, shipping: false}
 *    for pick-up only ("Jeg kan ikke sende varen"). DBA shipping ("Fiks færdig", mapped 09/12 2026 on a
 *    throwaway draft) sends {meetup, shipping: true, sellerPaysShipping, buyNow, shippingInfo: {size,
 *    address, streetName, streetNo, city, postalCode, floorType, floorNo, flatNo, houseType,
 *    deliveryPointId, hasHousehold, saveAddress, name, phoneNumber}}. size is XSMALL..XLARGE. The
 *    seller's saved name, phone and address come from the delivery page itself: <main
 *    id="tjt-ad-delivery-layout" data-props='{json}'>, uiText.sections.shipping.address, next to the
 *    carriers (providers.options: DAO, Bring, PostNord with the buyer's price for the current size).
 *    GET /recommerce/delivery/api/redirect/shipping/next/<id> then gives {relativeUrl} of the next page.
 * 2. Package (/recommerce/choose-products?adId=<id>): the page embeds its data as base64 JSON in
 *    <div id="app" data-config='...'>: props.csrfToken, props.choices (packages, each with
 *    externalId, specificationUrn, price.rawActual) and props.purchasedChoice once one is chosen.
 *    POST /recommerce/choose-products/api/ordernow?adId=<id>&productSpecificationUrns=<urn> with
 *    header x-csrf-token orders it. Only the free package ("recommerce-basic", 0 kr) is ever ordered here.
 */

export interface PackageChoice {
  heading?: string;
  externalId?: string;
  specificationUrn: string;
  purchasable?: boolean;
  price?: { actual?: string; rawActual?: number };
  upsellChoices?: PackageChoice[];
}
export interface ChooseProductsConfig {
  props?: { csrfToken?: string; choices?: PackageChoice[]; purchasedChoice?: PackageChoice | null };
}

export async function setPickupOnly(http: Http, id: string): Promise<void> {
  const r = await http.authed('POST', `/recommerce/delivery/api/delivery?finnkode=${id}`, {
    body: JSON.stringify({ meetup: true, shipping: false }),
    headers: { referer: `https://www.dba.dk/recommerce/delivery/${id}?editMode=false` },
  });
  if (r.status < 200 || r.status >= 300) throw new DbaError(`DBA did not take the delivery choice (${r.status}).`, r.status);
}

export const PACKAGE_SIZES = ['XSMALL', 'SMALL', 'MEDIUM', 'LARGE', 'XLARGE'] as const;
export type PackageSize = (typeof PACKAGE_SIZES)[number];
export const PACKAGE_SIZE_TEXT: Record<PackageSize, string> = {
  XSMALL: 'Ekstra lille: up to 3 kg, 45 x 30 x 15 cm',
  SMALL: 'Lille: up to 5 kg, 50 x 40 x 20 cm',
  MEDIUM: 'Mellem: up to 10 kg, 50 x 40 x 20 cm',
  LARGE: 'Stor: up to 15 kg, 80 x 50 x 30 cm',
  XLARGE: 'Ekstra stor: up to 20 kg, 100 x 50 x 40 cm',
};

export interface ShippingOptions {
  size: PackageSize;
  /** "Fast pris eller modtag bud" (true, DBA's default) or "Modtag kun bud" (false). */
  buyNow?: boolean;
  /** "Betal fragten for køber": the shipping is taken off the sale price. Off unless asked for. */
  sellerPaysShipping?: boolean;
  /** Also allow pick-up / direct deals next to DBA shipping. */
  alsoPickup?: boolean;
}

export interface SellerAddress {
  name?: string;
  phoneNumber?: string;
  address?: string;
  streetName?: string;
  streetNo?: string;
  houseType?: string;
  floorNo?: number;
  floorType?: string;
  flatNo?: number;
  deliveryPointId?: number;
  postalCode?: string;
  city?: string;
}
export interface Carrier {
  name?: string;
  product?: string;
  title?: string;
  text?: string;
}
export interface DeliveryPage {
  address?: SellerAddress;
  carriers: Carrier[];
  context?: Record<string, unknown>;
}

/** Read the seller's saved shipping details and the carriers from DBA's delivery page. */
export function parseDeliveryPage(html: string): DeliveryPage | undefined {
  const raw = cheerio.load(html)('main#tjt-ad-delivery-layout').attr('data-props');
  if (!raw) return undefined;
  try {
    const props = JSON.parse(raw) as {
      uiText?: { context?: Record<string, unknown>; sections?: { shipping?: { address?: SellerAddress; providers?: { options?: Carrier[] } } } };
    };
    const sh = props.uiText?.sections?.shipping;
    return { address: sh?.address, carriers: sh?.providers?.options ?? [], context: props.uiText?.context };
  } catch {
    return undefined;
  }
}

export async function deliveryPage(http: Http, id: string): Promise<DeliveryPage> {
  const r = await http.authed('GET', `/recommerce/delivery/${id}?editMode=false`, { accept: 'text/html' });
  const page = r.status === 200 ? parseDeliveryPage(r.text) : undefined;
  if (!page) throw new DbaError('Could not read DBA\'s delivery page (it may have changed).');
  return page;
}

/** What is missing before DBA shipping can be used (DBA needs name, mobile number and full address). */
export function missingShippingDetails(a: SellerAddress | undefined): string[] {
  const need: [keyof SellerAddress, string][] = [
    ['name', 'name'],
    ['phoneNumber', 'mobile number'],
    ['address', 'street address'],
    ['postalCode', 'postal code'],
    ['city', 'city'],
  ];
  return need.filter(([k]) => !String(a?.[k] ?? '').trim()).map(([, label]) => label);
}

export function shippingPayload(opts: ShippingOptions, a: SellerAddress) {
  return {
    meetup: opts.alsoPickup ?? false,
    shipping: true,
    sellerPaysShipping: opts.sellerPaysShipping ?? false,
    buyNow: opts.buyNow ?? true,
    shippingInfo: {
      size: opts.size,
      address: a.address ?? '',
      streetName: a.streetName ?? '',
      streetNo: a.streetNo ?? '',
      city: a.city ?? '',
      postalCode: a.postalCode ?? '',
      floorType: a.floorType ?? '',
      floorNo: a.floorNo ?? 0,
      flatNo: a.flatNo ?? 0,
      houseType: a.houseType ?? '',
      deliveryPointId: a.deliveryPointId ?? 0,
      hasHousehold: false,
      saveAddress: true,
      name: a.name ?? '',
      phoneNumber: a.phoneNumber ?? '',
    },
  };
}

/** Turn on DBA shipping (Fiks færdig) with the seller's saved details. The buyer pays the freight. */
export async function setShipping(http: Http, id: string, opts: ShippingOptions, address: SellerAddress): Promise<void> {
  const missing = missingShippingDetails(address);
  if (missing.length) throw new DbaError(`DBA shipping needs your ${missing.join(', ')}. Add them once on dba.dk, or sell pick-up only.`);
  const r = await http.authed('POST', `/recommerce/delivery/api/delivery?finnkode=${id}`, {
    body: JSON.stringify(shippingPayload(opts, address)),
    headers: { referer: `https://www.dba.dk/recommerce/delivery/${id}?editMode=false` },
  });
  if (r.status < 200 || r.status >= 300) throw new DbaError(`DBA did not take the shipping choice (${r.status}).`, r.status);
}

export async function nextStepAfterDelivery(http: Http, id: string): Promise<string | undefined> {
  const r = await http.authed('GET', `/recommerce/delivery/api/redirect/shipping/next/${id}`);
  if (r.status !== 200) return undefined;
  return parseJson<{ relativeUrl?: string }>(r.text, 'the next step').relativeUrl;
}

export function parseChooseProducts(html: string): ChooseProductsConfig | undefined {
  const m = html.match(/id="app"\s+data-config='([A-Za-z0-9+/=]+)'/);
  if (!m) return undefined;
  try {
    return JSON.parse(Buffer.from(m[1]!, 'base64').toString('utf8')) as ChooseProductsConfig;
  } catch {
    return undefined;
  }
}

/** The free package, if DBA offers one. Never returns a paid one. */
export function freePackage(cfg: ChooseProductsConfig): PackageChoice | undefined {
  const choices = cfg.props?.choices ?? [];
  return (
    choices.find((c) => c.externalId === 'recommerce-basic' && c.price?.rawActual === 0) ??
    choices.find((c) => c.price?.rawActual === 0)
  );
}

export type PackageResult = { status: 'ordered' | 'already'; name: string } | { status: 'none'; offered: string[] };

export async function chooseFreePackage(http: Http, id: string): Promise<PackageResult> {
  const page = await http.authed('GET', `/recommerce/choose-products?adId=${id}&funnel=recommerce`, { accept: 'text/html' });
  const cfg = page.status === 200 ? parseChooseProducts(page.text) : undefined;
  if (!cfg) throw new DbaError('Could not read DBA\'s package page (it may have changed).');
  if (cfg.props?.purchasedChoice) return { status: 'already', name: cfg.props.purchasedChoice.heading ?? 'package' };
  const free = freePackage(cfg);
  if (!free) return { status: 'none', offered: (cfg.props?.choices ?? []).map((c) => `${c.heading} (${c.price?.actual})`) };
  const token = cfg.props?.csrfToken;
  if (!token) throw new DbaError('No security token on DBA\'s package page.');
  const q = new URLSearchParams({ adId: id, productSpecificationUrns: free.specificationUrn });
  const r = await http.authed('POST', `/recommerce/choose-products/api/ordernow?${q}`, {
    headers: { 'x-csrf-token': token, referer: `https://www.dba.dk/recommerce/choose-products?adId=${id}&funnel=recommerce` },
  });
  if (r.status < 200 || r.status >= 300) throw new DbaError(`DBA did not take the free package (${r.status}).`, r.status);
  return { status: 'ordered', name: free.heading ?? 'Basis' };
}
