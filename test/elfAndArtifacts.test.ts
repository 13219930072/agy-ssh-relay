import { describe, expect, it } from 'vitest';
import { resolveArtifactUrl, validateLinuxElfHeader } from '../src/core/artifacts.js';

function makeElf(arch: 'x64' | 'arm64'): Buffer {
  const buf = Buffer.alloc(64);
  buf[0] = 127;
  buf[1] = 69;
  buf[2] = 76;
  buf[3] = 70;
  buf[4] = 2;
  buf[5] = 1;
  if (arch === 'x64') {
    buf[18] = 62;
    buf[19] = 0;
  } else {
    buf[18] = 183;
    buf[19] = 0;
  }
  return buf;
}

describe('ELF validation and artifact resolution', () => {
  it('validates x64 and arm64 ELF headers and rejects mismatches/truncated files', () => {
    const x64 = makeElf('x64');
    const arm64 = makeElf('arm64');
    expect(validateLinuxElfHeader(x64, 'x64')).toBe(true);
    expect(validateLinuxElfHeader(x64, 'arm64')).toBe(false);
    expect(validateLinuxElfHeader(arm64, 'arm64')).toBe(true);
    expect(validateLinuxElfHeader(arm64, 'x64')).toBe(false);
    expect(validateLinuxElfHeader(Buffer.from('not-an-elf'), 'x64')).toBe(false);
    expect(validateLinuxElfHeader(x64.subarray(0, 10), 'x64')).toBe(false);
  });

  it('resolves stable and insiders artifact URLs', async () => {
    const stable = await resolveArtifactUrl({
      version: '2.40.0',
      arch: 'x64',
      channel: 'stable',
      fetchText: async () => JSON.stringify([{ version: '2.40.0', execution_id: 'exec123' }]),
    });
    expect(stable.url).toBe(
      'https://storage.googleapis.com/antigravity-public/antigravity-hub/2.40.0-exec123/unsigned/language_server-linux-x64'
    );

    const insiders = await resolveArtifactUrl({
      version: '2.41.0-insider',
      arch: 'arm64',
      channel: 'insiders',
      fetchText: async () => 'version: 2.41.0-insider-99\n',
    });
    expect(insiders.url).toBe(
      'https://storage.googleapis.com/antigravity-public/insiders/2.41.0-insider-99/unsigned/language_server-linux-arm64'
    );
  });
});
