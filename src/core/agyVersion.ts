import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export interface LocalAgyInfo {
  found: boolean;
  version: string | null;
  channel: 'stable' | 'insiders';
  asarPath: string | null;
  source: 'env_version' | 'asar' | 'not_found';
}

interface AsarNode {
  size?: number;
  offset?: string | number;
  files?: Record<string, AsarNode>;
}

/**
 * Read a single UTF-8 file from an Electron ASAR archive without loading the entire archive.
 */
export function readAsarFile(asarPath: string, relPath: string): string | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(asarPath, 'r');
    const pre = Buffer.alloc(16);
    if (fs.readSync(fd, pre, 0, 16, 0) < 16) {
      return null;
    }
    const headerLen = pre.readUInt32LE(12);
    if (headerLen <= 0 || headerLen > 16 * 1024 * 1024) {
      return null;
    }
    const headerBuf = Buffer.alloc(headerLen);
    if (fs.readSync(fd, headerBuf, 0, headerLen, 16) < headerLen) {
      return null;
    }
    const header = JSON.parse(headerBuf.toString('utf8')) as AsarNode;
    let cur: AsarNode | undefined = header;
    for (const seg of relPath.split('/').filter(Boolean)) {
      cur = cur?.files?.[seg];
      if (!cur) return null;
    }
    if (
      typeof cur.size !== 'number' ||
      !Number.isFinite(cur.size) ||
      cur.size < 0 ||
      cur.size > 4 * 1024 * 1024 ||
      cur.offset == null
    ) {
      return null;
    }
    const rawEnd = 16 + headerLen;
    const alignedBase = rawEnd + ((4 - (rawEnd % 4)) % 4);
    const fileOffset = alignedBase + Number(cur.offset);
    if (!Number.isFinite(fileOffset) || fileOffset < alignedBase) {
      return null;
    }
    const out = Buffer.alloc(cur.size);
    let readTotal = 0;
    while (readTotal < cur.size) {
      const n = fs.readSync(fd, out, readTotal, cur.size - readTotal, fileOffset + readTotal);
      if (n <= 0) break;
      readTotal += n;
    }
    return out.subarray(0, readTotal).toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

export function candidateAsarPaths(): string[] {
  const paths: string[] = [];
  if (process.env.ANTIGRAVITY_ASAR_PATH) {
    paths.push(process.env.ANTIGRAVITY_ASAR_PATH);
  }
  const home = os.homedir();
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    paths.push(
      path.join(localAppData, 'Programs', 'Antigravity', 'resources', 'app.asar'),
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Antigravity', 'resources', 'app.asar')
    );
  } else if (process.platform === 'darwin') {
    paths.push(
      '/Applications/Antigravity.app/Contents/Resources/app.asar',
      path.join(home, 'Applications', 'Antigravity.app', 'Contents', 'Resources', 'app.asar')
    );
  } else {
    paths.push(
      '/opt/Antigravity/resources/app.asar',
      '/usr/share/antigravity/resources/app.asar',
      '/usr/lib/antigravity/resources/app.asar',
      path.join(home, '.local', 'share', 'Antigravity', 'resources', 'app.asar')
    );
  }
  return paths;
}

const AGY_CACHE_TTL_MS = 30_000;
let cachedDefaultAgy: {
  value: LocalAgyInfo;
  asarPath: string | null;
  mtimeMs: number;
  envVer: string;
  envAsar: string;
  checkedAt: number;
} | null = null;

export function detectLocalAgy(overrideAsarPath?: string): LocalAgyInfo {
  const envVer = process.env.ANTIGRAVITY_SSH_LS_VERSION?.trim() ?? '';
  const envAsar = process.env.ANTIGRAVITY_ASAR_PATH?.trim() ?? '';

  if (!overrideAsarPath && cachedDefaultAgy && Date.now() - cachedDefaultAgy.checkedAt < AGY_CACHE_TTL_MS) {
    if (cachedDefaultAgy.envVer === envVer && cachedDefaultAgy.envAsar === envAsar) {
      if (!cachedDefaultAgy.asarPath) {
        return cachedDefaultAgy.value;
      }
      try {
        const st = fs.statSync(cachedDefaultAgy.asarPath);
        if (st.mtimeMs === cachedDefaultAgy.mtimeMs) {
          return cachedDefaultAgy.value;
        }
      } catch {
        // fall through to refresh
      }
    }
  }

  const candidates = overrideAsarPath ? [overrideAsarPath] : candidateAsarPaths();
  let result: LocalAgyInfo | null = null;
  let matchedMtimeMs = 0;

  for (const asarPath of candidates) {
    if (!asarPath || !fs.existsSync(asarPath)) continue;
    try {
      const pkgText = readAsarFile(asarPath, 'package.json');
      if (!pkgText) continue;
      const pkg = JSON.parse(pkgText) as { version?: string };
      let channel: 'stable' | 'insiders' = 'stable';
      const updateYmlPath = path.join(path.dirname(asarPath), 'app-update.yml');
      if (fs.existsSync(updateYmlPath)) {
        const yml = fs.readFileSync(updateYmlPath, 'utf8');
        if (/insiders/i.test(yml)) {
          channel = 'insiders';
        }
      }
      const version = envVer || pkg.version?.trim() || null;
      if (version) {
        matchedMtimeMs = fs.statSync(asarPath).mtimeMs;
        result = {
          found: true,
          version,
          channel,
          asarPath,
          source: envVer ? 'env_version' : 'asar',
        };
        break;
      }
    } catch {
      // Try next candidate
    }
  }

  if (!result) {
    result = envVer
      ? {
          found: true,
          version: envVer,
          channel: 'stable',
          asarPath: null,
          source: 'env_version',
        }
      : {
          found: false,
          version: null,
          channel: 'stable',
          asarPath: null,
          source: 'not_found',
        };
  }

  if (!overrideAsarPath) {
    cachedDefaultAgy = {
      value: result,
      asarPath: result.asarPath,
      mtimeMs: matchedMtimeMs,
      envVer,
      envAsar,
      checkedAt: Date.now(),
    };
  }

  return result;
}

function parseReleaseParts(version: string): bigint[] | null {
  if (!/^\d{1,32}(?:\.\d{1,32}){0,7}$/.test(version)) {
    return null;
  }
  const parts = version.split('.').map((p) => BigInt(p));
  return parts.some((p) => p !== 0n) ? parts : null;
}

export function compareSemver(a: string, b: string): number {
  const pa = parseReleaseParts(a);
  const pb = parseReleaseParts(b);
  if (!pa || !pb) return a.localeCompare(b);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const diff = (pa[i] ?? 0n) - (pb[i] ?? 0n);
    if (diff > 0n) return 1;
    if (diff < 0n) return -1;
  }
  return 0;
}
