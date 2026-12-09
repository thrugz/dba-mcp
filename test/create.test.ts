import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { saveEdit } from '../src/account.js';
import { applyDraft, chooseFreePackage, deliveryPage, missingShippingDetails, setShipping, editorCategory, expandImagePaths, freePackage, newDraft, parseChooseProducts, parseFormFields, publishDraft, renderDraft, setPickupOnly, uploadImages } from '../src/create.js';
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

test('delivery is set to pick-up only and only the free package is ordered', async () => {
  const cfg = {
    props: {
      csrfToken: 'tok',
      choices: [
        { heading: 'Basis', externalId: 'recommerce-basic', specificationUrn: 'urn:product:package-specification:1', price: { actual: 'Gratis', rawActual: 0 } },
        { heading: 'Plus', externalId: 'recommerce-plus', specificationUrn: 'urn:product:package-specification:2', price: { actual: '45 kr.', rawActual: 45 } },
      ],
    },
  };
  const html = `<div id="app" data-config='${Buffer.from(JSON.stringify(cfg)).toString('base64')}'></div>`;
  assert.equal(parseChooseProducts(html)?.props?.csrfToken, 'tok');
  assert.equal(freePackage(cfg)?.heading, 'Basis');
  assert.equal(freePackage({ props: { choices: [cfg.props.choices[1]!] } }), undefined);

  const calls: { url: string; method: string; headers: Record<string, string>; body?: unknown }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, method: String(init.method), headers: init.headers as Record<string, string>, body: init.body });
    if (url.includes('/api/delivery?')) return Response.json({});
    if (url.includes('/choose-products?')) return new Response(html, { status: 200 });
    if (url.includes('/ordernow')) return Response.json({ orderId: 1 });
    return new Response('nope', { status: 500 });
  }) as unknown as typeof fetch;
  const http = new Http({ minGapMs: 0, fetchImpl, session });
  await setPickupOnly(http, DRAFT);
  assert.deepEqual(JSON.parse(calls[0]!.body as string), { meetup: true, shipping: false });
  assert.match(calls[0]!.url, /\/recommerce\/delivery\/api\/delivery\?finnkode=10000003$/);
  const res = await chooseFreePackage(http, DRAFT);
  assert.deepEqual(res, { status: 'ordered', name: 'Basis' });
  const order = calls.find((c) => c.url.includes('/ordernow'))!;
  assert.equal(order.method, 'POST');
  assert.equal(order.headers['x-csrf-token'], 'tok');
  assert.match(decodeURIComponent(order.url), /productSpecificationUrns=urn:product:package-specification:1$/);
});

test('image folders expand to their images, sorted by name', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dba-dir-'));
  for (const n of ['b.jpg', 'a10.png', 'a2.jpg', 'notes.txt', '.hidden.jpg']) await writeFile(join(dir, n), 'x');
  const out = await expandImagePaths([dir]);
  assert.deepEqual(out.map((p) => p.slice(dir.length + 1)), ['a2.jpg', 'a10.png', 'b.jpg']);
  await assert.rejects(expandImagePaths(['rel/dir']), /absolute/);
});

test('DBA shipping reads the saved sender from the delivery page and posts the full shippingInfo', async () => {
  const sender = { name: 'Test Person', phoneNumber: '11223344', address: 'Testvej 1', streetName: '', streetNo: '', houseType: '', floorNo: 0, floorType: '', flatNo: 0, deliveryPointId: 0, postalCode: '2000', city: 'Testby' };
  const props = {
    uiText: {
      context: { adId: Number(DRAFT), shipping: true },
      sections: { shipping: { address: sender, providers: { options: [{ name: 'BRING', product: 'BRING_PACK', title: 'Bring', text: 'Køber betaler 29,90 kr. for fragt.' }] } } },
    },
  };
  const attr = JSON.stringify(props).replace(/&/g, '&amp;').replace(/'/g, '&#39;');
  const html = `<main id="tjt-ad-delivery-layout" data-props='${attr}'></main>`;
  const calls: { url: string; method: string; body?: unknown }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, method: String(init.method), body: init.body });
    if (url.includes(`/recommerce/delivery/${DRAFT}?`)) return new Response(html, { status: 200 });
    if (url.includes('/api/delivery?')) return Response.json({});
    return new Response('nope', { status: 500 });
  }) as unknown as typeof fetch;
  const http = new Http({ minGapMs: 0, fetchImpl, session });
  const page = await deliveryPage(http, DRAFT);
  assert.equal(page.address?.city, 'Testby');
  assert.equal(page.carriers[0]?.product, 'BRING_PACK');
  assert.deepEqual(missingShippingDetails(page.address), []);
  assert.deepEqual(missingShippingDetails({ name: 'X' }), ['mobile number', 'street address', 'postal code', 'city']);

  await setShipping(http, DRAFT, { size: 'SMALL' }, page.address!);
  const post = calls.find((c) => c.method === 'POST')!;
  assert.match(post.url, /\/recommerce\/delivery\/api\/delivery\?finnkode=10000003$/);
  const body = JSON.parse(post.body as string);
  assert.deepEqual(
    { meetup: body.meetup, shipping: body.shipping, sellerPaysShipping: body.sellerPaysShipping, buyNow: body.buyNow },
    { meetup: false, shipping: true, sellerPaysShipping: false, buyNow: true },
  );
  assert.deepEqual(Object.keys(body.shippingInfo), [
    'size', 'address', 'streetName', 'streetNo', 'city', 'postalCode', 'floorType', 'floorNo', 'flatNo', 'houseType', 'deliveryPointId', 'hasHousehold', 'saveAddress', 'name', 'phoneNumber',
  ]);
  assert.equal(body.shippingInfo.size, 'SMALL');
  assert.equal(body.shippingInfo.postalCode, '2000');

  await assert.rejects(setShipping(http, DRAFT, { size: 'SMALL' }, { name: 'X' }), /needs your mobile number/);
});
