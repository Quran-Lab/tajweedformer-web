// Section 50 (KEY_BUILDS_50.md, contract 1.34.0; web 4.1.2): a key's own builds. One storage folder may serve two keys
// (a site's development key and production key, a desktop app's debug and release builds): each key keeps its own
// stored config and current-build record, opens only its own build in use, and a prune keeps every key's.
//   50.6 item 3  the vectors key_id, stored, in_use and prune_keeps of key_builds_50.json (test/vectors40, a byte copy
//                of the contract's) through the SDK's own code: the rules (key-builds.js), the platform client's view
//                of its stored state (api4.js) and the Controller's own adoption, open choice and prune
//   50.6 item 1  two keys on one store, one after the other, through the real Core: each uses only its own config and
//                opens only its own build in use; neither build is swept
//   50.6 item 2  a store written before 4.1.2: the Client's own key adopts its record and its config; the other key
//                installs its own build
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { keyIdOf, keyTagOf, storedOwner, inUseOf, pruneKeeps, currentName, CURRENT } from '../../sdk4/shared/key-builds.js';
import { Controller } from '../../sdk4/frame/controller.js';
import { QuranLab4 } from '../../sdk4/frame/api4.js';
import { InstallKeys } from '../../sdk4/frame/keys.js';
import { StateStore, MemoryKV, MemoryFiles, buildOf } from '../../sdk4/frame/stores.js';
import { QLC } from '../../sdk4/frame/core.js';
import { MODEL_REFUSED_KEY } from '../../web/platform/client.js';
import { fakeServer, derivedBuild, edSignBytes, signerPub, sha256, b64u, signCert } from './helpers/fake-api.mjs';
import { skip, dir, session, quiet, leasesOf, filesAsked } from './helpers/update.mjs';
import { hex } from '../../sdk4/shared/bytes.js';

const V = JSON.parse(readFileSync(new URL('../vectors40/key_builds_50.json', import.meta.url), 'utf8'));

test('the vectors file: section 50 of contract 1.34.0, its counts', () => {
  assert.equal(V.format, 'quranlab-contract.key-builds-50/1');
  assert.equal(V.section, '50');
  assert.equal(V.version, '1.34.0');
  for (const k of ['key_id', 'token', 'stored', 'in_use', 'prune_keeps', 'lease']) assert.equal(V[k].length, V.counts[k], k);
});

test('50.1 key_id: the key id of a developer key, null for a string not of its form; the tag of one with none is stable and no key id', async () => {
  for (const c of V.key_id) assert.equal(keyIdOf(c.key), c.key_id, c.name);
  for (const c of V.key_id) {
    const tag = await keyTagOf(c.key);
    if (c.key_id) assert.equal(tag, c.key_id, c.name);
    else {
      assert.match(tag, /^#[0-9a-f]{32}$/, c.name);
      assert.equal(await keyTagOf(c.key), tag, `${c.name}: the same tag every time`);
    }
  }
  assert.notEqual(await keyTagOf('qlk_v1_local_test_AbCdEfGhIjKlMnOpQrStUv'), await keyTagOf('qlk_v1_local_test_AbCdEfGhIjKlMnOpQrStUw'));
});

test('50.2 item 2 stored: whose the stored state is, and whether this Client uses it', () => {
  for (const c of V.stored) assert.deepEqual(storedOwner(c.key_id, c.stored_key, c.token_key), [c.owner, c.use], c.name);
});

test('50.2 item 3 in_use: this key\'s build in use, whether a record before 50 is adopted, and what the open does', () => {
  for (const c of V.in_use) assert.deepEqual(inUseOf(c.key_id, c.records, c.legacy, c.config), { inUse: c.in_use, adopted: c.adopted, open: c.open }, c.name);
});

test('50.2 item 4 prune_keeps: every build a key\'s record names, the record before 50\'s and the build just made current', () => {
  for (const c of V.prune_keeps) assert.deepEqual(pruneKeeps(c.records, c.legacy, c.keep), c.kept, c.name);
});

// a Controller with only its state (no Core, no network): what section 50 reads and writes is the KV
async function bare(keyId, entries = [], kv = new MemoryKV(new Map(entries))) {
  const c = Object.create(Controller.prototype);
  c.o = { leaseSaveWaitMs: 2000 };
  c.keyTag = keyId;
  c.model = null;
  c.state = await StateStore.open(kv);
  return c;
}
const manifestOf = (build) => [`manifest:${build}`, JSON.stringify({ files: [], contexts: ['c16_l64'], default_context: 'c16_l64', version: '4.0.0', model_id: 'm', encryption: { key_id: '0'.repeat(32) } })];
const recordOf = (build) => ({ build, version: '4.0.0', modelId: 'm', keyId: '0'.repeat(32) });

test('in_use through the Controller: a record before 50 adopted at the first read (on the web, the reading Client\'s: no stored token), and the open falls back only to this key\'s own build in use', async () => {
  let ran = 0;
  for (const c of V.in_use) {
    // (the web keeps no app token, so a record before 50 is always the reading Client's, 50.2 item 2: the cases of one
    // the other key owns are the rule's above, never a state the web can be in)
    if (c.legacy && c.legacy.owner !== c.key_id) continue;
    const builds = [...new Set([...c.records.map((r) => r.build), ...(c.legacy ? [c.legacy.build] : []), ...(c.config ? [c.config] : [])])];
    const ctl = await bare(c.key_id, [...c.records.map((r) => [currentName(r.key), recordOf(r.build)]), ...(c.legacy ? [[CURRENT, recordOf(c.legacy.build)]] : []), ...builds.map(manifestOf)]);
    ctl._adoptCurrent();
    assert.equal(ctl.state.get(CURRENT), null, `${c.name}: no record before 50 is left for another key to read`);
    assert.equal((ctl._current() || {}).build || null, c.in_use, `${c.name}: this key's build in use`);
    assert.equal((ctl._inUse() || {}).build || null, c.in_use, c.name);
    for (const r of c.records) if (r.key !== c.key_id) assert.equal(ctl.state.get(currentName(r.key)).build, r.build, `${c.name}: the other key's record as it was`);
    if (c.config) {
      // (every file of the build in use on the device: the open's choice is the record's alone)
      ctl._contextOnDevice = async () => 'c16_l64';
      const old = await ctl._fallback({ build: c.config, version: '4.0.0', modelId: 'm', keyId: '0'.repeat(32), pin: null });
      assert.equal(old ? old.build : null, c.open === 'in_use_update' ? c.in_use : null, `${c.name}: ${c.open}`);
    }
    ran++;
  }
  assert.ok(ran >= 13, `${ran} cases`);
});

test('prune_keeps through the Controller: the builds its prune keeps are every key\'s, read back from the store too; a store that cannot be read keeps everything', async () => {
  for (const c of V.prune_keeps) {
    const ctl = await bare('kr5ghj3zb5u6', [...c.records.map((r) => [currentName(r.key), recordOf(r.build)]), ...(c.legacy ? [[CURRENT, recordOf(c.legacy)]] : [])]);
    const named = await ctl._namedBuilds();
    assert.deepEqual([...new Set([...named, ...(c.keep ? [c.keep] : [])])].sort(), c.kept, c.name);
  }
  // a record another page of the site wrote after this page read its state
  const kv = new MemoryKV(new Map([[currentName('kr5ghj3zb5u6'), recordOf('a'.repeat(40))]]));
  const ctl = await bare('kr5ghj3zb5u6', [], kv);
  kv.m.set(currentName('kgo32vfzjoxh'), recordOf('b'.repeat(40)));
  assert.deepEqual(await ctl._namedBuilds(), ['a'.repeat(40), 'b'.repeat(40)]);
  assert.equal(await ctl._keepsFiles('b'.repeat(40)), true, 'the other key\'s build in use stays (a failed trial, a refused device form)');
  ctl._buildsInUse = async () => [];
  assert.equal(await ctl._keepsFiles('c'.repeat(40)), false);
  // the store cannot be read: nothing may go
  kv.load = async () => { throw new Error('UnknownError'); };
  assert.equal(await ctl._namedBuilds(), null);
  assert.equal(await ctl._keepsFiles('c'.repeat(40)), true);
});

// ---- 50.2 item 2 through the platform client (api4.js): the stored config and the remembered refusal are the key's

function standIn() {
  const pub = signerPub();
  const seen = [];
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    seen.push({ path: u.pathname, headers: Object.fromEntries(Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), v])) });
    if (u.pathname === '/v1/attest') {
      const install = hex(sha256(Buffer.from(JSON.parse(init.body).install_key, 'base64url')));
      return json(200, { token: 'qlt_tok', expires_in: 86400, install_cert: signCert({ app: 'https://app.example', platform: 'web', key: 'k', install, sign: '-', att: 'none', hw: 0,
        iat: 1, exp: 2000000000, recheck: 0, batch: '-', digest: '-' }) });
    }
    if (u.pathname === '/v1/config') {
      const now = Math.floor(Date.now() / 1000);
      const body = new TextEncoder().encode(JSON.stringify({ v: 1, issued_at: now, expires_at: now + 86400, flags: { analytics: true, issues: true } }));
      return new Response(body, { status: 200, headers: { etag: '"mine"', 'x-qlab-signature': 'ed25519=' + b64u(edSignBytes(body)), 'x-qlab-key-id': hex(sha256(pub).subarray(0, 8)), date: new Date().toUTCString() } });
    }
    return json(200, {});
  };
  return { fetch, seen, trustedKey: hex(pub) };
}
const KEYS = { kr5ghj3zb5u6: 'qlk_v1_kr5ghj3zb5u6_AbCdEfGhIjKlMnOpQrStUv', kgo32vfzjoxh: 'qlk_v1_kgo32vfzjoxh_AbCdEfGhIjKlMnOpQrStUv' };
const storedConfig = (key) => {
  const now = Math.floor(Date.now() / 1000);
  return { cfg: { v: 1, issued_at: now, expires_at: now + 86400, flags: { analytics: true, issues: true }, recommended: { revision: 'b'.repeat(40) } }, pin: null, etag: '"stored"', skew: 0, ...(key ? { key } : {}) };
};
async function platform(api, entries, keyId = 'kr5ghj3zb5u6') {
  const kv = new MemoryKV(new Map(entries));
  const state = await StateStore.open(kv);
  const ql = new QuranLab4({ key: KEYS[keyId], keyTag: await keyTagOf(KEYS[keyId]), site: 'https://app.example', apiUrl: 'https://api.test', fetch: api.fetch, trustedKeys: [api.trustedKey],
    state, keys: await InstallKeys.create(), autoSend: false });
  return { ql, kv, state };
}

test('stored through the platform client: another key\'s stored config is never the config in force nor an If-None-Match; one written before 4.1.2 is this key\'s; what it stores names its key', async () => {
  // (the web keeps no app token: the cases that a stored token decides are the rule's above, never a state of the web)
  const cases = V.stored.filter((x) => x.stored_key !== null || x.token_key === null);
  assert.equal(cases.length, 4);
  for (const c of cases) {
    const api = standIn();
    const { ql, state } = await platform(api, [['config', storedConfig(c.stored_key)]], c.key_id);
    assert.equal(!!ql.config, c.use, `${c.name}: in force at the start`);
    await ql.refreshConfig();
    const asked = api.seen.find((r) => r.path === '/v1/config');
    assert.equal(asked.headers['if-none-match'] === '"stored"', c.use, `${c.name}: its etag asked with`);
    assert.equal(state.get('config').key, c.key_id, `${c.name}: the config stored names this key`);
    ql.stopSchedule();
  }
});

test('the remembered refusal (15.3) is the key\'s: another key\'s stop is not in force here, and clearing this key\'s refusal never removes it', async () => {
  const other = { status: 401, code: 'invalid_key', reason: 'key_revoked', origin: null, from: 'api', key: 'kgo32vfzjoxh' };
  const api = standIn();
  const { ql, kv } = await platform(api, [[MODEL_REFUSED_KEY, other]]);
  assert.equal(ql.modelRefusal, null, 'the development key\'s stop does not stop the production key');
  ql.syncRefusal();
  assert.equal(ql.modelRefusal, null);
  ql.state.set(MODEL_REFUSED_KEY, null);
  await ql.state.flush();
  assert.deepEqual(kv.m.get(MODEL_REFUSED_KEY), other, 'kept for its own key');
  // one written before 4.1.2 (no key) is this key's
  const was = { ...other };
  delete was.key;
  const two = await platform(standIn(), [[MODEL_REFUSED_KEY, was]]);
  assert.equal(two.ql.modelRefusal && two.ql.modelRefusal.code, 'invalid_key');
  // and one this key stores names it
  two.ql._clearRefusal();
  two.ql._refusal(Object.assign(new Error('x'), { status: 401, code: 'invalid_key', reason: 'key_revoked' }));
  assert.equal(two.state.get(MODEL_REFUSED_KEY).key, 'kr5ghj3zb5u6');
});

// ---- 50.6 items 1 and 2 through the real Core: two keys of one app on one store

const P = 'qlk_v1_appprod_pppppppppppppppppppppp', D = 'qlk_v1_appdev_dddddddddddddddddddddd';
async function twoKeys() {
  const next = derivedBuild(dir, 'p3a-next');
  // (one app, its two keys: the production key's config names a (stable), the development key's b (beta))
  const srvP = await fakeServer({ cdnDir: dir, apiKey: P, keyId: 'appprod', builds: [next] });
  const srvD = await fakeServer({ cdnDir: dir, apiKey: D, keyId: 'appdev', builds: [next] });
  const [a, b] = srvP.builds;
  assert.equal(srvD.builds[1].build, b.build);
  srvD.serve(b.build);
  return { srvP, srvD, a, b, files: new MemoryFiles(), kv: new MemoryKV() };
}
const deviceForms = async (files, build) => (await files.list()).filter((x) => buildOf(x.path) === build && x.form === QLC.FORM_DEVICE).length;

test('50.6 item 1, the report: the development key opened b; the production key then opens a, its own config\'s build, as a first install, never b; each key again opens its own; neither build is swept; offline, each key\'s own config only', { skip }, async () => {
  const { srvP, srvD, a, b, files, kv } = await twoKeys();
  const d1 = await session(srvD, { files, kv });
  assert.equal((await d1.openModel()).build, b.build);
  await d1.close();
  assert.equal(kv.m.get(currentName('appdev')).build, b.build);
  assert.equal(kv.m.get('config').key, 'appdev', 'the stored config names the key it was asked under');
  assert.equal(kv.m.has(CURRENT), false);
  const bForms = await deviceForms(files, b.build);
  assert.ok(bForms > 0);

  const p1 = await session(srvP, { files, kv });
  assert.equal(p1.ql.config.recommended.revision, a.build, 'its own config, fetched: the development key\'s is not in force');
  assert.equal((await p1.openModel()).build, a.build, 'a first install of a: the development key\'s build in use is never opened');
  await quiet(p1);
  await p1.close();
  assert.equal(leasesOf(srvP, b.build), 0, 'b never leased for the production key');
  assert.equal(kv.m.get(currentName('appprod')).build, a.build);
  assert.equal(kv.m.get(currentName('appdev')).build, b.build, 'the development key\'s record as it was');
  assert.ok(await deviceForms(files, a.build) > 0);
  assert.equal(await deviceForms(files, b.build), bForms, 'b, the development key\'s build in use, not swept');
  assert.ok(kv.m.has(`manifest:${b.build}`));

  const d2 = await session(srvD, { files, kv });
  const askedB = filesAsked(srvD, b.build);
  assert.equal((await d2.openModel()).build, b.build, 'the development key opens its own build in use');
  await quiet(d2);
  await d2.close();
  assert.equal(leasesOf(srvD, a.build), 0, 'a never leased for the development key');
  assert.equal(filesAsked(srvD, b.build), askedB, 'with no download');
  assert.ok(await deviceForms(files, a.build) > 0, 'a, the production key\'s build in use, not swept');
  assert.equal(kv.m.get(currentName('appprod')).build, a.build);
  assert.equal(kv.m.has('token'), false, 'no app token is stored: each page attests with its own key');

  // offline, with the development key's config stored: the production key has no config in force and opens its own
  // build in use from its kept lease
  srvP.state.offline = true;
  const p2 = await session(srvP, { files, kv });
  assert.equal(p2.ql.config, null, 'the development key\'s stored config is never this key\'s');
  assert.equal((await p2.openModel()).build, a.build);
  await p2.close();
  assert.equal(kv.m.get(currentName('appdev')).build, b.build);
});

test('50.6 item 2: a store as 4.1.1 left it (one current-build record, a config with no key): the Client\'s own key adopts both, offline too; the other key installs its own build', { skip }, async () => {
  const { srvP, srvD, a, b, files, kv } = await twoKeys();
  const p1 = await session(srvP, { files, kv });
  assert.equal((await p1.openModel()).build, a.build);
  await p1.close();
  // (before section 50: `files.current` and the config, neither naming a key)
  kv.m.set(CURRENT, kv.m.get(currentName('appprod')));
  kv.m.delete(currentName('appprod'));
  const cfg = kv.m.get('config');
  delete cfg.key;
  kv.m.set('config', cfg);

  srvP.state.offline = true;
  const p2 = await session(srvP, { files, kv });
  assert.equal(p2.ql.config && p2.ql.config.recommended.revision, a.build, 'the config stored before 4.1.2 is this key\'s, in force');
  assert.equal(p2.state.get(currentName('appprod')).build, a.build, 'the record adopted at the first read');
  assert.equal(p2.state.get(CURRENT), null, 'and moved');
  assert.equal((await p2.openModel()).build, a.build);
  await p2.close();
  srvP.state.offline = false;
  assert.equal(kv.m.has(CURRENT), false, 'no record before 50 left for the other key to read as its own');

  const d = await session(srvD, { files, kv });
  assert.equal((await d.openModel()).build, b.build, 'no record of its own: a first install of its own config\'s build, never a');
  await quiet(d);
  await d.close();
  assert.equal(leasesOf(srvD, a.build), 0);
  assert.equal(kv.m.get(currentName('appdev')).build, b.build);
  assert.equal(kv.m.get(currentName('appprod')).build, a.build);
  assert.ok(await deviceForms(files, a.build) > 0, 'a, the production key\'s build in use, not swept');
});
