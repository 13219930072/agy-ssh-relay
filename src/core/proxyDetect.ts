import { execFile } from 'node:child_process';
import * as net from 'node:net';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface DetectedProxy {
  url: string | null;
  source: 'manual' | 'manual_direct' | 'env' | 'windows_registry' | 'local_probe' | 'direct';
}

export function normalizeProxyUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^socks5?:\/\//i.test(trimmed)) return trimmed;
  return `http://${trimmed}`;
}

async function isTcpPortOpen(host: string, port: number, timeoutMs = 300): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
    sock.connect(port, host);
  });
}

async function readWindowsInternetProxy(): Promise<string | null> {
  if (process.platform !== 'win32') return null;
  try {
    const { stdout } = await execFileAsync(
      'reg',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { windowsHide: true, timeout: 2000 }
    );
    const enabled = /ProxyEnable\s+REG_DWORD\s+0x1/i.test(stdout);
    if (!enabled) return null;
    const m = stdout.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i);
    if (!m?.[1]) return null;
    let server = m[1].trim();
    if (server.includes('=')) {
      const parts = server.split(';');
      const httpsPart = parts.find((p) => p.toLowerCase().startsWith('https='));
      const httpPart = parts.find((p) => p.toLowerCase().startsWith('http='));
      const picked = httpsPart || httpPart;
      if (!picked) return null;
      server = picked.split('=').slice(1).join('=').trim();
    }
    return normalizeProxyUrl(server);
  } catch {
    return null;
  }
}

export async function detectLocalProxy(configuredProxy?: string): Promise<DetectedProxy> {
  const cfg = configuredProxy?.trim();
  if (cfg && cfg !== 'auto') {
    if (cfg === 'direct' || cfg === 'none') {
      return { url: null, source: 'manual_direct' };
    }
    return { url: normalizeProxyUrl(cfg), source: 'manual' };
  }

  const envProxy =
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy;
  if (envProxy?.trim()) {
    return { url: normalizeProxyUrl(envProxy), source: 'env' };
  }

  const winProxy = await readWindowsInternetProxy();
  if (winProxy) {
    return { url: winProxy, source: 'windows_registry' };
  }

  for (const port of [7897, 7890]) {
    if (await isTcpPortOpen('127.0.0.1', port)) {
      return { url: `http://127.0.0.1:${port}`, source: 'local_probe' };
    }
  }

  return { url: null, source: 'direct' };
}
