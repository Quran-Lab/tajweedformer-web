// Contract section 43 (REFERENCE_FULL.md): the whole reference data from the public pack, web and Node. The engine's
// open reader (sdk4/shared/reference-reader.js, tajweed/src/reference.c compiled alone) is held to the vectors
// (test/vectors43, byte copies of the contract's reference_vectors, 43.8) byte for byte; the SDK's fetch() and reads go
// through the real Core's model and the stand-in, which serves a pack made of the vectors' table.zfx (12 ayahs) from
// its models host with no key, and names it in the signed config. With the real pack on the machine (QL_REFERENCE_PACK,
// the plain expected_tj3.zfx; else dist/reference/expected_tj3.zfx) all 41 vectors and all 6,236 ayahs are checked too.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { existsSync, readFileSync, readdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fakeServer, patient } from './helpers/fake-api.mjs';
import { loadEngine, testBuild, ROOT } from './helpers/env.mjs';
import { Controller } from '../../sdk4/frame/controller.js';
import { MemoryFiles, MemoryKV } from '../../sdk4/frame/stores.js';
import { DirPacks } from '../../sdk4/node/files.js';
import { PackReader, packOf, ayahExists, inflateBounded } from '../../sdk4/shared/reference-pack.js';
import { classify } from '../../web/platform/error-reports.js';

const engine = await loadEngine();
const dir = testBuild();
const skip = !engine ? 'no packaged engine' : !dir ? 'no protected test build (QL_TEST_BUILD)' : false;
const V = fileURLToPath(new URL('../vectors43/', import.meta.url));
const INDEX = JSON.parse(readFileSync(join(V, 'index.json'), 'utf8'));
const TABLE = new Uint8Array(readFileSync(join(V, 'table.zfx')));
const VECTORS = readdirSync(V).filter((n) => /^\d+_\d+\.json$/.test(n)).map((n) => { const [s, a] = n.slice(0, -5).split('_').map(Number); return { n, s, a, bytes: readFileSync(join(V, n), 'utf8') }; });
const sha = (b) => createHash('sha256').update(b).digest('hex');
const PACK_PATH = process.env.QL_REFERENCE_PACK || join(ROOT, 'dist', 'reference', 'expected_tj3.zfx');
const PACK = existsSync(PACK_PATH) ? new Uint8Array(readFileSync(PACK_PATH)) : null;

// a pack made of the bytes of a table, as the config names it (43.3) and the CDN serves it (43.2)
function packFor(plain) {
  const gz = gzipSync(Buffer.from(plain), { level: 9 });
  const s = sha(plain);
  const tokens = Buffer.from(plain.subarray(72, 104)).toString('hex');
  return { gz: new Uint8Array(gz), record: { riwaya: 'hafs', path: `/reference/hafs/${s}/expected_tj3.zfx.gz`, sha256: s, size: plain.length, gz_sha256: sha(gz), gz_size: gz.length, tokens_sha256: tokens } };
}
// a record serialised to the canonical JSON with one LF (43.5.4)
const canonical = (s, a, words, crossAyah) => JSON.stringify({ surah: s, ayah: a, words, crossAyah }) + '\n';
// the record's units with the bars between words (43.8 step 2)
const barred = (words) => words.flatMap((w, i) => (i ? [1, ...w.units] : [...w.units]));

async function page(srv, { files = new MemoryFiles(), kv = new MemoryKV(), o = {} } = {}) {
  const c = patient(new Controller({ key: srv.apiKey, site: srv.site, apiUrl: 'https://api.test', modelsUrl: 'https://cdn.test/models', fetch: srv.fetch,
    files, kv, engine, trustedKeys: [srv.trustedKey], turnstile: srv.turnstile, autoSend: false, ...o }));
  await c.init();
  return c;
}
const codeOf = async (p) => { try { await p; return null; } catch (e) { return { code: e.code, cause: classify(e), errorCode: e.error_code }; } };

test('43.8 step 1 to 3: the open reader over table.zfx: the records of the 12 vector ayahs it holds are the vectors\' bytes; units() is the words\' units with the bars; names() is index.json\'s', async () => {
  const r = await PackReader.open(TABLE, { all: true });
  let n = 0;
  for (const v of VECTORS) {
    const rec = r.ayah(v.s, v.a);
    if (!rec) continue;
    assert.equal(canonical(v.s, v.a, rec.words, rec.crossAyah), v.bytes, v.n);
    assert.deepEqual(r.units(v.s, v.a).units, barred(rec.words), `${v.n}: units`);
    n++;
  }
  assert.equal(n, 12, 'the 12 vector ayahs table.zfx holds');
  // (table.zfx holds the names its rows use, each one of the pack's)
  const names = r.names();
  assert.ok(names.length >= 1 && names.every((x) => INDEX.names.includes(x)), JSON.stringify(names));
  for (const v of VECTORS) { const rec = r.ayah(v.s, v.a); if (rec) for (const w of rec.words) for (const f of w.forms) if (f.wajh !== null) assert.ok(names.includes(f.wajh), f.wajh); }
  r.close();
});

test('43.8 steps 1, 3 and 6: the open reader over the real pack: all 41 vectors byte for byte, the names, and all 6,236 ayahs against all_ayahs', { skip: !PACK && `no reference pack on this machine (QL_REFERENCE_PACK, or ${PACK_PATH})` }, async () => {
  assert.equal(sha(PACK), INDEX.pack ? INDEX.pack.sha256 : '4e17b776b3b88b4d6d45f39ebf49654aa9593501ce7053b18152e57f1271cdc6');
  const r = await PackReader.open(PACK, { all: true });
  assert.equal(r.tokensSha256(), '66fe6eb81b15506270f9e3c6efb0724cda757cd54326f26ca4bcd6be4f3b2aa4');
  for (const v of VECTORS) {
    const rec = r.ayah(v.s, v.a);
    assert.equal(canonical(v.s, v.a, rec.words, rec.crossAyah), v.bytes, v.n);
    assert.deepEqual(r.units(v.s, v.a).units, barred(rec.words), `${v.n}: units`);
  }
  assert.equal(VECTORS.length, 41);
  assert.deepEqual(r.names(), INDEX.names);
  const h = createHash('sha256');
  let bytes = 0, ayahs = 0;
  for (let s = 1; s <= 114; s++) {
    for (let a = 1; ayahExists(s, a); a++) { const j = r.ayahJson(s, a) + '\n'; h.update(j); bytes += Buffer.byteLength(j); ayahs++; }
  }
  assert.deepEqual([ayahs, bytes, h.digest('hex')], [6236, INDEX.all_ayahs.bytes, INDEX.all_ayahs.sha256]);
  r.close();
});

test('43.3: the config\'s reference is used only when every field is present and well formed', () => {
  const ok = packFor(TABLE).record;
  assert.deepEqual(packOf({ reference: ok }), ok);
  assert.deepEqual(packOf({ reference: { ...ok, later: 1 } }), ok, 'a field added later is ignored');
  for (const bad of [{ riwaya: 'warsh' }, { sha256: 'AB'.repeat(32) }, { size: 0 }, { gz_size: 67_108_865 }, { tokens_sha256: 'x' }, { path: ok.path.replace('hafs', 'hafs/') }, { size: 1.5 }]) {
    assert.equal(packOf({ reference: { ...ok, ...bad } }), null, JSON.stringify(bad));
  }
  assert.equal(packOf({}), null);
});

test('43.4.2 step 3: the inflate stops at size + 1 bytes', async () => {
  const gz = gzipSync(Buffer.alloc(100000, 7));
  assert.equal((await inflateBounded(new Uint8Array(gz), 1001)).length, 1001);
  assert.equal((await inflateBounded(new Uint8Array(gz), 200000)).length, 100000);
});

test('43.4, 43.7, 43.8 step 4: before fetch() words() is pack_download (verify, missing) and words(2, 287) invalid_argument; fetch() stores the pack with no key and no token; words(), crossAyah() and names() are the vectors\'; units() is unchanged', { skip }, async () => {
  const pk = packFor(TABLE);
  const srv = await fakeServer({ cdnDir: dir, reference: pk });
  const c = await page(srv);
  const info = await c.openModel();
  assert.equal(info.reference, true);
  assert.equal(info.referenceDownloaded, false, 'the named pack is not stored yet');
  const before = await codeOf(c.referenceWords({ surah: 1, ayah: 1 }));
  assert.deepEqual([before.code, before.errorCode, before.cause.stage, before.cause.reason], ['reference_missing', 'pack_download', 'verify', 'missing']);
  assert.equal((await codeOf(c.referenceWords({ surah: 2, ayah: 287 }))).code, 'invalid_argument');
  assert.deepEqual(await c.referenceFetch(), { stored: true });
  assert.equal(srv.state.refAsked, 1);
  assert.ok(!srv.state.refHeaders[0].authorization && !srv.state.refHeaders[0]['x-qlab-key'], 'no key, no token');
  assert.deepEqual(await c.referenceState(), { present: true, downloaded: true });
  let n = 0;
  for (const v of VECTORS) {
    if (!(await PackReader.open(TABLE, { all: false }).then((r) => { const has = !!r.units(v.s, v.a); r.close(); return has; }))) continue;
    const words = await c.referenceWords({ surah: v.s, ayah: v.a });
    const cross = await c.referenceCrossAyah({ surah: v.s, ayah: v.a });
    assert.equal(canonical(v.s, v.a, words, cross), v.bytes, v.n);
    const u = await c.reference({ surah: v.s, ayah: v.a });
    assert.deepEqual(u.units, barred(words), `${v.n}: units() from the build's own table, unchanged`);
    n++;
  }
  assert.equal(n, 12);
  const names = await c.referenceNames();
  const direct = await PackReader.open(TABLE, { all: true });
  assert.deepEqual(names, direct.names(), 'the names of the pack in force');
  direct.close();
  await c.close();
});

test('43.4.2, 43.8 step 5: removeModels() leaves the stored pack, a second fetch() makes no request, and a page offline reads it', { skip }, async () => {
  const pk = packFor(TABLE);
  const srv = await fakeServer({ cdnDir: dir, reference: pk });
  const files = new MemoryFiles(), kv = new MemoryKV();
  const c = await page(srv, { files, kv });
  await c.openModel();
  await c.referenceFetch();
  await c.removeModels();
  assert.ok((await files.list()).some((x) => x.path === `reference/hafs/${pk.record.sha256}/expected_tj3.zfx`), 'the pack stays');
  assert.ok(!(await files.list()).some((x) => !x.path.startsWith('reference/')), 'every model file went');
  await c.openModel();
  await c.referenceFetch();
  assert.equal(srv.state.refAsked, 1, 'no second request');
  await c.close();
  const d = await page(srv, { files, kv });
  await d.openModel();
  srv.state.offline = true;
  const w = await d.referenceWords({ surah: 1, ayah: 1 });
  assert.equal(canonical(1, 1, w, await d.referenceCrossAyah({ surah: 1, ayah: 1 })), VECTORS.find((v) => v.n === '1_1.json').bytes);
  await d.close();
});

for (const [name, change, want] of [
  ['gz_sha256 not the served bytes\'', (pk) => ({ ...pk.record, gz_sha256: '0'.repeat(64) }), ['pack_mismatch', 'download', 'hash']],
  ['the served bytes changed', null, ['pack_mismatch', 'download', 'hash']],
  ['for other tokens', (pk) => ({ ...pk.record, tokens_sha256: 'f'.repeat(64) }), ['pack_mismatch', 'verify', 'incompatible']],
]) {
  test(`43.7, 43.8 step 4: a pack whose check fails (${name}) is pack_mismatch, and nothing is stored`, { skip }, async () => {
    const pk = packFor(TABLE);
    const srv = await fakeServer({ cdnDir: dir, reference: pk });
    if (change) srv.state.reference = change(pk); else srv.state.refCorrupt = true;
    const files = new MemoryFiles();
    const c = await page(srv, { files });
    await c.openModel();
    const e = await codeOf(c.referenceFetch());
    assert.deepEqual([e.code, e.errorCode, e.cause.stage, e.cause.reason], ['reference_missing', ...want]);
    assert.ok(!(await files.list()).some((x) => x.path.startsWith('reference/')), 'nothing stored');
    assert.equal(c.state.get('reference.stored'), null);
    await c.close();
  });
}

test('43.7: a fetch() with no answer is pack_download (download, network); no pack named and none stored is pack_mismatch (verify, missing)', { skip }, async () => {
  const pk = packFor(TABLE);
  const srv = await fakeServer({ cdnDir: dir, reference: pk });
  const c = await page(srv);
  await c.openModel();
  srv.state.refStatus = 500;
  const e = await codeOf(c.referenceFetch());
  assert.deepEqual([e.code, e.errorCode, e.cause.stage], ['reference_missing', 'pack_download', 'download']);
  await c.close();
  const srv2 = await fakeServer({ cdnDir: dir });
  const d = await page(srv2);
  const info = await d.openModel();
  assert.equal(info.reference, true, 'the build ships its own table');
  assert.deepEqual(await d.referenceFetch(), { stored: false }, 'no pack named: what it fetched before');
  const m = await codeOf(d.referenceNames());
  assert.deepEqual([m.code, m.errorCode, m.cause.stage, m.cause.reason], ['reference_missing', 'pack_mismatch', 'verify', 'missing']);
  await d.close();
});

test('43.4.2 step 5 (Node): the pack at <storage>/reference/<riwaya>/<sha256>/expected_tj3.zfx, written through a temporary file; every other pack of the riwaya goes', async () => {
  const d = mkdtempSync(join(tmpdir(), 'ql-ref-'));
  try {
    const p = new DirPacks(d);
    await p.put('hafs', 'a'.repeat(64), Uint8Array.of(1, 2));
    await p.put('hafs', 'b'.repeat(64), TABLE);
    assert.ok(existsSync(join(d, 'reference', 'hafs', 'b'.repeat(64), 'expected_tj3.zfx')));
    assert.ok(!existsSync(join(d, 'reference', 'hafs', 'a'.repeat(64))), 'the other pack went');
    assert.equal(Buffer.compare(Buffer.from(await p.get('hafs', 'b'.repeat(64))), Buffer.from(TABLE)), 0);
    assert.equal(await p.get('hafs', 'c'.repeat(64)), null);
    assert.deepEqual(readdirSync(join(d, 'reference', 'hafs', 'b'.repeat(64))), ['expected_tj3.zfx'], 'no temporary file left');
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('43.4.3: units() reads the pack when the build\'s own table is not on the device and a stored pack names the model\'s tokens; with no such pack it answers as before, from the Core', { skip }, async () => {
  const pk = packFor(TABLE);
  const srv = await fakeServer({ cdnDir: dir, reference: pk });
  const c = await page(srv);
  await c.openModel();
  await c.referenceFetch();
  const md = c.model, ref = md.man.m.files.find((f) => f.role === 'reference');
  assert.ok(ref, 'the test build ships its own table');
  // its own table gone from the device (an optional file never fetched): the pack is read, the Core is not asked
  await c._serial(() => c._fs(md.src.build).drop(2, ref.decoded.path));
  assert.equal(await c._fs(md.src.build).has(2, ref.decoded.path), false);
  let core = 0;
  const re = c.core.referenceExpected.bind(c.core);
  c.core.referenceExpected = (s, a) => { core++; return re(s, a); };
  const u = await c.reference({ surah: 1, ayah: 1 });
  const words = await c.referenceWords({ surah: 1, ayah: 1 });
  assert.deepEqual(u.units, barred(words), 'the units of the pack');
  assert.equal(core, 0, 'no read of the build\'s table');
  await c.close();
  // no pack stored: units() as before, from the Core (its own failure, never a pack cause)
  const srv2 = await fakeServer({ cdnDir: dir });
  const d = await page(srv2);
  await d.openModel();
  await d._serial(() => d._fs(d.model.src.build).drop(2, ref.decoded.path));
  const e = await codeOf(d.reference({ surah: 1, ayah: 1 }));
  assert.equal(e && e.code, 'reference_missing');
  assert.ok(e.errorCode !== 'pack_download' && e.errorCode !== 'pack_mismatch', `no pack cause (${e.errorCode})`);
  assert.deepEqual(await d.referenceState(), { present: true, downloaded: false }, 'isDownloaded: the build\'s own file is not on the device');
  await d.close();
});
