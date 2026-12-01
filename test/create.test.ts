import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { saveEdit } from '../src/account.js';
import { applyDraft, editorCategory, newDraft, parseFormFields, publishDraft, renderDraft, uploadImages } from '../src/create.js';
import { Http, SessionProvider } from '../src/http.js';

const session: SessionProvider = { cookieHeader: async () => 'sid=1', onSetCookie: async () => undefined };
const DRAFT = '10000003';

function fakeDba() {
  const calls: { url: string; method: string; headers: Record<string, string>; body?: unknown }[] = [];
  const stored = { data: { trade_type: 'SELL', title: 'Testlampe', description: 'Virker fint.', category: 43, address: { postalcode: '2000' } } as Record<string, unknown> };
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, method: String(init.method), headers: init.headers as Record<string, string>, body: init.body });
    if (url.endsWith('/api/create')) return new Response(null, { status: 303, headers: { location: `/recommerce/create/${DRAFT}` } });
    if (url.endsWith(`/recommerce/create/${DRAFT}`)) return new Response('<html></html>', { status: 200 });
    if (url.includes('/api/image/')) return Response.json({ data: { path: `item/${DRAFT}/abc`, width: 800, height: 600 } });
    if (url.endsWith(`/api/item/${DRAFT}`) && init.method === 'GET') return Response.json({ ...stored, etag: 'W/"1"' });
    if (url.endsWith(`/api/item/${DRAFT}`) && init.method === 'PUT') return Response.json({ redirectUrl: 'https://www.dba.dk/next', etag: 'W/"2"' });
    return new Response('nope', { status: 500 });
  }) as unknown as typeof fetch;
  return { calls, http: new Http({ minGapMs: 0, fetchImpl, session }) };
}

test('category values from dba_filters map to the editor id', () => {
  assert.equal(editorCategory('2.93.3215.43'), 43);
  assert.equal(editorCategory('43'), 43);
  assert.equal(editorCategory(8368), 8368);
  assert.throws(() => editorCategory('laptops'));
});

test('a new draft comes from the create form redirect', async () => {
  const { calls, http } = fakeDba();
  assert.equal(await newDraft(http), DRAFT);
  assert.equal(calls[0]!.method, 'POST');
  assert.equal(calls[0]!.body, 'adType=recommerce');
  assert.equal(calls[0]!.headers['content-type'], 'application/x-www-form-urlencoded');
});

test('applyDraft sets fields, giveaway drops the price, attributes are checked', () => {
  const d = applyDraft({ price: { price_amount: 100 } }, { title: 'Lampe', giveaway: true, category: '2.78.1.123', attributes: { condition: '3', color: 'rød' } });
  assert.equal(d.title, 'Lampe');
  assert.equal(d.trade_type, 'GIVEAWAY');
  assert.equal(d.price, undefined);
  assert.equal(d.category, 123);
  assert.equal(d.condition, 3);
  assert.equal(d.color, 'rød');
  assert.throws(() => applyDraft({}, { attributes: { price: 1 } }));
  assert.equal(applyDraft({ condition: 3 }, { attributes: { condition: '' } }).condition, undefined);
});

test('images upload as multipart and come back as uri entries', async () => {
  const { calls, http } = fakeDba();
  const dir = await mkdtemp(join(tmpdir(), 'dba-img-'));
  const file = join(dir, 'lampe.jpg');
  await writeFile(file, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  const imgs = await uploadImages(http, DRAFT, [file]);
  assert.deepEqual(imgs, [{ uri: `item/${DRAFT}/abc`, width: 800, height: 600 }]);
  assert.match(calls[0]!.url, /\/recommerce\/create\/api\/image\/10000003\?type=image%2Fjpeg&size=4$/);
  assert.ok(calls[0]!.body instanceof FormData);
  assert.equal(calls[0]!.headers['content-type'], undefined);
  await assert.rejects(uploadImages(http, DRAFT, ['relative.jpg']), /absolute/);
  await assert.rejects(uploadImages(http, DRAFT, [join(dir, 'x.txt')]), /supported/);
});

test('publishing commits the stored draft with itemState draft; edits use itemState edit', async () => {
  const { calls, http } = fakeDba();
  const res = await publishDraft(http, DRAFT);
  assert.equal(res.published, true);
  const put = JSON.parse(calls.find((c) => c.method === 'PUT')!.body as string);
  assert.equal(put.commit, true);
  assert.equal(put.itemState, 'draft');
  assert.equal(put.data.title, 'Testlampe');
  assert.equal(calls.find((c) => c.method === 'PUT')!.headers['E-Tag'], 'W/"1"');

  const e = fakeDba();
  await saveEdit(e.http, DRAFT, { data: { title: 'x' }, etag: 'W/"1"' }, { title: 'y' });
  assert.equal(JSON.parse(e.calls[0]!.body as string).itemState, 'edit');
});

test('category fields are read from the editor page', () => {
  const html = `<w-select aria-label="Hovedkategori" value="93"><option value="93">Elektronik</option></w-select>
    <w-select id="laptops_brand-select" aria-label="Mærke" value=""><option value="" aria-label="No value"></option><option value="631">Apple</option><option value="632">Asus</option></w-select>
    <w-select id="condition-select" aria-label="Stand" value="3"><option value="3">Brugt - men i god stand</option></w-select>`;
  const f = parseFormFields(html);
  assert.deepEqual(f.map((x) => x.name), ['laptops_brand', 'condition']);
  assert.deepEqual(f[0]!.options, [{ value: '631', label: 'Apple' }, { value: '632', label: 'Asus' }]);
  const text = renderDraft(DRAFT, { title: 'Laptop', price: { price_amount: 1900 }, laptops_brand: 631, condition: 3 }, f);
  assert.match(text, /Details: laptops_brand: Apple \| condition: Brugt - men i god stand/);
  assert.match(text, /Price: 1\.900 kr\./);
});
