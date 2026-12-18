import { spawn } from 'node:child_process';
import { compareSemver } from './agyVersion.js';
import type { ServerArch } from './artifacts.js';
import { formatError } from './errors.js';

export interface SshExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export interface HostInspection {
  host: string;
  reachable: boolean;
  error?: string;
  os: string;
  rawArch: string;
  arch: ServerArch | null;
  longBit: string;
  glibc: string;
  gzipAvailable: boolean;
  zstdAvailable?: boolean;
  python3Available?: boolean;
  sha256Available: boolean;
  diskAvailKb: number | null;
  homeDir: string;
  installedVersions: string[];
  runningLs: Array<{ pid: number; version: string }>;
  lockPresent: boolean;
  pamUserReadenv: boolean;
  pamManaged: boolean;
  currentHttpProxy: string;
  currentHttpsProxy: string;
  targetInstalled: boolean;
  targetSha256?: string;
  targetSize?: number;
}

export function validateSafeName(val: string, label: string): void {
  if (!/^[A-Za-z0-9._-]+$/.test(val)) {
    throw new Error(`Invalid ${label}: ${val}`);
  }
}

export function validateHost(host: string): void {
  const trimmed = host.trim();
  if (
    !trimmed ||
    trimmed.startsWith('-') ||
    /[\s\u0000-\u001f\u007f]/.test(trimmed)
  ) {
    throw new Error(`Invalid SSH host: ${JSON.stringify(host)}`);
  }
}

export function runSshScript(
  host: string,
  script: string,
  opts: { timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<SshExecResult> {
  validateHost(host);
  return new Promise((resolve, reject) => {
    const child = spawn(
      'ssh',
      [
        '-T',
        '-o',
        'BatchMode=yes',
        '-o',
        'ConnectTimeout=10',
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
        host,
        "tr -d '\\r' | sh -s",
      ],
      { windowsHide: true }
    );

    let stdout = '';
    let stderr = '';
    let settled = false;
    const timeoutMs = opts.timeoutMs ?? 25_000;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new Error(`SSH command timed out after ${timeoutMs}ms on ${host}`));
    }, timeoutMs);

    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      reject(new Error('SSH command cancelled'));
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));

    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      reject(err);
    });

    child.once('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      resolve({ exitCode: code, stdout, stderr });
    });

    const normalized = script.replace(/\r\n/g, '\n');
    child.stdin.on('error', () => {
      // Prevent unhandled EPIPE if ssh exits immediately
    });
    child.stdin.write(normalized);
    child.stdin.end();
  });
}

export async function inspectHost(
  host: string,
  targetVersion?: string,
  signal?: AbortSignal
): Promise<HostInspection> {
  if (targetVersion) validateSafeName(targetVersion, 'targetVersion');

  const script = `
OS=$(uname -s 2>/dev/null || echo unknown)
RAW_ARCH=$(uname -m 2>/dev/null || echo unknown)
ARCH=""
case "$RAW_ARCH" in
  x86_64|amd64) ARCH=x64 ;;
  aarch64|arm64) ARCH=arm64 ;;
esac
LONG_BIT=$(getconf LONG_BIT 2>/dev/null || echo "")
GLIBC=$(getconf GNU_LIBC_VERSION 2>/dev/null || ldd --version 2>&1 | head -n 1 || echo "")
GZIP_OK=0; command -v gzip >/dev/null 2>&1 && GZIP_OK=1
ZSTD_OK=0; command -v zstd >/dev/null 2>&1 && ZSTD_OK=1
PY3_OK=0; command -v python3 >/dev/null 2>&1 && PY3_OK=1
SHA_OK=0; command -v sha256sum >/dev/null 2>&1 && SHA_OK=1
DISK_KB=$(df -Pk "$HOME" 2>/dev/null | awk 'NR==2{print $4}')
ROOT="$HOME/.antigravity-hub-server"
LOCK=0; [ -d "$ROOT/install.lock.d" ] && LOCK=1
PAM_READ=0
grep -qE "pam_env\\.so.*user_readenv=1" /etc/pam.d/sshd 2>/dev/null && PAM_READ=1
PAM_MANAGED=0
grep -q ">>> agy-ssh-relay >>>" "$HOME/.pam_environment" 2>/dev/null && PAM_MANAGED=1

elf_ok() {
  [ -f "$1" ] || return 1
  e=$(od -An -tu1 -N20 "$1" 2>/dev/null </dev/null) || return 1
  set -- $e
  [ "$#" -eq 20 ] && [ "$1.$2.$3.$4.$5.$6" = "127.69.76.70.2.1" ] || return 1
  case "$ARCH" in
    x64) [ "\${19}.\${20}" = "62.0" ] ;;
    arm64) [ "\${19}.\${20}" = "183.0" ] ;;
    *) return 1 ;;
  esac
}

INSTALLED=""
if [ -d "$ROOT/bin" ] && [ -n "$ARCH" ]; then
  for d in "$ROOT/bin"/*-"$ARCH"; do
    [ -d "$d" ] || continue
    b="$d/language_server"
    if elf_ok "$b"; then
      v=$(basename "$d")
      v=\${v%-"$ARCH"}
      INSTALLED="\${INSTALLED:+$INSTALLED,}$v"
    fi
  done
fi

RUNNING=$(ps -eo pid=,args= 2>/dev/null | awk '/\\.antigravity-hub-server\\/bin\\/.*\\/language_server/{print $1 ":" $2}' | tr '\\n' ';')

TARGET_VER="${targetVersion ?? ''}"
TARGET_OK=0
TARGET_SHA=""
TARGET_SZ=""
if [ -n "$TARGET_VER" ] && [ -n "$ARCH" ]; then
  TB="$ROOT/bin/$TARGET_VER-$ARCH/language_server"
  if elf_ok "$TB"; then
    TARGET_OK=1
    TARGET_SZ=$(stat -c %s "$TB" 2>/dev/null || wc -c <"$TB" 2>/dev/null || echo "")
    if [ "$SHA_OK" = 1 ]; then
      TARGET_SHA=$(sha256sum "$TB" 2>/dev/null | awk '{print $1}')
    fi
  fi
fi

echo "OS=$OS"
echo "RAW_ARCH=$RAW_ARCH"
echo "ARCH=$ARCH"
echo "LONG_BIT=$LONG_BIT"
echo "GLIBC=$GLIBC"
echo "GZIP_OK=$GZIP_OK"
echo "ZSTD_OK=$ZSTD_OK"
echo "PY3_OK=$PY3_OK"
echo "SHA_OK=$SHA_OK"
echo "DISK_KB=$DISK_KB"
echo "HOME_DIR=$HOME"
echo "INSTALLED=$INSTALLED"
echo "RUNNING=$RUNNING"
echo "LOCK=$LOCK"
echo "PAM_READ=$PAM_READ"
echo "PAM_MANAGED=$PAM_MANAGED"
echo "ENV_HTTP_PROXY=\${HTTP_PROXY:-}"
echo "ENV_HTTPS_PROXY=\${HTTPS_PROXY:-}"
echo "TARGET_OK=$TARGET_OK"
echo "TARGET_SHA=$TARGET_SHA"
echo "TARGET_SZ=$TARGET_SZ"
`;

  try {
    validateHost(host);
    const res = await runSshScript(host, script, { timeoutMs: 20_000, signal });
    if (res.exitCode !== 0 && !res.stdout.includes('OS=')) {
      return {
        host,
        reachable: false,
        error: res.stderr.trim() || `SSH exited with code ${res.exitCode}`,
        os: '',
        rawArch: '',
        arch: null,
        longBit: '',
        glibc: '',
        gzipAvailable: false,
        sha256Available: false,
        diskAvailKb: null,
        homeDir: '',
        installedVersions: [],
        runningLs: [],
        lockPresent: false,
        pamUserReadenv: false,
        pamManaged: false,
        currentHttpProxy: '',
        currentHttpsProxy: '',
        targetInstalled: false,
      };
    }

    const kv = new Map<string, string>();
    for (const line of res.stdout.split(/\r?\n/)) {
      const idx = line.indexOf('=');
      if (idx > 0) {
        kv.set(line.slice(0, idx), line.slice(idx + 1));
      }
    }

    const archRaw = kv.get('ARCH') ?? '';
    const arch: ServerArch | null = archRaw === 'x64' || archRaw === 'arm64' ? archRaw : null;
    const installedStr = kv.get('INSTALLED') ?? '';
    const installedVersions = installedStr
      ? installedStr
          .split(',')
          .filter(Boolean)
          .sort((a, b) => compareSemver(b, a))
      : [];
    const runningStr = kv.get('RUNNING') ?? '';
    const runningLs: Array<{ pid: number; version: string }> = [];
    for (const item of runningStr.split(';').filter(Boolean)) {
      const [pidStr, binPath] = item.split(':');
      const pid = Number.parseInt(pidStr, 10);
      const m = binPath?.match(/\/bin\/([^/]+)-(?:x64|arm64)\/language_server/);
      if (Number.isFinite(pid) && m?.[1]) {
        runningLs.push({ pid, version: m[1] });
      }
    }
    const diskNum = Number.parseInt(kv.get('DISK_KB') ?? '', 10);
    const szNum = Number.parseInt(kv.get('TARGET_SZ') ?? '', 10);

    return {
      host,
      reachable: true,
      os: kv.get('OS') ?? '',
      rawArch: kv.get('RAW_ARCH') ?? '',
      arch,
      longBit: kv.get('LONG_BIT') ?? '',
      glibc: kv.get('GLIBC') ?? '',
      gzipAvailable: kv.get('GZIP_OK') === '1',
      zstdAvailable: kv.get('ZSTD_OK') === '1',
      python3Available: kv.get('PY3_OK') === '1',
      sha256Available: kv.get('SHA_OK') === '1',
      diskAvailKb: Number.isFinite(diskNum) ? diskNum : null,
      homeDir: kv.get('HOME_DIR') ?? '',
      installedVersions,
      runningLs,
      lockPresent: kv.get('LOCK') === '1',
      pamUserReadenv: kv.get('PAM_READ') === '1',
      pamManaged: kv.get('PAM_MANAGED') === '1',
      currentHttpProxy: kv.get('ENV_HTTP_PROXY') ?? '',
      currentHttpsProxy: kv.get('ENV_HTTPS_PROXY') ?? '',
      targetInstalled: kv.get('TARGET_OK') === '1',
      targetSha256: kv.get('TARGET_SHA') || undefined,
      targetSize: Number.isFinite(szNum) ? szNum : undefined,
    };
  } catch (err) {
    return {
      host,
      reachable: false,
      error: formatError(err),
      os: '',
      rawArch: '',
      arch: null,
      longBit: '',
      glibc: '',
      gzipAvailable: false,
      zstdAvailable: false,
      python3Available: false,
      sha256Available: false,
      diskAvailKb: null,
      homeDir: '',
      installedVersions: [],
      runningLs: [],
      lockPresent: false,
      pamUserReadenv: false,
      pamManaged: false,
      currentHttpProxy: '',
      currentHttpsProxy: '',
      targetInstalled: false,
    };
  }
}
