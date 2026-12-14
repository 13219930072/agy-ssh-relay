import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { compareSemver, detectLocalAgy, readAsarFile } from '../src/core/agyVersion.js';

function buildMockAsar(files: Record<string, string>): Buffer {
  const headerObj: { files: Record<string, { size: number; offset: string }> } = { files: {} };
  const chunks: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const buf = Buffer.from(content, 'utf8');
    headerObj.files[name] = { size: buf.length, offset: String(offset) };
    chunks.push(buf);
    offset += buf.length;
  }
  const headerStr = JSON.stringify(headerObj);
  const headerBuf = Buffer.from(headerStr, 'utf8');
  const padLen = (4 - ((16 + headerBuf.length) % 4)) % 4;
  const pre = Buffer.alloc(16);
  pre.writeUInt32LE(4, 0);
  pre.writeUInt32LE(headerBuf.length + 8, 4);
  pre.writeUInt32LE(headerBuf.length + 4, 8);
  pre.writeUInt32LE(headerBuf.length, 12);
  return Buffer.concat([pre, headerBuf, Buffer.alloc(padLen), ...chunks]);
}

describe('agyVersion', () => {
  it('reads package.json from a constructed ASAR archive and detects channel', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-asar-'));
    try {
      const asarPath = path.join(tmpDir, 'app.asar');
      fs.writeFileSync(asarPath, buildMockAsar({ 'package.json': '{"name":"antigravity","version":"2.40.0"}' }));
      fs.writeFileSync(path.join(tmpDir, 'app-update.yml'), 'provider: generic\nurl: https://example.com/manifest/\n');

      expect(readAsarFile(asarPath, 'package.json')).toBe('{"name":"antigravity","version":"2.40.0"}');
      const info = detectLocalAgy(asarPath);
      expect(info.found).toBe(true);
      expect(info.version).toBe('2.40.0');
      expect(info.channel).toBe('stable');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('compares dotted release versions accurately', () => {
    expect(compareSemver('2.40.0', '2.35.2')).toBe(1);
    expect(compareSemver('2.35.2', '2.40.0')).toBe(-1);
    expect(compareSemver('2.40.0', '2.40.0')).toBe(0);
    expect(compareSemver('2.40.10', '2.40.2')).toBe(1);
  });
});
