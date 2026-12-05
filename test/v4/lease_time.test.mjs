// Spec fix 17's SDK side (PROTECTED_MODEL.md 18.4.7.4, UPDATE_41.md 44.8): every lease answer that carries `time`, the
// server's signed time, is handed to qlc_lease_time before qlc_lease_accept of the same answer, where the engine
// exports it; never an error the app sees; a Core without it is handed nothing; a refusal's time is the Core's own to
// read (qlc_refusal_accept takes the whole body). Through the real Core of the test engine (4.1.0-c4's source, which
// has qlc_lease_time) and the stand-in API, which signs `time` for every answer to a request that carried core.clock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { fakeServer, patient } from './helpers/fake-api.mjs';
import { loadEngine, testBuild } from './helpers/env.mjs';
import { Controller } from '../../sdk4/frame/controller.js';
import { MemoryFiles, MemoryKV } from '../../sdk4/frame/stores.js';
import { QLC, Core } from '../../sdk4/frame/core.js';

const engine = await loadEngine();
const dir = testBuild();
const skip = !engine ? 'no packaged engine' : !dir ? 'no protected test build (QL_TEST_BUILD)' : false;
const DAY = 86_400_000;

async function page(srv, { o = {}, eng = engine } = {}) {
  const c = patient(new Controller({ key: srv.apiKey, site: srv.site, apiUrl: 'https://api.test', modelsUrl: 'https://cdn.test/models', fetch: srv.fetch,
    files: new MemoryFiles(), kv: new MemoryKV(), engine: eng, trustedKeys: [srv.trustedKey], turnstile: srv.turnstile, autoSend: false, ...o }));
  await c.init();
  return c;
}
// the Core's calls of a lease, in order
function spy(c) {
  const calls = [];
  const lt = c.core.leaseTime.bind(c.core), la = c.core.leaseAccept.bind(c.core);
  c.core.leaseTime = (t) => { const r = lt(t); calls.push(['time', r && r.status, r && r.detail]); return r; };
  c.core.leaseAccept = async (...a) => { calls.push(['accept']); return la(...a); };
  return calls;
}

test('the engine exports qlc_lease_time (4.1.0-c4\'s source, QLC_CLOCK_ANCHOR), and the lease ask carries the clock record', { skip }, async () => {
  const srv = await fakeServer({ cdnDir: dir });
  const c = await page(srv);
  assert.equal(typeof c.core.M._qlc_lease_time, 'function');
  await c.openModel();
  const ask = srv.state.requests.find((r) => r.path === 'POST /v1/model-key').body;
  assert.match(ask.core.clock, /^[A-Za-z0-9_-]{48}$/);
  await c.close();
});

test('18.4.7.4: each lease answer\'s signed time goes to the Core before the accept of the same answer; it answers the Core\'s own ask (QLC_OK, detail 0)', { skip }, async () => {
  const srv = await fakeServer({ cdnDir: dir });
  const c = await page(srv);
  const calls = spy(c);
  await c.openModel();
  assert.deepEqual(calls, [['time', QLC.OK, 0], ['accept']], 'the time first, then the accept');
  assert.equal(srv.state.timesGiven, 1);
  await c.close();
});

test('44.11 item 7: a Core whose clock runs 2 days ahead takes the fresh lease, because its time was handed over first; without the time it refuses the same answer as expired', { skip }, async () => {
  const clock = { boot: 0 };
  const srv = await fakeServer({ cdnDir: dir });
  const o = { coreClock: { wall: () => Date.now(), boot: () => performance.now() + clock.boot } };
  const c = await page(srv, { o });
  await c.openModel();
  // the Core's counter runs 2 days ahead of the server (an SDK counter run fast): its clock says 2 days later
  clock.boot = 2 * DAY;
  assert.ok(c.core.tick().now - Math.floor(Date.now() / 1000) > DAY / 1000, 'the Core\'s clock is ahead');
  const calls = spy(c);
  const li = await c._lease(c.model.src);
  assert.equal(li.build, c.model.src.build, 'the fresh lease taken');
  assert.deepEqual(calls.map((x) => x[0]), ['time', 'accept']);
  assert.ok(Math.abs(c.core.tick().now - Math.floor(Date.now() / 1000)) < 120, 'the Core\'s clock set back to the server\'s time');
  assert.ok(c.core.tick().valid);
  await c.close();
  // the same, the time not handed over (a Core before spec fix 17 would be here): the lease is refused as it arrives
  clock.boot = 0;
  const d = await page(srv, { o });
  await d.openModel();
  clock.boot = 2 * DAY;
  d.core.leaseTime = () => null;
  let err = null;
  try { await d._lease(d.model.src); } catch (e) { err = e; }
  assert.ok(err, 'refused');
  assert.equal(err.error_code, 'expired_on_arrival');
  await d.close();
});

test('44.8 item 3: a time the Core refuses (not signed by the pinned key) changes nothing: the lease is accepted, no error reaches the app', { skip }, async () => {
  const srv = await fakeServer({ cdnDir: dir });
  srv.state.time = 'eA.eA';
  const c = await page(srv);
  const calls = spy(c);
  const info = await c.openModel();
  assert.ok(info.build);
  assert.equal(calls[0][0], 'time');
  assert.equal(calls[0][1], QLC.E_LEASE, 'refused by the Core (a QLC_D_TIME_* detail)');
  assert.ok(calls[0][2] >= 1 && calls[0][2] <= 4);
  assert.equal(calls[1][0], 'accept');
  await c.close();
});

test('a lease answer without `time` hands nothing over', { skip }, async () => {
  const srv = await fakeServer({ cdnDir: dir });
  srv.state.noTime = true;
  const c = await page(srv);
  const calls = spy(c);
  await c.openModel();
  assert.deepEqual(calls, [['accept']]);
  await c.close();
});

test('a Core that does not export qlc_lease_time is handed nothing (leaseTime: null), and never throws', () => {
  assert.equal(Core.prototype.leaseTime.call({ M: {} }, 'a.b'), null);
  assert.equal(Core.prototype.leaseTime.call({ M: { _qlc_lease_time: () => { throw new Error('x'); } }, _bytes: () => 1, _with: (p, f) => f() }, 'a.b'), null);
});

// the c3 engine (4.0.0-c3, quranlab-core f006676), where it is on the machine: no qlc_lease_time; its leases as before
const C3 = process.env.QL_ENGINE_C3_DIR || '';
test('the c3 engine has no qlc_lease_time: nothing is handed over, and the lease answer with `time` is taken as before', { skip: skip || (!existsSync(`${C3}/qlcore.mjs`) && 'no c3 engine on this machine (QL_ENGINE_C3_DIR)') }, async () => {
  const factory = (await import(pathToFileURL(`${C3}/qlcore.mjs`).href)).default;
  const eng = { factory, wasm: new Uint8Array(readFileSync(`${C3}/qlcore.wasm`)) };
  const srv = await fakeServer({ cdnDir: dir });
  const c = await page(srv, { eng });
  assert.equal(typeof c.core.M._qlc_lease_time, 'undefined');
  srv.state.time = 'eA.eA'; // (a c3 request carries no clock: the stand-in gives a time only because the test says so)
  const calls = spy(c);
  const info = await c.openModel();
  assert.ok(info.build);
  assert.deepEqual(calls, [['time', null, null], ['accept']], 'nothing taken by the Core, the lease accepted');
  await c.close();
});

test('a signed stop with `time`: the whole body goes to qlc_refusal_accept, which takes the time first', { skip }, async () => {
  const srv = await fakeServer({ cdnDir: dir });
  const c = await page(srv);
  await c.openModel();
  srv.state.stop = 'key_revoked';
  c._leaseGood.clear(); // (past the lease floor of 44.6.5: the request goes)
  const bodies = [];
  const ra = c.core.refusalAccept.bind(c.core);
  c.core.refusalAccept = (text, key) => { bodies.push(JSON.parse(text)); return ra(text, key); };
  await c._lease(c.model.src).catch(() => {});
  assert.equal(bodies.length, 1);
  assert.equal(typeof bodies[0].time, 'string', 'the refusal carried the time, handed whole');
  assert.equal(c.core.tick().stopped, true, 'the Core verified the stop');
  await c.close();
});
