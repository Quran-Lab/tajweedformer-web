// Plan A2 (SDK 4.0.5): the API's connection is opened while the Client starts, and kept for the calls after it.
//   - the frame's and the Node worker's Controller send one GET /v1/health to the api role's P as init's first work,
//     without waiting for it and with nothing of the install (no key, token or site);
//   - Node's fetch keeps the connection: a stand-in API over loopback sees one connection for the health request and
//     the launch's calls that follow (attest, register, the config: four requests);
//   - a test build may turn it off (o.preconnect false).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { Controller } from '../../sdk4/frame/controller.js';
import { MemoryFiles, MemoryKV } from '../../sdk4/frame/stores.js';
import { Endpoints } from '../../sdk4/shared/endpoints.js';

const KEY = 'qlk_v1_apps-one_aaaaaaaaaaaaaaaaaaaaaa';

test('A2: init sends GET /v1/health to the api P first, without waiting for it, with nothing of the install', async () => {
  const seen = [];
  let release;
  const held = new Promise((r) => { release = r; });
  const fetch = async (url, init = {}) => {
    seen.push({ url, headers: init.headers || {}, method: init.method || 'GET' });
    if (new URL(url).pathname === '/v1/health') { await held; return new Response('{"ok":true}', { status: 200 }); }
    throw new TypeError('fetch failed'); // the rest of the launch: no network (init goes on without it)
  };
  const c = new Controller({ key: KEY, site: 'https://app.example', apiUrl: 'https://api.test', fetch, files: new MemoryFiles(), kv: new MemoryKV(),
    autoSend: false, engine: null, loadEngine: () => Promise.reject(new Error('no engine in this test')) });
  const t0 = Date.now();
  await c.init().catch(() => {});
  assert.ok(Date.now() - t0 < 5000, 'init did not wait for the health answer');
  assert.equal(new URL(seen[0].url).pathname, '/v1/health', 'the first request');
  assert.equal(new URL(seen[0].url).origin, 'https://api.test', 'to the api role\'s P');
  assert.equal(seen[0].method, 'GET');
  assert.deepEqual(Object.keys(seen[0].headers), [], 'no key, token or site');
  assert.equal(seen.filter((s) => new URL(s.url).pathname === '/v1/health').length, 1, 'once');
  release();
  // off in a test build
  const none = [];
  const c2 = new Controller({ key: KEY, site: 'https://app.example', apiUrl: 'https://api.test', preconnect: false, files: new MemoryFiles(), kv: new MemoryKV(), autoSend: false,
    fetch: async (url) => { none.push(url); throw new TypeError('fetch failed'); }, loadEngine: () => Promise.reject(new Error('no engine')) });
  await c2.init().catch(() => {});
  assert.equal(none.filter((u) => u.includes('/v1/health')).length, 0);
});

test('A2 in Node: the health request\'s connection is the one the launch\'s calls use (one connection, four requests)', async () => {
  let connections = 0;
  const paths = [];
  const srv = createServer((req, res) => {
    paths.push(`${req.method} ${req.url.split('?')[0]}`);
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true,"token":"qlt_t","expires_in":86400}'); });
  });
  srv.on('connection', () => { connections++; });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const api = `http://127.0.0.1:${srv.address().port}`;
  try {
    const ep = Endpoints.fromSeams({ apiUrl: api });
    const c = new Controller({ key: KEY, desktop: { platform: 'linux', appId: 'org.example.tool' }, apiUrl: api, endpoints: ep, files: new MemoryFiles(), kv: new MemoryKV() });
    c._preconnect();
    const f = ep.wrap(globalThis.fetch.bind(globalThis));
    await new Promise((r) => setTimeout(r, 100));
    for (const [m, p] of [['POST', '/v1/attest'], ['POST', '/v1/register'], ['GET', '/v1/config']]) {
      const r = await f(api + p, { method: m, headers: { 'content-type': 'application/json' }, ...(m === 'POST' ? { body: '{}' } : {}) });
      await r.arrayBuffer();
    }
    assert.deepEqual(paths, ['GET /v1/health', 'POST /v1/attest', 'POST /v1/register', 'GET /v1/config']);
    assert.equal(connections, 1, 'one connection for the four requests');
  } finally { await new Promise((r) => srv.close(r)); srv.closeAllConnections(); }
});
