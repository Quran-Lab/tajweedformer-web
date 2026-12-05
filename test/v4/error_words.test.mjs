// ERRORS_40.md 24.14 (SDK 4.0.5): a lease refused for attestation (`lease_attestation_required`). Strict attestation
// applies to Apple and Android SDK apps only: the web SDK is exempt everywhere, Node on a Mac included. Should it ever be
// refused so, its error is server_rejected with the reason's message and fix from the catalogue (sdk_3.0.0/errors.json),
// the fix read for the platform `web` (the reason's own: `platforms` names ios, macos and android only), and its cause
// stage lease, reason refused, 403, error_code lease_attestation_required. Replays errors_40.json `words`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { serverRejected, fixFor, PLATFORM, REJECTION_REASONS } from '../../web/api/errors.js';
import { errorFrom } from '../../sdk4/loader/errors.js';
import { errorOf, } from '../../sdk4/frame/serve.js';
import { SdkError } from '../../sdk4/frame/controller.js';
import { ERRORS_JSON } from '../../web/api/errors-catalogue.js';

const V = JSON.parse(readFileSync(new URL('../vectors40/errors_40.json', import.meta.url), 'utf8'));
const CAT = JSON.parse(ERRORS_JSON);
const REASONS = CAT.errors.find((e) => e.code === 'server_rejected').reasons;

test('24.14: the catalogue has the reason, and the web SDK reads its words for `web`', () => {
  assert.equal(PLATFORM, 'web');
  assert.ok(REJECTION_REASONS.includes('lease_attestation_required'));
  assert.ok(!('web' in (REASONS.lease_attestation_required.platforms || {})), 'no fix of its own for the web: the reason\'s');
});

test('errors_40.json words: every case (the web\'s through the SDK\'s error; each platform\'s through the same reading)', () => {
  assert.ok(V.words.length >= 8, `${V.words.length} cases`);
  for (const c of V.words) {
    const r = REASONS[c.error] || null;
    assert.equal(r ? c.error : null, c.reason, `${c.label}: the reason the catalogue has`);
    if (r) {
      assert.equal(fixFor(r, c.platform), c.fix, `${c.label}: the fix for ${c.platform}`);
      assert.equal(r.message, c.message, c.label);
    }
    if (c.platform === 'web' || !r || !r.platforms) {
      // the app's error, as the frame's refusal crosses to the page (words) or with no words (a code the catalogue lacks)
      const err = errorFrom({ code: c.code, message: c.error, ...(r ? { qlWords: c.error } : {}) });
      assert.equal(err.code, 'server_rejected');
      assert.equal(err.message, r ? c.message : c.message.replace('{detail}', c.error), c.label);
      assert.equal(err.fix, c.fix, c.label);
    }
  }
});

test('24.14 on the frame\'s path: the lease route\'s unsigned 403 lease_attestation_required crosses to the app\'s error with its words; not a stop', () => {
  const e = new SdkError('server_rejected', 'the lease route answered 403 lease_attestation_required',
    { stage: 'lease', why: 'refused', http_status: 403, error_code: 'lease_attestation_required', words: 'lease_attestation_required' });
  const wire = errorOf(e);
  assert.equal(wire.words, 'lease_attestation_required');
  // as protocol.js rejects a call with it
  const crossed = Object.assign(new Error(wire.message), { code: wire.code, reason: wire.reason, qlWords: wire.words, qlCause: { stage: 'lease', reason: 'refused', httpStatus: 403, errorCode: 'lease_attestation_required' } });
  const t = errorFrom(crossed);
  assert.equal(t.code, 'server_rejected');
  assert.equal(t.message, REASONS.lease_attestation_required.message);
  assert.equal(t.fix, REASONS.lease_attestation_required.fix);
  assert.deepEqual({ ...t.errorCause }, { stage: 'lease', reason: 'refused', httpStatus: 403, errorCode: 'lease_attestation_required' });
  assert.equal(t.reason, undefined, 'no stop reason: nothing is removed (24.14 item 3)');
  void serverRejected;
});
