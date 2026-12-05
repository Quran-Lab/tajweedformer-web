// The update and the reference pack across tabs and stores (4.1.0, contract 1.23.2 to 1.23.4): the pack in force and
// isDownloaded, packs a store cannot read now, a failed build's files, window marks across tabs, saves that never
// end, fresh forms per load, late answers, a refused kept lease, a build in use that cannot be leased, answers of
// another build during a trial, app calls during a window, answers of the wrong length. Through the real Core against
// the stand-in API and CDN.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import fs, { readFileSync, mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { fakeServer } from './helpers/fake-api.mjs';
import { MemoryFiles, MemoryKV, buildOf } from '../../sdk4/frame/stores.js';
import { QLC, CoreError } from '../../sdk4/frame/core.js';
import { DirPacks } from '../../sdk4/node/files.js';
import { skip, skipKey, dir, dirB, session, prepared, failOpen, quiet, take, leasesOf, H } from './helpers/update.mjs';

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

test('1.23.2, 43.4.1: isDownloaded follows the pack in force, so it agrees with fetch(): true while the config names another build\'s pack and the model\'s own is stored; false when only a pack for other tokens is stored', { skip }, async () => {
  const pk = packFor(TABLE);
  const srv = await fakeServer({ cdnDir: dir, reference: pk });
  const files = new MemoryFiles();
  const c = await session(srv, { files, kv: new MemoryKV() });
  await c.openModel();
  await c.referenceFetch();
  const other = 'ab'.repeat(32), otherTokens = 'cd'.repeat(32);
  srv.state.reference = { ...pk.record, sha256: other, path: `/reference/hafs/${other}/expected_tj3.zfx.gz`, tokens_sha256: otherTokens };
  await c.ql.refreshConfig();
  assert.deepEqual(await c.referenceFetch(), { stored: true }, 'fetch(): nothing to get for this model');
  assert.deepEqual(await c.referenceState(), { present: true, downloaded: true }, 'isDownloaded agrees');
  // only a pack for the other tokens stored, and named: fetch() is incompatible, isDownloaded false
  c.state.set('reference.stored', { [other]: { riwaya: 'hafs', sha256: other, size: pk.record.size, tokens_sha256: otherTokens } });
  const e = await c.referenceFetch().then(() => null, (x) => x);
  assert.deepEqual([e && e.code, e && e.error_code, e && e.why], ['reference_missing', 'pack_mismatch', 'incompatible']);
  assert.equal((await c.referenceState()).downloaded, false, 'isDownloaded agrees');
  await c.close();
});

test('1.23.2, 43.4.2 step 6: fetch() keeps a stored pack whose tokens are those of a build still on the device, and removes one of no build on it', { skip }, async () => {
  const pk = packFor(TABLE);
  const srv = await fakeServer({ cdnDir: dir, reference: pk });
  const files = new MemoryFiles();
  const c = await session(srv, { files, kv: new MemoryKV() });
  await c.openModel();
  // a build still on the device with other tokens (its manifest stored), whose pack is stored; and a pack of no build
  const kept = 'a1'.repeat(32), keptTokens = 'b1'.repeat(32), gone = 'a2'.repeat(32), goneTokens = 'b2'.repeat(32);
  c.state.set(`manifest:${'e1'.repeat(20)}`, JSON.stringify({ files: [], tokens_sha256: keptTokens }));
  await files.put(QLC.FORM_PLAIN, packName(kept), Uint8Array.of(1));
  await files.put(QLC.FORM_PLAIN, packName(gone), Uint8Array.of(2));
  c.state.set('reference.stored', { [kept]: { riwaya: 'hafs', sha256: kept, size: 1, tokens_sha256: keptTokens }, [gone]: { riwaya: 'hafs', sha256: gone, size: 1, tokens_sha256: goneTokens } });
  assert.deepEqual(await c.referenceFetch(), { stored: true });
  const names = (await files.list()).map((x) => x.path);
  assert.ok(names.includes(packName(pk.record.sha256)), 'the named pack stored');
  assert.ok(names.includes(packName(kept)), 'the pack of a build still on the device stays');
  assert.ok(!names.includes(packName(gone)), 'the pack of no build on the device goes');
  assert.deepEqual(Object.values(c.state.get('reference.stored')).map((x) => x.sha256).sort(), [kept, pk.record.sha256].sort(), 'the record names both');
  assert.equal(await record11(c), vec11());
  await c.close();
});

test('a stored pack that cannot be read now is an error of that call only: its record stays, and the next words() reads it', { skip }, async () => {
  const pk = packFor(TABLE);
  const srv = await fakeServer({ cdnDir: dir, reference: pk });
  const files = new MemoryFiles();
  const c = await session(srv, { files, kv: new MemoryKV() });
  await c.openModel();
  await c.referenceFetch();
  const get = files.get.bind(files);
  let busy = true;
  files.get = (form, path) => (busy && path === packName(pk.record.sha256) ? Promise.reject(Object.assign(new Error('the file is held by another page'), { name: 'NoModificationAllowedError' })) : get(form, path));
  const e = await c.referenceWords({ surah: 1, ayah: 1 }).then(() => null, (x) => x);
  assert.deepEqual([e && e.code, e && e.error_code], ['reference_missing', 'pack_download']);
  assert.ok(c.state.get('reference.stored'), 'the record stays');
  busy = false;
  assert.equal(await record11(c), vec11(), 'read at the next call');
  assert.equal(srv.state.refAsked, 1, 'never downloaded again');
  await c.close();
});

test('after the model\'s files fall back to memory (a full quota), the pack is still read from the persistent store', { skip }, async () => {
  const pk = packFor(TABLE);
  const srv = await fakeServer({ cdnDir: dir, reference: pk });
  const files = new MemoryFiles();
  files.kind = 'opfs'; // (the persistent store, as OPFS is)
  const c = await session(srv, { files, kv: new MemoryKV() });
  await c.openModel();
  await c.referenceFetch();
  const full = Object.assign(new Error('quota'), { name: 'QuotaExceededError', qlReport: { stage: 'storage', reason: 'write', error_code: 'opfs_write' } });
  assert.equal(c._toMemory(full), true, 'the model\'s files in memory from now');
  assert.notEqual(c.o.files, files);
  assert.equal(await record11(c), vec11(), 'the pack from the persistent store');
  assert.ok(c.state.get('reference.stored'), 'the record stays');
  await c.close();
});

test('Node\'s DirPacks.get is null only when there is no pack; EBUSY or EMFILE throws', async () => {
  const root = mkdtempSync(join(tmpdir(), 'qlpacks-'));
  const s = 'ab'.repeat(32);
  const p = new DirPacks(root);
  assert.equal(await p.get('hafs', s), null, 'no pack');
  mkdirSync(join(root, 'reference', 'hafs', s), { recursive: true });
  writeFileSync(join(root, 'reference', 'hafs', s, 'expected_tj3.zfx'), Uint8Array.of(7));
  const read = fs.readFileSync;
  fs.readFileSync = () => { throw Object.assign(new Error('resource busy or locked'), { code: 'EBUSY' }); };
  let threw = null;
  try { await p.get('hafs', s); } catch (e) { threw = e; } finally { fs.readFileSync = read; }
  assert.equal(threw && threw.code, 'EBUSY', 'a read that fails is no missing pack');
  assert.deepEqual([...await p.get('hafs', s)], [7]);
  rmSync(root, { recursive: true, force: true });
});

// a Web Lock manager for pages that share a store (navigator.locks: one per site's storage); `release(name)` ends a hold
function fakeLocks() {
  const held = [], ends = new Map();
  return {
    held,
    async request(name, opts, cb) { const e = { name, mode: (opts && opts.mode) || 'exclusive' }; held.push(e); try { return await cb(e); } finally { held.splice(held.indexOf(e), 1); } },
    async query() { return { held: held.map((x) => ({ name: x.name, mode: x.mode })), pending: [] }; },
    hold(name, mode = 'shared') { let end; const p = new Promise((r) => { end = r; }); ends.set(name, end); this.request(name, { mode }, () => p); },
    release(name) { const end = ends.get(name); if (end) end(); ends.delete(name); },
  };
}

test('a failed build whose files another tab had open loses them at the next sweep once no tab holds it', { skip }, async () => {
  const locks = fakeLocks();
  const p = await prepared({ o: { locks } });
  locks.hold(`quranlab-sdk4-build:${p.b.build}`); // (another tab holds b)
  const c = await p.page();
  failOpen(c, p.b.build, () => new CoreError(QLC.E_FILE, 14, 'qlc_model_open'));
  assert.equal((await c.openModel()).build, p.a.build);
  assert.equal(c.state.get('update.bad').build, p.b.build, 'failed');
  assert.ok((await c.o.files.list()).some((x) => buildOf(x.path) === p.b.build), 'kept while the other tab holds b');
  await c.close();
  locks.release(`quranlab-sdk4-build:${p.b.build}`); // (the other tab closed)
  await new Promise((r) => setTimeout(r, 0));
  const d = await p.page();
  assert.equal((await d.openModel()).build, p.a.build);
  assert.ok(!(await d.o.files.list()).some((x) => buildOf(x.path) === p.b.build), 'the next sweep removes them');
  assert.equal(d.state.get(`manifest:${p.b.build}`), null);
  await d.close();
});

test('another tab\'s start leaves a running window\'s mark alone (its lock held); a start after the window\'s page died puts back and clears it', { skip }, async () => {
  const locks = fakeLocks();
  const p = await prepared({ o: { locks } });
  const one = await p.page();
  await one.openModel();
  one._windowMark(p.b.build); // (a window of this tab, about to hand b's lease to its Core)
  await one.state.flush();
  const two = await p.page();
  assert.equal((two.state.get('update.window') || {}).build, p.b.build, 'the running window\'s mark stays');
  await two.close();
  assert.equal((await p.kv.load()).get('update.window').build, p.b.build, 'on disk too');
  one._releaseWindow(); // (the window's page died: its lock goes with it, its mark stays)
  const three = await p.page();
  assert.equal(three.state.get('update.window'), null, 'put back and cleared at the next start');
  await three.close();
  await one.close();
});

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const startTake = (c) => c.start({ context: 'c16_l64', sampleRate: 16000, heads: ['log_probs'] });
async function endTake(c) { const pcm = new Float32Array(16000); for (let i = 0; i < pcm.length; i += 1600) await c.push(pcm.slice(i, i + 1600)); await c.finish(); }

test('a window whose record save never ends (IndexedDB on iOS) holds no take: the take starts at once', { skip }, async () => {
  const p = await prepared({ downloadB: false });
  const c = await p.page({ leaseSaveWaitMs: 300 });
  const frees = [];
  let inWindowSave = false;
  assert.equal((await c.openModel()).build, p.a.build);
  const save = c.store.save.bind(c.store);
  c.store.save = (r) => { if (c._win) { inWindowSave = true; return new Promise((ok) => { frees.push(() => ok(save(r))); }); } return save(r); };
  for (let i = 0; i < 1000 && !inWindowSave; i++) await wait(10);
  assert.ok(inWindowSave, 'the window is saving the record');
  const started = startTake(c);
  const r = await Promise.race([started.then(() => 'started'), wait(5000).then(() => 'waiting')]);
  for (const f of frees) f();
  await started;
  assert.equal(r, 'started', 'the take never waits for the window\'s save');
  await endTake(c);
  await c.close();
});

test('device forms an earlier load made, mixed with one this load installs, are not fresh: a tag that fails at the open is not now (the forms removed), never failed', { skip: skipKey }, async () => {
  const p = await prepared({ key: true }); // (b under another key: its window installed it beside a, on the second page)
  const c = await p.page();
  const man = JSON.parse(readFileSync(join(dirB, 'manifest.json'), 'utf8'));
  const f = man.files.find((x) => x.role === 'tokens');
  const fs = c._fs(p.b.build);
  assert.ok(await fs.has(QLC.FORM_DEVICE, f.decoded.path), 'b installed by an earlier load');
  // one form gone, its CDN form back: this load's trial installs that one file, the rest are the earlier load's
  await fs.drop(QLC.FORM_DEVICE, f.decoded.path);
  await fs.put(QLC.FORM_CDN, f.decoded.path, new Uint8Array(readFileSync(join(dirB, f.path))));
  failOpen(c, p.b.build, () => new CoreError(QLC.E_FILE, 14, 'qlc_model_open'));
  assert.equal((await c.openModel()).build, p.a.build);
  assert.equal(c.lastTrial.installed, 1, 'this load installed one file');
  assert.deepEqual([c.lastTrial.stage, c.lastTrial.fresh, c.lastTrial.expected], ['open', false, 'not_now']);
  assert.equal(c.state.get('update.bad'), null, 'never failed');
  assert.ok(!(await c.o.files.list()).some((x) => buildOf(x.path) === p.b.build && x.form === QLC.FORM_DEVICE), 'the forms removed: the next trial installs fresh ones');
  await c.close();
});

test('a late lease answer kept for the next window hands its signed time to the Core before its accept, and its data piece and install certificate after it', { skip }, async () => {
  const p = await prepared({ downloadB: false });
  const c = await p.page();
  let answer = null;
  p.srv.state.hold = new Promise((r) => { answer = r; });
  assert.equal((await c.openModel()).build, p.a.build);
  for (let i = 0; i < 1500 && leasesOf(p.srv, p.b.build) === 0; i++) await wait(10);
  assert.equal(leasesOf(p.srv, p.b.build), 1, 'the window asked b\'s lease');
  const seq = [];
  const lt = c.core.leaseTime.bind(c.core);
  c.core.leaseTime = (t) => { seq.push('time'); return lt(t); };
  const pc = c.core.piece.bind(c.core);
  c.core.piece = (b) => { seq.push('piece'); return pc(b); };
  const acc = c.core.M._qlc_lease_accept;
  c.core.M._qlc_lease_accept = (...a) => { seq.push(c.take ? 'accept:take' : 'accept'); return acc(...a); };
  await startTake(c); // the take ends the window
  p.srv.state.pieces.push(Buffer.from([1, 2, 3, 4]).toString('base64url'));
  answer();
  p.srv.state.hold = null;
  await wait(500); // (the answer comes during the take: kept)
  assert.deepEqual(seq, [], 'nothing of it reached the Core during the take');
  const cert = c.ql.installCert;
  c.ql.installCert = 'stale';
  await endTake(c); // the window comes again, and takes the kept answer
  await quiet(c);
  assert.equal(leasesOf(p.srv, p.b.build), 1, 'no second request');
  const i = seq.indexOf('time');
  assert.ok(i >= 0, 'the signed time handed over');
  assert.equal(seq[i + 1], 'accept', 'right before the accept of its lease');
  assert.ok(seq.indexOf('piece') > i + 1, 'the piece after the accept');
  assert.notEqual(c.ql.installCert, 'stale', 'the answer\'s install certificate taken');
  assert.ok(cert);
  await c.close();
});

test('a kept lease of the new build that the Core refuses at the trial is dropped for good, and the window after that trial leases the build again in the same page; the next page takes it', { skip }, async () => {
  const p = await prepared();
  const c = await p.page();
  const k = c._kept.get(p.b.build);
  assert.ok(k, 'b\'s lease kept by the window of the page before');
  k.bytes[k.bytes.length - 1] ^= 1; // (a kept lease the Core now refuses: another release after a Core update, say)
  await c._save();
  const asked = leasesOf(p.srv, p.b.build);
  assert.equal((await c.openModel()).build, p.a.build, 'the trial at the open did not pass');
  assert.equal(c.lastTrial.stage, 'lease');
  await quiet(c);
  assert.equal(leasesOf(p.srv, p.b.build), asked + 1, 'b leased again in this page, by the window after the trial');
  await c.close();
  const d = await p.page();
  assert.equal((await d.openModel()).build, p.b.build, 'the next page tries b on its new lease, and takes it');
  await d.close();
});

test('the build in use whose lease the server refuses (404 build_unknown, retired) and a new build downloaded and complete: the new build is leased, tried with no model open, and opened; never an untried one', { skip }, async () => {
  const clock = { off: 0 };
  const o = { clock: () => Date.now() + clock.off, coreClock: { wall: () => Date.now() + clock.off, boot: () => performance.now() + clock.off } };
  const p = await prepared({ o, srvOpts: { now: () => Math.floor((Date.now() + clock.off) / 1000) } });
  clock.off = 25 * H; // (a's lease and b's kept lease both past their exp)
  p.srv.state.unleased = [p.a.build]; // (a retired: the lease route answers 404 build_unknown)
  const c = await p.page();
  let trials = 0;
  const tr = c._trial.bind(c);
  c._trial = (...x) => { trials++; return tr(...x); };
  const r = await c.openModel();
  assert.equal(r.build, p.b.build, 'b opened');
  assert.equal(trials, 1, 'after its trial');
  assert.equal(c.lastTrial.expected, 'passed');
  assert.equal(c.state.get('files.current').build, p.b.build);
  await c.close();
  // a refused lease of the build in use and a new build whose own trial fails: the app gets the build in use's error
  const q = await prepared({ o, srvOpts: { now: () => Math.floor((Date.now() + clock.off) / 1000) } });
  clock.off = 50 * H;
  q.srv.state.unleased = [q.a.build];
  const d = await q.page();
  failOpen(d, q.b.build, () => new CoreError(QLC.E_NOMEM, 0, 'qlc_model_open'));
  const e = await d.openModel().then(() => null, (x) => x);
  assert.equal(e && e.code, 'model_unavailable', 'a\'s own error');
  assert.equal(d.lastTrial && d.lastTrial.build, q.b.build, 'b was tried, and not opened untried');
  await d.close();
});

test('a lease of the build in use asked in the background during the new build\'s trial (a refused put-back\'s, an expired lease\'s attempt) waits for the trial\'s end: the trial\'s install never fails QLC_E_LEASE, and no hold is charged to the new build', { skip: skipKey }, async () => {
  const p = await prepared({ key: true }); // (b under another key: its install needs b's own lease in the Core)
  const c = await p.page();
  // one of b's forms to install at the trial (its CDN form back): the install needs b's lease
  const man = JSON.parse(readFileSync(join(dirB, 'manifest.json'), 'utf8'));
  const f = man.files.find((x) => x.role === 'tokens');
  const fs = c._fs(p.b.build);
  await fs.drop(QLC.FORM_DEVICE, f.decoded.path);
  await fs.put(QLC.FORM_CDN, f.decoded.path, new Uint8Array(readFileSync(join(dirB, f.path))));
  let bg = null;
  const ti = c._trialInstall.bind(c);
  c._trialInstall = async (...x) => {
    if (!bg) {
      bg = c._lease(c._inUse()).then(() => 'taken', () => 'not taken'); // (the build in use's lease asked in the background)
      await Promise.race([bg, wait(3000)]);
    }
    return ti(...x);
  };
  const r = await c.openModel();
  assert.ok(bg, 'the trial installed');
  assert.equal(c.lastTrial.installed, 1, 'b\'s form installed by the trial at the open');
  assert.equal(r.build, p.b.build, 'b passed its trial and is opened');
  assert.equal(c.state.get('update.hold'), null, 'no hold');
  await bg;
  assert.equal(c._coreBuild, p.b.build, 'the Core holds b\'s lease: the old build\'s never displaced it');
  await c.close();
});

test('a window that would start while start() is still reopening the model (another sample rate) does not: no lease of the new build is asked or taken until the take ends, and the window comes after it', { skip }, async () => {
  const p = await prepared({ downloadB: false });
  const c = await p.page();
  const soon = c._windowSoon.bind(c);
  c._windowSoon = () => {}; // (no window until the test says)
  assert.equal((await c.openModel()).build, p.a.build);
  await quiet(c); // (b downloaded beside)
  c._windowSoon = soon;
  const asked = leasesOf(p.srv, p.b.build);
  let inStart = false;
  const accepts = [];
  const acc = c.core.M._qlc_lease_accept;
  c.core.M._qlc_lease_accept = (...a) => { accepts.push({ during: inStart || !!c.take }); return acc(...a); };
  const op = c._open.bind(c);
  c._open = async (ctx, rate) => { if (inStart) { c._windowSoon(); await wait(1500); } return op(ctx, rate); };
  inStart = true;
  await c.start({ context: 'c16_l64', sampleRate: 48000, heads: ['log_probs'] });
  assert.equal(leasesOf(p.srv, p.b.build), asked, 'no lease of b asked while start() ran');
  const pcm = new Float32Array(48000);
  for (let i = 0; i < pcm.length; i += 4800) await c.push(pcm.slice(i, i + 4800));
  await c.finish();
  inStart = false;
  assert.ok(!accepts.some((x) => x.during), 'no lease entered the Core during start() or the take');
  await quiet(c);
  assert.ok(leasesOf(p.srv, p.b.build) > asked, 'the window came after the take');
  await c.close();
});

test('1.23.3, 44.5 item 1: the build in use cannot be leased and the new build\'s lease fails now: model() is the build in use\'s error, a window then runs with no model open (no lease of the build in use kept or put back), and the next model() tries the new build and opens it', { skip }, async () => {
  const clock = { off: 0 };
  const o = { clock: () => Date.now() + clock.off, coreClock: { wall: () => Date.now() + clock.off, boot: () => performance.now() + clock.off } };
  const p = await prepared({ o, srvOpts: { now: () => Math.floor((Date.now() + clock.off) / 1000) } });
  clock.off = 25 * H;
  p.srv.state.unleased = [p.a.build];
  p.srv.state.plan = ['accept', 'busy']; // (a: 404 build_unknown; then b's lease: 503 lease_unavailable, once)
  const c = await p.page();
  const e = await c.openModel().then(() => null, (x) => x);
  assert.equal(e && e.code, 'model_unavailable', 'a\'s own error');
  assert.equal(c.model, null);
  const asked = leasesOf(p.srv, p.b.build);
  const aAsked = leasesOf(p.srv, p.a.build);
  clock.off += 2 * H; // (past b's row and the route's Retry-After)
  await c._window();
  assert.ok(leasesOf(p.srv, p.b.build) > asked, 'the window ran with no model open and leased b');
  assert.equal(leasesOf(p.srv, p.a.build), aAsked, 'nothing of a asked: nothing to keep or put back');
  assert.ok(c._keptValid(p.b.build), 'b\'s lease kept');
  const r = await c.openModel();
  assert.equal(r.build, p.b.build, 'the next model() tries b and opens it');
  assert.equal(c.lastTrial.expected, 'passed');
  await c.close();
});

test('1.23.4, 43.7: a 200 of the pack whose length is not gz_size (a captive portal\'s page) is pack_download (download, http), no hash; right-length bytes that fail their hash are pack_mismatch (download, hash)', { skip }, async () => {
  const pk = packFor(TABLE);
  const srv = await fakeServer({ cdnDir: dir, reference: pk });
  const c = await session(srv, { files: new MemoryFiles(), kv: new MemoryKV(), o: { download: { pausesMs: [0, 0, 0, 0, 0] } } });
  await c.openModel();
  srv.state.refBody = new TextEncoder().encode('<html>sign in to the hotel wifi</html>');
  const e = await c.referenceFetch().then(() => null, (x) => x);
  assert.deepEqual([e && e.code, e && e.error_code, e && e.why, e && e.http_status], ['reference_missing', 'pack_download', 'http', 200]);
  srv.state.refBody = null;
  srv.state.refCorrupt = true;
  const h = await c.referenceFetch().then(() => null, (x) => x);
  assert.deepEqual([h && h.error_code, h && h.why], ['pack_mismatch', 'hash']);
  srv.state.refCorrupt = false;
  assert.deepEqual(await c.referenceFetch(), { stored: true });
  await c.close();
});

test('1.23.4, 43.4.2: fetch() makes no request whenever the pack in force is stored: the config names another pack with the model\'s tokens, or names none', { skip }, async () => {
  const pk = packFor(TABLE);
  const srv = await fakeServer({ cdnDir: dir, reference: pk });
  const c = await session(srv, { files: new MemoryFiles(), kv: new MemoryKV() });
  await c.openModel();
  await c.referenceFetch();
  assert.equal(srv.state.refAsked, 1);
  const newer = 'ef'.repeat(32);
  srv.state.reference = { ...pk.record, sha256: newer, path: `/reference/hafs/${newer}/expected_tj3.zfx.gz` }; // (another pack, the same tokens)
  await c.ql.refreshConfig();
  assert.deepEqual(await c.referenceFetch(), { stored: true });
  assert.equal(srv.state.refAsked, 1, 'no request: the pack in force (the stored one with the model\'s tokens) is stored');
  assert.equal((await c.referenceState()).downloaded, true, 'isDownloaded agrees');
  srv.state.reference = false; // (the config names no pack)
  await c.ql.refreshConfig();
  assert.equal(c.ql.config.reference, undefined);
  assert.deepEqual(await c.referenceFetch(), { stored: true });
  assert.equal(srv.state.refAsked, 1, 'no request');
  assert.equal((await c.referenceState()).downloaded, true, 'isDownloaded agrees');
  await c.close();
});
