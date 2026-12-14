import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { detectLocalAgy, readAsarFile } from '../src/core/agyVersion.js';
import { downloadServerBinary, listCache, pruneCache } from '../src/core/downloader.js';
import { parseSshConfig } from '../src/core/sshConfig.js';
import { StateStore } from '../src/core/stateStore.js';

function spawnMcp(dataDir: string) {
  const serverPath = path.resolve(process.cwd(), 'dist', 'server.mjs');
  const child = spawn('node', [serverPath, '--data-dir', dataDir], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buf = '';
  const nonJsonStdout: string[] = [];
  const pending = new Map<number, { res: (v: any) => void; rej: (e: Error) => void }>();

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    buf += d;
    for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.id && pending.has(msg.id)) {
          const { res, rej } = pending.get(msg.id)!;
          pending.delete(msg.id);
          if (msg.error) rej(new Error(JSON.stringify(msg.error)));
          else res(msg.result);
        }
      } catch {
        nonJsonStdout.push(line);
      }
    }
  });

  let seq = 1;
  const rpc = (method: string, params: unknown, timeoutMs = 5000) =>
    new Promise<any>((res, rej) => {
      const id = seq++;
      const t = setTimeout(() => {
        pending.delete(id);
        rej(new Error(`Timeout on ${method}`));
      }, timeoutMs);
      pending.set(id, {
        res: (v) => {
          clearTimeout(t);
          res(v);
        },
        rej: (e) => {
          clearTimeout(t);
          rej(e);
        },
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  return { child, rpc, nonJsonStdout };
}

describe('fault isolation & chaos resilience', () => {
  let server: http.Server | null = null;

  afterEach(async () => {
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((r) => server!.close(() => r()));
      server = null;
    }
  });

  it('recovers from corrupt state.json and degrades cleanly on unwritable dataDir', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-state-chaos-'));
    try {
      // 1. Corrupt state.json
      const dir1 = path.join(tmp, 'corrupt');
      fs.mkdirSync(dir1, { recursive: true });
      fs.writeFileSync(path.join(dir1, 'state.json'), '{not-valid-json!!!', 'utf8');
      const s1 = new StateStore(dir1);
      expect(s1.getState().globalProxy).toBe('auto');
      s1.addLog('info', 'recovered');
      expect(s1.getState().recentLogs.length).toBe(1);

      // 2. Unwritable dataDir (blocked by an existing regular file)
      const blockerFile = path.join(tmp, 'blocker');
      fs.writeFileSync(blockerFile, 'not a directory', 'utf8');
      const s2 = new StateStore(blockerFile);
      expect(() => s2.updateGlobal({ globalProxy: 'direct' })).not.toThrow();
      expect(() => s2.addLog('warn', 'in-memory only')).not.toThrow();

      // 3. Full MCP server started with unwritable dataDir still serves open_panel
      const { child, rpc, nonJsonStdout } = spawnMcp(blockerFile);
      try {
        await rpc('initialize', {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'chaos', version: '1.0' },
        });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
        const res = await rpc('tools/call', { name: 'open_panel', arguments: {} });
        expect(res.structuredContent).toBeDefined();
        expect(nonJsonStdout).toEqual([]);
      } finally {
        child.kill();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('survives circular/broken SSH Include and corrupt/oversized app.asar without OOM', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-corrupt-inputs-'));
    try {
      // Circular + missing SSH Include
      const cfgA = path.join(tmp, 'a.conf');
      const cfgB = path.join(tmp, 'b.conf');
      fs.writeFileSync(cfgA, `Include ${cfgB}\nInclude ${path.join(tmp, 'missing-*.conf')}\nHost box1\n  HostName 10.0.0.1\n`);
      fs.writeFileSync(cfgB, `Include ${cfgA}\nHost box2\n  HostName 10.0.0.2\n`);
      const hosts = parseSshConfig(cfgA);
      expect(hosts.map((h) => h.alias)).toEqual(['box2', 'box1']);

      // Corrupt app.asar claiming a 1 GB package.json size
      const badAsar = path.join(tmp, 'app.asar');
      const header = JSON.stringify({ files: { 'package.json': { size: 1024 * 1024 * 1024, offset: '0' } } });
      const hBuf = Buffer.from(header, 'utf8');
      const pre = Buffer.alloc(16);
      pre.writeUInt32LE(4, 0);
      pre.writeUInt32LE(hBuf.length + 8, 4);
      pre.writeUInt32LE(hBuf.length + 4, 8);
      pre.writeUInt32LE(hBuf.length, 12);
      fs.writeFileSync(badAsar, Buffer.concat([pre, hBuf]));

      expect(readAsarFile(badAsar, 'package.json')).toBeNull();
      expect(detectLocalAgy(badAsar).found).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('survives corrupt cache files, dead proxy, HTTP 500, and redirect loops cleanly', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-dl-chaos-'));
    try {
      // Corrupt cache entry + corrupt meta.json
      const badDir = path.join(tmp, 'cache', '2.40.0', 'x64');
      fs.mkdirSync(badDir, { recursive: true });
      fs.writeFileSync(path.join(badDir, 'language_server'), 'not-an-elf');
      fs.writeFileSync(path.join(badDir, 'meta.json'), '{bad-json');
      expect(listCache(tmp).length).toBe(1);

      // Protect active .part version during pruneCache
      const partDir = path.join(tmp, 'cache', '2.38.0', 'x64');
      fs.mkdirSync(partDir, { recursive: true });
      fs.writeFileSync(path.join(partDir, 'language_server.part'), 'partial');
      const midDir = path.join(tmp, 'cache', '2.39.0', 'x64');
      fs.mkdirSync(midDir, { recursive: true });
      fs.writeFileSync(path.join(midDir, 'language_server'), 'dummy');
      const pruned = pruneCache(tmp, 1);
      expect(pruned).toEqual(['2.39.0']);
      expect(fs.existsSync(path.join(partDir, 'language_server.part'))).toBe(true);

      // Find unused closed port for dead proxy test
      const probeSrv = net.createServer();
      await new Promise<void>((r) => probeSrv.listen(0, '127.0.0.1', r));
      const closedPort = (probeSrv.address() as { port: number }).port;
      await new Promise<void>((r) => probeSrv.close(() => r()));

      await expect(
        downloadServerBinary({
          dataDir: tmp,
          version: '2.40.5',
          arch: 'x64',
          proxyUrl: `http://127.0.0.1:${closedPort}`,
          customUrl: 'https://example.com/bin',
        })
      ).rejects.toThrow();

      // Redirect loop (>5 hops) & HTTP 500
      let mode: 'loop' | '500' = 'loop';
      server = http.createServer((_req, res) => {
        if (mode === 'loop') {
          res.writeHead(302, { Location: '/loop' });
          res.end();
        } else {
          res.writeHead(500);
          res.end('server error');
        }
      });
      await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
      const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/bin`;

      await expect(
        downloadServerBinary({ dataDir: tmp, version: '2.40.6', arch: 'x64', customUrl: url })
      ).rejects.toThrow(/HTTP 302|Too many redirects/);

      mode = '500';
      await expect(
        downloadServerBinary({ dataDir: tmp, version: '2.40.7', arch: 'x64', customUrl: url })
      ).rejects.toThrow(/HTTP 500/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30000);

  it('rejects hostile MCP args without crashing and exits cleanly on host stdin EOF (no orphans)', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mcp-chaos-'));
    // Slow streaming server for cancel + stdin EOF test
    server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Length': 10_000_000 });
      const iv = setInterval(() => {
        if (!res.destroyed) res.write(Buffer.alloc(1024));
      }, 50);
      res.on('close', () => clearInterval(iv));
    });
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    const slowUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/slow`;

    const { child, rpc, nonJsonStdout } = spawnMcp(tmp);
    try {
      await rpc('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'chaos', version: '1.0' },
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

      // 1. Hostile args to deploy_server & app_start_job
      const badDeploy = await rpc('tools/call', {
        name: 'deploy_server',
        arguments: { host: '-oProxyCommand=calc', version: '../../etc/passwd' },
      });
      expect(badDeploy.isError).toBe(true);

      const badJob = await rpc('tools/call', {
        name: 'app_start_job',
        arguments: { kind: 'deploy', host: 'bad host', version: '2.40.0' },
      });
      expect(badJob.isError).toBe(true);

      // 2. Unknown jobId
      const missingJob = await rpc('tools/call', { name: 'app_get_job', arguments: { jobId: 'nope' } });
      expect(missingJob.structuredContent.job).toBeNull();

      // 3. Server remains 100% healthy after errors
      const okOpen = await rpc('tools/call', { name: 'open_panel', arguments: {} });
      expect(okOpen.structuredContent.state).toBeDefined();

      // 4. Cancel an active download job mid-stream
      const dlRes = await downloadServerBinary({
        dataDir: tmp,
        version: '2.40.8',
        arch: 'x64',
        customUrl: slowUrl,
        signal: AbortSignal.timeout(150),
      }).catch((e) => e);
      expect(dlRes).toBeInstanceOf(Error);
      expect(fs.existsSync(path.join(tmp, 'cache', '2.40.8', 'x64', 'language_server'))).toBe(false);

      // 5. Simulate Antigravity closing -> stdin EOF causes server process to exit cleanly within 3s
      const exitPromise = new Promise<number | null>((resolve) => {
        child.once('exit', (code) => resolve(code));
      });
      child.stdin.end();
      const exitCode = await Promise.race([
        exitPromise,
        new Promise<string>((r) => setTimeout(() => r('STILL_RUNNING'), 3000)),
      ]);
      expect(exitCode).toBe(0);
      expect(nonJsonStdout).toEqual([]);
    } finally {
      if (child.exitCode === null) child.kill();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 15000);

  it('enforces static safety invariants (no console.log on stdout, no edits to host ~/.ssh/config or app.asar)', () => {
    const srcDir = path.resolve(process.cwd(), 'src');
    const files: string[] = [];
    const walk = (d: string) => {
      for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, entry.name);
        if (entry.isDirectory()) walk(p);
        else if (entry.name.endsWith('.ts')) files.push(p);
      }
    };
    walk(srcDir);

    for (const f of files) {
      const text = fs.readFileSync(f, 'utf8');
      // ui/panel.ts runs in browser iframe, not MCP stdio stdout
      if (!f.endsWith('panel.ts')) {
        expect(text).not.toMatch(/\bconsole\.log\s*\(/);
      }
      expect(text).not.toMatch(/writeFileSync\([^)]*\.ssh/i);
      expect(text).not.toMatch(/writeFileSync\([^)]*app\.asar/i);
    }
  });
});
