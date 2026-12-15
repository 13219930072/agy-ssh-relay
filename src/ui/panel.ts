import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

interface TunnelStatus {
  host: string;
  status: 'running' | 'stopped' | 'error';
  pid?: number;
  localProxyPort: number;
  remotePort: number;
  lastError?: string;
}

interface HostSettings {
  proxyMode: 'none' | 'direct_proxy' | 'ssh_reverse_tunnel';
  directProxyUrl?: string;
  localProxyPort?: number;
  remoteTunnelPort?: number;
  lastDeployedVersion?: string;
}

interface HostItem {
  alias: string;
  hostName?: string;
  user?: string;
  port?: number;
  isGitHost?: boolean;
  settings: HostSettings;
  tunnel: TunnelStatus;
}

interface Inspection {
  host: string;
  reachable: boolean;
  error?: string;
  os: string;
  rawArch: string;
  arch: 'x64' | 'arm64' | null;
  glibc: string;
  installedVersions: string[];
  runningLs: Array<{ pid: number; version: string }>;
  pamUserReadenv: boolean;
  pamManaged: boolean;
  currentHttpsProxy: string;
  targetInstalled: boolean;
}

interface CacheItem {
  version: string;
  arch: 'x64' | 'arm64';
  size: number;
  sha256: string;
}

interface JobSnapshot {
  id: string;
  kind: 'download' | 'deploy';
  host?: string;
  stage: string;
  bytes: number;
  totalBytes: number;
  percent: number;
  speedBps: number;
  etaSec: number | null;
  message: string;
  error?: string;
}

interface PanelState {
  localAgy: { found: boolean; version: string | null; channel: string };
  targetVersion: string;
  detectedProxy: { url: string | null; source: string };
  state: {
    globalProxy: string;
    targetVersionOverride: string;
    keepVersions: number;
    recentLogs: Array<{ time: string; level: string; host?: string; message: string }>;
  };
  hosts: HostItem[];
  cache: CacheItem[];
  jobs?: JobSnapshot[];
}

const app = new App({ name: 'AGY SSH Relay', version: '0.1.0' }, {});
let panelState: PanelState | null = null;
const inspections = new Map<string, Inspection | 'loading'>();
const activeJobs = new Map<string, JobSnapshot>(); // keyed by host or '__download__'
const pollingJobs = new Set<string>();
const openProxyPanels = new Set<string>();
const hostDrafts = new Map<string, Partial<HostSettings>>();
const startingHosts = new Set<string>();
let refreshAllRunning = false;
let currentNotice: { level: 'info' | 'warn' | 'error'; text: string; code?: string } | null = null;

function esc(val: unknown): string {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtBytes(b: number): string {
  if (!b) return '0 B';
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(0)} KB`;
  return `${(b / 1024 / 1024).toFixed(1)} MB`;
}

function showNotice(level: 'info' | 'warn' | 'error', text: string, code?: string) {
  currentNotice = { level, text, code };
  renderNotice();
}

function clearNotice() {
  currentNotice = null;
  renderNotice();
}

function renderNotice() {
  const el = document.getElementById('noticeBar')!;
  if (!currentNotice) {
    el.className = 'notice-bar hidden';
    el.innerHTML = '';
    return;
  }
  el.className = `notice-bar notice-${currentNotice.level}`;
  el.innerHTML = `
    <div style="flex:1">
      <div>${esc(currentNotice.text)}</div>
      ${currentNotice.code ? `<div class="notice-code">${esc(currentNotice.code)}</div>` : ''}
    </div>
    <button class="btn btn-secondary btn-sm" id="closeNoticeBtn">关闭</button>
  `;
  document.getElementById('closeNoticeBtn')?.addEventListener('click', clearNotice);
}

async function runBounded<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  const workers = Array.from({ length: Math.min(limit, queue.length) }, async () => {
    while (queue.length > 0) {
      const item = queue.shift();
      if (item !== undefined) await fn(item);
    }
  });
  await Promise.all(workers);
}

async function callTool(name: string, args: Record<string, unknown>) {
  const res = await app.callServerTool({ name, arguments: args });
  if (res.isError) {
    const errText =
      res.content
        ?.map((c) => ('text' in c ? c.text : ''))
        .filter(Boolean)
        .join(' ') || `调用工具 ${name} 失败`;
    throw new Error(errText);
  }
  return res.structuredContent as Record<string, unknown> | undefined;
}

function render() {
  if (!panelState) return;
  const verInput = document.getElementById('verInput') as HTMLInputElement;
  const proxyInput = document.getElementById('proxyInput') as HTMLInputElement;
  if (document.activeElement !== verInput) {
    verInput.value = panelState.state.targetVersionOverride || panelState.localAgy.version || '';
  }
  if (document.activeElement !== proxyInput) {
    proxyInput.value = panelState.state.globalProxy || 'auto';
  }

  const totalCacheBytes = panelState.cache.reduce((s, c) => s + c.size, 0);
  document.getElementById('summaryBar')!.innerHTML = `
    <span class="summary-pill">本机 AGY: <b>${esc(panelState.localAgy.version || '未检测到')}</b> (${esc(panelState.localAgy.channel)})</span>
    <span class="summary-pill">目标版本: <b>${esc(panelState.targetVersion || '未设定')}</b></span>
    <span class="summary-pill">实际下载代理: <b>${esc(panelState.detectedProxy.url || '直连')}</b> (${esc(panelState.detectedProxy.source)})</span>
    <span class="summary-pill">本地缓存: <b>${panelState.cache.length}</b> 项 / ${fmtBytes(totalCacheBytes)}</span>
  `;

  const filter = ((document.getElementById('searchInput') as HTMLInputElement).value || '').trim().toLowerCase();
  const hosts = panelState.hosts.filter(
    (h) =>
      !filter ||
      h.alias.toLowerCase().includes(filter) ||
      (h.hostName && h.hostName.toLowerCase().includes(filter))
  );

  const hostListEl = document.getElementById('hostList')!;
  if (hosts.length === 0) {
    hostListEl.innerHTML = `<div class="host-card">未找到匹配的 SSH 主机，可在上方输入 user@host 添加。</div>`;
  } else {
    hostListEl.innerHTML = hosts.map((h) => renderHostCard(h)).join('');
  }

  const cacheEl = document.getElementById('cacheList')!;
  const dlJob = activeJobs.get('__download__');
  const dlBusy = dlJob && !['done', 'error', 'cancelled'].includes(dlJob.stage);
  const dlErrClass = dlJob?.stage === 'error' ? ' progress-error' : '';
  const dlMsg = dlJob ? (dlJob.stage === 'error' ? dlJob.message || dlJob.error || '任务失败' : dlJob.message) : '';
  const dlBanner = dlJob
    ? `<div class="progress-wrap${dlErrClass}">
        <div class="progress-bar-bg"><div class="progress-bar-fill" style="width:${dlJob.percent}%"></div></div>
        <div class="progress-text">
          <span>${esc(dlMsg)}</span>
          <span>${dlJob.percent}% (${fmtBytes(dlJob.speedBps)}/s)
            ${dlBusy ? `<button class="btn btn-danger btn-sm" data-cancel-job="${esc(dlJob.id)}">取消</button>` : ''}
          </span>
        </div>
      </div>`
    : '';
  cacheEl.innerHTML =
    dlBanner +
    (panelState.cache.length === 0
      ? `<div class="host-meta">暂无本地缓存；点击右上“预下载”或直接部署主机时会自动下载缓存。</div>`
      : panelState.cache
          .map(
            (c) => `<div class="cache-item">
          <div><b>${esc(c.version)}</b> · ${esc(c.arch)} · ${fmtBytes(c.size)} · <code>${esc(c.sha256.slice(0, 12))}</code></div>
          <button class="btn btn-secondary btn-sm" data-del-cache="${esc(c.version)}|${esc(c.arch)}">删除</button>
        </div>`
          )
          .join(''));

  const logListEl = document.getElementById('logList')!;
  logListEl.innerHTML = (panelState.state.recentLogs || [])
    .slice()
    .reverse()
    .map(
      (l) =>
        `<div>[${esc(l.time.slice(11, 19))}] [${esc(l.level)}] ${l.host ? `(${esc(l.host)}) ` : ''}${esc(l.message || '(无详细信息)')}</div>`
    )
    .join('');

  bindCardEvents();
}

function renderHostCard(h: HostItem): string {
  const ins = inspections.get(h.alias);
  const job = activeJobs.get(h.alias);
  const targetVer = panelState?.targetVersion || '';

  let badge = `<span class="badge badge-muted">未检测</span>`;
  let detailText = `${h.user ? `${h.user}@` : ''}${h.hostName || h.alias}${h.port ? `:${h.port}` : ''}`;

  if (ins === 'loading') {
    badge = `<span class="badge badge-muted">探测中...</span>`;
  } else if (ins && !ins.reachable) {
    badge = `<span class="badge badge-err">SSH 不可达</span>`;
    detailText += ` · ${ins.error || ''}`;
  } else if (ins && ins.reachable) {
    if (ins.targetInstalled) {
      badge = `<span class="badge badge-ok">已就绪 ${esc(targetVer)}</span>`;
    } else if (ins.installedVersions.length > 0) {
      badge = `<span class="badge badge-warn">版本落后 (${esc(ins.installedVersions[0])})</span>`;
    } else {
      badge = `<span class="badge badge-warn">未安装后端</span>`;
    }
    const running = ins.runningLs.map((r) => `${r.version}#${r.pid}`).join(', ');
    detailText += ` · ${ins.os} ${ins.arch || ins.rawArch} · 已装: [${ins.installedVersions.join(', ') || '无'}]${
      running ? ` · 运行中: ${running}` : ''
    }${ins.currentHttpsProxy ? ` · 代理: ${ins.currentHttpsProxy}` : ''}`;
  }

  const tunnelRunning = h.tunnel.status === 'running';
  const tunnelError = h.tunnel.status === 'error';
  const tunnelBadge = tunnelRunning
    ? `<span class="badge badge-ok">隧道运行中 :${h.tunnel.remotePort}→:${h.tunnel.localProxyPort}</span>`
    : tunnelError
      ? `<span class="badge badge-err" title="${esc(h.tunnel.lastError || '')}">隧道异常</span>`
      : '';
  const gitBadge = h.isGitHost ? `<span class="badge badge-muted">Git 主机</span>` : '';

  const draft = hostDrafts.get(h.alias);
  const mode = draft?.proxyMode ?? h.settings.proxyMode;
  const directUrl = draft?.directProxyUrl ?? (h.settings.directProxyUrl || '');
  const localPort = draft?.localProxyPort ?? (h.settings.localProxyPort ?? 7897);
  const remotePort = draft?.remoteTunnelPort ?? (h.settings.remoteTunnelPort ?? 17897);
  const detailsOpen = openProxyPanels.has(h.alias) ? 'open' : '';

  const busy = job && !['done', 'error', 'cancelled'].includes(job.stage);

  return `
  <div class="host-card" data-host="${esc(h.alias)}">
    <div class="host-head">
      <div>
        <div class="host-title-row">
          <span class="host-alias">${esc(h.alias)}</span>
          ${gitBadge}
          ${badge}
          ${tunnelBadge}
        </div>
        <div class="host-meta">${esc(detailText)}${tunnelError && h.tunnel.lastError ? ` · 隧道错误: ${esc(h.tunnel.lastError)}` : ''}</div>
      </div>
      <div class="host-actions">
        <button class="btn btn-secondary btn-sm" data-inspect="${esc(h.alias)}">检测</button>
        <button class="btn btn-primary btn-sm" data-deploy="${esc(h.alias)}" ${busy ? 'disabled' : ''}>
          ${ins && typeof ins !== 'string' && ins.targetInstalled ? '重新校验/推送' : `一键部署 ${esc(targetVer)}`}
        </button>
      </div>
    </div>

    ${
      job
        ? `<div class="progress-wrap${job.stage === 'error' ? ' progress-error' : ''}">
          <div class="progress-bar-bg"><div class="progress-bar-fill" style="width:${job.percent}%"></div></div>
          <div class="progress-text">
            <span>${esc(job.stage === 'error' ? job.message || job.error || '任务失败' : job.message)}</span>
            <span>${job.percent}% · ${fmtBytes(job.bytes)}/${fmtBytes(job.totalBytes)} · ${fmtBytes(job.speedBps)}/s
              ${busy ? `<button class="btn btn-danger btn-sm" data-cancel-job="${esc(job.id)}">取消</button>` : ''}
            </span>
          </div>
        </div>`
        : ''
    }

    <details class="proxy-panel" data-proxy-details="${esc(h.alias)}" ${detailsOpen}>
      <summary>运行时代理 &amp; 反向隧道（当前模式: ${esc(mode)}）</summary>
      <div class="proxy-grid">
        <select data-proxy-mode="${esc(h.alias)}">
          <option value="none" ${mode === 'none' ? 'selected' : ''}>仅部署后端（不改远端代理）</option>
          <option value="direct_proxy" ${mode === 'direct_proxy' ? 'selected' : ''}>直连代理 IP（写入 ~/.pam_environment）</option>
          <option value="ssh_reverse_tunnel" ${mode === 'ssh_reverse_tunnel' ? 'selected' : ''}>独立后台 SSH 反向隧道（不改 ~/.ssh/config）</option>
        </select>
        <input class="inline-input" data-direct-url="${esc(h.alias)}" type="text" placeholder="直连代理 http://IP:7897" value="${esc(directUrl)}" />
        <input class="inline-input" style="width:90px" data-local-port="${esc(h.alias)}" type="number" title="本机代理端口" value="${esc(localPort)}" />
        <input class="inline-input" style="width:95px" data-remote-port="${esc(h.alias)}" type="number" title="远端回环端口" value="${esc(remotePort)}" />
        <button class="btn btn-secondary btn-sm" data-apply-proxy="${esc(h.alias)}">应用并测试</button>
        <button class="btn ${tunnelRunning ? 'btn-danger' : 'btn-secondary'} btn-sm" data-toggle-tunnel="${esc(h.alias)}" data-running="${tunnelRunning ? '1' : '0'}">
          ${tunnelRunning ? '停止隧道' : '启动隧道'}
        </button>
      </div>
    </details>
  </div>`;
}

function bindCardEvents() {
  document.querySelectorAll<HTMLDetailsElement>('[data-proxy-details]').forEach((det) => {
    det.addEventListener('toggle', () => {
      const h = det.dataset.proxyDetails!;
      if (det.open) openProxyPanels.add(h);
      else openProxyPanels.delete(h);
    });
  });
  const saveDraft = (host: string) => {
    const modeEl = document.querySelector(`[data-proxy-mode="${CSS.escape(host)}"]`) as HTMLSelectElement | null;
    const urlEl = document.querySelector(`[data-direct-url="${CSS.escape(host)}"]`) as HTMLInputElement | null;
    const lpEl = document.querySelector(`[data-local-port="${CSS.escape(host)}"]`) as HTMLInputElement | null;
    const rpEl = document.querySelector(`[data-remote-port="${CSS.escape(host)}"]`) as HTMLInputElement | null;
    if (!modeEl) return;
    hostDrafts.set(host, {
      proxyMode: modeEl.value as HostSettings['proxyMode'],
      directProxyUrl: urlEl?.value ?? '',
      localProxyPort: Number(lpEl?.value) || 7897,
      remoteTunnelPort: Number(rpEl?.value) || 17897,
    });
  };
  document.querySelectorAll<HTMLElement>('[data-proxy-mode], [data-direct-url], [data-local-port], [data-remote-port]').forEach((el) => {
    const host = el.dataset.proxyMode || el.dataset.directUrl || el.dataset.localPort || el.dataset.remotePort!;
    el.addEventListener('change', () => saveDraft(host));
    el.addEventListener('input', () => saveDraft(host));
  });
  document.querySelectorAll<HTMLButtonElement>('[data-inspect]').forEach((btn) => {
    btn.onclick = () => void runInspect(btn.dataset.inspect!);
  });
  document.querySelectorAll<HTMLButtonElement>('[data-deploy]').forEach((btn) => {
    btn.onclick = () => void startDeploy(btn.dataset.deploy!);
  });
  document.querySelectorAll<HTMLButtonElement>('[data-cancel-job]').forEach((btn) => {
    btn.onclick = () => void callTool('app_cancel_job', { jobId: btn.dataset.cancelJob! }).catch((e) => showNotice('error', e.message));
  });
  document.querySelectorAll<HTMLButtonElement>('[data-del-cache]').forEach((btn) => {
    btn.onclick = async () => {
      try {
        const [version, arch] = (btn.dataset.delCache || '').split('|');
        await callTool('cache_manage', { action: 'delete', version, arch });
        await refreshPanel();
      } catch (e) {
        showNotice('error', e instanceof Error ? e.message : String(e));
      }
    };
  });
  document.querySelectorAll<HTMLButtonElement>('[data-apply-proxy]').forEach((btn) => {
    btn.onclick = () => void applyHostProxy(btn.dataset.applyProxy!);
  });
  document.querySelectorAll<HTMLButtonElement>('[data-toggle-tunnel]').forEach((btn) => {
    btn.onclick = () => void toggleTunnel(btn.dataset.toggleTunnel!, btn.dataset.running === '1');
  });
}

async function runInspect(host: string) {
  inspections.set(host, 'loading');
  render();
  try {
    const data = await callTool('inspect_host', { host });
    if (data?.inspection) {
      inspections.set(host, data.inspection as Inspection);
    }
  } catch (e) {
    inspections.set(host, {
      host,
      reachable: false,
      error: e instanceof Error ? e.message : String(e),
      os: '',
      rawArch: '',
      arch: null,
      glibc: '',
      installedVersions: [],
      runningLs: [],
      pamUserReadenv: false,
      pamManaged: false,
      currentHttpsProxy: '',
      targetInstalled: false,
    });
  }
  render();
}

function syncJobsFromPanelState() {
  if (!panelState?.jobs) return;
  for (const job of panelState.jobs) {
    if (['done', 'error', 'cancelled'].includes(job.stage)) continue;
    const key = job.kind === 'download' ? '__download__' : job.host || job.id;
    activeJobs.set(key, job);
    if (!pollingJobs.has(job.id)) {
      void pollJob(key, job.id);
    }
  }
}

async function refreshPanel() {
  try {
    const data = await callTool('open_panel', {});
    if (data) {
      panelState = data as unknown as PanelState;
      syncJobsFromPanelState();
      render();
    }
  } catch (e) {
    showNotice('error', e instanceof Error ? e.message : String(e));
  }
}

async function pollJob(key: string, jobId: string) {
  if (pollingJobs.has(jobId)) return;
  pollingJobs.add(jobId);
  let consecutiveErrors = 0;
  try {
    while (true) {
      await new Promise((r) => setTimeout(r, 600));
      try {
        const data = await callTool('app_get_job', { jobId });
        consecutiveErrors = 0;
        const job = data?.job as JobSnapshot | undefined;
        if (!job) break;
        activeJobs.set(key, job);
        render();
        if (['done', 'error', 'cancelled'].includes(job.stage)) {
          if (job.stage === 'error') {
            showNotice('error', `${key === '__download__' ? '预下载' : key} 失败: ${job.error || job.message || '未知错误'}`);
          }
          if (key !== '__download__') await runInspect(key);
          await refreshPanel();
          break;
        }
      } catch (e) {
        consecutiveErrors++;
        if (consecutiveErrors >= 3) {
          showNotice('error', e instanceof Error ? e.message : String(e));
          break;
        }
      }
    }
  } finally {
    pollingJobs.delete(jobId);
  }
}

async function startDeploy(host: string) {
  if (startingHosts.has(host)) return;
  startingHosts.add(host);
  clearNotice();
  try {
    const data = await callTool('app_start_job', { kind: 'deploy', host });
    const job = data?.job as JobSnapshot | undefined;
    if (job) {
      activeJobs.set(host, job);
      render();
      void pollJob(host, job.id);
    }
  } catch (e) {
    showNotice('error', e instanceof Error ? e.message : String(e));
  } finally {
    startingHosts.delete(host);
  }
}

async function startPreDownload(arch: 'x64' | 'arm64') {
  clearNotice();
  try {
    const data = await callTool('app_start_job', { kind: 'download', arch });
    const job = data?.job as JobSnapshot | undefined;
    if (job) {
      activeJobs.set('__download__', job);
      render();
      void pollJob('__download__', job.id);
    }
  } catch (e) {
    showNotice('error', e instanceof Error ? e.message : String(e));
  }
}

async function applyHostProxy(host: string) {
  clearNotice();
  try {
    const mode = (document.querySelector(`[data-proxy-mode="${CSS.escape(host)}"]`) as HTMLSelectElement).value as
      | 'none'
      | 'direct_proxy'
      | 'ssh_reverse_tunnel';
    const directProxyUrl = (document.querySelector(`[data-direct-url="${CSS.escape(host)}"]`) as HTMLInputElement).value.trim();
    const localProxyPort = Number((document.querySelector(`[data-local-port="${CSS.escape(host)}"]`) as HTMLInputElement).value) || 7897;
    const remoteTunnelPort = Number((document.querySelector(`[data-remote-port="${CSS.escape(host)}"]`) as HTMLInputElement).value) || 17897;

    await callTool('app_save_settings', {
      host,
      hostSettings: { proxyMode: mode, directProxyUrl, localProxyPort, remoteTunnelPort },
    });
    hostDrafts.delete(host);

    if (mode === 'ssh_reverse_tunnel') {
      await callTool('tunnel_control', { action: 'start', host, localProxyPort, remotePort: remoteTunnelPort });
    }
    const res = await callTool('configure_remote_proxy', {
      host,
      mode: mode === 'none' ? 'clear' : mode,
      proxyUrl: directProxyUrl || undefined,
      remoteTunnelPort,
      testConnectivity: true,
    });
    const proxyRes = res?.result as {
      googleReachable?: boolean;
      verifiedEnvProxy?: string;
      httpStatusLine?: string;
      sudoFallbackCommand?: string;
    } | undefined;
    if (mode !== 'none' && proxyRes?.sudoFallbackCommand) {
      showNotice(
        'warn',
        `${host} 未启用 PAM user_readenv（当前环境代理: ${proxyRes.verifiedEnvProxy || '无'}），请在服务器上执行以下命令更新 /etc/environment：`,
        proxyRes.sudoFallbackCommand
      );
    } else if (mode !== 'none' && proxyRes) {
      showNotice(
        proxyRes.googleReachable ? 'info' : 'warn',
        `${host} 代理已应用 (${proxyRes.verifiedEnvProxy || '未生效'})，Google 连通性: ${proxyRes.googleReachable ? '连通' : '未连通'} ${proxyRes.httpStatusLine || ''}`
      );
    } else {
      showNotice('info', `已清除 ${host} 的托管代理配置`);
    }
    await runInspect(host);
    await refreshPanel();
  } catch (e) {
    showNotice('error', e instanceof Error ? e.message : String(e));
  }
}

async function toggleTunnel(host: string, isRunning: boolean) {
  clearNotice();
  try {
    const localProxyPort = Number((document.querySelector(`[data-local-port="${CSS.escape(host)}"]`) as HTMLInputElement).value) || 7897;
    const remoteTunnelPort = Number((document.querySelector(`[data-remote-port="${CSS.escape(host)}"]`) as HTMLInputElement).value) || 17897;
    await callTool('tunnel_control', {
      action: isRunning ? 'stop' : 'start',
      host,
      localProxyPort,
      remotePort: remoteTunnelPort,
    });
    await refreshPanel();
  } catch (e) {
    showNotice('error', e instanceof Error ? e.message : String(e));
    await refreshPanel();
  }
}

function wireToolbar() {
  document.getElementById('searchInput')!.addEventListener('input', render);
  document.getElementById('saveGlobalBtn')!.addEventListener('click', async () => {
    try {
      const targetVersionOverride = (document.getElementById('verInput') as HTMLInputElement).value.trim();
      const globalProxy = (document.getElementById('proxyInput') as HTMLInputElement).value.trim() || 'auto';
      const data = await callTool('app_save_settings', { targetVersionOverride, globalProxy });
      if (data) {
        panelState = data as unknown as PanelState;
        render();
        showNotice('info', '全局设置已保存');
      }
    } catch (e) {
      showNotice('error', e instanceof Error ? e.message : String(e));
    }
  });
  document.getElementById('refreshAllBtn')!.addEventListener('click', () => {
    if (!panelState || refreshAllRunning) return;
    refreshAllRunning = true;
    const btn = document.getElementById('refreshAllBtn') as HTMLButtonElement;
    btn.disabled = true;
    const targets = panelState.hosts.filter((h) => !h.isGitHost);
    void runBounded(targets, 3, (h) => runInspect(h.alias)).finally(() => {
      refreshAllRunning = false;
      btn.disabled = false;
    });
  });
  document.getElementById('manualInspectBtn')!.addEventListener('click', async () => {
    const host = (document.getElementById('manualHostInput') as HTMLInputElement).value.trim();
    if (!host) return;
    try {
      await callTool('app_save_settings', { host, hostSettings: { proxyMode: 'none' } });
      await refreshPanel();
      await runInspect(host);
    } catch (e) {
      showNotice('error', e instanceof Error ? e.message : String(e));
    }
  });
  document.getElementById('predownloadX64Btn')!.addEventListener('click', () => void startPreDownload('x64'));
  document.getElementById('predownloadArm64Btn')!.addEventListener('click', () => void startPreDownload('arm64'));
  document.getElementById('pruneCacheBtn')!.addEventListener('click', async () => {
    try {
      await callTool('cache_manage', { action: 'prune' });
      await refreshPanel();
      showNotice('info', '旧缓存已清理');
    } catch (e) {
      showNotice('error', e instanceof Error ? e.message : String(e));
    }
  });
}

let gotInitialResult = false;
app.ontoolinput = () => {};
app.ontoolresult = (result) => {
  gotInitialResult = true;
  if (result.structuredContent) {
    panelState = result.structuredContent as unknown as PanelState;
    syncJobsFromPanelState();
    render();
  }
};
app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function boot() {
  wireToolbar();
  try {
    await app.connect();
    const ctx = app.getHostContext();
    if (ctx?.theme) applyDocumentTheme(ctx.theme);
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

    setTimeout(() => {
      if (!gotInitialResult) void refreshPanel();
    }, 400);
  } catch (e) {
    showNotice('error', `面板连接失败: ${e instanceof Error ? e.message : String(e)}`);
  }
}

void boot();
