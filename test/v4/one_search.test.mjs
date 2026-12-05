// 4.1.0, one ayah search a take: a take the app named the range of (reportRecited) counts the app's range, and the SDK's
// own search (the Core's qlc_recited_finish) never runs for it; the Core's take is closed with no search, its units
// going to a blank take (as the C SDK's tf__recited_cancel), which a restart never searches. A report within 30 s
// after the take, or before the next take starts, still wins; with none, the search runs then. Through the real Core
// for the take; the detector's calls are recorded (the test builds carry no recited index).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeServer, patient } from './helpers/fake-api.mjs';
import { loadEngine, testBuild } from './helpers/env.mjs';
import { Controller, BLANK_TAKE, REPORT_WAIT_MS } from '../../sdk4/frame/controller.js';
import { MemoryFiles, MemoryKV } from '../../sdk4/frame/stores.js';

const engine = await loadEngine();
const dir = testBuild();
const skip = !engine ? 'no packaged engine' : !dir ? 'no protected test build (QL_TEST_BUILD)' : false;

// timers the test fires (the controller reads them at each call: set after the model opened)
function manualTimers() {
  const list = [];
  return {
    setTimeout: (f, ms) => { const t = { f, ms }; list.push(t); return t; },
    clearTimeout: (t) => { const i = list.indexOf(t); if (i >= 0) list.splice(i, 1); },
    fire(ms) { for (const t of [...list]) if (t.ms <= ms) { list.splice(list.indexOf(t), 1); t.f(); } },
    pending: () => list.length,
  };
}

async function rig(kv = new MemoryKV()) {
  const srv = await fakeServer({ cdnDir: dir });
  const c = patient(new Controller({ key: srv.apiKey, site: srv.site, apiUrl: 'https://api.test', modelsUrl: 'https://cdn.test/models', fetch: srv.fetch,
    files: new MemoryFiles(), kv, engine, trustedKeys: [srv.trustedKey], turnstile: srv.turnstile, autoSend: false }));
  await c.init();
  await c.openModel();
  const timers = manualTimers();
  c.timers = timers;
  // the detector of a build with a recited index: begin, feed, the search (finish) and the take it holds open
  const calls = [];
  const det = { open: null };
  c.recitedReady = true;
  c.core.recitedBegin = (id) => { calls.push(['begin', id]); det.open = id; return 0; };
  c.core.recitedFeedStream = () => { calls.push(['feed', det.open]); return 0; };
  c.core.recitedFinish = (id) => { calls.push(['search', id]); if (det.open === id) det.open = null; return { found: true, surah: 1, first: 1, last: 7, score: 9, day: 0, context: false, ties: 0, reported: false }; };
  c.core.recitedOpen = () => det.open;
  return { srv, c, calls, det, timers };
}
const pcm = new Float32Array(16000).map((_, i) => Math.sin(i / 7) * 0.01);
async function take(c, { report = null, finish = true } = {}) {
  const { takeId } = await c.start({ context: 'c16_l64', sampleRate: 16000, heads: ['log_probs'] });
  for (let i = 0; i < pcm.length; i += 1600) await c.push(pcm.slice(i, i + 1600));
  if (report) c.reportRecited({ takeId, ...report });
  if (finish) await c.finish();
  return takeId;
}
const day = (c) => Object.values(c.state.get('telemetry.days') || {})[0] || {};
const searches = (calls, id) => calls.filter(([op, x]) => op === 'search' && x === id).length;

test('a take the app named the range of during the take: the app\'s range counts, no search runs, its units go to a blank take', { skip }, async () => {
  const { c, calls } = await rig();
  const id = await take(c, { report: { surah: 112, from: 1, to: 4 } });
  assert.equal(searches(calls, id), 0, 'no search');
  assert.ok(calls.some(([op, x]) => op === 'begin' && x === BLANK_TAKE + id), 'the Core\'s take closed with no search');
  assert.equal(day(c).app_ayahs, 4);
  assert.equal(day(c).ayahs || 0, 0);
  assert.equal(day(c).ayah_counts, undefined, 'the app\'s range is never in ayah_counts');
  await c.close();
});

test('a report within 30 s after the take wins: no search; with none, the search runs at 30 s and a later report counts nothing', { skip }, async () => {
  const { c, calls, timers } = await rig();
  const a = await take(c);
  assert.equal(searches(calls, a), 0, 'finish runs no search while a report may come');
  assert.ok(calls.some(([op, x]) => op === 'feed' && x === a), 'the take\'s last units are kept for it');
  assert.deepEqual(c.reportRecited({ takeId: a, surah: 2, from: 255, to: 257 }), { counted: true });
  assert.equal(searches(calls, a), 0, 'the report won');
  assert.equal(day(c).app_ayahs, 3);
  assert.equal(timers.pending(), 0, 'its wait ended with it');
  const b = await take(c);
  timers.fire(REPORT_WAIT_MS);
  assert.equal(searches(calls, b), 1, 'no report in 30 s: the search ran');
  assert.equal(day(c).ayahs, 7);
  assert.deepEqual(day(c).ayah_counts, { '1:1': 1, '1:2': 1, '1:3': 1, '1:4': 1, '1:5': 1, '1:6': 1, '1:7': 1 });
  assert.deepEqual(c.reportRecited({ takeId: b, surah: 2, from: 1, to: 5 }), { counted: false }, 'too late: the take is counted');
  assert.equal(day(c).app_ayahs, 3);
  await c.close();
});

test('with no report, the next take\'s start runs the last take\'s search before the new take begins in the Core', { skip }, async () => {
  const { c, calls } = await rig();
  const a = await take(c);
  const b = await take(c, { finish: false });
  const s = calls.findIndex(([op, x]) => op === 'search' && x === a), begin = calls.findIndex(([op, x]) => op === 'begin' && x === b);
  assert.ok(s >= 0 && s < begin, JSON.stringify(calls));
  assert.equal(day(c).ayahs, 7);
  await c.finish();
  await c.close();
  assert.equal(searches(calls, b), 1, 'the close settles the last one');
});

test('a restart: a journalled take with the app\'s report is the app\'s, never searched; one without is searched; a blank take is never searched', { skip }, async () => {
  const kv = new MemoryKV();
  const { c, calls, det } = await rig(kv);
  // two takes a killed page left: 41 with the app's report (the Core holds it open), 40 without
  const today = new Date().toISOString().slice(0, 10);
  c.state.set('take:40', { day: today, report: null });
  c.state.set('take:41', { day: today, report: { surah: 103, from: 1, to: 3, outcome: null, perAyah: {} } });
  det.open = 41;
  await c._recover();
  assert.equal(searches(calls, 40), 1);
  assert.equal(searches(calls, 41), 0);
  assert.ok(calls.some(([op, x]) => op === 'begin' && x === BLANK_TAKE + 41));
  assert.equal(day(c).app_ayahs, 3);
  assert.equal(day(c).ayahs, 7);
  // the blank the Core holds open: not searched at the next recovery either
  calls.length = 0;
  await c._recover();
  assert.equal(calls.filter(([op]) => op === 'search').length, 0);
  await c.close();
});

test('a cancelled take is closed blank in the Core; a take the Core holds open with no record of the SDK\'s is closed blank at recovery, never searched', { skip }, async () => {
  const { c, calls, det } = await rig();
  const { takeId } = await c.start({ context: 'c16_l64', sampleRate: 16000, heads: ['log_probs'] });
  await c.push(pcm.slice(0, 1600));
  await c.cancel();
  assert.ok(calls.some(([op, x]) => op === 'begin' && x === BLANK_TAKE + takeId), 'cancel closes the Core\'s take blank');
  det.open = 77; // held open by the Core, no record of the SDK's
  calls.length = 0;
  await c._recover();
  assert.equal(calls.filter(([op]) => op === 'search').length, 0, 'never searched');
  assert.ok(calls.some(([op, x]) => op === 'begin' && x === BLANK_TAKE + 77), 'closed blank');
  await c.close();
});

test('a reported take whose blank failed is closed blank at the next recovery, never searched', { skip }, async () => {
  const { c, calls, det } = await rig();
  const begin = c.core.recitedBegin;
  let fail = 1;
  c.core.recitedBegin = (id) => { if (id >= BLANK_TAKE && fail > 0) { fail--; calls.push(['begin-failed', id]); throw new Error('the journal could not be written'); } return begin(id); };
  const id = await take(c, { report: { surah: 112, from: 1, to: 4 } });
  assert.equal(det.open, id, 'the Core still holds the take');
  calls.length = 0;
  await c._recover();
  assert.equal(searches(calls, id), 0, 'never searched');
  assert.ok(calls.some(([op, x]) => op === 'begin' && x === BLANK_TAKE + id), 'closed blank now');
  await c.close();
});

test('22.8 item 1: a page that only goes to the background keeps the take\'s report window: a report 10 s later still counts the app\'s range with no search; a page being left (pagehide) ends it', { skip }, async () => {
  const { c, calls, timers } = await rig();
  const id = await take(c);
  await c.background({ leaving: false });
  assert.equal(searches(calls, id), 0, 'not searched for going to the background');
  assert.deepEqual(c.reportRecited({ takeId: id, surah: 112, from: 1, to: 4 }), { counted: true }, 'the report in the window counts');
  assert.equal(searches(calls, id), 0, 'and no search ever runs for it');
  const id2 = await take(c);
  await c.background({ leaving: true });
  assert.equal(searches(calls, id2), 1, 'leaving the page ends the window: the take with no report is searched once');
  timers.fire(REPORT_WAIT_MS);
  assert.equal(searches(calls, id2), 1);
  await c.close();
});

test('22.8 item 2: a report during the take is persisted with the take at once, before the take ends (a kill then finds it and never searches)', { skip }, async () => {
  const kv = new MemoryKV();
  const { c } = await rig(kv);
  const id = await take(c, { report: { surah: 112, from: 1, to: 4 }, finish: false });
  // (written at the report, not at the store's next idle flush: a few microtasks, no timer turn)
  for (let i = 0; i < 4; i++) await Promise.resolve();
  const rec = kv.m.get(`take:${id}`);
  assert.ok(rec && rec.report && rec.report.surah === 112, 'the take\'s record holds the report in the store');
  await c.finish();
  await c.close();
});
