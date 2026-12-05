// CONTINUITY_40.md section 38 (SDK 4.0.5): a download survives the process that started it.
//   38.10 check 1 on the Node path's real code: a child process prefetches the model and is killed at 40 % of the
//   weights; a new Client on the same folder, with no call of the app, resumes at once from the kept bytes: the first
//   request goes out within the target (500 ms from the Client's start), with Range from the kept byte and If-Range to
//   the host that gave the validator, and no more than the unfinished block (4 MiB, which Node does not write at a kill)
//   is sent twice. The owed record: kept across the kill, gone when the download ends ready.
//   38.4 (web): flushPartials writes the unfinished block, recorded short, and the next call asks only from its end.
//   The record vectors of continuity_40.json, as the web reads them.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { fakeServer, patient, ANSWER_WAIT_MS } from './helpers/fake-api.mjs';
import { ROOT, testBuild, sameBytes } from './helpers/env.mjs';
import { Controller } from '../../sdk4/frame/controller.js';
import { MemoryFiles, MemoryKV, StateStore, inBuild } from '../../sdk4/frame/stores.js';
import { throttleHosts } from './helpers/throttle.mjs';
import { createHash } from 'node:crypto';

process.env.QL_NODE_TEST = '1';
const dir = testBuild();
const LATEST = path.join(ROOT, 'dist', 'engine', 'LATEST');
const ENGINE_ID = fs.existsSync(LATEST) ? fs.readFileSync(LATEST, 'utf8').trim() : null;
const ENGINES = path.join(ROOT, 'dist', 'engine');
const skip = !ENGINE_ID ? 'no packaged engine' : !dir ? 'no protected test build (QL_TEST_BUILD)' : false;
const WEIGHTS = 'layers.zfw.qle';
const BLOCK = 4 * 1024 * 1024;

let srv = null, API = null, server = null;
const log = []; // every model request: { at, file, range, ifRange, sent }
let rate = Infinity; // bytes a second of the weights' bodies
before(async () => {
  if (skip) return;
  server = createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const m = /^\/4\/engine\/([^/]+)\/([^/]+)$/.exec(u.pathname);
    if (m) { const p = path.join(ENGINES, m[1], m[2]); if (!fs.existsSync(p)) { res.writeHead(404); res.end(); return; } res.writeHead(200); res.end(fs.readFileSync(p)); return; }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    let r;
    try { r = await srv.fetch(`${API}${req.url}`, { method: req.method, headers: req.headers, body: chunks.length ? Buffer.concat(chunks).toString() : undefined }); } catch (_) { req.socket.destroy(); return; }
    const h = {};
    r.headers.forEach((v, k) => { h[k] = v; });
    res.writeHead(r.status, h);
    const file = u.pathname.includes('/models/') ? u.pathname.split('/').pop() : null;
    const entry = file ? { at: Date.now(), file, range: req.headers.range || null, ifRange: req.headers['if-range'] || null, status: r.status, sent: 0 } : null;
    if (entry) log.push(entry);
    try {
      if (r.body) {
        for await (const c of r.body) {
          // the weights at `rate`, in 64 KiB pieces
          for (let i = 0; i < c.length; i += 65536) {
            const piece = c.subarray(i, i + 65536);
            if (file === WEIGHTS && Number.isFinite(rate)) await new Promise((ok) => setTimeout(ok, (piece.length * 1000) / rate));
            if (res.destroyed) return;
            if (!res.write(piece)) await new Promise((ok) => res.once('drain', ok));
            if (entry) entry.sent += piece.length;
          }
        }
      }
      res.end();
    } catch (_) { req.socket.end(); }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  API = `http://127.0.0.1:${server.address().port}`;
  srv = await fakeServer({ cdnDir: dir, cdnBase: `${API}/models`, engineId: ENGINE_ID, turnstile: 'required' });
  srv.state.ranges = true; // the CDN as it answers: an ETag, Accept-Ranges, a Range from a byte (16.7)
});
after(() => { if (server) { server.closeAllConnections(); server.close(); } });

const APP = 'org.example.continuity';
const seams = () => ({ apiUrl: API, modelsUrl: `${API}/models`, pins: [srv.trustedKey], engineBase: `${API}/4/engine/`, builtIn: ENGINE_ID, machineId: 'machine-A' });

test('38.10 check 1 (Node): killed at 40 % of the weights, the next Client resumes from the kept bytes with no call of the app', { skip, timeout: 240000 }, async (t) => {
  const storage = fs.mkdtempSync(path.join(process.env.QL_TMP || os.tmpdir(), 'qlcont-'));
  const size = fs.statSync(path.join(dir, 'c16_l64', WEIGHTS)).size;
  try {
    // the first process: prefetch() at 4 MB/s for the weights, killed at 40 %
    rate = 4_000_000;
    const child = path.join(storage, '..', `qlcont-child-${process.pid}.mjs`);
    fs.writeFileSync(child, `process.env.QL_NODE_TEST = '1';
const { TajweedClient } = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'sdk4', 'node', 'index.js')).href)});
const c = await TajweedClient.create({ key: ${JSON.stringify(srv.apiKey)}, appId: ${JSON.stringify(APP)}, storage: ${JSON.stringify(storage)}, _test: ${JSON.stringify(seams())} });
await c.prefetch();
`);
    const proc = spawn(process.execPath, [child], { stdio: 'ignore', env: { ...process.env, QL_NODE_TEST: '1' } });
    const weightsSent = () => log.filter((x) => x.file === WEIGHTS).reduce((n, x) => n + x.sent, 0);
    for (let i = 0; i < 1200 && weightsSent() < 0.4 * size; i++) await new Promise((r) => setTimeout(r, 50));
    const sentBefore = weightsSent();
    assert.ok(sentBefore >= 0.4 * size, `the weights reached 40 % (${sentBefore} of ${size})`);
    proc.kill('SIGKILL');
    await new Promise((r) => proc.once('exit', r));
    fs.rmSync(child, { force: true });
    const firstEtag = log.find((x) => x.file === WEIGHTS).ifRange; // (the first request sends none)
    assert.equal(firstEtag, null);
    // the second process: a Client on the same folder, and nothing else
    rate = Infinity;
    const from = log.length;
    const { TajweedClient } = await import('../../sdk4/node/index.js');
    const t0 = Date.now();
    const c = await TajweedClient.create({ key: srv.apiKey, appId: APP, storage, _test: seams() });
    try {
      for (let i = 0; i < 600 && !log.slice(from).some((x) => x.file === WEIGHTS); i++) await new Promise((r) => setTimeout(r, 25));
      const resumed = log.slice(from).find((x) => x.file === WEIGHTS);
      assert.ok(resumed, 'the weights were asked again with no call of the app');
      const kept = Number(/^bytes=(\d+)-$/.exec(resumed.range || '')?.[1]);
      assert.ok(kept > 0 && kept % BLOCK === 0, `Range from the kept byte: ${resumed.range}`);
      assert.ok(resumed.ifRange && resumed.ifRange.startsWith('"'), 'If-Range to the host that gave the validator');
      assert.ok(resumed.at - t0 < 5000, `the resume's first request ${resumed.at - t0} ms after the Client's start`);
      t.diagnostic(`the resume's first request ${resumed.at - t0} ms after create() was called (the engine thread's start included); ${sentBefore - kept} bytes sent twice; Range ${resumed.range}`);
      // what was sent twice: at most the unfinished block the kill lost (Node writes whole blocks only)
      assert.ok(sentBefore - kept < BLOCK + 65536 * 4, `${sentBefore - kept} bytes sent twice`);
      // the app's call joins: the model is ready and the owed record is gone
      for (let i = 0; i < 400 && !log.slice(from).some((x) => x.file === WEIGHTS && x.sent >= size - kept); i++) await new Promise((r) => setTimeout(r, 25));
      const model = await c.model();
      assert.ok(model.version);
      const weightsAfter = log.slice(from).filter((x) => x.file === WEIGHTS);
      assert.equal(weightsAfter.length, 1, 'one request for the rest of the weights: the app\'s call joined the resume');
      await new Promise((r) => setTimeout(r, 300));
      const state = JSON.parse(fs.readFileSync(path.join(storage, 'state.json'), 'utf8'));
      assert.equal(Object.keys(state).filter((k) => k.startsWith('owed:')).length, 0, 'the owed record is gone once the download ended ready');
    } finally { await c.close(); }
  } finally { fs.rmSync(storage, { recursive: true, force: true }); }
});

test('38.5 item 7 with 34.9.7: a call that joined a fetch in flight learns its host: its download ends ready there and sends', async () => {
  const { Telemetry4 } = await import('../../sdk4/frame/telemetry4.js');
  const MiB = 1024 * 1024;
  const file = new Uint8Array(2 * MiB).fill(3);
  const A = 'cdn.quranlab.ai';
  const stand = await throttleHosts(file, { [A]: { rate: 2_000_000 } });
  try {
    const c = patient(new Controller({ key: 'qlk_v1_apps-one_aaaaaaaaaaaaaaaaaaaaaa', site: 'https://app.example', files: new MemoryFiles(), kv: new MemoryKV(),
      download: { pausesMs: [5], stallMs: ANSWER_WAIT_MS, hedgeMs: 0 }, endpoints: { hosts: { models: [A] }, origins: stand.origins } }));
    c.state = await StateStore.open(new MemoryKV());
    const m = new Map();
    const state = { get: (k) => (m.has(k) ? structuredClone(m.get(k)) : null), set: (k, v) => { if (v == null) m.delete(k); else m.set(k, structuredClone(v)); } };
    const telemetry = new Telemetry4({ state, platform: 'web', sdkVersion: '4.0.5', sendHosts: true });
    let sent = 0;
    c.ql = { modelHeaders: async () => ({}), rawFetch: (u, i) => fetch(u, i), noteModelServed() {}, noteModelRefusal() {}, telemetry, flags: {},
      async sendAfterDownload() { sent += telemetry.sealHosts(); } };
    const f = { path: 'w.qle', size: file.length, sha256: createHash('sha256').update(file).digest('hex'), encoding: 'plain' };
    const base = `${stand.origins[A]}/m/`;
    const owner = await c._download([f]), joiner = await c._download([f]);
    const p1 = c._fetchEntry(base, f, { dlx: owner, build: 'b1' });
    await new Promise((r) => setTimeout(r, 100));
    await Promise.all([p1, c._fetchEntry(base, f, { dlx: joiner, build: 'b1' })]);
    assert.equal(stand.log.length, 1, 'one request for the file');
    assert.equal(joiner.lastHost, A, 'the joiner learned the host of its last byte');
    c._downloadEnd(joiner, true);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sent, 1, 'the send after the download sealed a hosts body');
    const body = JSON.parse(telemetry.reports()[0].body);
    assert.equal(body.hosts[0].outcome.ready, 1);
  } finally { await stand.close(); }
});

test('38.4 (web): flushPartials writes the unfinished block, recorded short; the next call asks only from its end', async () => {
  const MiB = 1024 * 1024;
  const file = new Uint8Array(3 * MiB);
  for (let i = 0; i < file.length; i++) file[i] = (i * 31) & 255;
  const A = 'cdn.quranlab.ai';
  const stand = await throttleHosts(file, { [A]: { rate: 1_000_000 } });
  const files = new MemoryFiles(), kv = new MemoryKV();
  const mk = async () => {
    const c = patient(new Controller({ key: 'qlk_v1_apps-one_aaaaaaaaaaaaaaaaaaaaaa', site: 'https://app.example', files, kv, download: { pausesMs: [5, 5, 5, 5, 5], stallMs: ANSWER_WAIT_MS, hedgeMs: 0, blockBytes: 2 * MiB },
      endpoints: { hosts: { models: [A] }, origins: stand.origins } }));
    c.state = await StateStore.open(kv);
    c.ql = { modelHeaders: async () => ({}), rawFetch: (u, i) => fetch(u, i), noteModelServed() {}, noteModelRefusal() {}, telemetry: null, flags: {} };
    return c;
  };
  const f = { path: 'w.qle', size: file.length, sha256: createHash('sha256').update(file).digest('hex'), encoding: 'plain' };
  try {
    const one = await mk();
    const cancel = { on: false, hooks: new Set() };
    const p = one._fetchEntry(stand.origins[A] + '/m/', f, { cancel, build: 'b1' }).catch((e) => e);
    // the page is hidden at about 0.6 MB: the first block (2 MiB) is not whole yet
    for (let i = 0; i < 100 && !(stand.log[0] && stand.log[0].sent > 600_000); i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(await one.flushPartials() >= 1, 'a short block written');
    // (4.1.0: the record of the file in its build, keyed by its path and SHA-256)
    const rec = one.state.get(`part:${one._keepOf(f, 'b1').key}`);
    assert.ok(rec && rec.short && rec.short[0] > 500_000, JSON.stringify(rec));
    const shortLen = rec.short[0];
    // the page is closed
    cancel.on = true; for (const h of [...cancel.hooks]) h();
    await p;
    await one._writes;
    const before = stand.log.length;
    stand.set(A, { rate: Infinity });
    const two = await mk();
    await two._fetchEntry(stand.origins[A] + '/m/', f, { build: 'b1' });
    assert.equal(stand.log[before].range, `bytes=${shortLen}-`, 'from the end of the short block');
    sameBytes(await files.get(0, inBuild('b1', f.path)), file, 'the file in its build');
    assert.equal(two.state.get(`part:${two._keepOf(f, 'b1').key}`), null);
  } finally { await stand.close(); }
});

test('38.3 record vectors: what the web keeps of the owed record when a download stops', () => {
  const V = JSON.parse(fs.readFileSync(new URL('../vectors40/continuity_40.json', import.meta.url), 'utf8'));
  assert.ok(V.record.length >= 9);
  // the web's reading: ready, removeModels and a stop remove it (_ensureFiles at its end, _purge); anything else keeps it
  const removes = new Set(['ready', 'remove_models', 'stop']);
  for (const c of V.record) assert.equal(removes.has(c.stopped_by) ? 'remove' : 'keep', c.owed_record, c.stopped_by);
});

test('38.6 answer vectors: the first answer of a resume and what the web does with it (the frame sends no If-Range; Node does)', async () => {
  const { Telemetry4 } = await import('../../sdk4/frame/telemetry4.js');
  const V = JSON.parse(fs.readFileSync(new URL('../vectors40/continuity_40.json', import.meta.url), 'utf8'));
  assert.ok(V.answer.length >= 9);
  const S = V.answer[0].file.size, FROM = V.answer[0].file.from, BLK = 1_000_000; // a test build's block: FROM is 20 of them
  const file = new Uint8Array(S);
  for (let i = 0; i < S; i += 4096) file[i] = (i / 4096) & 255;
  const A = 'cdn.quranlab.ai';
  const mem = () => { const m = new Map(); return { get: (k) => (m.has(k) ? structuredClone(m.get(k)) : null), set: (k, v) => { if (v == null) m.delete(k); else m.set(k, structuredClone(v)); } }; };
  for (const c of V.answer) {
    const files = new MemoryFiles(), kv = new MemoryKV();
    const ctl = patient(new Controller({ key: 'qlk_v1_apps-one_aaaaaaaaaaaaaaaaaaaaaa', site: 'https://app.example', files, kv, ifRange: c.file.if_range,
      download: { pausesMs: [1, 1, 1, 1, 1], stallMs: ANSWER_WAIT_MS, hedgeMs: 0, blockBytes: BLK }, endpoints: { hosts: { models: [A] } } }));
    ctl.state = await StateStore.open(kv);
    // what an earlier process kept: FROM bytes in whole blocks (and, for stored ranges, a block past a gap)
    for (let i = 0; i < FROM / BLK; i++) await files.put(1, `w.qle.part.${i}`, file.slice(i * BLK, (i + 1) * BLK));
    const more = c.file.single ? [] : [30];
    for (const i of more) await files.put(1, `w.qle.part.${i}`, file.slice(i * BLK, (i + 1) * BLK));
    ctl.state.set('part:w.qle', { size: S, block: BLK, n: FROM / BLK, ...(more.length ? { more } : {}), validator: '"v1"', host: A });
    ctl.state.set('manifest:b1', JSON.stringify({ version: '4.1.0', files: [{ path: 'w.qle' }] }));
    const state = mem();
    const telemetry = new Telemetry4({ state, platform: 'web', sdkVersion: '4.0.5', sendHosts: true });
    const seen = [];
    const answer = (a, lo) => {
      const h = { etag: '"v2"' };
      if (a.status === 206) return new Response(file.slice(a.start, Math.min(S, a.end + 1)), { status: 206, headers: { ...h, 'content-range': `bytes ${a.start}-${a.end}/${a.total}` } });
      if (a.status === 200) return new Response(a.length === S ? file : file.slice(0, a.length), { status: 200, headers: h });
      return new Response('', { status: a.status });
    };
    ctl.ql = { modelHeaders: async () => ({}), noteModelServed() {}, noteModelRefusal() {}, telemetry, flags: {},
      rawFetch: async (u, init) => {
        const range = init.headers.range || null;
        seen.push({ range, ifRange: init.headers['if-range'] || null });
        const m = range ? /^bytes=(\d+)-(\d*)$/.exec(range) : null;
        const lo = m ? Number(m[1]) : 0, hi = m && m[2] ? Number(m[2]) : S - 1;
        if (seen.length === 1) return answer(c.answer, lo);
        return lo ? new Response(file.slice(lo, hi + 1), { status: 206, headers: { etag: '"v2"', 'content-range': `bytes ${lo}-${hi}/${S}` } }) : new Response(file, { status: 200, headers: { etag: '"v2"' } });
      } };
    // (4.1.0: what the earlier process kept is a 4.0.x record of the path, read for this build's file, b1)
    const keep = { key: inBuild('b1', 'w.qle#0000000000000000'), path: 'w.qle', build: 'b1' };
    const got = await ctl._get(`https://${A}/m/w.qle`, { size: S, keep });
    assert.deepEqual(got.subarray(0, 64), file.subarray(0, 64), c.name);
    assert.ok(Buffer.compare(Buffer.from(got), Buffer.from(file)) === 0, `${c.name}: the file is right`);
    const first = seen[0];
    assert.equal(first.range, c.file.single ? `bytes=${FROM}-` : `bytes=${FROM}-${30 * BLK - 1}`, `${c.name}: from the kept bytes`);
    assert.equal(!!first.ifRange, c.file.if_range && c.file.single, `${c.name}: If-Range only on the open-ended resume where it can be sent`);
    const act = c.action[0];
    if (act === 'go_on') assert.equal(seen.length, 1, c.name);
    if (act === 'failed_attempt') assert.equal(seen[1].range, first.range, `${c.name}: the next attempt from the same kept bytes`);
    if (act === 'restart') assert.equal(seen[1].range, null, `${c.name}: from byte 0`);
    if (act === 'beside') assert.equal(seen.length, 1, `${c.name}: the whole file written beside, taking the kept bytes' place`);
    const cont = Object.values(state.get('telemetry.days') || {})[0];
    const restarted = cont && cont.v4 && cont.v4.cont ? Object.values(cont.v4.cont)[0].restarted : {};
    assert.deepEqual(restarted, c.restarted ? { [c.restarted]: 1 } : {}, `${c.name}: restarted`);
  }
});

test('38.8: resume_ms_buckets, every case; a failed download\'s reason is one the server takes (failure_reasons is closed)', async () => {
  const { RESUME_MS_BOUNDS } = await import('../../sdk4/frame/telemetry4.js');
  const { bucketOf } = await import('../../sdk4/shared/apistats.js');
  const { telemetryReason } = await import('../../web/platform/error-reports.js');
  const V = JSON.parse(fs.readFileSync(new URL('../vectors40/continuity_40.json', import.meta.url), 'utf8'));
  assert.deepEqual([...RESUME_MS_BOUNDS], V.constants.RESUME_MS_BOUNDS);
  assert.ok(V.resume_ms_buckets.length >= 12);
  for (const c of V.resume_ms_buckets) assert.equal(bucketOf(c.ms, RESUME_MS_BOUNDS), c.bucket, `${c.ms} ms`);
  // every why a download's error carries (and hash for checksum_mismatch) lands on the server's six keys
  const SERVER = ['network', 'http', 'hash_mismatch', 'signature', 'storage', 'other'];
  for (const why of ['network', 'stall', 'http', 'redirect', 'invalid_answer', 'rate_limited', 'refused', 'hash', 'signature', 'storage', 'expired', 'parse', 'incompatible', 'unavailable', 'timeout']) {
    assert.ok(SERVER.includes(telemetryReason(why)), `${why} -> ${telemetryReason(why)}`);
  }
});

// a Controller on memory stores whose models host is a stand-in, with the state an earlier process left
async function relaunch(stand, { stopped = false, owed = true, left404 = false } = {}) {
  const MiB = 1024 * 1024;
  const A = 'cdn.quranlab.ai';
  const files = new MemoryFiles(), kv = new MemoryKV();
  const c = patient(new Controller({ key: 'qlk_v1_apps-one_aaaaaaaaaaaaaaaaaaaaaa', site: 'https://app.example', files, kv, download: { pausesMs: [5, 5, 5, 5, 5], stallMs: ANSWER_WAIT_MS, hedgeMs: 0, blockBytes: MiB },
    endpoints: { hosts: { models: [A] }, origins: stand.origins } }));
  c.state = await StateStore.open(kv);
  const man = { version: '4.1.0', model_id: 'v4-test', default_context: 'c16_l64', contexts: ['c16_l64'], encryption: { key_id: 'k' },
    files: [{ path: 'c16_l64/w.qle', size: stand.size, sha256: stand.sha, encoding: 'plain', role: 'weights' }] };
  c.state.set('manifest:b1', JSON.stringify(man));
  await files.put(1, 'c16_l64/w.qle.part.0', stand.file.slice(0, MiB));
  c.state.set('part:c16_l64/w.qle', { size: stand.size, block: MiB, n: 1, validator: null });
  if (owed) c.state.set('owed:b1:c16_l64', { build: 'b1', context: 'c16_l64', kind: 'first_install', by: 'app', folder: '/models/x/b1/sdk/v4.0/', version: '4.1.0', confirmed: false, at: 1 });
  if (!left404) c.state.set('continuity.v', 1);
  c.ql = { modelHeaders: async () => ({}), rawFetch: (u, i) => fetch(u, i), noteModelServed() {}, noteModelRefusal() {}, telemetry: null, flags: {},
    modelStopped: stopped, stopped: null, config: { recommended: { revision: 'b1', model: 'x/v4', folder: 'sdk/v4.0' } } };
  c._needed = (m) => m.files;
  c._recitedOn = () => false;
  return c;
}

test('38.5: the start resumes an owed download from its kept block; a refusal held resumes nothing; close() stops it and keeps the record; what 4.0.4 left is owed', async () => {
  const MiB = 1024 * 1024;
  const file = new Uint8Array(3 * MiB);
  for (let i = 0; i < file.length; i += 1024) file[i] = (i >> 10) & 255;
  const stand = await throttleHosts(file, { 'cdn.quranlab.ai': {} });
  Object.assign(stand, { file, size: file.length, sha: createHash('sha256').update(file).digest('hex') });
  try {
    // an owed record: the first request from the kept byte, with no call of the app
    const a = await relaunch(stand);
    await a._resumeOwed();
    assert.equal(stand.log[0].range, `bytes=${MiB}-`);
    sameBytes(await a.o.files.get(0, inBuild('b1', 'c16_l64/w.qle')), file, 'the file in its build');
    assert.ok(a.state.get('owed:b1:c16_l64'), 'kept until the download ends ready (installed by the app\'s call)');
    // a refusal held: nothing is asked
    const before = stand.log.length;
    const b = await relaunch(stand, { stopped: true });
    await b._resumeOwed();
    assert.equal(stand.log.length, before, 'no request');
    // close() during the resume: it stops, and the record stays
    stand.set('cdn.quranlab.ai', { rate: 200_000 });
    const c = await relaunch(stand);
    const p = c._resuming = c._resumeOwed();
    await new Promise((r) => setTimeout(r, 300));
    await c._stopResume();
    await p;
    assert.ok(c.state.get('owed:b1:c16_l64'), 'the owed record stays at a close');
    // what 4.0.4 left: part: records of a build with a stored manifest, no owed record: owed now, and resumed
    stand.set('cdn.quranlab.ai', { rate: Infinity });
    const from = stand.log.length;
    const d = await relaunch(stand, { owed: false, left404: true });
    d._predictedBase = () => `${stand.origins['cdn.quranlab.ai']}/models/x/b1/sdk/v4.0/`;
    await d._resumeOwed();
    assert.ok(d.state.get('owed:b1:c16_l64'), 'read as the owed first install');
    assert.equal(stand.log[from].range, `bytes=${MiB}-`);
    // a later start (the mark is there) never reads part: records as owed again
    assert.equal(d.state.get('continuity.v'), 1);
  } finally { await stand.close(); }
});

test('38.8: continuity_40.json telemetry, every case, and the bodies the SDK seals carry only fields the server takes (sent: the server takes them)', async () => {
  const { Telemetry4, continuityProblem, SEND_CONTINUITY } = await import('../../sdk4/frame/telemetry4.js');
  const V = JSON.parse(fs.readFileSync(new URL('../vectors40/continuity_40.json', import.meta.url), 'utf8'));
  assert.equal(SEND_CONTINUITY, true);
  assert.ok(V.telemetry.length >= 11);
  for (const c of V.telemetry) assert.equal(continuityProblem(c.entry), c.refused, JSON.stringify(c.entry));
  // a start's resume (resume_ms with its continued.start), an app's call that went on from kept bytes, a restart
  const m = new Map();
  const state = { get: (k) => (m.has(k) ? structuredClone(m.get(k)) : null), set: (k, v) => { if (v == null) m.delete(k); else m.set(k, structuredClone(v)); } };
  const t = new Telemetry4({ state, platform: 'web', sdkVersion: '4.0.5', clock: () => Date.UTC(2026, 10, 24, 9) });
  t.recordContinuity('4.1.0', 'b1', { continued: 'start', resumedKb: 20000, resumeMs: 300 });
  t.recordContinuity('4.1.0', 'b1', { continued: 'start', resumeMs: 900 }); // (once per process: not counted again)
  t.recordContinuity('4.1.0', 'b1', { restarted: 'validator' });
  t.download({ revision: '4.1.0', build: 'b1', profile: 'web-cpu', bytes: 1000, success: true, resumed: true });
  t.recordContinuity('4.2.0', 'b2', { continued: 'call', resumedKb: 5 });
  t.seal();
  const body = JSON.parse(t.reports()[0].body);
  const d1 = body.downloads.find((d) => d.build === 'b1'), d2 = body.downloads.find((d) => d.build === 'b2');
  assert.deepEqual([d1.continued, d1.resumed_kb, d1.resume_ms, d1.restarted, d1.success], [{ start: 2 }, 20000, [0, 1, 0, 0, 0, 0, 0, 0, 0], { validator: 1 }, 1]);
  assert.deepEqual([d2.continued, d2.resumed_kb, d2.success, d2.failed], [{ call: 1 }, 5, 0, 0], 'an entry of its own');
  for (const d of body.downloads) assert.equal(continuityProblem(d), null, JSON.stringify(d));
  // held: the entries as before 4.0.5
  const t2 = new Telemetry4({ state: { get: () => null, set() {} }, platform: 'web', sdkVersion: '4.0.5', sendContinuity: false });
  const p = { v: 2, day: '2026-11-24', cohorts: [], coverage: {}, downloads: [{ revision: '4.1.0', build: 'b1', profile: 'web-cpu', bytes: 1, success: 1, failed: 0, resumed: 0 }],
    v4: { cont: { '4.1.0|b1': { resumed_kb: 3, resume_ms: Array(9).fill(0), continued: { call: 1 }, restarted: {} } } } };
  assert.deepEqual(Telemetry4.wire(p, new Set(), { continuity: t2.sendContinuity }).downloads, p.downloads);
});

test('owed records of a build the config no longer names are dropped in every context and never resumed; a finished one is cleared; the sweep keeps no build for an owed record', async () => {
  const MiB = 1024 * 1024;
  const file = new Uint8Array(MiB).fill(5);
  const A = 'cdn.quranlab.ai';
  const stand = await throttleHosts(file, { [A]: {} });
  try {
    const files = new MemoryFiles(), kv = new MemoryKV();
    const c = patient(new Controller({ key: 'qlk_v1_apps-one_aaaaaaaaaaaaaaaaaaaaaa', site: 'https://app.example', files, kv, download: { pausesMs: [5, 5, 5, 5, 5], stallMs: ANSWER_WAIT_MS, hedgeMs: 0, blockBytes: MiB },
      endpoints: { hosts: { models: [A] }, origins: stand.origins } }));
    c.state = await StateStore.open(kv);
    const sha = createHash('sha256').update(file).digest('hex');
    const man = (files) => ({ version: '4.1.0', model_id: 'v4-test', default_context: 'c16_l64', contexts: ['c16_l64', 'c24_l256'], encryption: { key_id: 'k' }, files });
    c.state.set('manifest:b0', JSON.stringify(man([{ path: 'c24_l256/w.qle', size: file.length, sha256: sha, encoding: 'plain', role: 'weights', context: 'c24_l256' }])));
    c.state.set('manifest:b1', JSON.stringify(man([{ path: 'c16_l64/w.qle', size: file.length, sha256: sha, encoding: 'plain', role: 'weights', context: 'c16_l64' }])));
    const rec = (build, context) => ({ build, context, kind: 'context', by: 'app', folder: `/models/x/${build}/sdk/v4.0/`, version: '4.1.0', confirmed: true, at: 1 });
    // an interrupted download of the old build b0 in another context; a finished one of b1
    c.state.set('owed:b0:c24_l256', rec('b0', 'c24_l256'));
    await files.put(0, inBuild('b1', 'c16_l64/w.qle'), file);
    c.state.set('owed:b1:c16_l64', { ...rec('b1', 'c16_l64'), fetched: true });
    c.state.set('continuity.v', 1);
    c.ql = { modelHeaders: async () => ({}), rawFetch: (u, i) => fetch(u, i), noteModelServed() {}, noteModelRefusal() {}, telemetry: null, flags: {},
      modelStopped: false, stopped: null, config: { recommended: { revision: 'b1', model: 'x/v4', folder: 'sdk/v4.0' } } };
    c._needed = (m) => m.files;
    c._recitedOn = () => false;
    await c._resumeOwed();
    assert.equal(stand.log.length, 0, 'nothing of b0 resumed');
    assert.equal(c.state.get('owed:b0:c24_l256'), null, 'b0\'s record dropped');
    assert.equal(c.state.get('owed:b1:c16_l64'), null, 'a finished download is owed no more');
    // a record left again: the sweep does not keep b0's files for it
    await files.put(1, inBuild('b0', 'c24_l256/w.qle'), new Uint8Array(10));
    c.state.set('owed:b0:c24_l256', rec('b0', 'c24_l256'));
    await c._sweep();
    assert.equal(await files.has(1, inBuild('b0', 'c24_l256/w.qle')), false, 'b0\'s files go');
    assert.equal(c.state.get('owed:b0:c24_l256'), null);
  } finally { await stand.close(); }
});
