import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseSshConfig } from '../src/core/sshConfig.js';

describe('sshConfig parser', () => {
  it('parses hosts, ignores wildcards/comments, and resolves Include files', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sshcfg-'));
    try {
      const confD = path.join(tmpDir, 'conf.d');
      fs.mkdirSync(confD);
      fs.writeFileSync(
        path.join(confD, 'lab.conf'),
        `
# Lab server
Host gpu-box gpu-alias
    HostName 10.0.0.5
    User researcher
    Port 2222
    IdentityFile ~/.ssh/id_lab
`
      );

      const mainCfg = path.join(tmpDir, 'config');
      fs.writeFileSync(
        mainCfg,
        `
Include ${confD}/*.conf

Host gpu-node # comment
    HostName 192.168.1.20
    User gpu-node
    Port 22

Host *
    ServerAliveInterval 60
`
      );

      const hosts = parseSshConfig(mainCfg);
      expect(hosts.map((h) => h.alias)).toEqual(['gpu-box', 'gpu-alias', 'gpu-node']);
      expect(hosts[0]).toMatchObject({
        alias: 'gpu-box',
        hostName: '10.0.0.5',
        user: 'researcher',
        port: 2222,
      });
      expect(hosts[2]).toMatchObject({
        alias: 'gpu-node',
        hostName: '192.168.1.20',
        user: 'gpu-node',
        port: 22,
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
