// The update path and the reference pack against the stand-in API and CDN, through the real Core: a store that never
// answers, a lease the Core holds for another build, packs in memory, answers with no declared length. Each test failed
// before its fix.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { fakeServer } from './helpers/fake-api.mjs';
import { MemoryFiles, MemoryKV } from '../../sdk4/frame/stores.js';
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
const vec11 = () => readFileSync(join(V, '1_1.json'), 'utf8');
const record11 = async (c) => JSON.stringify({ surah: 1, ayah: 1, words: await c.referenceWords({ surah: 1, ayah: 1 }), crossAyah: await c.referenceCrossAyah({ surah: 1, ayah: 1 }) }) + '\n';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const startTake = (c, sampleRate = 16000) => c.start({ context: 'c16_l64', sampleRate, heads: ['log_probs'] });
async function pushSecond(c) { const pcm = new Float32Array(16000); for (let i = 0; i < pcm.length; i += 1600) await c.push(pcm.slice(i, i + 1600)); }
function clocked() {
  const clock = { off: 0 };
  const o = { clock: () => Date.now() + clock.off, coreClock: { wall: () => Date.now() + clock.off, boot: () => performance.now() + clock.off } };
  return { clock, o, srvOpts: { now: () => Math.floor((Date.now() + clock.off) / 1000) } };
}
// every write of a KV from now never ends until release() (IndexedDB on iOS)
function hang(kv) {
  const held = [];
  const write = kv.write.bind(kv), writeIf = kv.writeIf.bind(kv);
  kv.write = (e) => new Promise((r) => { held.push(() => r(write(e))); });
  kv.writeIf = (...a) => new Promise((r) => { held.push(() => r(writeIf(...a))); });
  return () => { kv.write = write; kv.writeIf = writeIf; for (const f of held.splice(0)) f(); };
}

test('a store whose writes never end holds no take: start(), finish() and cancel() return, and later flushes no longer wait behind the hung write', { skip }, async () => {
  const p = await prepared({ downloadB: false });
  const c = await p.page({ leaseSaveWaitMs: 300 });
  assert.equal((await c.openModel()).build, p.a.build);
  await quiet(c);
  const release = hang(p.kv);
  const run = (async () => {
    await startTake(c);
    await pushSecond(c);
    await c.finish();
    await startTake(c);
    await c.cancel();
    const t0 = Date.now();
    c.state.set('test.after', 1);
    await c.state.flush();
    return Date.now() - t0;
  })();
  const r = await Promise.race([run.then((ms) => ms), wait(8000).then(() => 'waiting')]);
  release();
  await run.catch(() => {});
  assert.notEqual(r, 'waiting', 'the take\'s calls returned');
  assert.ok(r < 2000, `a later flush waits one bound at most (${r} ms)`);
  await c.close();
});

test('a trial whose sentinel the store cannot keep never opens the new build: not now with the hold (after the lease), the build in use\'s lease back, and it opens', { skip }, async () => {
  const p = await prepared();
  const c = await p.page({ leaseSaveWaitMs: 300 });
  const opened = [];
  const open = c.core.openModel.bind(c.core);
  c.core.openModel = (m, o) => { opened.push(sha40(m)); return open(m, o); };
  const release = hang(p.kv);
  // (every write of the open waits its bound, 300 ms here: some seconds in all, never without end)
  const r = await Promise.race([c.openModel().then((x) => x.build, (x) => x.code), wait(30000).then(() => 'waiting')]);
  release();
  assert.equal(r, p.a.build, 'a opens');
  assert.ok(!opened.includes(p.b.build), 'the Core never opened b');
  assert.equal(c.lastTrial && c.lastTrial.expected, 'not_now');
  assert.equal((c.state.get('update.hold') || {}).build, p.b.build, 'the hold, for b');
  assert.equal(c._coreBuild, p.a.build, 'a\'s lease back in the Core');
  await c.close();
});

// every write of a KV takes `ms`, one after the other as IndexedDB's transactions of one store do (a slow store: iOS)
function slow(kv, ms) {
  const write = kv.write.bind(kv), writeIf = kv.writeIf.bind(kv);
  let chain = Promise.resolve();
  const turn = (f) => { const p = chain.then(() => wait(ms)).then(f); chain = p.catch(() => {}); return p; };
  kv.write = (e) => turn(() => write(e));
  kv.writeIf = (...a) => turn(() => writeIf(...a));
  return () => { kv.write = write; kv.writeIf = writeIf; };
}

test('on a store of 2 s a write, the trial at the open keeps its sentinel (its bound runs from its own write) and passes: the new build is current', { skip: skipKey }, async () => {
  const p = await prepared({ key: true }); // (b installed by its window: the window mark and the lease's save come right before the sentinel)
  const c = await p.page({ leaseSaveWaitMs: 3500 }); // (more than one write, less than the sentinel's and those queued ahead of it)
  const undo = slow(p.kv, 2000);
  const r = await c.openModel();
  undo();
  assert.equal(r.build, p.b.build, 'b after its trial');
  assert.equal(c.lastTrial.expected, 'passed');
  await c.close();
});

test('a sentinel a trial left before its open (it never opened) is cleared at the next start and counts no death', { skip }, async () => {
  const p = await prepared();
  p.kv.m.set('update.sentinel', { build: p.b.build, version: p.b.manifest.version, stage: 'open', at: Date.now(), session: 'ab12', trial: 'cd34' });
  const c = await p.page();
  assert.equal(c.state.get('update.sentinel'), null, 'cleared');
  assert.equal(c.state.get('update.deaths'), null, 'no death counted');
  assert.equal(c.state.get('update.hold'), null, 'no hold');
  await c.close();
});

test('a switch record whose write is slower than the save bound is waited for until it lands: the new build is current, never not now', { skip }, async () => {
  const p = await prepared();
  const c = await p.page({ leaseSaveWaitMs: 300 });
  const writeIf = p.kv.writeIf.bind(p.kv);
  p.kv.writeIf = (k, ...a) => (k.startsWith('files.current') ? wait(800) : Promise.resolve()).then(() => writeIf(k, ...a));
  const r = await c.openModel();
  p.kv.writeIf = writeIf;
  assert.equal(r.build, p.b.build, 'b, its record written');
  assert.equal(c.state.get('update.hold'), null, 'no hold');
  await c.close();
});

test('a write slower than the save bound is no failure (nothing said, its keys not written again); close() waits for the writes to land', { skip }, async () => {
  const p = await prepared({ downloadB: false });
  const c = await p.page({ leaseSaveWaitMs: 300 });
  await c.openModel();
  await quiet(c);
  const told = [];
  const was = c.state.onFailure;
  c.state.onFailure = (e) => { told.push(e); if (was) was(e); };
  const undo = slow(p.kv, 800);
  c.state.set('test.slow', 1);
  await c.state.flush();
  assert.ok(!c.state.dirty.has('test.slow'), 'not marked again');
  c.state.set('test.last', 2);
  await c.close();
  undo();
  assert.deepEqual(told, [], 'no store failure said');
  assert.equal(p.kv.m.get('test.last'), 2, 'on the store when close() returns');
});

test('a plain write of a key never overtakes a conditional write of it still pending: the later value is the one kept', { skip }, async () => {
  const p = await prepared({ downloadB: false });
  const c = await p.page({ leaseSaveWaitMs: 300 });
  await c.openModel();
  await quiet(c);
  const writeIf = p.kv.writeIf.bind(p.kv);
  p.kv.writeIf = (...a) => wait(800).then(() => writeIf(...a)); // (the conditional write is slow; plain writes are not)
  const cond = c.state.writeIf('test.k', 'first', () => true);
  await wait(400); // (past the queue's bound: the queue moved on)
  c.state.set('test.k', 'second');
  await c.state.flush();
  await cond;
  await c.state.flush();
  await c.state.idle();
  p.kv.writeIf = writeIf;
  assert.equal(p.kv.m.get('test.k'), 'second');
  await c.close();
});

test('a load whose file store is memory from the start (no OPFS): fetch() stores the pack in memory for this load and words() reads it; the next such load fetches again, as does one after an OPFS load stored it', { skip }, async () => {
  const pk = packFor(TABLE);
  const srv = await fakeServer({ cdnDir: dir, reference: pk });
  const kv = new MemoryKV();
  const noOpfs = () => Object.assign(new MemoryFiles(), { unavailable: { error_code: 'opfs_absent' } });
  const c = await session(srv, { files: noOpfs(), kv });
  await c.openModel();
  assert.deepEqual(await c.referenceFetch(), { stored: true });
  assert.equal(await record11(c), vec11(), 'read from memory');
  assert.equal((await c.referenceState()).downloaded, true);
  await c.close();
  const d = await session(srv, { files: noOpfs(), kv });
  await d.openModel();
  assert.equal((await d.referenceState()).downloaded, false, 'not stored in the next load');
  const e = await d.referenceWords({ surah: 1, ayah: 1 }).then(() => null, (x) => x);
  assert.deepEqual([e && e.error_code, e && e.why], ['pack_download', 'missing']);
  assert.deepEqual(await d.referenceFetch(), { stored: true });
  assert.equal(srv.state.refAsked, 2);
  assert.equal(await record11(d), vec11());
  await d.close();
  // an OPFS load stores the pack; a no-OPFS load after it cannot reach that copy, and fetches its own into memory
  const opfs = new MemoryFiles();
  const f = await session(srv, { files: opfs, kv });
  await f.openModel();
  await f.referenceFetch();
  assert.equal(srv.state.refAsked, 3);
  await f.close();
  const g = await session(srv, { files: noOpfs(), kv });
  await g.openModel();
  assert.equal((await g.referenceState()).downloaded, false);
  await g.referenceFetch();
  assert.equal(await record11(g), vec11());
  await g.close();
});

test('after a reload with the Core holding the new build\'s lease (a window with no model open), the trial at the open passes on that lease: its key agreement is ready', { skip }, async () => {
  const { clock, o, srvOpts } = clocked();
  const p = await prepared({ o, srvOpts });
  clock.off = 25 * H;
  p.srv.state.unleased = [p.a.build];
  p.srv.state.plan = ['accept', 'busy']; // (a: 404 build_unknown; b: 503 once)
  const c = await p.page();
  const e = await c.openModel().then(() => null, (x) => x);
  assert.equal(e && e.code, 'model_unavailable');
  clock.off += 2 * H;
  await c._window(); // (the window with no model open leases b; nothing of a to put back)
  assert.equal(c._coreBuild, p.b.build, 'the Core holds b\'s lease');
  await c.close();
  const d = await p.page();
  assert.equal(d._coreBuild, p.b.build);
  const r = await d.openModel();
  assert.equal(r.build, p.b.build, 'b, after its trial on the lease the Core holds');
  assert.equal(d.lastTrial.expected, 'passed');
  assert.equal(d.state.get('update.hold'), null);
  await d.close();
});

test('the build in use\'s refresh answer that comes right after a window\'s lease of the new build entered the Core waits for the window: the window\'s install never fails QLC_E_LEASE', { skip: skipKey }, async () => {
  const p = await prepared({ downloadB: false, key: true }); // (b under another key: its install needs b's own lease)
  const c = await p.page({ leaseSaveWaitMs: 2000 });
  const save = c.store.save.bind(c.store);
  c.store.save = async (r) => { if (c._win && c._win.accepted) await wait(1000); return save(r); }; // (a slow save after the accept)
  const took = c._tookLease.bind(c);
  let refresh = null;
  c._tookLease = (...x) => {
    const li = took(...x);
    if (x[0].window && !refresh) {
      c._leaseGood.clear(); c.state.set('lease.good', null); // (no floor: the build in use's refresh asks the server now)
      refresh = c._lease(c._inUse()).then(() => 'taken', () => 'failed');
    }
    return li;
  };
  assert.equal((await c.openModel()).build, p.a.build);
  await quiet(c);
  assert.ok(refresh, 'a refresh went out right after b\'s lease entered the Core');
  assert.equal(await refresh, 'taken');
  const man = JSON.parse(readFileSync(join(dirB, 'manifest.json'), 'utf8'));
  assert.ok(await c._fs(p.b.build).has(QLC.FORM_DEVICE, man.files.find((x) => x.role === 'tokens').decoded.path), 'the window installed b');
  assert.ok(!c.lastTrial || c.lastTrial.build !== p.b.build, 'no trial of b ended (not now or failed)');
  await c.close();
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
  return () => open();
}

test('prefetch() of the open model\'s own build is an app call: it ends a window running, and never waits for it', { skip: skipKey }, async () => {
  const p = await prepared({ downloadB: false, key: true });
  const c = await p.page();
  const open = await gatedWindow(p, c);
  const source = c._source.bind(c);
  c._source = async () => c._storedSource(p.a.build); // (the app asks for the open model's own build, its version pinned)
  const pf = c.prefetch();
  const r = await Promise.race([pf.then(() => 'done', () => 'failed'), wait(5000).then(() => 'waiting')]);
  open();
  await pf.catch(() => {});
  c._source = source;
  assert.equal(r, 'done');
  assert.equal(c._coreBuild, p.a.build, 'a\'s lease in the Core');
  await c.close();
});

test('a 200 for the pack with no Content-Length whose connection breaks mid-body is never resumed from: one request, pack_download, no hash', { skip }, async () => {
  const pk = packFor(TABLE);
  const srv = await fakeServer({ cdnDir: dir, reference: pk });
  const c = await session(srv, { files: new MemoryFiles(), kv: new MemoryKV(), o: { download: { pausesMs: [0, 0, 0, 0, 0] } } });
  await c.openModel();
  srv.state.refChunked = 'cut';
  const e = await c.referenceFetch().then(() => null, (x) => x);
  assert.deepEqual([e && e.code, e && e.error_code], ['reference_missing', 'pack_download']);
  assert.notEqual(e && e.why, 'hash');
  assert.equal(srv.state.refAsked, 1, 'never resumed from');
  srv.state.refChunked = null;
  assert.deepEqual(await c.referenceFetch(), { stored: true });
  await c.close();
});

test('an open of the build in use past its exp while the Core holds the new build\'s lease never tells the Core about its attempt nor reads the Core\'s grace for it', { skip }, async () => {
  const { clock, o, srvOpts } = clocked();
  const p = await prepared({ o: { ...o, attemptWaitMs: 300 }, srvOpts });
  clock.off = 25 * H;
  p.srv.state.unleased = [p.a.build];
  const c = await p.page();
  failOpen(c, p.b.build, () => new CoreError(QLC.E_NOMEM, 0, 'qlc_model_open'));
  await c.openModel().catch(() => {}); // (a rescue whose trial did not pass: the Core holds b's lease)
  assert.equal(c._coreBuild, p.b.build);
  const told = [], graces = [];
  const la = c.core.leaseAttempt.bind(c.core), lg = c.core.leaseGrace.bind(c.core);
  c.core.leaseAttempt = (x) => { told.push(x); return la(x); };
  c.core.leaseGrace = () => { graces.push(1); return lg(); };
  let free = null;
  p.srv.state.hold = new Promise((r) => { free = r; }); // (a's attempt gets no answer: unreachable at the bound)
  clock.off += 2 * 60_000;
  const again = c.openModel().catch(() => null);
  await wait(1500);
  free(); p.srv.state.hold = null;
  await again;
  assert.deepEqual(told, [], 'nothing told to the Core, which holds b\'s lease');
  assert.equal(graces.length, 0, 'b\'s grace never read for a');
  await c.close();
});

test('attesting again for a refused certificate keeps the one held until the new one replaces it: another build\'s ask meanwhile never sends none', { skip }, async () => {
  const p = await prepared({ downloadB: false });
  const c = await p.page();
  await c.openModel();
  await quiet(c);
  const before = c.ql.installCert;
  assert.ok(before);
  const again = c.ql.reattest();
  assert.equal(c.ql.installCert, before, 'held while the attest runs');
  await again;
  assert.equal(typeof c.ql.installCert, 'string', 'the new one in its place');
  await c.close();
});

test('44.7 item 0: a window the close ends after the new build\'s lease keeps its hold (the app\'s open, a warm and a take draw none)', { skip: skipKey }, async () => {
  const p = await prepared({ downloadB: false, key: true });
  const c = await p.page();
  const open = await gatedWindow(p, c);
  await c.close();
  open();
  assert.equal(((await p.kv.load()).get('update.hold') || {}).build, p.b.build, 'the hold, for b');
});

test('a pack stored in memory in a load with no OPFS never takes the place of the persistent one: the next load with OPFS reads its own copy, with no request', { skip }, async () => {
  const pk = packFor(TABLE);
  const srv = await fakeServer({ cdnDir: dir, reference: pk });
  const kv = new MemoryKV(), opfs = new MemoryFiles();
  const noOpfs = () => Object.assign(new MemoryFiles(), { unavailable: { error_code: 'opfs_absent' } });
  const one = await session(srv, { files: opfs, kv });
  await one.openModel();
  await one.referenceFetch();
  await one.close();
  const two = await session(srv, { files: noOpfs(), kv });
  await two.openModel();
  await two.referenceFetch();
  assert.equal(srv.state.refAsked, 2, 'the load with no OPFS fetched its own copy');
  await two.close();
  const three = await session(srv, { files: opfs, kv });
  await three.openModel();
  assert.equal((await three.referenceState()).downloaded, true, 'the persistent copy is stored');
  assert.equal(await record11(three), vec11(), 'read from OPFS');
  assert.equal(srv.state.refAsked, 2, 'no request');
  await three.close();
});

test('a window the app\'s open ended keeps that cause when a close comes right after: no hold', { skip: skipKey }, async () => {
  const p = await prepared({ downloadB: false, key: true });
  const c = await p.page();
  await gatedWindow(p, c);
  const one = c._endWindow('app_open'), two = c._endWindow('close');
  await one; await two;
  assert.equal(c.state.get('update.hold'), null, 'no hold');
  await c.close();
});

test('an attempt of the build in use that fails after a window handed the Core the new build\'s lease is never told to the Core', { skip }, async () => {
  const p = await prepared();
  const c = await p.page();
  c.state.set('update.hold', { build: p.b.build, until: Date.now() + 5 * H }); // (b held off: a opens, no trial)
  assert.equal((await c.openModel()).build, p.a.build);
  c._leaseGood.clear(); c.state.set('lease.good', null);
  let free = null;
  p.srv.state.hold = new Promise((r) => { free = r; });
  const attempt = c._lease(c._inUse()).then(() => 'taken', () => 'failed'); // (the build in use's refresh, in flight)
  await wait(200);
  await c._acceptKept(p.b.build); // (meanwhile the Core takes b's lease)
  const told = [];
  const la = c.core.leaseAttempt.bind(c.core);
  c.core.leaseAttempt = (x) => { told.push(x); return la(x); };
  p.srv.state.plan = ['busy'];
  free(); p.srv.state.hold = null;
  assert.equal(await attempt, 'failed');
  assert.deepEqual(told, [], 'nothing told to the Core, which holds b\'s lease');
  await c.close();
});

test('a certificate the server refused, whose new attest failed, is never kept nor sent again', { skip }, async () => {
  const p = await prepared({ downloadB: false });
  const c = await p.page();
  await c.openModel();
  await quiet(c);
  const refused = c.ql.installCert;
  c.ql._attest = async () => { throw new Error('the attest route is down'); };
  await c.ql.reattest().catch(() => {});
  assert.equal(c.ql.certHolds(), false, 'not held as good');
  let saved;
  const save = c.store.save.bind(c.store);
  c.store.save = (r) => { saved = r.cert; return save(r); };
  await c._save();
  assert.notEqual(saved, refused, 'not kept with the lease record');
  await c.close();
});

test('a lease answer of the build in use whose key agreement is under way when a trial of the new build begins waits for that trial before the Core takes it', { skip }, async () => {
  const p = await prepared({ downloadB: false });
  const c = await p.page();
  await c.openModel();
  await quiet(c);
  c._leaseGood.clear(); c.state.set('lease.good', null); // (no floor: the build in use's lease asked of the server)
  let armed = true, endedAt = 0, acceptAt = 0;
  const pa = c.keys.prepareAgree.bind(c.keys);
  c.keys.prepareAgree = async (eph) => {
    await pa(eph);
    if (armed) { armed = false; const run = c._trialRunFor(p.b.build); setTimeout(() => { endedAt = Date.now(); run.end(); }, 400); } // (a trial of b begins)
  };
  const acc = c.core.M._qlc_lease_accept;
  c.core.M._qlc_lease_accept = (...a) => { acceptAt = Date.now(); return acc(...a); };
  await c._lease(c._inUse());
  assert.ok(endedAt > 0 && acceptAt >= endedAt, 'the Core took the answer only after the trial ended');
  await c.close();
});
