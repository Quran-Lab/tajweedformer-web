// The whole reference data from the public signed file, the pack:
// what the signed config names (43.3), and the engine's open reader over the pack's bytes (reference-reader.js, the
// WebAssembly of tajweed/src/reference.c, API version 5, built by scripts/build_reference.py).
//
// The records are the reader's own canonical JSON (zf_tajweed_reference_ayah_json, 43.5.4): an ayah's `words` and
// `crossAyah` parsed from it, so what the app gets serialises back to the vectors' bytes.
import createReferenceReader from './reference-reader.js';

/** 43.3: the riwaya the SDK reads. */
export const PACK_RIWAYA = 'hafs';
/** 43.4.2: the pack's file name in its folder. */
export const PACK_FILE = 'expected_tj3.zfx';
/** zf_tajweed.h: the option that keeps and checks the table's other sections (flags, madd, forms, names). */
export const REFERENCE_ALL = 1;
const HEX64 = /^[0-9a-f]{64}$/;
const MAX_SIZE = 67_108_864;

/** The ayahs of each surah (the Hafs count, 6,236 in all): a surah or ayah outside is invalid_argument (43.7). */
export const AYAHS = Object.freeze([7, 286, 200, 176, 120, 165, 206, 75, 129, 109, 123, 111, 43, 52, 99, 128, 111, 110, 98, 135, 112, 78, 118, 64, 77,
  227, 93, 88, 69, 60, 34, 30, 73, 54, 45, 83, 182, 88, 75, 85, 54, 53, 89, 59, 37, 35, 38, 29, 18, 45, 60, 49, 62, 55, 78, 96, 29, 22, 24, 13, 14,
  11, 11, 18, 12, 12, 30, 52, 52, 44, 28, 28, 20, 56, 40, 31, 50, 40, 46, 42, 29, 19, 36, 25, 22, 17, 19, 26, 30, 20, 15, 21, 11, 8, 8, 19, 5, 8, 8,
  11, 11, 8, 3, 9, 5, 4, 7, 3, 6, 3, 5, 4, 5, 6]);
export function ayahExists(surah, ayah) {
  return Number.isInteger(surah) && surah >= 1 && surah <= 114 && Number.isInteger(ayah) && ayah >= 1 && ayah <= AYAHS[surah - 1];
}

/**
 * 43.3: the pack a signed config names, or null. Used only when every field is present and well formed: riwaya
 * `hafs`; sha256, gz_sha256, tokens_sha256 64 lowercase hex; size and gz_size integers from 1 to 64 MiB; path exactly
 * /reference/<riwaya>/<sha256>/expected_tj3.zfx.gz. A field added later is ignored.
 */
export function packOf(cfg) {
  const r = cfg && typeof cfg === 'object' ? cfg.reference : null;
  if (!r || typeof r !== 'object' || Array.isArray(r)) return null;
  const size = (v) => Number.isInteger(v) && v >= 1 && v <= MAX_SIZE;
  if (r.riwaya !== PACK_RIWAYA || !HEX64.test(String(r.sha256)) || !HEX64.test(String(r.gz_sha256)) || !HEX64.test(String(r.tokens_sha256))) return null;
  if (!size(r.size) || !size(r.gz_size) || typeof r.sha256 !== 'string') return null;
  if (r.path !== `/reference/${r.riwaya}/${r.sha256}/${PACK_FILE}.gz`) return null;
  return { riwaya: r.riwaya, path: r.path, sha256: r.sha256, size: r.size, gz_sha256: r.gz_sha256, gz_size: r.gz_size, tokens_sha256: r.tokens_sha256 };
}

let modulePromise = null;
/** The reader's module, made once per process (a few hundred KB of memory until a pack is opened). */
export function readerModule() { return modulePromise || (modulePromise = createReferenceReader()); }

const hexOf = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

/** One open pack: the engine's open reader over its bytes. Close it with the model (43.4.3). */
export class PackReader {
  constructor(M, handle, all) { this.M = M; this.h = handle; this.all = all; this.td = new TextDecoder(); }

  /**
   * Opens the table's bytes (the plain expected_tj3.zfx); `all` keeps and checks every section (43.4.2 step 4, and
   * words, crossAyah and names). Throws { readerError } with the reader's own words when it refuses them.
   */
  static async open(bytes, { all = true } = {}) {
    const M = await readerModule();
    const p = M._malloc(Math.max(1, bytes.length)), e = M._malloc(4);
    try {
      M.HEAPU8.set(bytes, p);
      M.HEAP32[e >> 2] = 0;
      const h = M._zf_tajweed_reference_open_memory_with(p, bytes.length, all ? REFERENCE_ALL : 0, e);
      if (!h) {
        const ep = M.HEAP32[e >> 2];
        let msg = 'the table does not read';
        if (ep) { let end = ep; while (M.HEAPU8[end]) end++; msg = new TextDecoder().decode(M.HEAPU8.subarray(ep, end)); }
        throw Object.assign(new Error(msg), { readerError: msg });
      }
      return new PackReader(M, h, all);
    } finally { M._free(p); M._free(e); }
  }

  /** The SHA-256 of the tokens.txt whose ids the table holds (header bytes 72 to 103), lowercase hex. */
  tokensSha256() { const p = this.M._zf_tajweed_reference_tokens_sha256(this.h); return p ? hexOf(this.M.HEAPU8.subarray(p, p + 32)) : null; }

  /** The canonical JSON of an ayah's record (43.5.4), or null for an ayah the table does not have. */
  ayahJson(surah, ayah) {
    const n = Number(this.M._zf_tajweed_reference_ayah_json(this.h, surah, ayah, 0, 0));
    if (n < 0) return null;
    const b = this.M._malloc(n + 1);
    try {
      this.M._zf_tajweed_reference_ayah_json(this.h, surah, ayah, b, n + 1);
      return this.td.decode(this.M.HEAPU8.subarray(b, b + n));
    } finally { this.M._free(b); }
  }

  /** An ayah's record: { surah, ayah, words, crossAyah }, or null. */
  ayah(surah, ayah) { const j = this.ayahJson(surah, ayah); return j === null ? null : JSON.parse(j); }

  /** An ayah's expected units, word bars included, as units() gives them: { units, words, wordCount }, or null. */
  units(surah, ayah) {
    const M = this.M, pu = M._malloc(4), pw = M._malloc(4), pn = M._malloc(4);
    try {
      const n = M._zf_tajweed_reference_units(this.h, surah, ayah, pu, pw, pn);
      if (n < 0) return null;
      const u = M.HEAP32[pu >> 2] >> 2, w = M.HEAP32[pw >> 2] >> 2;
      return { units: Array.from(M.HEAP32.subarray(u, u + n)), words: Array.from(M.HEAP32.subarray(w, w + n)), wordCount: M.HEAP32[pn >> 2] };
    } finally { M._free(pu); M._free(pw); M._free(pn); }
  }

  /** The wajh names, in id order (43.5.3). */
  names() {
    const out = [];
    const n = this.M._zf_tajweed_reference_name_count(this.h);
    for (let id = 1; id <= n; id++) {
      const p = this.M._zf_tajweed_reference_name(this.h, id);
      if (!p) continue;
      let end = p;
      while (this.M.HEAPU8[end]) end++;
      out.push(this.td.decode(this.M.HEAPU8.subarray(p, end)));
    }
    return out;
  }

  close() { if (this.h) { this.M._zf_tajweed_reference_close(this.h); this.h = 0; } }
}

/**
 * 43.4.2 step 3: the gzip bytes inflated, stopping at `max` bytes (the table's size + 1: a longer one never fills
 * memory before it is refused). Throws when the runtime has no DecompressionStream or the bytes do not inflate.
 */
export async function inflateBounded(bytes, max) {
  if (typeof globalThis.DecompressionStream !== 'function') throw new Error('this runtime has no DecompressionStream for gzip');
  const rd = new Blob([bytes]).stream().pipeThrough(new globalThis.DecompressionStream('gzip')).getReader();
  const parts = [];
  let n = 0;
  for (;;) {
    const { done, value } = await rd.read();
    if (done) break;
    const take = Math.min(value.length, max - n);
    parts.push(take === value.length ? value : value.subarray(0, take));
    n += take;
    if (n >= max) { try { await rd.cancel(); } catch (_) { /* done */ } break; }
  }
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
