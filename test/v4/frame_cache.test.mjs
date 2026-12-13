// The frame cache (sdk4/frame/sw.js; contract FRAME_UPDATES_48.md 48.1): the service worker's logic over a stand-in of
// the browser's Cache Storage and fetch. The real browsers run it in scripts/browser-offline4.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeFrameCache, framePage, pageUrl, appOfPage, PAGES, FILES, RECORDS, PAGE_NETWORK_MS } from '../../sdk4/frame/sw.js';

const O = 'https://web.test';
const KEY = 'qlk_v1_apps-one_aaaaaaaaaaaaaaaaaaaaaa';
const G = 'a1b2c3d4e5f6', X = 'b0b0b0b0b002';
const CSP = `frame-ancestors https://site.example; default-src 'none'`;
const page = (app) => `<!doctype html><link rel="stylesheet" href="/4/app/${app}/frame.css"><script type="module" src="/4/app/${app}/frame-main.js"></script>`;

// Cache Storage: named caches of URL -> [status, headers, body bytes]
function cacheStorage() {
  const named = new Map();
  const open = async (name) => {
    if (!named.has(name)) named.set(name, new Map());
    const m = named.get(name);
    const keyOf = (r) => (typeof r === 'string' ? r : r.url);
    return {
      async match(r) { const e = m.get(keyOf(r)); return e ? new Response(e.body, { status: e.status, headers: e.headers }) : undefined; },
      async put(r, res) { m.set(keyOf(r), { status: res.status, headers: [...res.headers], body: new Uint8Array(await res.arrayBuffer()) }); },
      async delete(r) { return m.delete(keyOf(r)); },
      async keys() { return [...m.keys()].map((u) => new Request(u)); },
    };
  };
  return { open, keys: async () => [...named.keys()], delete: async (n) => named.delete(n), named };
}
// the network: a function of the URL, or one that throws (offline)
function world(answer) {
  const asked = [];
  const fetch = async (r) => {
    const url = typeof r === 'string' ? r : r.url;
    asked.push(url);
    const a = await answer(url);
    if (a instanceof Error) throw a;
    return a;
  };
  return { fetch, asked };
}
const html = (app, status = 200) => new Response(status === 200 ? page(app) : null, { status, headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': CSP, 'cache-control': 'no-store' } });
const js = (s = '1') => new Response(s, { status: 200, headers: { 'content-type': 'text/javascript' } });
// a fetch event as the browser dispatches it
function event(url, { mode = 'navigate', method = 'GET' } = {}) {
  const ev = { request: { url, mode, method }, waits: [], answer: null, waitUntil(p) { ev.waits.push(p); }, respondWith(p) { ev.answer = p; } };
  return ev;
}
const settle = async (ev) => { const r = await ev.answer; await Promise.all(ev.waits); return r; };
const setup = (answer, extra = {}) => {
  const caches = cacheStorage();
  const net = world(answer);
  const fc = makeFrameCache({ caches, fetch: net.fetch, origin: O, setTimeout: extra.setTimeout || setTimeout });
  return { caches, net, fc };
};
const stored = async (caches, name) => [...((caches.named.get(name) || new Map()).keys())].map((u) => u.replace(O, '')).sort();

test('the URL forms: a frame page and its parts; the loader\'s form app= first then coi=1', () => {
  assert.deepEqual(framePage(`${O}/4/frame/${KEY}?app=${G}&coi=1`, O), { key: KEY, app: G, coi: true });
  assert.deepEqual(framePage(`${O}/4/frame/${KEY}`, O), { key: KEY, app: null, coi: false });
  assert.equal(framePage(`https://other.test/4/frame/${KEY}`, O), null, 'another origin');
  assert.equal(framePage(`${O}/4/frame/notakey`, O), null);
  assert.equal(pageUrl(O, { key: KEY, app: G, coi: true }), `${O}/4/frame/${KEY}?app=${G}&coi=1`);
  assert.equal(pageUrl(O, { key: KEY, coi: true }), `${O}/4/frame/${KEY}?coi=1`);
  assert.equal(appOfPage(page(G)), G);
});

test('a frame page online: the network\'s answer, stored with its headers (the key\'s frame-ancestors)', async () => {
  const { caches, fc } = setup(() => html(G));
  const ev = event(`${O}/4/frame/${KEY}`);
  fc.onFetch(ev);
  const r = await settle(ev);
  assert.equal(r.status, 200);
  const kept = await (await caches.open(PAGES)).match(`${O}/4/frame/${KEY}`);
  assert.equal(kept.headers.get('content-security-policy'), CSP, 'the stored page keeps the key\'s frame-ancestors');
  assert.equal(appOfPage(await kept.text()), G);
});

test('offline: the stored page of that exact URL; none stored: the network\'s failure', async () => {
  let up = true;
  const { fc } = setup(() => (up ? html(G) : new TypeError('Failed to fetch')));
  const ev1 = event(`${O}/4/frame/${KEY}`);
  fc.onFetch(ev1);
  await settle(ev1);
  up = false;
  const ev2 = event(`${O}/4/frame/${KEY}`);
  fc.onFetch(ev2);
  const r = await settle(ev2);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-security-policy'), CSP);
  const ev3 = event(`${O}/4/frame/${KEY}?coi=1`);
  fc.onFetch(ev3);
  await assert.rejects(settle(ev3), /Failed to fetch/, 'coi=1 was never stored: no page');
});

test('a 404 (a key unknown or revoked) is returned and removes every stored page of that key; a withdrawn app= page only its own', async () => {
  let answer = html(G);
  const { caches, fc } = setup(() => answer.clone());
  for (const u of [`${O}/4/frame/${KEY}`, `${O}/4/frame/${KEY}?coi=1`, `${O}/4/frame/${KEY}?app=${G}`, `${O}/4/frame/${KEY}?app=${X}`]) {
    const ev = event(u); fc.onFetch(ev); await settle(ev);
  }
  assert.equal((await stored(caches, PAGES)).length, 4);
  answer = html(X, 404);
  const ev = event(`${O}/4/frame/${KEY}?app=${X}`);
  fc.onFetch(ev);
  assert.equal((await settle(ev)).status, 404);
  assert.deepEqual(await stored(caches, PAGES), [`/4/frame/${KEY}`, `/4/frame/${KEY}?app=${G}`, `/4/frame/${KEY}?coi=1`].sort(), 'only the withdrawn app\'s page');
  const ev2 = event(`${O}/4/frame/${KEY}`);
  fc.onFetch(ev2);
  assert.equal((await settle(ev2)).status, 404);
  assert.deepEqual(await stored(caches, PAGES), [], 'the key refused: none of its pages stays');
});

test('a 5xx: the stored page; and a network that gives no answer within the bound: the stored page, the answer stored when it comes', async () => {
  let mode = 'ok';
  let release = null;
  const { caches, fc } = setup(() => (mode === 'ok' ? html(G) : mode === '503' ? new Response('down', { status: 503 }) : new Promise((r) => { release = () => r(html(X)); })));
  const ev = event(`${O}/4/frame/${KEY}`); fc.onFetch(ev); await settle(ev);
  mode = '503';
  const ev2 = event(`${O}/4/frame/${KEY}`); fc.onFetch(ev2);
  const r2 = await settle(ev2);
  assert.equal(r2.status, 200);
  assert.equal(appOfPage(await r2.text()), G);
  mode = 'slow';
  const fast = (f) => setTimeout(f, 5); // the bound, made short
  const s2 = setup(() => (mode === 'ok' ? html(G) : new Promise((r) => { release = () => r(html(X)); })), { setTimeout: (f, ms) => (ms === PAGE_NETWORK_MS ? fast(f) : setTimeout(f, ms)) });
  mode = 'ok';
  const e1 = event(`${O}/4/frame/${KEY}`); s2.fc.onFetch(e1); await settle(e1);
  mode = 'slow';
  const e2 = event(`${O}/4/frame/${KEY}`); s2.fc.onFetch(e2);
  const r3 = await e2.answer;
  assert.equal(appOfPage(await r3.text()), G, 'the stored page, not waiting for the slow network');
  release();
  await Promise.all(e2.waits);
  assert.equal(appOfPage(await (await (await s2.caches.open(PAGES)).match(`${O}/4/frame/${KEY}`)).text()), X, 'the late answer is stored');
  void caches;
});

test('app and engine files: stored once fetched, served from the store after; other requests are left to the browser', async () => {
  let up = true;
  const { caches, fc, net } = setup((u) => (up ? js(u) : new TypeError('offline')));
  const f = `${O}/4/app/${G}/worker.js`;
  const ev = event(f, { mode: 'same-origin' }); fc.onFetch(ev); await settle(ev);
  up = false;
  const ev2 = event(f, { mode: 'same-origin' }); fc.onFetch(ev2);
  assert.equal(await (await settle(ev2)).text(), f);
  for (const u of ['https://api.test/v1/config', `${O}/4/loader.js`, `${O}/4/app/${G}/../x`, `${O}/v1/other`]) {
    const e = event(u, { mode: 'cors' }); fc.onFetch(e);
    assert.equal(e.answer, null, `${u} is not answered`);
  }
  const post = event(f, { method: 'POST' }); fc.onFetch(post);
  assert.equal(post.answer, null, 'a POST is not answered');
  const nav = event(`${O}/4/frame/${KEY}`, { mode: 'cors' }); fc.onFetch(nav);
  assert.equal(nav.answer, null, 'a frame page asked other than by a navigation is not answered');
  assert.equal(net.asked.filter((u) => u === f).length, 1, 'fetched once');
  void caches;
});

test('keep: the page that ran (fetched when a first start was not served through the worker), its app= copy, the files; then the prune', async () => {
  const { caches, fc, net } = setup((u) => (u.includes('/4/frame/') ? html(G) : js(u)));
  const files = [`${O}/4/app/${G}/frame-main.js`, `${O}/4/app/${G}/worker.js`, `${O}/4/engine/20261205.7ee89b408a1e/qlcore.wasm`, 'https://evil.test/x.js', `${O}/4/app/${G}/../../v1/x`];
  assert.equal(await fc.keep({ ql: 'keep', page: `${O}/4/frame/${KEY}`, app: G, files }), true);
  assert.deepEqual(await stored(caches, PAGES), [`/4/frame/${KEY}`, `/4/frame/${KEY}?app=${G}`].sort());
  assert.deepEqual(await stored(caches, FILES), [RECORDS, `/4/app/${G}/frame-main.js`, `/4/app/${G}/worker.js`, '/4/engine/20261205.7ee89b408a1e/qlcore.wasm'].sort());
  assert.ok(!net.asked.some((u) => u.startsWith('https://evil.test')), 'never another origin\'s file');
  const copy = await (await caches.open(PAGES)).match(`${O}/4/frame/${KEY}?app=${G}`);
  assert.equal(copy.headers.get('content-security-policy'), CSP, 'the app= copy keeps the key\'s headers');
  assert.equal(net.asked.filter((u) => u.includes(`?app=`)).length, 0, 'the app= page copied from the page that ran, not fetched');
  // a later start ran app X (new files and engine), then the server named X for the key; G's files go only when no page
  // or record names G
  const { fc: fc2 } = { fc };
  await fc2.keep({ ql: 'keep', page: `${O}/4/frame/${KEY}?app=${X}`, app: X, files: [`${O}/4/app/${X}/worker.js`, `${O}/4/engine/20261210.0123456789ab/qlcore.wasm`] });
  const after = await stored(caches, FILES);
  assert.ok(after.includes(`/4/app/${G}/worker.js`) && after.includes(`/4/app/${X}/worker.js`), 'both apps are named by a record');
  assert.ok(after.includes('/4/engine/20261205.7ee89b408a1e/qlcore.wasm') && after.includes('/4/engine/20261210.0123456789ab/qlcore.wasm'));
  const recs = JSON.parse(await (await (await caches.open(FILES)).match(`${O}${RECORDS}`)).text()).records;
  assert.deepEqual(recs.map((r) => r.app), [X, G], 'newest first');
});

test('keep: refused for a page or app that is not one; a file never stored from another origin; at most 8 records', async () => {
  const { caches, fc } = setup((u) => (u.includes('/4/frame/') ? html(G) : js(u)));
  assert.equal(await fc.keep({ ql: 'keep', page: 'https://other.test/4/frame/' + KEY, app: G, files: [] }), false);
  assert.equal(await fc.keep({ ql: 'keep', page: `${O}/4/frame/${KEY}`, app: 'nothex', files: [] }), false);
  for (let i = 0; i < 10; i++) {
    const app = `c0ffee0000${String(i).padStart(2, '0')}`;
    await fc.keep({ ql: 'keep', page: `${O}/4/frame/${KEY}?app=${app}`, app, files: [`${O}/4/app/${app}/worker.js`] });
  }
  const recs = JSON.parse(await (await (await caches.open(FILES)).match(`${O}${RECORDS}`)).text()).records;
  assert.equal(recs.length, 8);
  const pages = await stored(caches, PAGES);
  assert.ok(!pages.includes(`/4/frame/${KEY}?app=c0ffee000000`) && pages.includes(`/4/frame/${KEY}?app=c0ffee000009`), 'the oldest records\' pages pruned');
});

test('activate: the stores of an older layout are removed, its own kept', async () => {
  const { caches, fc } = setup(() => js());
  await caches.open('quranlab-frame-pages-0');
  await caches.open(PAGES);
  await caches.open('site-own-cache');
  await fc.onActivate();
  assert.deepEqual((await caches.keys()).sort(), [PAGES, 'site-own-cache'].sort());
});
