// 4.1.0, under section 44 (UPDATE_41.md): an update's trial never costs the learner the build on
// the device, and nothing loops. The rules: a working model is never lost or deleted before a replacement opens; a
// transient condition (offline, quota or storage errors, E_NOMEM, a refused or expired lease) never marks a build bad
// and never leaves the learner without the old build; nothing downloads or leases in an unbounded loop. Through the real
// Core, the fake API and CDN serving the test build (a) and another build of it (b: the same files under a manifest
// signed again). Section 44's flow: b downloads beside a; a window between takes leases b and installs it, then puts a's
// lease back; the next model() makes b's trial (open, one warm chunk, close) on its kept lease, with no request.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeServer, derivedBuild } from './helpers/fake-api.mjs';
import { fakeOpfs, install, dom } from './helpers/fake-opfs.mjs';
import { MemoryKV, OpfsFiles, buildOf } from '../../sdk4/frame/stores.js';
import { QLC, CoreError } from '../../sdk4/frame/core.js';
import { HOLD_S } from '../../sdk4/frame/update41.js';
import { skip, dir, H, session, take, failOpen, leasesOf, filesAsked, quiet, prepared, updateIssues } from './helpers/update.mjs';

test('a storage failure while the trial installs the new build (quota) never moves the page to memory: not now, a hold; the old build opens from OPFS, and later offline too', { skip }, async () => {
  let armed = false, b = null;
  const fs = fakeOpfs({ fault: (op, name) => (armed && op === 'sync.write' && b && name.startsWith(`2_${b}%2F`) ? dom('QuotaExceededError', 'The quota has been exceeded.') : null) });
  const restore = install(fs);
  try {
    const srv = await fakeServer({ cdnDir: dir, builds: [derivedBuild(dir, 'p3a-next')] });
    const p = { srv, a: srv.builds[0], b: srv.builds[1], kv: new MemoryKV() };
    // (each page its own OPFS store, as a page load)
    const opfsPage = async (extra = {}) => session(p.srv, { files: await OpfsFiles.create('quranlab-sdk4.trial'), kv: p.kv, o: extra });
    const one = await opfsPage();
    assert.equal((await one.openModel()).build, p.a.build);
    await one.close();
    // b downloaded beside a; its window leases it (b has a's key: the Core keeps its install for no model open,
    // QLC_E_BUSY, not now with no hold, 44.7)
    p.srv.serve(p.b.build);
    b = p.b.build;
    const two = await opfsPage();
    await two.openModel();
    await quiet(two);
    assert.deepEqual([two.lastTrial.stage, two.lastTrial.error.core_status, two.lastTrial.hold_s], ['install', QLC.E_BUSY, 0]);
    await two.close();
    // the trial at the next open installs b's device forms into a full store
    armed = true;
    const three = await opfsPage();
    const r = await three.openModel();
    assert.equal(three.o.files.kind, 'opfs', 'never moved to memory for a trial');
    assert.equal(r.build, p.a.build, 'the old build, from OPFS');
    assert.deepEqual([three.lastTrial.stage, three.lastTrial.expected], ['install', 'not_now']);
    assert.equal((three.state.get('update.hold') || {}).build, b, `a hold: the not-now came after b's lease (${JSON.stringify(three.lastTrial)})`);
    assert.equal(three.state.get('update.bad'), null, 'storage is no fault of the build');
    assert.equal(three.state.get('files.current').build, p.a.build);
    assert.ok(await take(three) > 0);
    await three.close();
    // the next page, offline: the old build opens from OPFS with no download
    armed = false;
    p.srv.state.offline = true;
    const four = await opfsPage();
    const r4 = await four.openModel();
    assert.equal(r4.build, p.a.build);
    assert.equal(r4.bytesDownloaded, 0);
    await four.close();
  } finally { restore(); }
});

test('a server that refuses the new build\'s lease costs one download and one lease attempt per wait of its own row: its downloaded files are kept, never fetched again', { skip }, async () => {
  const p = await prepared({ beforeTwo: (srv) => { srv.state.unleased = [srv.builds[1].build]; } });
  const asked = filesAsked(p.srv, p.b.build);
  assert.ok(asked > 0, 'b was downloaded beside a');
  assert.equal(leasesOf(p.srv, p.b.build), 1, 'its window asked its lease once');
  for (let i = 0; i < 4; i++) {
    const c = await p.page();
    assert.equal((await c.openModel()).build, p.a.build, `page ${i + 3}: the old build`);
    await quiet(c);
    await c.close();
  }
  assert.equal(filesAsked(p.srv, p.b.build), asked, 'b\'s files never asked again');
  assert.equal(leasesOf(p.srv, p.b.build), 1, 'b not asked again within its row\'s wait (600 to 1,800 s)');
  const c = await p.page();
  assert.ok((await c.o.files.list()).some((x) => buildOf(x.path) === p.b.build && x.form === QLC.FORM_CDN), 'b\'s CDN forms are still on the device');
  const row = c.state.get('update.row');
  assert.equal(row.build, p.b.build);
  assert.ok(row.at - Date.now() >= 590_000 && row.at - Date.now() <= 1_800_000, 'the new build\'s own row: a draw of 600 to 1,800 s');
  assert.equal(c.leaseRow.n, 0, 'never the build in use\'s row');
  await c.close();
});

test('an ahead download that keeps failing (the CDN serves bytes that are not the signed ones) is tried at most once a day, the start\'s resume included', { skip }, async () => {
  let big = null;
  const p = await prepared({ downloadB: false, fetchFor: (srv) => async (url, init) => {
    const r = await srv.fetch(url, init);
    if (!big || !String(url).includes(`/${srv.builds[1].build}/`) || !String(url).endsWith(`/${big}`) || r.status >= 300) return r;
    const body = new Uint8Array(await r.arrayBuffer());
    body[body.length >> 1] ^= 0xff;
    return new Response(body, { status: r.status, headers: r.headers });
  } });
  big = [...p.srv.manifest.files].sort((x, y) => y.size - x.size)[0].path;
  for (let i = 0; i < 4; i++) {
    const c = await p.page();
    assert.equal((await c.openModel()).build, p.a.build);
    await quiet(c);
    if (c._resuming) await c._resuming;
    await c.close();
  }
  const bad = p.srv.state.requests.filter((r) => r.path.endsWith(`/${p.b.build}/sdk/${p.b.manifest.model_id}/${big}`)).length;
  assert.ok(bad <= 2, `the bad file asked ${bad} times over four page loads`);
});

test('a refused lease of the new build leaves the old build\'s lease alone: past its exp the old build is leased again and opens; nothing is put back', { skip }, async () => {
  const clock = { off: 0 };
  const o = { clock: () => Date.now() + clock.off, coreClock: { wall: () => Date.now() + clock.off, boot: () => performance.now() + clock.off } };
  const p = await prepared({ o, srvOpts: { now: () => Math.floor((Date.now() + clock.off) / 1000) } });
  // 25 hours on: a's lease and b's kept one are past their exp; the server no longer leases b
  clock.off = 25 * H;
  p.srv.state.unleased = [p.b.build];
  const c = await p.page();
  const leases = leasesOf(p.srv, p.a.build), leasesB = leasesOf(p.srv, p.b.build);
  const r = await c.openModel();
  assert.equal(r.build, p.a.build, 'the old build opens');
  assert.equal(leasesOf(p.srv, p.a.build), leases + 1, 'a leased again');
  assert.equal(leasesOf(p.srv, p.b.build), leasesB, 'no request for b at the app\'s open');
  await quiet(c);
  assert.equal(leasesOf(p.srv, p.b.build), leasesB + 1, 'b\'s window asked its lease, refused');
  assert.equal(c._coreBuild, p.a.build, 'the Core still holds a\'s lease: nothing to put back');
  assert.ok(c.core.tick().valid);
  assert.ok(await take(c) > 0);
  await c.close();
});

for (const [name, err] of [['E_NOMEM (a phone short of memory)', () => new CoreError(QLC.E_NOMEM, 0, 'qlc_model_open')],
  ['E_LEASE expired', () => new CoreError(QLC.E_LEASE, 8, 'qlc_model_open')], ['E_ENGINE', () => new CoreError(QLC.E_ENGINE, 0, 'qlc_model_open')]]) {
  test(`a trial open that fails with ${name} never marks the new build bad: not now, a hold, a's lease back; the old build opens`, { skip }, async () => {
    const p = await prepared();
    const c = await p.page();
    failOpen(c, p.b.build, err);
    const t0 = Date.now();
    assert.equal((await c.openModel()).build, p.a.build);
    assert.equal(c.state.get('update.bad'), null);
    assert.equal(c.lastTrial.stage, 'open');
    const hold = c.state.get('update.hold');
    assert.ok(hold && hold.build === p.b.build && hold.until - t0 >= HOLD_S * 1000 - 5000, 'held 6 hours');
    assert.equal(c._coreBuild, p.a.build, 'a\'s lease is back');
    assert.ok(await take(c) > 0);
    await c.close();
  });
}

test('a build marked bad is still opened when the manifest of the old build is refused (a transient failure of the old build is its error)', { skip }, async () => {
  const p = await prepared();
  const c = await p.page();
  c.state.set('update.bad', { build: p.b.build, version: p.b.manifest.version, at: Date.now() });
  failOpen(c, p.a.build, () => new CoreError(QLC.E_MANIFEST, 0, 'qlc_model_open'));
  const r = await c.openModel();
  assert.equal(r.build, p.b.build, 'never fail while one of them opens');
  await c.close();
});

test('with another build open and no folder for the new one in the config, neither model() nor prefetch() leases it', { skip }, async () => {
  let noFolder = null;
  const p = await prepared({ downloadB: false, srvOpts: { configPatch: (cfg) => {
    if (cfg.recommended.revision === noFolder) { delete cfg.recommended.model; delete cfg.recommended.folder; }
    return cfg;
  } } });
  noFolder = p.b.build;
  const c = await p.page();
  assert.equal((await c.openModel()).build, p.a.build, 'the old build opens; the new one waits');
  await quiet(c);
  assert.equal(leasesOf(p.srv, p.b.build), 0, 'b not leased by model()');
  const pre = await c.prefetch();
  assert.equal(pre.complete, false, 'prefetch() defers');
  assert.equal(leasesOf(p.srv, p.b.build), 0, 'b not leased by prefetch()');
  assert.ok(await take(c) > 0, 'the open model is untouched');
  await c.close();
});

test('a new build whose files fail their tag at the trial open, just installed by its trial, is failed: reported once as trial:open:file:14, never downloaded again; the old build opens', { skip }, async () => {
  const p = await prepared();
  const c = await p.page();
  failOpen(c, p.b.build, () => new CoreError(QLC.E_FILE, 14, 'qlc_model_open'));
  const before = p.srv.state.downloads;
  const r = await c.openModel();
  assert.equal(r.build, p.a.build);
  assert.equal(p.srv.state.downloads, before, 'no download inside the trial');
  const bad = c.state.get('update.bad');
  assert.deepEqual([bad.build, bad.stage, bad.code, bad.reported], [p.b.build, 'open', 'trial:open:file:14', true], 'its own files failed after a fresh install: failed');
  const issues = updateIssues(p.srv, c);
  assert.deepEqual(issues.map((x) => [x.code, x.revision]), [['trial:open:file:14', p.b.manifest.version]], `one issue update_failed (${JSON.stringify({ on: c.ql.issuesOn, flags: c.ql.flags, q: c.state.get('issues.queue') })})`);
  assert.ok(!(await c.o.files.list()).some((x) => buildOf(x.path) === p.b.build), 'b\'s files removed');
  await c.close();
  const d = await p.page();
  assert.equal((await d.openModel()).build, p.a.build);
  await quiet(d);
  assert.equal(p.srv.state.downloads, before, 'never downloaded again while the config names it');
  assert.equal(updateIssues(p.srv, d).length, 1, 'reported once');
  await d.close();
});

test('an optional file the old build lacks does not stop it being the fallback: the CDN down, the old build opens without it', { skip }, async () => {
  const p = await prepared({ downloadB: false, fetchFor: (srv) => async (url, init) => {
    if (String(url).startsWith('https://cdn.test/models/')) throw new TypeError('fetch failed');
    return srv.fetch(url, init);
  } });
  const c = await p.page();
  // an optional file of a (a recited index the config's flags now want) that a never installed
  const real = c._needed.bind(c);
  const extra = { path: 'recited.qlr.qle', size: 1000, sha256: '0'.repeat(64), encoding: 'qle1', role: 'recited', need: 'optional', context: '*', platforms: '*',
    decoded: { path: 'recited.qlr', size: 900, sha256: '1'.repeat(64) } };
  c._needed = (m, ctx, opt) => [...real(m, ctx, opt), ...(m.revision === p.a.manifest.revision ? [extra] : [])];
  const r = await c.openModel();
  assert.equal(r.build, p.a.build, 'the old build opens without its optional file');
  assert.ok(await take(c) > 0);
  await c.close();
});
