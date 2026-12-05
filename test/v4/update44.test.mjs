// SDK 4.1.0, contract section 44 (UPDATE_41.md), web: what the frame's update does, through the real Core against the
// fake API and CDN serving the test build (a) and another build of it (b). One test per rule of section 44 the first
// version of the web update missed:
//   44.5    the build in use's lease kept (its bytes) and put back with no network after a window that leased b
//   44.3    no request at the app's open: b's trial runs at model() only on its kept lease; the sentinel around it
//   44.6.2  the hold after a not-now that followed b's lease; none after a take (44.7)
//   44.4    the sentinel's deaths: one is not now with a hold, two fail the build (trial:<stage>:crash, once)
//   44.6.6  an attempt for b is never told to the Core and never enters the build in use's row
//   44.4    a fetch's hash failure still sends its signal (the silent report of stage verify)
//   44.6.4  another build's lease at an open: the kept lease put back first; the server at most once per 30 minutes
//   44.6.5  the lease floor: no request within 30 minutes of a good lease while the kept one is valid
//   44.2.3  the switch: the record written and confirmed before anything of a goes; a record not confirmed is not now
//   44.3    what the trial leaves: no recited index, nothing of the runtime pointing at b
//   44.4    device forms refused when not fresh: not now, removed
//   44.6.1  the free checks first: offline or no room, no lease
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeServer } from './helpers/fake-api.mjs';
import { MemoryFiles, MemoryKV, buildOf } from '../../sdk4/frame/stores.js';
import { QLC, CoreError } from '../../sdk4/frame/core.js';
import { HOLD_S } from '../../sdk4/frame/update41.js';
import { errorOf } from '../../sdk4/frame/serve.js';
import { skip, skipKey, dir, dirB, H, sha40, session, take, failOpen, leasesOf, filesAsked, quiet, prepared, srcOf, updateIssues } from './helpers/update.mjs';

const keptOf = (c, b) => c._kept.get(b.build);
const modelKeys = (srv) => srv.state.requests.filter((r) => r.path === 'POST /v1/model-key').length;

test('44.5, the case iOS met: the window leases b and installs it beside the open a, then puts a\'s kept lease back with no request; a opens again with no request and no open refused for another build\'s lease', { skip: skipKey }, async () => {
  const srv = await fakeServer({ cdnDir: dir, builds: [{ dir: dirB }] });
  const [a, b] = srv.builds;
  const files = new MemoryFiles(), kv = new MemoryKV();
  const one = await session(srv, { files, kv });
  await one.openModel();
  await one.close();
  srv.serve(b.build);
  const two = await session(srv, { files, kv });
  assert.equal((await two.openModel()).build, a.build);
  assert.ok(keptOf(two, a) && keptOf(two, a).bytes.length > 100, 'a\'s lease kept, its bytes as the Core accepted them');
  await quiet(two);
  assert.equal(leasesOf(srv, b.build), 1, 'the window leased b');
  assert.ok((await files.list()).some((x) => buildOf(x.path) === b.build && x.form === QLC.FORM_DEVICE), 'and installed it');
  assert.equal(two._coreBuild, a.build, 'a\'s lease is back in the Core');
  assert.equal(two.core.tick().exp, keptOf(two, a).exp);
  assert.equal(two.state.get('update.window'), null);
  // a's next open (a context's, a rate's): no request, never refused for b's lease
  const refused = [];
  const open = two.core.openModel.bind(two.core);
  two.core.openModel = (m, o) => { try { return open(m, o); } catch (e) { refused.push(e.detailName); throw e; } };
  const before = modelKeys(srv);
  two.core.closeModel();
  two.model.rate = 0;
  await two.warm({ context: 'c16_l64', sampleRate: 16000 });
  assert.deepEqual([refused, modelKeys(srv) - before], [[], 0], 'opened on a\'s lease, put back, with no request');
  assert.ok(await take(two) > 0);
  await two.close();
});

test('44.3: no request at the app\'s open: b\'s trial runs at model() on its kept lease, offline, with the sentinel around its open and warm chunk; then the switch, and a goes', { skip }, async () => {
  const p = await prepared();
  const c = await p.page();
  p.srv.state.offline = true;
  const seen = [];
  const open = c.core.openModel.bind(c.core);
  c.core.openModel = (m, o) => { if (sha40(m) === p.b.build && !c.model) seen.push(['open', (p.kv.m.get('update.sentinel') || {}).stage, c.ql.modelBuild]); return open(m, o); };
  const start = c.core.startStream.bind(c.core);
  c.core.startStream = (mask, cb) => { if (!c.model) seen.push(['warm', (p.kv.m.get('update.sentinel') || {}).stage]); return start(mask, cb); };
  const before = modelKeys(p.srv);
  const r = await c.openModel();
  assert.equal(r.build, p.b.build, 'b passed its trial and opens');
  assert.equal(modelKeys(p.srv), before, 'no request');
  assert.deepEqual(seen.slice(0, 2), [['open', 'open', p.a.build], ['warm', 'warm']], 'the sentinel persisted before the open and before the warm chunk; the runtime still names a');
  assert.equal(p.kv.m.get('update.sentinel'), undefined, 'cleared after the close');
  assert.equal(p.kv.m.get('files.current').build, p.b.build, 'the record, written and read back');
  assert.ok(!(await c.o.files.list()).some((x) => buildOf(x.path) === p.a.build), 'a goes once b is current');
  assert.ok(await take(c) > 0);
  await c.close();
});

test('44.3: with no kept lease for b, model() opens a and asks nothing for b; the window between takes asks it after', { skip }, async () => {
  // (the second page offline: its window did not run, 44.6.1)
  const p = await prepared({ o: {}, beforeTwo: () => {} });
  const c0 = await p.page();
  c0._kept.delete(p.b.build);
  c0._save();
  await c0.close();
  const c = await p.page();
  assert.equal(keptOf(c, p.b), undefined);
  const before = leasesOf(p.srv, p.b.build);
  assert.equal((await c.openModel()).build, p.a.build);
  assert.equal(leasesOf(p.srv, p.b.build), before, 'nothing asked for b by model()');
  await quiet(c);
  assert.equal(leasesOf(p.srv, p.b.build), before + 1, 'the window asked it');
  assert.ok(keptOf(c, p.b), 'kept for the next open');
  await c.close();
});

test('44.6.2, 44.7: a not-now after b\'s lease holds b 6 hours (read back at the next start); a take that ends the window holds nothing, and the window comes again after it', { skip: skipKey }, async () => {
  const clock = { off: 0 };
  const o = { clock: () => Date.now() + clock.off, coreClock: { wall: () => Date.now() + clock.off, boot: () => performance.now() + clock.off } };
  const p = await prepared({ o, srvOpts: { now: () => Math.floor((Date.now() + clock.off) / 1000) }, downloadB: false, key: true });
  const two = await p.page();
  // the window's install meets a take: the take ends it between files, a's lease back before the take starts
  let slow = null, installs = 0;
  const wf = two._withFiles.bind(two);
  two._withFiles = async (build, fn, w) => {
    if (build === p.b.build && w && w.length) { installs++; if (installs === 1) await new Promise((r) => { slow = r; }); }
    return wf(build, fn, w);
  };
  assert.equal((await two.openModel()).build, p.a.build);
  for (let i = 0; i < 400 && !slow; i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(slow, 'the window is installing b');
  const started = take(two);
  await new Promise((r) => setTimeout(r, 20));
  slow();
  assert.ok(await started > 0, 'the take ran');
  assert.equal(two.lastTrial.stage, 'install');
  assert.equal(two.lastTrial.hold_s, 0, 'a take holds nothing');
  assert.equal(two.state.get('update.hold'), null);
  await quiet(two);
  assert.ok(installs > 1, 'the window came again after the take');
  // a not-now after b's lease: b's open runs out of memory at the next open
  await two.close();
  const three = await p.page();
  failOpen(three, p.b.build, () => new CoreError(QLC.E_NOMEM, 0, 'qlc_model_open'));
  assert.equal((await three.openModel()).build, p.a.build);
  assert.equal(three.state.get('update.hold').build, p.b.build);
  await three.close();
  // within the 6 hours: no trial, no lease of b
  clock.off = 5 * H;
  const four = await p.page();
  const tried = [];
  const open = four.core.openModel.bind(four.core);
  four.core.openModel = (m, oo) => { tried.push(sha40(m)); return open(m, oo); };
  assert.equal((await four.openModel()).build, p.a.build);
  await quiet(four);
  assert.ok(!tried.includes(p.b.build), 'held: no trial');
  await four.close();
  // past them: the trial, on b's kept lease (still valid), and b is taken
  clock.off = HOLD_S * 1000 + H;
  const five = await p.page();
  assert.equal((await five.openModel()).build, p.b.build, 'tried again after the hold, and taken');
  await five.close();
});

test('44.4: a page that died with the sentinel set: once is not now with a hold; twice fails the build, reported once as trial:<stage>:crash, and it is never downloaded again', { skip }, async () => {
  const p = await prepared();
  p.kv.m.set('update.sentinel', { build: p.b.build, version: p.b.manifest.version, stage: 'open', at: Date.now() });
  const c = await p.page();
  assert.deepEqual(c.state.get('update.deaths'), { build: p.b.build, n: 1 });
  assert.equal(c.state.get('update.sentinel'), null, 'counted and cleared at the start');
  assert.equal(c.state.get('update.hold').build, p.b.build, 'the first death: not now, a hold');
  assert.equal(c.state.get('update.bad'), null);
  assert.equal((await c.openModel()).build, p.a.build);
  await c.close();
  p.kv.m.set('update.sentinel', { build: p.b.build, version: p.b.manifest.version, stage: 'warm', at: Date.now() });
  const d = await p.page();
  const bad = d.state.get('update.bad');
  assert.deepEqual([bad.build, bad.code, bad.reported], [p.b.build, 'trial:warm:crash', true], 'the second: failed');
  const issues = updateIssues(p.srv, d);
  assert.deepEqual(issues.map((x) => [x.code, x.revision]), [['trial:warm:crash', p.b.manifest.version]]);
  assert.equal(d.ql.errors.queue.filter((x) => x.code === 'none' && x.stage === 'model_open').length, 0, 'never an error report');
  const asked = filesAsked(p.srv, p.b.build);
  assert.equal((await d.openModel()).build, p.a.build);
  await quiet(d);
  assert.equal(filesAsked(p.srv, p.b.build), asked, 'not downloaded again while the config names it');
  await d.close();
});

for (const [name, arm] of [['503 lease_unavailable', (srv) => { srv.state.leaseUnavailable = 1; }], ['403 lease_attestation_required', (srv) => { srv.state.plan = ['refuse']; }],
  ['404 build_unknown', (srv) => { srv.state.unleased = [srv.builds[1].build]; }]]) {
  test(`44.6.6: b's lease answered ${name}: not now, no report; never told to the Core (qlc_lease_attempt), the build in use's row and grace untouched`, { skip }, async () => {
    const p = await prepared({ downloadB: false });
    const c = await p.page();
    const attempts = [];
    const la = c.core.leaseAttempt.bind(c.core);
    c.core.leaseAttempt = (x) => { attempts.push(x); return la(x); };
    assert.equal((await c.openModel()).build, p.a.build);
    const grace = JSON.stringify(c.core.leaseGrace());
    arm(p.srv);
    await quiet(c);
    assert.equal(c.lastTrial.expected, 'not_now');
    assert.equal(c.lastTrial.hold_s, 0, 'no hold: the Core never accepted b\'s lease');
    assert.deepEqual(attempts, [], 'nothing told to the Core');
    assert.equal(c.leaseRow.n, 0, 'the build in use\'s row untouched');
    assert.equal(JSON.stringify(c.core.leaseGrace()), grace);
    assert.equal(c.state.get('update.row').build, p.b.build, 'b\'s own row');
    assert.equal((c.state.get('issues.queue') || []).filter((x) => x.kind === 'update_failed').length, 0);
    assert.equal(c._coreBuild, p.a.build);
    await c.close();
  });
}

test('44.4: a fetch of b whose bytes are not the signed ones is not now, and its security signal still goes out (the silent report of stage verify, reason hash)', { skip }, async () => {
  let big = null;
  const p = await prepared({ downloadB: false, fetchFor: (srv) => async (url, init) => {
    const r = await srv.fetch(url, init);
    if (!big || !String(url).includes(`/${srv.builds[1].build}/`) || !String(url).endsWith(`/${big}`) || r.status >= 300) return r;
    const body = new Uint8Array(await r.arrayBuffer());
    body[body.length >> 1] ^= 0xff;
    return new Response(body, { status: r.status, headers: r.headers });
  } });
  big = [...p.srv.manifest.files].sort((x, y) => y.size - x.size)[0].path;
  const c = await p.page();
  assert.equal((await c.openModel()).build, p.a.build);
  await quiet(c);
  assert.equal(c.lastTrial.stage, 'fetch');
  assert.deepEqual([c.lastTrial.expected, c.lastTrial.signal], ['not_now', 'checksum_mismatch']);
  // (24.9: a report of stage manifest, download or verify with reason hash or signature is a security signal)
  assert.ok(c.ql.errors.queue.some((x) => ['download', 'verify'].includes(x.stage) && x.reason === 'hash'), `the signal: reason hash (${JSON.stringify(c.ql.errors.queue.map((x) => [x.stage, x.reason, x.code]))})`);
  assert.equal((c.state.get('issues.queue') || []).filter((x) => x.kind === 'update_failed').length, 0, 'no outcome report');
  await c.close();
});

test('44.6.4: an open the Core refuses for another build\'s lease puts the kept lease back (no request); kept lease refused: one lease asked of the server, then none for 30 minutes', { skip: skipKey }, async () => {
  const srv = await fakeServer({ cdnDir: dir, builds: [{ dir: dirB }] });
  const [a, b] = srv.builds;
  const c = await session(srv, { files: new MemoryFiles(), kv: new MemoryKV() });
  await c.openModel();
  const win = () => ({ cancel: { on: false, hooks: new Set() }, accepted: false, why: null });
  const holdB = async () => {
    await c._manifest(srcOf(b), `https://cdn.test/models/Quran-Lab/v4-test/${b.build}/sdk/${b.manifest.model_id}/`);
    await c._lease({ ...srcOf(b), window: win() });
    assert.equal(c._coreBuild, b.build, 'the Core holds b\'s lease (an update\'s)');
  };
  const refused = [];
  const open = c.core.openModel.bind(c.core);
  c.core.openModel = (m, o) => { try { return open(m, o); } catch (e) { refused.push(e.detailName); throw e; } };
  const reopen = async () => { c.core.closeModel(); c.model.rate = 0; c.model.leased = false; return c.warm({ context: 'c16_l64', sampleRate: 16000 }); };
  await holdB();
  let n = leasesOf(srv, a.build);
  await reopen();
  assert.deepEqual(refused, ['key_id']);
  assert.equal(leasesOf(srv, a.build), n, 'a\'s kept lease put back: no request');
  assert.equal(c._coreBuild, a.build);
  // a's kept lease refused at its put-back: the server, once
  await holdB();
  c._keptRefused.add(a.build);
  n = leasesOf(srv, a.build);
  await reopen();
  assert.equal(leasesOf(srv, a.build), n + 1, 'one lease asked of the server');
  // again within 30 minutes: no request, and the open fails as it did
  await holdB();
  c._keptRefused.add(a.build);
  n = leasesOf(srv, a.build);
  let code = null;
  try { await reopen(); } catch (e) { code = errorOf(e).code; }
  assert.ok(code, 'the open fails');
  assert.equal(leasesOf(srv, a.build), n, 'no second request for it within 30 minutes');
  assert.ok(c.state.get('lease.relet')[a.build] > 0, 'kept across opens');
  await c.close();
});

test('44.6.5: no lease is requested for a build within 30 minutes of a good one while the kept one is valid', { skip }, async () => {
  const srv = await fakeServer({ cdnDir: dir });
  const c = await session(srv, { files: new MemoryFiles(), kv: new MemoryKV() });
  await c.openModel();
  const n = modelKeys(srv);
  const li = await c._lease(c.model.src);
  assert.equal(modelKeys(srv), n, 'no request: the floor');
  assert.equal(li.build, c.model.src.build);
  assert.ok(c.state.get('lease.good')[c.model.src.build] > 0, 'kept on disk too');
  await c.close();
});

test('44.2.3: a current-build record that cannot be confirmed is not now: a opens, nothing of a goes, a\'s lease is back', { skip }, async () => {
  const p = await prepared();
  const c = await p.page();
  const wi = c.state.writeIf.bind(c.state);
  c.state.writeIf = (k, v, w) => (k === 'files.current' ? Promise.resolve(false) : wi(k, v, w));
  const r = await c.openModel();
  assert.equal(r.build, p.a.build);
  assert.equal(c.state.get('files.current').build, p.a.build);
  assert.ok((await c.o.files.list()).some((x) => buildOf(x.path) === p.a.build && x.form === QLC.FORM_DEVICE), 'a stays');
  assert.equal(c._coreBuild, p.a.build);
  assert.ok(await take(c) > 0);
  await c.close();
});

test('44.3: the trial leaves nothing: no recited index for b, the runtime names a during it, and after one that did not pass diagnose() is a\'s', { skip }, async () => {
  const p = await prepared();
  const c = await p.page();
  const indexed = [];
  const ri = c.core.recitedIndex.bind(c.core);
  c.core.recitedIndex = (m) => { indexed.push(sha40(m)); return ri(m); };
  let during = null;
  failOpen(c, p.b.build, () => { during = { model: c.model, build: c.ql.modelBuild }; return new CoreError(QLC.E_NOMEM, 0, 'qlc_model_open'); });
  assert.equal((await c.openModel()).build, p.a.build);
  assert.deepEqual(during, { model: null, build: p.a.build }, 'no model of the app open, the runtime names a');
  assert.ok(!indexed.includes(p.b.build), 'no recited index for b');
  assert.equal(c.diagnose().model.build, p.a.build);
  assert.equal(c.ql.modelBuild, p.a.build);
  await c.close();
});

test('44.4: device forms that were there before the trial (not fresh) and fail their tag: not now, removed, a hold; never failed', { skip }, async () => {
  const p = await prepared();
  // a trial at an open installs b's device forms, then ends not now (memory): its forms stay, no longer fresh
  const c = await p.page();
  failOpen(c, p.b.build, () => new CoreError(QLC.E_NOMEM, 0, 'qlc_model_open'));
  assert.equal((await c.openModel()).build, p.a.build);
  assert.ok(c.lastTrial.installed > 0 && c.lastTrial.fresh, 'that trial installed them');
  assert.equal(c.state.get('update.fresh'), null, 'its trial ended');
  await c.close();
  const d = await p.page();
  d.state.set('update.hold', null);
  failOpen(d, p.b.build, () => new CoreError(QLC.E_FILE, 14, 'qlc_model_open'));
  assert.equal((await d.openModel()).build, p.a.build);
  assert.deepEqual([d.lastTrial.installed, d.lastTrial.fresh, d.lastTrial.expected], [0, false, 'not_now'], 'opened from the forms already there');
  assert.equal(d.state.get('update.bad'), null, `not failed (${JSON.stringify(d.lastTrial)})`);
  assert.equal(d.state.get('update.hold').build, p.b.build);
  assert.ok(!(await d.o.files.list()).some((x) => buildOf(x.path) === p.b.build && x.form === QLC.FORM_DEVICE), 'its device forms removed');
  await d.close();
});

for (const [name, o, cond] of [['offline', { online: false }, 'offline'], ['no room for the install', { storageEstimate: async () => ({ quota: 1000, usage: 999 }) }, 'no_space']]) {
  test(`44.6.1: the free checks come first: ${name}, not now before any lease, no hold`, { skip }, async () => {
    const p = await prepared({ downloadB: false });
    const c = await p.page(o);
    assert.equal((await c.openModel()).build, p.a.build);
    await quiet(c);
    assert.deepEqual([c.lastTrial.stage, c.lastTrial.expected, c.lastTrial.hold_s], ['lease', 'not_now', 0]);
    assert.equal(leasesOf(p.srv, p.b.build), 0, 'no lease asked');
    assert.equal(c.state.get('update.hold'), null);
    await c.close();
  });
}

test('44.3, 44.5 item 6: a passed trial whose lease is no longer usable at the switch: no switch, no record, no lease attempt for b; a opens, and b waits for an open that finds its lease usable', { skip }, async () => {
  const clock = { boot: 0 };
  const o = { coreClock: { wall: () => Date.now(), boot: () => performance.now() + clock.boot } };
  const p = await prepared({ o });
  const c = await p.page();
  // the trial passes; then, before the switch, b's lease has ended at the Core's clock (25 hours on)
  const trial = c._trial.bind(c);
  c._trial = async (src) => { const d = await trial(src); clock.boot = 25 * H; return d; };
  const before = leasesOf(p.srv, p.b.build);
  const r = await c.openModel();
  assert.equal(c.lastTrial.expected, 'passed');
  assert.equal(r.build, p.a.build, 'the build in use opens');
  assert.equal(leasesOf(p.srv, p.b.build), before, 'no lease attempt for b at the open');
  assert.equal(c.state.get('files.current').build, p.a.build, 'no record written');
  assert.ok((await c.o.files.list()).some((x) => buildOf(x.path) === p.b.build && x.form === QLC.FORM_DEVICE), 'b stays installed for its switch');
  assert.ok(await take(c) > 0);
  await c.close();
});
