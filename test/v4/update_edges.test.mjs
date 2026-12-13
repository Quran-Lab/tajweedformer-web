// The update and the reference pack in their edge cases (4.1.0): the build in use's refresh while a window holds the
// new build's lease, takes that start during a window, late lease answers, a failure of the build in use, fresh
// device forms, trials across tabs, the pack among the store's files, a pack for other tokens, a switch that cannot be
// written, a damaged pack, a context change with the build. Through the real Core against the stand-in API and CDN.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import fs, { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { fakeServer, manifestText40, edSignBytes } from './helpers/fake-api.mjs';
import { MemoryFiles, MemoryKV, buildOf } from '../../sdk4/frame/stores.js';
import { DirPacks } from '../../sdk4/node/files.js';
import { QLC, CoreError } from '../../sdk4/frame/core.js';
import { skip, skipKey, dir, dirB, H, sha40, session, take, failOpen, leasesOf, filesAsked, quiet, prepared, srcOf, updateIssues } from './helpers/update.mjs';

const V = fileURLToPath(new URL('../vectors43/', import.meta.url));
const TABLE = new Uint8Array(readFileSync(join(V, 'table.zfx')));
const sha = (b) => createHash('sha256').update(b).digest('hex');
function packFor(plain) {
  const gz = gzipSync(Buffer.from(plain), { level: 9 });
  const s = sha(plain);
  return { gz: new Uint8Array(gz), record: { riwaya: 'hafs', path: `/reference/hafs/${s}/expected_tj3.zfx.gz`, sha256: s, size: plain.length, gz_sha256: sha(gz), gz_size: gz.length,
    tokens_sha256: Buffer.from(plain.subarray(72, 104)).toString('hex') } };
}
const modelKeys = (srv) => srv.state.requests.filter((r) => r.path === 'POST /v1/model-key').length;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('the reference pack is asked with no header of the SDK (no x-qlab-site, no key, no token): the CDN\'s preflight for /reference/ allows none of them', { skip }, async () => {
  const pk = packFor(TABLE);
  const srv = await fakeServer({ cdnDir: dir, reference: pk });
  const c = await session(srv, { files: new MemoryFiles(), kv: new MemoryKV() });
  await c.openModel();
  await c.referenceFetch();
  assert.equal(srv.state.refHeaders.length, 1);
  const extra = Object.keys(srv.state.refHeaders[0]).filter((k) => !['range', 'if-none-match', 'if-modified-since', 'content-type'].includes(k));
  assert.deepEqual(extra, [], `headers a CORS-strict CDN refuses: ${extra}`);
  await c.close();
});

test('the public pack\'s 200 never lifts a stop the CDN answered', { skip }, async () => {
  const pk = packFor(TABLE);
  const srv = await fakeServer({ cdnDir: dir, reference: pk });
  const c = await session(srv, { files: new MemoryFiles(), kv: new MemoryKV() });
  await c.openModel();
  c.ql.modelRefusal = { from: 'cdn', code: 'invalid_key', status: 403, message: 'stopped', reason: 'key_revoked' };
  await c.referenceFetch();
  assert.ok(c.ql.modelRefusal && c.ql.modelRefusal.from === 'cdn', 'the CDN\'s stop is still in force');
  c.ql.modelRefusal = null;
  await c.close();
});

// timers the test runs by hand (as lease_unavailable.test.mjs): one under 1 s runs at once, a longer one waits to be fired
function handTimers() {
  const list = [];
  return {
    list,
    setTimeout(f, ms) { const t = { f, ms, done: false }; list.push(t); if (ms < 1000) { setTimeout(() => { if (!t.done) { t.done = true; f(); } }, 0); } return t; },
    clearTimeout(t) { if (t) t.done = true; },
    pending: () => list.filter((x) => !x.done && x.ms >= 50_000),
    async next(pass = null) {
      const t = list.filter((x) => !x.done && x.ms >= 50_000).pop();
      if (!t) return null;
      t.done = true;
      if (pass) pass(t.ms);
      await t.f();
      return t.ms;
    },
  };
}

test('a refresh of the build in use that fails while the Core holds the new build\'s lease waits its row (600 to 1,800 s), never again at once: over a simulated hour a handful of requests', { skip }, async () => {
  const clock = { off: 0 };
  const o = { clock: () => Date.now() + clock.off, coreClock: { wall: () => Date.now() + clock.off, boot: () => performance.now() + clock.off } };
  const p = await prepared({ o, srvOpts: { now: () => Math.floor((Date.now() + clock.off) / 1000) } });
  const timers = handTimers();
  const c = await p.page({ timers, random: () => 0.5 });
  c.state.set('update.hold', { build: p.b.build, until: Date.now() + 5 * H }); // (b held off: a opens)
  assert.equal((await c.openModel()).build, p.a.build);
  await c._acceptKept(p.b.build); // the Core holds b's lease (a window whose put-back failed)
  clock.off = 13 * H; // past a's refresh time; the leases (24 h) still valid
  c._leaseGood.clear();
  p.srv.state.leaseUnavailable = 1_000_000;
  // (each attempt of a's lease counted, whether its request goes or a route's hold answers it locally)
  let tries = 0;
  const once = c._leaseOnce.bind(c);
  c._leaseOnce = (src) => { if (src.build === p.a.build) tries++; return once(src); };
  await timers.next((ms) => { clock.off += 0 * ms; });
  await wait(400);
  assert.equal(tries, 1, `one attempt, then it waits (${tries})`);
  let elapsed = 0, fired = 0;
  while (elapsed < 3_600_000 && fired < 20) {
    const ms = await timers.next((x) => { clock.off += x; elapsed += x; });
    if (ms === null) break;
    fired++;
    await wait(50);
  }
  const n = tries;
  c.timers = { setTimeout: () => 0, clearTimeout: () => {} }; // (nothing more armed)
  assert.ok(n >= 2 && n <= 7, `${n} attempts in the simulated hour`);
  assert.ok(c.leaseRow.n >= 1, 'a\'s own row counts them');
  await c.close();
});

test('a floor hit gives the open a lease with its manifest', { skip }, async () => {
  const p = await prepared();
  const c = await p.page();
  c.state.set('update.hold', { build: p.b.build, until: Date.now() + 5 * H });
  await c.openModel();
  c.leaseInfo.man = null; // (as a put-back leaves it)
  const li = await c._lease(c.model.src);
  assert.ok(li.man && li.man.m, 'the manifest is there');
  await c.close();
});

test('after a window puts the build in use\'s lease back, its background refresh is armed again', { skip }, async () => {
  const timers = handTimers();
  const p = await prepared({ downloadB: false });
  const c = await p.page({ timers });
  assert.equal((await c.openModel()).build, p.a.build);
  await quiet(c);
  assert.equal(c._coreBuild, p.a.build, 'a\'s lease is back');
  assert.ok(c._refreshTimer && timers.pending().length >= 1, 'a refresh is armed');
  await c.close();
});

const startTake = (c) => c.start({ context: 'c16_l64', sampleRate: 16000, heads: ['log_probs'] });
async function endTake(c) { const pcm = new Float32Array(16000); for (let i = 0; i < pcm.length; i += 1600) await c.push(pcm.slice(i, i + 1600)); await c.finish(); }
// every lease the Core takes (qlc_lease_accept itself), with whether a take was running
function acceptSpy(c) {
  const calls = [];
  const real = c.core.M._qlc_lease_accept;
  c.core.M._qlc_lease_accept = (...a) => { calls.push({ take: !!c.take }); return real(...a); };
  return calls;
}

test('a take that starts while the window still checks, before its lease request, never waits for that request', { skip }, async () => {
  const p = await prepared({ downloadB: false });
  const c = await p.page();
  let release = null, inGap = false;
  const gate = new Promise((r) => { release = r; });
  const keep = c._keepInUse.bind(c);
  c._keepInUse = async () => { inGap = true; await gate; return keep(); };
  assert.equal((await c.openModel()).build, p.a.build);
  for (let i = 0; i < 1000 && !inGap; i++) await wait(10);
  assert.ok(inGap, 'the window is in its checks');
  let answer = null;
  p.srv.state.hold = new Promise((r) => { answer = r; }); // (the lease route answers when the test says)
  const started = startTake(c);
  await wait(20);
  release();
  const r = await Promise.race([started.then(() => 'started'), wait(5000).then(() => 'waiting')]);
  answer();
  p.srv.state.hold = null;
  await started;
  assert.equal(r, 'started', 'the take started with no wait for the lease request');
  await endTake(c);
  await c.close();
});

test('a lease answer that comes after a take ended the window is kept, never accepted while the take runs, and the next window takes it with no request', { skip }, async () => {
  const p = await prepared({ downloadB: false });
  const c = await p.page();
  let answer = null;
  p.srv.state.hold = new Promise((r) => { answer = r; });
  assert.equal((await c.openModel()).build, p.a.build);
  const accepts = acceptSpy(c);
  for (let i = 0; i < 1500 && leasesOf(p.srv, p.b.build) === 0; i++) await wait(10);
  assert.equal(leasesOf(p.srv, p.b.build), 1, 'the window asked b\'s lease');
  await startTake(c); // the take ends the window
  answer();
  p.srv.state.hold = null;
  await wait(500); // (the answer comes during the take)
  await endTake(c); // the window comes again after it
  await quiet(c);
  assert.equal(leasesOf(p.srv, p.b.build), 1, 'the kept answer was used: no second request');
  assert.ok(!accepts.some((x) => x.take), 'no lease entered the Core while the take ran');
  assert.ok(c._kept.get(p.b.build), 'b\'s lease kept');
  await c.close();
});

test('a window\'s lease never enters the Core once a take started, even when the take starts during the key agreement right before the accept', { skip }, async () => {
  const p = await prepared({ downloadB: false });
  const c = await p.page();
  assert.equal((await c.openModel()).build, p.a.build);
  const accepts = acceptSpy(c);
  let release = null, inAgree = false;
  const gate = new Promise((r) => { release = r; });
  const agree = c.keys.prepareAgree.bind(c.keys);
  c.keys.prepareAgree = async (eph) => { if (leasesOf(p.srv, p.b.build) > 0 && !inAgree) { inAgree = true; await gate; } return agree(eph); };
  for (let i = 0; i < 1500 && !inAgree; i++) await wait(10);
  assert.ok(inAgree, 'the window\'s accept waits for its key agreement');
  const started = startTake(c);
  await wait(20);
  release();
  await started;
  await wait(200);
  assert.ok(!accepts.some((x) => x.take), `no lease entered the Core while the take ran (${JSON.stringify(accepts)})`);
  await endTake(c);
  await c.close();
});

test('a transient failure of the build in use (the engine) is its error to the app, never an untried new build in its place; b is not leased', { skip }, async () => {
  const p = await prepared();
  const c = await p.page();
  c.state.set('update.hold', { build: p.b.build, until: Date.now() + 5 * H });
  failOpen(c, p.a.build, () => new CoreError(QLC.E_ENGINE, 0, 'qlc_model_open'));
  const before = leasesOf(p.srv, p.b.build);
  let code = null, opened = null;
  try { opened = (await c.openModel()).build; } catch (e) { code = e.code; }
  assert.equal(opened, null, `b was not opened in a's place (${opened})`);
  assert.equal(code, 'engine_failed');
  assert.equal(leasesOf(p.srv, p.b.build), before, 'b not leased');
  await c.close();
});

test('a new build downloaded beside the build in use keeps its files when its lease is refused (no new download at the next model())', { skip }, async () => {
  const p = await prepared();
  const c = await p.page();
  c.state.set('update.hold', { build: p.b.build, until: Date.now() + 5 * H });
  c._kept.delete(p.b.build); // (no kept lease of b: its lease is asked)
  failOpen(c, p.a.build, () => new CoreError(QLC.E_MANIFEST, 0, 'qlc_model_open')); // (a's own manifest refused: b the usual way)
  p.srv.state.plan = ['refuse'];
  await c.openModel().catch(() => null);
  assert.ok((await c.o.files.list()).some((x) => buildOf(x.path) === p.b.build && x.form === QLC.FORM_CDN), 'b\'s downloaded files are still there');
  assert.ok(c.state.get(`manifest:${p.b.build}`), 'and its manifest');
  await c.close();
});

test('device forms another page load installed are not fresh: a tag that fails at the next load\'s trial is not now (forms removed), never failed', { skip: skipKey }, async () => {
  const p = await prepared({ key: true }); // (b under another key: its window installs it beside a, on the second page)
  const c = await p.page();
  assert.ok((await c.o.files.list()).some((x) => buildOf(x.path) === p.b.build && x.form === QLC.FORM_DEVICE), 'b installed by an earlier page load');
  failOpen(c, p.b.build, () => new CoreError(QLC.E_FILE, 14, 'qlc_model_open'));
  assert.equal((await c.openModel()).build, p.a.build);
  assert.deepEqual([c.lastTrial.stage, c.lastTrial.fresh, c.lastTrial.expected], ['open', false, 'not_now']);
  assert.equal(c.state.get('update.bad'), null, 'never failed');
  await c.close();
});

// a Web Lock manager for pages that share a store (navigator.locks: one per site's storage)
function fakeLocks() {
  const held = [];
  return {
    held,
    async request(name, opts, cb) { const e = { name, mode: (opts && opts.mode) || 'exclusive' }; held.push(e); try { return await cb(e); } finally { held.splice(held.indexOf(e), 1); } },
    async query() { return { held: held.map((x) => ({ name: x.name, mode: x.mode })), pending: [] }; },
  };
}

test('another tab that starts while this tab\'s trial runs never counts it as a death (the sentinel names its session, whose lock is held)', { skip }, async () => {
  const locks = fakeLocks();
  const p = await prepared({ o: { locks } });
  const one = await p.page();
  let release = null, inOpen = false;
  const gate = new Promise((r) => { release = r; });
  const wf = one._withFiles.bind(one);
  one._withFiles = async (build, fn, w) => { if (build === p.b.build && !(w && w.length) && one.state.get('update.sentinel') && !inOpen) { inOpen = true; await gate; } return wf(build, fn, w); };
  const opening = one.openModel();
  for (let i = 0; i < 1000 && !inOpen; i++) await wait(10);
  assert.ok(inOpen, 'the trial is in its open');
  const two = await p.page(); // another tab starts now
  assert.equal(two.state.get('update.deaths'), null, 'no death counted');
  assert.equal(two.state.get('update.hold'), null, 'no hold');
  release();
  assert.equal((await opening).build, p.b.build, 'the trial passes in its own tab');
  await two.close();
  await one.close();
});

test('a failed build whose files another tab has open keeps them (44.9 item 5)', { skip }, async () => {
  const locks = fakeLocks();
  const p = await prepared({ o: { locks } });
  locks.request(`quranlab-sdk4-build:${p.b.build}`, { mode: 'shared' }, () => new Promise(() => {})); // (another tab holds b)
  const c = await p.page();
  failOpen(c, p.b.build, () => new CoreError(QLC.E_FILE, 14, 'qlc_model_open'));
  assert.equal((await c.openModel()).build, p.a.build);
  assert.equal(c.state.get('update.bad').build, p.b.build, 'failed');
  assert.ok((await c.o.files.list()).some((x) => buildOf(x.path) === p.b.build), 'b\'s files stay while another tab holds them');
  await c.close();
});

test('the stored reference pack is never a 4.0.x file: dropping the 4.0.x files keeps it, and a store with only the pack has no 4.0.x layout', { skip }, async () => {
  const pk = packFor(TABLE);
  const srv = await fakeServer({ cdnDir: dir, reference: pk });
  const files = new MemoryFiles();
  const c = await session(srv, { files, kv: new MemoryKV() });
  await c.openModel();
  await c.referenceFetch();
  await files.put(QLC.FORM_DEVICE, 'layers.zfw', Uint8Array.of(1, 2, 3)); // (a file a 4.0.x SDK stored by path alone)
  await c._dropLegacy();
  const names = (await files.list()).map((x) => x.path);
  assert.ok(names.includes(`reference/hafs/${pk.record.sha256}/expected_tj3.zfx`), 'the pack stays');
  assert.ok(!names.includes('layers.zfw'), 'the 4.0.x file went');
  await c.removeModels();
  await c.close();
  // the KV lost: the next start lays the store out again; the pack alone is no 4.0.x file
  const d = await session(srv, { files, kv: new MemoryKV() });
  assert.ok(!d._legacyPending, 'no 4.0.x files pending a build');
  assert.equal(d.state.get('files.legacy'), null);
  await d.close();
});

test('the config naming a pack for other tokens (a new build\'s) leaves words() on the stored pack with the model\'s tokens', { skip }, async () => {
  const pk = packFor(TABLE);
  const srv = await fakeServer({ cdnDir: dir, reference: pk });
  const c = await session(srv, { files: new MemoryFiles(), kv: new MemoryKV() });
  await c.openModel();
  await c.referenceFetch();
  const other = 'ab'.repeat(32);
  srv.state.reference = { ...pk.record, sha256: other, path: `/reference/hafs/${other}/expected_tj3.zfx.gz`, tokens_sha256: 'cd'.repeat(32) };
  await c.ql.refreshConfig();
  assert.equal(c.ql.config.reference.tokens_sha256, 'cd'.repeat(32), 'the config names the other pack');
  const words = await c.referenceWords({ surah: 1, ayah: 1 });
  assert.equal(JSON.stringify({ surah: 1, ayah: 1, words, crossAyah: await c.referenceCrossAyah({ surah: 1, ayah: 1 }) }) + '\n', readFileSync(join(V, '1_1.json'), 'utf8'));
  assert.deepEqual(await c.referenceFetch(), { stored: true }, 'fetch(): nothing to do for this model');
  await c.close();
});

test('a switch whose record cannot be written is not now with the hold: the next model() opens a with no trial of b', { skip }, async () => {
  const p = await prepared();
  const c = await p.page();
  const wi = c.state.writeIf.bind(c.state);
  c.state.writeIf = (k, v, w) => (k.startsWith('files.current') ? Promise.resolve(false) : wi(k, v, w));
  let trials = 0;
  const tr = c._trial.bind(c);
  c._trial = (...x) => { trials++; return tr(...x); };
  assert.equal((await c.openModel()).build, p.a.build);
  assert.equal(trials, 1);
  assert.equal((c.state.get('update.hold') || {}).build, p.b.build, 'the hold, for b');
  assert.equal((await c.openModel()).build, p.a.build);
  assert.equal((await c.openModel()).build, p.a.build);
  assert.equal(trials, 1, 'held: no trial again');
  await c.close();
});

test('a damaged stored pack is no stored pack: words() drops it and asks for fetch(), which downloads it again; fetch() checks the stored bytes too', { skip }, async () => {
  const pk = packFor(TABLE);
  const srv = await fakeServer({ cdnDir: dir, reference: pk });
  const files = new MemoryFiles();
  const c = await session(srv, { files, kv: new MemoryKV() });
  await c.openModel();
  await c.referenceFetch();
  assert.equal(srv.state.refAsked, 1);
  const name = `reference/hafs/${pk.record.sha256}/expected_tj3.zfx`;
  await files.put(QLC.FORM_PLAIN, name, TABLE.slice(0, TABLE.length - 1000)); // (a write cut short)
  let e = null;
  try { await c.referenceWords({ surah: 1, ayah: 1 }); } catch (x) { e = x; }
  assert.deepEqual([e && e.code, e && e.error_code], ['reference_missing', 'pack_download'], 'the damaged copy is not stored: fetch() once');
  assert.deepEqual(await c.referenceFetch(), { stored: true });
  assert.equal(srv.state.refAsked, 2, 'downloaded again');
  const words = await c.referenceWords({ surah: 1, ayah: 1 });
  assert.equal(JSON.stringify({ surah: 1, ayah: 1, words, crossAyah: await c.referenceCrossAyah({ surah: 1, ayah: 1 }) }) + '\n', readFileSync(join(V, '1_1.json'), 'utf8'));
  const flipped = new Uint8Array(TABLE);
  flipped[flipped.length >> 1] ^= 1;
  await files.put(QLC.FORM_PLAIN, name, flipped);
  assert.deepEqual(await c.referenceFetch(), { stored: true });
  assert.equal(srv.state.refAsked, 3, 'one byte changed: fetch() downloads it again');
  await c.close();
});

test('Node\'s DirPacks.put syncs the pack to the disk before the rename names it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'qlpacks-'));
  const seen = [];
  const fsync = fs.fsyncSync, rename = fs.renameSync;
  fs.fsyncSync = (fd) => { seen.push('fsync'); return fsync(fd); };
  fs.renameSync = (a, b) => { seen.push('rename'); return rename(a, b); };
  const s = 'ab'.repeat(32);
  try { await new DirPacks(root).put('hafs', s, Uint8Array.of(1, 2, 3)); } finally { fs.fsyncSync = fsync; fs.renameSync = rename; }
  assert.equal(seen[0], 'fsync', `the bytes synced first (${seen.join(', ')})`);
  assert.ok(seen.indexOf('rename') > 0);
  assert.deepEqual([...await new DirPacks(root).get('hafs', s)], [1, 2, 3]);
  rmSync(root, { recursive: true, force: true });
});

// a build of the test build's files whose manifest also names a second context, c32_l64, whose files are not on the CDN
function twoContexts() {
  const m = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  m.revision = 'p3a-two-contexts';
  m.contexts = [...m.contexts, 'c32_l64'];
  for (const f of m.files.filter((x) => x.context === 'c16_l64')) {
    // (named after every file of the build: a qle1 file is bound to its index in the manifest's sorted list)
    m.files.push({ ...f, path: f.path.replace('c16_l64/', 'zz_c32_l64/'), context: 'c32_l64', decoded: { ...f.decoded, path: f.decoded.path.replace('c16_l64/', 'zz_c32_l64/') } });
  }
  delete m.signature;
  m.signature = Buffer.from(edSignBytes(manifestText40(m))).toString('base64');
  return { dir, manifestBytes: new TextEncoder().encode(JSON.stringify(m, null, 1)) };
}

test('a config that names a new build and a context the build in use has no files for: a opens in its own context, b is downloaded beside and tried, then taken', { skip }, async () => {
  let context = null;
  const srv = await fakeServer({ cdnDir: dir, builds: [twoContexts()], configPatch: (o) => (context ? { ...o, inference: { context } } : o) });
  const [b, a] = srv.builds; // (a: the build with two contexts, installed in c16_l64; b: the test build, c16_l64 only)
  srv.serve(a.build);
  const files = new MemoryFiles(), kv = new MemoryKV();
  const one = await session(srv, { files, kv });
  assert.equal((await one.openModel()).build, a.build);
  await one.close();
  context = 'c32_l64';
  srv.serve(b.build);
  const two = await session(srv, { files, kv });
  let trials = 0;
  const tr = two._trial.bind(two);
  two._trial = (...x) => { trials++; return tr(...x); };
  const r = await two.openModel();
  assert.equal(r.build, a.build, 'a, the build in use, opens: b is no first install');
  assert.equal(r.defaultContext, 'c16_l64', 'in the context whose files it has');
  assert.ok(await take(two) > 0);
  await quiet(two);
  await two.close();
  const three = await session(srv, { files, kv });
  assert.equal((await three.openModel()).build, b.build, 'b after its trial');
  assert.equal(three.lastTrial && three.lastTrial.expected, 'passed');
  await three.close();
});
