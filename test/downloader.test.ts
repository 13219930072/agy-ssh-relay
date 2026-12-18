import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  downloadServerBinary,
  fetchTextWithProxy,
  httpGetStream,
  listCache,
  pruneCache,
  pruneExpiredCache,
} from '../src/core/downloader.js';
import { formatError } from '../src/core/errors.js';

function derLen(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  const bytes: number[] = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}

function derSeq(...items: Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(...items: Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(items));
}

function createEphemeralSelfSignedCert(): { key: string; cert: string } {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;

  // ecdsa-with-SHA256: 1.2.840.10045.4.3.2
  const sigAlg = derSeq(Buffer.from([0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]));
  // CN=localhost
  const name = derSeq(
    derSet(
      derSeq(
        Buffer.from([0x06, 0x03, 0x55, 0x04, 0x03]),
        derTag(0x0c, Buffer.from('localhost', 'utf8'))
      )
    )
  );
  const validity = derSeq(
    derTag(0x17, Buffer.from('250101000000Z', 'ascii')),
    derTag(0x17, Buffer.from('350101000000Z', 'ascii'))
  );
  const version = derTag(0xa0, derTag(0x02, Buffer.from([0x02])));
  const serial = derTag(0x02, Buffer.from([0x01]));
  const tbs = derSeq(version, serial, sigAlg, name, validity, name, spki);
  const sig = crypto.sign('sha256', tbs, privateKey);
  const certDer = derSeq(tbs, sigAlg, derTag(0x03, Buffer.concat([Buffer.from([0x00]), sig])));
  const b64 = certDer.toString('base64').match(/.{1,64}/g)!.join('\n');
  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
    cert: `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`,
  };
}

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

  it('routes HTTPS requests through HTTP CONNECT proxy without direct DNS resolution', async () => {
    const { key, cert } = createEphemeralSelfSignedCert();
    const payload = makeFakeBinary(32 * 1024);
    const manifests = JSON.stringify([{ version: '2.41.1', execution_id: 'exec-123' }]);

    const tlsServer = https.createServer({ key, cert }, (req, res) => {
      if (req.url === '/releases') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(manifests) });
        res.end(manifests);
        return;
      }
      if (req.url === '/bin') {
        res.writeHead(200, { 'Content-Length': payload.length });
        res.end(payload);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    await new Promise<void>((resolve) => tlsServer.listen(0, '127.0.0.1', resolve));
    const tlsPort = (tlsServer.address() as { port: number }).port;

    const connectTargets: string[] = [];
    const proxySockets = new Set<{ destroy: () => void }>();
    const proxyServer = http.createServer((_req, res) => {
      res.writeHead(405);
      res.end();
    });
    proxyServer.on('connect', (req, clientSocket, head) => {
      connectTargets.push(req.url || '');
      proxySockets.add(clientSocket);
      const upstream = net.connect(tlsPort, '127.0.0.1', () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head && head.length > 0) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      proxySockets.add(upstream);
      upstream.on('error', () => clientSocket.destroy());
      upstream.on('close', () => {
        proxySockets.delete(upstream);
        clientSocket.destroy();
      });
      clientSocket.on('error', () => upstream.destroy());
      clientSocket.on('close', () => {
        proxySockets.delete(clientSocket);
        upstream.destroy();
      });
    });
    await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
    const proxyPort = (proxyServer.address() as { port: number }).port;

    try {
      const proxyUrl = `http://127.0.0.1:${proxyPort}`;
      const text = await fetchTextWithProxy(
        'https://proxy-only-unresolvable.invalid/releases',
        proxyUrl,
        undefined,
        { rejectUnauthorized: false }
      );
      expect(JSON.parse(text)).toEqual([{ version: '2.41.1', execution_id: 'exec-123' }]);

      const streamRes = await httpGetStream('https://proxy-only-unresolvable.invalid/bin', {
        proxyUrl,
        tlsOptions: { rejectUnauthorized: false },
      });
      try {
        expect(streamRes.statusCode).toBe(200);
        const chunks: Buffer[] = [];
        for await (const c of streamRes.stream) {
          chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        }
        expect(Buffer.concat(chunks).equals(payload)).toBe(true);
      } finally {
        streamRes.cleanup();
      }

      expect(connectTargets).toEqual([
        'proxy-only-unresolvable.invalid:443',
        'proxy-only-unresolvable.invalid:443',
      ]);
    } finally {
      for (const s of proxySockets) s.destroy();
      proxyServer.closeAllConnections();
      tlsServer.closeAllConnections();
      await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
      await new Promise<void>((resolve) => tlsServer.close(() => resolve()));
    }
  });

  it('formats AggregateError and empty Error messages into non-empty text', () => {
    const agg = new AggregateError(
      [new Error('connect ETIMEDOUT 1.2.3.4:443'), new Error('connect ENETUNREACH ::1')],
      ''
    );
    const formatted = formatError(agg);
    expect(formatted).toContain('ETIMEDOUT');
    expect(formatted).toContain('ENETUNREACH');

    expect(formatError(new Error(''))).toBe('Error');
    expect(formatError(null)).toBe('未知错误');
  });

  it('expires cached installers older than maxAgeDays while protecting recent and active .part downloads', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-expire-'));
    const nowMs = Date.UTC(2026, 11, 18, 12, 0, 0);
    try {
      const payload = makeFakeBinary(1024);
      const oldDir = path.join(dataDir, 'cache', '2.39.0', 'x64');
      const recentDir = path.join(dataDir, 'cache', '2.41.0', 'x64');
      const activeDir = path.join(dataDir, 'cache', '2.41.1', 'arm64');
      fs.mkdirSync(oldDir, { recursive: true });
      fs.mkdirSync(recentDir, { recursive: true });
      fs.mkdirSync(activeDir, { recursive: true });

      fs.writeFileSync(path.join(oldDir, 'language_server'), payload);
      fs.writeFileSync(
        path.join(oldDir, 'meta.json'),
        JSON.stringify({ downloadedAt: new Date(nowMs - 8 * 86_400_000).toISOString() })
      );

      fs.writeFileSync(path.join(recentDir, 'language_server'), payload);
      fs.writeFileSync(
        path.join(recentDir, 'meta.json'),
        JSON.stringify({ downloadedAt: new Date(nowMs - 3 * 86_400_000).toISOString() })
      );

      const partPath = path.join(activeDir, 'language_server.part');
      fs.writeFileSync(partPath, payload);
      fs.utimesSync(partPath, new Date(nowMs - 5 * 60_000), new Date(nowMs - 5 * 60_000));

      expect(pruneExpiredCache(dataDir, 0, nowMs)).toEqual([]);

      const removed = pruneExpiredCache(dataDir, 7, nowMs);
      expect(removed).toEqual(['2.39.0/x64']);
      expect(fs.existsSync(path.join(dataDir, 'cache', '2.39.0'))).toBe(false);
      expect(fs.existsSync(path.join(recentDir, 'language_server'))).toBe(true);
      expect(fs.existsSync(partPath)).toBe(true);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
