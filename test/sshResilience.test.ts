import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseConnectivityOutput } from '../src/core/remoteProxy.js';
import { parseSshConfig } from '../src/core/sshConfig.js';
import { inspectHost, validateHost } from '../src/core/sshExec.js';

describe('SSH resilience and proxy parsing', () => {
  it('tags git hosts while keeping normal compute hosts untagged', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-gitflag-'));
    try {
      const cfg = path.join(tmpDir, 'config');
      fs.writeFileSync(
        cfg,
        `
Host github.com
    HostName github.com
    User git

Host gpu-node
    HostName 192.168.1.20
    User gpu-node
`
      );
      const hosts = parseSshConfig(cfg);
      expect(hosts.find((h) => h.alias === 'github.com')?.isGitHost).toBe(true);
      expect(hosts.find((h) => h.alias === 'gpu-node')?.isGitHost).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects unsafe/invalid SSH host strings without throwing unhandled errors', async () => {
    expect(() => validateHost('')).toThrow();
    expect(() => validateHost('-oProxyCommand=calc')).toThrow();
    expect(() => validateHost('host with spaces')).toThrow();

    const bad = await inspectHost('-bad-host');
    expect(bad.reachable).toBe(false);
    expect(bad.error).toMatch(/Invalid SSH host/);
  });

  it('parses curl proxy connectivity output accurately', () => {
    const ok = parseConnectivityOutput(
      'ENV_HTTPS=http://192.168.1.10:7897\nHTTP/1.1 200 Connection established\n\nHTTP/2 200\n'
    );
    expect(ok.verifiedEnvProxy).toBe('http://192.168.1.10:7897');
    expect(ok.googleReachable).toBe(true);
    expect(ok.httpStatusLine).toBe('HTTP/2 200');

    const proxyErr = parseConnectivityOutput(
      'ENV_HTTPS=http://127.0.0.1:17897\nHTTP/1.1 502 Bad Gateway\n'
    );
    expect(proxyErr.googleReachable).toBe(false);

    const timeout = parseConnectivityOutput(
      'ENV_HTTPS=http://10.0.0.2:7897\ncurl: (28) Connection timed out\n'
    );
    expect(timeout.googleReachable).toBe(false);
    expect(timeout.httpStatusLine).toMatch(/timed out/);
  });
});
