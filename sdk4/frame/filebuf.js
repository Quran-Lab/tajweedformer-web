// A model file being downloaded, as a range map (SDK 4.0.5): the file's bytes at their place, and which spans are
// written. A file of known size is written here by its own request (16.7: one GET), by 16.2's resumes and by the
// ranges of section 35 (two hosts for one file), each at its own position; no byte is written twice by two requests
// (the decide's cuts), and the file is whole when one span covers it. The kept blocks of 16.2 (4 MiB of ciphertext in
// the file store, the CDN form) are the full blocks of this map, kept in any order (35.8: a new process resumes each
// missing range).

export class FileBuf {
  constructor(size) {
    this.size = size;
    this.data = new Uint8Array(size);
    this.spans = []; // sorted, disjoint, never touching: [lo, end)
  }

  /** `bytes` written at `pos`. */
  put(pos, bytes) {
    if (!bytes || !bytes.length) return;
    this.data.set(bytes, pos);
    this.add(pos, pos + bytes.length);
  }

  /** [lo, end) marked as written (the bytes are already at their place). */
  add(lo, end) {
    if (end <= lo) return;
    const out = [];
    let placed = false;
    for (const [a, b] of this.spans) {
      if (b < lo) out.push([a, b]);
      else if (end < a) { if (!placed) { out.push([lo, end]); placed = true; } out.push([a, b]); }
      else { lo = Math.min(lo, a); end = Math.max(end, b); }
    }
    if (!placed) out.push([lo, end]);
    this.spans = out;
  }

  /** Whether [lo, end) is written. */
  covered(lo, end) {
    if (end <= lo) return true;
    for (const [a, b] of this.spans) if (a <= lo && end <= b) return true;
    return false;
  }

  /** The spans not written, in order. */
  gaps() {
    const out = [];
    let at = 0;
    for (const [a, b] of this.spans) { if (a > at) out.push([at, a]); at = b; }
    if (at < this.size) out.push([at, this.size]);
    return out;
  }

  /** The first span not written, or null when the file is whole. */
  firstGap() { const g = this.gaps(); return g.length ? g[0] : null; }

  complete() { return this.size === 0 || (this.spans.length === 1 && this.spans[0][0] === 0 && this.spans[0][1] === this.size); }

  written() { return this.spans.reduce((n, [a, b]) => n + (b - a), 0); }

  /** The bytes written from 0 without a gap. */
  prefix() { return this.spans.length && this.spans[0][0] === 0 ? this.spans[0][1] : 0; }

  /** Block `i` of `block` bytes is whole (the last, shorter block of a file is never one). */
  blockFull(i, block) { return (i + 1) * block <= this.size && this.covered(i * block, (i + 1) * block); }

  /** Forget everything written (16.1's restart from byte 0). */
  reset() { this.spans = []; }
}
