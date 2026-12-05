// The Node path (sdk4/node): a desktop app, no frame. The Client starts a worker_threads Worker that runs the frame's
// Controller with the folder's stores, the install keys sealed under a key of this machine and user, the lease kept
// across runs and the signed engine fetched, verified and kept. Against the fake API and CDN served on a local port
// (test keys only) and the c1 test engine signed with the contract's test key; nothing reaches Quran Lab.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fakeServer, parseCert } from './helpers/fake-api.mjs';
import { ROOT, testBuild } from './helpers/env.mjs';
import { TajweedClient, desktopPlatform, defaultStorage } from '../../sdk4/node/index.js';
import { loadNodeEngine } from '../../sdk4/node/engine.js';
import { NodeLeaseStore } from '../../sdk4/node/store.js';

process.env.QL_NODE_TEST = '1';
const dir = testBuild();
const LATEST = path.join(ROOT, 'dist', 'engine', 'LATEST');
const ENGINE_ID = fs.existsSync(LATEST) ? fs.readFileSync(LATEST, 'utf8').trim() : null;
const ENGINES = path.join(ROOT, 'dist', 'engine');
const skip = !ENGINE_ID ? 'no packaged engine (python scripts/build_web4.py engine --test-key)' : !dir ? 'no protected test build (QL_TEST_BUILD)' : false;
// folders the runs write (the model's ciphertext: about 60 MB each); QL_TMP puts them on another disk
const TMP = process.env.QL_TMP || os.tmpdir();
const made = [];
const folder = () => { const d = fs.mkdtempSync(path.join(TMP, 'qlnode-')); made.push(d); return d; };

let srv = null, API = null, server = null;
// the engine files the test server gave, and a silent API (silent: every API request is read and never answered;
// what came is kept in held, the requests in hung, ended at the end)
let engineHits = 0, silent = false;
const held = [], hung = [];
before(async () => {
  if (skip) return;
  server = createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const m = /^\/4\/engine\/([^/]+)\/([^/]+)$/.exec(u.pathname);
    if (m) {
      engineHits++;
      if (srv.state.offline) { req.socket.destroy(); return; }
      const p = path.join(ENGINES, m[1], m[2]);
      if (!fs.existsSync(p)) { res.writeHead(404); res.end(); return; }
      res.writeHead(200); res.end(fs.readFileSync(p)); return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    if (silent) {
      let body = null;
      try { body = JSON.parse(Buffer.concat(chunks).toString()); } catch (_) { body = null; }
      held.push({ path: u.pathname, reportId: body && body.report_id ? body.report_id : null });
      hung.push(res);
      return;
    }
    let r;
    try { r = await srv.fetch(`${API}${req.url}`, { method: req.method, headers: req.headers, body: chunks.length ? Buffer.concat(chunks).toString() : undefined }); } catch (_) { req.socket.destroy(); return; }
    const h = {};
    r.headers.forEach((v, k) => { h[k] = v; });
    res.writeHead(r.status, h);
    // streamed as it comes; an answer whose stream breaks (srv.state.cut) ends the connection there, after the bytes
    // sent so far (end, not destroy: those reach the client)
    try {
      if (r.body) for await (const c of r.body) { if (!res.write(c)) await new Promise((ok) => res.once('drain', ok)); }
      res.end();
    } catch (_) { req.socket.end(); }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  API = `http://127.0.0.1:${server.address().port}`;
  srv = await fakeServer({ cdnDir: dir, cdnBase: `${API}/models`, engineId: ENGINE_ID, turnstile: 'required' });
});
after(() => { for (const r of hung) { try { r.socket.destroy(); } catch (_) { /* gone */ } } if (server) server.close(); });

const APP = 'org.example.live';
const seams = (machineId = 'machine-A') => ({ apiUrl: API, modelsUrl: `${API}/models`, pins: [srv.trustedKey], engineBase: `${API}/4/engine/`, builtIn: ENGINE_ID, machineId });
// every Client a test made is closed at the end, whatever failed (an open engine thread keeps the process alive)
const clients = [];
after(async () => {
  for (const c of clients) await c.close().catch(() => {});
  for (const d of made) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) { /* a file still held */ } }
});
const create = async (storage, machineId) => { const c = await TajweedClient.create({ key: srv.apiKey, appId: APP, storage, _test: seams(machineId) }); clients.push(c); return c; };
const leaseCalls = () => srv.state.calls.filter((c) => c === 'POST /v1/model-key' || c === 'GET /v1/attest/challenge').length;
const noise = (n) => { const a = new Float32Array(n); let x = 3; for (let i = 0; i < n; i++) { x = (x * 1103515245 + 12345) >>> 0; a[i] = ((x / 2 ** 32) - 0.5) * 0.05; } return a; };

test('create: a desktop key and its app id are needed; the default folder is the OS cache folder', async () => {
  await assert.rejects(TajweedClient.create({ key: 'qlk_v1_abc' }), (e) => e.code === 'invalid_argument' && /appId/.test(e.message));
  await assert.rejects(TajweedClient.create({ key: 'nope', appId: APP }), (e) => e.code === 'invalid_argument');
  // no analytics option in 4.0 (ANALYTICS_40 22.2): refused, naming it and the migration guide
  await assert.rejects(TajweedClient.create({ key: 'qlk_v1_abc', appId: APP, analytics: 'off' }), (e) => e.code === 'invalid_argument' && /analytics option was removed/.test(e.message) && /migrating-to-4\.md/.test(e.message));
  // no audience option in 4.0 (ONE_SHEET_40 26.1): refused the same way
  await assert.rejects(TajweedClient.create({ key: 'qlk_v1_abc', appId: APP, audience: 'general' }), (e) => e.code === 'invalid_argument' && /audience option was removed/.test(e.message) && /migrating-to-4\.md/.test(e.message));
  assert.equal(desktopPlatform('win32'), 'windows');
  assert.equal(desktopPlatform('darwin'), 'macos');
  assert.equal(desktopPlatform('linux'), 'linux');
  assert.equal(defaultStorage('a.b', { platform: 'linux', env: {}, home: '/home/u' }), path.join('/home/u', '.cache', 'quranlab', 'tajweedformer', 'a.b'));
  assert.equal(defaultStorage('a.b', { platform: 'win32', env: { LOCALAPPDATA: 'C:\\L' }, home: 'C:\\U' }), path.join('C:\\L', 'quranlab', 'tajweedformer', 'a.b'));
});

test('a run: attest as a desktop app, lease (no site, no Turnstile), install into the folder, open, a take in the engine thread', { skip }, async () => {
  const storage = folder();
  const c = await create(storage);
  const model = await c.model();
  assert.equal(model.build, srv.build);
  assert.equal(model.tokens.count, 38);
  const s = model.session({ heads: ['log_probs', 'conf'] });
  const pcm = noise(16000 * 2);
  for (let i = 0; i < pcm.length; i += 1600) s.push(pcm.subarray(i, i + 1600));
  let n = 0;
  const reader = (async () => { for await (const _ of s.chunks) n++; })();
  const heads = await s.finish();
  await reader;
  assert.ok(n >= 6, `chunks ${n}`);
  assert.ok(heads.get('log_probs').frames > 0);
  const d = await c.diagnose();
  assert.equal(d.sdk.runtime, 'node');
  // 28.7: the servers in use, the engine's host among them (the test's stand-in for each role)
  assert.equal(d.endpoints.api, new URL(API).host);
  assert.equal(d.endpoints.webFrame, new URL(API).host);
  assert.equal(d.endpoints.lastFailover, null);
  await c.close();
  // what the server saw: a desktop attest and lease, no site header, no Turnstile token, a lease with no web flag
  const att = srv.state.requests.find((r) => r.path === 'POST /v1/attest' && r.body && r.body.install_key);
  assert.equal(att.body.platform, desktopPlatform());
  assert.equal(att.body.bundle_id, APP);
  assert.ok(srv.state.requests.every((r) => !r.headers['x-qlab-site']), 'no x-qlab-site');
  const lease = srv.state.requests.find((r) => r.path === 'POST /v1/model-key');
  assert.equal(lease.body.platform, desktopPlatform());
  assert.equal(lease.body.turnstile, undefined);
  assert.equal(parseCert(lease.body.install_cert).app, APP);
  // the folder: the device forms, the sealed keys (mode 0600 where the system has modes), never a private key in clear
  const keysBin = fs.readFileSync(path.join(storage, 'keys.bin'));
  const PKCS8_P256 = Buffer.from('308187020100301306072a8648ce3d020106082a8648ce3d030107', 'hex');
  assert.equal(keysBin.indexOf(PKCS8_P256), -1);
  assert.equal(keysBin.indexOf(Buffer.from(PKCS8_P256.toString('base64').slice(0, 24))), -1);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(storage, 'keys.bin')).mode & 0o777, 0o600);
  const files = fs.readdirSync(path.join(storage, 'files'));
  assert.ok(files.some((f) => f.startsWith('2_')), 'device forms');
  for (const f of files.filter((x) => x.startsWith('2_'))) assert.deepEqual([...fs.readFileSync(path.join(storage, 'files', f)).subarray(0, 4)], [0x89, 0x51, 0x4c, 0x45]);
  // 4.1.0: every model file under its build (<form>_<build>/<decoded path>, the name encoded)
  assert.ok(files.every((f) => decodeURIComponent(f).startsWith(`${f[0]}_${srv.build}/`)), files.join(' '));
  assert.ok(fs.existsSync(path.join(storage, 'engine', ENGINE_ID, 'index.json')), 'the verified engine kept');
});

test('the next run: the kept lease (no lease request), and with no network at all the kept engine and lease open the model', { skip }, async () => {
  const storage = folder();
  const a = await create(storage);
  await a.model();
  await a.close();
  const leases = srv.state.leases, calls = leaseCalls();
  const b = await create(storage);
  const mb = await b.model();
  assert.equal(srv.state.leases, leases, 'no new lease');
  assert.equal(leaseCalls(), calls, 'no challenge or lease request');
  assert.equal((await b.diagnose()).lease.kept, 'restored');
  await b.close();
  srv.state.offline = true;
  try {
    const c = await create(storage);
    const mc = await c.model();
    assert.equal(mc.build, mb.build);
    // listen({ from }) as examples/node.mjs uses it
    const s = await mc.listen({ from: noise(16000 * 2), sampleRate: 16000, pace: 'fast' });
    let n = 0;
    for await (const _ of s.chunks) n++;
    await s.finish();
    assert.ok(n >= 6, `chunks ${n}`);
    await c.close();
  } finally { srv.state.offline = false; }
});

test('keys sealed for another machine or user do not open: a new install (new keys, a new lease), never a crash', { skip }, async () => {
  const storage = folder();
  const a = await create(storage, 'machine-A');
  await a.model();
  await a.close();
  const keysA = srv.state.requests.filter((r) => r.path === 'POST /v1/model-key').map((r) => r.body.install_key).at(-1);
  const leases = srv.state.leases;
  const b = await create(storage, 'machine-B');
  await b.model();
  assert.equal(srv.state.leases, leases + 1);
  const keysB = srv.state.requests.filter((r) => r.path === 'POST /v1/model-key').map((r) => r.body.install_key).at(-1);
  assert.notEqual(keysB, keysA);
  await b.close();
  // the store itself: another machine id is 'machine'
  const s = new NodeLeaseStore(storage, { key: srv.apiKey, appId: APP, read: () => ({ id: 'machine-C', byCommand: false }) });
  assert.equal((await s.load()).why, 'machine');
});

test('the engine: a kept file that is not the signed bytes is fetched again; offline with no good copy nothing runs', { skip }, async () => {
  const storage = folder();
  const a = await create(storage);
  await a.close();
  const wasmFile = path.join(storage, 'engine', ENGINE_ID, 'qlcore.wasm');
  const b = fs.readFileSync(wasmFile); b[200] ^= 1; fs.writeFileSync(wasmFile, b);
  srv.state.offline = true;
  try {
    await assert.rejects(create(storage), (e) => ['signature_invalid', 'download_failed', 'runtime_unsupported'].includes(e.code));
  } finally { srv.state.offline = false; }
  const c = await create(storage);
  await c.close();
  assert.ok(!fs.readFileSync(wasmFile).equals(b), 'the good bytes were fetched again and kept');
  // an index signed with a key that is not pinned is refused
  await assert.rejects(loadNodeEngine({ dir: folder(), config: null, pinned: ['00'.repeat(32)], base: `${API}/4/engine/`, builtIn: ENGINE_ID }),
    (e) => e.code === 'signature_invalid' && e.failures[0].cause === 'signature');
});

test('16.7 (4.0.2): the Node path asks each model file once, whole; a cut in the largest file resumes once, from the cut, with If-Range', { skip }, async () => {
  const at = 5 * 4 * 1024 * 1024 + 777;
  const from = srv.state.requests.length;
  srv.state.ranges = true; // the CDN as it answers: ETag, Accept-Ranges, 206 for an open-ended Range
  srv.state.cut = { file: 'c16_l64/layers.zfw.qle', at };
  try {
    const c = await create(folder());
    assert.equal((await c.model()).build, srv.build);
    await c.close();
  } finally { srv.state.ranges = false; srv.state.cut = null; }
  const asked = srv.state.requests.slice(from).filter((r) => r.path.startsWith('GET /models/'));
  assert.equal(asked.length, 10, 'the 8 files and the manifest, and one resume');
  const ranged = asked.filter((r) => r.headers.range);
  assert.equal(ranged.length, 1);
  assert.ok(ranged[0].path.endsWith('/c16_l64/layers.zfw.qle'));
  assert.equal(ranged[0].headers.range, `bytes=${at}-`);
  assert.match(String(ranged[0].headers['if-range']), /^"[0-9a-f]{32}"$/, 'If-Range: the ETag of the answer that started it');
});

test('one Client per folder in a process; another folder is another Client', { skip }, async () => {
  const storage = folder();
  const a = await create(storage);
  await assert.rejects(create(storage), (e) => e.code === 'client_exists');
  await a.close();
  const b = await create(storage);
  await b.close();
});

// ported from the 3.x test/api_listen.test.mjs (the 3.x Client in Node): the Node path has no microphone of the SDK's
test('in Node there is no microphone: listen() without `from` is microphone_unavailable, listen({ from }) works', { skip }, async () => {
  const c = await create(folder());
  const model = await c.model();
  await assert.rejects(model.listen(), (e) => e && e.name === 'TajweedError' && e.code === 'microphone_unavailable');
  const s = await model.listen({ from: noise(16000 * 2), pace: 'fast' });
  let n = 0;
  for await (const _ of s.chunks) n++;
  const heads = await s.finish();
  assert.ok(n >= 6, `chunks ${n}`);
  assert.ok(heads.get('log_probs').frames > 0);
  await c.close();
});

// 28.6: Node takes the engine files from the web_frame hosts by 28.3: the first host down (a 503, then no answer), the
// next answers; a host whose bytes are not the signed file is unreachable too; diagnose's endpoints name the engine's P
test('the engine from the web_frame hosts in order: a host that is down or serves other bytes is passed, the next serves it', { skip: ENGINE_ID ? false : 'no packaged engine' }, async () => {
  const { Endpoints } = await import('../../sdk4/shared/endpoints.js');
  const { signerPub } = await import('./helpers/fake-api.mjs');
  const pinned = [Buffer.from(signerPub()).toString('hex')];
  const read = (name) => new Uint8Array(fs.readFileSync(path.join(ENGINES, ENGINE_ID, name)));
  for (const first of ['503', 'none', 'bytes']) {
    const asked = [];
    const fetch = async (url) => {
      const u = new URL(url), name = u.pathname.split('/').pop();
      asked.push(`${u.host}/${name}`);
      if (u.host === 'w1.test') {
        if (first === '503') return new Response('{"error":"service_unavailable"}', { status: 503 });
        if (first === 'none') throw new TypeError('fetch failed');
        // the index as served, the engine files with one byte changed
        const b = read(name);
        if (name !== 'index.json') b[100] ^= 1;
        return new Response(b, { status: 200 });
      }
      return new Response(read(name), { status: 200 });
    };
    const ep = new Endpoints({ hosts: { web_frame: ['w1.test', 'w2.test'] }, origins: { 'w1.test': 'https://w1.test', 'w2.test': 'https://w2.test' }, headMs: 2000 });
    const eng = await loadNodeEngine({ dir: folder(), config: null, pinned, endpoints: ep, builtIn: ENGINE_ID, fetch });
    assert.equal(eng.id, ENGINE_ID, first);
    assert.equal(ep.roles.web_frame.p, 'w2.test', `${first}: the second host is P`);
    assert.equal(ep.lastFailover.role, 'web_frame', first);
    assert.equal(ep.lastFailover.to, 'w2.test', first);
    assert.ok(asked.some((x) => x.startsWith('w2.test/')), first);
    if (first !== 'bytes') assert.equal(asked.filter((x) => x.startsWith('w1.test/')).length, 1, `${first}: P moved after the first file`);
  }
});

// 15.3 (E7c, P3): a key refused or stopped at the start gets no engine. create() keeps 4.0.0's contract (it resolves);
// model() and prefetch() reject with the refusal at once
test('a key stopped at the start: create resolves as in 4.0.0, no engine file is fetched, model() and prefetch() say invalid_key at once', { skip }, async () => {
  const storage = folder(); // nothing kept: before 4.0.1's fix the engine came first, from the web_frame hosts
  const hits = engineHits;
  srv.state.stopAll = 'key_revoked';
  try {
    const c = await create(storage);
    const t0 = Date.now();
    await assert.rejects(c.model(), (e) => e.code === 'invalid_key');
    assert.ok(Date.now() - t0 < 1000, `model() took ${Date.now() - t0} ms`);
    await assert.rejects(c.prefetch(), (e) => e.code === 'invalid_key');
    const d = await c.diagnose();
    assert.equal(d.key.accepted, false);
    assert.equal(d.lastError, 'invalid_key');
    assert.equal(d.model, null);
    assert.deepEqual((await c.storage()).models, []);
    await c.background();
    assert.equal(engineHits, hits, 'no engine file asked for a refused key');
    await c.close();
  } finally { srv.state.stopAll = null; }
  // the key accepted again: the next run starts as usual
  const c = await create(storage);
  assert.ok(engineHits > hits);
  const m = await c.model();
  assert.equal(m.build, srv.build);
  await c.close();
});

// the close's last send is bounded: an app's exit never waits for a silent API (28.3: 10 s for each silent host); what
// the close could not send stays queued in the folder and goes at the next run
test('close with the API silent ends within seconds, and the report it could not send goes at the next run', { skip }, async () => {
  const storage = folder();
  const a = await create(storage);
  const m = await a.model();
  const s = m.session({});
  const pcm = noise(16000);
  for (let i = 0; i < pcm.length; i += 1600) s.push(pcm.subarray(i, i + 1600));
  await s.finish();
  const from = held.length;
  silent = true;
  let ms;
  try {
    const t0 = Date.now();
    await a.close();
    ms = Date.now() - t0;
  } finally { silent = false; }
  assert.ok(ms < 6000, `the close took ${ms} ms`);
  const ids = held.slice(from).filter((h) => h.path === '/v1/events' && h.reportId).map((h) => h.reportId);
  assert.ok(ids.length >= 1, 'the close tried to send the day');
  assert.ok(!srv.state.events.some((e) => e && ids.includes(e.report_id)), 'nothing of it arrived');
  const b = await create(storage);
  for (let i = 0; i < 200 && !srv.state.events.some((e) => e && ids.includes(e.report_id)); i++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(srv.state.events.some((e) => e && ids.includes(e.report_id)), 'the next run sent the report the close could not');
  await b.close();
});

// contract section 43 in Node: model.reference.fetch() puts the public pack at <storage>/reference/<riwaya>/<sha256>/,
// words(), crossAyah() and names() read it, removeModels() leaves it and a second fetch() asks nothing
test('section 43 in Node: the reference pack fetched once into <storage>/reference/hafs/<sha256>/, words() and crossAyah() the vectors\' records, kept by removeModels()', { skip }, async () => {
  const { createHash } = await import('node:crypto');
  const { gzipSync } = await import('node:zlib');
  const V = new URL('../vectors43/', import.meta.url);
  const table = fs.readFileSync(new URL('table.zfx', V));
  const gz = gzipSync(table, { level: 9 });
  const sha = (b) => createHash('sha256').update(b).digest('hex');
  const record = { riwaya: 'hafs', path: `/reference/hafs/${sha(table)}/expected_tj3.zfx.gz`, sha256: sha(table), size: table.length, gz_sha256: sha(gz), gz_size: gz.length, tokens_sha256: table.subarray(72, 104).toString('hex') };
  srv.state.referencePack = { record, gz: new Uint8Array(gz) };
  try {
    const storage = folder();
    const c = await create(storage);
    const model = await c.model();
    assert.ok(model.reference);
    assert.equal(model.reference.isDownloaded, false);
    await assert.rejects(model.reference.words(1, 1), (e) => e.name === 'TajweedError' && e.code === 'reference_missing' && e.errorCause && e.errorCause.errorCode === 'pack_download');
    await assert.rejects(model.reference.words(2, 287), (e) => e.code === 'invalid_argument');
    await model.reference.fetch();
    assert.equal(model.reference.isDownloaded, true);
    assert.ok(fs.existsSync(path.join(storage, 'reference', 'hafs', record.sha256, 'expected_tj3.zfx')), 'the pack at its place');
    const words = await model.reference.words(1, 1);
    const crossAyah = await model.reference.crossAyah(1, 1);
    assert.equal(JSON.stringify({ surah: 1, ayah: 1, words, crossAyah }) + '\n', fs.readFileSync(new URL('1_1.json', V), 'utf8'));
    assert.ok(Array.isArray(await model.reference.names()));
    const asked = srv.state.refAsked;
    await c.removeModels();
    assert.ok(fs.existsSync(path.join(storage, 'reference', 'hafs', record.sha256, 'expected_tj3.zfx')), 'removeModels() leaves the pack');
    const again = await c.model();
    await again.reference.fetch();
    assert.equal(srv.state.refAsked, asked, 'a second fetch() makes no request');
  } finally { srv.state.referencePack = null; }
});
