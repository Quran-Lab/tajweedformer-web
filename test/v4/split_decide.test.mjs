// SPLIT_40.md section 35 (SDK 4.0.5): the decide (sdk4/shared/split.js) replays every case of vectors/split_40.json
// from its `init` and `events` alone and returns the case's `actions` after each event (35.10, 35.11 item 1), and the
// process's memory ends as the case's `memory_after`. The test fails when it reads fewer cases than the file holds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SplitDecide, SPLIT, GAIN_BUCKETS_X100, gainBucket, splitSwitch, inShare } from '../../sdk4/shared/split.js';

const V = JSON.parse(readFileSync(new URL('../vectors40/split_40.json', import.meta.url), 'utf8'));

test('35.4: the constants and the gain buckets are the contract\'s', () => {
  assert.deepEqual({ ...SPLIT }, V.constants);
  assert.deepEqual([...GAIN_BUCKETS_X100], V.gain_buckets_x100);
  assert.equal(gainBucket(109), 0); assert.equal(gainBucket(110), 1); assert.equal(gainBucket(399), 4); assert.equal(gainBucket(400), 5);
});

test('35.10: every case of split_40.json replays, action for action, and the memory ends as the case says', () => {
  assert.ok(V.cases.length >= 25, `${V.cases.length} cases`);
  let read = 0;
  for (const c of V.cases) {
    const i = c.init;
    const memory = JSON.parse(JSON.stringify(i.memory));
    const d = new SplitDecide({ size: i.size, order: i.order, noHelper: i.no_helper, shareOn: i.share_on, memory, conn: i.conn });
    const want = new Map(c.actions.map(([k, a]) => [k, a]));
    c.events.forEach((ev, k) => {
      const got = d.event(ev);
      assert.deepEqual(got, want.get(k) || [], `${c.name}: event ${k} ${JSON.stringify(ev)}`);
    });
    if (c.memory_after) {
      const norm = (m) => ({ winner: m.winner || {}, phone_bound_until: m.phone_bound_until || {}, bad: m.bad || [] });
      assert.deepEqual(norm(memory), norm(c.memory_after), `${c.name}: memory`);
    }
    read++;
  }
  assert.equal(read, V.cases.length);
});

test('35.2: flags.download_split read as the contract says (absent or malformed: share 0; no_helper allow-listed)', () => {
  assert.deepEqual(splitSwitch(undefined), { share: 0, noHelper: [] });
  assert.deepEqual(splitSwitch({}), { share: 0, noHelper: [] });
  assert.deepEqual(splitSwitch({ download_split: { share: 101 } }), { share: 0, noHelper: [] });
  assert.deepEqual(splitSwitch({ download_split: { share: 2.5 } }), { share: 0, noHelper: [] });
  assert.deepEqual(splitSwitch({ download_split: { share: '25' } }), { share: 0, noHelper: [] });
  assert.deepEqual(splitSwitch({ download_split: [] }), { share: 0, noHelper: [] });
  assert.deepEqual(splitSwitch({ download_split: { share: 25, no_helper: ['cdn3.quranlab.ai', 'CDN-G.tajweedformer.com', 'cdn.example.com', 7, 'cdn3.quranlab.ai'] } }),
    { share: 25, noHelper: ['cdn3.quranlab.ai', 'cdn-g.tajweedformer.com'] });
  assert.deepEqual(splitSwitch({ download_split: { share: 0, no_helper: 'cdn3.quranlab.ai' } }), { share: 0, noHelper: [] });
});

test('35.2: the share\'s draw is SHA-256 of the device\'s value and the UTC day, its first byte under share * 256 / 100', async () => {
  const seed = new Uint8Array(16).fill(7);
  assert.equal(await inShare(0, seed, '2026-11-23'), false);
  assert.equal(await inShare(100, seed, '2026-11-23'), true);
  // the first byte, by hand
  const msg = new Uint8Array([...seed, ...new TextEncoder().encode('2026-11-23')]);
  const b0 = new Uint8Array(await crypto.subtle.digest('SHA-256', msg))[0];
  for (const share of [1, 10, 25, 50, 99]) assert.equal(await inShare(share, seed, '2026-11-23'), b0 < Math.floor(share * 256 / 100), `share ${share}`);
  // about a quarter of the days are in a 25% share
  let n = 0;
  for (let d = 1; d <= 200; d++) if (await inShare(25, seed, `2027-${String(1 + (d % 12)).padStart(2, '0')}-${String(1 + (d % 28)).padStart(2, '0')}-${d}`)) n++;
  assert.ok(n > 25 && n < 75, `${n} of 200`);
});
