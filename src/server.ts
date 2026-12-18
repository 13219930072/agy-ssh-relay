import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { detectLocalAgy } from './core/agyVersion.js';
import { deployServerToHost } from './core/deployer.js';
import {
  deleteCacheEntry,
  downloadServerBinary,
  listCache,
  pruneCache,
  pruneExpiredCache,
} from './core/downloader.js';
import { formatError } from './core/errors.js';
import { JobStore } from './core/jobStore.js';
import { detectLocalProxy, invalidateProxyCache } from './core/proxyDetect.js';
import { configureRemoteProxy } from './core/remoteProxy.js';
import { parseSshConfig } from './core/sshConfig.js';
import { inspectHost, validateHost, validateSafeName } from './core/sshExec.js';
import { StateStore } from './core/stateStore.js';
import { TunnelManager } from './core/tunnelManager.js';

const PANEL_URI = 'ui://agy-ssh-relay/panel.html';

function parseDataDirArg(): string {
  const idx = process.argv.indexOf('--data-dir');
  if (idx >= 0 && process.argv[idx + 1]) {
    return path.resolve(process.argv[idx + 1]);
  }
  return path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agy-ssh-relay', '.data');
}

let cachedPanelHtml: { target: string; mtimeMs: number; html: string } | null = null;

function loadPanelHtml(): string {
  const envPath = process.env.AGY_SSH_RELAY_PANEL_HTML;
  const distPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'panel.html');
  const target = envPath && fs.existsSync(envPath) ? envPath : distPath;
  if (!fs.existsSync(target)) {
    return '<!doctype html><html><body><h3>AGY SSH Relay UI not built yet. Run npm run build.</h3></body></html>';
  }
  try {
    const mtimeMs = fs.statSync(target).mtimeMs;
    if (cachedPanelHtml && cachedPanelHtml.target === target && cachedPanelHtml.mtimeMs === mtimeMs) {
      return cachedPanelHtml.html;
    }
    const html = fs.readFileSync(target, 'utf8');
    cachedPanelHtml = { target, mtimeMs, html };
    return html;
  } catch {
    return fs.readFileSync(target, 'utf8');
  }
}

function injectInitialPanelState(html: string, payload: Record<string, unknown>): string {
  const safeJson = JSON.stringify(payload)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  return html.replace('/*__INITIAL_STATE_JSON__*/null', () => safeJson);
}

function jsonTextResult(summary: string, data: Record<string, unknown>) {
  return {
    content: [{ type: 'text' as const, text: `${summary}\n\n\`\`\`json\n${JSON.stringify(data, null, 2)}\n\`\`\`` }],
    structuredContent: data,
  };
}

export async function createRelayServer(dataDir: string) {
  const stateStore = new StateStore(dataDir);
  const jobStore = new JobStore();
  const tunnelManager = new TunnelManager();

  const server = new McpServer(
    { name: 'agy-ssh-relay', version: '0.1.0' },
    { capabilities: { resources: {}, tools: {} } }
  );

  async function buildPanelPayload() {
    const state = stateStore.getState();
    const localAgy = detectLocalAgy();
    let detectedProxy: { url: string | null; source: string } = { url: null, source: 'direct' };
    try {
      detectedProxy = await detectLocalProxy(state.globalProxy);
    } catch {
      // ignore proxy probe error in panel payload
    }
    const targetVersion = state.targetVersionOverride || localAgy.version || '';
    let sshHosts: ReturnType<typeof parseSshConfig> = [];
    try {
      sshHosts = parseSshConfig();
    } catch {
      // ignore unreadable ssh config
    }
    const tunnels = new Map(tunnelManager.getTunnelStatus().map((t) => [t.host, t]));

    const hosts = sshHosts.map((h) => ({
      ...h,
      settings: stateStore.getHostSettings(h.alias),
      tunnel: tunnels.get(h.alias) ?? {
        host: h.alias,
        status: 'stopped' as const,
        localProxyPort: stateStore.getHostSettings(h.alias).localProxyPort ?? 7897,
        remotePort: stateStore.getHostSettings(h.alias).remoteTunnelPort ?? 17897,
        recentLogs: [],
      },
    }));

    // Include hosts that exist in saved settings but not in ~/.ssh/config
    for (const savedHost of Object.keys(state.hosts)) {
      if (!hosts.some((h) => h.alias === savedHost)) {
        hosts.push({
          alias: savedHost,
          sourceFile: 'manual',
          settings: stateStore.getHostSettings(savedHost),
          tunnel: tunnels.get(savedHost) ?? {
            host: savedHost,
            status: 'stopped' as const,
            localProxyPort: stateStore.getHostSettings(savedHost).localProxyPort ?? 7897,
            remotePort: stateStore.getHostSettings(savedHost).remoteTunnelPort ?? 17897,
            recentLogs: [],
          },
        });
      }
    }

    const cache = listCache(dataDir);
    return {
      localAgy,
      targetVersion,
      detectedProxy,
      state,
      hosts,
      cache,
      jobs: jobStore.listJobs(),
    };
  }

  server.registerResource(
    'SSH Relay Panel',
    PANEL_URI,
    {
      description: 'Interactive Antigravity 2.0 Hub SSH pre-deployment and proxy management panel',
      mimeType: 'text/html;profile=mcp-app',
      _meta: { ui: { prefersBorder: false } },
    },
    async () => {
      const payload = await buildPanelPayload();
      return {
        contents: [
          {
            uri: PANEL_URI,
            mimeType: 'text/html;profile=mcp-app',
            text: injectInitialPanelState(loadPanelHtml(), { ...payload, focusHost: null }),
          },
        ],
      };
    }
  );

  server.registerTool(
    'open_panel',
    {
      title: 'SSH Relay',
      description:
        'Open the AGY SSH Relay interactive dashboard to inspect SSH hosts, pre-download/push Antigravity 2.0 Hub server binaries, and manage remote proxy or reverse SSH tunnels.',
      inputSchema: {
        focusHost: z.string().optional().describe('Optional SSH host alias to highlight in the panel'),
      },
      _meta: {
        ui: { resourceUri: PANEL_URI },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'global', title: 'SSH Relay' },
            { type: 'aux_pane', title: 'SSH Relay' },
          ],
        },
      },
    },
    async ({ focusHost }) => {
      const payload = await buildPanelPayload();
      return {
        content: [
          {
            type: 'text',
            text: `AGY SSH Relay 面板已打开（本机 AGY: ${payload.targetVersion || '未检测到'}，SSH 主机数: ${payload.hosts.length}，本地缓存: ${payload.cache.length} 项）。`,
          },
        ],
        structuredContent: { ...payload, focusHost: focusHost ?? null },
      };
    }
  );

  server.registerTool(
    'list_hosts',
    {
      title: 'List SSH Hosts',
      description: 'Parse ~/.ssh/config hosts and return saved per-host proxy/tunnel settings and live tunnel state.',
      inputSchema: {},
    },
    async () => {
      const payload = await buildPanelPayload();
      return jsonTextResult(`共读取到 ${payload.hosts.length} 个 SSH 主机配置。`, {
        localAgy: payload.localAgy,
        targetVersion: payload.targetVersion,
        detectedProxy: payload.detectedProxy,
        hosts: payload.hosts,
      });
    }
  );

  server.registerTool(
    'inspect_host',
    {
      title: 'Inspect Remote SSH Host',
      description:
        'Probe a remote Linux host over SSH in a single batch: OS, CPU arch (x64/arm64), glibc, installed AGY Hub server versions, running process, disk space, gzip/sha256sum, and proxy env.',
      inputSchema: {
        host: z.string().min(1).describe('SSH host alias from ~/.ssh/config or user@host'),
        targetVersion: z.string().optional().describe('Target AGY version to check (defaults to local AGY version)'),
      },
    },
    async ({ host, targetVersion }) => {
      const state = stateStore.getState();
      const localAgy = detectLocalAgy();
      const ver = targetVersion || state.targetVersionOverride || localAgy.version || undefined;
      const info = await inspectHost(host, ver);
      return jsonTextResult(
        info.reachable
          ? `主机 ${host} 探测完成：${info.os} ${info.arch || info.rawArch}，已安装版本 [${info.installedVersions.join(', ') || '无'}]。`
          : `主机 ${host} SSH 不可达：${info.error}`,
        { inspection: info, targetVersion: ver ?? null }
      );
    }
  );

  server.registerTool(
    'download_server',
    {
      title: 'Download AGY Server Binary',
      description:
        'Download and cache the Antigravity 2.0 Hub Linux language_server binary locally with proxy auto-detection, HTTP Range resume, ELF header verification, and SHA-256.',
      inputSchema: {
        version: z.string().optional().describe('AGY version (defaults to local detected version)'),
        arch: z.enum(['x64', 'arm64']).default('x64').describe('Target Linux CPU architecture'),
        channel: z.enum(['stable', 'insiders']).optional().describe('Release channel (defaults to local client channel)'),
        proxyUrl: z.string().optional().describe('Optional HTTP proxy URL override (e.g. http://127.0.0.1:7897 or direct)'),
        force: z.boolean().optional().describe('Force re-download even if cached locally'),
      },
    },
    async ({ version, arch, channel, proxyUrl, force }) => {
      const state = stateStore.getState();
      const localAgy = detectLocalAgy();
      const targetVer = version || state.targetVersionOverride || localAgy.version;
      if (!targetVer) {
        throw new Error('未能自动检测到本机 AGY 版本，请传入 version 参数。');
      }
      const proxy = await detectLocalProxy(proxyUrl ?? state.globalProxy);
      const entry = await downloadServerBinary({
        dataDir,
        version: targetVer,
        arch,
        channel: channel ?? localAgy.channel,
        proxyUrl: proxy.url,
        force,
        keepVersions: state.keepVersions,
        maxAgeDays: state.cacheMaxAgeDays,
      });
      stateStore.addLog(
        'info',
        `${entry.cacheHit ? '命中缓存' : '已下载'} ${targetVer} (${arch})，大小 ${(entry.size / 1024 / 1024).toFixed(1)} MB`
      );
      return jsonTextResult(
        `${entry.cacheHit ? '命中本地缓存' : '下载完成'}：${targetVer} (${arch})`,
        { entry, proxyUsed: proxy }
      );
    }
  );

  server.registerTool(
    'deploy_server',
    {
      title: 'Deploy AGY Server to SSH Host',
      description:
        'Pre-download Antigravity 2.0 Hub Linux server binary locally (if not cached) and stream-push it over SSH with gzip + ELF/SHA-256 verification and atomic install.',
      inputSchema: {
        host: z.string().min(1).describe('SSH host alias or user@host'),
        version: z.string().optional().describe('AGY version (defaults to local detected version)'),
        arch: z.enum(['x64', 'arm64']).optional().describe('Override remote arch (auto-detected if omitted)'),
        proxyUrl: z.string().optional().describe('Optional HTTP proxy URL for local download'),
        forceDownload: z.boolean().optional().describe('Force re-download locally'),
        forceUpload: z.boolean().optional().describe('Force upload even if remote SHA-256 matches'),
      },
    },
    async ({ host, version, arch, proxyUrl, forceDownload, forceUpload }) => {
      const state = stateStore.getState();
      const localAgy = detectLocalAgy();
      const targetVer = version || state.targetVersionOverride || localAgy.version;
      if (!targetVer) {
        throw new Error('未能自动检测到本机 AGY 版本，请传入 version 参数。');
      }
      const proxy = await detectLocalProxy(proxyUrl ?? state.globalProxy);
      const result = await deployServerToHost({
        host,
        dataDir,
        version: targetVer,
        arch,
        channel: localAgy.channel,
        proxyUrl: proxy.url,
        forceDownload,
        forceUpload,
        keepVersions: state.keepVersions,
        maxAgeDays: state.cacheMaxAgeDays,
        stateStore,
      });
      return jsonTextResult(
        result.status === 'already_up_to_date'
          ? `主机 ${host} 已是最新 ${result.version} (${result.arch})，无需重复上传。`
          : `已成功离线部署 ${result.version} (${result.arch}) 到 ${host}（耗时 ${(result.durationMs / 1000).toFixed(1)}s）。`,
        { result, proxyUsed: proxy }
      );
    }
  );

  server.registerTool(
    'configure_remote_proxy',
    {
      title: 'Configure Remote Proxy Env',
      description:
        'Write or clear managed OVERRIDE= proxy variables in ~/.pam_environment on the remote host (direct_proxy or ssh_reverse_tunnel) and test connectivity in a fresh sh -s SSH session.',
      inputSchema: {
        host: z.string().min(1),
        mode: z.enum(['direct_proxy', 'ssh_reverse_tunnel', 'clear']),
        proxyUrl: z.string().optional().describe('Required when mode is direct_proxy (e.g. http://192.168.1.10:7897)'),
        remoteTunnelPort: z.number().int().min(1024).max(65535).optional().describe('Port on remote 127.0.0.1 for ssh_reverse_tunnel (default 17897)'),
        testConnectivity: z.boolean().optional().describe('Verify in a fresh sh -s session (default true)'),
      },
    },
    async ({ host, mode, proxyUrl, remoteTunnelPort, testConnectivity }) => {
      const res = await configureRemoteProxy({
        host,
        mode,
        proxyUrl,
        remoteTunnelPort,
        testConnectivity,
      });
      if (mode === 'clear') {
        stateStore.updateHost(host, { proxyMode: 'none' });
      } else {
        stateStore.updateHost(host, {
          proxyMode: mode,
          directProxyUrl: mode === 'direct_proxy' ? proxyUrl : undefined,
          remoteTunnelPort: remoteTunnelPort ?? 17897,
        });
      }
      stateStore.addLog(
        res.googleReachable || mode === 'clear' ? 'info' : 'warn',
        `配置 ${host} 远端代理 (${mode}) -> ${res.proxyUrl ?? '已清除'}，Google API: ${res.googleReachable ? '连通' : '未连通'}`,
        host
      );
      return jsonTextResult(
        mode === 'clear'
          ? `已清除 ${host} 的托管代理配置。`
          : `已更新 ${host} 代理为 ${res.proxyUrl}（PAM 覆盖: ${res.verifiedEnvProxy || '未生效'}，Google API: ${res.googleReachable ? '连通' : '未连通'}）。`,
        { result: res }
      );
    }
  );

  server.registerTool(
    'tunnel_control',
    {
      title: 'Manage SSH Reverse Tunnel',
      description:
        'Start, stop, or inspect an independent background SSH reverse tunnel (-R 127.0.0.1:<remotePort>:127.0.0.1:<localProxyPort>) without modifying ~/.ssh/config.',
      inputSchema: {
        action: z.enum(['start', 'stop', 'status']),
        host: z.string().optional().describe('SSH host alias (required for start/stop)'),
        localProxyPort: z.number().int().min(1).max(65535).optional().describe('Local proxy port (default 7897)'),
        remotePort: z.number().int().min(1024).max(65535).optional().describe('Remote loopback port (default 17897)'),
      },
    },
    async ({ action, host, localProxyPort, remotePort }) => {
      if (action === 'status') {
        const statuses = tunnelManager.getTunnelStatus(host);
        return jsonTextResult(`当前反向隧道状态（共 ${statuses.length} 条）。`, { statuses });
      }
      if (!host) throw new Error('start/stop 操作需要提供 host 参数。');
      if (action === 'start') {
        const hs = stateStore.getHostSettings(host);
        const lp = localProxyPort ?? hs.localProxyPort ?? 7897;
        const rp = remotePort ?? hs.remoteTunnelPort ?? 17897;
        const status = await tunnelManager.startTunnel({ host, localProxyPort: lp, remotePort: rp });
        stateStore.updateHost(host, { localProxyPort: lp, remoteTunnelPort: rp });
        stateStore.addLog('info', `已启动反向隧道 ${host} (远端 127.0.0.1:${rp} -> 本机 127.0.0.1:${lp})`, host);
        return jsonTextResult(`反向隧道已启动（PID ${status.pid}）：远端 127.0.0.1:${rp} -> 本机 127.0.0.1:${lp}`, { status });
      }
      const stopped = await tunnelManager.stopTunnel(host);
      stateStore.addLog('info', `已停止反向隧道 ${host}`, host);
      return jsonTextResult(stopped ? `已停止 ${host} 的反向隧道。` : `${host} 没有运行中的反向隧道。`, { stopped });
    }
  );

  server.registerTool(
    'cache_manage',
    {
      title: 'Manage Local Server Cache',
      description: 'List cached AGY server binaries, prune old versions (keeping newest N), or delete a specific entry.',
      inputSchema: {
        action: z.enum(['list', 'prune', 'delete']),
        keepVersions: z.number().int().min(1).max(10).optional().describe('Number of recent versions to keep when pruning (default 2)'),
        maxAgeDays: z.number().int().min(0).max(90).optional().describe('Delete cached installers older than N days (default 7, 0 disables)'),
        version: z.string().optional().describe('Version to delete when action=delete'),
        arch: z.enum(['x64', 'arm64']).optional().describe('Arch to delete when action=delete'),
      },
    },
    async ({ action, keepVersions, maxAgeDays, version, arch }) => {
      if (action === 'prune') {
        const curState = stateStore.getState();
        const keep = keepVersions ?? curState.keepVersions;
        const maxDays = maxAgeDays ?? curState.cacheMaxAgeDays;
        const removed = pruneCache(dataDir, keep, maxDays);
        return jsonTextResult(`已清理过期/旧缓存，移除: [${removed.join(', ') || '无'}]。`, {
          removed,
          cache: listCache(dataDir),
        });
      }
      if (action === 'delete') {
        if (!version) throw new Error('delete 操作需要提供 version 参数。');
        const deleted = deleteCacheEntry(dataDir, version, arch);
        return jsonTextResult(deleted ? `已删除缓存 ${version}${arch ? ` (${arch})` : ''}` : '未找到对应缓存。', {
          deleted,
          cache: listCache(dataDir),
        });
      }
      const cache = listCache(dataDir);
      return jsonTextResult(`本地共有 ${cache.length} 个缓存条目。`, { cache });
    }
  );

  // --- App-only tools for live UI progress & state persistence ---

  server.registerTool(
    'app_start_job',
    {
      title: 'Start Background Download/Deploy Job',
      description: 'Start an asynchronous download or deploy job for the UI panel.',
      inputSchema: {
        kind: z.enum(['download', 'deploy']),
        host: z.string().optional(),
        version: z.string().optional(),
        arch: z.enum(['x64', 'arm64']).optional(),
        forceDownload: z.boolean().optional(),
        forceUpload: z.boolean().optional(),
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    async ({ kind, host, version, arch, forceDownload, forceUpload }) => {
      const state = stateStore.getState();
      const localAgy = detectLocalAgy();
      const targetVer = version || state.targetVersionOverride || localAgy.version;
      if (!targetVer) throw new Error('未能检测到 AGY 版本');
      validateSafeName(targetVer, 'version');
      if (kind === 'deploy') {
        if (!host) throw new Error('deploy 任务必须提供 host');
        validateHost(host);
      }

      const { id, signal } = jobStore.createJob(kind, { host, version: targetVer, arch });
      const proxy = await detectLocalProxy(state.globalProxy);

      void (async () => {
        try {
          if (kind === 'download') {
            const targetArch = arch ?? 'x64';
            const res = await downloadServerBinary({
              dataDir,
              version: targetVer,
              arch: targetArch,
              channel: localAgy.channel,
              proxyUrl: proxy.url,
              force: forceDownload,
              keepVersions: state.keepVersions,
              maxAgeDays: state.cacheMaxAgeDays,
              signal,
              onProgress: (p) => {
                jobStore.updateJob(id, {
                  stage: p.stage,
                  bytes: p.bytes,
                  totalBytes: p.totalBytes,
                  percent: p.percent,
                  speedBps: p.speedBps,
                  etaSec: p.speedBps > 0 && p.totalBytes > p.bytes ? Math.ceil((p.totalBytes - p.bytes) / p.speedBps) : null,
                  message: p.message,
                });
              },
            });
            stateStore.addLog('info', `预下载 ${targetVer} (${targetArch}) 完成`);
            jobStore.updateJob(id, {
              stage: 'done',
              percent: 100,
              speedBps: 0,
              etaSec: 0,
              message: res.cacheHit ? '命中本地缓存' : '下载并校验完成',
              result: res,
            });
          } else {
            if (!host) throw new Error('deploy 任务必须提供 host');
            const res = await deployServerToHost({
              host,
              dataDir,
              version: targetVer,
              arch,
              channel: localAgy.channel,
              proxyUrl: proxy.url,
              forceDownload,
              forceUpload,
              keepVersions: state.keepVersions,
              maxAgeDays: state.cacheMaxAgeDays,
              stateStore,
              signal,
              onProgress: (p) => {
                jobStore.updateJob(id, {
                  stage: p.stage,
                  bytes: p.bytes,
                  totalBytes: p.totalBytes,
                  percent: p.percent,
                  speedBps: p.speedBps,
                  etaSec: p.speedBps > 0 && p.totalBytes > p.bytes ? Math.ceil((p.totalBytes - p.bytes) / p.speedBps) : null,
                  message: p.message,
                });
              },
            });
            jobStore.updateJob(id, {
              stage: 'done',
              percent: 100,
              speedBps: 0,
              etaSec: 0,
              message: res.status === 'already_up_to_date' ? '远端已是最新版本' : '部署完成',
              result: res,
            });
          }
        } catch (err) {
          if (signal.aborted) {
            jobStore.updateJob(id, { stage: 'cancelled', message: '任务已取消' });
          } else {
            const msg = formatError(err);
            stateStore.addLog('error', msg, host);
            jobStore.updateJob(id, { stage: 'error', error: msg, message: msg });
          }
        }
      })();

      return jsonTextResult(`任务 ${id} 已启动`, { job: jobStore.getJob(id) });
    }
  );

  server.registerTool(
    'app_get_job',
    {
      title: 'Get Job Progress',
      description: 'Poll progress of an asynchronous download/deploy job.',
      inputSchema: { jobId: z.string() },
      _meta: { ui: { visibility: ['app'] } },
    },
    async ({ jobId }) => {
      const job = jobStore.getJob(jobId);
      return jsonTextResult(job ? `${job.stage}: ${job.percent}%` : '任务不存在', {
        job,
        cache: job?.stage === 'done' ? listCache(dataDir) : undefined,
      });
    }
  );

  server.registerTool(
    'app_cancel_job',
    {
      title: 'Cancel Job',
      description: 'Cancel an active download/deploy job.',
      inputSchema: { jobId: z.string() },
      _meta: { ui: { visibility: ['app'] } },
    },
    async ({ jobId }) => {
      const cancelled = jobStore.cancelJob(jobId);
      return jsonTextResult(cancelled ? '任务已取消' : '任务无法取消', { cancelled });
    }
  );

  server.registerTool(
    'app_save_settings',
    {
      title: 'Save Relay Settings',
      description: 'Persist global proxy, target version override, keepVersions, or per-host settings.',
      inputSchema: {
        globalProxy: z.string().optional(),
        targetVersionOverride: z.string().optional(),
        keepVersions: z.number().int().min(1).max(10).optional(),
        cacheMaxAgeDays: z.number().int().min(0).max(90).optional(),
        host: z.string().optional(),
        hostSettings: z
          .object({
            proxyMode: z.enum(['none', 'direct_proxy', 'ssh_reverse_tunnel']).optional(),
            directProxyUrl: z.string().optional(),
            localProxyPort: z.number().int().min(1).max(65535).optional(),
            remoteTunnelPort: z.number().int().min(1024).max(65535).optional(),
          })
          .optional(),
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    async ({ globalProxy, targetVersionOverride, keepVersions, cacheMaxAgeDays, host, hostSettings }) => {
      if (
        globalProxy !== undefined ||
        targetVersionOverride !== undefined ||
        keepVersions !== undefined ||
        cacheMaxAgeDays !== undefined
      ) {
        if (globalProxy !== undefined) {
          invalidateProxyCache();
        }
        stateStore.updateGlobal({ globalProxy, targetVersionOverride, keepVersions, cacheMaxAgeDays });
        if (cacheMaxAgeDays !== undefined && cacheMaxAgeDays > 0) {
          const removed = pruneExpiredCache(dataDir, cacheMaxAgeDays);
          if (removed.length > 0) {
            stateStore.addLog('info', `已自动清理超过 ${cacheMaxAgeDays} 天的本地缓存: [${removed.join(', ')}]`);
          }
        }
      }
      if (host && hostSettings) {
        stateStore.updateHost(host, hostSettings);
      }
      const payload = await buildPanelPayload();
      return jsonTextResult('设置已保存', payload);
    }
  );

  const runAutoExpireSweep = () => {
    try {
      const days = stateStore.getState().cacheMaxAgeDays;
      if (days <= 0) return;
      const removed = pruneExpiredCache(dataDir, days);
      if (removed.length > 0) {
        stateStore.addLog('info', `自动清理超过 ${days} 天的本地缓存: [${removed.join(', ')}]`);
      }
    } catch {
      // ignore sweep error
    }
  };

  // Pre-warm ASAR/proxy/HTML caches and sweep expired installers without blocking initialize.
  setImmediate(() => {
    runAutoExpireSweep();
    void buildPanelPayload().catch(() => {});
    try {
      loadPanelHtml();
    } catch {
      // ignore
    }
  });

  const expireTimer = setInterval(runAutoExpireSweep, 6 * 60 * 60 * 1000);
  expireTimer.unref();

  return { server, tunnelManager, jobStore, dispose: () => clearInterval(expireTimer) };
}

async function main() {
  process.on('uncaughtException', (err) => {
    console.error('[agy-ssh-relay] uncaughtException:', err);
  });
  process.on('unhandledRejection', (reason) => {
    console.error('[agy-ssh-relay] unhandledRejection:', reason);
  });

  const dataDir = parseDataDirArg();
  const { server, tunnelManager, jobStore, dispose } = await createRelayServer(dataDir);
  const transport = new StdioServerTransport();

  let shuttingDown = false;
  const shutdown = async (exitAfter: boolean) => {
    if (shuttingDown) return;
    shuttingDown = true;
    dispose();
    try {
      jobStore.cancelAll();
      await tunnelManager.stopAllTunnels();
    } catch (err) {
      console.error('[agy-ssh-relay] shutdown cleanup error:', err);
    }
    if (exitAfter) {
      process.exit(0);
    }
  };

  process.on('SIGINT', () => {
    void shutdown(true);
  });
  process.on('SIGTERM', () => {
    void shutdown(true);
  });
  process.stdin.on('end', () => {
    void shutdown(true);
  });
  process.stdin.on('close', () => {
    void shutdown(true);
  });
  transport.onclose = () => {
    void shutdown(true);
  };

  await server.connect(transport);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main().catch((err) => {
    console.error('[agy-ssh-relay] Fatal:', err);
    process.exit(1);
  });
}
