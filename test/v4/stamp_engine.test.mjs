// scripts/stamp-engine.mjs: the publish workflow sets the Node entry's built-in engine (sdk4/node/engine.js
// BUILTIN_ENGINE) only to a build Quran Lab serves, verified as the Node path verifies it. A stand-in host with the
// contract's test key; nothing reaches Quran Lab.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import { stampSource, verifyServedEngine, ENGINE_FILE } from '../../scripts/stamp-engine.mjs';
import { engineIndexText, verifyEngineIndex, variantFiles } from '../../sdk4/shared/engine-index.js';
import { QURANLAB_PUBLIC_KEY_HEX } from '../../web/tajweed/manifest.js';
import { hex } from '../../sdk4/shared/bytes.js';
import { edSignBytes, signerPub, b64u } from './helpers/fake-api.mjs';

const ID = '20261118.0123456789ab';
const PUB = signerPub();
const utf8 = (s) => new TextEncoder().encode(s);
const FILES = [{ name: 'qlcore.wasm', sha256: 'ab'.repeat(32), size: 3 }, { name: 'qlcore.mjs', sha256: 'cd'.repeat(32), size: 2 }];

async function host(indexFor) {
  const kid = hex(new Uint8Array(await webcrypto.subtle.digest('SHA-256', PUB))).slice(0, 16);
  const asked = [];
  const fetch = async (url) => {
    asked.push(url);
    const m = /\/4\/engine\/([^/]+)\/index\.json$/.exec(url);
    const text = m && indexFor(m[1]);
    if (!text) return new Response('not found', { status: 404 });
    return new Response(JSON.stringify({ text, kid, sig: b64u(edSignBytes(utf8(text))) }), { status: 200 });
  };
  return { fetch, asked, opts: { base: 'https://engine.test/4/engine/', pinned: [hex(PUB)], fetch } };
}

test('the source tree has one BUILTIN_ENGINE line, the production engine of 4.1.0 (4.0 and its c3 engine); stamping rewrites that line only', () => {
  const src = readFileSync(ENGINE_FILE, 'utf8');
  // (4.1.0: the release names 4.0's engine, 20261118.4b211eb5e29a, Core 4.0.0-c3; the frame's production bundle the same,
  // scripts/build_web4.py PRODUCTION_ENGINE)
  assert.match(src, /^export const BUILTIN_ENGINE = '20261118\.4b211eb5e29a';$/m);
  // (scripts/build_web4.py is Quran Lab's own, never in the public copy: checked where it is)
  const pyUrl = new URL('../../scripts/build_web4.py', import.meta.url);
  if (existsSync(pyUrl)) assert.match(readFileSync(pyUrl, 'utf8'), /^PRODUCTION_ENGINE = "20261118\.4b211eb5e29a"$/m);
  const out = stampSource(src, ID);
  assert.match(out, new RegExp(`^export const BUILTIN_ENGINE = '${ID.replace('.', '\\.')}';$`, 'm'));
  const a = src.split('\n'), b = out.split('\n');
  assert.equal(a.length, b.length);
  assert.equal(a.filter((l, i) => l !== b[i]).length, 1);
  assert.equal(stampSource(out, '20261119.ba9876543210').includes("'20261119.ba9876543210'"), true, 'a stamped tree can be stamped again');
  for (const bad of ['', 'latest', '2026111.0123456789ab', '20261118.0123456789AB', "20261118.0123456789ab'; evil()"]) {
    assert.throws(() => stampSource(src, bad), /not an engine id/, bad);
  }
  assert.throws(() => stampSource(src + '\nexport const BUILTIN_ENGINE = null;\n', ID), /2 BUILTIN_ENGINE lines/);
});

test('only a served build signed with the pinned key, naming the same id, with the one-thread variant, is stamped', async () => {
  const good = await host((id) => engineIndexText({ engine: id, core: { release: '4.0.0-c1', commit: '932f419' }, files: FILES }));
  const idx = await verifyServedEngine(ID, good.opts);
  assert.equal(idx.engine, ID);
  assert.deepEqual(good.asked, [`https://engine.test/4/engine/${ID}/index.json`]);
  // not served
  const none = await host(() => null);
  await assert.rejects(verifyServedEngine(ID, none.opts), /answered 404/);
  // the index of another build at this id's address
  const other = await host(() => engineIndexText({ engine: '20261117.ffffffffffff', core: { release: '4.0.0-c1', commit: '932f419' }, files: FILES }));
  await assert.rejects(verifyServedEngine(ID, other.opts), /not of 20261118/);
  // threads only: nothing the Node path can run
  const mt = await host((id) => engineIndexText({ engine: id, core: { release: '4.0.0-c1', commit: '932f419' },
    files: [{ name: 'qlcore-mt.wasm', sha256: 'ab'.repeat(32), size: 3 }, { name: 'qlcore-mt.mjs', sha256: 'cd'.repeat(32), size: 2 }] }));
  await assert.rejects(verifyServedEngine(ID, mt.opts), /one-thread variant/);
  // signed with a key that is not pinned
  await assert.rejects(verifyServedEngine(ID, { ...good.opts, pinned: ['11'.repeat(32)] }), { code: 'key' });
  await assert.rejects(verifyServedEngine('latest', good.opts), /not an engine id/);
});

// the 4.1.0-c4 engine (dist/engine/<id>, the signed build as uploaded, named by no bundle yet; not in the repository): its
// index verifies with Quran Lab's pinned production key and names the Core 4.1.0-c4 from c8377a2
const PROD_DIR = new URL('../../dist/engine/20261205.581d82ad727e/', import.meta.url);
test('the pinned production engine verifies with the pinned key: 20261205.581d82ad727e, Core 4.1.0-c4 (c8377a2), every file its own hash', { skip: !existsSync(new URL('index.json', PROD_DIR)) && 'no copy of the production engine in dist/engine' }, async () => {
  const idx = await verifyEngineIndex(JSON.parse(readFileSync(new URL('index.json', PROD_DIR), 'utf8')), [QURANLAB_PUBLIC_KEY_HEX]);
  assert.equal(idx.engine, '20261205.581d82ad727e');
  assert.deepEqual([idx.core.release, idx.core.commit], ['4.1.0-c4', 'c8377a2']);
  assert.ok(variantFiles(idx, 'st') && variantFiles(idx, 'mt'));
  for (const f of idx.files) {
    const b = readFileSync(new URL(f.name, PROD_DIR));
    assert.equal(b.length, f.size, f.name);
    assert.equal(hex(new Uint8Array(await webcrypto.subtle.digest('SHA-256', b))), f.sha256, f.name);
  }
});
