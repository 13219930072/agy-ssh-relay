import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as zlib from 'node:zlib';
import type { ReleaseChannel, ServerArch } from './artifacts.js';
import { downloadServerBinary } from './downloader.js';
import { inspectHost, validateHost, validateSafeName } from './sshExec.js';
import type { StateStore } from './stateStore.js';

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
  durationMs: number;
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

  const useGzip = info.gzipAvailable;
  const expectedMachineBytes = arch === 'x64' ? '62.0' : '183.0';
  const remoteCmd = [
    'set -e',
    `ROOT="$HOME/.antigravity-hub-server"`,
    `DIR="$ROOT/bin/${opts.version}-${arch}"`,
    `BIN="$DIR/language_server"`,
    `TMP="$DIR/.partial.relay.$$"`,
    'mkdir -p "$DIR" "$ROOT/data"',
    'chmod 700 "$ROOT" 2>/dev/null || true',
    'trap \'rm -f "$TMP" 2>/dev/null || true; rmdir "$DIR" 2>/dev/null || true\' EXIT INT TERM',
    useGzip ? 'gzip -dc > "$TMP"' : 'cat > "$TMP"',
    'e=$(od -An -tu1 -N20 "$TMP" 2>/dev/null </dev/null)',
    'set -- $e',
    `[ "$#" -eq 20 ] && [ "$1.$2.$3.$4.$5.$6" = "127.69.76.70.2.1" ] && [ "\${19}.\${20}" = "${expectedMachineBytes}" ] || { echo "ELF_CHECK_FAILED" >&2; exit 2; }`,
    info.sha256Available
      ? `RSHA=$(sha256sum "$TMP" | awk '{print $1}'); [ "$RSHA" = "${cached.sha256}" ] || { echo "SHA256_MISMATCH:$RSHA" >&2; exit 3; }`
      : `RSZ=$(stat -c %s "$TMP" 2>/dev/null || wc -c <"$TMP"); [ "$RSZ" = "${cached.size}" ] || { echo "SIZE_MISMATCH:$RSZ" >&2; exit 3; }`,
    'chmod 755 "$TMP"',
    'mv -f "$TMP" "$BIN"',
    'trap - EXIT INT TERM',
    'echo "DEPLOY_OK"',
  ].join('; ');

  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      'ssh',
      [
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
        'ForwardAgent=no',
        '-o',
        'ForwardX11=no',
        '-o',
        'RemoteCommand=none',
        '-o',
        'RequestTTY=no',
        '--',
        opts.host,
        `sh -c '${remoteCmd.replace(/'/g, "'\\''")}'`,
      ],
      { windowsHide: true }
    );

    let stdout = '';
    let stderr = '';
    let settled = false;

    const cleanupStreams = (rs: fs.ReadStream, gz?: zlib.Gzip) => {
      rs.destroy();
      gz?.destroy();
    };

    const rs = fs.createReadStream(cached.binaryPath);
    const gz = useGzip ? zlib.createGzip({ level: 6 }) : undefined;

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanupStreams(rs, gz);
      child.kill();
      reject(new Error('SSH 推送已取消'));
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    let rawSent = 0;
    let windowBytes = 0;
    let windowStart = Date.now();

    rs.on('data', (chunk: Buffer | string) => {
      const len = typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length;
      rawSent += len;
      windowBytes += len;
      const now = Date.now();
      const elapsed = now - windowStart;
      if (elapsed >= 250 || rawSent >= cached.size) {
        const speedBps = elapsed > 0 ? Math.round((windowBytes * 1000) / elapsed) : 0;
        const percent = cached.size > 0 ? Math.min(99, Math.round((rawSent * 100) / cached.size)) : 0;
        opts.onProgress?.({
          stage: rawSent >= cached.size ? 'verifying' : 'uploading',
          bytes: rawSent,
          totalBytes: cached.size,
          percent,
          speedBps,
          message:
            rawSent >= cached.size
              ? '正在远端校验 ELF 与 SHA-256 并原子替换...'
              : `正在${useGzip ? '压缩' : ''}推送至 ${opts.host}`,
        });
        windowBytes = 0;
        windowStart = now;
      }
    });

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));

    child.stdin.on('error', () => {
      // Handled by child close
    });
    rs.on('error', (err) => {
      if (settled) return;
      settled = true;
      opts.signal?.removeEventListener('abort', onAbort);
      cleanupStreams(rs, gz);
      child.kill();
      reject(err);
    });
    gz?.on('error', (err) => {
      if (settled) return;
      settled = true;
      opts.signal?.removeEventListener('abort', onAbort);
      cleanupStreams(rs, gz);
      child.kill();
      reject(err);
    });
    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      opts.signal?.removeEventListener('abort', onAbort);
      cleanupStreams(rs, gz);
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

    if (gz) {
      rs.pipe(gz).pipe(child.stdin);
    } else {
      rs.pipe(child.stdin);
    }
  });

  opts.stateStore?.updateHost(opts.host, {
    lastDeployedVersion: opts.version,
    lastDeployedArch: arch,
    lastDeployedAt: new Date().toISOString(),
  });
  opts.stateStore?.addLog(
    'info',
    `已部署 ${opts.version} (${arch}) 至 ${opts.host}（${useGzip ? 'gzip' : 'raw'}，SHA256=${cached.sha256.slice(0, 12)}）`,
    opts.host
  );

  opts.onProgress?.({
    stage: 'done',
    bytes: cached.size,
    totalBytes: cached.size,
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
    compressedTransfer: useGzip,
    durationMs: Date.now() - startedAt,
  };
}
