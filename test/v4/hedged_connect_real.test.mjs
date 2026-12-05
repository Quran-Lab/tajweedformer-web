// ENDPOINTS_40.md 28.12 (SDK 4.0.5, the hedged connect) on Node's real fetch, against local stand-ins for the four api
// hosts (production names; the endpoint set's `origins` says where each is served) with the production timings: 10 s
// without a status before the next host starts, a budget of 30 s (40 s with four hosts).
//
// A stand-in can hold each new connection: the kernel accepts it, the server reads nothing for `holdMs`, as a network
// whose connect takes that long looks to fetch (it cannot see the connect: the first sign is the status). Node's fetch
// ends a TLS handshake itself at 10 s (undici's connect timeout, UND_ERR_CONNECT_TIMEOUT), so the stand-ins hold the
// accept of plain HTTP. Every case runs beside 4.0.5's rule on its own copy of the hosts (one host at a time, each cut at
// 10 s without a status, 28.3 item 6), which fails where 28.12 succeeds. A model file on a network that takes the
// connection and never answers ends by the file's no-progress budget (28.12 item 13: 60 s). The cases run at once: about
// 61 s in all.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { Endpoints, ROLES, HEALTH_PATH } from '../../sdk4/shared/endpoints.js';
import { QuranLab4 } from '../../sdk4/frame/api4.js';
import { InstallKeys } from '../../sdk4/frame/keys.js';
import { StateStore, MemoryKV, MemoryFiles } from '../../sdk4/frame/stores.js';
import { Controller } from '../../sdk4/frame/controller.js';
import { throttleHosts } from './helpers/throttle.mjs';

const [A, AB, AG, AA] = ROLES.api;
const [C, CB] = ROLES.models;
const KEY = 'qlk_v1_apps-one_aaaaaaaaaaaaaaaaaaaaaa';
const SITE = 'https://app.example';

/**
 * One stand-in per host. modes[host]: { holdMs } holds each new connection that long before the server reads it;
 * 'silent' reads each request and never answers; { health } answers GET /v1/health with that status. Every request is
 * logged once read: { host, method, path, headers, at (ms since t0) }.
 */
async function hosts(modes, t0) {
  const log = [], servers = [], sockets = new Set(), timers = new Set(), origins = {};
  for (const host of [A, AB, AG, AA]) {
    const m = modes[host] || {};
    const http = createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        // (only the SDK's own requests, the API's /v1/ and the models' /models/: another program of the machine that
        // probes local ports, an LLM client asking GET /api/v1/models, reached a stand-in once and broke the order checked)
        if (!/^\/(v1|models)\//.test(String(req.url))) { res.writeHead(404); res.end(); return; }
        log.push({ host, method: req.method, path: req.url, headers: req.headers, at: performance.now() - t0() });
        if (m === 'silent') return;
        const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
        if (req.url === HEALTH_PATH) { send(m.health || 200, m.health ? { error: 'service_unavailable' } : { ok: true }); return; }
        if (req.url.startsWith('/v1/config')) { send(200, { v: 1 }); return; }
        if (req.url === '/v1/register' || req.url === '/v1/attest') { send(200, { ok: true, token: 'qlt_tok', expires_in: 86400 }); return; }
        send(404, { error: 'not_found' });
      });
    });
    const net = createNetServer((sock) => {
      sockets.add(sock);
      sock.on('close', () => sockets.delete(sock));
      sock.on('error', () => {});
      if (!m.holdMs) { http.emit('connection', sock); return; }
      sock.pause();
      const t = setTimeout(() => { timers.delete(t); if (!sock.destroyed) { http.emit('connection', sock); sock.resume(); } }, m.holdMs);
      timers.add(t);
    });
    await new Promise((r) => net.listen(0, '127.0.0.1', r));
    servers.push(net);
    origins[host] = `http://127.0.0.1:${net.address().port}`;
  }
  return {
    origins, log,
    close() {
      for (const t of timers) clearTimeout(t);
      for (const s of sockets) s.destroy();
      return Promise.all(servers.map((s) => new Promise((r) => s.close(() => r()))));
    },
  };
}

/** 4.0.5's rule (28.3 item 6, the web and Node): one host at a time, each cut at 10 s without a status. */
async function rule405(origins, path, init) {
  const t0 = performance.now();
  for (const host of [A, AB, AG, AA]) {
    try {
      const res = await fetch(origins[host] + path, { ...init, signal: AbortSignal.timeout(10_000) });
      await res.arrayBuffer();
      return { cls: 'taken', host, at: performance.now() - t0 };
    } catch (_) { /* no status in 10 s: the next host */ }
  }
  return { cls: 'unreachable', host: null, at: performance.now() - t0 };
}

/** One request through the SDK's endpoint set (production timings), with what it counted. */
async function hedgedRequest(origins, path, init) {
  const ep = new Endpoints({ hosts: { api: [A, AB, AG, AA] }, origins });
  const counts = [], moves = [], reports = [];
  ep.onApiRequest = (r) => counts.push(r);
  ep.onApiMove = (m) => moves.push(m);
  ep.onFailover = (f) => reports.push(f);
  const t0 = performance.now();
  let got = null, err = null;
  try { got = await ep.request('api', path, init, { fetch: globalThis.fetch, stage: path.startsWith('/v1/config') ? 'config' : 'attest' }); } catch (e) { err = e; }
  return { got, err, at: performance.now() - t0, ep, counts, moves, reports };
}

// no earlier than the stand-ins allow, and well before 4.0.5's rule gave up (40 s): a busy box only makes timers late
const near = (ms, want, max = 39_000) => ms >= want - 200 && ms < max;

test('28.12 on real fetch: slow hosts succeed where 4.0.5 failed; a POST moves only after its health probe; a probe counts nowhere', { timeout: 150_000 }, async () => {
  let t0 = performance.now();
  const since = () => t0;
  // a. every host holds each connection 12 s: a safe GET (sent to the second host too at 10 s)
  const a = await hosts({ [A]: { holdMs: 12_000 }, [AB]: { holdMs: 12_000 }, [AG]: { holdMs: 12_000 }, [AA]: { holdMs: 12_000 } }, since);
  const a405 = await hosts({ [A]: { holdMs: 12_000 }, [AB]: { holdMs: 12_000 }, [AG]: { holdMs: 12_000 }, [AA]: { holdMs: 12_000 } }, since);
  // b. the same for a POST (attest): the second host's probe is held too, and the first host answers before it is ready
  const b = await hosts({ [A]: { holdMs: 12_000 }, [AB]: { holdMs: 12_000 }, [AG]: { holdMs: 12_000 }, [AA]: { holdMs: 12_000 } }, since);
  const b405 = await hosts({ [A]: { holdMs: 12_000 }, [AB]: { holdMs: 12_000 }, [AG]: { holdMs: 12_000 }, [AA]: { holdMs: 12_000 } }, since);
  // c. the first host holds 25 s, the others never answer: a POST taken at 25 s, inside the budget
  const c = await hosts({ [A]: { holdMs: 25_000 }, [AB]: 'silent', [AG]: 'silent', [AA]: 'silent' }, since);
  const c405 = await hosts({ [A]: { holdMs: 25_000 }, [AB]: 'silent', [AG]: 'silent', [AA]: 'silent' }, since);
  // d. the first host never answers, the second is well: a POST through the frame's client moves at its probe
  const d = await hosts({ [A]: 'silent' }, since);
  // e. the first host never answers, the second's health answers 503 (a paused standby): the third takes the POST
  const e = await hosts({ [A]: 'silent', [AB]: { health: 503 } }, since);
  // f. a model file on two model hosts, each status held 12 s: 34.4's second request at 1.5 s, neither cut; taken on the
  // first at about 12 s (4.0.5 cut each request at 10 s and resumed on the next host, 16.2, with the same wait each time)
  const FILE = Uint8Array.from({ length: 64 * 1024 }, (_, i) => (i * 7) & 255);
  const f = await throttleHosts(FILE, { [C]: { delayMs: 12_000 }, [CB]: { delayMs: 12_000 } });
  // g. a model file on two model hosts that take the connection and never answer: download_failed by the file's
  // no-progress budget, 60 s (two requests of 28.12: 30 s, a pause of 1 s, 29 s), never 28.12's whole budget per resume
  const g = await hosts({ [A]: 'silent', [AB]: 'silent' }, since);
  try {
    const keys = await InstallKeys.create();
    const client = async (origins) => {
      const ep = new Endpoints({ hosts: { api: [A, AB, AG, AA] }, origins });
      const ql = new QuranLab4({ key: KEY, site: SITE, endpoints: ep, state: await StateStore.open(new MemoryKV()), keys, autoSend: false, issues: false });
      const counts = [], moves = [], reports = [];
      ep.onApiRequest = (r) => counts.push(r);
      ep.onApiMove = (m) => moves.push(m);
      ep.onFailover = (f) => reports.push(f);
      return { ql, ep, counts, moves, reports };
    };
    const dq = await client(d.origins), eq = await client(e.origins);
    const fkv = new MemoryKV();
    const ctl = new Controller({ key: KEY, site: SITE, files: new MemoryFiles(), kv: fkv, download: { pausesMs: [1000, 2000, 4000, 8000, 16000] },
      endpoints: { hosts: { models: [C, CB] }, origins: f.origins } });
    ctl.state = await StateStore.open(fkv);
    ctl.ql = { modelHeaders: async () => ({}), rawFetch: (u, i) => fetch(u, i), noteModelServed() {}, noteModelRefusal() {}, _token: null };
    const gkv = new MemoryKV();
    const gctl = new Controller({ key: KEY, site: SITE, files: new MemoryFiles(), kv: gkv, endpoints: { hosts: { models: [C, CB] }, origins: { [C]: g.origins[A], [CB]: g.origins[AB] } } });
    gctl.state = await StateStore.open(gkv);
    gctl.ql = { modelHeaders: async () => ({}), rawFetch: (u, i) => fetch(u, i), noteModelServed() {}, noteModelRefusal() {}, _token: null };
    t0 = performance.now();
    const timed = async (p) => { const s = performance.now(); try { return { v: await p, at: performance.now() - s }; } catch (x) { return { x, at: performance.now() - s }; } };
    const post = { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', redirect: 'error' };
    const [ra, ra405, rb, rb405, rc, rc405, rd, re, rf, rg] = await Promise.all([
      hedgedRequest(a.origins, '/v1/config', { redirect: 'error' }), rule405(a405.origins, '/v1/config', {}),
      hedgedRequest(b.origins, '/v1/attest', post), rule405(b405.origins, '/v1/attest', post),
      hedgedRequest(c.origins, '/v1/attest', post), rule405(c405.origins, '/v1/attest', post),
      timed(dq.ql._call('POST', '/v1/register', { auth: 'key', body: {} })),
      timed(eq.ql._call('POST', '/v1/register', { auth: 'key', body: {} })),
      timed(ctl._get(`https://${C}/models/x/file.bin`, { size: FILE.length })),
      timed(gctl._get(`https://${C}/models/x/file.bin`, { size: FILE.length })),
    ]);
    const out = { a: [ra.got && ra.got.host, Math.round(ra.at), ra405.cls, Math.round(ra405.at)], b: [rb.got && rb.got.host, Math.round(rb.at), rb405.cls, Math.round(rb405.at)],
      c: [rc.got && rc.got.host, Math.round(rc.at), rc405.cls, Math.round(rc405.at)], d: Math.round(rd.at), e: Math.round(re.at), f: Math.round(rf.at), g: Math.round(rg.at) };
    console.log(`# 28.12 real fetch (ms): ${JSON.stringify(out)}`);

    // a. taken on the first host at about 12 s; the second host was sent the GET at 10 s; 4.0.5: unreachable at 40 s
    assert.equal(ra.got.cls, 'taken');
    assert.equal(ra.got.host, A);
    assert.ok(near(ra.at, 12_000), `a: ${ra.at} ms`);
    assert.equal(ra.ep.lastFailover, null, 'a: ended on the first host: no failover');
    // (the GET went to the first two hosts: the second's, sent at 10 s, was closed with no status and counts timeout)
    assert.deepEqual(ra.counts.map((x) => [x.host, x.cls]).sort(), [[A, null], [AB, 'timeout']].sort(), 'a: the second host closed with no status counts timeout');
    assert.equal(ra.got.fallback, true, 'a: sent to two hosts');
    assert.deepEqual([ra405.cls, ra405.at >= 39_500], ['unreachable', true], `a, 4.0.5: ${ra405.cls} at ${ra405.at} ms`);

    // b. the POST taken on the first host at about 12 s; the second host's probe never became ready, nothing else was
    // sent there; 4.0.5: unreachable at 40 s
    assert.equal(rb.got.host, A);
    assert.ok(near(rb.at, 12_000), `b: ${rb.at} ms`);
    assert.deepEqual(b.log.filter((x) => x.path === '/v1/attest').map((x) => x.host), [A], 'b: the POST went to the first host only');
    assert.deepEqual(rb.counts.map((x) => x.host), [A], 'b: one request counted, no probe');
    assert.equal(rb.got.fallback, false, 'b: a probe is no host asked');
    assert.deepEqual([rb405.cls, rb405.at >= 39_500], ['unreachable', true], `b, 4.0.5: ${rb405.cls} at ${rb405.at} ms`);

    // c. taken at about 25 s on the first host (probes of the silent hosts at 10, 20 and 30 s); 4.0.5: unreachable at 40 s
    assert.equal(rc.got.host, A);
    assert.ok(near(rc.at, 25_000), `c: ${rc.at} ms`);
    assert.deepEqual(c.log.filter((x) => x.path === HEALTH_PATH).map((x) => x.host), [AB, AG], 'c: the probes read by then (the third at 30 s was not due)');
    assert.deepEqual([rc405.cls, rc405.at >= 39_500], ['unreachable', true], `c, 4.0.5: ${rc405.cls} at ${rc405.at} ms`);

    // d. the frame's client: the POST to the first host, no status; at 10 s GET /v1/health to the second, with no
    // header of the SDK's (no preflight in a browser); then the POST there, taken
    assert.ok(rd.v !== undefined, `d: ${rd.x}`);
    assert.ok(near(rd.at, 10_000, 25_000), `d: ${rd.at} ms`);
    const dl = d.log.map((x) => [x.host, x.method, x.path]);
    assert.deepEqual(dl, [[A, 'POST', '/v1/register'], [AB, 'GET', HEALTH_PATH], [AB, 'POST', '/v1/register']], 'd: the POST moved after the probe');
    const probe = d.log[1].headers, sent = d.log[2].headers;
    assert.equal(sent['x-qlab-site'], SITE, 'd: the request names the site');
    for (const h of ['x-qlab-site', 'x-qlab-key', 'authorization', 'content-type', 'origin']) assert.equal(probe[h], undefined, `d: the probe carries no ${h}`);
    assert.ok(d.log[1].at >= 9_800, `d: the probe at ${d.log[1].at} ms`);
    assert.deepEqual(dq.counts.map((x) => [x.host, x.route, x.cls]), [[A, 'register', 'timeout'], [AB, 'register', null]], 'd: the probe is counted nowhere');
    assert.deepEqual(dq.moves.map((m) => [m.host, m.to, m.why]), [[A, AB, 'timeout']]);
    assert.deepEqual(dq.reports.map((r) => [r.stage, r.reason]), [['register', 'connect_timeout']], 'd: one silent failover report, the first host\'s connect_timeout');
    const lf = dq.ep.lastFailover;
    assert.deepEqual([lf.from, lf.to, lf.reason, lf.status], [A, AB, 'connect_timeout', null]);
    assert.equal(dq.ep.roles.api.p, AB, 'd: the host that answered is P');

    // e. the second host's probe answered 503: no request there; the third is probed at once and takes the POST
    assert.ok(re.v !== undefined, `e: ${re.x}`);
    assert.ok(near(re.at, 10_000, 25_000), `e: ${re.at} ms`);
    assert.deepEqual(e.log.map((x) => [x.host, x.method, x.path]), [[A, 'POST', '/v1/register'], [AB, 'GET', HEALTH_PATH], [AG, 'GET', HEALTH_PATH], [AG, 'POST', '/v1/register']]);
    assert.ok(eq.counts.every((x) => x.host !== AB) && eq.moves.every((m) => m.host !== AB && m.to !== AB), 'e: the probed standby is counted nowhere');
    assert.deepEqual([eq.ep.lastFailover.from, eq.ep.lastFailover.to, eq.ep.lastFailover.reason], [A, AG, 'connect_timeout']);
    assert.equal(eq.ep.holdsState().length, 0, 'e: a probe\'s 503 holds nothing');
    assert.equal(eq.ep.roles.api.p, AG);

    // f. the model file taken whole from the first host at about 12 s; the second host was sent the same request at 1.5 s
    assert.ok(rf.v !== undefined, `f: ${rf.x}`);
    assert.equal(Buffer.compare(Buffer.from(rf.v), Buffer.from(FILE)), 0, 'f: the file');
    assert.ok(near(rf.at, 12_000), `f: ${rf.at} ms`);
    assert.deepEqual(f.log.map((x) => x.host), [C, CB], 'f: the first host, then 34.4 second request');
    assert.ok(f.log[1].at >= 1_300, `f: the second request at ${f.log[1].at} ms`);
    assert.equal(ctl.ep.roles.models.p, C);
    assert.equal(ctl.ep.lastFailover, null, 'f: ended on the first host: no failover');

    // g. download_failed (connect_timeout) at about 60 s: two requests of the file, each host asked once per request
    assert.ok(rg.x, 'g: the call failed');
    assert.deepEqual([rg.x.code, rg.x.why], ['download_failed', 'connect_timeout']);
    assert.ok(near(rg.at, 60_000, 66_000), `g: ${rg.at} ms`);
    assert.deepEqual(g.log.map((x) => x.host), [A, AB, A, AB], 'g: two requests (34.4 second at 1.5 s each), then no resume');
  } finally {
    await Promise.all([a, a405, b, b405, c, c405, d, e, f, g].map((x) => x.close()));
  }
});
