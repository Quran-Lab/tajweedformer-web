// The frame cache: a service worker on Quran Lab's frame host, scope /4/, which
// the frame registers from its own app folder (/4/app/<app id>/sw.js, served with Service-Worker-Allowed: /4/). It
// keeps the frame page of each key as Quran Lab served it, with its headers (the key's frame-ancestors, COEP for coi=1),
// and the app and engine files of a good start, and serves them only when the network gives no answer, so a page that
// started once online starts again offline. It never decides whether the model may open: the lease does, in the
// frame's Worker, as before. The browser keeps this worker and its stores per top-level site, as the frame's other
// storage. Only GET requests of this origin under /4/ are answered; every other request is left to the browser.
//
// This file is the worker's whole code (a classic script, no imports). makeFrameCache takes the browser's objects so
// the tests can run it in Node.

/** The stores' names: a new layout gets new names, and the old stores are removed when it activates. */
export const PAGES = 'quranlab-frame-pages-1';
export const FILES = 'quranlab-frame-files-1';
/** The keep records (48.1 item 4), a JSON answer in FILES under this path of the worker's own origin. */
export const RECORDS = '/4/_frame-cache/records.json';
/** A frame page's network answer is waited for this long before the stored page is used (48.1 item 3). */
export const PAGE_NETWORK_MS = 3000;
export const KEEP_RECORDS = 8;
const MAX_FILES = 24;
const FRAME_RE = /^\/4\/frame\/(qlk_v1_[A-Za-z0-9_-]{1,120})$/;
const APP_FILE_RE = /^\/4\/app\/([0-9a-f]{12})\/[A-Za-z0-9._-]{1,64}$/;
const ENGINE_FILE_RE = /^\/4\/engine\/(\d{8}\.[0-9a-f]{12})\/[A-Za-z0-9._-]{1,64}$/;
const APP_RE = /^[0-9a-f]{12}$/;
const APP_IN_PAGE = /\/4\/app\/([0-9a-f]{12})\//;

/** A frame page's parts from its URL, or null: { key, app (null without app=), coi }. */
export function framePage(url, origin) {
  let u;
  try { u = new URL(url); } catch (_) { return null; }
  if (u.origin !== origin) return null;
  const m = FRAME_RE.exec(u.pathname);
  if (!m) return null;
  const app = u.searchParams.get('app');
  return { key: m[1], app: app && APP_RE.test(app) ? app : null, coi: u.searchParams.get('coi') === '1' };
}

/** The URL a frame page is stored and asked under (the loader's own form: app= first, then coi=1). */
export function pageUrl(origin, { key, app = null, coi = false }) {
  const q = [app ? `app=${app}` : null, coi ? 'coi=1' : null].filter(Boolean).join('&');
  return `${origin}/4/frame/${key}${q ? `?${q}` : ''}`;
}

/** The app id a frame page's body names (its scripts' folder), or null. */
export const appOfPage = (text) => { const m = APP_IN_PAGE.exec(String(text || '')); return m ? m[1] : null; };

/**
 * The worker's logic over the browser's objects: { onInstall, onActivate, onFetch, onMessage, keep, prune }.
 * `g`: { caches, fetch, origin, setTimeout, clients? }.
 */
export function makeFrameCache(g) {
  const origin = g.origin;
  const wait = (ms) => new Promise((r) => g.setTimeout(r, ms));

  async function storePage(page, res) {
    const pages = await g.caches.open(PAGES);
    if (res.status === 200 && !res.redirected && (res.type === 'basic' || res.type === 'default')) {
      await pages.put(pageUrl(origin, page), res);
    } else if (res.status >= 400 && res.status < 500) {
      await forget(page);
    }
  }

  // a 4xx: for the key's own page, every stored page of that key (unknown or revoked); for an app= page, that page with
  // and without coi=1 (a withdrawn app)
  async function forget(page) {
    const pages = await g.caches.open(PAGES);
    for (const req of await pages.keys()) {
      const p = framePage(req.url, origin);
      if (!p || p.key !== page.key) continue;
      if (page.app ? p.app === page.app : true) await pages.delete(req);
    }
  }

  // a frame page: the network first; the stored page only when the network gives no answer (an error, none within
  // PAGE_NETWORK_MS, or a 5xx); never a page the network refused
  async function servePage(event, page) {
    const pages = await g.caches.open(PAGES);
    const net = g.fetch(event.request);
    // the answer is stored or forgets as it comes, whichever answer the page gets
    const settle = net.then((res) => storePage(page, res.clone()), () => {}).catch(() => {});
    event.waitUntil(settle);
    const first = await Promise.race([net.then((res) => ({ res }), (err) => ({ err })), wait(PAGE_NETWORK_MS).then(() => null)]);
    if (first && first.res && first.res.status < 500) return first.res;
    const kept = await pages.match(pageUrl(origin, page));
    if (kept) return kept;
    if (first && first.res) return first.res;
    if (first && first.err) throw first.err;
    return net;
  }

  // an app or engine file: immutable, so a stored copy first; else the network, a 200 of this origin stored
  async function serveFile(event) {
    const files = await g.caches.open(FILES);
    const hit = await files.match(event.request.url);
    if (hit) return hit;
    const res = await g.fetch(event.request);
    if (res.status === 200 && (res.type === 'basic' || res.type === 'default')) event.waitUntil(files.put(event.request.url, res.clone()).catch(() => {}));
    return res;
  }

  function onFetch(event) {
    const req = event.request;
    if (req.method !== 'GET') return;
    let u;
    try { u = new URL(req.url); } catch (_) { return; }
    if (u.origin !== origin || !u.pathname.startsWith('/4/')) return;
    const page = framePage(req.url, origin);
    if (page) {
      if (req.mode === 'navigate') event.respondWith(servePage(event, page));
      return;
    }
    if (APP_FILE_RE.test(u.pathname) || ENGINE_FILE_RE.test(u.pathname)) event.respondWith(serveFile(event));
  }

  async function readRecords(files) {
    try {
      const r = await files.match(`${origin}${RECORDS}`);
      const v = r ? await r.json() : null;
      return v && Array.isArray(v.records) ? v.records.filter((x) => x && typeof x.page === 'string' && typeof x.app === 'string' && Array.isArray(x.files)) : [];
    } catch (_) { return []; }
  }

  const ownFile = (x) => {
    try { const u = new URL(x); return u.origin === origin && (APP_FILE_RE.test(u.pathname) || ENGINE_FILE_RE.test(u.pathname)) ? u.href : null; } catch (_) { return null; }
  };

  /** 48.1 item 4: a good start's page, app and files are kept (fetched where not stored), then the stores pruned. */
  async function keep(d) {
    const page = framePage(d && d.page, origin);
    if (!page || !APP_RE.test(String(d.app))) return false;
    const app = d.app;
    const list = [...new Set((Array.isArray(d.files) ? d.files : []).map(ownFile).filter(Boolean))].slice(0, MAX_FILES);
    const pages = await g.caches.open(PAGES), files = await g.caches.open(FILES);
    for (const f of list) {
      if (await files.match(f)) continue;
      try {
        const r = await g.fetch(f, { credentials: 'omit' });
        if (r.status === 200) await files.put(f, r);
      } catch (_) { /* the next keep */ }
    }
    // the page that ran, stored (a first start was not served through this worker), and the same page under its app=
    // URL, which the loader asks for when it goes back to this app (48.3)
    const ran = pageUrl(origin, page);
    let stored = await pages.match(ran);
    if (!stored) {
      try {
        const r = await g.fetch(ran, { credentials: 'omit' });
        if (r.status === 200) { await pages.put(ran, r.clone()); stored = r; }
      } catch (_) { /* offline: the next keep */ }
    }
    const appUrl = pageUrl(origin, { key: page.key, app, coi: page.coi });
    if (!(await pages.match(appUrl))) {
      let copied = false;
      if (stored) {
        const body = await stored.clone().text();
        if (appOfPage(body) === app) {
          // a new answer (no URL of its own), so the page it serves is the URL asked for
          await pages.put(appUrl, new Response(body, { status: 200, headers: stored.headers }));
          copied = true;
        }
      }
      if (!copied) {
        try {
          const r = await g.fetch(appUrl, { credentials: 'omit' });
          if (r.status === 200) await pages.put(appUrl, r);
        } catch (_) { /* the next keep */ }
      }
    }
    const records = (await readRecords(files)).filter((x) => x.page !== appUrl);
    records.unshift({ page: appUrl, app, files: list, at: Date.now() });
    await files.put(`${origin}${RECORDS}`, new Response(JSON.stringify({ v: 1, records: records.slice(0, KEEP_RECORDS) }), { headers: { 'content-type': 'application/json' } }));
    await prune();
    return true;
  }

  /** 48.1 item 5: the pages of the records and every page without app=, the app files of the apps those pages name, and
   * the records' engine files; everything else stored is removed. */
  async function prune() {
    const pages = await g.caches.open(PAGES), files = await g.caches.open(FILES);
    const records = await readRecords(files);
    const keepPages = new Set(records.map((r) => r.page));
    const apps = new Set(records.map((r) => r.app));
    const keepFiles = new Set([`${origin}${RECORDS}`, ...records.flatMap((r) => r.files)]);
    for (const req of await pages.keys()) {
      const p = framePage(req.url, origin);
      if (p && !p.app) {
        const r = await pages.match(req);
        const a = r ? appOfPage(await r.text()) : null;
        if (a) apps.add(a);
        continue;
      }
      if (!keepPages.has(req.url)) await pages.delete(req);
    }
    for (const req of await files.keys()) {
      if (keepFiles.has(req.url)) continue;
      const u = new URL(req.url);
      const m = APP_FILE_RE.exec(u.pathname);
      if (m && apps.has(m[1])) continue;
      await files.delete(req);
    }
  }

  function onMessage(event) {
    const d = event.data;
    if (!d || d.ql !== 'keep') return;
    event.waitUntil(keep(d).catch(() => false));
  }

  async function onActivate() {
    for (const name of await g.caches.keys()) {
      if (name.startsWith('quranlab-frame-') && name !== PAGES && name !== FILES) await g.caches.delete(name);
    }
  }

  return { onFetch, onMessage, onActivate, keep, prune, servePage, serveFile };
}

// In the service worker itself (not when the tests import this file)
if (typeof ServiceWorkerGlobalScope !== 'undefined' && typeof self !== 'undefined' && self instanceof ServiceWorkerGlobalScope) {
  const fc = makeFrameCache({ caches: self.caches, fetch: (...a) => self.fetch(...a), origin: self.location.origin, setTimeout: (f, ms) => self.setTimeout(f, ms) });
  // a new app's worker takes over at once: the next frame page is served by it (its logic is the same shape)
  self.addEventListener('install', () => { self.skipWaiting(); });
  self.addEventListener('activate', (e) => { e.waitUntil(fc.onActivate().catch(() => {})); });
  self.addEventListener('fetch', (e) => fc.onFetch(e));
  self.addEventListener('message', (e) => fc.onMessage(e));
}
