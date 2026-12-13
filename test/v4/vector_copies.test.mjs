// The contract vectors this repository carries (test/vectors40) are byte copies of the contract's (sdk_4.0.0/vectors) at
// the commit .github/ci-inputs.sh pins, checked against the contract checkout QL_CONTRACT names when it is set (in CI,
// that pinned commit): the 4.0 vectors of sections 22 to 40, per_ayah_40.json (ANALYTICS_40.md 22.7),
// update_outcomes_44.json (UPDATE_41.md, section 44) and key_builds_50.json (KEY_BUILDS_50.md, section 50).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('../vectors40/', import.meta.url));
const CONTRACT = process.env.QL_CONTRACT;
const skip = !CONTRACT || !existsSync(join(String(CONTRACT), 'vectors')) ? 'QL_CONTRACT is not set (the contract\'s sdk_4.0.0 folder)' : false;

test('every vector copy of test/vectors40 is the contract\'s, byte for byte', { skip }, () => {
  const names = readdirSync(HERE).filter((n) => n.endsWith('.json')).sort();
  for (const n of ['errors_40.json', 'no_wait_40.json', 'share_write_40.json', 'steering_40.json', 'split_40.json', 'api_40.json', 'sdk_latest_40.json', 'continuity_40.json', 'attest_40.json', 'endpoints_40.json', 'per_ayah_40.json', 'update_outcomes_44.json', 'key_builds_50.json']) assert.ok(names.includes(n), n);
  for (const n of names) {
    const theirs = join(String(CONTRACT), 'vectors', n);
    assert.ok(existsSync(theirs), `${n} is in the contract`);
    assert.ok(Buffer.compare(readFileSync(join(HERE, n)), readFileSync(theirs)) === 0, `${n} is the contract's, byte for byte`);
  }
});

// section 43 (REFERENCE_FULL.md 43.8): test/vectors43 is the contract's reference_vectors, byte for byte, at the pin
const HERE43 = fileURLToPath(new URL('../vectors43/', import.meta.url));
test('every reference vector of test/vectors43 is a byte copy of the contract reference_vectors', { skip }, () => {
  const theirsDir = join(String(CONTRACT), 'reference_vectors');
  const mine = readdirSync(HERE43).sort(), theirs = readdirSync(theirsDir).sort();
  assert.deepEqual(mine, theirs, 'the same files');
  assert.ok(mine.includes('index.json') && mine.includes('table.zfx') && mine.filter((n) => /^\d+_\d+\.json$/.test(n)).length === 41);
  for (const n of mine) assert.ok(Buffer.compare(readFileSync(join(HERE43, n)), readFileSync(join(theirsDir, n))) === 0, `${n} is the contract's, byte for byte`);
});
