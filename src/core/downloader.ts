import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import * as path from 'node:path';
import * as tls from 'node:tls';
import type { IncomingMessage } from 'node:http';
import { compareSemver } from './agyVersion.js';
import { resolveArtifactUrl, validateLinuxElfHeader, type ReleaseChannel, type ServerArch } from './artifacts.js';
import { formatError } from './errors.js';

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

export type TlsTestOptions = Pick<tls.ConnectionOptions, 'ca' | 'rejectUnauthorized'>;

class OneShotTunnelAgent extends https.Agent {
  constructor(private readonly tunnelSocket: tls.TLSSocket) {
    super({ keepAlive: false });
  }

  override createConnection(): tls.TLSSocket {
    return this.tunnelSocket;
  }
}

function openDirectRequest(
  targetUrl: URL,
  headers: Record<string, string>,
  signal?: AbortSignal,
  tlsOptions: TlsTestOptions = {}
): Promise<HttpStreamResponse> {
  if (signal?.aborted) {
    return Promise.reject(new Error('下载已取消'));
  }
  return new Promise((resolve, reject) => {
    const req =
      targetUrl.protocol === 'https:'
        ? https.request(
            targetUrl,
            {
              method: 'GET',
              headers: { 'User-Agent': 'agy-ssh-relay/0.1.0', ...headers },
              signal,
              ...tlsOptions,
            },
            (res) => {
              resolve({
                statusCode: res.statusCode ?? 0,
                headers: res.headers,
                stream: res,
                cleanup: () => req.destroy(),
              });
            }
          )
        : http.request(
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
  signal?: AbortSignal,
  tlsOptions: TlsTestOptions = {}
): Promise<HttpStreamResponse> {
  if (signal?.aborted) {
    return Promise.reject(new Error('下载已取消'));
  }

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

    let settled = false;
    let rawSocket: import('node:net').Socket | null = null;
    let tlsSocket: tls.TLSSocket | null = null;
    let req: http.ClientRequest | null = null;
    let agent: OneShotTunnelAgent | null = null;

    const proxyMod = proxyUrl.protocol === 'https:' ? https : http;
    const connectReq = proxyMod.request({
      host: proxyUrl.hostname,
      port: Number(proxyUrl.port) || (proxyUrl.protocol === 'https:' ? 443 : 80),
      method: 'CONNECT',
      path: authority,
      headers: connectHeaders,
      signal,
    });

    const onAbort = () => {
      settleReject(new Error('下载已取消'));
    };

    const cleanupAll = () => {
      clearTimeout(headerTimer);
      signal?.removeEventListener('abort', onAbort);
      try {
        req?.destroy();
      } catch {
        // ignore
      }
      try {
        tlsSocket?.destroy();
      } catch {
        // ignore
      }
      try {
        rawSocket?.destroy();
      } catch {
        // ignore
      }
      try {
        connectReq.destroy();
      } catch {
        // ignore
      }
      try {
        agent?.destroy();
      } catch {
        // ignore
      }
    };

    const settleReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanupAll();
      reject(err instanceof Error && err.message.trim() ? err : new Error(formatError(err)));
    };

    const settleResolve = (value: HttpStreamResponse) => {
      if (settled) {
        value.cleanup();
        return;
      }
      settled = true;
      clearTimeout(headerTimer);
      signal?.removeEventListener('abort', onAbort);
      resolve(value);
    };

    const headerTimer = setTimeout(() => {
      settleReject(new Error(`HTTPS CONNECT/handshake timeout (25s) via ${proxyUrl.host}`));
    }, 25_000);

    signal?.addEventListener('abort', onAbort, { once: true });

    connectReq.setTimeout(20_000, () => {
      settleReject(new Error(`Proxy CONNECT timeout to ${proxyUrl.host}`));
    });

    connectReq.once('error', (err) => settleReject(err));
    connectReq.once('connect', (res, socket, head) => {
      rawSocket = socket;
      if (settled || signal?.aborted) {
        socket.destroy();
        return;
      }
      if (res.statusCode !== 200) {
        socket.destroy();
        settleReject(new Error(`Proxy CONNECT failed: HTTP ${res.statusCode}`));
        return;
      }
      if (head && head.length > 0) {
        socket.unshift(head);
      }

      const establishedTls = tls.connect({
        socket,
        servername: targetUrl.hostname,
        ...tlsOptions,
      });
      tlsSocket = establishedTls;

      socket.once('error', (err) => settleReject(err));
      establishedTls.once('error', (err) => settleReject(err));

      const tunnelAgent = new OneShotTunnelAgent(establishedTls);
      agent = tunnelAgent;

      const targetReq = https.request(
        {
          host: targetUrl.hostname,
          port: targetPort,
          path: `${targetUrl.pathname}${targetUrl.search}`,
          method: 'GET',
          headers: {
            'User-Agent': 'agy-ssh-relay/0.1.0',
            Connection: 'close',
            ...headers,
          },
          agent: tunnelAgent,
          signal,
        },
        (targetRes) => {
          settleResolve({
            statusCode: targetRes.statusCode ?? 0,
            headers: targetRes.headers,
            stream: targetRes,
            cleanup: () => {
              try {
                targetReq.destroy();
              } catch {
                // ignore
              }
              try {
                establishedTls.destroy();
              } catch {
                // ignore
              }
              try {
                socket.destroy();
              } catch {
                // ignore
              }
              try {
                tunnelAgent.destroy();
              } catch {
                // ignore
              }
            },
          });
        }
      );
      req = targetReq;

      targetReq.setTimeout(30_000, () => {
        targetReq.destroy(new Error('HTTPS request over proxy timeout (30s)'));
      });
      targetReq.once('error', (err) => settleReject(err));
      targetReq.end();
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
    tlsOptions?: TlsTestOptions;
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
      ? await openProxiedRequest(currentUrl, proxy, opts.headers ?? {}, opts.signal, opts.tlsOptions)
      : await openDirectRequest(currentUrl, opts.headers ?? {}, opts.signal, opts.tlsOptions);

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
  signal?: AbortSignal,
  tlsOptions?: TlsTestOptions
): Promise<string> {
  const maxAttempts = 3;
  let lastErr: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (signal?.aborted) {
      throw new Error('下载已取消');
    }
    try {
      const res = await httpGetStream(rawUrl, { proxyUrl, signal, tlsOptions });
      try {
        if (res.statusCode >= 400 && res.statusCode < 500) {
          res.stream.resume();
          const clientErr = new Error(`HTTP ${res.statusCode} fetching ${rawUrl}`) as Error & { noRetry?: boolean };
          clientErr.noRetry = true;
          throw clientErr;
        }
        if (res.statusCode < 200 || res.statusCode >= 300) {
          res.stream.resume();
          throw new Error(`HTTP ${res.statusCode} fetching ${rawUrl}`);
        }
        return await new Promise<string>((resolve, reject) => {
          const chunks: Buffer[] = [];
          let settled = false;
          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            res.cleanup();
            reject(new Error(`读取响应超时 (25s): ${rawUrl}`));
          }, 25_000);

          const finishReject = (err: unknown) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(err instanceof Error && err.message.trim() ? err : new Error(formatError(err)));
          };

          res.stream.on('data', (chunk: Buffer | string) => {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          });
          res.stream.once('error', finishReject);
          res.stream.once('aborted', () => finishReject(new Error(`连接中断: ${rawUrl}`)));
          res.stream.once('end', () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(Buffer.concat(chunks).toString('utf8'));
          });
        });
      } finally {
        res.cleanup();
      }
    } catch (err) {
      lastErr = err;
      const msg = formatError(err);
      if (
        signal?.aborted ||
        msg.includes('仅支持 HTTP/HTTPS 代理') ||
        (err as { noRetry?: boolean } | null)?.noRetry === true
      ) {
        throw err instanceof Error && err.message.trim() ? err : new Error(msg);
      }
      if (attempt < maxAttempts) {
        const delayMs = 800 * Math.pow(2, attempt - 1);
        await new Promise((r) => setTimeout(r, delayMs));
      } else {
        throw err instanceof Error && err.message.trim() ? err : new Error(msg);
      }
    }
  }

  throw new Error(formatError(lastErr));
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
  maxAgeDays?: number;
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
  maxAgeDays?: number;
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

  opts.onProgress?.({
    stage: 'downloading',
    bytes: 0,
    totalBytes: 0,
    percent: 0,
    speedBps: 0,
    message: `已解析下载地址，正在连接下载 ${opts.version} (${opts.arch})...`,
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
        const currentBytes = fs.existsSync(partPath) ? fs.statSync(partPath).size : 0;
        opts.onProgress?.({
          stage: 'downloading',
          bytes: currentBytes,
          totalBytes: 0,
          percent: 0,
          speedBps: 0,
          message: `下载中断（${formatError(err)}），正在第 ${attempt + 1}/${maxAttempts} 次重试...`,
        });
        const delayMs = 500 * Math.pow(2, attempt - 1);
        await new Promise((r) => setTimeout(r, delayMs));
      } else {
        throw lastErr instanceof Error && lastErr.message.trim()
          ? lastErr
          : new Error(formatError(lastErr));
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

  pruneCache(opts.dataDir, opts.keepVersions ?? 2, opts.maxAgeDays ?? DEFAULT_CACHE_MAX_AGE_DAYS);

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

export const DEFAULT_CACHE_MAX_AGE_DAYS = 7;

const ACTIVE_PART_GRACE_MS = 60 * 60 * 1000;

export function pruneExpiredCache(
  dataDir: string,
  maxAgeDays = DEFAULT_CACHE_MAX_AGE_DAYS,
  nowMs = Date.now()
): string[] {
  if (!Number.isFinite(maxAgeDays) || maxAgeDays <= 0) return [];
  const cacheRoot = path.join(dataDir, 'cache');
  if (!fs.existsSync(cacheRoot)) return [];

  const maxAgeMs = maxAgeDays * 86_400_000;
  const removed: string[] = [];

  try {
    for (const ver of fs.readdirSync(cacheRoot)) {
      const verDir = path.join(cacheRoot, ver);
      try {
        if (!fs.statSync(verDir).isDirectory()) continue;
        for (const arch of fs.readdirSync(verDir)) {
          if (arch !== 'x64' && arch !== 'arm64') continue;
          const archDir = path.join(verDir, arch);
          try {
            if (!fs.statSync(archDir).isDirectory()) continue;
            const partPath = path.join(archDir, 'language_server.part');
            if (fs.existsSync(partPath)) {
              const partAge = nowMs - fs.statSync(partPath).mtimeMs;
              if (partAge < ACTIVE_PART_GRACE_MS) {
                continue;
              }
            }

            const metaPath = path.join(archDir, 'meta.json');
            const binPath = path.join(archDir, 'language_server');
            let ts: number | null = null;
            if (fs.existsSync(metaPath)) {
              try {
                const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Partial<CacheEntry>;
                if (meta.downloadedAt) {
                  const parsedTs = Date.parse(meta.downloadedAt);
                  if (Number.isFinite(parsedTs)) ts = parsedTs;
                }
              } catch {
                // ignore corrupt meta
              }
            }
            if (ts === null) {
              if (fs.existsSync(binPath)) ts = fs.statSync(binPath).mtimeMs;
              else if (fs.existsSync(partPath)) ts = fs.statSync(partPath).mtimeMs;
              else ts = fs.statSync(archDir).mtimeMs;
            }

            if (nowMs - ts > maxAgeMs) {
              fs.rmSync(archDir, { recursive: true, force: true });
              removed.push(`${ver}/${arch}`);
            }
          } catch {
            // skip unreadable arch directory
          }
        }

        if (fs.existsSync(verDir) && fs.readdirSync(verDir).length === 0) {
          fs.rmdirSync(verDir);
        }
      } catch {
        // skip unreadable version directory
      }
    }
  } catch {
    return removed;
  }

  return removed;
}

export function pruneCache(
  dataDir: string,
  keepVersions = 2,
  maxAgeDays = DEFAULT_CACHE_MAX_AGE_DAYS,
  nowMs = Date.now()
): string[] {
  const expired = pruneExpiredCache(dataDir, maxAgeDays, nowMs);
  const cacheRoot = path.join(dataDir, 'cache');
  if (!fs.existsSync(cacheRoot)) return expired;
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
    return [...expired, ...removed];
  } catch {
    return expired;
  }
}

export function deleteCacheEntry(dataDir: string, version: string, arch?: ServerArch): boolean {
  const cacheRoot = path.join(dataDir, 'cache');
  const target = arch ? path.join(cacheRoot, version, arch) : path.join(cacheRoot, version);
  if (!fs.existsSync(target)) return false;
  fs.rmSync(target, { recursive: true, force: true });
  return true;
}
