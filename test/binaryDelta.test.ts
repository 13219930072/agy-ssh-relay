import * as crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { applyBinaryDelta, createBinaryDelta } from '../src/core/binaryDelta.js';

describe('AGYD1 binary delta', () => {
  it('reconstructs identical buffers with COPY dominance', () => {
    const oldBuf = crypto.randomBytes(256 * 1024);
    const delta = createBinaryDelta(oldBuf, oldBuf);
    const rebuilt = applyBinaryDelta(oldBuf, delta.patchGz);
    expect(rebuilt.equals(oldBuf)).toBe(true);
    expect(delta.copyBytes).toBe(oldBuf.length);
    expect(delta.patchGz.length).toBeLessThan(2048);
  });

  it('reconstructs shifted ELF-like binary with inserted bytes and mutated offsets', () => {
    // Deterministic pseudo-random base binary (512 KB)
    const oldBuf = Buffer.alloc(512 * 1024);
    let seed = 0x9e3779b9;
    for (let i = 0; i < oldBuf.length; i += 4) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      oldBuf.writeUInt32LE(seed, i);
    }

    // Build newBuf by inserting 173 bytes at offset 64KB and modifying a few 4-byte offsets
    const insert = crypto.randomBytes(173);
    const prefix = Buffer.from(oldBuf.subarray(0, 64 * 1024));
    const suffix = Buffer.from(oldBuf.subarray(64 * 1024));
    for (let off = 1024; off + 4 < suffix.length; off += 32768) {
      suffix.writeUInt32LE((suffix.readUInt32LE(off) + 173) >>> 0, off);
    }
    const newBuf = Buffer.concat([prefix, insert, suffix]);

    const delta = createBinaryDelta(oldBuf, newBuf);
    const rebuilt = applyBinaryDelta(oldBuf, delta.patchGz);
    expect(rebuilt.equals(newBuf)).toBe(true);
    expect(delta.patchGz.length).toBeLessThan(newBuf.length * 0.1);
  });

  it('handles tiny and unrelated buffers safely', () => {
    const empty = Buffer.alloc(0);
    const tiny = Buffer.from([1, 2, 3, 4, 5]);
    expect(applyBinaryDelta(empty, createBinaryDelta(empty, tiny).patchGz).equals(tiny)).toBe(true);
    expect(applyBinaryDelta(tiny, createBinaryDelta(tiny, empty).patchGz).equals(empty)).toBe(true);

    const a = crypto.randomBytes(32 * 1024);
    const b = crypto.randomBytes(32 * 1024);
    expect(applyBinaryDelta(a, createBinaryDelta(a, b).patchGz).equals(b)).toBe(true);
  });
});
