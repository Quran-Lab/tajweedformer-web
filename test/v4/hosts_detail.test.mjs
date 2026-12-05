// STEERING_40.md 34.9 and 34.9.7 (SDK 4.0.4's download analytics, in web 4.0.5): why a model request failed (its class),
// over which HTTP version, day_first per host and day, the send after a download, and where a request went next and
// how each file and download ended.
//   - steering_40.json `telemetry`: every case (34.6's, 34.9's and 34.9.7's) taken or refused as the server does;
//   - `hosts_send`: one install's steps replayed against the telemetry store, the bodies it seals compared;
//   - the real download code against stand-ins (35.11-style): a first host that refuses the connection and a second
//     that answers 404 for one file: connect and a move on the first, http_404 on the second, day_first 1 on both;
//   - QuranLab.sendAfterDownload: the hosts body alone, at once, with the waiting bodies; a failed download's error
//     report right after.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { Telemetry4, hostsValid, SEND_DETAIL, DL_SENDS, MOVE_WHY, MOVES_MAX, OUTCOME_KEYS } from '../../sdk4/frame/telemetry4.js';
import { FAIL_KEYS, PROTO_KEYS, statusClass, errorClass, protoOf } from '../../sdk4/shared/classes.js';
import { Controller } from '../../sdk4/frame/controller.js';
import { MemoryFiles, MemoryKV, StateStore } from '../../sdk4/frame/stores.js';
import { QuranLab4 } from '../../sdk4/frame/api4.js';
import { throttleHosts } from './helpers/throttle.mjs';
import { ANSWER_WAIT_MS } from './helpers/fake-api.mjs';
import { signedConfig, TRUSTED } from './helpers/vector-answers.mjs';

const S = JSON.parse(readFileSync(new URL('../vectors40/steering_40.json', import.meta.url), 'utf8'));
const V = S.telemetry, HS = S.hosts_send;
const memState = () => { const m = new Map(); return { m, get: (k) => (m.has(k) ? structuredClone(m.get(k)) : null), set: (k, v) => { if (v === null || v === undefined) m.delete(k); else m.set(k, structuredClone(v)); }, flush: async () => {} }; };
const DEVICE = { class: 'x86_64', soc: 'x86_64', os_major: 10, ram_tier: '8_16' };

test('34.9.1, 34.9.7: the classes, versions, move reasons and outcome keys are the server\'s, in its order', () => {
  assert.deepEqual([...FAIL_KEYS], V.fail_keys);
  assert.deepEqual([...PROTO_KEYS], V.proto_keys);
  assert.deepEqual([...MOVE_WHY], V.move_why);
  assert.equal(MOVES_MAX, V.moves_max);
  assert.deepEqual([...OUTCOME_KEYS], V.outcome_keys);
  assert.equal(DL_SENDS, HS.dl_sends);
  assert.equal(SEND_DETAIL, true, 'the server takes them');
});

test('34.9.6: every telemetry case is taken or refused as the server reads it', () => {
  assert.ok(V.cases.length >= 36, `${V.cases.length} cases`);
  for (const c of V.cases) assert.equal(hostsValid(c.hosts, { detail: true }), c.accepted, c.name);
  assert.ok(hostsValid(HS.wire_body.hosts, { detail: true }), 'the whole body of a send after a download');
});

test('34.9.1: the class mapper (statuses, a browser\'s TypeError, Node\'s codes, offline, the versions)', () => {
  for (const [s, c] of [[301, 'http_3xx'], [100, 'http_3xx'], [403, 'http_403'], [404, 'http_404'], [429, 'http_429'], [401, 'http_4xx'], [416, 'http_4xx'],
    [503, 'http_503'], [500, 'http_5xx'], [504, 'http_5xx'], [200, null], [206, null]]) assert.equal(statusClass(s), c, String(s));
  assert.equal(errorClass(new TypeError('Failed to fetch'), true), 'no_answer');
  assert.equal(errorClass(new TypeError('Failed to fetch'), false), 'offline');
  assert.equal(errorClass({ stall: true }, null), 'timeout');
  assert.equal(errorClass(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }), null), 'dns');
  assert.equal(errorClass(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }), null), 'connect');
  assert.equal(errorClass(Object.assign(new TypeError('fetch failed'), { cause: { code: 'CERT_HAS_EXPIRED' } }), null), 'tls');
  assert.equal(errorClass(Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } }), null), 'timeout');
  for (const [p, v] of [['http/1.1', 'h1'], ['http/1.0', 'h1'], ['h2', 'h2'], ['h3', 'h3'], ['h3-29', 'h3'], ['', null], [undefined, null]]) assert.equal(protoOf(p), v);
});

// ---- hosts_send: one install's steps against the telemetry store ----
const norm = (hosts) => hosts.map((h) => {
  const o = { ...h };
  for (const f of ['fail', 'proto']) o[f] = Object.fromEntries(Object.entries(h[f] || {}).filter(([, n]) => n > 0));
  return o;
});

test('34.9.6 hosts_send: every case replayed; the bodies sealed, their order, day_first, what is sent and what waits', () => {
  assert.ok(HS.cases.length >= 8, `${HS.cases.length} cases`);
  let read = 0;
  for (const c of HS.cases) {
    let now = Date.parse(`${HS.days[0]}T09:00:00Z`);
    const state = memState();
    const make = () => new Telemetry4({ state, platform: 'windows', sdkVersion: '4.0.4', clock: () => now, sendHosts: true, sendDetail: true, device: DEVICE });
    let t = make();
    const ids = new Map(); // report_id -> r1, r2, ... in seal order
    const sealed = [];
    const posts = [];
    const sealedNow = (kind) => {
      for (const r of t.reports()) if (!ids.has(r.report_id)) { ids.set(r.report_id, `r${ids.size + 1}`); const b = JSON.parse(r.body); sealed.push({ id: ids.get(r.report_id), day: b.day, kind, hosts: b.hosts || [] }); }
    };
    const send = (answers) => {
      for (const a of answers) {
        const due = t.due();
        if (!due.length) break;
        const r = due[0];
        if (a === 'none' || a === 'not sent') { posts.push({ id: ids.get(r.report_id), answer: 'not sent' }); break; }
        posts.push({ id: ids.get(r.report_id), answer: a });
        if (a === 202) t.dropReport(r.report_id); else { t.deferReport(r.report_id); break; }
      }
    };
    for (const st of c.steps) {
      now += 15 * 60_000; // a send point's distance: a body deferred 1 min is due again
      if (st.do === 'count') t.addHostCounts(st.host, st.add);
      else if (st.do === 'download_end') {
        // (the send after a download: today's hosts alone; ended days first, as deltas)
        const before = new Set(t.reports().map((r) => r.report_id));
        const n = t.sealHosts();
        for (const r of t.reports()) if (!before.has(r.report_id) && !ids.has(r.report_id)) {
          const b = JSON.parse(r.body);
          const kind = b.day === new Date(now).toISOString().slice(0, 10) ? 'download' : 'delta'; // (an ended day's counts go as its last delta)
          ids.set(r.report_id, `r${ids.size + 1}`);
          sealed.push({ id: ids.get(r.report_id), day: b.day, kind, hosts: b.hosts || [] });
        }
        if (n && st.answers) send(st.answers);
      } else if (st.do === 'send_point') { t.seal(); sealedNow('delta'); send(st.answers || t.due().map(() => 202)); }
      else if (st.do === 'midnight') now = Date.parse(`${HS.days[1]}T00:00:30Z`);
      else if (st.do === 'restart') { t = make(); t.launched(); send(st.answers || []); }
      else if (st.do === 'analytics_off') { t.clear(); t.enabled = false; }
      else assert.fail(`${c.name}: a step ${st.do}`);
    }
    assert.deepEqual(sealed.map((b) => ({ id: b.id, day: b.day, kind: b.kind, hosts: norm(b.hosts) })),
      c.sealed.map((b) => ({ id: b.id, day: b.day, kind: b.kind, hosts: norm(b.hosts) })), `${c.name}: the bodies sealed`);
    assert.deepEqual(posts, c.posts.map((p) => ({ id: p.id, answer: p.answer })), `${c.name}: what was sent`);
    assert.deepEqual(t.reports().map((r) => ids.get(r.report_id)), c.waiting, `${c.name}: what waits`);
    read++;
  }
  assert.equal(read, HS.cases.length);
});

test('34.9.2: the body of a send after a download has the wire body\'s keys exactly: the head, cohorts [], report_id, hosts', () => {
  const state = memState();
  const t = new Telemetry4({ state, platform: 'windows', sdkVersion: '4.0.5', clock: () => Date.UTC(2026, 10, 22, 9), device: DEVICE });
  t.count('launches');
  t.recordHost('cdn2.quranlab.ai', { requests: 1, ttfbMs: 300, bytes: 10, files: 1 });
  assert.equal(t.sealHosts(), 1);
  const b = JSON.parse(t.reports()[0].body);
  assert.deepEqual(Object.keys(b).sort(), Object.keys(HS.wire_body).sort());
  assert.ok(hostsValid(b.hosts, { detail: true }));
  assert.equal(b.hosts[0].day_first, 1);
  // the launch stays for the next ordinary send point
  assert.equal(t.seal(), 1);
  assert.equal(JSON.parse(t.reports()[1].body).launches, 1);
});

// ---- the real download code ----
const sha = (b) => createHash('sha256').update(b).digest('hex');
test('34.8 item 4 on the real code: a first host refusing the connection, a second answering 404 for one file: connect and a move on the first, http_404 on the second, day_first 1 on both; outcomes', async () => {
  const A = 'cdn.quranlab.ai', B = 'cdn2.quranlab.ai';
  const file = new Uint8Array(300 * 1024).fill(7);
  const stand = await throttleHosts(file, { [B]: {} });
  // a port nothing listens on: the connection is refused (port 9 is one fetch refuses itself, with no connection)
  const { createServer } = await import('node:net');
  const closed = await new Promise((res) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
  try {
    const kv = new MemoryKV();
    const c = new Controller({ key: 'qlk_v1_apps-one_aaaaaaaaaaaaaaaaaaaaaa', site: 'https://app.example', files: new MemoryFiles(), kv,
      download: { pausesMs: [5, 5, 5, 5, 5], stallMs: ANSWER_WAIT_MS, hedgeMs: 0 }, endpoints: { hosts: { models: [A, B] }, origins: { [A]: `http://127.0.0.1:${closed}`, [B]: stand.origins[B] }, headMs: ANSWER_WAIT_MS } });
    c.state = await StateStore.open(kv);
    const state = memState();
    const telemetry = new Telemetry4({ state, platform: 'web', sdkVersion: '4.0.5', clock: () => Date.now() });
    const sent = [];
    c.ql = { modelHeaders: async () => ({}), rawFetch: (u, i) => fetch(u, i), noteModelServed() {}, noteModelRefusal() {}, telemetry, flags: {},
      async sendAfterDownload({ failed }) { const n = telemetry.sealHosts(); sent.push({ failed, n, body: n ? JSON.parse(telemetry.reports().slice(-1)[0].body) : null }); return n; } };
    const base = `${c.ep.origin(A)}/models/x/`;
    const files = [{ path: 'a.qle', size: file.length, sha256: sha(file), encoding: 'plain' }, { path: 'b.qle', size: file.length, sha256: sha(file), encoding: 'plain' }];
    // b.qle: 404 on B (a build not copied there), A refuses: the file fails on every host
    const dlx = await c._download(files);
    await c._fetchEntry(base, files[0], { dlx });
    stand.set(B, { status: 404, body: 'not here' });
    await assert.rejects(c._fetchEntry(base, files[1], { dlx }));
    c._downloadEnd(dlx, false);
    c.reportFailure(new Error('x'), null); // the call's failure is reported: the send goes at once
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].failed, true);
    const hosts = Object.fromEntries(sent[0].body.hosts.map((h) => [h.host, h]));
    assert.ok(hostsValid(sent[0].body.hosts, { detail: true }), JSON.stringify(sent[0].body.hosts));
    assert.ok(hosts[A].fail.connect >= 1, JSON.stringify(hosts[A]));
    // b.qle asked six times (16.2: five resumes), cycling A, B, A, ... (28.4): three 404s on B, each one class
    assert.equal(hosts[B].fail.http_404, 3, JSON.stringify(hosts[B]));
    assert.ok(hosts[B].moves.some((m) => m.to === A && m.why === 'http_404'), 'a 404 moves the request on (a build not copied there)');
    assert.deepEqual([hosts[A].day_first, hosts[B].day_first], [1, 1]);
    assert.ok(hosts[A].moves.some((m) => m.to === B && m.why === 'connect'), JSON.stringify(hosts[A].moves));
    assert.equal(hosts[B].outcome.moved, 1, 'a.qle finished on B after a move');
    const failedOn = Object.values(hosts).filter((h) => h.outcome && h.outcome.failed);
    assert.equal(failedOn.length, 1, 'b.qle failed once, on the last host asked');
    assert.equal(Object.values(hosts).reduce((n, h) => n + ((h.outcome && h.outcome.not_ready) || 0), 0), 1, 'the download: not ready, once');
    assert.equal(Object.values(hosts).reduce((n, h) => n + h.files, 0), 1);
  } finally { await stand.close(); }
});

test('34.9.2 QuranLab.sendAfterDownload: the hosts body sealed and sent at once, then the error reports of a failed download; telemetry off: none', async () => {
  for (const off of [false, true]) {
    const posts = [];
    const fetch = async (url, init = {}) => {
      const u = new URL(url);
      posts.push({ path: u.pathname, body: init.body ? JSON.parse(init.body) : null });
      if (u.pathname === '/v1/config') { const c = signedConfig(undefined, { extra: { flags: { analytics: !off, issues: true } } }); return new Response(c.body, { status: 200, headers: c.headers }); }
      return new Response('{}', { status: u.pathname === '/v1/events' || u.pathname === '/v1/issues' ? 202 : 200 });
    };
    const ql = new QuranLab4({ key: 'qlk_v1_apps-one_aaaaaaaaaaaaaaaaaaaaaa', apiUrl: 'https://api.test', fetch, state: memState(), trustedKeys: TRUSTED, autoSend: false,
      site: 'https://app.example', keys: { spki: new Uint8Array(1), signSpki: new Uint8Array(1), installHex: '00' } });
    ql._token = { token: 'tok', exp: Date.now() / 1000 + 86400 };
    ql.installCert = 'cert';
    await ql.refreshConfig();
    ql.telemetry.count('launches');
    ql.telemetry.recordHost('cdn2.quranlab.ai', { requests: 2, ttfbMs: 300, bytes: 10, files: 1 });
    ql.reportFailure(Object.assign(new Error('the CDN answered 503'), { code: 'download_failed', stage: 'download', why: 'http', http_status: 503 }), { code: 'download_failed' });
    posts.length = 0;
    await ql.sendAfterDownload({ failed: true });
    const events = posts.filter((p) => p.path === '/v1/events'), issues = posts.filter((p) => p.path === '/v1/issues');
    if (off) assert.equal(events.length, 0, 'telemetry off: no hosts body');
    else {
      assert.equal(events.length, 1);
      assert.deepEqual(Object.keys(events[0].body).sort(), Object.keys(HS.wire_body).sort(), 'the hosts body alone');
      assert.equal(events[0].body.launches, undefined, 'every other count waits for the next send point');
    }
    assert.ok(issues.length >= 1, 'the failed download\'s error report, right after');
    assert.ok(posts.findIndex((p) => p.path === '/v1/issues') > posts.findIndex((p) => p.path === '/v1/events'), 'after the hosts body');
  }
});

test('34.9.1 item 4, 37.3 item 4: the frame\'s timing collector: each request its own entry, the timeline cleared once read; without Timing-Allow-Origin no version and no connection', async () => {
  const { ResourceTimings, readEntry } = await import('../../sdk4/shared/timing.js');
  let entries = [];
  let cleared = 0;
  const perf = { now: () => 5000, getEntriesByType: () => entries.slice(), clearResourceTimings() { cleared++; entries = []; } };
  const t = new ResourceTimings(perf);
  const e = (name, start, o = {}) => ({ name, startTime: start, duration: 100, nextHopProtocol: 'h2', connectStart: 10, connectEnd: 10, domainLookupStart: 10, domainLookupEnd: 10, requestStart: 20, ...o });
  entries.push(e('https://cdn.quranlab.ai/a', 100), e('https://api.quranlab.ai/v1/config', 110, { nextHopProtocol: 'h3', domainLookupStart: 1, domainLookupEnd: 5, connectStart: 5, connectEnd: 40 }));
  assert.deepEqual(t.take('https://api.quranlab.ai/v1/config', 100), { proto: 'h3', conn: 'new', connectMs: 39 });
  assert.equal(cleared, 1, 'the timeline is cleared once read (a browser keeps 250)');
  assert.deepEqual(t.take('https://cdn.quranlab.ai/a', 50), { proto: 'h2', conn: 'reused', connectMs: null }, 'kept for its own request after the clear');
  assert.equal(t.take('https://cdn.quranlab.ai/a', 50), null, 'taken once');
  // a cross-origin answer without Timing-Allow-Origin: every detail zero
  assert.deepEqual(readEntry({ name: 'x', startTime: 1, duration: 1, nextHopProtocol: '', connectStart: 0, connectEnd: 0, domainLookupStart: 0, domainLookupEnd: 0, requestStart: 0 }),
    { proto: null, conn: null, connectMs: null });
  // Node and a page of the app: no collector
  assert.equal(new ResourceTimings().perf, null);
});
