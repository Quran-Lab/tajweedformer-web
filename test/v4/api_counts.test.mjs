// API_40.md section 37 (SDK 4.0.5): every API request counted per host and route (the `api` field), and the time to a
// ready model (`ready`). Replays vectors/api_40.json through the SDK's own code (37.8 item 1): `routes` (apiRouteOf),
// `classes` (Endpoints.request with its class mapper, the one 34.9.1's `hosts` uses), `buckets`, and `sends` (one
// install's calls, readies, seals, midnight and telemetry off, through Endpoints.request and Telemetry4, the bodies
// compared). Each test fails when it reads fewer cases than the file holds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Endpoints } from '../../sdk4/shared/endpoints.js';
import { apiRouteOf, bucketOf, API_ROUTES, TOTAL_MS_BOUNDS, READY_S_BOUNDS } from '../../sdk4/shared/apistats.js';
import { Telemetry4, SEND_API } from '../../sdk4/frame/telemetry4.js';
import { FAIL_KEYS, PROTO_KEYS } from '../../sdk4/shared/classes.js';

const V = JSON.parse(readFileSync(new URL('../vectors40/api_40.json', import.meta.url), 'utf8'));
const memState = () => { const m = new Map(); return { get: (k) => (m.has(k) ? structuredClone(m.get(k)) : null), set: (k, v) => { if (v === null || v === undefined) m.delete(k); else m.set(k, structuredClone(v)); }, flush: async () => {} }; };
const REQ = { config: ['GET', '/v1/config?bucket=1&sdk=4.0.5'], challenge: ['GET', '/v1/attest/challenge'], attest: ['POST', '/v1/attest'], assert: ['POST', '/v1/attest/assert'],
  register: ['POST', '/v1/register'], lease: ['POST', '/v1/model-key'], events: ['POST', '/v1/events'], issues: ['POST', '/v1/issues'], sharing: ['POST', '/v1/uploads'] };

test('37.2, 37.3, 37.5: the routes, keys and bounds are the server\'s; the switch is on (the server takes api and ready)', () => {
  assert.deepEqual([...API_ROUTES], V.telemetry.routes);
  assert.deepEqual([...FAIL_KEYS], V.telemetry.fail_keys);
  assert.deepEqual([...PROTO_KEYS], V.telemetry.proto_keys);
  assert.deepEqual([...TOTAL_MS_BOUNDS], V.buckets.total_ms_bounds);
  assert.deepEqual([...TOTAL_MS_BOUNDS], V.buckets.connect_ms_bounds);
  assert.deepEqual([...READY_S_BOUNDS], V.buckets.ready_s_bounds);
  assert.equal(SEND_API, true);
});

test('37.7 routes: every case', () => {
  assert.ok(V.routes.length >= 18);
  for (const c of V.routes) assert.equal(apiRouteOf(c.method, c.path), c.route, `${c.method} ${c.path}`);
});

test('37.7 buckets: every time on and around each bound', () => {
  for (const c of V.buckets.ms) assert.equal(bucketOf(c.ms, TOTAL_MS_BOUNDS), c.bucket, `${c.ms} ms`);
  for (const c of V.buckets.s) assert.equal(bucketOf(c.s, READY_S_BOUNDS), c.bucket, `${c.s} s`);
});

// one answer as fetch gives it (on a clock that moves by its `ms`)
function answerOf(a, clock) {
  if (a.error) {
    const code = { dns: 'ENOTFOUND', connect: 'ECONNREFUSED', tls: 'CERT_HAS_EXPIRED' }[a.error];
    if (a.error === 'timeout') return Promise.reject(Object.assign(new Error('no answer'), { name: 'TimeoutError' }));
    return Promise.reject(Object.assign(new TypeError('fetch failed'), code ? { cause: Object.assign(new Error(code), { code }) } : {}));
  }
  clock.now += a.ms || 0;
  const body = a.json_error ? JSON.stringify({ error: a.status === 429 ? 'rate_limited' : 'refused' }) : a.status === 304 ? null : '{"ok":true}';
  if (a.cut) {
    const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"ok":')); c.error(new Error('the connection ended')); } });
    return Promise.resolve(new Response(stream, { status: a.status }));
  }
  return Promise.resolve(new Response(body, { status: a.status, headers: { 'content-type': 'application/json' } }));
}

// one call of a route on its hosts, through the real failover and its counts; `t` the telemetry (or null)
async function call(route, hosts, answers, { t = null, clock = { now: 0 }, online = null } = {}) {
  const ep = new Endpoints({ hosts: { api: hosts }, headMs: 1000 });
  const recs = [], moves = [];
  ep.mono = () => clock.now;
  const byHost = new Map(hosts.map((h, i) => [h, answers[i]]));
  ep.timings = { now: () => 0, take: (url) => { const a = byHost.get(new URL(url).host); return a && (a.proto || a.conn) ? { proto: a.proto || null, conn: a.conn || null, connectMs: Number.isFinite(a.connect_ms) ? a.connect_ms : null } : null; } };
  ep.online = online;
  ep.onApiRequest = (r) => { recs.push(r); if (t) t.recordApi(r); };
  ep.onApiMove = (m) => { moves.push(m); if (t) t.recordApiMove(m); };
  const [method, path] = REQ[route];
  const fetch = (url) => answerOf(byHost.get(new URL(url).host), clock);
  const conditional = answers.some((a) => a.conditional);
  const accept = answers.some((a) => a.not_answer) ? async () => null : null;
  let got = null;
  try { got = await ep.request('api', path, { method, headers: conditional ? { 'if-none-match': '"e1"' } : {} }, { fetch, notModified: conditional, accept }); } catch (_) { got = { cls: 'unreachable' }; }
  return { got, recs, moves };
}

test('37.7 classes: every answer read by 28.3 and classed as the server reads it', async () => {
  assert.ok(V.classes.length >= 21);
  const reading = { taken: 'taken', refused: 'refusal', slow_down: 'slow_down', unreachable: 'unreachable' };
  for (const c of V.classes) {
    const { got, recs } = await call(c.route, ['api.quranlab.ai'], [c.answer], { online: c.answer.error === 'offline' ? () => false : () => true });
    assert.equal(reading[got.cls], c.reading, `${c.name}: 28.3`);
    assert.equal(recs.length, 1, `${c.name}: counted once`);
    assert.equal(recs[0].cls, c.class, `${c.name}: its class`);
    assert.equal(recs[0].route, c.route);
    // a time only for an answer read whole
    assert.equal(recs[0].totalMs === null, !!(c.answer.error || c.answer.cut), `${c.name}: total_ms`);
  }
});

const norm = (list) => (list || []).map((e) => ({ ...e, fail: Object.fromEntries(Object.entries(e.fail || {}).filter(([, n]) => n > 0)),
  proto: Object.fromEntries(Object.entries(e.proto || {}).filter(([, n]) => n > 0)) }));

test('37.7 sends: every case replayed on Endpoints.request and Telemetry4; the bodies sealed are the case\'s', async () => {
  assert.ok(V.sends.length >= 14, `${V.sends.length} cases`); //
  let read = 0;
  for (const c of V.sends) {
    const clock = { now: 0 };
    let wall = Date.parse('2026-11-24T09:00:00Z');
    const state = memState();
    const t = new Telemetry4({ state, platform: 'web', sdkVersion: '4.0.5', clock: () => wall, sendHosts: true });
    const bodies = [];
    for (const st of c.steps) {
      wall += 60_000;
      if (st[0] === 'call') await call(st[1], st[2], st[3], { t, clock, online: () => true });
      else if (st[0] === 'ready') { if (st[1] === 'not_ready') t.recordReady('not_ready'); else t.recordReady(st[1], st[2]); }
      else if (st[0] === 'seal') {
        // a seal marked `other`: the delta carries something besides api and ready (here a launch)
        if (st.includes('other')) t.count('launches');
        const before = new Set(t.reports().map((r) => r.report_id));
        t.seal();
        for (const r of t.reports()) if (!before.has(r.report_id)) bodies.push(JSON.parse(r.body));
      } else if (st[0] === 'midnight') {
        // (the web seals a day that ended at its next send point; marked `other`, that day's last delta has more)
        if (st.includes('other')) t.count('launches');
        wall = Date.parse('2026-11-25T00:00:30Z');
      }
      else if (st[0] === 'off') { t.clear(); t.enabled = false; }
      else assert.fail(`a step ${st[0]}`);
    }
    const got = bodies.filter((b) => b.api || b.ready).map((b) => ({ day: b.day, api: norm(b.api), ...(b.ready ? { ready: b.ready } : {}) }));
    const want = c.bodies.map((b) => ({ day: b.day, api: norm(b.api), ...(b.ready ? { ready: b.ready } : {}) }));
    assert.deepEqual(got, want, c.name);
    read++;
  }
  assert.equal(read, V.sends.length);
});

test('37.4: api and ready never go in the send after a download (34.9.2: hosts alone)', () => {
  const state = memState();
  const t = new Telemetry4({ state, platform: 'web', sdkVersion: '4.0.5', clock: () => Date.UTC(2026, 10, 24, 9) });
  t.recordApi({ host: 'api.quranlab.ai', route: 'config', cls: null, totalMs: 80 });
  t.recordReady('later', 3);
  t.recordHost('cdn.quranlab.ai', { requests: 1, ttfbMs: 50, bytes: 10, files: 1 });
  assert.equal(t.sealHosts(), 1);
  const b = JSON.parse(t.reports()[0].body);
  assert.equal(b.api, undefined);
  assert.equal(b.ready, undefined);
  t.seal();
  const d = JSON.parse(t.reports()[1].body);
  assert.equal(d.api.length, 1);
  assert.deepEqual(d.ready, { first: Array(9).fill(0), later: [0, 0, 1, 0, 0, 0, 0, 0, 0], not_ready: 0, day_first: 1 });
});

test('37.5, 37.8 item 4: ready runs from the first ask, not the Client\'s creation; once per process; first or later; a failed ask is not_ready only', async () => {
  const { Controller } = await import('../../sdk4/frame/controller.js');
  const { MemoryFiles, MemoryKV } = await import('../../sdk4/frame/stores.js');
  for (const [firstLaunch, fails, want] of [[false, false, 'later'], [true, false, 'first'], [false, true, 'not_ready']]) {
    let now = 0;
    const c = new Controller({ key: 'qlk_v1_apps-one_aaaaaaaaaaaaaaaaaaaaaa', site: 'https://app.example', files: new MemoryFiles(), kv: new MemoryKV(), clock: () => now });
    const state = memState();
    const t = new Telemetry4({ state, platform: 'web', sdkVersion: '4.0.5', clock: () => Date.UTC(2026, 10, 24, 9) });
    c.ql = { telemetry: t, firstLaunch };
    now = 5 * 60_000; // the ask comes 5 minutes after the Client was made: those minutes are no one's wait
    c._openModel = async () => { now += 800; if (fails) throw new Error('download_failed'); return { id: 'm' }; };
    await c.openModel({}).catch(() => {});
    c._prefetch = async () => { now += 60_000; return {}; };
    await c.prefetch({}); // a later ask of the same process: not counted
    const r = Object.values(state.get('telemetry.days'))[0].v4.ready;
    if (want === 'not_ready') assert.deepEqual([r.not_ready, r.first.concat(r.later).reduce((a, b) => a + b, 0)], [1, 0]);
    else assert.deepEqual(r[want], [1, 0, 0, 0, 0, 0, 0, 0, 0], `${want}: 0.8 s, the first bucket (under 1 s)`);
  }
});

test('37.8 item 2 on the real client: a first host refusing the connection and a second that answers: connect and a move on the first, day_first once per route, the body taken', async () => {
  const { createServer } = await import('node:http');
  const { createServer: netServer } = await import('node:net');
  const { QuranLab4 } = await import('../../sdk4/frame/api4.js');
  const { signedConfig, TRUSTED } = await import('./helpers/vector-answers.mjs');
  const srv = createServer((req, res) => {
    const p = req.url.split('?')[0];
    if (p === '/v1/config') { const c = signedConfig(); res.writeHead(200, c.headers); res.end(Buffer.from(c.body)); return; }
    req.resume();
    req.on('end', () => { res.writeHead(p === '/v1/events' ? 202 : 200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const closed = await new Promise((res) => { const s = netServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
  const A = 'api.quranlab.ai', B = 'api-b.tajweedformer.com';
  try {
    const ep = new Endpoints({ hosts: { api: [A, B] }, origins: { [A]: `http://127.0.0.1:${closed}`, [B]: `http://127.0.0.1:${srv.address().port}` } });
    const state = memState();
    const ql = new QuranLab4({ key: 'qlk_v1_apps-one_aaaaaaaaaaaaaaaaaaaaaa', endpoints: ep, state, trustedKeys: TRUSTED, autoSend: false, issues: false,
      desktop: { platform: 'linux', appId: 'org.example.tool' }, keys: { spki: new Uint8Array(1), signSpki: new Uint8Array(1), installHex: '00' } });
    ql._token = { token: 'tok', exp: Date.now() / 1000 + 86400 };
    ql.installCert = 'cert';
    await ql.register();
    await ql.refreshConfig();
    ql.telemetry.seal();
    const body = JSON.parse(ql.telemetry.reports().slice(-1)[0].body);
    const e = Object.fromEntries(body.api.map((x) => [`${x.host} ${x.route}`, x]));
    assert.deepEqual(e[`${A} register`].fail, { connect: 1 });
    assert.deepEqual(e[`${A} register`].moves, [{ to: B, why: 'connect', n: 1 }], 'the move, on the host left');
    assert.equal(e[`${A} config`], undefined, 'the config asked B first: P moved (28.3 item 5)');
    for (const route of ['register', 'config']) {
      assert.equal(e[`${B} ${route}`].requests, 1);
      assert.equal(e[`${B} ${route}`].total_ms.reduce((a, b) => a + b, 0), 1, 'its time to the whole answer');
      assert.deepEqual([e[`${B} ${route}`].new_conn, e[`${B} ${route}`].reused, e[`${B} ${route}`].proto], [0, 0, {}], 'Node tells neither (37.3)');
    }
    assert.equal(body.api.filter((x) => x.route === 'register').reduce((n, x) => n + x.day_first, 0), 1, 'day_first once per route');
  } finally { srv.closeAllConnections(); await new Promise((r) => srv.close(r)); }
});

test('37.3 item 3: total_ms ends at the answer\'s last byte, not after the route\'s own check (a lease\'s runs the Core and may fetch the manifest)', async () => {
  const clock = { now: 0 };
  const ep = new Endpoints({ hosts: { api: ['api.quranlab.ai'] }, headMs: 1000 });
  const recs = [];
  ep.mono = () => clock.now;
  ep.onApiRequest = (r) => recs.push(r);
  const fetch = () => { clock.now += 120; return Promise.resolve(new Response('{"lease":"x"}', { status: 200 })); };
  const accept = async () => { clock.now += 5000; return { ok: true }; }; // the check's own time
  const got = await ep.request('api', '/v1/model-key', { method: 'POST' }, { fetch, accept });
  assert.equal(got.cls, 'taken');
  assert.equal(recs[0].totalMs, 120);
});

test('37.8 item 6: a Client left open with no take makes no POST /v1/events for an hour of send points; one take, and the next send posts with the held events counts', async () => {
  const { QuranLab4 } = await import('../../sdk4/frame/api4.js');
  const { signedConfig, TRUSTED } = await import('./helpers/vector-answers.mjs');
  let now = Date.UTC(2026, 10, 24, 9);
  const posts = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    if (u.pathname === '/v1/events') { posts.push(JSON.parse(init.body)); return new Response('{}', { status: 202 }); }
    if (u.pathname === '/v1/config') { const c = signedConfig(Math.floor(now / 1000)); return new Response(c.body, { status: 200, headers: c.headers }); }
    return new Response('{"ok":true}', { status: 200 });
  };
  const m = new Map();
  const state = { get: (k) => (m.has(k) ? structuredClone(m.get(k)) : null), set: (k, v) => { if (v == null) m.delete(k); else m.set(k, structuredClone(v)); }, flush: async () => {} };
  // the production api hosts (the counts are of Quran Lab's hosts only), answered here
  const ql = new QuranLab4({ key: 'qlk_v1_apps-one_aaaaaaaaaaaaaaaaaaaaaa', endpoints: new Endpoints({ clock: () => now }), fetch, state, trustedKeys: TRUSTED, autoSend: false,
    issues: false, clock: () => now, site: 'https://app.example', keys: { spki: new Uint8Array(1), signSpki: new Uint8Array(1), installHex: '00' } });
  ql._token = { token: 'tok', exp: now / 1000 + 86400 };
  ql.installCert = 'cert';
  await ql.launch();
  await ql.launchSent;
  now += 15 * 60_000;
  await ql.sendTelemetry('interval'); // the first send after the start: the launch's api counts (config, register...)
  const after = posts.length;
  for (let i = 0; i < 4; i++) { now += 15 * 60_000; await ql.sendTelemetry('interval'); }
  assert.equal(posts.length, after, 'no POST /v1/events for an hour of send points');
  // one take: the next send point posts, with the events counts held beside the take's
  ql.telemetry.recordTake({ samples: 16000 * 5, sampleRate: 16000 });
  now += 15 * 60_000;
  await ql.sendTelemetry('interval');
  assert.equal(posts.length, after + 1);
  const b = posts.at(-1);
  assert.ok(b.take_s, 'the take\'s counts');
  const ev = b.api.find((e) => e.route === 'events');
  assert.ok(ev && ev.requests >= 1, `the held events counts: ${JSON.stringify(b.api)}`);
});
