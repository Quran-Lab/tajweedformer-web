// A stand-in for an engine whose Core has contract section 52's head calls (MODEL_HEADS_52.md 52.5), over the packaged
// engine (env.mjs loadEngine): the real module, with qlc_model_head_count, qlc_model_head_info, qlc_model_head_class
// and qlc_stream_head added as a Core opening a build that declares heads of its own has them. The twelve stay the real
// Core's; each build head's values are made here, chunk by chunk, before the chunk's callback runs (as the Core's
// stream keeps them), and the whole take of the last stream is kept in `made` so a test can compare what the app got.
//
//   const e = headsEngine(await loadEngine());          // { factory, wasm, made, extra }
//   new Controller({ ..., engine: e })
import { MODEL_HEADS } from '../../../web/tajweed/heads.js';

/** The build heads of the stand-in: the said head of the working shape (two CTC heads of 38 tokens at 40 ms), and a 20 ms attribute head. */
export const SAID_HEADS = Object.freeze([
  Object.freeze({ name: 'said_log_probs', kind: 'ctc', frameMs: 40, classes: 38, classNames: null }),
  Object.freeze({ name: 'said_class', kind: 'attribute', frameMs: 20, classes: 3, classNames: Object.freeze(['same', 'swapped', 'unsure']) }),
]);

/** Row r (from the take's start) of a stand-in head: a ctc head's best token moves every 3 frames, 1 to 37; an
 * attribute head's probabilities rotate. */
export function standinRow(h, r) {
  const row = new Float32Array(h.classes);
  if (h.kind === 'ctc') {
    const best = 1 + (Math.floor(r / 3) % 37);
    for (let c = 0; c < h.classes; c++) row[c] = c === best ? -0.05 : -6 - (c % 5) * 0.25;
  } else {
    for (let c = 0; c < h.classes; c++) row[c] = [0.7, 0.2, 0.1][(c + r) % 3];
  }
  return row;
}

/**
 * The engine with the head calls (`calls`: false gives the packaged engine as it is, an engine without them).
 * `extra`: the build's heads after the twelve.
 */
export function headsEngine(engine, { extra = SAID_HEADS, calls = true } = {}) {
  const made = {};
  const all = [...MODEL_HEADS, ...extra];
  const factory = async (overrides) => {
    const M = await engine.factory(overrides);
    if (!calls) return M;
    const jsFns = new Map();
    const addFunction = M.addFunction.bind(M);
    M.addFunction = (f, sig) => { const i = addFunction(f, sig); jsFns.set(i, f); return i; };
    const dv = () => new DataView(M.HEAPU8.buffer);
    const cstr = (s) => { const b = new TextEncoder().encode(`${s}\0`); const p = M._malloc(b.length); M.HEAPU8.set(b, p); return p; };
    const names = all.map((h) => cstr(h.name));
    const classes = all.map((h) => (h.classNames || []).map(cstr));
    const streams = new Map(); // stream -> { mask, rows: [number[][] per build head], ptr: [] }
    M._qlc_model_head_count = () => all.length;
    M._qlc_model_head_info = (m, i, kind, frameMs, cls) => {
      if (!m || i < 0 || i >= all.length) return 0;
      const d = dv();
      d.setInt32(kind, all[i].kind === 'ctc' ? 0 : 1, true);
      d.setInt32(frameMs, all[i].frameMs, true);
      d.setInt32(cls, all[i].classes, true);
      return names[i];
    };
    M._qlc_model_head_class = (m, i, c) => (m && classes[i] && classes[i][c]) || 0;
    const setHeads = M._qlc_stream_set_heads;
    M._qlc_stream_set_heads = (s, mask) => {
      streams.set(s, { mask: mask >>> 0, rows: extra.map(() => []), ptr: extra.map(() => 0) });
      for (const h of extra) delete made[h.name];
      return setHeads(s, mask & 0xfff); // the real Core's twelve
    };
    const setCallback = M._qlc_stream_set_callback;
    M._qlc_stream_set_callback = (s, fn, user) => {
      const inner = jsFns.get(fn);
      const wrapped = addFunction((u, hp) => {
        const st = streams.get(s);
        if (st) {
          const d = dv(), n40 = d.getInt32(hp, true), n20 = d.getInt32(hp + 4, true);
          extra.forEach((h, j) => {
            if (!(st.mask & (1 << (MODEL_HEADS.length + j)))) return;
            const add = h.frameMs === 40 ? n40 : n20;
            for (let k = 0; k < add; k++) st.rows[j].push(standinRow(h, st.rows[j].length));
            const a = new Float32Array(st.rows[j].length * h.classes);
            st.rows[j].forEach((r, k) => a.set(r, k * h.classes));
            made[h.name] = a;
          });
        }
        if (inner) inner(u, hp);
      }, 'vii');
      return setCallback(s, wrapped, user);
    };
    M._qlc_stream_head = (s, index, framesOut, colsOut) => {
      const st = streams.get(s), j = index - MODEL_HEADS.length;
      if (!st || j < 0 || j >= extra.length || !(st.mask & (1 << index)) || !st.rows[j].length) return 0;
      const h = extra[j], n = st.rows[j].length;
      if (st.ptr[j]) M._free(st.ptr[j]);
      st.ptr[j] = M._malloc(4 * n * h.classes);
      const f = new Float32Array(M.HEAPU8.buffer, st.ptr[j], n * h.classes);
      st.rows[j].forEach((r, k) => f.set(r, k * h.classes));
      const d = dv();
      d.setInt32(framesOut, n, true);
      d.setInt32(colsOut, h.classes, true);
      return st.ptr[j];
    };
    const destroy = M._qlc_stream_destroy;
    M._qlc_stream_destroy = (s) => {
      const st = streams.get(s);
      if (st) for (const p of st.ptr) if (p) M._free(p);
      streams.delete(s);
      return destroy(s);
    };
    return M;
  };
  return { factory, wasm: engine.wasm, dir: engine.dir, made, extra };
}
