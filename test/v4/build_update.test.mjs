// 4.1.0: a new build of an installed version (the same decoded paths, another key) bricked every web app,
// because the frame stored files by decoded path alone and opened the old build's device forms with the new key; and
// on Apple, Android and C an update leased the new build while the old one was open, so the Core refused the old one's
// next open (QLC_E_LEASE, key_id). The rule: an update never bricks an install, and recitation goes on with the
// old build while a new one downloads. Through the real Core, against the fake API and CDN serving two builds:
//   - every file of a build is stored under its build, and the builds no longer named go once another is current;
//   - the new build downloads beside the old one (no lease, no Core call) while the old one opens and takes;
//   - it is taken at the next model() only after a trial open; a failed one is not taken, said once, kept in the KV;
//   - an open refused because the Core holds another build's lease leases its own build and opens;
//   - an install the Core refuses beside the open model (QLC_E_BUSY) is "not now", never a failure;
//   - a download's kept blocks are its build's and its file's (path and SHA-256): never another build's.
// The second build is web4-tb beside web4-tb-synth (another key, testBuildB) where it is on the machine; else the
// test build's own files under a manifest signed again with another revision (the same key, another build).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fakeServer, patient, derivedBuild } from './helpers/fake-api.mjs';
import { loadEngine, testBuild, testBuildB, sameBytes } from './helpers/env.mjs';
import { Controller, BLANK_TAKE, otherLease, buildFailure } from '../../sdk4/frame/controller.js';
import { MemoryFiles, MemoryKV, StateStore, WithCoreFiles, BuildView, inBuild, buildOf } from '../../sdk4/frame/stores.js';
import { QLC, CoreError } from '../../sdk4/frame/core.js';
import { errorOf } from '../../sdk4/frame/serve.js';
import { quiet, updateIssues } from './helpers/update.mjs';

const engine = await loadEngine();
const dir = testBuild();
const dirB = testBuildB();
const skip = !engine ? 'no packaged engine' : !dir ? 'no protected test build (QL_TEST_BUILD)' : false;
const skipKey = skip || (!dirB ? 'no second test build under another key (QL_TEST_BUILD_B, or web4-tb beside web4-tb-synth)' : false);
const sha40 = (b) => createHash('sha256').update(b).digest('hex').slice(0, 40);

async function session(srv, { files, kv, o = {} }) {
  const c = patient(new Controller({ key: srv.apiKey, site: srv.site, apiUrl: 'https://api.test', modelsUrl: 'https://cdn.test/models', fetch: srv.fetch,
    files, kv, engine, trustedKeys: [srv.trustedKey], turnstile: srv.turnstile, autoSend: false, ...o }));
  await c.init();
  return c;
}
// the builds a store holds files of
async function buildsIn(files) { return [...new Set((await files.list()).map((x) => buildOf(x.path)))].sort(); }
function noise(n, seed = 1) {
  const out = new Float32Array(n);
  let x = seed;
  for (let i = 0; i < n; i++) { x = (x * 1103515245 + 12345) >>> 0; out[i] = ((x / 2 ** 32) - 0.5) * 0.05; }
  return out;
}
async function take(c) {
  await c.start({ context: 'c16_l64', sampleRate: 16000, heads: ['log_probs'] });
  const pcm = noise(16000);
  let n = 0;
  for (let i = 0; i < pcm.length; i += 1600) n += (await c.push(pcm.slice(i, i + 1600))).chunks.length;
  n += (await c.finish()).chunks.length;
  return n;
}
// a CDN that holds every answer for `build` until released
function gate(srv, build) {
  let open = null;
  const shut = new Promise((r) => { open = r; });
  let held = 0;
  const fetch = async (url, init) => {
    if (String(url).includes(`/${build}/`)) { held++; await shut; }
    return srv.fetch(url, init);
  };
  return { fetch, release: () => open(), held: () => held };
}

for (const [name, B, why] of [['another key', () => dirB, skipKey], ['the same key, another build', () => null, skip]]) {
  test(`a p1 install, then a p2 build of the same paths (${name}): no failure, the old model works during the download, the switch after a trial open`, { skip: why }, async () => {
    const extra = B() ? { dir: B() } : derivedBuild(dir, 'p3a-update');
    const srv = await fakeServer({ cdnDir: dir, builds: [extra] });
    const [a, b] = srv.builds;
    const files = new MemoryFiles(), kv = new MemoryKV();
    const one = await session(srv, { files, kv });
    assert.equal((await one.openModel()).build, a.build);
    assert.deepEqual(await buildsIn(files), [a.build], 'every file under its build');
    await one.close();
    // p2: the config names b; its files are held at the CDN while the page uses a
    srv.serve(b.build);
    const g = gate(srv, b.build);
    const two = await session(srv, { files, kv, o: { fetch: g.fetch } });
    const leasesBefore = (srv.state.leasedBuilds || []).length;
    const info = await two.openModel();
    assert.equal(info.build, a.build, 'the build on the device opens at once');
    assert.ok(await take(two) > 0, 'and takes while the new one downloads');
    assert.ok(g.held() > 0, 'the new build is downloading');
    assert.deepEqual((srv.state.leasedBuilds || []).slice(leasesBefore), [], 'no lease of the new build while it downloads');
    g.release();
    await two._ahead.p;
    const cdnForms = (await files.list()).filter((x) => buildOf(x.path) === b.build && x.form === QLC.FORM_CDN && !x.path.includes('.part.'));
    assert.ok(cdnForms.length >= 6, 'its files stay in their CDN form, in its own names');
    // (section 44: its window between takes leases it and installs what the Core lets beside the open a, then a's lease
    // is back)
    await quiet(two);
    assert.ok(await take(two) > 0, 'the old model still takes');
    // the next model(): b's trial (its kept lease, no request; the install left, the open, one chunk), then b is the
    // model, and a's files go
    const switched = await two.openModel();
    assert.equal(switched.build, b.build);
    assert.equal(switched.bytesDownloaded, 0, 'nothing downloaded at the switch');
    assert.ok(await take(two) > 0);
    assert.deepEqual(await buildsIn(files), [b.build], 'the build no longer named is dropped once the new one is current');
    assert.equal(two.state.get(`manifest:${a.build}`), null);
    assert.deepEqual(two.state.get('files.current').build, b.build);
    await two.close();
    // a third page opens b with nothing to download and no repair
    const three = await session(srv, { files, kv });
    const r3 = await three.openModel();
    assert.equal(r3.build, b.build);
    assert.equal(r3.bytesDownloaded, 0);
    await three.close();
  });
}

test('a new build that fails its trial open is not taken: the old one opens again, one report, no trial until the config names another', { skip }, async () => {
  const B = derivedBuild(dir, 'p3a-bad'), C = derivedBuild(dir, 'p3a-next');
  const srv = await fakeServer({ cdnDir: dir, builds: [B, C] });
  const [a, b, c3] = srv.builds;
  const files = new MemoryFiles(), kv = new MemoryKV();
  const one = await session(srv, { files, kv });
  await one.openModel();
  await one.close();
  srv.serve(b.build);
  const two = await session(srv, { files, kv });
  // b's own files fail their tag at its open (a broken build, just installed): the Core's open fails for b only
  const opened = [];
  const real = two.core.openModel.bind(two.core);
  two.core.openModel = (man, o) => {
    const id = sha40(man);
    opened.push(id);
    if (id === b.build) throw new CoreError(QLC.E_FILE, 14, 'qlc_model_open');
    return real(man, o);
  };
  assert.equal((await two.openModel()).build, a.build, 'b downloads beside a');
  await quiet(two);
  const r = await two.openModel();
  assert.equal(r.build, a.build, 'b failed its trial: a opens again');
  assert.ok(await take(two) > 0, 'and takes');
  assert.ok(opened.includes(b.build), 'b was tried');
  assert.equal(two.state.get('update.bad').build, b.build, 'kept in the KV');
  // (section 44.4: the issue update_failed with the trial's code, once; never an error report)
  assert.deepEqual(updateIssues(srv, two).map((x) => [x.code, x.revision]), [['trial:open:file:14', b.manifest.version]], 'one issue');
  assert.equal(two.ql.errors.queue.filter((x) => x.stage === 'model_open' && x.code === 'none').length, 0, 'no error report');
  // the next model() of this page or the next: no trial of b
  opened.length = 0;
  const leases = (srv.state.leasedBuilds || []).length;
  assert.equal((await two.openModel()).build, a.build);
  assert.ok(!opened.includes(b.build), 'not tried again');
  assert.ok(!(srv.state.leasedBuilds || []).slice(leases).includes(b.build), 'not leased again');
  await two.close();
  // the config names another build: that one is tried (and taken)
  srv.serve(c3.build);
  const three = await session(srv, { files, kv });
  assert.equal((await three.openModel()).build, a.build);
  await quiet(three);
  assert.equal((await three.openModel()).build, c3.build);
  await three.close();
});

for (const [name, B, why] of [['another key: QLC_E_LEASE, detail key_id', () => dirB, skipKey], ['the same key: the Core opens it with no new lease', () => null, skip]]) {
  test(`the Core holding another build's lease, an update's (${name}): the open leases its own build only when the Core refuses it, then opens; a lease that cannot be had is the open's error`, { skip: why }, async () => {
    const extra = B() ? { dir: B() } : derivedBuild(dir, 'p3a-lease');
    const srv = await fakeServer({ cdnDir: dir, builds: [extra] });
    const [a, b] = srv.builds;
    const files = new MemoryFiles(), kv = new MemoryKV();
    const c = await session(srv, { files, kv });
    await c.openModel();
    // an update leased b while a is open (b's manifest stored, as its download stores it)
    const srcB = { build: b.build, version: b.manifest.version, modelId: b.manifest.model_id, keyId: b.manifest.encryption.key_id, pin: null };
    await c._manifest(srcB, `https://cdn.test/models/Quran-Lab/v4-test/${b.build}/sdk/${b.manifest.model_id}/`);
    await c._lease(srcB);
    assert.equal(c.leaseInfo.build, b.build);
    // a's next open (a context's, a rate's)
    const refused = [];
    const open = c.core.openModel.bind(c.core);
    c.core.openModel = (m, o) => { try { return open(m, o); } catch (e) { refused.push(e.detailName); throw e; } };
    c.core.closeModel();
    c.model.rate = 0;
    const before = (srv.state.leasedBuilds || []).length;
    await c.warm({ context: 'c16_l64', sampleRate: 16000 });
    const again = (srv.state.leasedBuilds || []).slice(before);
    if (B()) {
      assert.deepEqual(refused, ['key_id'], 'refused for the lease of another key');
      // (section 44.6.4: a's kept lease put back, with no request)
      assert.deepEqual(again, [], 'the kept lease of a put back: no request');
      assert.equal(c.leaseInfo.build, a.build);
    } else assert.deepEqual([refused, again], [[], []], 'opened under the same key with no new lease');
    assert.ok(await take(c) > 0);
    if (B()) {
      // the server no longer leases a: the open fails with the lease's error, never model_invalid
      await c._lease(srcB);
      c.core.closeModel();
      c.model.rate = 0;
      c.model.leased = false;
      srv.state.unleased = [a.build];
      c._keptRefused.add(a.build); // (a's kept lease refused at its put-back: the server is asked, 44.5 item 3)
      let code = null;
      try { await c.warm({ context: 'c16_l64', sampleRate: 16000 }); } catch (e) { code = errorOf(e).code; }
      assert.equal(code, 'model_unavailable');
    }
    await c.close();
  });
}

test('an install the Core refuses beside the open model (QLC_E_BUSY) is "not now": while a take runs the file waits in its CDN form; with none the model is closed, installed and opened again', { skip }, async () => {
  const srv = await fakeServer({ cdnDir: dir });
  const files = new MemoryFiles(), kv = new MemoryKV();
  const c = await session(srv, { files, kv });
  await c.openModel();
  const tok = srv.manifest.files.find((f) => f.role === 'tokens');
  const dev = inBuild(srv.build, tok.decoded.path), cdn = dev;
  // the device form of a file of the open model's build (context *) is gone: prefetch() gets it again
  await files.drop(QLC.FORM_DEVICE, dev);
  // a take runs: the Core refuses the install (busy), the call still succeeds, the take goes on
  await c.start({ context: 'c16_l64', sampleRate: 16000 });
  const fails = srv.state.events.length;
  const p = await c.prefetch();
  assert.equal(p.complete, true);
  assert.equal(await files.has(QLC.FORM_DEVICE, dev), false, 'not installed while the take runs');
  assert.equal(await files.has(QLC.FORM_CDN, cdn), true, 'in place in its CDN form');
  await c.push(noise(16000));
  await c.finish();
  assert.equal(srv.state.events.length, fails);
  const d = Object.values(c.state.get('telemetry.days'))[0];
  assert.ok(!(d.downloads || []).some((x) => x.failed > 0), 'no failed download counted');
  // no take: prefetch() installs it, the model closed and opened again around the install
  const downloads = srv.state.downloads;
  await c.prefetch();
  assert.equal(await files.has(QLC.FORM_DEVICE, dev), true, 'installed');
  assert.equal(await files.has(QLC.FORM_CDN, cdn), false);
  assert.equal(srv.state.downloads, downloads, 'from the CDN form kept: nothing downloaded');
  assert.ok(await take(c) > 0, 'the model takes after');
  await c.close();
});

test('kept blocks are a build\'s and a file\'s (path and SHA-256): another build\'s blocks at the same path are never joined; 4.0.x blocks that make another file are fetched again whole in the same call', { skip }, async () => {
  const B = derivedBuild(dir, 'p3a-blocks');
  const srv = await fakeServer({ cdnDir: dir, builds: [B] });
  srv.state.ranges = true; // (the CDN answers a Range with 206, as production's)
  const [a, b] = srv.builds;
  const big = [...srv.manifest.files].sort((x, y) => y.size - x.size)[0];
  const sha16 = String(big.sha256).slice(0, 16);
  const files = new MemoryFiles(), kv = new MemoryKV();
  const c = await session(srv, { files, kv, o: { download: { blockBytes: 65536 } } });
  // what a 4.0.x download left at the file's path: blocks of another file (not these bytes), and its record
  const junk = new Uint8Array(65536).fill(7);
  for (let i = 0; i < 3; i++) await files.put(QLC.FORM_CDN, `${big.path}.part.${i}`, junk);
  c.state.set(`part:${big.path}`, { size: big.size, block: 65536, n: 3, validator: null });
  const info = await c.openModel();
  assert.equal(info.build, a.build, 'the model opens: no checksum_mismatch');
  const asked = srv.state.requests.filter((r) => r.path.endsWith(`/${big.path}`));
  assert.equal(asked.at(-1).headers.range, undefined, `the file asked again whole, in the same call: ${JSON.stringify(asked.map((x) => x.headers.range || null))}`);
  assert.equal(c.state.get(`part:${big.path}`), null, 'the 4.0.x record is gone');
  assert.equal((await files.list()).filter((x) => x.path.includes('.part.')).length, 0, 'and every block');
  // a's keyed record names a's build, path and SHA-256: b's file at the same path never reads it
  const ka = c._keepOf(big, a.build), kb = c._keepOf(big, b.build);
  assert.equal(ka.key, inBuild(a.build, `${big.path}#${sha16}`));
  assert.notEqual(ka.key, kb.key);
  assert.equal(c._blockName(ka, 2), inBuild(a.build, `${big.path}.part.2`));
  await c.close();
});

test('the Core\'s view of the store names every file in the build the controller set; a stop removes every build\'s device forms', async () => {
  const files = new MemoryFiles();
  const st = { get: () => null, set() {}, m: new Map() };
  const A = 'a'.repeat(40), B = 'b'.repeat(40);
  const w = new WithCoreFiles(files, st);
  w.at(A);
  assert.equal(w.write(QLC.FORM_DEVICE, 'x/y.bin', 0, Uint8Array.of(1, 2)), true);
  assert.equal(w.commit(QLC.FORM_DEVICE, 'x/y.bin'), true);
  assert.equal(w.size(QLC.FORM_DEVICE, 'x/y.bin'), 2);
  w.at(B);
  assert.equal(w.size(QLC.FORM_DEVICE, 'x/y.bin'), -1, 'another build: another name');
  w.at(A, true);
  assert.equal(w.size(QLC.FORM_DEVICE, 'x/y.bin'), -1, 'the 4.0.x names are the paths alone');
  assert.equal(files.size(QLC.FORM_DEVICE, inBuild(A, 'x/y.bin')), 2);
  await new BuildView(() => files, B).put(QLC.FORM_DEVICE, 'x/y.bin', Uint8Array.of(9));
  assert.deepEqual([...(await files.get(QLC.FORM_DEVICE, inBuild(B, 'x/y.bin')))], [9]);
  w.remove(QLC.FORM_DEVICE, null);
  assert.equal((await files.list()).length, 0, 'every build\'s device forms');
  assert.equal(buildOf(inBuild(A, 'x')), A);
  assert.equal(buildOf('x/y.bin'), null);
  assert.equal(buildOf(`${A}x`), null);
});

test('otherLease and buildFailure: what re-leases, and what marks a build not taken', () => {
  assert.equal(otherLease(new CoreError(QLC.E_LEASE, 6, 'qlc_model_open')), true, 'key_id');
  assert.equal(otherLease(new CoreError(QLC.E_LEASE, 5, 'qlc_model_open')), true, 'build');
  assert.equal(otherLease(new CoreError(QLC.E_LEASE, 12, 'qlc_model_open')), false, 'site');
  assert.equal(otherLease(new CoreError(QLC.E_FILE, 14, 'qlc_model_open')), false);
  // (only the build's own files or manifest, on the Core's raw status, even through _coreError)
  assert.equal(buildFailure(new CoreError(QLC.E_FILE, 14, 'qlc_model_open')), true);
  assert.equal(buildFailure(new CoreError(QLC.E_MANIFEST, 0, 'qlc_model_open')), true);
  for (const s of [QLC.E_ENGINE, QLC.E_NOMEM, QLC.E_STORAGE, QLC.E_NEEDS_CONNECTION, QLC.E_LEASE, QLC.E_BUSY]) assert.equal(buildFailure(new CoreError(s, 0, 'x')), false, String(s));
  const c = new Controller({ key: 'qlk_v1_x', site: 'https://app.example', files: new MemoryFiles(), kv: new MemoryKV(), engine: {} });
  assert.equal(buildFailure(c._coreError(new CoreError(QLC.E_LEASE, 8, 'qlc_model_open'), 'open')), false, 'E_LEASE expired, engine_failed in the catalogue');
  assert.equal(buildFailure(c._coreError(new CoreError(QLC.E_NOMEM, 0, 'qlc_model_open'), 'open')), false, 'E_NOMEM');
  assert.equal(buildFailure(c._coreError(new CoreError(QLC.E_FILE, 14, 'qlc_model_open'), 'open')), true, 'E_FILE through _coreError');
  assert.ok(BLANK_TAKE > 2 ** 40 && BLANK_TAKE < Number.MAX_SAFE_INTEGER);
});

test('the whole-file retry after kept blocks that make another file is at most one per call: a file still not the signed bytes fails, with no third request', async () => {
  const S = 3 * 65536, BLK = 65536, A = 'cdn.quranlab.ai';
  const good = Uint8Array.from({ length: S }, (_, i) => (i * 13) & 255);
  const f = { path: 'w.qle', size: S, sha256: createHash('sha256').update(good).digest('hex'), encoding: 'plain' };
  for (const bad of [false, true]) {
    const files = new MemoryFiles(), kv = new MemoryKV();
    const c = patient(new Controller({ key: 'qlk_v1_apps-one_aaaaaaaaaaaaaaaaaaaaaa', site: 'https://app.example', files, kv,
      download: { pausesMs: [1, 1, 1, 1, 1], hedgeMs: 0, blockBytes: BLK }, endpoints: { hosts: { models: [A] } } }));
    c.state = await StateStore.open(kv);
    c.state.set('manifest:b1', JSON.stringify({ version: '4.1.0', files: [] }));
    // two blocks a 4.0.x download kept at this path, of another file
    for (const i of [0, 1]) await files.put(QLC.FORM_CDN, `w.qle.part.${i}`, new Uint8Array(BLK).fill(9));
    c.state.set('part:w.qle', { size: S, block: BLK, n: 2, validator: null });
    // the CDN: the signed bytes, or (bad) other bytes every time
    const body = bad ? good.map((x) => x ^ 1) : good;
    const asked = [];
    c.ql = { modelHeaders: async () => ({}), noteModelServed() {}, noteModelRefusal() {}, telemetry: null, flags: {},
      rawFetch: async (u, init) => {
        const range = init.headers.range || null;
        asked.push(range);
        const lo = range ? Number(/^bytes=(\d+)-/.exec(range)[1]) : 0;
        return lo ? new Response(body.slice(lo), { status: 206, headers: { 'content-range': `bytes ${lo}-${S - 1}/${S}` } }) : new Response(body.slice(), { status: 200 });
      } };
    const out = await c._fetchEntry(`https://${A}/m/`, f, { build: 'b1' }).then(() => 'ok', (e) => e.code);
    assert.deepEqual(asked, [`bytes=${2 * BLK}-`, null], `${bad ? 'bad' : 'good'} CDN: the kept blocks resumed, then the whole file once, and nothing more`);
    assert.equal(out, bad ? 'checksum_mismatch' : 'ok');
    if (!bad) sameBytes(await files.get(QLC.FORM_PLAIN, inBuild('b1', 'w.qle')), good, 'the file in its build');
    assert.equal((await files.list()).filter((x) => x.path.includes('.part.')).length, 0, 'no block left');
    // a file with no kept blocks that is not the signed bytes: one request, no retry
    if (bad) {
      asked.length = 0;
      const again = await c._fetchEntry(`https://${A}/m/`, f, { build: 'b1' }).then(() => 'ok', (e) => e.code);
      assert.deepEqual([again, asked], ['checksum_mismatch', [null]]);
    }
  }
});

// #11
const srcOf = (x) => ({ build: x.build, version: x.manifest.version, modelId: x.manifest.model_id, keyId: x.manifest.encryption.key_id, pin: null });
const named = (c, x) => { c.ql.config = { ...c.ql.config, recommended: { ...c.ql.config.recommended, revision: x.build, version: x.manifest.version, key_id: x.manifest.encryption.key_id } }; };

test('a background download replaced by one for another build is cancelled and waited for: nothing of it is stored after', { skip }, async () => {
  const srv = await fakeServer({ cdnDir: dir, builds: [derivedBuild(dir, 'p3a-b9'), derivedBuild(dir, 'p3a-c9')] });
  const [, b, c3] = srv.builds;
  const files = new MemoryFiles(), kv = new MemoryKV();
  const g = gate(srv, b.build);
  const c = await session(srv, { files, kv, o: { fetch: g.fetch } });
  try {
    await c.openModel();
    named(c, b);
    c._updateAhead(srcOf(b));
    const first = c._ahead;
    for (let i = 0; i < 200 && !g.held(); i++) await new Promise((r) => setTimeout(r, 10));
    named(c, c3);
    c._updateAhead(srcOf(c3));
    const cancelled = first.cancel.on;
    g.release();
    await c._ahead.p;
    await first.p;
    assert.equal(cancelled, true, 'the first download is cancelled');
    assert.ok(!(await files.list()).some((x) => buildOf(x.path) === b.build && x.form === QLC.FORM_CDN && !x.path.includes('.part.')), 'nothing of b stored');
  } finally {
    g.release();
    await c._stopResume();
    await c.close();
  }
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

test('a build another page of the site has open is never swept when this page takes a new build; it goes once that page closes it', { skip }, async () => {
  const srv = await fakeServer({ cdnDir: dir, builds: [derivedBuild(dir, 'p3a-tabs')] });
  const [a, b] = srv.builds;
  const files = new MemoryFiles(), kv = new MemoryKV(), locks = fakeLocks();
  const one = await session(srv, { files, kv, o: { locks } });
  assert.equal((await one.openModel()).build, a.build);
  srv.serve(b.build);
  const two = await session(srv, { files, kv, o: { locks } });
  await two.openModel();
  await quiet(two);
  assert.equal((await two.openModel()).build, b.build, 'the second page takes b');
  assert.ok((await files.list()).some((x) => buildOf(x.path) === a.build && x.form === QLC.FORM_DEVICE), 'a stays while the first page has it open');
  assert.ok(await take(one) > 0, 'the first page still takes on a');
  await one.close();
  await two.openModel();
  assert.ok(!(await files.list()).some((x) => buildOf(x.path) === a.build), 'a goes once no page has it open');
  await two.close();
});

test('a 200 whole answer to a resume replaces the kept bytes: a file that is still not the signed bytes is not asked again', async () => {
  const S = 3 * 65536, BLK = 65536, A = 'cdn.quranlab.ai';
  const good = Uint8Array.from({ length: S }, (_, i) => (i * 13) & 255);
  const f = { path: 'w.qle', size: S, sha256: createHash('sha256').update(good).digest('hex'), encoding: 'plain' };
  const files = new MemoryFiles(), kv = new MemoryKV();
  const c = patient(new Controller({ key: 'qlk_v1_apps-one_aaaaaaaaaaaaaaaaaaaaaa', site: 'https://app.example', files, kv,
    download: { pausesMs: [1, 1, 1, 1, 1], hedgeMs: 0, blockBytes: BLK }, endpoints: { hosts: { models: [A] } } }));
  c.state = await StateStore.open(kv);
  c.state.set('manifest:b1', JSON.stringify({ version: '4.1.0', files: [] }));
  const keep = c._keepOf(f, 'b1');
  for (const i of [0, 1]) await files.put(QLC.FORM_CDN, c._blockName(keep, i), good.slice(i * BLK, (i + 1) * BLK));
  c.state.set(`part:${keep.key}`, { size: S, block: BLK, n: 2, validator: null });
  const bad = good.map((x) => x ^ 1), asked = [];
  // a server that ignores Range: the whole file, 200, and not the signed bytes
  c.ql = { modelHeaders: async () => ({}), noteModelServed() {}, noteModelRefusal() {}, telemetry: null, flags: {},
    rawFetch: async (u, init) => { asked.push(init.headers.range || null); return new Response(bad.slice(), { status: 200 }); } };
  const out = await c._fetchEntry(`https://${A}/m/`, f, { build: 'b1' }).then(() => 'ok', (e) => e.code);
  assert.deepEqual([out, asked], ['checksum_mismatch', [`bytes=${2 * BLK}-`]], 'one request: the kept bytes were replaced, no retry for them');
});
