import * as zlib from 'node:zlib';

const MAGIC = Buffer.from('AGYD1\0\0\0', 'ascii');
const OP_END = 0;
const OP_SUB_DIFF = 1;
const OP_EXTRA = 2;
const OP_COPY = 3;
const COPY_MIN_RUN = 4096;

export interface BinaryDeltaResult {
  patchGz: Buffer;
  rawPatchBytes: number;
  copyBytes: number;
  diffBytes: number;
  extraBytes: number;
}

function hash16(buf: Buffer, off: number): number {
  let h = 2166136261;
  h = Math.imul(h ^ buf.readUInt32LE(off), 16777619);
  h = Math.imul(h ^ buf.readUInt32LE(off + 4), 16777619);
  h = Math.imul(h ^ buf.readUInt32LE(off + 8), 16777619);
  h = Math.imul(h ^ buf.readUInt32LE(off + 12), 16777619);
  return (h ^ (h >>> 16)) >>> 0;
}

/**
 * Computes a compact gzip-compressed AGYD1 binary delta from oldBuf to newBuf.
 * Combines 16-byte anchor matching, 4KB exact COPY runs, bytewise SUB residuals,
 * and literal EXTRA spans.
 */
export function createBinaryDelta(oldBuf: Buffer, newBuf: Buffer): BinaryDeltaResult {
  const nA = oldBuf.length;
  const nB = newBuf.length;
  const parts: Buffer[] = [];

  const header = Buffer.alloc(16);
  MAGIC.copy(header, 0);
  header.writeBigUInt64LE(BigInt(nB), 8);
  parts.push(header);

  let copyBytes = 0;
  let diffBytes = 0;
  let extraBytes = 0;

  const emitExtra = (slice: Buffer) => {
    if (slice.length === 0) return;
    const h = Buffer.allocUnsafe(5);
    h[0] = OP_EXTRA;
    h.writeUInt32LE(slice.length, 1);
    parts.push(h, slice);
    extraBytes += slice.length;
  };

  if (nA < 16 || nB < 16) {
    emitExtra(newBuf);
    parts.push(Buffer.from([OP_END]));
    const rawPatch = Buffer.concat(parts);
    return {
      patchGz: zlib.gzipSync(rawPatch, { level: 6 }),
      rawPatchBytes: rawPatch.length,
      copyBytes,
      diffBytes,
      extraBytes,
    };
  }

  const STEP = 32;
  const bits = Math.min(24, Math.max(12, Math.ceil(Math.log2(Math.max(1, nA / 16)))));
  const tableMask = (1 << bits) - 1;
  const table = new Int32Array(1 << bits).fill(-1);

  for (let i = 0; i + 16 <= nA; i += STEP) {
    const slot = hash16(oldBuf, i) & tableMask;
    if (table[slot] === -1) {
      table[slot] = i;
    }
  }

  const findAnchor = (startPos: number): { newPos: number; oldPos: number } | null => {
    const maxPos = nB - 16;
    for (let p = startPos; p <= maxPos; p++) {
      const cand = table[hash16(newBuf, p) & tableMask];
      if (
        cand !== -1 &&
        cand + 16 <= nA &&
        oldBuf.readUInt32LE(cand) === newBuf.readUInt32LE(p) &&
        oldBuf.readUInt32LE(cand + 4) === newBuf.readUInt32LE(p + 4) &&
        oldBuf.readUInt32LE(cand + 8) === newBuf.readUInt32LE(p + 8) &&
        oldBuf.readUInt32LE(cand + 12) === newBuf.readUInt32LE(p + 12)
      ) {
        return { newPos: p, oldPos: cand };
      }
    }
    return null;
  };

  const emitCopyOrDiff = (startA: number, startB: number, len: number) => {
    let i = 0;
    while (i < len) {
      let z = 0;
      while (i + z < len && oldBuf[startA + i + z] === newBuf[startB + i + z]) {
        z++;
      }
      if (z >= COPY_MIN_RUN) {
        const h = Buffer.allocUnsafe(13);
        h[0] = OP_COPY;
        h.writeBigUInt64LE(BigInt(startA + i), 1);
        h.writeUInt32LE(z, 9);
        parts.push(h);
        copyBytes += z;
        i += z;
        continue;
      }

      const dStart = i;
      let runZero = 0;
      while (i < len) {
        if (oldBuf[startA + i] === newBuf[startB + i]) {
          runZero++;
          if (runZero >= COPY_MIN_RUN) {
            i -= runZero - 1;
            break;
          }
        } else {
          runZero = 0;
        }
        i++;
      }
      const dLen = i - dStart;
      const h = Buffer.allocUnsafe(13);
      h[0] = OP_SUB_DIFF;
      h.writeBigUInt64LE(BigInt(startA + dStart), 1);
      h.writeUInt32LE(dLen, 9);
      const sub = Buffer.allocUnsafe(dLen);
      for (let k = 0; k < dLen; k++) {
        sub[k] = (newBuf[startB + dStart + k] - oldBuf[startA + dStart + k]) & 0xff;
      }
      parts.push(h, sub);
      diffBytes += dLen;
    }
  };

  let posB = 0;
  let curDelta = 0;

  while (posB < nB) {
    let oldPos = posB + curDelta;
    let aligned = false;
    if (oldPos >= 0 && oldPos + 32 <= nA && posB + 32 <= nB) {
      let eq = 0;
      for (let k = 0; k < 32; k++) {
        if (oldBuf[oldPos + k] === newBuf[posB + k]) eq++;
      }
      if (eq >= 12) aligned = true;
    }

    if (!aligned) {
      const hit = findAnchor(posB);
      if (!hit) {
        emitExtra(newBuf.subarray(posB));
        break;
      }
      let back = 0;
      while (
        hit.newPos - back > posB &&
        hit.oldPos - back > 0 &&
        oldBuf[hit.oldPos - back - 1] === newBuf[hit.newPos - back - 1]
      ) {
        back++;
      }
      const msB = hit.newPos - back;
      const msA = hit.oldPos - back;
      if (msB > posB) {
        emitExtra(newBuf.subarray(posB, msB));
      }
      posB = msB;
      oldPos = msA;
      curDelta = oldPos - posB;
    }

    const sB = posB;
    const sA = oldPos;
    while (posB < nB && oldPos < nA) {
      const win = Math.min(64, nB - posB, nA - oldPos);
      let eq = 0;
      for (let k = 0; k < win; k++) {
        if (oldBuf[oldPos + k] === newBuf[posB + k]) eq++;
      }
      if (eq < win * 0.4 && posB > sB) break;
      posB += win;
      oldPos += win;
    }
    emitCopyOrDiff(sA, sB, posB - sB);
  }

  parts.push(Buffer.from([OP_END]));
  const rawPatch = Buffer.concat(parts);
  return {
    patchGz: zlib.gzipSync(rawPatch, { level: 6 }),
    rawPatchBytes: rawPatch.length,
    copyBytes,
    diffBytes,
    extraBytes,
  };
}

/**
 * Applies a gzip-compressed AGYD1 binary delta to oldBuf and returns the reconstructed newBuf.
 */
export function applyBinaryDelta(oldBuf: Buffer, patchGz: Buffer): Buffer {
  const patch = zlib.gunzipSync(patchGz);
  if (patch.length < 16 || !patch.subarray(0, 8).equals(MAGIC)) {
    throw new Error('Invalid AGYD1 delta header');
  }
  const expectedSize = Number(patch.readBigUInt64LE(8));
  const out = Buffer.allocUnsafe(expectedSize);
  let p = 16;
  let outPos = 0;

  while (p < patch.length) {
    const op = patch[p++];
    if (op === OP_END) {
      break;
    }
    if (op === OP_SUB_DIFF) {
      const oldOff = Number(patch.readBigUInt64LE(p));
      const len = patch.readUInt32LE(p + 8);
      p += 12;
      if (oldOff + len > oldBuf.length || p + len > patch.length || outPos + len > expectedSize) {
        throw new Error('AGYD1 SUB_DIFF out of bounds');
      }
      for (let k = 0; k < len; k++) {
        out[outPos + k] = (oldBuf[oldOff + k] + patch[p + k]) & 0xff;
      }
      p += len;
      outPos += len;
    } else if (op === OP_EXTRA) {
      const len = patch.readUInt32LE(p);
      p += 4;
      if (p + len > patch.length || outPos + len > expectedSize) {
        throw new Error('AGYD1 EXTRA out of bounds');
      }
      patch.copy(out, outPos, p, p + len);
      p += len;
      outPos += len;
    } else if (op === OP_COPY) {
      const oldOff = Number(patch.readBigUInt64LE(p));
      const len = patch.readUInt32LE(p + 8);
      p += 12;
      if (oldOff + len > oldBuf.length || outPos + len > expectedSize) {
        throw new Error('AGYD1 COPY out of bounds');
      }
      oldBuf.copy(out, outPos, oldOff, oldOff + len);
      outPos += len;
    } else {
      throw new Error(`Unknown AGYD1 opcode: ${op}`);
    }
  }

  if (outPos !== expectedSize) {
    throw new Error(`AGYD1 reconstructed size mismatch: got ${outPos}, expected ${expectedSize}`);
  }
  return out;
}

/**
 * Self-contained Python 3 stdlib patcher reading uncompressed AGYD1 from stdin,
 * reconstructing from argv[1] (base binary) to argv[2] (target tmp path) via SWAR bigint add.
 */
export const REMOTE_PYTHON_PATCH_SCRIPT = `
import mmap, os, struct, sys

def read_exact(stream, n):
    buf = bytearray()
    while len(buf) < n:
        chunk = stream.read(n - len(buf))
        if not chunk:
            raise EOFError(f"Unexpected EOF: wanted {n}, got {len(buf)}")
        buf.extend(chunk)
    return bytes(buf)

base_path, out_path = sys.argv[1], sys.argv[2]
stdin = sys.stdin.buffer
hdr = read_exact(stdin, 16)
if hdr[:8] != b"AGYD1\\x00\\x00\\x00":
    raise ValueError("Invalid AGYD1 header")
expected_size = struct.unpack("<Q", hdr[8:16])[0]

BLK = 65536
M7F = int.from_bytes(b"\\x7f" * BLK, "little")
M80 = int.from_bytes(b"\\x80" * BLK, "little")

written = 0
with open(base_path, "rb") as bf, open(out_path, "wb") as out:
    mm = mmap.mmap(bf.fileno(), 0, access=mmap.ACCESS_READ)
    try:
        base_len = len(mm)
        while True:
            op_b = stdin.read(1)
            if not op_b:
                raise EOFError("Missing AGYD1 END opcode")
            op = op_b[0]
            if op == 0:
                break
            elif op == 1:
                off, length = struct.unpack("<QI", read_exact(stdin, 12))
                if off + length > base_len:
                    raise ValueError("SUB_DIFF out of bounds")
                rem = length
                cur = off
                while rem > 0:
                    n = BLK if rem > BLK else rem
                    diff_chunk = read_exact(stdin, n)
                    if n == BLK:
                        m7, m8 = M7F, M80
                    else:
                        sh = (BLK - n) * 8
                        m7 = M7F >> sh
                        m8 = M80 >> sh
                    ia = int.from_bytes(mm[cur:cur + n], "little")
                    ib = int.from_bytes(diff_chunk, "little")
                    out.write((((ia & m7) + (ib & m7)) ^ ((ia ^ ib) & m8)).to_bytes(n, "little"))
                    cur += n
                    rem -= n
                written += length
            elif op == 2:
                (length,) = struct.unpack("<I", read_exact(stdin, 4))
                rem = length
                while rem > 0:
                    n = BLK if rem > BLK else rem
                    out.write(read_exact(stdin, n))
                    rem -= n
                written += length
            elif op == 3:
                off, length = struct.unpack("<QI", read_exact(stdin, 12))
                if off + length > base_len:
                    raise ValueError("COPY out of bounds")
                rem = length
                cur = off
                while rem > 0:
                    n = 1048576 if rem > 1048576 else rem
                    out.write(mm[cur:cur + n])
                    cur += n
                    rem -= n
                written += length
            else:
                raise ValueError(f"Unknown AGYD1 opcode: {op}")
    finally:
        mm.close()

if written != expected_size:
    raise ValueError(f"Size mismatch: wrote {written}, expected {expected_size}")
`.trim();
