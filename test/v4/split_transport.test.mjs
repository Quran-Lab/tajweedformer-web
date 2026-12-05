// SPLIT_40.md 35.11 (SDK 4.0.5), on the real download code (Controller._get, the Node path's and the frame's) against
// loopback stand-ins of two models hosts (helpers/throttle.mjs): the constants of 35.4 scaled down, as a test build may
// set them, so each check runs in seconds.
//   2. a throttled first host: B's range, a server-bound verdict, the file faster than one host, its SHA-256 right, P B
//   3. phone-bound: one link for both hosts: a phone-bound verdict, no steal, no byte fetched twice, P unchanged
//   4. integrity: B corrupts a byte of its range: the file installs right, bad_body 1 on B
//   5. requests: a fast host: one GET, no Range, as 4.0.4 (16.7)
//   6. restart: a download cancelled with two ranges partial: the next call asks only what is missing, range by range
//   34.4: a first host with no status at the hedge time: the second request decides, the first is cancelled
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Controller } from '../../sdk4/frame/controller.js';
import { MemoryFiles, MemoryKV, StateStore, inBuild } from '../../sdk4/frame/stores.js';
import { Telemetry4 } from '../../sdk4/frame/telemetry4.js';
import { throttleHosts } from './helpers/throttle.mjs';

const KEY = 'qlk_v1_apps-one_aaaaaaaaaaaaaaaaaaaaaa';
const A = 'cdn.quranlab.ai', B = 'cdn2.quranlab.ai', D = 'cdn-b.tajweedformer.com';
const MiB = 1024 * 1024;
const PATH = '/models/Quran-Lab/tajweedformer-v4/b1/sdk/v4.0/c16_l64/';
// 35.4 scaled for a test build (every ratio kept): 10 times faster, sizes 4 times smaller
const SPLIT_TEST = { TICK_MS: 50, WARMUP_MS: 200, WINDOW_MS: 300, ETA_MIN_MS: 1200, LEFT_MIN: MiB, STALL_MS: 300, STEAL_MIN: 512 * 1024,
  STEAL_ETA_MIN_MS: 400, PHONE_BOUND_MS: 180000 };
const memState = () => { const m = new Map(); return { m, get: (k) => (m.has(k) ? structuredClone(m.get(k)) : null), set: (k, v) => { if (v === null || v === undefined) m.delete(k); else m.set(k, structuredClone(v)); } }; };
const sha = (b) => createHash('sha256').update(b).digest('hex');

function fileOf(n, seed = 1) {
  const b = new Uint8Array(n);
  let x = seed >>> 0;
  for (let i = 0; i < n; i++) { x = (x * 1103515245 + 12345) >>> 0; b[i] = x >>> 24; }
  return b;
}

// one process's download set: a Controller on memory stores, its models hosts the stand-ins, the switch as asked
async function downloader(stand, { order = [A, B, D], share = 100, noHelper = [], hedgeMs = 0, files = new MemoryFiles(), kv = new MemoryKV(), blockBytes = undefined, split = SPLIT_TEST } = {}) {
  const origins = { ...stand.origins };
  for (const h of order) if (!origins[h]) origins[h] = 'http://127.0.0.1:9'; // a host that refuses the connection
  const c = new Controller({ key: KEY, site: 'https://app.example', files, kv, download: { pausesMs: [10, 10, 10, 10, 10], stallMs: 5000, hedgeMs, split, ...(blockBytes ? { blockBytes } : {}) },
    endpoints: { hosts: { models: order }, origins, headMs: 5000 } });
  c.state = await StateStore.open(kv);
  const state = memState();
  const telemetry = new Telemetry4({ state, platform: 'web', sdkVersion: '4.0.5', sendHosts: true, sendSplit: true });
  c.ql = { modelHeaders: async () => ({}), rawFetch: (u, i) => fetch(u, i), noteModelServed() {}, noteModelRefusal() {}, _token: null, telemetry,
    flags: { download_split: { share, no_helper: noHelper } } };
  return { c, telemetry, state, files, kv };
}
const entry = (state, h) => { const d = Object.values(state.get('telemetry.days') || {})[0]; return d && d.v4 && d.v4.hosts ? d.v4.hosts[h] : null; };

async function getFile(c, f, { cancel = null } = {}) {
  const dlx = await c._download([f]);
  // (4.1.0: the file of build b1, stored under it)
  const bytes = await c._fetchEntry(`${c.ep.origin(A)}${PATH}`, f, { dlx, cancel, build: 'b1' });
  c._downloadEnd(dlx, true);
  return { bytes, dlx };
}

test('35.11 item 5: a fast host: one GET for the file, no Range, nothing split (16.7, as 4.0.4)', async () => {
  const file = fileOf(3 * MiB);
  const stand = await throttleHosts(file, { [A]: {}, [B]: {} });
  try {
    const { c, state } = await downloader(stand);
    const f = { path: 'c16_l64/layers.zfw.qle', size: file.length, sha256: sha(file), encoding: 'plain' };
    await getFile(c, f);
    assert.equal(stand.log.length, 1, JSON.stringify(stand.log));
    assert.equal(stand.log[0].range, null);
    assert.equal(stand.log[0].host, A);
    assert.equal(sha(await c.o.files.get(0, inBuild('b1', f.path))), f.sha256);
    const e = entry(state, A);
    assert.deepEqual([e.files, e.requests, e.unreachable, e.probes || 0], [1, 1, 0, 0]);
  } finally { await stand.close(); }
});

test('35.11 item 2: a throttled first host: B takes the tail, a server-bound verdict, faster than one host, the file right, P is B', async () => {
  const file = fileOf(4 * MiB, 2);
  const stand = await throttleHosts(file, { [A]: { rate: 300_000 }, [B]: {} });
  try {
    const { c, state } = await downloader(stand);
    const f = { path: 'c16_l64/layers.zfw.qle', size: file.length, sha256: sha(file), encoding: 'plain' };
    const t0 = Date.now();
    await getFile(c, f);
    const took = Date.now() - t0;
    assert.equal(sha(await c.o.files.get(0, inBuild('b1', f.path))), f.sha256, 'the file is the signed bytes');
    const onA = stand.log.filter((x) => x.host === A), onB = stand.log.filter((x) => x.host === B);
    assert.equal(onA[0].range, null, 'the file\'s own request: no Range');
    assert.ok(onB.length >= 1, 'B served a range');
    assert.match(onB[0].range, /^bytes=\d+-\d+$/, 'a bounded range');
    assert.equal(onB[0].ifRange, null, 'never If-Range on a range');
    const lo = Number(/^bytes=(\d+)-/.exec(onB[0].range)[1]);
    assert.equal(lo % 65536, 0, 'the split point is a multiple of 64 KiB');
    // one host alone needs about 14 s; two, a good deal less
    assert.ok(took < 9000, `${took} ms`);
    assert.equal(c.ep.roles.models.p, B, 'P is the faster host');
    const eA = entry(state, A), eB = entry(state, B);
    assert.ok(eB.probes >= 1, 'B counted as a probe');
    assert.equal(eA.would_probe, 1, 'once per file');
    assert.ok(eA.gain && eA.gain.slice(2).reduce((a, b) => a + b, 0) >= 1, `a verdict of 1.3 times or more on A: ${JSON.stringify(eA.gain)}`);
    assert.equal(eA.files + eB.files, 1, 'one file, counted on the host of its last byte');
    // the bytes of the two hosts are the file's, each once (wasted aside)
    const sent = stand.log.reduce((n, x) => n + x.sent, 0);
    assert.ok(sent <= file.length + 2 * 65536 + 64 * 1024, `${sent} bytes sent for ${file.length}`);
    const body = Telemetry4.wire(Object.values(state.get('telemetry.days'))[0], new Set(), { hosts: true, split: true });
    const bA = body.hosts.find((h) => h.host === A);
    assert.deepEqual(Object.keys(bA.arms), ['count', 'acted']);
    assert.equal(body.hosts.reduce((n, h) => n + h.arms.acted[0], 0), 1, 'one download ended, inside the share');
  } finally { await stand.close(); }
});

test('35.11 item 3: phone-bound (one link for both hosts): a phone-bound verdict, no steal, no byte twice, P unchanged', async () => {
  const file = fileOf(3 * MiB, 3);
  const stand = await throttleHosts(file, { [A]: {}, [B]: {} }, { link: 400_000 });
  try {
    // (windows 3 times the scaled ones: a loopback link paced by timers is only that steady on a loaded machine)
    const { c, state } = await downloader(stand, { split: { ...SPLIT_TEST, WARMUP_MS: 400, WINDOW_MS: 900, ETA_MIN_MS: 3600, STALL_MS: 900 } });
    const f = { path: 'c16_l64/layers.zfw.qle', size: file.length, sha256: sha(file), encoding: 'plain' };
    await getFile(c, f);
    assert.equal(sha(await c.o.files.get(0, inBuild('b1', f.path))), f.sha256);
    const onB = stand.log.filter((x) => x.host === B);
    assert.ok(onB.length <= 1, `at most one range: ${JSON.stringify(stand.log)}`);
    if (onB.length) {
      const eA = entry(state, A);
      assert.ok(eA.gain && eA.gain[0] + eA.gain[1] >= 1, `a verdict under 1.3: ${JSON.stringify(eA.gain)}`);
      assert.ok(c.splitMem.phone_bound_until.other > 0, 'probes held off on this connection type');
      assert.equal(c.ep.roles.models.p, A, 'P unchanged');
      // a second download within the hold sends no range
      const before = stand.log.length;
      const g = { path: 'c16_l64/frontend.zfw.qle', size: file.length, sha256: sha(file), encoding: 'plain' };
      await getFile(c, g);
      assert.ok(stand.log.slice(before).every((x) => x.host === A && x.range === null), JSON.stringify(stand.log.slice(before)));
    }
  } finally { await stand.close(); }
});

test('35.11 item 4: B corrupts one byte of its range: the file installs right, bad_body 1 on B, B marked bad', async () => {
  const file = fileOf(4 * MiB, 4);
  const stand = await throttleHosts(file, { [A]: { rate: 300_000 }, [B]: { corrupt: [file.length - 1000] } });
  try {
    const { c, state } = await downloader(stand);
    const f = { path: 'c16_l64/layers.zfw.qle', size: file.length, sha256: sha(file), encoding: 'plain' };
    await getFile(c, f);
    assert.equal(sha(await c.o.files.get(0, inBuild('b1', f.path))), f.sha256, 'the file is the signed bytes');
    const eB = entry(state, B);
    assert.equal(eB.fail && eB.fail.bad_body, 1, JSON.stringify(eB));
    assert.ok(c.splitMem.bad.includes(B), 'B served bad bytes: never a helper again in this process');
  } finally { await stand.close(); }
});

test('35.11 item 6 and 35.8: a download cancelled with two ranges partial: the next call asks only what is missing, range by range', async () => {
  const file = fileOf(6 * MiB, 5);
  const BLOCK = 256 * 1024; // a test build's block (4 MiB in a release): both hosts complete some before the cancel
  const stand = await throttleHosts(file, { [A]: { rate: 300_000 }, [B]: { rate: 600_000 } });
  const files = new MemoryFiles(), kv = new MemoryKV();
  try {
    const one = await downloader(stand, { files, kv, share: 100, blockBytes: BLOCK });
    const f = { path: 'c16_l64/layers.zfw.qle', size: file.length, sha256: sha(file), encoding: 'plain' };
    const cancel = { on: false, hooks: new Set() };
    const p = getFile(one.c, f, { cancel }).catch((e) => e);
    // cancelled once B has brought a few blocks of its range (as a closed tab or a killed process would leave it)
    for (let i = 0; i < 200; i++) {
      await new Promise((r) => setTimeout(r, 50));
      const b = stand.log.find((x) => x.host === B);
      if (b && b.sent > 3 * BLOCK) break;
    }
    cancel.on = true;
    for (const h of [...cancel.hooks]) h();
    const e = await p;
    assert.equal(e && e.why, 'cancelled', String(e && e.message));
    // the blocks a range completed are kept as they complete, one write at a time (the store's queue): all of them
    await one.c._writes;
    await one.c.state.flush();
    const rec = one.c.state.get(`part:${one.c._keepOf(f, 'b1').key}`);
    assert.ok(rec && rec.n >= 1 && Array.isArray(rec.more) && rec.more.length >= 2, `blocks kept on both sides of a gap: ${JSON.stringify(rec)}`);
    // a new process on the same stores: the kept blocks are not asked again; each gap is a range of its own
    const before = stand.log.length;
    stand.set(A, { rate: Infinity }); stand.set(B, { rate: Infinity });
    const two = await downloader(stand, { files, kv, share: 0, blockBytes: BLOCK });
    await getFile(two.c, f);
    assert.equal(sha(await files.get(0, inBuild('b1', f.path))), f.sha256, 'the file is the signed bytes');
    const later = stand.log.slice(before);
    const kept = rec.n + rec.more.length;
    const asked = later.reduce((n, x) => n + x.sent, 0);
    assert.equal(asked, file.length - kept * BLOCK, `only what was not kept is asked: ${JSON.stringify(later.map((x) => [x.host, x.range, x.sent]))}`);
    assert.equal(later[0].range, `bytes=${rec.n * BLOCK}-${rec.more[0] * BLOCK - 1}`, 'the first gap, bounded by the blocks kept after it');
    assert.ok(later.every((x) => x.ifRange === null || /^bytes=\d+-$/.test(x.range)), 'a bounded range never carries If-Range');
    assert.equal(two.c.state.get(`part:${two.c._keepOf(f, 'b1').key}`), null, 'the kept blocks are dropped once the file is whole');
  } finally { await stand.close(); }
});

test('34.4: the first host has no status at the hedge time: the second request decides, the first is cancelled, hedged on the first', async () => {
  const file = fileOf(256 * 1024, 6);
  const stand = await throttleHosts(file, { [A]: { delayMs: 1500 }, [B]: {} });
  try {
    const { c, state } = await downloader(stand, { hedgeMs: 150, share: 0 });
    const f = { path: 'c16_l64/tokens.txt.qle', size: file.length, sha256: sha(file), encoding: 'plain' };
    const t0 = Date.now();
    await getFile(c, f);
    assert.ok(Date.now() - t0 < 1200, 'the second host\'s answer was taken');
    assert.equal(sha(await c.o.files.get(0, inBuild('b1', f.path))), f.sha256);
    assert.deepEqual(stand.log.map((x) => x.host), [A, B]);
    assert.equal(stand.log[1].range, null, 'the same request, unchanged');
    assert.equal(c.ep.roles.models.p, B, 'the host whose answer was taken is P');
    const eA = entry(state, A), eB = entry(state, B);
    assert.deepEqual([eA.requests, eA.hedged, eA.unreachable, eA.files], [1, 1, 0, 0], 'the first: sent, hedged, cancelled (not unreachable)');
    assert.deepEqual([eB.requests, eB.hedged || 0, eB.files], [1, 0, 1]);
    // 28.12 item 8 (4.0.5): the two requests are the request's attempts, and a request that ended on a host other than
    // its first is a failover, the first host's reason connect_timeout (it had no status: contract 4774a27); until 28.12
    // a host hedged away was none
    const lf = c.ep.lastFailover;
    assert.deepEqual([lf.role, lf.from, lf.to, lf.reason, lf.status], ['models', A, B, 'connect_timeout', null], 'a failover from the first host, connect_timeout');
  } finally { await stand.close(); }
});

test('34.5 as 35.5 item 3: a first host under the floor is cut at its byte and the file goes on at the next host, which becomes P', async () => {
  const file = fileOf(3 * MiB, 7);
  const stand = await throttleHosts(file, { [A]: { rate: 30_000 }, [B]: {} });
  try {
    const { c, state } = await downloader(stand);
    const f = { path: 'c16_l64/layers.zfw.qle', size: file.length, sha256: sha(file), encoding: 'plain' };
    await getFile(c, f);
    assert.equal(sha(await c.o.files.get(0, inBuild('b1', f.path))), f.sha256);
    const onB = stand.log.filter((x) => x.host === B);
    assert.equal(onB.length, 1, JSON.stringify(stand.log));
    assert.match(onB[0].range, /^bytes=\d+-3145727$/, 'the rest of the file from the byte A reached');
    assert.equal(c.ep.roles.models.p, B, 'P is the host that finished the file');
    assert.equal(entry(state, A).slow_switches, 1, 'one cut for slowness on A');
    assert.equal(entry(state, A).unreachable, 0, 'a cut is not unreachable');
  } finally { await stand.close(); }
});

test('35.9: the switch SEND_SPLIT holds the five fields back (the server takes none of them); a Telemetry4 made as the SDK makes it sends none', async () => {
  const { SEND_SPLIT, hostsValid } = await import('../../sdk4/frame/telemetry4.js');
  assert.equal(SEND_SPLIT, false);
  const state = memState();
  const t = new Telemetry4({ state, platform: 'web', sdkVersion: '4.0.5', clock: () => Date.UTC(2026, 10, 23, 9) });
  t.recordHost(A, { requests: 2, ttfbMs: 80, bytes: 1000, files: 1, hedged: 1 });
  for (const [f, n] of [['probes', 1], ['would_probe', 1], ['gain', 3], ['wasted', 5000], ['arms_acted', 0], ['slow_switches', 1]]) t.recordSplit(A, f, n);
  const day = Object.values(state.get('telemetry.days'))[0];
  const held = Telemetry4.wire(day, new Set(), { hosts: true, split: t.sendSplit });
  assert.ok(hostsValid(held.hosts), JSON.stringify(held.hosts));
  assert.deepEqual([held.hosts[0].hedged, held.hosts[0].slow_switches], [1, 1], '34.4 and 34.5 counted');
  const on = Telemetry4.wire(day, new Set(), { hosts: true, split: true });
  assert.ok(!hostsValid(on.hosts), 'main\'s schema would refuse the five fields');
  assert.ok(hostsValid(on.hosts, { split: true }));
  assert.deepEqual([on.hosts[0].probes, on.hosts[0].would_probe, on.hosts[0].gain, on.hosts[0].wasted, on.hosts[0].arms],
    [1, 1, [0, 0, 0, 1, 0, 0], 5, { count: [0, 0], acted: [1, 0] }]);
});
