/**
 * Cuts ffmpeg's fragmented MP4, as it arrives, into the pieces Media Source Extensions take whole:
 * the init segment (ftyp + moov) and each fragment (moof + mdat). A piece is appended only once it
 * is complete, so the window's parser never holds half a fragment when a seek starts a new stream.
 */
export class Fmp4Splitter {
  private buf = new Uint8Array(1 << 20);
  private len = 0;
  /** Boxes read since the last complete piece (a moof waits for its mdat, ftyp for moov). */
  private pending: [number, number][] = [];

  push(chunk: Uint8Array): Uint8Array[] {
    this.append(chunk);
    const out: Uint8Array[] = [];
    let at = this.pending.length ? this.pending[this.pending.length - 1][1] : 0;
    for (;;) {
      const box = this.box(at);
      if (!box) break;
      const [type, end] = box;
      this.pending.push([at, end]);
      at = end;
      if (type == "moov" || type == "mdat") {
        const from = this.pending[0][0];
        out.push(this.buf.slice(from, end));
        this.pending = [];
        this.buf.copyWithin(0, end, this.len);
        this.len -= end;
        at = 0;
      }
    }
    return out;
  }

  /** The type and end of the box at [at], once its whole length is here. */
  private box(at: number): [string, number] | null {
    if (this.len - at < 8) return null;
    const v = new DataView(this.buf.buffer, this.buf.byteOffset + at, this.len - at);
    let size = v.getUint32(0);
    const type = String.fromCharCode(this.buf[at + 4], this.buf[at + 5], this.buf[at + 6], this.buf[at + 7]);
    if (size == 1) {
      if (this.len - at < 16) return null;
      size = Number(v.getBigUint64(8));
    }
    if (size < 8) throw new Error(`bad MP4 box ${type}`);
    return at + size <= this.len ? [type, at + size] : null;
  }

  private append(chunk: Uint8Array) {
    if (this.len + chunk.length > this.buf.length) {
      let size = this.buf.length;
      while (size < this.len + chunk.length) size *= 2;
      const next = new Uint8Array(size);
      next.set(this.buf.subarray(0, this.len));
      this.buf = next;
    }
    this.buf.set(chunk, this.len);
    this.len += chunk.length;
  }
}
