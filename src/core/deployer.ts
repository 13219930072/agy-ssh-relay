import { spawn } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { validateLinuxElfHeader, type ReleaseChannel, type ServerArch } from './artifacts.js';
import { createBinaryDelta, REMOTE_PYTHON_PATCH_SCRIPT } from './binaryDelta.js';
import { downloadServerBinary } from './downloader.js';
import { formatError } from './errors.js';
import { inspectHost, validateHost, validateSafeName, type HostInspection } from './sshExec.js';
import type { StateStore } from './stateStore.js';

export type TransferMode = 'delta' | 'zstd' | 'gzip' | 'raw';

export interface DeployProgress {
  stage: 'checking_remote' | 'resolving' | 'downloading' | 'uploading' | 'verifying' | 'done';
  bytes: number;
  totalBytes: number;
  percent: number;
  speedBps: number;
  message: string;
}

export interface DeployResult {
  host: string;
  version: string;
  arch: ServerArch;
  status: 'deployed' | 'already_up_to_date';
  remotePath: string;
  size: number;
  sha256: string;
  cacheHit: boolean;
  compressedTransfer: boolean;
  transferMode?: TransferMode;
  wireBytes?: number;
  parallelStreams?: number;
  baseVersion?: string;
  durationMs: number;
}

const SSH_BASE_ARGS = [
  '-T',
  '-o',
  'BatchMode=yes',
  '-o',
  'ConnectTimeout=15',
  '-o',
  'ServerAliveInterval=15',
  '-o',
  'ServerAliveCountMax=3',
  '-o',
  'ClearAllForwardings=yes',
  '-o',
  'Compression=no',
  '-o',
  'ForwardAgent=no',
  '-o',
  'ForwardX11=no',
  '-o',
  'RemoteCommand=none',
  '-o',
  'RequestTTY=no',
];

const REMOTE_PY_B64 = Buffer.from(REMOTE_PYTHON_PATCH_SCRIPT, 'utf8').toString('base64');
const PARALLEL_THRESHOLD_BYTES = 4 * 1024 * 1024;
const PARALLEL_STREAMS = 4;

interface TransferPlan {
  mode: TransferMode;
  payload: Buffer | null; // null only for 'raw' file stream
  wireBytes: number;
  baseVersion?: string;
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

function findLocalDeltaBase(
  dataDir: string,
  targetVersion: string,
  arch: ServerArch,
  remoteInstalledVersions: string[]
): { version: string; binaryPath: string } | null {
  for (const ver of remoteInstalledVersions) {
    if (!ver || ver === targetVersion) continue;
    try {
      validateSafeName(ver, 'baseVersion');
    } catch {
      continue;
    }
    const candidate = path.join(dataDir, 'cache', ver, arch, 'language_server');
    if (!fs.existsSync(candidate)) continue;
    try {
      const head = readFirstBytes(candidate, 20);
      if (validateLinuxElfHeader(head, arch)) {
        return { version: ver, binaryPath: candidate };
      }
    } catch {
      // ignore unreadable candidate
    }
  }
  return null;
}

function compressBufferWithTransform(
  inputPath: string,
  createTransform: () => NodeJS.ReadWriteStream
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const rs = fs.createReadStream(inputPath, { highWaterMark: 512 * 1024 });
    const xf = createTransform();
    rs.on('error', reject);
    xf.on('error', reject);
    xf.on('data', (c: Buffer) => chunks.push(c));
    xf.on('end', () => resolve(Buffer.concat(chunks)));
    rs.pipe(xf);
  });
}

async function prepareFullTransferPayload(opts: {
  binaryPath: string;
  size: number;
  version: string;
  arch: ServerArch;
  info: HostInspection;
  onProgress?: (p: DeployProgress) => void;
}): Promise<TransferPlan> {
  const canZstd =
    Boolean(opts.info.zstdAvailable) &&
    typeof (zlib as { createZstdCompress?: unknown }).createZstdCompress === 'function';
  if (canZstd) {
    opts.onProgress?.({
      stage: 'uploading',
      bytes: 0,
      totalBytes: opts.size,
      percent: 0,
      speedBps: 0,
      message: `正在使用 zstd 压缩 ${opts.version} (${opts.arch})...`,
    });
    const zstdFn = (
      zlib as unknown as {
        createZstdCompress: (o: { params?: Record<number, number>; chunkSize?: number }) => NodeJS.ReadWriteStream;
        constants: { ZSTD_c_compressionLevel: number };
      }
    ).createZstdCompress;
    const zstdLevelKey = (zlib as unknown as { constants: { ZSTD_c_compressionLevel: number } }).constants
      .ZSTD_c_compressionLevel;
    const payload = await compressBufferWithTransform(opts.binaryPath, () =>
      zstdFn({ params: { [zstdLevelKey]: 6 }, chunkSize: 512 * 1024 })
    );
    return { mode: 'zstd', payload, wireBytes: payload.length };
  }

  if (opts.info.gzipAvailable) {
    opts.onProgress?.({
      stage: 'uploading',
      bytes: 0,
      totalBytes: opts.size,
      percent: 0,
      speedBps: 0,
      message: `正在使用 gzip 压缩 ${opts.version} (${opts.arch})...`,
    });
    const payload = await compressBufferWithTransform(opts.binaryPath, () =>
      zlib.createGzip({ level: 6, chunkSize: 512 * 1024 })
    );
    return { mode: 'gzip', payload, wireBytes: payload.length };
  }

  return { mode: 'raw', payload: null, wireBytes: opts.size };
}

async function prepareTransferPayload(opts: {
  dataDir: string;
  binaryPath: string;
  size: number;
  version: string;
  arch: ServerArch;
  info: HostInspection;
  onProgress?: (p: DeployProgress) => void;
}): Promise<TransferPlan> {
  if (opts.info.python3Available && opts.info.gzipAvailable) {
    const base = findLocalDeltaBase(opts.dataDir, opts.version, opts.arch, opts.info.installedVersions);
    if (base) {
      opts.onProgress?.({
        stage: 'uploading',
        bytes: 0,
        totalBytes: opts.size,
        percent: 0,
        speedBps: 0,
        message: `正在计算增量差分 (${base.version} → ${opts.version})...`,
      });
      try {
        const oldBuf = fs.readFileSync(base.binaryPath);
        const newBuf = fs.readFileSync(opts.binaryPath);
        const delta = createBinaryDelta(oldBuf, newBuf);
        if (delta.patchGz.length < Math.floor(opts.size * 0.32)) {
          return {
            mode: 'delta',
            payload: delta.patchGz,
            wireBytes: delta.patchGz.length,
            baseVersion: base.version,
          };
        }
      } catch {
        // Fall through to full compressed transfer
      }
    }
  }

  return prepareFullTransferPayload(opts);
}

function buildInstallPipeline(opts: {
  mode: TransferMode;
  version: string;
  arch: ServerArch;
  sha256: string;
  size: number;
  sha256Available: boolean;
  baseVersion?: string;
}): string {
  const expectedMachineBytes = opts.arch === 'x64' ? '62.0' : '183.0';
  let decodeCmd = 'cat > "$TMP"';
  if (opts.mode === 'delta') {
    if (!opts.baseVersion) throw new Error('delta mode missing baseVersion');
    const baseBin = `$ROOT/bin/${opts.baseVersion}-${opts.arch}/language_server`;
    decodeCmd = `gzip -dc | python3 -c "import base64; exec(base64.b64decode('${REMOTE_PY_B64}'))" "${baseBin}" "$TMP"`;
  } else if (opts.mode === 'zstd') {
    decodeCmd = 'zstd -dc > "$TMP"';
  } else if (opts.mode === 'gzip') {
    decodeCmd = 'gzip -dc > "$TMP"';
  }

  return [
    'set -e',
    'ROOT="$HOME/.antigravity-hub-server"',
    `DIR="$ROOT/bin/${opts.version}-${opts.arch}"`,
    'BIN="$DIR/language_server"',
    'TMP="$DIR/.partial.relay.$$"',
    'mkdir -p "$DIR" "$ROOT/data"',
    'chmod 700 "$ROOT" 2>/dev/null || true',
    'trap \'rm -f "$TMP" 2>/dev/null || true; rmdir "$DIR" 2>/dev/null || true\' EXIT INT TERM',
    decodeCmd,
    'e=$(od -An -tu1 -N20 "$TMP" 2>/dev/null </dev/null)',
    'set -- $e',
    `[ "$#" -eq 20 ] && [ "$1.$2.$3.$4.$5.$6" = "127.69.76.70.2.1" ] && [ "\${19}.\${20}" = "${expectedMachineBytes}" ] || { echo "ELF_CHECK_FAILED" >&2; exit 2; }`,
    opts.sha256Available
      ? `RSHA=$(sha256sum "$TMP" | awk '{print $1}'); [ "$RSHA" = "${opts.sha256}" ] || { echo "SHA256_MISMATCH:$RSHA" >&2; exit 3; }`
      : `RSZ=$(stat -c %s "$TMP" 2>/dev/null || wc -c <"$TMP"); [ "$RSZ" = "${opts.size}" ] || { echo "SIZE_MISMATCH:$RSZ" >&2; exit 3; }`,
    'chmod 755 "$TMP"',
    'mv -f "$TMP" "$BIN"',
    'trap - EXIT INT TERM',
    'echo "DEPLOY_OK"',
  ].join('; ');
}

function runSshCommand(host: string, remoteCmd: string, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('ssh', [...SSH_BASE_ARGS, '--', host, `sh -c '${remoteCmd.replace(/'/g, "'\\''")}'`], {
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;

    const onAbort = () => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new Error('SSH 部署已取消'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdin.on('error', () => {});
    child.stdin.end();
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      reject(err);
    });
    child.once('close', (code) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      if (code === 0 && stdout.includes('DEPLOY_OK')) {
        resolve();
      } else {
        reject(new Error(`远端部署失败 (exit ${code}): ${stderr.trim() || stdout.trim()}`));
      }
    });
  });
}

async function writeBufferWithProgress(
  writable: NodeJS.WritableStream,
  buf: Buffer,
  onBytes: (n: number) => void,
  signal?: AbortSignal
): Promise<void> {
  const chunkSize = 64 * 1024;
  for (let offset = 0; offset < buf.length; offset += chunkSize) {
    if (signal?.aborted) {
      throw new Error('SSH 推送已取消');
    }
    const end = Math.min(offset + chunkSize, buf.length);
    const slice = buf.subarray(offset, end);
    const ok = writable.write(slice);
    onBytes(slice.length);
    if (!ok) {
      await new Promise<void>((resolve, reject) => {
        const onDrain = () => {
          cleanup();
          resolve();
        };
        const onErr = (err: Error) => {
          cleanup();
          reject(err);
        };
        const onAbort = () => {
          cleanup();
          reject(new Error('SSH 推送已取消'));
        };
        const cleanup = () => {
          writable.off('drain', onDrain);
          writable.off('error', onErr);
          signal?.removeEventListener('abort', onAbort);
        };
        writable.once('drain', onDrain);
        writable.once('error', onErr);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
  }
  await new Promise<void>((resolve) => writable.end(resolve));
}

async function uploadSingleAndInstall(opts: {
  host: string;
  version: string;
  arch: ServerArch;
  binaryPath: string;
  size: number;
  sha256: string;
  sha256Available: boolean;
  plan: TransferPlan;
  signal?: AbortSignal;
  onProgress?: (p: DeployProgress) => void;
}): Promise<void> {
  const remoteCmd = buildInstallPipeline({
    mode: opts.plan.mode,
    version: opts.version,
    arch: opts.arch,
    sha256: opts.sha256,
    size: opts.size,
    sha256Available: opts.sha256Available,
    baseVersion: opts.plan.baseVersion,
  });

  await new Promise<void>((resolve, reject) => {
    const child = spawn('ssh', [...SSH_BASE_ARGS, '--', opts.host, `sh -c '${remoteCmd.replace(/'/g, "'\\''")}'`], {
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    let rs: fs.ReadStream | null = null;

    const onAbort = () => {
      if (settled) return;
      settled = true;
      rs?.destroy();
      child.kill();
      reject(new Error('SSH 推送已取消'));
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    let wireSent = 0;
    let windowBytes = 0;
    let windowStart = Date.now();
    const totalWire = opts.plan.wireBytes;
    const label =
      opts.plan.mode === 'delta'
        ? `正在增量推送 ${opts.plan.baseVersion}→${opts.version} 至 ${opts.host}`
        : `正在${opts.plan.mode === 'raw' ? '' : `${opts.plan.mode} 压缩`}推送至 ${opts.host}`;

    const reportBytes = (n: number) => {
      wireSent += n;
      windowBytes += n;
      const now = Date.now();
      const elapsed = now - windowStart;
      if (elapsed >= 250 || wireSent >= totalWire) {
        const speedBps = elapsed > 0 ? Math.round((windowBytes * 1000) / elapsed) : 0;
        const percent = totalWire > 0 ? Math.min(97, Math.round((wireSent * 97) / totalWire)) : 0;
        opts.onProgress?.({
          stage: wireSent >= totalWire ? 'verifying' : 'uploading',
          bytes: wireSent,
          totalBytes: totalWire,
          percent,
          speedBps,
          message:
            wireSent >= totalWire
              ? opts.plan.mode === 'delta'
                ? '正在远端合并差分、校验 ELF 与 SHA-256...'
                : '正在远端校验 ELF 与 SHA-256 并原子替换...'
              : label,
        });
        windowBytes = 0;
        windowStart = now;
      }
    };

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.stdin.on('error', () => {});

    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      opts.signal?.removeEventListener('abort', onAbort);
      rs?.destroy();
      reject(err);
    });
    child.once('close', (code) => {
      if (settled) return;
      settled = true;
      opts.signal?.removeEventListener('abort', onAbort);
      if (code === 0 && stdout.includes('DEPLOY_OK')) {
        resolve();
      } else {
        reject(new Error(`远端部署失败 (exit ${code}): ${stderr.trim() || stdout.trim()}`));
      }
    });

    if (opts.plan.payload) {
      void writeBufferWithProgress(child.stdin, opts.plan.payload, reportBytes, opts.signal).catch((err) => {
        if (settled) return;
        settled = true;
        opts.signal?.removeEventListener('abort', onAbort);
        child.kill();
        reject(err);
      });
    } else {
      rs = fs.createReadStream(opts.binaryPath);
      rs.on('data', (chunk: Buffer | string) => {
        const len = typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length;
        reportBytes(len);
      });
      rs.on('error', (err) => {
        if (settled) return;
        settled = true;
        opts.signal?.removeEventListener('abort', onAbort);
        rs?.destroy();
        child.kill();
        reject(err);
      });
      rs.pipe(child.stdin);
    }
  });
}

async function uploadParallelAndInstall(opts: {
  host: string;
  version: string;
  arch: ServerArch;
  size: number;
  sha256: string;
  sha256Available: boolean;
  plan: TransferPlan;
  signal?: AbortSignal;
  onProgress?: (p: DeployProgress) => void;
}): Promise<void> {
  const payload = opts.plan.payload;
  if (!payload) throw new Error('Parallel upload requires buffered payload');

  const relayId = crypto.randomBytes(4).toString('hex');
  const stageRel = `.relay.${relayId}`;
  const remoteDir = `$HOME/.antigravity-hub-server/bin/${opts.version}-${opts.arch}`;
  const remoteStage = `${remoteDir}/${stageRel}`;

  const slices: Buffer[] = [];
  const partLen = Math.ceil(payload.length / PARALLEL_STREAMS);
  for (let i = 0; i < PARALLEL_STREAMS; i++) {
    const start = i * partLen;
    const end = Math.min(start + partLen, payload.length);
    if (start < end) slices.push(payload.subarray(start, end));
  }

  let totalWireSent = 0;
  let windowBytes = 0;
  let windowStart = Date.now();
  const totalWire = payload.length;
  const label =
    opts.plan.mode === 'delta'
      ? `正在增量推送 ${opts.plan.baseVersion}→${opts.version} 至 ${opts.host} (${slices.length}路并行)`
      : `正在${opts.plan.mode}压缩推送至 ${opts.host} (${slices.length}路并行)`;

  const reportBytes = (n: number) => {
    totalWireSent += n;
    windowBytes += n;
    const now = Date.now();
    const elapsed = now - windowStart;
    if (elapsed >= 250 || totalWireSent >= totalWire) {
      const speedBps = elapsed > 0 ? Math.round((windowBytes * 1000) / elapsed) : 0;
      const percent = totalWire > 0 ? Math.min(96, Math.round((totalWireSent * 96) / totalWire)) : 0;
      opts.onProgress?.({
        stage: 'uploading',
        bytes: totalWireSent,
        totalBytes: totalWire,
        percent,
        speedBps,
        message: label,
      });
      windowBytes = 0;
      windowStart = now;
    }
  };

  const cleanupRemoteStage = () => {
    try {
      const c = spawn('ssh', [...SSH_BASE_ARGS, '--', opts.host, `rm -rf "${remoteStage}" 2>/dev/null || true`], {
        windowsHide: true,
      });
      c.stdin.on('error', () => {});
      c.stdin.end();
    } catch {
      // ignore best-effort cleanup
    }
  };

  const children = new Set<ReturnType<typeof spawn>>();
  const onAbortAll = () => {
    for (const ch of children) {
      try {
        ch.kill();
      } catch {
        // ignore
      }
    }
    cleanupRemoteStage();
  };
  opts.signal?.addEventListener('abort', onAbortAll, { once: true });

  try {
    await Promise.all(
      slices.map(
        (slice, idx) =>
          new Promise<void>((resolve, reject) => {
            const cmd = `mkdir -p "${remoteStage}" && cat > "${remoteStage}/p${idx}"`;
            const child = spawn('ssh', [...SSH_BASE_ARGS, '--', opts.host, `sh -c '${cmd.replace(/'/g, "'\\''")}'`], {
              windowsHide: true,
            });
            children.add(child);
            let stderr = '';
            let settled = false;
            child.stderr.setEncoding('utf8');
            child.stderr.on('data', (d) => (stderr += d));
            child.stdin.on('error', () => {});
            child.once('error', (err) => {
              children.delete(child);
              if (settled) return;
              settled = true;
              reject(err);
            });
            child.once('close', (code) => {
              children.delete(child);
              if (settled) return;
              settled = true;
              if (code === 0) resolve();
              else reject(new Error(`并行分片 #${idx} 上传失败 (exit ${code}): ${stderr.trim()}`));
            });
            void writeBufferWithProgress(child.stdin, slice, reportBytes, opts.signal).catch((err) => {
              if (settled) return;
              settled = true;
              child.kill();
              reject(err);
            });
          })
      )
    );

    opts.onProgress?.({
      stage: 'verifying',
      bytes: totalWire,
      totalBytes: totalWire,
      percent: 97,
      speedBps: 0,
      message:
        opts.plan.mode === 'delta'
          ? '正在远端合并差分、校验 ELF 与 SHA-256...'
          : '正在远端解压、校验 ELF 与 SHA-256 并原子替换...',
    });

    const catParts = slices.map((_, i) => `"$STAGE/p${i}"`).join(' ');
    const expectedMachineBytes = opts.arch === 'x64' ? '62.0' : '183.0';
    let decodeExpr = `cat ${catParts} > "$TMP"`;
    if (opts.plan.mode === 'delta') {
      const baseBin = `$ROOT/bin/${opts.plan.baseVersion}-${opts.arch}/language_server`;
      decodeExpr = `cat ${catParts} | gzip -dc | python3 -c "import base64; exec(base64.b64decode('${REMOTE_PY_B64}'))" "${baseBin}" "$TMP"`;
    } else if (opts.plan.mode === 'zstd') {
      decodeExpr = `cat ${catParts} | zstd -dc > "$TMP"`;
    } else if (opts.plan.mode === 'gzip') {
      decodeExpr = `cat ${catParts} | gzip -dc > "$TMP"`;
    }

    const assembleCmd = [
      'set -e',
      'ROOT="$HOME/.antigravity-hub-server"',
      `DIR="$ROOT/bin/${opts.version}-${opts.arch}"`,
      'BIN="$DIR/language_server"',
      'TMP="$DIR/.partial.relay.$$"',
      `STAGE="$DIR/${stageRel}"`,
      'chmod 700 "$ROOT" 2>/dev/null || true',
      'trap \'rm -f "$TMP" 2>/dev/null || true; rm -rf "$STAGE" 2>/dev/null || true; rmdir "$DIR" 2>/dev/null || true\' EXIT INT TERM',
      decodeExpr,
      'e=$(od -An -tu1 -N20 "$TMP" 2>/dev/null </dev/null)',
      'set -- $e',
      `[ "$#" -eq 20 ] && [ "$1.$2.$3.$4.$5.$6" = "127.69.76.70.2.1" ] && [ "\${19}.\${20}" = "${expectedMachineBytes}" ] || { echo "ELF_CHECK_FAILED" >&2; exit 2; }`,
      opts.sha256Available
        ? `RSHA=$(sha256sum "$TMP" | awk '{print $1}'); [ "$RSHA" = "${opts.sha256}" ] || { echo "SHA256_MISMATCH:$RSHA" >&2; exit 3; }`
        : `RSZ=$(stat -c %s "$TMP" 2>/dev/null || wc -c <"$TMP"); [ "$RSZ" = "${opts.size}" ] || { echo "SIZE_MISMATCH:$RSZ" >&2; exit 3; }`,
      'chmod 755 "$TMP"',
      'mv -f "$TMP" "$BIN"',
      'rm -rf "$STAGE"',
      'trap - EXIT INT TERM',
      'echo "DEPLOY_OK"',
    ].join('; ');

    await runSshCommand(opts.host, assembleCmd, opts.signal);
  } catch (err) {
    cleanupRemoteStage();
    throw err;
  } finally {
    opts.signal?.removeEventListener('abort', onAbortAll);
  }
}

export async function deployServerToHost(opts: {
  host: string;
  dataDir: string;
  version: string;
  arch?: ServerArch;
  channel?: ReleaseChannel;
  proxyUrl?: string | null;
  customUrl?: string;
  forceDownload?: boolean;
  forceUpload?: boolean;
  keepVersions?: number;
  maxAgeDays?: number;
  stateStore?: StateStore;
  signal?: AbortSignal;
  onProgress?: (p: DeployProgress) => void;
}): Promise<DeployResult> {
  const startedAt = Date.now();
  validateHost(opts.host);
  validateSafeName(opts.version, 'version');

  opts.onProgress?.({
    stage: 'checking_remote',
    bytes: 0,
    totalBytes: 0,
    percent: 0,
    speedBps: 0,
    message: `正在探测远程主机 ${opts.host}...`,
  });

  const info = await inspectHost(opts.host, opts.version, opts.signal);
  if (!info.reachable) {
    throw new Error(`SSH 无法连接 ${opts.host}: ${info.error || '未知错误'}`);
  }
  if (info.os !== 'Linux') {
    throw new Error(`远程主机 ${opts.host} 系统为 ${info.os}（需要 Linux）`);
  }
  const arch = opts.arch ?? info.arch;
  if (!arch) {
    throw new Error(`不支持的远程 CPU 架构: ${info.rawArch}（仅支持 x64 / arm64）`);
  }
  if (info.longBit === '32') {
    throw new Error(`远程主机 ${opts.host} 为 32 位用户态，不受支持`);
  }
  if (info.lockPresent) {
    throw new Error(`远程主机 ${opts.host} 上存在活跃安装锁 ~/.antigravity-hub-server/install.lock.d，请稍后重试`);
  }

  const cached = await downloadServerBinary({
    dataDir: opts.dataDir,
    version: opts.version,
    arch,
    channel: opts.channel,
    proxyUrl: opts.proxyUrl,
    customUrl: opts.customUrl,
    force: opts.forceDownload,
    keepVersions: opts.keepVersions,
    maxAgeDays: opts.maxAgeDays,
    signal: opts.signal,
    onProgress: (p) => opts.onProgress?.(p),
  });

  const remotePath = `${info.homeDir || '$HOME'}/.antigravity-hub-server/bin/${opts.version}-${arch}/language_server`;

  const alreadyMatches =
    !opts.forceUpload &&
    info.targetInstalled &&
    ((info.targetSha256 && info.targetSha256 === cached.sha256) ||
      (!info.targetSha256 && info.targetSize === cached.size));

  if (alreadyMatches) {
    opts.stateStore?.updateHost(opts.host, {
      lastDeployedVersion: opts.version,
      lastDeployedArch: arch,
      lastDeployedAt: new Date().toISOString(),
    });
    opts.stateStore?.addLog('info', `主机 ${opts.host} 已有相同校验的 ${opts.version} (${arch})，跳过重复推送`, opts.host);
    return {
      host: opts.host,
      version: opts.version,
      arch,
      status: 'already_up_to_date',
      remotePath,
      size: cached.size,
      sha256: cached.sha256,
      cacheHit: cached.cacheHit,
      compressedTransfer: false,
      durationMs: Date.now() - startedAt,
    };
  }

  let plan = await prepareTransferPayload({
    dataDir: opts.dataDir,
    binaryPath: cached.binaryPath,
    size: cached.size,
    version: opts.version,
    arch,
    info,
    onProgress: opts.onProgress,
  });

  let usedStreams = 1;

  const executePlan = async (activePlan: TransferPlan): Promise<void> => {
    if (activePlan.payload && activePlan.payload.length >= PARALLEL_THRESHOLD_BYTES) {
      usedStreams = PARALLEL_STREAMS;
      try {
        await uploadParallelAndInstall({
          host: opts.host,
          version: opts.version,
          arch,
          size: cached.size,
          sha256: cached.sha256,
          sha256Available: info.sha256Available,
          plan: activePlan,
          signal: opts.signal,
          onProgress: opts.onProgress,
        });
        return;
      } catch (err) {
        if (opts.signal?.aborted) throw err;
        opts.stateStore?.addLog('warn', `并行推送回退为单路流式传输: ${formatError(err)}`, opts.host);
      }
    }

    usedStreams = 1;
    await uploadSingleAndInstall({
      host: opts.host,
      version: opts.version,
      arch,
      binaryPath: cached.binaryPath,
      size: cached.size,
      sha256: cached.sha256,
      sha256Available: info.sha256Available,
      plan: activePlan,
      signal: opts.signal,
      onProgress: opts.onProgress,
    });
  };

  try {
    await executePlan(plan);
  } catch (err) {
    if (opts.signal?.aborted || plan.mode !== 'delta') {
      throw err;
    }
    opts.stateStore?.addLog('warn', `增量差分安装失败，自动回退为全量压缩推送: ${formatError(err)}`, opts.host);
    plan = await prepareFullTransferPayload({
      binaryPath: cached.binaryPath,
      size: cached.size,
      version: opts.version,
      arch,
      info,
      onProgress: opts.onProgress,
    });
    await executePlan(plan);
  }

  const durationMs = Date.now() - startedAt;
  const wireMb = (plan.wireBytes / 1048576).toFixed(1);
  const durSec = (durationMs / 1000).toFixed(1);

  opts.stateStore?.updateHost(opts.host, {
    lastDeployedVersion: opts.version,
    lastDeployedArch: arch,
    lastDeployedAt: new Date().toISOString(),
  });
  opts.stateStore?.addLog(
    'info',
    plan.mode === 'delta'
      ? `已部署 ${opts.version} (${arch}) 至 ${opts.host}（增量差分 ${plan.baseVersion}→${opts.version}，传输 ${wireMb} MB / ${usedStreams}路，耗时 ${durSec}s，SHA256=${cached.sha256.slice(0, 12)}）`
      : `已部署 ${opts.version} (${arch}) 至 ${opts.host}（${plan.mode}，传输 ${wireMb} MB / ${usedStreams}路，耗时 ${durSec}s，SHA256=${cached.sha256.slice(0, 12)}）`,
    opts.host
  );

  opts.onProgress?.({
    stage: 'done',
    bytes: plan.wireBytes,
    totalBytes: plan.wireBytes,
    percent: 100,
    speedBps: 0,
    message: '部署完成',
  });

  return {
    host: opts.host,
    version: opts.version,
    arch,
    status: 'deployed',
    remotePath,
    size: cached.size,
    sha256: cached.sha256,
    cacheHit: cached.cacheHit,
    compressedTransfer: plan.mode !== 'raw',
    transferMode: plan.mode,
    wireBytes: plan.wireBytes,
    parallelStreams: usedStreams,
    baseVersion: plan.baseVersion,
    durationMs,
  };
}
