// ENDPOINTS_40.md 28.12 (SDK 4.0.5, the hedged connect) on the request code itself (sdk4/shared/endpoints.js
// Endpoints.request): every case of vectors/endpoints_40.json `hedges` whose kind is `status` (the platform cannot see
// the connect: a browser's and Node's fetch), on a virtual clock with stand-in hosts. Each host is reached as the case
// says: its connection is up `connect_s` after the first request or probe to it (or fails at `fail_s`, or never), a
// request on it is answered `answer_s` after it is sent (and the connection is up), a health probe 0.1 s after the
// connection. Checked: the starts (host, time, request or probe), where the request's bytes went, how and when it ended,
// fallback, the failover report, P after it; and that a probe is counted nowhere (37's counts and moves, the silent
// failover report). The test fails when it reads fewer cases than the file holds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Endpoints, HEAD_MS, BUDGET_MS, NO_PROGRESS_MS, HEALTH_PATH, SAFE_GETS, stageOfPath, ROLES } from '../../sdk4/shared/endpoints.js';
import { hedged, HEDGE_MS } from '../../sdk4/shared/hedge.js';
import { Controller, SdkError } from '../../sdk4/frame/controller.js';
import { MemoryFiles, MemoryKV, StateStore } from '../../sdk4/frame/stores.js';
import { reportable, telemetryReason } from '../../web/platform/error-reports.js';

const V = JSON.parse(readFileSync(new URL('../vectors40/endpoints_40.json', import.meta.url), 'utf8'));
const CASES = V.hedges.filter((c) => c.kind === 'status');
const ROUTE = { config: ['GET', '/v1/config'], challenge: ['GET', '/v1/attest/challenge'], attest: ['POST', '/v1/attest'],
  'model-key': ['POST', '/v1/model-key'], register: ['POST', '/v1/register'] };

/** A virtual clock: timers and answers due at a time, run in order, every promise settled between two. */
function virtual(t0 = 0) {
  let now = t0, seq = 0;
  const q = [];
  const flush = async () => { for (let i = 0; i < 40; i++) await new Promise((r) => setImmediate(r)); };
  const at = (t, f) => { const e = { t, f, seq: seq++, on: true }; q.push(e); return e; };
  return {
    now: () => now,
    timers: { setTimeout: (f, ms) => at(now + ms, f), clearTimeout: (e) => { if (e) e.on = false; } },
    at,
    async run(until) {
      for (;;) {
        await flush();
        if (until()) return;
        const live = q.filter((e) => e.on).sort((a, b) => a.t - b.t || a.seq - b.seq);
        if (!live.length) return;
        const e = live[0];
        e.on = false;
        now = Math.max(now, e.t);
        e.f();
      }
    },
  };
}

const ms = (s) => Math.round(s * 1000);
const answerOf = (a) => {
  const body = a.body === 'json' ? JSON.stringify(a.status >= 400 ? { error: a.error || 'x' } : { ok: true }) : a.body === 'empty' ? '' : 'x';
  return new Response(a.status === 304 ? null : body, { status: a.status, headers: a.retry_after ? { 'retry-after': String(a.retry_after) } : {} });
};

/** The case's hosts behind one fetch: the starts, where the request went, the probes. */
function standIns(c, clock) {
  const starts = [], sent = [], probes = [], connAt = new Map(), failAt = new Map();
  const spec = (h) => ({ answer_s: 0.2, ...(c.hosts[h] || {}) });
  const fetch = (url, init = {}) => {
    const u = new URL(url), host = u.host, probe = u.pathname === HEALTH_PATH, now = clock.now();
    if (!connAt.has(host)) {
      const sp = spec(host);
      starts.push({ host, at_s: now / 1000, as: probe ? 'probe' : 'request' });
      connAt.set(host, Number.isFinite(sp.connect_s) ? now + ms(sp.connect_s) : null);
      failAt.set(host, Number.isFinite(sp.fail_s) ? now + ms(sp.fail_s) : null);
    }
    (probe ? probes : sent).push({ host, at_s: now / 1000 });
    const sp = spec(host), conn = connAt.get(host), fail = failAt.get(host);
    return new Promise((resolve, reject) => {
      let e = null;
      if (fail !== null && (conn === null || fail <= conn)) e = clock.at(Math.max(now, fail), () => reject(new TypeError('fetch failed')));
      else if (conn !== null) {
        const a = probe ? (sp.probe || { status: 200, body: 'json' }) : (sp.answer || { status: 200, body: 'json' });
        e = clock.at(Math.max(now, conn) + (probe ? 100 : ms(sp.answer_s)), () => resolve(answerOf(a)));
      }
      if (init.signal) init.signal.addEventListener('abort', () => { if (e) e.on = false; reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); }, { once: true });
    });
  };
  return { fetch, starts, sent, probes };
}

test('28.12: the limits are the contract\'s (HEDGE_S where the connect is unseen, BUDGET_S), and the four safe GETs', () => {
  assert.equal(HEAD_MS, V.limits.hedge_status_s * 1000);
  assert.equal(BUDGET_MS, V.limits.budget_s * 1000);
  assert.deepEqual([...SAFE_GETS], ['/v1/config', '/v1/attest/challenge', '/v1/sdk/latest', '/v1/origin-check']);
});

test('28.12: every `status` case of endpoints_40.json hedges, on Endpoints.request with a virtual clock', async () => {
  assert.ok(CASES.length >= 5, `${CASES.length} cases`);
  let read = 0;
  for (const c of CASES) {
    const clock = virtual(ms(c.t));
    const ep = new Endpoints({ clock: clock.now, timers: clock.timers });
    const role = ep.roles[c.role];
    if (c.p_before !== role.hosts[0]) { role.p = c.p_before; role.since = clock.now(); }
    const counts = [], moves = [], reports = [];
    ep.onApiRequest = (r) => counts.push(r);
    ep.onApiMove = (m) => moves.push(m);
    ep.onFailover = (f) => reports.push(f);
    const s = standIns(c, clock);
    const [method, path] = ROUTE[c.route];
    let got = null, err = null, endAt = null;
    ep.request(c.role, path, { method }, { fetch: s.fetch, stage: stageOfPath(path) })
      .then((r) => { got = r; endAt = clock.now(); }, (e) => { err = e; endAt = clock.now(); });
    await clock.run(() => endAt !== null);
    assert.ok(endAt !== null, `${c.name}: ended`);
    const first = c.starts[0].host;
    const cls = got ? got.cls : 'unreachable', by = got && got.cls !== 'unreachable' ? got.host : null;
    assert.deepEqual(s.starts, c.starts, `${c.name}: the starts`);
    assert.deepEqual(s.sent, c.sent, `${c.name}: where the request's bytes went`);
    assert.equal(cls, c.class, `${c.name}: class`);
    assert.equal(by, c.by, `${c.name}: by`);
    assert.equal(endAt / 1000 - c.t, c.at_s, `${c.name}: at`);
    assert.equal(got ? got.fallback : err.qlFallback, c.fallback, `${c.name}: fallback`);
    assert.equal(role.p, c.p_after, `${c.name}: P after`);
    const lf = ep.lastFailover;
    if (c.failover) {
      assert.deepEqual({ from: lf.from, to: lf.to, reason: lf.reason }, c.failover, `${c.name}: the failover`);
      assert.equal(reports.length, 1, `${c.name}: one silent failover report`);
      assert.equal(reports[0].reason, c.failover.reason);
    } else {
      assert.equal(reports.length, 0, `${c.name}: no failover report`);
      if (by === first) assert.equal(lf, null, `${c.name}: no lastFailover when the first host ended it`);
    }
    if (c.first_reason) {
      // the first host's reason: the failover's, or (every host unreachable) the request's own and lastFailover's
      assert.equal(by ? lf.reason : err.qlReason, c.first_reason, `${c.name}: the first host's reason`);
      if (!by) assert.deepEqual([lf.from, lf.to, lf.reason], [first, null, c.first_reason]);
    }
    // a probe counts nowhere: 37's counts are the requests sent, once each; a move only from a host the request left
    assert.deepEqual(counts.map((x) => x.host).sort(), s.sent.map((x) => x.host).sort(), `${c.name}: counted = sent`);
    assert.ok(counts.every((x) => x.route === (c.route === 'model-key' ? 'lease' : c.route)), `${c.name}: the route's counts only`);
    const probedOnly = new Set(s.probes.map((x) => x.host).filter((h) => !s.sent.some((x) => x.host === h)));
    assert.ok(moves.every((m) => !probedOnly.has(m.host) && !probedOnly.has(m.to)), `${c.name}: no move names a probed host`);
    if (by && by !== first) assert.deepEqual(moves.map((m) => [m.host, m.to, m.why]), [[first, by, 'timeout']], `${c.name}: the move`);
    for (const x of counts) if (x.host !== by) assert.equal(x.cls, 'timeout', `${c.name}: ${x.host} closed with no status`);
    // a probe never holds a route nor is a host's answer of the request
    assert.equal(ep.holdsState().length, 0);
    read++;
  }
  assert.equal(read, CASES.length);
});

test('28.12: a probe answered 2xx before the request in flight has had 10 s waits for it; the request then moves', async () => {
  // the request was moved to api-b at 10.4 s (its probe 0.4 s); api-g's probe is ready at 20.15 s, 9.75 s after that
  // send, so the move waits until 20.4 s (the reference leaves this case open: no vector has it)
  const c = { t: 0, hosts: { 'api.quranlab.ai': {}, 'api-b.tajweedformer.com': { connect_s: 0.3, answer_s: 30 }, 'api-g.tajweedformer.com': { connect_s: 0.05 }, 'api-a.tajweedformer.com': {} } };
  const clock = virtual(0);
  const ep = new Endpoints({ clock: clock.now, timers: clock.timers });
  const s = standIns(c, clock);
  let got = null, endAt = null;
  ep.request('api', '/v1/attest', { method: 'POST' }, { fetch: s.fetch, stage: 'attest' }).then((r) => { got = r; endAt = clock.now(); }, () => { endAt = clock.now(); });
  await clock.run(() => endAt !== null);
  assert.deepEqual(s.sent, [{ host: 'api.quranlab.ai', at_s: 0 }, { host: 'api-b.tajweedformer.com', at_s: 10.4 }, { host: 'api-g.tajweedformer.com', at_s: 20.4 }]);
  assert.equal(got.host, 'api-g.tajweedformer.com');
  assert.equal(endAt, 20_600);
});

test('28.12: the budget scales with a test build\'s HEDGE_S, and a released build has 10 s and 30 s', () => {
  assert.deepEqual([new Endpoints().headMs, new Endpoints().budgetMs], [10_000, 30_000]);
  assert.equal(new Endpoints({ headMs: 40 }).budgetMs, 120);
  assert.equal(new Endpoints({ headMs: 40, budgetMs: 1000 }).budgetMs, 1000);
});

test('28.12: Node\'s engine files (web_frame) are sent the request at once to the next host at 10 s, never a probe', async () => {
  const [W1, W2] = ROLES.web_frame;
  const c = { t: 0, hosts: { [W1]: {}, [W2]: { connect_s: 0.1 } } };
  const clock = virtual(0);
  const ep = new Endpoints({ clock: clock.now, timers: clock.timers });
  const s = standIns(c, clock);
  let got = null, endAt = null;
  ep.request('web_frame', '/4/engine/e1/index.json', { redirect: 'error' }, { fetch: s.fetch }).then((r) => { got = r; endAt = clock.now(); }, () => { endAt = clock.now(); });
  await clock.run(() => endAt !== null);
  assert.deepEqual(s.starts, [{ host: W1, at_s: 0, as: 'request' }, { host: W2, at_s: 10, as: 'request' }]);
  assert.equal(s.probes.length, 0);
  assert.deepEqual([got.host, endAt], [W2, 10_300]);
  assert.deepEqual([ep.lastFailover.from, ep.lastFailover.to, ep.lastFailover.reason], [W1, W2, 'connect_timeout']);
});

test('28.12: a manifest no model host gave a status to by the budget is connect_timeout; with nothing on the device it is needs_connection, silent ones unreported', async () => {
  const kv = new MemoryKV();
  const c = new Controller({ key: 'qlk_v1_apps-one_aaaaaaaaaaaaaaaaaaaaaa', site: 'https://app.example', files: new MemoryFiles(), kv,
    download: { pausesMs: [0, 0, 0, 0, 0], stallMs: 60, hedgeMs: 0 }, endpoints: { headMs: 60 } });
  c.state = await StateStore.open(kv);
  const asked = [];
  // every model host takes the request and never answers (the request ends only when it is aborted)
  const rawFetch = (url, init = {}) => { asked.push(new URL(url).host); return new Promise((_, reject) => { if (init.signal) init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true }); }); };
  c.ql = { modelHeaders: async () => ({}), rawFetch, noteModelServed() {}, noteModelRefusal() {}, _token: null };
  let err = null;
  try { await c._get(`https://${ROLES.models[0]}/models/x/manifest.json`, { stage: 'manifest' }); } catch (e) { err = e; }
  assert.ok(err instanceof SdkError, String(err));
  assert.deepEqual([err.code, err.why, err.hostReason, err.cls], ['download_failed', 'connect_timeout', 'connect_timeout', 'timeout']);
  // each request staggered every host (0, 60, 120, 180 ms) before its budget (240 ms): no host was cut early
  assert.deepEqual(asked.slice(0, 4), [...ROLES.models]);
  const out = c._noAnswer(err, false);
  assert.deepEqual([out.code, out.why, out.stage], ['needs_connection', 'connect_timeout', 'manifest']);
  assert.equal(reportable('config', 'connect_timeout', 'none'), false, 'a silent no answer is not reported');
  assert.equal(telemetryReason('connect_timeout'), 'network');
});

test('28.12 with 34.4: every model host silent: one file request shares one budget, closed at 31.5 s (10 s after the last start)', async () => {
  // production timings: 34.4's second request at 1.5 s, the next hosts each 10 s, the budget 30 s or 10 s after the
  // last start; no 16.2 resume here (pausesMs empty), so the call ends with this request
  const clock = virtual(Date.UTC(2026, 10, 28, 12));
  const t0 = clock.now();
  const kv = new MemoryKV();
  const c = new Controller({ key: 'qlk_v1_apps-one_aaaaaaaaaaaaaaaaaaaaaa', site: 'https://app.example', files: new MemoryFiles(), kv, clock: clock.now,
    timers: clock.timers, download: { pausesMs: [] } });
  c.state = await StateStore.open(kv);
  const asked = [], counted = [];
  const rawFetch = (url, init = {}) => { asked.push([new URL(url).host, (clock.now() - t0) / 1000]); return new Promise((_, reject) => { if (init.signal) init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true }); }); };
  c.ql = { modelHeaders: async () => ({}), rawFetch, noteModelServed() {}, noteModelRefusal() {}, _token: null,
    telemetry: { recordHost: (h, x) => { if (x.requests) counted.push([h, x.requests, x.unreachable, x.cls]); }, recordMove() {} } };
  let err = null, endAt = null;
  c._get(`https://${ROLES.models[0]}/models/x/file.bin`, { size: 1000 }).then(() => { endAt = clock.now(); }, (e) => { err = e; endAt = clock.now(); });
  await clock.run(() => endAt !== null);
  assert.deepEqual(asked, ROLES.models.map((h, i) => [h, [0, 1.5, 11.5, 21.5][i]]), 'the starts: one request per host');
  assert.equal((endAt - t0) / 1000, 31.5, 'the end: the budget, 10 s after the last start (not a budget after it)');
  assert.deepEqual([err && err.code, err && err.why], ['download_failed', 'connect_timeout']);
  // each request closed by the budget counts once on its host, unreachable, class timeout
  assert.deepEqual(counted.sort(), ROLES.models.map((h) => [h, 1, 1, 'timeout']).sort());
});

// ---- 28.12 item 4 on a model file with 34.4 (`model_stagger`) and item 13, the no-progress budget (`no_progress`) ----

test('28.12 item 4: every `status` case of endpoints_40.json model_stagger, on hedge.js with a virtual clock', async () => {
  const cases = V.model_stagger.filter((c) => c.kind === 'status');
  assert.ok(cases.length >= 7, `${cases.length} cases`);
  assert.equal(HEDGE_MS, V.limits.models_hedge_s * 1000);
  let read = 0;
  for (const c of cases) {
    const clock = virtual(0);
    const starts = [];
    // each host: its status `status_s` after its own start (read as `answer`), or no status at `fail_s`, or never
    const send = (host, signal) => {
      const h = c.hosts[host];
      starts.push({ host, at_s: clock.now() / 1000 });
      return new Promise((resolve) => {
        let e = null;
        if (h.fail_s !== undefined && h.fail_s !== null) e = clock.at(clock.now() + ms(h.fail_s), () => resolve({ error: new TypeError('fetch failed') }));
        else if (h.status_s !== undefined && h.status_s !== null) e = clock.at(clock.now() + ms(h.status_s), () => resolve({ res: { status: 200 }, cls: h.answer || 'taken' }));
        if (signal) signal.addEventListener('abort', () => { if (e) e.on = false; resolve({ error: new Error('cancelled') }); }, { once: true });
      });
    };
    let got = null, endAt = null;
    const idx = c.hosts.map((_, i) => i);
    hedged({ first: 0, second: idx[1] ?? null, more: idx.slice(2), send, classify: (one) => (one.error ? 'unreachable' : one.cls), timers: clock.timers,
      hedgeMs: HEDGE_MS, staggerMs: HEAD_MS, budgetMs: BUDGET_MS }).then((r) => { got = r; endAt = clock.now(); });
    await clock.run(() => endAt !== null);
    assert.deepEqual(starts, c.starts, `${c.name}: the starts`);
    assert.equal(got.cls, c.class, `${c.name}: class`);
    assert.equal(got.cls === 'unreachable' ? null : got.host, c.by, `${c.name}: by`);
    assert.equal(endAt / 1000, c.at_s, `${c.name}: at`);
    read++;
  }
  assert.equal(read, cases.length);
});

test('28.12 item 13: every case of endpoints_40.json no_progress, on Controller._get with a virtual clock (one model host)', async () => {
  assert.equal(NO_PROGRESS_MS, V.limits.no_progress_s * 1000);
  assert.ok(V.no_progress.length >= 5);
  const SIZE = 1000;
  const FILE = Uint8Array.from({ length: SIZE }, (_, i) => (i * 13) & 255);
  let read = 0;
  for (const c of V.no_progress) {
    const clock = virtual(Date.UTC(2026, 10, 28, 12));
    const t0 = clock.now();
    const kv = new MemoryKV();
    const ctl = new Controller({ key: 'qlk_v1_apps-one_aaaaaaaaaaaaaaaaaaaaaa', site: 'https://app.example', files: new MemoryFiles(), kv, clock: clock.now,
      timers: clock.timers, endpoints: { hosts: { models: [ROLES.models[0]] } } });
    ctl.state = await StateStore.open(kv);
    const starts = [];
    // the i-th request of the file brings what the case's i-th attempt says
    const rawFetch = (url, init = {}) => {
      const a = c.attempts_are[starts.length];
      starts.push((clock.now() - t0) / 1000);
      const m = /^bytes=(\d+)-$/.exec((init.headers || {}).range || '');
      const lo = m ? Number(m[1]) : 0;
      return new Promise((resolve, reject) => {
        const events = [];
        const abort = () => { for (const e of events) e.on = false; reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); };
        if (init.signal) init.signal.addEventListener('abort', abort, { once: true });
        if (!a || a.dead) return;
        if (a.offline) { events.push(clock.at(clock.now() + 50, () => reject(new TypeError('fetch failed')))); return; }
        const d = a.bytes !== undefined ? a.bytes : a.complete;
        const at0 = clock.now() + 500;
        let pos = lo, j = 0;
        const body = new ReadableStream({
          pull(ctl2) {
            if (j > d) { if (a.complete !== undefined) ctl2.close(); return new Promise(() => {}); } // bytes: silence after
            return new Promise((res) => {
              events.push(clock.at(at0 + j * 1000, () => {
                const n = a.complete !== undefined && j === d ? SIZE - pos : 10;
                ctl2.enqueue(FILE.slice(pos, pos + n));
                pos += n; j++;
                res();
              }));
            });
          },
        });
        const headers = lo ? { 'content-range': `bytes ${lo}-${SIZE - 1}/${SIZE}` } : {};
        events.push(clock.at(at0, () => resolve(new Response(body, { status: lo ? 206 : 200, headers }))));
      });
    };
    ctl.ql = { modelHeaders: async () => ({}), rawFetch, noteModelServed() {}, noteModelRefusal() {}, _token: null };
    let got = null, err = null, endAt = null;
    ctl._get(`https://${ROLES.models[0]}/models/x/file.bin`, { size: SIZE }).then((x) => { got = x; endAt = clock.now(); }, (e) => { err = e; endAt = clock.now(); });
    await clock.run(() => endAt !== null);
    assert.deepEqual(starts, c.attempts.map((x) => x.start_s), `${c.name}: each request's start`);
    assert.equal((endAt - t0) / 1000, c.at_s, `${c.name}: the end`);
    assert.equal(got ? 'installed' : err.code, c.end, `${c.name}: ${err ? err.message : ''}`);
    if (got) assert.equal(Buffer.compare(Buffer.from(got), Buffer.from(FILE)), 0, `${c.name}: the file`);
    read++;
  }
  assert.equal(read, V.no_progress.length);
});
