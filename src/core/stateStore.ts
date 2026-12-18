import * as fs from 'node:fs';
import * as path from 'node:path';
import { formatError } from './errors.js';

export type HostProxyMode = 'none' | 'direct_proxy' | 'ssh_reverse_tunnel';

export interface HostSettings {
  proxyMode: HostProxyMode;
  directProxyUrl?: string;
  localProxyPort?: number;
  remoteTunnelPort?: number;
  lastDeployedVersion?: string;
  lastDeployedArch?: 'x64' | 'arm64';
  lastDeployedAt?: string;
}

export interface LogEntry {
  time: string;
  level: 'info' | 'warn' | 'error';
  host?: string;
  message: string;
}

export interface RelayState {
  globalProxy: string; // 'auto' | 'direct' | 'http://...'
  targetVersionOverride: string; // '' means auto-detect local AGY
  keepVersions: number;
  cacheMaxAgeDays: number; // 0 disables age-based auto deletion
  hosts: Record<string, HostSettings>;
  recentLogs: LogEntry[];
}

const DEFAULT_STATE: RelayState = {
  globalProxy: 'auto',
  targetVersionOverride: '',
  keepVersions: 2,
  cacheMaxAgeDays: 7,
  hosts: {},
  recentLogs: [],
};

export class StateStore {
  private readonly filePath: string;
  private readonly writable: boolean;
  private writeSeq = 0;
  private state: RelayState;

  constructor(dataDir: string) {
    let ok = true;
    try {
      fs.mkdirSync(dataDir, { recursive: true });
    } catch (err) {
      ok = false;
      console.error('[agy-ssh-relay] StateStore degraded to in-memory mode:', formatError(err));
    }
    this.writable = ok;
    this.filePath = path.join(dataDir, 'state.json');
    this.state = this.load();
  }

  private load(): RelayState {
    if (!fs.existsSync(this.filePath)) {
      return structuredClone(DEFAULT_STATE);
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<RelayState>;
      return {
        globalProxy: typeof parsed.globalProxy === 'string' ? parsed.globalProxy : 'auto',
        targetVersionOverride:
          typeof parsed.targetVersionOverride === 'string' ? parsed.targetVersionOverride : '',
        keepVersions:
          typeof parsed.keepVersions === 'number' && parsed.keepVersions >= 1
            ? Math.min(10, Math.floor(parsed.keepVersions))
            : 2,
        cacheMaxAgeDays:
          typeof parsed.cacheMaxAgeDays === 'number' && Number.isFinite(parsed.cacheMaxAgeDays)
            ? Math.max(0, Math.min(90, Math.floor(parsed.cacheMaxAgeDays)))
            : 7,
        hosts: parsed.hosts && typeof parsed.hosts === 'object' ? parsed.hosts : {},
        recentLogs: Array.isArray(parsed.recentLogs) ? parsed.recentLogs.slice(-80) : [],
      };
    } catch {
      return structuredClone(DEFAULT_STATE);
    }
  }

  private persist(): void {
    if (!this.writable) return;
    const payload = JSON.stringify(this.state, null, 2);
    const tmp = `${this.filePath}.tmp.${process.pid}.${++this.writeSeq}`;
    try {
      fs.writeFileSync(tmp, payload, 'utf8');
      try {
        fs.renameSync(tmp, this.filePath);
      } catch {
        fs.rmSync(tmp, { force: true });
        fs.writeFileSync(this.filePath, payload, 'utf8');
      }
    } catch (err) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // ignore
      }
      console.error('[agy-ssh-relay] StateStore persist warning:', formatError(err));
    }
  }

  getState(): RelayState {
    return structuredClone(this.state);
  }

  getHostSettings(host: string): HostSettings {
    return (
      this.state.hosts[host] ?? {
        proxyMode: 'none',
        localProxyPort: 7897,
        remoteTunnelPort: 17897,
      }
    );
  }

  updateGlobal(
    patch: Partial<Pick<RelayState, 'globalProxy' | 'targetVersionOverride' | 'keepVersions' | 'cacheMaxAgeDays'>>
  ): RelayState {
    if (patch.globalProxy !== undefined) this.state.globalProxy = patch.globalProxy.trim() || 'auto';
    if (patch.targetVersionOverride !== undefined)
      this.state.targetVersionOverride = patch.targetVersionOverride.trim();
    if (patch.keepVersions !== undefined) {
      this.state.keepVersions = Math.max(1, Math.min(10, Math.floor(patch.keepVersions)));
    }
    if (patch.cacheMaxAgeDays !== undefined && Number.isFinite(patch.cacheMaxAgeDays)) {
      this.state.cacheMaxAgeDays = Math.max(0, Math.min(90, Math.floor(patch.cacheMaxAgeDays)));
    }
    this.persist();
    return this.getState();
  }

  updateHost(host: string, patch: Partial<HostSettings>): HostSettings {
    const current = this.getHostSettings(host);
    const next: HostSettings = { ...current, ...patch };
    this.state.hosts[host] = next;
    this.persist();
    return { ...next };
  }

  addLog(level: LogEntry['level'], message: string, host?: string): void {
    this.state.recentLogs.push({
      time: new Date().toISOString(),
      level,
      host,
      message,
    });
    if (this.state.recentLogs.length > 80) {
      this.state.recentLogs = this.state.recentLogs.slice(-80);
    }
    this.persist();
  }
}
