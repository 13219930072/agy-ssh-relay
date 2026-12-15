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

const AUTO_PROXY_CACHE_TTL_MS = 15_000;
let cachedAutoProxy: { value: DetectedProxy; expiresAt: number; envKey: string } | null = null;

export function invalidateProxyCache(): void {
  cachedAutoProxy = null;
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
    process.env.http_proxy ||
    '';

  if (cachedAutoProxy && cachedAutoProxy.expiresAt > Date.now() && cachedAutoProxy.envKey === envProxy) {
    return cachedAutoProxy.value;
  }

  let detected: DetectedProxy;
  if (envProxy.trim()) {
    detected = { url: normalizeProxyUrl(envProxy), source: 'env' };
  } else {
    const winProxy = await readWindowsInternetProxy();
    if (winProxy) {
      detected = { url: winProxy, source: 'windows_registry' };
    } else {
      const ports = [7897, 7890];
      const openResults = await Promise.all(ports.map((port) => isTcpPortOpen('127.0.0.1', port)));
      const openIdx = openResults.findIndex(Boolean);
      detected =
        openIdx >= 0
          ? { url: `http://127.0.0.1:${ports[openIdx]}`, source: 'local_probe' }
          : { url: null, source: 'direct' };
    }
  }

  cachedAutoProxy = {
    value: detected,
    expiresAt: Date.now() + AUTO_PROXY_CACHE_TTL_MS,
    envKey: envProxy,
  };
  return detected;
}
