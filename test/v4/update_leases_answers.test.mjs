// The update's leases and the pack's answers (4.1.0): the rescue's bound and row, the lease the Core holds for another
// build, flushes that never end, packs gone from the store or in memory, answers with no declared length, holds a
// window draws, attempts of two builds at once, app calls during a window. Through the real Core against the
// stand-in API and CDN.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { fakeServer } from './helpers/fake-api.mjs';
import { MemoryFiles, MemoryKV, buildOf } from '../../sdk4/frame/stores.js';
import { QLC, CoreError } from '../../sdk4/frame/core.js';
import { skip, skipKey, dir, dirB, session, prepared, failOpen, quiet, leasesOf, sha40, H } from './helpers/update.mjs';

const V = fileURLToPath(new URL('../vectors43/', import.meta.url));
const TABLE = new Uint8Array(readFileSync(join(V, 'table.zfx')));
const sha = (b) => createHash('sha256').update(b).digest('hex');
function packFor(plain) {
  const gz = gzipSync(Buffer.from(plain), { level: 9 });
  const s = sha(plain);
  return { gz: new Uint8Array(gz), record: { riwaya: 'hafs', path: `/reference/hafs/${s}/expected_tj3.zfx.gz`, sha256: s, size: plain.length, gz_sha256: sha(gz), gz_size: gz.length,
    tokens_sha256: Buffer.from(plain.subarray(72, 104)).toString('hex') } };
}
const packName = (s) => `reference/hafs/${s}/expected_tj3.zfx`;
const vec11 = () => readFileSync(join(V, '1_1.json'), 'utf8');
const record11 = async (c) => JSON.stringify({ surah: 1, ayah: 1, words: await c.referenceWords({ surah: 1, ayah: 1 }), crossAyah: await c.referenceCrossAyah({ surah: 1, ayah: 1 }) }) + '\n';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const startTake = (c, sampleRate = 16000) => c.start({ context: 'c16_l64', sampleRate, heads: ['log_probs'] });
async function endTake(c, rate = 16000) { const pcm = new Float32Array(rate); for (let i = 0; i < pcm.length; i += rate / 10) await c.push(pcm.slice(i, i + rate / 10)); await c.finish(); }
// a page's clock that tests move (the device's, the Core's and the stand-in's)
function clocked() {
  const clock = { off: 0 };
  const o = { clock: () => Date.now() + clock.off, coreClock: { wall: () => Date.now() + clock.off, boot: () => performance.now() + clock.off } };
  return { clock, o, srvOpts: { now: () => Math.floor((Date.now() + clock.off) / 1000) } };
}

test('a pack whose record stays but whose file the store no longer has is not stored: the record goes, isDownloaded is false, and fetch() gets it again', { skip }, async () => {
  const pk = packFor(TABLE);
  const srv = await fakeServer({ cdnDir: dir, reference: pk });
  const files = new MemoryFiles();
  const c = await session(srv, { files, kv: new MemoryKV() });
  await c.openModel();
  await c.referenceFetch();
  files.remove(QLC.FORM_PLAIN, packName(pk.record.sha256)); // (the store answers, and has no such file)
  const e = await c.referenceWords({ surah: 1, ayah: 1 }).then(() => null, (x) => x);
  assert.deepEqual([e && e.code, e && e.error_code, e && e.why], ['reference_missing', 'pack_download', 'missing']);
  assert.equal(c._storedPack(pk.record.sha256), null, 'its record goes');
  assert.equal((await c.referenceState()).downloaded, false, 'isDownloaded agrees');
  assert.deepEqual(await c.referenceFetch(), { stored: true });
  assert.equal(srv.state.refAsked, 2, 'fetched again');
  assert.equal(await record11(c), vec11());
  // the config naming another build's pack: the model's own pack gone from the store is incompatible, never stored
  files.remove(QLC.FORM_PLAIN, packName(pk.record.sha256));
  const other = 'ab'.repeat(32);
  srv.state.reference = { ...pk.record, sha256: other, path: `/reference/hafs/${other}/expected_tj3.zfx.gz`, tokens_sha256: 'cd'.repeat(32) };
  await c.ql.refreshConfig();
  c._closeRef();
  const f = await c.referenceFetch().then(() => null, (x) => x);
  assert.deepEqual([f && f.error_code, f && f.why], ['pack_mismatch', 'incompatible']);
  assert.equal((await c.referenceState()).downloaded, false);
  await c.close();
});

test('after the page load\'s files fall back to memory (opfs_put failing, iOS Safari), fetch() stores the pack in memory and words() reads it; the record names this load, so the next load fetches again', { skip }, async () => {
  const pk = packFor(TABLE);
  const srv = await fakeServer({ cdnDir: dir, reference: pk });
  const files = new MemoryFiles();
  files.kind = 'opfs'; // (the persistent store, as OPFS is)
  const kv = new MemoryKV();
  const c = await session(srv, { files, kv });
  await c.openModel();
  const failed = Object.assign(new Error('UnknownError'), { name: 'UnknownError', qlReport: { stage: 'storage', reason: 'write', error_code: 'opfs_put' } });
  assert.equal(c._toMemory(failed), true);
  const put = files.put.bind(files);
  files.put = () => Promise.reject(failed); // (the persistent store refuses every write from now)
  assert.deepEqual(await c.referenceFetch(), { stored: true });
  assert.equal(await record11(c), vec11(), 'read from memory');
  assert.equal((await c.referenceState()).downloaded, true);
  await c.close();
  files.put = put;
  const d = await session(srv, { files, kv });
  await d.openModel();
  assert.equal((await d.referenceState()).downloaded, false, 'the next load: not stored (it was in memory)');
  assert.deepEqual(await d.referenceFetch(), { stored: true });
  assert.equal(srv.state.refAsked, 2);
  await d.close();
});

test('a 200 for the pack with no Content-Length that is short or too long ends the call: pack_download (download, http), never resumed from, never a hash', { skip }, async () => {
  const pk = packFor(TABLE);
  const srv = await fakeServer({ cdnDir: dir, reference: pk });
  const c = await session(srv, { files: new MemoryFiles(), kv: new MemoryKV(), o: { download: { pausesMs: [0, 0, 0, 0, 0] } } });
  await c.openModel();
  for (const kind of ['short', 'long']) {
    srv.state.refAsked = 0;
    srv.state.refChunked = kind;
    const e = await c.referenceFetch().then(() => null, (x) => x);
    assert.deepEqual([e && e.code, e && e.error_code, e && e.why, e && e.http_status], ['reference_missing', 'pack_download', 'http', 200], kind);
    assert.equal(srv.state.refAsked, 1, `${kind}: never resumed from`);
  }
  srv.state.refChunked = null;
  assert.deepEqual(await c.referenceFetch(), { stored: true });
  assert.equal(await record11(c), vec11());
  await c.close();
});

test('a window whose own install fails QLC_E_LEASE after the new build\'s lease was taken is not now with the hold (decided before the put-back)', { skip }, async () => {
  const p = await prepared({ downloadB: false });
  const c = await p.page();
  const install = c.core.install.bind(c.core);
  c.core.install = (m, path) => { if (sha40(m) === p.b.build) throw new CoreError(QLC.E_LEASE, 0, 'qlc_install'); return install(m, path); };
  assert.equal((await c.openModel()).build, p.a.build);
  await quiet(c);
  assert.equal(c.lastTrial && c.lastTrial.stage, 'install');
  assert.equal(c.lastTrial.expected, 'not_now');
  assert.equal((c.state.get('update.hold') || {}).build, p.b.build, 'the hold, for b');
  await c.close();
});

test('a verified stop the rescue\'s lease meets is the app\'s invalid_key, not the build in use\'s error', { skip }, async () => {
  const { clock, o, srvOpts } = clocked();
  const p = await prepared({ o, srvOpts });
  clock.off = 25 * H;
  p.srv.state.unleased = [p.a.build];
  const c = await p.page();
  const rescue = c._rescue.bind(c);
  c._rescue = (...x) => { p.srv.state.stop = 'key_revoked'; return rescue(...x); }; // (b's lease route answers a signed stop)
  const e = await c.openModel().then(() => null, (x) => x);
  assert.equal(e && e.code, 'invalid_key', 'the stop');
  await c.close();
});

test('an attempt the rescue joins, whose answer a window\'s end kept and did not accept, goes on to the trial: its kept lease is valid', { skip }, async () => {
  const { clock, o, srvOpts } = clocked();
  // the joined attempt: an earlier window's lease of b in flight, ended by a take, its answer kept late
  const q = await prepared({ o, srvOpts });
  clock.off = 25 * H;
  q.srv.state.unleased = [q.a.build];
  const d = await q.page();
  let answer = null, joined = null;
  const rescue = d._rescue.bind(d);
  d._rescue = (...x) => {
    // (a window's lease of b in flight as the rescue starts, the window ended by a take: the rescue joins it)
    q.srv.state.hold = new Promise((r) => { answer = r; });
    const win = { build: q.b.build, cancel: { on: true, hooks: new Set() }, accepted: false, why: 'take' };
    joined = d._lease({ ...d._storedSource(q.b.build), window: win }).catch(() => null);
    setTimeout(() => { answer(); q.srv.state.hold = null; }, 300);
    return rescue(...x);
  };
  const r = await d.openModel();
  await joined;
  assert.equal(r.build, q.b.build, 'the kept answer leased b, and its trial passed');
  await d.close();
});

// a window of b gated in its install (b's lease in the Core): `open()` lets it go on, as does the window's end
async function gatedWindow(p, c) {
  let open = null, inInstall = false;
  const gate = new Promise((r) => { open = r; });
  const ti = c._trialInstall.bind(c);
  c._trialInstall = async (...x) => {
    const win = x[3];
    if (win) { inInstall = true; await Promise.race([gate, new Promise((r) => { if (win.cancel.on) r(); else win.cancel.hooks.add(r); })]); }
    return ti(...x);
  };
  assert.equal((await c.openModel()).build, p.a.build);
  for (let i = 0; i < 1500 && !inInstall; i++) await wait(10);
  assert.ok(inInstall, 'the window is in its install');
  assert.equal(c._coreBuild, p.b.build, 'b\'s lease in the Core');
  return () => open();
}

test('prefetch() with a model open ends no window: the window goes on to its install, and no hold', { skip: skipKey }, async () => {
  const p = await prepared({ downloadB: false, key: true });
  const c = await p.page();
  const open = await gatedWindow(p, c);
  const pf = c._prefetch.bind(c);
  c._prefetch = async (...x) => { open(); await wait(500); return pf(...x); }; // (the window goes on while prefetch() runs)
  await c.prefetch();
  await quiet(c);
  assert.equal(c.state.get('update.hold'), null, 'no hold');
  const man = JSON.parse(readFileSync(join(dirB, 'manifest.json'), 'utf8'));
  assert.ok(await c._fs(p.b.build).has(QLC.FORM_DEVICE, man.files.find((x) => x.role === 'tokens').decoded.path), 'the window installed b');
  await c.close();
});

test('warm() is an app call: a window running ends first (the build in use\'s lease back), then the model reopens; no hold', { skip: skipKey }, async () => {
  const p = await prepared({ downloadB: false, key: true });
  const c = await p.page();
  const open = await gatedWindow(p, c);
  const warmed = c.warm({ context: 'c16_l64', sampleRate: 48000 });
  const r = await Promise.race([warmed.then(() => 'warm'), wait(5000).then(() => 'waiting')]);
  open();
  await warmed.catch(() => {});
  assert.equal(r, 'warm', 'the warm never waits for the window');
  assert.equal(c._coreBuild, p.a.build, 'a\'s lease in the Core');
  assert.equal(c.state.get('update.hold'), null, 'no hold');
  await c.close();
});

test('a window the app\'s open ends after the new build\'s lease draws no hold (44.7 item 1, as a take)', { skip: skipKey }, async () => {
  const p = await prepared({ downloadB: false, key: true });
  const c = await p.page();
  const open = await gatedWindow(p, c);
  await c.openModel(); // (it ends the window: b's trial is not now)
  open();
  assert.equal(c.state.get('update.hold'), null, 'no hold');
  await c.close();
});

test('with IndexedDB stand-in writes that never end (the real StateStore, its queue held), a take that starts during a window\'s install starts at once', { skip: skipKey }, async () => {
  const p = await prepared({ downloadB: false, key: true });
  const c = await p.page({ leaseSaveWaitMs: 300 });
  const open = await gatedWindow(p, c);
  // every write of the store from now never ends, until the test lets them (iOS's IndexedDB)
  const held = [];
  const write = p.kv.write.bind(p.kv), writeIf = p.kv.writeIf.bind(p.kv);
  p.kv.write = (e) => new Promise((r) => { held.push(() => r(write(e))); });
  p.kv.writeIf = (...a) => new Promise((r) => { held.push(() => r(writeIf(...a))); });
  c.state.set('test.dirty', 1); c.state.flush(); // (the queue held from here)
  open(); // the window goes on: its next install waits on a flush
  await wait(200);
  const started = startTake(c);
  const r = await Promise.race([started.then(() => 'started'), wait(5000).then(() => 'waiting')]);
  p.kv.write = write; p.kv.writeIf = writeIf;
  for (const f of held.splice(0)) f();
  await started;
  assert.equal(r, 'started', 'the take never waits on the window\'s flushes');
  await endTake(c);
  await c.close();
});

test('a window\'s lease of the new build never waits on the build in use\'s refresh in flight, whose answer waits for no window still asking its own lease', { skip }, async () => {
  const p = await prepared({ downloadB: false });
  const c = await p.page();
  let release = null, inChecks = false;
  const gate = new Promise((r) => { release = r; });
  const keep = c._keepInUse.bind(c);
  c._keepInUse = async () => { inChecks = true; await gate; return keep(); };
  assert.equal((await c.openModel()).build, p.a.build);
  for (let i = 0; i < 1500 && !inChecks; i++) await wait(10);
  assert.ok(inChecks, 'the window is in its checks');
  c._leaseGood.clear(); c.state.set('lease.good', null); // (no floor: the refresh asks the server)
  const refresh = c._lease(c._inUse()).then(() => 'taken', () => 'failed'); // (the build in use's refresh, in flight)
  await wait(300);
  release();
  const r = await Promise.race([quiet(c).then(() => 'quiet'), wait(5000).then(() => 'stuck')]);
  assert.equal(r, 'quiet', 'the window ended on its own');
  assert.ok(leasesOf(p.srv, p.b.build) >= 1, 'b leased by the window');
  assert.equal(await refresh, 'taken');
  await c.close();
});

test('while the Core holds the new build\'s lease (a rescue whose trial did not pass), an open of the build in use past its own exp has the 10 s bound; and a reload knows whose lease the Core holds', { skip }, async () => {
  const { clock, o, srvOpts } = clocked();
  const p = await prepared({ o: { ...o, attemptWaitMs: 300 }, srvOpts });
  clock.off = 25 * H;
  p.srv.state.unleased = [p.a.build];
  const c = await p.page();
  failOpen(c, p.b.build, () => new CoreError(QLC.E_NOMEM, 0, 'qlc_model_open'));
  const e = await c.openModel().then(() => null, (x) => x);
  assert.equal(e && e.code, 'model_unavailable', 'a\'s error: b\'s trial did not pass');
  assert.equal(c._coreBuild, p.b.build, 'the Core holds b\'s lease (nothing of a to put back)');
  // a's lease requests now never answer: the next model() is a's error within the bound, never a wait without end
  let free = null;
  p.srv.state.hold = new Promise((r) => { free = r; });
  clock.off += 2 * 60_000; // (past the 60 s of the last attempt)
  const again = c.openModel().then(() => 'opened', (x) => x.code);
  const r = await Promise.race([again, wait(5000).then(() => 'waiting')]);
  free(); p.srv.state.hold = null;
  await again;
  assert.notEqual(r, 'waiting', 'bounded');
  await c.close();
  // the reload: whose lease the Core holds is read back
  const d = await p.page();
  assert.equal(d._coreBuild, p.b.build, 'b\'s, as the Core\'s saved state says');
  await d.close();
});

test('the rescue waits at most the open\'s bound for the new build\'s lease: beyond it model() is the build in use\'s error, the attempt goes on, and the next model() opens the new build', { skip }, async () => {
  const { clock, o, srvOpts } = clocked();
  const p = await prepared({ o: { ...o, attemptWaitMs: 300 }, srvOpts });
  clock.off = 25 * H;
  p.srv.state.unleased = [p.a.build];
  const c = await p.page();
  let free = null;
  const rescue = c._rescue.bind(c);
  c._rescue = (...x) => { p.srv.state.hold = new Promise((r) => { free = r; }); return rescue(...x); }; // (b's lease answers late)
  const first = c.openModel().then(() => 'opened', (x) => x.code);
  const r = await Promise.race([first, wait(5000).then(() => 'waiting')]);
  free(); p.srv.state.hold = null;
  await first;
  assert.equal(r, 'model_unavailable', 'a\'s error within the bound');
  await quiet(c); // (the answer kept, the window with no model open goes on)
  c._rescue = rescue;
  assert.equal((await c.openModel()).build, p.b.build, 'the next model() opens b');
  await c.close();
});

test('the rescue honours the new build\'s row: after its lease failed (503), the next model() asks for it no more until the row allows', { skip }, async () => {
  const { clock, o, srvOpts } = clocked();
  const p = await prepared({ o, srvOpts });
  clock.off = 25 * H;
  p.srv.state.unleased = [p.a.build];
  p.srv.state.plan = ['accept', 'busy']; // (a: 404 build_unknown; b: 503 lease_unavailable)
  const c = await p.page();
  const e = await c.openModel().then(() => null, (x) => x);
  assert.equal(e && e.code, 'model_unavailable');
  const asked = leasesOf(p.srv, p.b.build);
  assert.ok(asked >= 1);
  clock.off += 2 * 60_000; // (past the 60 s of a's last attempt, within b's row of 600 to 1,800 s)
  const f = await c.openModel().then(() => null, (x) => x);
  assert.equal(f && f.code, 'model_unavailable', 'still a\'s error');
  assert.equal(leasesOf(p.srv, p.b.build), asked, 'no request for b while its row waits');
  await c.close();
});
