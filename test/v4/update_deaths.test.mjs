// A trial that dies in its open: the sentinel and its open mark are on the device before the Core's open starts, so the
// next start counts the death (once: not now with the hold; twice: the build failed). Through the real Core against
// the stand-in API and CDN; the page's death is the store as it stood when the Core's open began.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryKV } from '../../sdk4/frame/stores.js';
import { skip, prepared, session, sha40, quiet } from './helpers/update.mjs';

// the KV's records as they stand now (what a page that dies at this instant leaves on the device)
const snapshot = (kv) => new MemoryKV(new Map([...kv.m].map(([k, v]) => [k, structuredClone(v)])));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// every write of a KV takes `ms`, one after the other (IndexedDB's commit is not immediate)
function slow(kv, ms) {
  const write = kv.write.bind(kv), writeIf = kv.writeIf.bind(kv);
  let chain = Promise.resolve();
  const turn = (f) => { const q = chain.then(() => wait(ms)).then(f); chain = q.catch(() => {}); return q; };
  kv.write = (e) => turn(() => write(e));
  kv.writeIf = (...a) => turn(() => writeIf(...a));
}

test('a trial whose open kills the page (the Core\'s open never returns): the next start counts the death, not now with the hold', { skip }, async () => {
  const p = await prepared();
  const c = await p.page();
  slow(p.kv, 50);
  let left = null;
  const open = c.core.openModel.bind(c.core);
  c.core.openModel = (m, o) => {
    if (sha40(m) === p.b.build && !c.model) { left = snapshot(p.kv); throw Object.assign(new Error('the page died'), { died: true }); }
    return open(m, o);
  };
  await c.openModel().catch(() => {});
  assert.ok(left, 'the trial reached the Core\'s open');
  const s = left.m.get('update.sentinel');
  assert.ok(s && s.opened, 'the sentinel and its open mark were on the device as the open began');
  const d = await session(p.srv, { files: p.shared, kv: left });
  assert.deepEqual(d.state.get('update.deaths'), { build: p.b.build, n: 1 }, 'one death counted');
  assert.equal((d.state.get('update.hold') || {}).build, p.b.build, 'not now with the hold');
  assert.equal(d.state.get('update.sentinel'), null);
  await d.close();
});

test('a switch record whose write never ends holds model() no longer than its bound: not now with the hold, and a record that lands later is rolled back', { skip }, async () => {
  const p = await prepared();
  const c = await p.page({ switchWaitMs: 300, leaseSaveWaitMs: 300 });
  let land = null;
  const writeIf = p.kv.writeIf.bind(p.kv);
  p.kv.writeIf = (k, ...a) => (k.startsWith('files.current') ? new Promise((r) => { land = () => r(writeIf(k, ...a)); }) : writeIf(k, ...a));
  const r = await Promise.race([c.openModel().then((x) => x.build, (x) => x.code), wait(8000).then(() => 'waiting')]);
  assert.equal(r, p.a.build, 'a opens');
  assert.equal((c.state.get('update.hold') || {}).build, p.b.build, 'not now with the hold');
  land(); // (the record lands late)
  p.kv.writeIf = writeIf;
  await wait(100);
  await c.state.flush();
  await c.state.idle();
  assert.equal(p.kv.m.get('files.current:apps-one').build, p.a.build, 'rolled back: a is the build in use');
  await c.close();
});

test('a verified stop met while the lease store never answers holds the lease attempt and the app\'s call no longer than its bound', { skip }, async () => {
  const p = await prepared({ downloadB: false });
  const c = await p.page({ switchWaitMs: 300 });
  await c.openModel();
  c.store.clear = () => new Promise(() => {}); // (the lease store's clear never ends)
  const r = await Promise.race([c._purge({ stop: true }).then(() => 'done'), wait(5000).then(() => 'waiting')]);
  assert.equal(r, 'done');
});

test('behind a store that never answers, the writes queued and not started are one: a key\'s write waits for at most the one running ahead of it', { skip }, async () => {
  const p = await prepared({ downloadB: false });
  const c = await p.page({ leaseSaveWaitMs: 300 });
  await c.openModel();
  const held = [];
  const write = p.kv.write.bind(p.kv);
  p.kv.write = (e) => new Promise((r) => { held.push(() => r(write(e))); }); // (every write from now never ends)
  for (let i = 0; i < 10; i++) { c.state.set(`test.k${i}`, i); c.state.flush(); }
  c.state.set('test.last', 1);
  const alive = setInterval(() => {}, 50); // (the bounds' timers keep no process alive on their own, as a page's loop is)
  const t0 = Date.now();
  await c._landed('test.last');
  const ms = Date.now() - t0;
  clearInterval(alive);
  p.kv.write = write;
  for (const f of held.splice(0)) f();
  assert.ok(ms < 1500, `waited ${ms} ms (ten writes of 300 ms each before: 3 s and more)`);
  await c.close();
});

test('an answer of the build in use that waits out a trial which then makes the new build current is never taken, and its attempt is asked of no other host', { skip }, async () => {
  const p = await prepared();
  const c = await p.page();
  c._leaseGood.clear(); c.state.set('lease.good', null); // (no floor: the build in use's lease asked of the server)
  let free = null;
  p.srv.state.hold = new Promise((r) => { free = r; });
  const asked = p.srv.state.requests.filter((r) => r.path === 'POST /v1/model-key').length;
  const refresh = c._lease(c._inUse()).then(() => 'taken', (e) => (e && e.notInUse ? 'not in use' : `failed ${e && e.message}`)); // (the build in use's refresh, in flight)
  const tow = c._trialOpenWarm.bind(c);
  c._trialOpenWarm = (...x) => { free(); p.srv.state.hold = null; return tow(...x); }; // (its answer comes during b's trial)
  const r = await c.openModel();
  assert.equal(r.build, p.b.build, 'b after its trial');
  assert.equal(await refresh, 'not in use', 'a\'s answer not taken');
  assert.equal(c._coreBuild, p.b.build, 'the Core holds b\'s lease');
  assert.equal(c.leaseInfo.build, p.b.build, 'the lease in use is b\'s');
  const after = p.srv.state.requests.filter((x) => x.path === 'POST /v1/model-key').length;
  assert.equal(after - asked, 1, 'one request for a\'s refresh: no other host asked');
  await c.close();
});

test('attesting again marks the certificate the refused request carried, not one another attempt has had since', { skip }, async () => {
  const p = await prepared({ downloadB: false });
  const c = await p.page();
  await c.openModel();
  await quiet(c);
  const refused = c.ql.installCert;
  c.ql.installCert = `${refused}-newer`; // (another attempt attested since and holds a new certificate)
  c.ql._attest = async () => { throw new Error('the attest route is down'); };
  await c.ql.reattest(refused).catch(() => {});
  assert.equal(c.ql.usableCert, `${refused}-newer`, 'the newer certificate stays usable');
  await c.close();
});

test('a refresh of the build in use turned away by a trial that made the new build current counts no failure and leaves the new build\'s refresh armed', { skip }, async () => {
  const p = await prepared();
  const fired = [];
  const timers = { setTimeout: (f, ms) => { const t = setTimeout(f, ms); fired.push({ t, f }); return t; }, clearTimeout: (t) => clearTimeout(t) };
  const c = await p.page({ timers });
  c._leaseGood.clear(); c.state.set('lease.good', null);
  const armed = [];
  const sr = c._scheduleRefresh.bind(c);
  c._scheduleRefresh = (s, m) => { armed.push(s && s.build); return sr(s, m); };
  const reports = [];
  const rf = c.ql.reportFailure.bind(c.ql);
  c.ql.reportFailure = (e, o) => { reports.push(e && e.message); return rf(e, o); };
  // (the build in use's refresh timer, armed from its lease record, fired now: its request held at the server)
  const a = c._inUse();
  c.leaseInfo = c.leaseInfo || { build: a.build, src: a };
  c.leaseInfo.src = c.leaseInfo.src || a;
  sr(c.leaseInfo.src);
  const timer = fired.find((x) => x.t === c._refreshTimer);
  assert.ok(timer, 'the refresh timer armed');
  clearTimeout(timer.t);
  let free = null;
  p.srv.state.hold = new Promise((r) => { free = r; });
  const run = timer.f();
  const tow = c._trialOpenWarm.bind(c);
  c._trialOpenWarm = (...x) => { free(); p.srv.state.hold = null; return tow(...x); };
  const r = await c.openModel();
  await run;
  assert.equal(r.build, p.b.build, 'b after its trial');
  assert.equal(c._coreBuild, p.b.build, 'the Core holds b\'s lease');
  assert.equal(c.leaseRow.n, 0, 'no failure in the row');
  assert.deepEqual(reports, [], 'nothing reported');
  const lastA = armed.lastIndexOf(p.a.build), lastB = armed.lastIndexOf(p.b.build);
  assert.ok(lastB >= 0 && lastB > lastA, `the refresh armed last is b's (${armed.join(', ')})`);
  assert.ok(c._refreshTimer, 'a refresh armed');
  await c.close();
});

test('attesting again for a certificate no longer held keeps the mark on the held one the server refused', { skip }, async () => {
  const p = await prepared({ downloadB: false });
  const c = await p.page();
  await c.openModel();
  await quiet(c);
  const held = c.ql.installCert;
  c.ql.refuseCert(held);
  assert.equal(c.ql.usableCert, null, 'the held one refused');
  c.ql.refuseCert(`${held}-older`); // (a late refusal of a certificate no longer held)
  assert.equal(c.ql.usableCert, null, 'the held one still refused');
  await c.close();
});

test('a refresh of the build in use that fails after a trial made the new build current is not charged to the new build', { skip }, async () => {
  const p = await prepared();
  const fired = [];
  const timers = { setTimeout: (f, ms) => { const t = setTimeout(f, ms); fired.push({ t, f }); return t; }, clearTimeout: (t) => clearTimeout(t) };
  const c = await p.page({ timers });
  c._leaseGood.clear(); c.state.set('lease.good', null);
  const armed = [];
  const sr = c._scheduleRefresh.bind(c);
  c._scheduleRefresh = (s, m) => { armed.push(s && s.build); return sr(s, m); };
  const reports = [];
  const rf = c.ql.reportFailure.bind(c.ql);
  c.ql.reportFailure = (e, o) => { reports.push(e && e.message); return rf(e, o); };
  const a = c._inUse();
  c.leaseInfo = c.leaseInfo || { build: a.build, src: a };
  c.leaseInfo.src = c.leaseInfo.src || a;
  sr(c.leaseInfo.src);
  const timer = fired.find((x) => x.t === c._refreshTimer);
  assert.ok(timer, 'the refresh timer armed');
  clearTimeout(timer.t);
  let free = null;
  p.srv.state.hold = new Promise((r) => { free = r; });
  const run = timer.f(); // (a's refresh, its request held at the server)
  // (the hold lifts only after b's switch, and every host then answers 503: a's attempt fails with b in use)
  const sw = c._switchTo.bind(c);
  c._switchTo = async (...x) => { const r = await sw(...x); p.srv.state.leaseUnavailable = 50; free(); p.srv.state.hold = null; return r; };
  const r = await c.openModel();
  await run;
  assert.equal(r.build, p.b.build, 'b after its trial');
  assert.equal(c._coreBuild, p.b.build, 'the Core holds b\'s lease');
  assert.ok((p.srv.state.unavailableAnswers || 0) >= 1, 'a\'s request was answered 503');
  assert.equal(c.leaseRow.n, 0, 'b\'s row has no failure');
  assert.deepEqual(reports, [], 'nothing reported');
  const lastA = armed.lastIndexOf(p.a.build), lastB = armed.lastIndexOf(p.b.build);
  assert.ok(lastB >= 0 && lastB > lastA, `the refresh armed last is b's (${armed.join(', ')})`);
  p.srv.state.leaseUnavailable = 0;
  await c.close();
});

test('a put-back whose older kept lease the Core refuses while a fresher one was kept meanwhile accepts the fresher and marks nothing', { skip }, async () => {
  const p = await prepared({ downloadB: false });
  const c = await p.page();
  await c.openModel();
  await quiet(c);
  const build = c.leaseInfo.build;
  const old = c._kept.get(build);
  assert.ok(old, 'a kept lease');
  const fresh = { ...old }; // (a fresher answer kept while the put-back's accept ran)
  const la = c.core.leaseAccept.bind(c.core);
  let calls = 0;
  c.core.leaseAccept = async (...x) => { calls++; if (calls === 1) { c._kept.set(build, fresh); throw new Error('the older lease is refused'); } return la(...x); };
  await c._acceptKept(build, { held: true });
  assert.equal(calls, 2, 'the fresher accepted next');
  assert.equal(c._kept.get(build), fresh, 'the fresher stays kept');
  assert.ok(!c._keptRefused.has(build), 'nothing marked refused');
  assert.equal(c._coreBuild, build);
  c.core.leaseAccept = la;
  await c.close();
});

test('a put-back whose fresher kept lease the Core refuses after the older was taken keeps the older and marks nothing', { skip }, async () => {
  const p = await prepared({ downloadB: false });
  const c = await p.page();
  await c.openModel();
  await quiet(c);
  const build = c.leaseInfo.build;
  const old = c._kept.get(build);
  const fresh = { ...old };
  const la = c.core.leaseAccept.bind(c.core);
  let calls = 0;
  c.core.leaseAccept = async (...x) => { calls++; const r = calls === 1 ? await la(...x) : null; if (calls === 1) { c._kept.set(build, fresh); return r; } throw new Error('the fresher lease is refused'); };
  const got = await c._acceptKept(build, { held: true });
  assert.ok(got, 'the older\'s accept stands');
  assert.equal(calls, 2);
  assert.equal(c._kept.get(build), fresh, 'the fresher is not dropped');
  assert.ok(!c._keptRefused.has(build), 'nothing marked refused');
  assert.equal(c._coreBuild, build);
  c.core.leaseAccept = la;
  await c.close();
});
