// Section 40 through the frame's own code: an answer the SDK does not take names its
// check, the request goes to the next api host (40.4 item 3, the token's routes too), the report carries the check and
// the chain of the operation (40.5, 40.6), and diagnose() the last failure and the failover's check. The 4.0.2 report
// that started it (40.1 item 2): every api host answered the renewal with a lease the Core refused as expired on
// arrival, and the app got needs_connection for an answered request, the detail and the hosts lost.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeServer, patient, signCert } from './helpers/fake-api.mjs';
import { loadEngine, testBuild } from './helpers/env.mjs';
import { Controller } from '../../sdk4/frame/controller.js';
import { errorOf } from '../../sdk4/frame/serve.js';
import { QuranLab4 } from '../../sdk4/frame/api4.js';
import { Endpoints, ROLES } from '../../sdk4/shared/endpoints.js';
import { MemoryFiles, MemoryKV } from '../../sdk4/frame/stores.js';
import { classify, publicCause } from '../../web/platform/error-reports.js';
import { renewDue } from '../../sdk4/shared/checks.js';
import { respond, TRUSTED } from './helpers/vector-answers.mjs';

const engine = await loadEngine();
const dir = testBuild();
const skip = !engine ? 'no packaged engine (python scripts/build_web4.py engine)' : !dir ? 'no protected test build (QL_TEST_BUILD)' : false;
const [A, B, G, Z] = ROLES.api;
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const memState = () => { const m = new Map(); return { get: (k) => (m.has(k) ? structuredClone(m.get(k)) : null), set: (k, v) => { if (v === null || v === undefined) m.delete(k); else m.set(k, structuredClone(v)); } }; };
const KEY = 'qlk_v1_apps-one_aaaaaaaaaaaaaaaaaaaaaa';
const INSTALL = 'ab'.repeat(32);
const keys = { spki: new Uint8Array(1), signSpki: new Uint8Array(1), installHex: INSTALL, hw: false, attestSig: async () => 'c2ln' };
const GOOD_CHALLENGE = `c1.1795000300.${'A'.repeat(22)}.${'b'.repeat(22)}`;
const cert = (install = INSTALL) => signCert({ app: 'https://app.example', platform: 'web', key: 'k', install, sign: '-', att: 'none', hw: 0, iat: 1, exp: 2000000000,
  recheck: 0, batch: '-', digest: '-' });

// the frame's platform client over the four api hosts, each answering `answer(host, path)` (null: a 404)
function client(answer) {
  const asked = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    asked.push(`${u.host} ${u.pathname}`);
    if (u.pathname === '/v1/issues' || u.pathname === '/v1/events') return json(202, {});
    if (u.pathname === '/v1/config') return respond({ status: 200, body: 'json' }, 'config');
    return answer(u.host, u.pathname, init) || json(404, { error: 'not_found' });
  };
  const ql = new QuranLab4({ key: KEY, site: 'https://app.example', fetch, state: memState(), trustedKeys: TRUSTED, autoSend: false, keys,
    endpoints: new Endpoints({ headMs: 2000 }) });
  return { ql, asked };
}

test('40.4 item 3: a challenge 200 in a wrong form on the first host is that host unreachable, the second host answers; the failover report and lastFailover name the check', async () => {
  const { ql, asked } = client((host, path) => (path === '/v1/attest/challenge' ? json(200, { challenge: host === A ? 'c1.12.abc.def' : GOOD_CHALLENGE }) : null));
  ql._token = { token: 'qlt_tok', exp: Date.now() / 1000 + 86400 };
  ql.installCert = cert();
  assert.equal(await ql.challenge(), GOOD_CHALLENGE);
  assert.deepEqual(asked.filter((x) => x.endsWith('/challenge')), [`${A} /v1/attest/challenge`, `${B} /v1/attest/challenge`]);
  const lf = ql.ep.diagnose().lastFailover;
  assert.deepEqual([lf.from, lf.to, lf.reason, lf.status, lf.check], [A, B, 'invalid_answer', 200, 'schema:challenge']);
  assert.deepEqual(Object.keys(lf).slice(-1), ['check'], 'check is the last field');
  // the silent failover report (28.7): the challenge's stage is the lease's (40.6), its chain the first host's hop
  const r = ql.errors.queue.find((q) => q.reason === 'failover');
  assert.ok(r, 'a failover report');
  const b = ql.errors.body(r).error;
  assert.deepEqual([b.stage, b.reason, b.http_status, b.error_code, b.host_role, b.fallback], ['lease', 'failover', 200, 'invalid_answer', 'api', true]);
  assert.deepEqual(b.chain, [{ stage: 'lease', host_role: 'api', host: 'first', http_status: 200, reason: 'invalid_answer', error_code: 'schema:challenge' }]);
});

test('40.5: a challenge no host gives in the strict form: invalid_answer with its check (download_failed, never needs_connection), the chain of the four hosts', async () => {
  const { ql } = client((host, path) => (path === '/v1/attest/challenge' ? (host === G ? new Response('<html>a captive portal</html>', { status: 200 }) : json(200, { expires_in: 300 })) : null));
  ql._token = { token: 'qlt_tok', exp: Date.now() / 1000 + 86400 };
  ql.installCert = cert();
  const e = await ql.challenge().then(() => null, (x) => x);
  assert.ok(e && e.name === 'PlatformError', 'it fails');
  assert.equal(errorOf(e).code, 'download_failed');
  const c = classify(e);
  assert.deepEqual([c.stage, c.reason, c.http_status, c.error_code, c.host_role, c.fallback], ['lease', 'invalid_answer', 200, 'schema:challenge', 'api', true]);
  assert.deepEqual(c.chain.map((h) => [h.host, h.error_code]), [['first', 'schema:challenge'], ['standby', 'schema:challenge'], ['standby', 'not_json'], ['standby', 'schema:challenge']]);
  assert.deepEqual(publicCause(c, 'download_failed'), { stage: 'lease', reason: 'invalid_answer', httpStatus: 200, errorCode: 'schema:challenge' }, 'the app\'s cause carries the check (24.13)');
});

test('40.4 item 3: a token answer without the install certificate, or with a token of another form, goes to the next host', async () => {
  const answers = { [A]: { token: 'qlt_a' }, [B]: { token: 'abc', install_cert: cert() }, [G]: { token: 'qlt_g', install_cert: cert('cd'.repeat(32)) } };
  const { ql, asked } = client((host, path) => (path === '/v1/attest' ? json(200, answers[host] || { token: 'qlt_z', expires_in: 86400, install_cert: cert() }) : null));
  assert.equal(await ql.token(), 'qlt_z');
  assert.deepEqual(asked.filter((x) => x.endsWith('/v1/attest')).map((x) => x.split(' ')[0]), [A, B, G, Z]);
  assert.equal(ql.ep.diagnose().lastFailover.check, 'schema:install_cert');
  const b = ql.errors.body(ql.errors.queue.find((q) => q.reason === 'failover')).error;
  assert.deepEqual(b.chain.map((h) => [h.stage, h.host, h.error_code]), [['attest', 'first', 'schema:install_cert'], ['attest', 'standby', 'schema:token'], ['attest', 'standby', 'cert_install']]);
});

// timers the test runs by hand (as lease_unavailable.test.mjs): short ones run at once
function handTimers() {
  const list = [];
  return {
    list,
    setTimeout(f, ms) { const t = { f, ms, done: false }; list.push(t); if (ms < 1000) setTimeout(() => { if (!t.done) { t.done = true; f(); } }, 0); return t; },
    clearTimeout(t) { if (t) t.done = true; },
    pending: () => list.filter((x) => !x.done && x.ms >= 1000),
  };
}

// a first start through the frame's controller, over the four built-in api hosts (the fake answers each)
async function start(srv, o = {}) {
  const c = patient(new Controller({ key: srv.apiKey, site: srv.site, modelsUrl: 'https://cdn.test/models', fetch: srv.fetch, files: new MemoryFiles(), kv: new MemoryKV(),
    engine, trustedKeys: [srv.trustedKey], turnstile: srv.turnstile, autoSend: false, ...o }));
  await c.init();
  return c;
}

test('40.1 item 2, 40.5, 40.6: a renewal every api host answers with a lease the Core refuses as expired on arrival: the held lease goes on, a silent report invalid_answer, expired_on_arrival, host_role api, fallback true, a chain with each host; diagnose names it', { skip }, async () => {
  const srv = await fakeServer({ cdnDir: dir });
  const timers = handTimers();
  const c = await start(srv, { timers });
  await c.openModel(); // a lease held: the Core's clock anchored at its iat
  const asked0 = srv.state.requests.length;
  srv.state.expiredLease = true; // every host's answer: a lease that had ended when it was issued
  const refresh = timers.pending().filter((t) => t.ms >= 50_000).pop();
  assert.ok(refresh, 'the renewal is waiting');
  refresh.done = true;
  c._leaseGood.clear(); // (it comes at its time, past the lease floor of 44.6.5: no request within 30 minutes of a good lease)
  await refresh.f(); // its time, by hand
  const hosts = srv.state.requests.slice(asked0).filter((r) => r.path === 'POST /v1/model-key').map((r) => r.host);
  assert.deepEqual(hosts, [A, B, G, Z], 'the same request asked of each api host, once');
  const r = c.ql.errors.queue.find((q) => q.stage === 'lease' && q.reason === 'invalid_answer');
  assert.ok(r, `a lease report (${c.ql.errors.queue.map((q) => `${q.stage}/${q.reason}/${q.code}`)})`);
  const b = c.ql.errors.body(r);
  assert.equal(b.code, 'none', 'the held lease goes on: nothing for the app');
  assert.deepEqual([b.error.stage, b.error.reason, b.error.http_status, b.error.error_code, b.error.host_role, b.error.fallback], ['lease', 'invalid_answer', 200, 'expired_on_arrival', 'api', true]);
  assert.deepEqual(b.error.chain, ['first', 'standby', 'standby', 'standby'].map((host) => ({ stage: 'lease', host_role: 'api', host, http_status: 200, reason: 'invalid_answer', error_code: 'expired_on_arrival' })));
  assert.ok(!JSON.stringify(c.ql.errors.queue).includes('tajweedformer.com') && !JSON.stringify(c.ql.errors.queue).includes('quranlab.ai'), 'no host is named in a report');
  assert.ok(!c.ql.errors.queue.some((q) => q.code === 'needs_connection' || q.reason === 'expired'), 'never needs_connection, never lease expired');
  const d = c.diagnose();
  assert.equal(d.protected.lease, 'valid', 'the held lease is still in force');
  assert.equal(d.endpoints.lastFailover.check, 'expired_on_arrival');
  const lf = d.protected.lastFailure;
  assert.deepEqual(lf && [lf.stage, lf.reason, lf.httpStatus, lf.errorCode, lf.hostRole, lf.fallback, lf.chain.length], ['lease', 'invalid_answer', 200, 'expired_on_arrival', 'api', true, 4]);
  assert.deepEqual(Object.keys(lf.chain[0]), ['stage', 'hostRole', 'host', 'httpStatus', 'reason', 'errorCode']);
  assert.equal(d.protected.keyStore, 'webcrypto');
  assert.ok(!('attestation' in d.protected), 'web does not attest by 40.2: no attestation state');
  await c.close();
});

test('40.5: a first lease every api host answers with a lease the Core refuses: the app gets download_failed (never needs_connection) with the check; the report has the chain of each host', { skip }, async () => {
  const srv = await fakeServer({ cdnDir: dir });
  // every lease answer with a changed last byte: the Core refuses it at the accept
  const fetch = async (url, init = {}) => {
    const res = await srv.fetch(url, init);
    if (new URL(url).pathname !== '/v1/model-key' || res.status !== 200) return res;
    const a = await res.json();
    const l = Buffer.from(a.lease, 'base64url');
    l[l.length - 1] ^= 1;
    return json(200, { ...a, lease: l.toString('base64url') });
  };
  const c = await start(srv, { fetch });
  let err = null;
  try { await c.openModel(); } catch (e) { err = e; }
  assert.ok(err, 'the open fails');
  const out = errorOf(err);
  assert.equal(out.code, 'download_failed', 'an answer is never needs_connection (24.4 rule 2)');
  const check = err.error_code;
  assert.ok(typeof check === 'string' && check !== 'expired_on_arrival', `a check of the Core's accept (${check})`);
  assert.deepEqual(srv.state.requests.filter((r) => r.path === 'POST /v1/model-key').map((r) => r.host), [A, B, G, Z]);
  c.reportFailure(err, out.code);
  const b = c.ql.errors.body(c.ql.errors.queue.find((q) => q.stage === 'lease' && q.code === 'download_failed')).error;
  assert.deepEqual([b.reason, b.http_status, b.error_code, b.host_role, b.fallback], ['invalid_answer', 200, check, 'api', true]);
  assert.deepEqual(b.chain.map((h) => [h.host, h.error_code]), [['first', check], ['standby', check], ['standby', check], ['standby', check]]);
  assert.deepEqual(publicCause(classify(err), out.code), { stage: 'lease', reason: 'invalid_answer', httpStatus: 200, errorCode: check }, 'the app\'s cause carries the check (24.13)');
  await c.close();
});

test('40.4: a lease is renewed from min(refresh_after, iat + (exp - iat) / 2) on the Core\'s clock; the network coming back tries a due renewal at once, at most once a minute, never before the row allows', { skip }, async () => {
  // a lease shorter than the server's refresh_after: its half-life comes first
  const clock = { off: 0 };
  const srv = await fakeServer({ cdnDir: dir, leaseDays: 0.4, now: () => Math.floor((Date.now() + clock.off) / 1000) });
  const timers = handTimers();
  const online = new EventTarget();
  const c = await start(srv, { timers, online, random: () => 0, clock: () => Date.now() + clock.off, coreClock: { wall: () => Date.now() + clock.off, boot: () => performance.now() + clock.off } });
  await c.openModel();
  const li = c.leaseInfo;
  const due = renewDue(li.iat, li.exp, li.refreshAfter);
  assert.ok(due < li.refreshAfter, 'the half-life is the earlier');
  const left = due - c.core.tick().now;
  const wait = timers.pending().find((t) => Math.abs(t.ms / 1000 - left) <= 2);
  assert.ok(wait, `the renewal waits for the half-life, ${left} s (${timers.pending().map((t) => t.ms / 1000)})`);
  // offline past the half-life; the network back: one lease request at once
  const before = srv.state.leases;
  clock.off = (due - li.iat + 60) * 1000;
  online.dispatchEvent(new Event('online'));
  for (let i = 0; i < 200 && srv.state.leases === before; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(srv.state.leases, before + 1, 'the renewal asked when the network came back');
  for (let i = 0; i < 100 && c._attempt; i++) await new Promise((r) => setTimeout(r, 10));
  // again within the minute: nothing
  online.dispatchEvent(new Event('online'));
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(srv.state.leases, before + 1, 'at most once a minute');
  await c.close();
});
