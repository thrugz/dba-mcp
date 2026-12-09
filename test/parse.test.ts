import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { parseItem, parseItemId } from '../src/item.js';
import { buildSearchParams, categoryParam, flattenFilter, isPlaceholderPrice, toListing } from '../src/search.js';
import { danishStampToDisplay, formatDate, formatPrice } from '../src/format.js';
import { filterComparable, priceStats } from '../src/price.js';
import { sellPromptText } from '../src/prompts.js';
import { Http, toDbaUrl } from '../src/http.js';

// Compiled to build-test/test/*.js; fixtures stay in the source tree.
const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name: string) => readFileSync(join(here, '..', '..', 'test', 'fixtures', name), 'utf8');

test('parseItem reads a real listing page', () => {
  const item = parseItem(fixture('item-10000001.html'), '10000001');
  assert.equal(item.title, 'Testcykel');
  assert.equal(item.priceAmount, 10000);
  assert.equal(item.price, '10.000 kr.');
  assert.equal(item.tradeType, 'Til salg');
  assert.equal(item.available, true);
  assert.equal(item.condition, 'Som ny - ingen synlige brugsspor');
  assert.deepEqual(item.attributes, { Stand: 'Som ny - ingen synlige brugsspor', Cykeltype: 'Elcykler', Køn: 'Kvinde' });
  assert.match(item.description, /^Testcykel med batteri/);
  assert.match(item.description, /Kvittering medfølger\.$/);
  assert.equal(item.description.split('\n').length, 5);
  assert.ok(!item.description.includes('Vis fuld beskrivelse'));
  assert.equal(item.location, '9999 Testby');
  assert.deepEqual(item.coordinates, { lat: 55.5, lon: 12.5 });
  assert.deepEqual(item.category, ['Sport og friluftsliv', 'Cykling', 'Cykler']);
  assert.equal(item.lastEdited, '01/12 2026 10:00');
  assert.equal(item.images.length, 2);
  assert.equal(item.images[0], 'https://images.dbastatic.dk/dynamic/1280w/item/10000001/00000000-0000-4000-8000-000000000002');
});

test('parseItemId accepts ids and URLs', () => {
  assert.equal(parseItemId('10000001'), '10000001');
  assert.equal(parseItemId('https://www.dba.dk/recommerce/forsale/item/10000001'), '10000001');
  assert.equal(parseItemId('https://www.dba.dk/recommerce/forsale/item/10000001?utm=x'), '10000001');
  assert.throws(() => parseItemId('cykel'));
});

test('buildSearchParams maps friendly input to DBA params', () => {
  const p = buildSearchParams({
    query: ' ladcykel ',
    category: '2.69.3963.257',
    priceTo: 5000,
    condition: ['like_new', 'good'],
    seller: 'private',
    location: ['0.200001'],
    newToday: true,
    sort: 'PUBLISHED_DESC',
    page: 2,
  });
  assert.equal(
    p.toString(),
    'q=ladcykel&product_category=2.69.3963.257&price_to=5000&condition=2&condition=3&dealer_segment=1&location=0.200001&published=1&sort=PUBLISHED_DESC&page=2',
  );
  assert.equal(categoryParam('0.69'), 'category');
  assert.equal(categoryParam('1.69.3963'), 'sub_category');
  assert.throws(() => categoryParam('9.1'));
});

test('toListing compacts a search doc', () => {
  const l = toListing({
    id: '10000001',
    heading: 'Testcykel',
    location: 'Testby',
    timestamp: Date.UTC(2026, 11, 1, 9, 0),
    price: { amount: 10000, currency_code: 'DKK', price_unit: 'kr.' },
    flags: ['private'],
    canonical_url: 'https://www.dba.dk/recommerce/forsale/item/10000001',
    trade_type: 'Til salg',
  });
  assert.equal(l.price, '10.000 kr.');
  assert.equal(l.published, '01/12 2026 10:00');
  assert.equal(l.seller, 'private');
});

test('formatting is Danish and in Copenhagen time', () => {
  assert.equal(formatDate(Date.UTC(2026, 6, 1, 22, 30)), '02/07 2026 00:30');
  assert.equal(formatPrice(1234567), '1.234.567 kr.');
  assert.equal(danishStampToDisplay('1.12.2026 kl. 9:05'), '01/12 2026 09:05');
});

test('placeholder prices and price stats', () => {
  assert.ok(isPlaceholderPrice(0));
  assert.ok(isPlaceholderPrice(123456789));
  assert.ok(isPlaceholderPrice(1111111));
  assert.ok(!isPlaceholderPrice(1500));
  const mk = (n: number) => ({ id: String(n), title: 'x', price: '', priceAmount: n, seller: 'private' as const, url: '' });
  const s = priceStats([100, 200, 300, 400, 500, 0, 123456789, 99999].map(mk))!;
  assert.equal(s.count, 5);
  assert.equal(s.median, 300);
  assert.equal(s.min, 100);
  assert.equal(s.max, 500);
});

test('flattenFilter finds towns by name', () => {
  const f = {
    name: 'location',
    display_name: 'Lokation',
    type: 'STANDARD_FILTER',
    filter_items: [
      {
        name: 'location',
        display_name: 'Østjylland',
        value: '0.200006',
        hits: 10,
        filter_items: [{ name: 'location', display_name: 'Aarhus', value: '1.200006.218000', hits: 4 }],
      },
    ],
  };
  assert.deepEqual(flattenFilter(f, 'aarhus'), ['Aarhus: 1.200006.218000 (4 hits)']);
  assert.deepEqual(flattenFilter(f, 'ostjylland'), ['Østjylland: 0.200006 (10 hits)']);
});

test('http client refuses non-DBA hosts and sends polite requests', async () => {
  assert.throws(() => toDbaUrl('https://evil.example/x'));
  assert.throws(() => toDbaUrl('http://www.dba.dk/x'));
  const calls: string[] = [];
  const http = new Http({
    minGapMs: 0,
    fetchImpl: (async (url: string) => {
      calls.push(url);
      return new Response('{"a":1}', { status: 200 });
    }) as unknown as typeof fetch,
  });
  assert.deepEqual(await http.getJson('/x'), { a: 1 });
  await http.getJson('/x'); // cached
  assert.equal(calls.length, 1);
});

test('price check keeps only comparable listings', () => {
  const ls = [
    { title: 'Apple Watch Series 5 44mm GPS' },
    { title: 'Apple watch series 5, 44 mm, space grey' },
    { title: 'Rem til Apple Watch Series 5 44mm' },
    { title: 'Apple Watch Series 6 44mm' },
    { title: 'Apple Watch Series 5 40mm' },
    { title: 'Cover til apple watch 5' },
  ];
  const r = filterComparable(ls, { mustContain: ['series 5'], exclude: ['40mm'], dropAccessories: true });
  assert.deepEqual(r.kept.map((l) => l.title), ['Apple Watch Series 5 44mm GPS', 'Apple watch series 5, 44 mm, space grey']);
  assert.equal(r.dropped, 4);
  assert.equal(filterComparable(ls, {}).kept.length, 6);
});

test('the sell prompt follows the safe flow', () => {
  const t = sellPromptText('Apple Watch', '/Users/x/Pictures/watch');
  assert.match(t, /dba_price_check with mustContain/);
  assert.match(t, /only after I say yes/);
  assert.match(sellPromptText('x', undefined, false), /Writing is off/);
});
