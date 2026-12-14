import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import * as path from 'node:path';
import * as tls from 'node:tls';
import type { IncomingMessage } from 'node:http';
import { compareSemver } from './agyVersion.js';
import { resolveArtifactUrl, validateLinuxElfHeader, type ReleaseChannel, type ServerArch } from './artifacts.js';

export interface CacheEntry {
  version: string;
  arch: ServerArch;
  binaryPath: string;
  size: number;
  sha256: string;
  url?: string;
  downloadedAt?: string;
}

export interface DownloadProgress {
  stage: 'resolving' | 'downloading' | 'verifying';
  bytes: number;
  totalBytes: number;
  percent: number;
  speedBps: number;
  message: string;
}

export interface HttpStreamResponse {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  stream: IncomingMessage;
  cleanup: () => void;
}

function openDirectRequest(
  targetUrl: URL,
  headers: Record<string, string>,
  signal?: AbortSignal
): Promise<HttpStreamResponse> {
  return new Promise((resolve, reject) => {
    const mod = targetUrl.protocol === 'https:' ? https : http;
    const req = mod.request(
      targetUrl,
      {
        method: 'GET',
        headers: { 'User-Agent': 'agy-ssh-relay/0.1.0', ...headers },
        signal,
      },
      (res) => {
        resolve({
          statusCode: res.statusCode ?? 0,
          headers: res.headers,
          stream: res,
          cleanup: () => req.destroy(),
        });
      }
    );
    req.setTimeout(30_000, () => {
      req.destroy(new Error('HTTP request timeout (30s)'));
    });
    req.once('error', reject);
    req.end();
  });
}

function openProxiedRequest(
  targetUrl: URL,
  proxyUrl: URL,
  headers: Record<string, string>,
  signal?: AbortSignal
): Promise<HttpStreamResponse> {
  if (targetUrl.protocol === 'http:') {
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: proxyUrl.hostname,
          port: Number(proxyUrl.port) || 80,
          method: 'GET',
          path: targetUrl.toString(),
          headers: {
            Host: targetUrl.host,
            'User-Agent': 'agy-ssh-relay/0.1.0',
            ...headers,
          },
          signal,
        },
        (res) => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            stream: res,
            cleanup: () => req.destroy(),
          });
        }
      );
      req.setTimeout(30_000, () => req.destroy(new Error('HTTP proxy request timeout')));
      req.once('error', reject);
      req.end();
    });
  }

  return new Promise((resolve, reject) => {
    const targetPort = Number(targetUrl.port) || 443;
    const authority = `${targetUrl.hostname}:${targetPort}`;
    const connectHeaders: Record<string, string> = { Host: authority };
    if (proxyUrl.username || proxyUrl.password) {
      const creds = Buffer.from(
        `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`
      ).toString('base64');
      connectHeaders['Proxy-Authorization'] = `Basic ${creds}`;
    }

    const proxyMod = proxyUrl.protocol === 'https:' ? https : http;
    const connectReq = proxyMod.request({
      host: proxyUrl.hostname,
      port: Number(proxyUrl.port) || (proxyUrl.protocol === 'https:' ? 443 : 80),
      method: 'CONNECT',
      path: authority,
      headers: connectHeaders,
      signal,
    });

    connectReq.setTimeout(20_000, () => {
      connectReq.destroy(new Error(`Proxy CONNECT timeout to ${proxyUrl.host}`));
    });

    connectReq.once('error', reject);
    connectReq.once('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`Proxy CONNECT failed: HTTP ${res.statusCode}`));
        return;
      }

      const tlsSocket = tls.connect({
        socket,
        servername: targetUrl.hostname,
      });

      const req = https.request(
        {
          host: targetUrl.hostname,
          port: targetPort,
          path: `${targetUrl.pathname}${targetUrl.search}`,
          method: 'GET',
          headers: { 'User-Agent': 'agy-ssh-relay/0.1.0', ...headers },
          createConnection: () => tlsSocket,
          agent: false,
          signal,
        },
        (targetRes) => {
          resolve({
            statusCode: targetRes.statusCode ?? 0,
            headers: targetRes.headers,
            stream: targetRes,
            cleanup: () => {
              req.destroy();
              tlsSocket.destroy();
              socket.destroy();
            },
          });
        }
      );

      req.setTimeout(30_000, () => {
        req.destroy(new Error('HTTPS request over proxy timeout'));
      });
      req.once('error', (err) => {
        tlsSocket.destroy();
        socket.destroy();
        reject(err);
      });
      req.end();
    });

    connectReq.end();
  });
}

export async function httpGetStream(
  rawUrl: string,
  opts: {
    proxyUrl?: string | null;
    headers?: Record<string, string>;
    signal?: AbortSignal;
    maxRedirects?: number;
  } = {}
): Promise<HttpStreamResponse> {
  let currentUrl = new URL(rawUrl);
  const proxy = opts.proxyUrl ? new URL(opts.proxyUrl) : null;
  if (proxy && proxy.protocol !== 'http:' && proxy.protocol !== 'https:') {
    throw new Error(
      `当前下载器仅支持 HTTP/HTTPS 代理，不支持 ${proxy.protocol}；请填写如 http://127.0.0.1:7897（Clash 混合端口同时支持 HTTP）`
    );
  }
  const maxRedirects = opts.maxRedirects ?? 5;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const res = proxy
      ? await openProxiedRequest(currentUrl, proxy, opts.headers ?? {}, opts.signal)
      : await openDirectRequest(currentUrl, opts.headers ?? {}, opts.signal);

    if (
      res.statusCode >= 300 &&
      res.statusCode < 400 &&
      typeof res.headers.location === 'string' &&
      hop < maxRedirects
    ) {
      res.stream.resume();
      res.cleanup();
      currentUrl = new URL(res.headers.location, currentUrl);
      continue;
    }
    return res;
  }
  throw new Error(`Too many redirects fetching ${rawUrl}`);
}

export async function fetchTextWithProxy(
  rawUrl: string,
  proxyUrl?: string | null,
  signal?: AbortSignal
): Promise<string> {
  const res = await httpGetStream(rawUrl, { proxyUrl, signal });
  try {
    if (res.statusCode < 200 || res.statusCode >= 300) {
      res.stream.resume();
      throw new Error(`HTTP ${res.statusCode} fetching ${rawUrl}`);
    }
    const chunks: Buffer[] = [];
    for await (const chunk of res.stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    res.cleanup();
  }
}

function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const rs = fs.createReadStream(filePath);
    rs.on('data', (chunk) => hash.update(chunk));
    rs.on('error', reject);
    rs.on('end', () => resolve(hash.digest('hex')));
  });
}

function readFirstBytes(filePath: string, n: number): Buffer {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(n);
    const bytesRead = fs.readSync(fd, buf, 0, n, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    fs.closeSync(fd);
  }
}

const downloadLocks = new Map<string, Promise<unknown>>();

async function withDownloadLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = downloadLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => current);
  downloadLocks.set(key, chained);
  try {
    await prev;
    return await fn();
  } finally {
    release();
    if (downloadLocks.get(key) === chained) {
      downloadLocks.delete(key);
    }
  }
}

export async function downloadServerBinary(opts: {
  dataDir: string;
  version: string;
  arch: ServerArch;
  channel?: ReleaseChannel;
  proxyUrl?: string | null;
  customUrl?: string;
  force?: boolean;
  keepVersions?: number;
  signal?: AbortSignal;
  onProgress?: (p: DownloadProgress) => void;
}): Promise<CacheEntry & { cacheHit: boolean }> {
  const lockKey = `${path.resolve(opts.dataDir)}|${opts.version}|${opts.arch}`;
  return withDownloadLock(lockKey, () => downloadServerBinaryUnlocked(opts));
}

async function downloadServerBinaryUnlocked(opts: {
  dataDir: string;
  version: string;
  arch: ServerArch;
  channel?: ReleaseChannel;
  proxyUrl?: string | null;
  customUrl?: string;
  force?: boolean;
  keepVersions?: number;
  signal?: AbortSignal;
  onProgress?: (p: DownloadProgress) => void;
}): Promise<CacheEntry & { cacheHit: boolean }> {
  if (opts.proxyUrl) {
    const parsedProxy = new URL(opts.proxyUrl);
    if (parsedProxy.protocol !== 'http:' && parsedProxy.protocol !== 'https:') {
      throw new Error(
        `当前下载器仅支持 HTTP/HTTPS 代理，不支持 ${parsedProxy.protocol}；请填写如 http://127.0.0.1:7897（Clash 混合端口同时支持 HTTP）`
      );
    }
  }

  const cacheDir = path.join(opts.dataDir, 'cache', opts.version, opts.arch);
  fs.mkdirSync(cacheDir, { recursive: true });
  const finalPath = path.join(cacheDir, 'language_server');
  const metaPath = path.join(cacheDir, 'meta.json');
  const partPath = path.join(cacheDir, 'language_server.part');

  if (!opts.force && fs.existsSync(finalPath)) {
    const head = readFirstBytes(finalPath, 20);
    if (validateLinuxElfHeader(head, opts.arch)) {
      const stat = fs.statSync(finalPath);
      let meta: Partial<CacheEntry> = {};
      if (fs.existsSync(metaPath)) {
        try {
          meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Partial<CacheEntry>;
        } catch {
          // ignore corrupt meta
        }
      }
      const sha256 = meta.sha256 || (await sha256File(finalPath));
      return {
        version: opts.version,
        arch: opts.arch,
        binaryPath: finalPath,
        size: stat.size,
        sha256,
        url: meta.url,
        downloadedAt: meta.downloadedAt,
        cacheHit: true,
      };
    }
    fs.rmSync(finalPath, { force: true });
  }

  opts.onProgress?.({
    stage: 'resolving',
    bytes: 0,
    totalBytes: 0,
    percent: 0,
    speedBps: 0,
    message: `正在解析 ${opts.version} (${opts.arch}) 下载地址...`,
  });

  const resolved = await resolveArtifactUrl({
    version: opts.version,
    arch: opts.arch,
    channel: opts.channel,
    customUrl: opts.customUrl,
    fetchText: (u) => fetchTextWithProxy(u, opts.proxyUrl, opts.signal),
  });

  const maxAttempts = 5;
  let lastErr: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (opts.signal?.aborted) {
      throw new Error('下载已取消');
    }
    try {
      let existingSize = fs.existsSync(partPath) ? fs.statSync(partPath).size : 0;
      const reqHeaders: Record<string, string> = {};
      if (existingSize > 0) {
        reqHeaders['Range'] = `bytes=${existingSize}-`;
      }

      const res = await httpGetStream(resolved.url, {
        proxyUrl: opts.proxyUrl,
        headers: reqHeaders,
        signal: opts.signal,
      });

      try {
        if (res.statusCode === 416) {
          res.stream.resume();
          const contentRange = String(res.headers['content-range'] || '');
          const totalMatch = contentRange.match(/\/(\d+)$/);
          const expectedTotal = totalMatch ? Number(totalMatch[1]) : -1;
          if (expectedTotal > 0 && existingSize === expectedTotal) {
            break;
          }
          fs.rmSync(partPath, { force: true });
          existingSize = 0;
          continue;
        }

        if (res.statusCode !== 200 && res.statusCode !== 206) {
          res.stream.resume();
          throw new Error(`HTTP ${res.statusCode} downloading ${resolved.url}`);
        }

        let startOffset = 0;
        let totalBytes = Number(res.headers['content-length'] || 0);
        let writeFlags: 'w' | 'a' = 'w';

        if (res.statusCode === 206 && existingSize > 0) {
          startOffset = existingSize;
          writeFlags = 'a';
          const cr = String(res.headers['content-range'] || '');
          const m = cr.match(/\/(\d+)$/);
          if (m) {
            totalBytes = Number(m[1]);
          } else if (totalBytes > 0) {
            totalBytes = existingSize + totalBytes;
          }
        } else if (existingSize > 0) {
          // Server did not support Range; restart cleanly
          startOffset = 0;
          writeFlags = 'w';
        }

        let downloaded = startOffset;
        let windowBytes = 0;
        let windowStart = Date.now();

        await new Promise<void>((resolveWrite, rejectWrite) => {
          const ws = fs.createWriteStream(partPath, { flags: writeFlags });
          let streamEnded = false;
          let settledWrite = false;
          const failWrite = (err: Error) => {
            if (settledWrite) return;
            settledWrite = true;
            opts.signal?.removeEventListener('abort', onAbort);
            if (ws.destroyed || ws.writableEnded) {
              rejectWrite(err);
            } else {
              ws.end(() => rejectWrite(err));
            }
          };
          const onAbort = () => {
            res.cleanup();
            failWrite(new Error('下载已取消'));
          };
          opts.signal?.addEventListener('abort', onAbort, { once: true });

          res.stream.on('data', (chunk: Buffer) => {
            downloaded += chunk.length;
            windowBytes += chunk.length;
            const now = Date.now();
            const elapsed = now - windowStart;
            if (elapsed >= 250 || (totalBytes > 0 && downloaded >= totalBytes)) {
              const speedBps = elapsed > 0 ? Math.round((windowBytes * 1000) / elapsed) : 0;
              const percent = totalBytes > 0 ? Math.min(100, Math.round((downloaded * 100) / totalBytes)) : 0;
              opts.onProgress?.({
                stage: 'downloading',
                bytes: downloaded,
                totalBytes,
                percent,
                speedBps,
                message: `正在下载 ${opts.version} (${opts.arch})`,
              });
              windowBytes = 0;
              windowStart = now;
            }
          });

          res.stream.once('end', () => {
            streamEnded = true;
          });
          res.stream.once('aborted', () => {
            failWrite(new Error(`Connection aborted at ${downloaded} bytes`));
          });
          res.stream.once('close', () => {
            if (!streamEnded && !settledWrite) {
              failWrite(new Error(`Premature close at ${downloaded} bytes`));
            }
          });
          res.stream.on('error', (err) => failWrite(err));
          ws.on('error', (err) => failWrite(err));
          ws.on('finish', () => {
            if (settledWrite) return;
            settledWrite = true;
            opts.signal?.removeEventListener('abort', onAbort);
            if (totalBytes > 0 && downloaded < totalBytes) {
              rejectWrite(new Error(`Premature EOF: received ${downloaded} of ${totalBytes} bytes`));
              return;
            }
            resolveWrite();
          });
          res.stream.pipe(ws);
        });

        break;
      } finally {
        res.cleanup();
      }
    } catch (err) {
      lastErr = err;
      if (opts.signal?.aborted) {
        throw err;
      }
      if (attempt < maxAttempts) {
        const delayMs = 500 * Math.pow(2, attempt - 1);
        await new Promise((r) => setTimeout(r, delayMs));
      } else {
        throw lastErr;
      }
    }
  }

  opts.onProgress?.({
    stage: 'verifying',
    bytes: fs.statSync(partPath).size,
    totalBytes: fs.statSync(partPath).size,
    percent: 100,
    speedBps: 0,
    message: '正在校验 ELF 头与 SHA-256...',
  });

  const head = readFirstBytes(partPath, 20);
  if (!validateLinuxElfHeader(head, opts.arch)) {
    fs.rmSync(partPath, { force: true });
    throw new Error(`Downloaded binary failed Linux ${opts.arch} ELF header validation`);
  }

  const sha256 = await sha256File(partPath);
  const size = fs.statSync(partPath).size;
  const downloadedAt = new Date().toISOString();

  fs.renameSync(partPath, finalPath);
  fs.writeFileSync(
    metaPath,
    JSON.stringify({ version: opts.version, arch: opts.arch, url: resolved.url, size, sha256, downloadedAt }, null, 2),
    'utf8'
  );

  pruneCache(opts.dataDir, opts.keepVersions ?? 2);

  return {
    version: opts.version,
    arch: opts.arch,
    binaryPath: finalPath,
    size,
    sha256,
    url: resolved.url,
    downloadedAt,
    cacheHit: false,
  };
}

export function listCache(dataDir: string): CacheEntry[] {
  const cacheRoot = path.join(dataDir, 'cache');
  if (!fs.existsSync(cacheRoot)) return [];
  const entries: CacheEntry[] = [];

  try {
    for (const ver of fs.readdirSync(cacheRoot)) {
      const verDir = path.join(cacheRoot, ver);
      try {
        if (!fs.statSync(verDir).isDirectory()) continue;
        for (const arch of fs.readdirSync(verDir)) {
          if (arch !== 'x64' && arch !== 'arm64') continue;
          const binPath = path.join(verDir, arch, 'language_server');
          if (!fs.existsSync(binPath)) continue;
          const stat = fs.statSync(binPath);
          const metaPath = path.join(verDir, arch, 'meta.json');
          let meta: Partial<CacheEntry> = {};
          if (fs.existsSync(metaPath)) {
            try {
              meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Partial<CacheEntry>;
            } catch {
              // ignore corrupt meta
            }
          }
          entries.push({
            version: ver,
            arch,
            binaryPath: binPath,
            size: stat.size,
            sha256: meta.sha256 || '',
            url: meta.url,
            downloadedAt: meta.downloadedAt,
          });
        }
      } catch {
        // skip unreadable version directory
      }
    }
  } catch {
    return [];
  }

  entries.sort((a, b) => compareSemver(b.version, a.version) || a.arch.localeCompare(b.arch));
  return entries;
}

export function pruneCache(dataDir: string, keepVersions = 2): string[] {
  const cacheRoot = path.join(dataDir, 'cache');
  if (!fs.existsSync(cacheRoot)) return [];
  try {
    const versions = fs
      .readdirSync(cacheRoot)
      .filter((v) => {
        try {
          return fs.statSync(path.join(cacheRoot, v)).isDirectory();
        } catch {
          return false;
        }
      })
      .sort((a, b) => compareSemver(b, a));

    const removed: string[] = [];
    for (const oldVer of versions.slice(Math.max(1, keepVersions))) {
      const target = path.join(cacheRoot, oldVer);
      // Do not prune a version directory that currently has an active .part download
      const hasActivePart = ['x64', 'arm64'].some((a) =>
        fs.existsSync(path.join(target, a, 'language_server.part'))
      );
      if (hasActivePart) continue;
      fs.rmSync(target, { recursive: true, force: true });
      removed.push(oldVer);
    }
    return removed;
  } catch {
    return [];
  }
}

export function deleteCacheEntry(dataDir: string, version: string, arch?: ServerArch): boolean {
  const cacheRoot = path.join(dataDir, 'cache');
  const target = arch ? path.join(cacheRoot, version, arch) : path.join(cacheRoot, version);
  if (!fs.existsSync(target)) return false;
  fs.rmSync(target, { recursive: true, force: true });
  return true;
}
