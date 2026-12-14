import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { downloadServerBinary, listCache, pruneCache } from '../src/core/downloader.js';

function makeFakeBinary(size: number): Buffer {
  const buf = crypto.randomBytes(size);
  buf[0] = 127;
  buf[1] = 69;
  buf[2] = 76;
  buf[3] = 70;
  buf[4] = 2;
  buf[5] = 1;
  buf[18] = 62;
  buf[19] = 0;
  return buf;
}

describe('downloader resume and cache pruning', () => {
  let server: http.Server | null = null;

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
  });

  it('resumes interrupted download via Range header, verifies SHA-256, and prunes old versions', async () => {
    const payload = makeFakeBinary(256 * 1024);
    const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');
    let reqCount = 0;
    let sawRange = false;

    server = http.createServer((req, res) => {
      reqCount++;
      const range = req.headers.range;
      if (!range) {
        res.writeHead(200, {
          'Content-Length': payload.length,
          'Accept-Ranges': 'bytes',
        });
        // Send first half then abruptly destroy socket to simulate connection drop
        res.write(payload.subarray(0, 128 * 1024), () => {
          req.socket.destroy();
        });
        return;
      }

      sawRange = true;
      const m = range.match(/^bytes=(\d+)-$/);
      const start = m ? Number(m[1]) : 0;
      const slice = payload.subarray(start);
      res.writeHead(206, {
        'Content-Length': slice.length,
        'Content-Range': `bytes ${start}-${payload.length - 1}/${payload.length}`,
      });
      res.end(slice);
    });

    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const url = `http://127.0.0.1:${addr.port}/language_server-linux-x64`;

    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-dl-'));
    try {
      const res = await downloadServerBinary({
        dataDir,
        version: '2.40.0',
        arch: 'x64',
        customUrl: url,
        keepVersions: 2,
      });

      expect(reqCount).toBe(2);
      expect(sawRange).toBe(true);
      expect(res.cacheHit).toBe(false);
      expect(res.sha256).toBe(expectedSha);
      expect(res.size).toBe(payload.length);

      // Second call hits cache
      const hit = await downloadServerBinary({
        dataDir,
        version: '2.40.0',
        arch: 'x64',
        customUrl: url,
      });
      expect(hit.cacheHit).toBe(true);
      expect(reqCount).toBe(2);

      // Create two older cached versions and test pruneCache(..., 2)
      for (const oldVer of ['2.38.0', '2.39.0']) {
        const dir = path.join(dataDir, 'cache', oldVer, 'x64');
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'language_server'), payload);
      }
      const removed = pruneCache(dataDir, 2);
      expect(removed).toEqual(['2.38.0']);
      expect(listCache(dataDir).map((c) => c.version)).toEqual(['2.40.0', '2.39.0']);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('recovers from clean TCP FIN truncation via Range resume', async () => {
    const payload = makeFakeBinary(128 * 1024);
    const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');
    let reqCount = 0;

    const rawServer = net.createServer((socket) => {
      socket.once('data', (reqBuf) => {
        reqCount++;
        const reqStr = reqBuf.toString('utf8');
        const rangeMatch = reqStr.match(/Range:\s*bytes=(\d+)-/i);
        if (!rangeMatch) {
          const head = Buffer.from(
            `HTTP/1.1 200 OK\r\nContent-Length: ${payload.length}\r\nAccept-Ranges: bytes\r\nConnection: close\r\n\r\n`
          );
          socket.end(Buffer.concat([head, payload.subarray(0, 64 * 1024)]));
        } else {
          const start = Number(rangeMatch[1]);
          const slice = payload.subarray(start);
          const head = Buffer.from(
            `HTTP/1.1 206 Partial Content\r\nContent-Length: ${slice.length}\r\nContent-Range: bytes ${start}-${payload.length - 1}/${payload.length}\r\nConnection: close\r\n\r\n`
          );
          socket.end(Buffer.concat([head, slice]));
        }
      });
    });

    await new Promise<void>((resolve) => rawServer.listen(0, '127.0.0.1', resolve));
    const addr = rawServer.address() as { port: number };
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-eof-'));
    try {
      const res = await downloadServerBinary({
        dataDir,
        version: '2.40.1',
        arch: 'x64',
        customUrl: `http://127.0.0.1:${addr.port}/bin`,
      });
      expect(reqCount).toBe(2);
      expect(res.sha256).toBe(expectedSha);
    } finally {
      rawServer.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('coalesces concurrent downloads for the same version/arch and rejects socks5 proxies', async () => {
    const payload = makeFakeBinary(64 * 1024);
    let hits = 0;
    server = http.createServer((_req, res) => {
      hits++;
      setTimeout(() => {
        res.writeHead(200, { 'Content-Length': payload.length });
        res.end(payload);
      }, 60);
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const url = `http://127.0.0.1:${addr.port}/bin`;

    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lock-'));
    try {
      const [a, b] = await Promise.all([
        downloadServerBinary({ dataDir, version: '2.40.2', arch: 'x64', customUrl: url }),
        downloadServerBinary({ dataDir, version: '2.40.2', arch: 'x64', customUrl: url }),
      ]);
      expect(hits).toBe(1);
      expect(a.cacheHit).toBe(false);
      expect(b.cacheHit).toBe(true);

      await expect(
        downloadServerBinary({
          dataDir,
          version: '2.40.3',
          arch: 'x64',
          proxyUrl: 'socks5://127.0.0.1:7897',
          customUrl: url,
        })
      ).rejects.toThrow(/仅支持 HTTP\/HTTPS 代理/);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('rejects non-ELF response and cleans up partial file', async () => {
    server = http.createServer((_req, res) => {
      const body = Buffer.from('<html>not an elf binary</html>');
      res.writeHead(200, { 'Content-Length': body.length });
      res.end(body);
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-badelf-'));
    try {
      await expect(
        downloadServerBinary({
          dataDir,
          version: '2.40.4',
          arch: 'x64',
          customUrl: `http://127.0.0.1:${addr.port}/bin`,
        })
      ).rejects.toThrow(/ELF header validation/);
      expect(fs.existsSync(path.join(dataDir, 'cache', '2.40.4', 'x64', 'language_server.part'))).toBe(false);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
