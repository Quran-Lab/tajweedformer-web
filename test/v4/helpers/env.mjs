// Where the Node tests find the packaged engine and the test build (both outside the repository's tracked files).
//
//   QL_ENGINE_DIR  a folder with qlcore.mjs and qlcore.wasm (default: dist/engine/<dist/engine/LATEST>, made by
//                  `python scripts/build_web4.py engine`)
//   QL_TEST_BUILD  a protected TEST build's CDN folder, sdk/v4.0 with manifest.json and the .qle files (made by
//                  quranlab-core tools/make_test_build.py with the contract's test keys)
// A test that needs one of them and does not find it says so and is skipped.
import { existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

export function engineDir() {
  if (process.env.QL_ENGINE_DIR) return process.env.QL_ENGINE_DIR;
  const latest = join(ROOT, 'dist', 'engine', 'LATEST');
  return existsSync(latest) ? join(ROOT, 'dist', 'engine', readFileSync(latest, 'utf8').trim()) : null;
}

export function testBuild() {
  const d = process.env.QL_TEST_BUILD;
  return d && existsSync(join(d, 'manifest.json')) ? d : null;
}

/**
 * 4.1.0: a second protected test build of the same model and version, at the same paths and under another key (a new
 * build of an installed version): QL_TEST_BUILD_B, else a sibling of QL_TEST_BUILD that is one (web4-tb beside web4-tb-synth), or null.
 */
export function testBuildB() {
  const a = testBuild();
  if (!a) return null;
  const read = (d) => { try { return JSON.parse(readFileSync(join(d, 'manifest.json'), 'utf8')); } catch (_) { return null; } };
  const ma = read(a);
  const cands = [process.env.QL_TEST_BUILD_B, ...['web4-tb', 'web4-tb-synth'].map((n) => join(dirname(a), n))].filter(Boolean);
  for (const d of cands) {
    const mb = read(d);
    if (!mb || d === a || !ma || mb.model_id !== ma.model_id || mb.version !== ma.version || mb.encryption.key_id === ma.encryption.key_id) continue;
    const paths = (m) => m.files.map((f) => f.path).sort().join(' ');
    if (paths(ma) === paths(mb)) return d;
  }
  return null;
}

/**
 * Two byte arrays are the same bytes, asserted without handing them to node:assert's diff: a failing deepEqual of a
 * file of megabytes builds its message from every byte and grows without bound (one such failure took 100 GB,
 * an empty array against a 3 MiB file). The message names the lengths and the first byte that differs.
 */
export function sameBytes(actual, expected, what = 'the bytes') {
  const a = actual ? new Uint8Array(actual.buffer || actual, actual.byteOffset || 0, actual.byteLength ?? actual.length) : new Uint8Array(0);
  const b = new Uint8Array(expected.buffer || expected, expected.byteOffset || 0, expected.byteLength ?? expected.length);
  if (a.length === b.length && Buffer.compare(Buffer.from(a.buffer, a.byteOffset, a.length), Buffer.from(b.buffer, b.byteOffset, b.length)) === 0) return;
  let i = 0;
  while (i < Math.min(a.length, b.length) && a[i] === b[i]) i++;
  throw new Error(`${what}: ${a.length} bytes where ${b.length} were expected, first difference at byte ${i}`);
}

/** { factory, wasm } of the one-thread engine, or null. */
export async function loadEngine(variant = 'st') {
  const d = engineDir();
  const suf = variant === 'mt' ? '-mt' : '';
  if (!d || !existsSync(join(d, `qlcore${suf}.mjs`))) return null;
  const factory = (await import(pathToFileURL(join(d, `qlcore${suf}.mjs`)).href)).default;
  return { factory, wasm: new Uint8Array(readFileSync(join(d, `qlcore${suf}.wasm`))), dir: d };
}
