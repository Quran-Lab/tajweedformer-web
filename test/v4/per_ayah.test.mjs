// ANALYTICS_40.md 22.7 (SDK 4.1.0, sent): how many measured takes held each ayah, per app and UTC
// day, as `ayah_counts` (and `ayah_counts_dropped` past the wire limit), never from reportRecited. The contract's
// vectors (vectors/per_ayah_40.json, made by tools/per_ayah40.py; test/vectors40 holds the byte copy) replayed through
// the count step as the controller runs it (shared/recited.js takeCounts, then Telemetry4.countTake; a take id counted
// once per day), each delta's recited fields compared as maps; and every body sealed held to what the server takes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Telemetry4, ayahCountsBody, AYAH_KEYS_MAX, BODY_MAX, SEND_AYAH_COUNTS } from '../../sdk4/frame/telemetry4.js';
import { StateStore, MemoryKV } from '../../sdk4/frame/stores.js';
import { takeCounts, checkReport, inTable } from '../../sdk4/shared/recited.js';

const V = JSON.parse(readFileSync(new URL('../vectors40/per_ayah_40.json', import.meta.url), 'utf8'));
const AYAHS = JSON.parse(readFileSync(new URL('../vectors30/ayah_counts.json', import.meta.url), 'utf8')).counts;
const NOW = Date.UTC(2026, 11, 4, 12);

async function install(flags = {}, o = {}) {
  const state = await StateStore.open(new MemoryKV());
  const off = new Set(Object.entries(flags.metrics || {}).filter(([, on]) => on === false).map(([g]) => g));
  const t = new Telemetry4({ state, platform: 'web', sdkVersion: '4.1.0', clock: () => NOW, enabled: flags.analytics !== false, metricsOff: () => off, ...o });
  return { t, state };
}

// one finished take into the day, as Controller._count does it (the detector's result when it ran, the app's report)
function countOne(t, ev, flags, seen) {
  const detector = flags.recited !== false;
  const measured = detector ? { found: ev.found, surah: ev.surah, first: ev.first, last: ev.last, ties: ev.ties, context: ev.context } : null;
  const report = ev.report ? checkReport(ev.report.surah, ev.report.from, ev.report.to) : null;
  const c = takeCounts(measured, report, new Set());
  if (c.source === 'measured') { c.range = { surah: ev.surah, first: ev.first, last: ev.last }; c.context = !!ev.context; }
  t.countTake(c, { repeatSeen: seen, detectorRan: detector, day: ev.day });
}

// 22.7.4 item 1: what the server says of a body's two fields (null when it takes them)
function problem(b) {
  const c = b.ayah_counts, dr = b.ayah_counts_dropped;
  if (c !== undefined) {
    if (!c || typeof c !== 'object' || Array.isArray(c)) return 'ayah_counts: expected object';
    if (Object.keys(c).length > AYAH_KEYS_MAX) return 'ayah_counts: too many keys';
    for (const [k, v] of Object.entries(c)) {
      if (!/^[1-9][0-9]{0,2}:[1-9][0-9]{0,2}$/.test(k)) return `ayah_counts.${k}: invalid key`;
      if (!Number.isInteger(v) || v < 1 || v > 10_000_000) return `ayah_counts.${k}: out of range`;
      const [s, a] = k.split(':').map(Number);
      if (s > 114 || a > AYAHS[s - 1]) return `ayah_counts.${k}: no such ayah`;
    }
  }
  if (dr !== undefined && (!Number.isInteger(dr) || dr < 1 || dr > 6236)) return 'ayah_counts_dropped: out of range';
  if (dr !== undefined && c === undefined) return 'ayah_counts_dropped: only with ayah_counts';
  return null;
}

// a sealed body's recited fields, or null when it has none (the vectors' "nothing to send")
function recited(b) {
  if (!b) return null;
  const out = {};
  for (const f of V.recited_fields) if (b[f] !== undefined) out[f] = b[f];
  return Object.keys(out).length ? out : null;
}

test('the vectors are the contract\'s 22.7.6 set: 18 cases, the limits of 22.7.3', () => {
  assert.equal(V.cases.length, 18);
  assert.deepEqual(V.recited_fields, ['ayahs', 'surah_ayahs', 'app_ayahs', 'app_surah_ayahs', 'ayah_counts', 'ayah_counts_dropped']);
  assert.equal(V.limits.max_keys, AYAH_KEYS_MAX);
  assert.equal(V.limits.body_max_bytes, BODY_MAX);
  assert.equal(SEND_AYAH_COUNTS, true, 'sent');
});

for (const c of V.cases) {
  test(`22.7.6: ${c.name}`, async () => {
    const { t, state } = await install(c.flags);
    const counted = new Set(), seen = new Set(), sealed = new Map(), deltas = [];
    for (const ev of c.events) {
      if (ev.event === 'take') {
        const k = `${ev.day} ${ev.id}`;
        if (counted.has(k)) continue; // a take id counts once in its day, across the day's deltas (17.6)
        counted.add(k);
        countOne(t, ev, c.flags, seen);
        continue;
      }
      // a seal: the day's next delta
      const before = (state.get('telemetry.sealed') || []).length;
      t.seal();
      for (const r of (state.get('telemetry.sealed') || []).slice(before)) {
        const b = JSON.parse(r.body);
        if (!sealed.has(b.day)) sealed.set(b.day, []);
        sealed.get(b.day).push(b);
      }
      const b = (sealed.get(ev.day) || []).shift() || null;
      if (b) {
        assert.equal(problem(b), null, `${c.name}: a body the server takes`);
        assert.ok(!(b.reported || []).includes('ayah_counts'), 'measured: never in reported');
        // 22.7.2 item 7: the values add up to ayahs (less the dropped ayahs' counts when some were dropped)
        const sum = Object.values(b.ayah_counts || {}).reduce((x, y) => x + y, 0);
        if (!b.ayah_counts_dropped) assert.equal(sum, b.ayahs || 0, `${c.name}: the counts add up to ayahs`);
        else assert.ok(sum + b.ayah_counts_dropped <= b.ayahs, `${c.name}: less by the dropped ayahs' counts`);
        for (const [s, n] of Object.entries(b.surah_ayahs || {})) {
          const keys = Object.entries(b.ayah_counts || {}).filter(([k]) => k.startsWith(`${s}:`)).reduce((x, [, v]) => x + v, 0);
          assert.ok(keys <= n, `${c.name}: surah ${s}'s keys add up to at most its surah_ayahs`);
        }
      }
      deltas.push(recited(b));
    }
    assert.deepEqual(deltas, c.expect);
  });
}

test('22.7.3: the 2,000 largest counts, equal counts the earlier ayah first; dropped is how many ayahs; a room in bytes drops more of the smallest', () => {
  const counts = {};
  for (let a = 1; a <= 286; a++) counts[`2:${a}`] = a <= 10 ? 5 : 1;
  for (let a = 1; a <= 200; a++) counts[`3:${a}`] = 1;
  const all = ayahCountsBody(counts, { maxKeys: 100 });
  assert.equal(Object.keys(all.ayah_counts).length, 100);
  assert.equal(all.ayah_counts_dropped, 486 - 100);
  assert.equal(all.ayah_counts['2:10'], 5);
  assert.equal(all.ayah_counts['2:100'], 1, 'equal counts: the earlier ayahs in mushaf order are kept (2:11 to 2:100)');
  assert.equal(all.ayah_counts['2:101'], undefined);
  assert.equal(all.ayah_counts['3:1'], undefined);
  assert.deepEqual(Object.keys(all.ayah_counts).slice(0, 3), ['2:1', '2:2', '2:3'], 'in mushaf order');
  const room = ayahCountsBody(counts, { room: 80 });
  assert.ok(JSON.stringify(room.ayah_counts).length <= 80, 'within the room');
  assert.ok(Object.keys(room.ayah_counts).every((k) => room.ayah_counts[k] === 5), 'the smallest counts went first');
  assert.equal(room.ayah_counts_dropped, 486 - Object.keys(room.ayah_counts).length);
  assert.equal(ayahCountsBody({}), null);
  assert.equal(ayahCountsBody({ '2:0': 3, '02:1': 1, '1:1': 0 }), null, 'no key the server would refuse is ever sent');
  assert.equal(inTable(1, 1, 7), true);
  assert.equal(inTable(1, 6, 8), false);
  assert.equal(inTable(115, 1, 1), false);
  assert.equal(inTable(114, 6, 6), true);
});

test('22.7.3 item 3: a body never passes 65,536 bytes; switched off, the counts are kept with the day and left out of its delta', async () => {
  const { t, state } = await install();
  // every ayah of the mushaf, recited 10,000,000 times: the largest field there is
  for (let s = 1; s <= 114; s++) {
    for (let i = 0; i < 3; i++) t.countTake({ source: 'measured', range: { surah: s, first: 1, last: AYAHS[s - 1] }, measured: { surah: s, ayahs: AYAHS[s - 1] } }, { day: '2026-12-04' });
  }
  const days = state.get('telemetry.days');
  for (const k of Object.keys(days['2026-12-04'].ayah_counts)) days['2026-12-04'].ayah_counts[k] = 10_000_000;
  state.set('telemetry.days', days);
  t.seal();
  const sealed = state.get('telemetry.sealed');
  const body = sealed[sealed.length - 1].body;
  assert.ok(body.length <= BODY_MAX, `${body.length} bytes`);
  const b = JSON.parse(body);
  assert.equal(Object.keys(b.ayah_counts).length, AYAH_KEYS_MAX);
  assert.equal(b.ayah_counts_dropped, 6236 - 2000);
  assert.equal(problem(b), null);
  // off: counted with the day, not in its delta
  const off = await install({}, { sendAyahCounts: false });
  off.t.countTake({ source: 'measured', range: { surah: 1, first: 1, last: 7 }, measured: { surah: 1, ayahs: 7 } }, { day: '2026-12-04' });
  assert.equal(off.state.get('telemetry.days')['2026-12-04'].ayah_counts['1:7'], 1);
  off.t.seal();
  const ob = JSON.parse(off.state.get('telemetry.sealed')[0].body);
  assert.equal(ob.ayahs, 7);
  assert.equal(ob.ayah_counts, undefined);
});

test('22.7.3 item 3: the room is counted in UTF-8 bytes: a long non-ASCII app version still keeps the body within 65,536 bytes', async () => {
  const { t, state } = await install({}, { appVersion: '\u00e9'.repeat(20000) });
  for (let s = 1; s <= 114; s++) {
    for (let i = 0; i < 3; i++) t.countTake({ source: 'measured', range: { surah: s, first: 1, last: AYAHS[s - 1] }, measured: { surah: s, ayahs: AYAHS[s - 1] } }, { day: '2026-12-04' });
  }
  const days = state.get('telemetry.days');
  for (const k of Object.keys(days['2026-12-04'].ayah_counts)) days['2026-12-04'].ayah_counts[k] = 10_000_000;
  state.set('telemetry.days', days);
  t.seal();
  const sealed = state.get('telemetry.sealed');
  const body = sealed[sealed.length - 1].body;
  assert.ok(Buffer.byteLength(body, 'utf8') <= BODY_MAX, `${Buffer.byteLength(body, 'utf8')} bytes`);
  assert.equal(problem(JSON.parse(body)), null);
});
