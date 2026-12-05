// An error that crossed from the engine Worker ({ code, message, reason, cause, words }) as the SDK's TajweedError, with
// the cause the frame made where it reported the failure as its errorCause (4.0.2, ERRORS_40.md 24.13), and (4.0.5,
// 24.14) a refusal's own words: `words`, a reason of the catalogue's server_rejected, gives the message and fix.
import { TajweedError, ERROR_CODES, toTajweedError, setErrorCause, serverRejected, REJECTION_REASONS } from '../../web/api/errors.js';

export function errorFrom(e, fallback = 'engine_failed') {
  if (e instanceof TajweedError) return e;
  if (e && typeof e.code === 'string' && ERROR_CODES.includes(e.code)) {
    const t = e.code === 'server_rejected' && typeof e.qlWords === 'string' && REJECTION_REASONS.includes(e.qlWords)
      ? serverRejected(e.qlWords) : new TajweedError(e.code, { detail: e.message || '' });
    if (e.reason) t.reason = e.reason;
    if (e.qlCause && typeof e.qlCause === 'object') setErrorCause(t, e.qlCause);
    return t;
  }
  return toTajweedError(e, { fallback, sdk: '4.1.0' });
}
