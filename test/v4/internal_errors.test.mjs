// 4.0.5: only a check of the app's own arguments gives invalid_argument. On 4.0.2, iOS 17/18
// WebKit has the OPFS sync access handle but no createWritable: the store's put() threw a TypeError, toTajweedError
// mapped every TypeError and RangeError to invalid_argument, and invalid_argument is never reported (the app's own
// mistake), so those failures were silent. An internal failure of any class is now the call's fallback (engine_failed
// at the frame's boundary, storage_failed where a store failed), reported like any other; an argument check marks its
// error (argumentError) and keeps invalid_argument.
import test from 'node:test';
import assert from 'node:assert/strict';
import { toTajweedError, argumentError, TajweedError } from '../../web/api/errors.js';
import { errorOf, serve } from '../../sdk4/frame/serve.js';
import { storeFailure } from '../../sdk4/frame/stores.js';

const map = (e, o) => toTajweedError(e, o).code;

test('an internal TypeError or RangeError is the call\'s fallback, never invalid_argument', () => {
  const webkit = new TypeError('h.createWritable is not a function. (In \'h.createWritable()\', \'h.createWritable\' is undefined)');
  assert.equal(map(webkit), 'engine_failed');
  assert.equal(map(webkit, { fallback: 'storage_failed' }), 'storage_failed');
  assert.equal(map(new TypeError('Cannot read properties of undefined (reading \'length\')')), 'engine_failed');
  assert.equal(map(new RangeError('Invalid array length')), 'engine_failed');
  assert.equal(map(new RangeError('WebAssembly.Memory(): could not allocate memory')), 'engine_failed');
  // the frame's boundary (serve's errorOf): engine_failed
  assert.equal(errorOf(webkit).code, 'engine_failed');
  // a store that failed, tagged where it failed (4.0.2): storage_failed, whatever its class
  assert.equal(map(storeFailure(new TypeError('h.createWritable is not a function'), 'opfs_put')), 'storage_failed');
  assert.equal(errorOf(storeFailure(new TypeError('h.createWritable is not a function'), 'opfs_put')).code, 'storage_failed');
});

test('a check of the app\'s own arguments keeps invalid_argument (argumentError, or a TajweedError made so)', () => {
  const a = argumentError('theme: unknown key colour');
  assert.ok(a instanceof TypeError, 'still a TypeError for code that catches one');
  assert.equal(map(a), 'invalid_argument');
  assert.equal(map(argumentError('Opus bitrate 6000 to 510000 bit/s', RangeError)), 'invalid_argument');
  assert.equal(map(new TajweedError('invalid_argument', { detail: 'x' })), 'invalid_argument');
  // a call whose own fallback is invalid_argument (setWording: the app's wording) is unchanged
  assert.equal(map(new TypeError('wording: unknown key "x"'), { fallback: 'invalid_argument' }), 'invalid_argument');
});

test('serve(): an internal TypeError in a call is answered engine_failed and reported (4.0.2 answered invalid_argument and reported nothing)', async () => {
  const seen = [];
  const ctl = {
    model: async () => { throw new TypeError('h.createWritable is not a function'); },
    reportFailure: (err, code) => { seen.push(code); },
  };
  const ch = new MessageChannel();
  serve(ch.port1, ctl);
  const answer = await new Promise((resolve) => { ch.port2.onmessage = (m) => resolve(m.data); ch.port2.postMessage({ id: 1, op: 'model', args: {} }); });
  ch.port1.close(); ch.port2.close();
  assert.equal(answer.ok, false);
  assert.equal(answer.error.code, 'engine_failed');
  assert.deepEqual(seen, ['engine_failed'], 'handed to the reporter with the code the app gets');
});

test('the frame reports what serve() hands it unless it is the app\'s own argument (the controller\'s reportFailure)', async () => {
  const { Controller } = await import('../../sdk4/frame/controller.js');
  const { MemoryFiles, MemoryKV } = await import('../../sdk4/frame/stores.js');
  const c = new Controller({ key: 'qlk_v1_apps-one_aaaaaaaaaaaaaaaaaaaaaa', site: 'https://app.example', files: new MemoryFiles(), kv: new MemoryKV() });
  const sent = [];
  c.ql = { reportFailure: (e, o) => sent.push(o.code) };
  const e = new TypeError('h.createWritable is not a function');
  c.reportFailure(e, errorOf(e).code);
  c.reportFailure(argumentError('x'), errorOf(argumentError('x')).code);
  assert.deepEqual(sent, ['engine_failed']);
});
