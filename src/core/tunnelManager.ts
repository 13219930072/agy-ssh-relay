import { spawn, type ChildProcess } from 'node:child_process';
import { validateHost } from './sshExec.js';

export interface TunnelStatus {
  host: string;
  status: 'running' | 'stopped' | 'error';
  pid?: number;
  localProxyPort: number;
  remotePort: number;
  startedAt?: string;
  lastError?: string;
  recentLogs: string[];
}

interface ManagedTunnel {
  host: string;
  proc: ChildProcess;
  localProxyPort: number;
  remotePort: number;
  startedAt: string;
  status: 'running' | 'stopped' | 'error';
  lastError?: string;
  recentLogs: string[];
}

export class TunnelManager {
  private readonly tunnels = new Map<string, ManagedTunnel>();

  async startTunnel(opts: {
    host: string;
    localProxyPort?: number;
    remotePort?: number;
  }): Promise<TunnelStatus> {
    validateHost(opts.host);
    const localProxyPort = opts.localProxyPort ?? 7897;
    const remotePort = opts.remotePort ?? 17897;

    const existing = this.tunnels.get(opts.host);
    if (existing && existing.status === 'running') {
      if (existing.localProxyPort === localProxyPort && existing.remotePort === remotePort) {
        return this.toStatus(existing);
      }
      await this.stopTunnel(opts.host);
    }

    const args = [
      '-N',
      '-T',
      '-o',
      'BatchMode=yes',
      '-o',
      'ExitOnForwardFailure=yes',
      '-o',
      'ServerAliveInterval=15',
      '-o',
      'ServerAliveCountMax=3',
      '-o',
      'ConnectTimeout=10',
      '-o',
      'ForwardAgent=no',
      '-o',
      'ForwardX11=no',
      '-o',
      'RemoteCommand=none',
      '-o',
      'RequestTTY=no',
      '-R',
      `127.0.0.1:${remotePort}:127.0.0.1:${localProxyPort}`,
      '--',
      opts.host,
    ];

    const proc = spawn('ssh', args, { windowsHide: true });
    const entry: ManagedTunnel = {
      host: opts.host,
      proc,
      localProxyPort,
      remotePort,
      startedAt: new Date().toISOString(),
      status: 'running',
      recentLogs: [],
    };
    this.tunnels.set(opts.host, entry);

    const appendLog = (chunk: string) => {
      for (const line of chunk.split(/\r?\n/)) {
        const t = line.trim();
        if (!t) continue;
        entry.recentLogs.push(t);
        if (entry.recentLogs.length > 30) entry.recentLogs.shift();
      }
    };

    proc.stdout.setEncoding('utf8');
    proc.stderr.setEncoding('utf8');
    proc.stdout.on('data', appendLog);
    proc.stderr.on('data', appendLog);

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve();
      }, 1500);

      proc.once('error', (err) => {
        entry.status = 'error';
        entry.lastError = err.message;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });

      proc.once('close', (code) => {
        if (entry.status === 'running') {
          entry.status = code === 0 ? 'stopped' : 'error';
          if (code !== 0) {
            entry.lastError = entry.recentLogs.join(' | ') || `ssh exited with code ${code}`;
          }
        }
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(entry.lastError || `Tunnel exited immediately (code ${code})`));
        }
      });
    });

    return this.toStatus(entry);
  }

  async stopTunnel(host: string): Promise<boolean> {
    const entry = this.tunnels.get(host);
    if (!entry) return false;
    entry.status = 'stopped';
    if (!entry.proc.killed && entry.proc.exitCode === null) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          try {
            entry.proc.kill('SIGKILL');
          } catch {
            // ignore
          }
          resolve();
        }, 1200);
        entry.proc.once('close', () => {
          clearTimeout(timer);
          resolve();
        });
        entry.proc.kill();
      });
    }
    return true;
  }

  async stopAllTunnels(): Promise<void> {
    await Promise.all(Array.from(this.tunnels.keys()).map((h) => this.stopTunnel(h)));
  }

  getTunnelStatus(host?: string): TunnelStatus[] {
    if (host) {
      const entry = this.tunnels.get(host);
      return entry
        ? [this.toStatus(entry)]
        : [{ host, status: 'stopped', localProxyPort: 7897, remotePort: 17897, recentLogs: [] }];
    }
    return Array.from(this.tunnels.values()).map((e) => this.toStatus(e));
  }

  private toStatus(entry: ManagedTunnel): TunnelStatus {
    return {
      host: entry.host,
      status: entry.status,
      pid: entry.proc.pid,
      localProxyPort: entry.localProxyPort,
      remotePort: entry.remotePort,
      startedAt: entry.startedAt,
      lastError: entry.lastError,
      recentLogs: [...entry.recentLogs],
    };
  }
}
