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
  downloadedAt?: string;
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
    cacheMaxAgeDays?: number;
    recentLogs: Array<{ time: string; level: string; host?: string; message: string }>;
  };
  hosts: HostItem[];
  cache: CacheItem[];
  jobs?: JobSnapshot[];
}

interface HostCardRefs {
  alias: string;
  root: HTMLDivElement;
  badgesEl: HTMLSpanElement;
  metaEl: HTMLDivElement;
  inspectBtn: HTMLButtonElement;
  deployBtn: HTMLButtonElement;
  progressWrap: HTMLDivElement;
  progressFill: HTMLDivElement;
  progressMsg: HTMLSpanElement;
  progressStats: HTMLSpanElement;
  cancelBtn: HTMLButtonElement;
  proxyDetails: HTMLDetailsElement;
  proxySummary: HTMLElement;
  modeSelect: HTMLSelectElement;
  directUrlInput: HTMLInputElement;
  localPortInput: HTMLInputElement;
  remotePortInput: HTMLInputElement;
  applyProxyBtn: HTMLButtonElement;
  toggleTunnelBtn: HTMLButtonElement;
  lastBadgesHtml: string;
  lastMetaText: string;
  lastDeployText: string;
  lastDeployDisabled: boolean | null;
  lastSummaryText: string;
  lastTunnelKey: string;
}

const app = new App({ name: 'AGY SSH Relay', version: '0.1.0' }, {});
let panelState: PanelState | null = null;
const inspections = new Map<string, Inspection | 'loading'>();
const activeJobs = new Map<string, JobSnapshot>(); // keyed by host or '__download__'
const pollingJobs = new Set<string>();
const openProxyPanels = new Set<string>();
const hostDrafts = new Map<string, Partial<HostSettings>>();
const hostCards = new Map<string, HostCardRefs>();
const startingHosts = new Set<string>();
let refreshAllRunning = false;
let currentNotice: { level: 'info' | 'warn' | 'error'; text: string; code?: string } | null = null;
let lastSummaryHtml = '';
let lastCacheHtml = '';
let lastLogsHtml = '';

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

function isJobBusy(job: JobSnapshot | undefined): boolean {
  return Boolean(job && !['done', 'error', 'cancelled'].includes(job.stage));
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

function createHostCard(alias: string): HostCardRefs {
  const root = document.createElement('div');
  root.className = 'host-card';
  root.dataset.host = alias;
  root.innerHTML = `
    <div class="host-head">
      <div>
        <div class="host-title-row">
          <span class="host-alias"></span>
          <span class="host-badges"></span>
        </div>
        <div class="host-meta"></div>
      </div>
      <div class="host-actions">
        <button class="btn btn-secondary btn-sm" data-role="inspect">检测</button>
        <button class="btn btn-primary btn-sm" data-role="deploy"></button>
      </div>
    </div>
    <div class="progress-wrap hidden" data-role="progressWrap">
      <div class="progress-bar-bg"><div class="progress-bar-fill" data-role="progressFill" style="width:0%"></div></div>
      <div class="progress-text">
        <span data-role="progressMsg"></span>
        <span>
          <span data-role="progressStats"></span>
          <button class="btn btn-danger btn-sm hidden" data-role="cancel">取消</button>
        </span>
      </div>
    </div>
    <details class="proxy-panel" data-role="proxyDetails">
      <summary data-role="proxySummary"></summary>
      <div class="proxy-grid">
        <select data-role="proxyMode">
          <option value="none">仅部署后端（不改远端代理）</option>
          <option value="direct_proxy">直连代理 IP（写入 ~/.pam_environment）</option>
          <option value="ssh_reverse_tunnel">独立后台 SSH 反向隧道（不改 ~/.ssh/config）</option>
        </select>
        <input class="inline-input" data-role="directUrl" type="text" placeholder="直连代理 http://IP:7897" />
        <input class="inline-input" style="width:90px" data-role="localPort" type="number" title="本机代理端口" />
        <input class="inline-input" style="width:95px" data-role="remotePort" type="number" title="远端回环端口" />
        <button class="btn btn-secondary btn-sm" data-role="applyProxy">应用并测试</button>
        <button class="btn btn-secondary btn-sm" data-role="toggleTunnel">启动隧道</button>
      </div>
    </details>
  `;

  const aliasEl = root.querySelector('.host-alias') as HTMLSpanElement;
  aliasEl.textContent = alias;

  const refs: HostCardRefs = {
    alias,
    root,
    badgesEl: root.querySelector('.host-badges') as HTMLSpanElement,
    metaEl: root.querySelector('.host-meta') as HTMLDivElement,
    inspectBtn: root.querySelector('[data-role="inspect"]') as HTMLButtonElement,
    deployBtn: root.querySelector('[data-role="deploy"]') as HTMLButtonElement,
    progressWrap: root.querySelector('[data-role="progressWrap"]') as HTMLDivElement,
    progressFill: root.querySelector('[data-role="progressFill"]') as HTMLDivElement,
    progressMsg: root.querySelector('[data-role="progressMsg"]') as HTMLSpanElement,
    progressStats: root.querySelector('[data-role="progressStats"]') as HTMLSpanElement,
    cancelBtn: root.querySelector('[data-role="cancel"]') as HTMLButtonElement,
    proxyDetails: root.querySelector('[data-role="proxyDetails"]') as HTMLDetailsElement,
    proxySummary: root.querySelector('[data-role="proxySummary"]') as HTMLElement,
    modeSelect: root.querySelector('[data-role="proxyMode"]') as HTMLSelectElement,
    directUrlInput: root.querySelector('[data-role="directUrl"]') as HTMLInputElement,
    localPortInput: root.querySelector('[data-role="localPort"]') as HTMLInputElement,
    remotePortInput: root.querySelector('[data-role="remotePort"]') as HTMLInputElement,
    applyProxyBtn: root.querySelector('[data-role="applyProxy"]') as HTMLButtonElement,
    toggleTunnelBtn: root.querySelector('[data-role="toggleTunnel"]') as HTMLButtonElement,
    lastBadgesHtml: '',
    lastMetaText: '',
    lastDeployText: '',
    lastDeployDisabled: null,
    lastSummaryText: '',
    lastTunnelKey: '',
  };

  refs.proxyDetails.addEventListener('toggle', () => {
    if (refs.proxyDetails.open) openProxyPanels.add(alias);
    else openProxyPanels.delete(alias);
  });

  const saveDraft = () => {
    const mode = refs.modeSelect.value as HostSettings['proxyMode'];
    hostDrafts.set(alias, {
      proxyMode: mode,
      directProxyUrl: refs.directUrlInput.value,
      localProxyPort: Number(refs.localPortInput.value) || 7897,
      remoteTunnelPort: Number(refs.remotePortInput.value) || 17897,
    });
    const summaryText = `运行时代理 & 反向隧道（当前模式: ${mode}）`;
    if (refs.lastSummaryText !== summaryText) {
      refs.lastSummaryText = summaryText;
      refs.proxySummary.textContent = summaryText;
    }
  };

  for (const el of [refs.modeSelect, refs.directUrlInput, refs.localPortInput, refs.remotePortInput]) {
    el.addEventListener('change', saveDraft);
    el.addEventListener('input', saveDraft);
  }

  refs.inspectBtn.addEventListener('click', () => void runInspect(alias));
  refs.deployBtn.addEventListener('click', () => void startDeploy(alias));
  refs.cancelBtn.addEventListener('click', () => {
    const jobId = refs.cancelBtn.dataset.cancelJob;
    if (jobId) {
      void callTool('app_cancel_job', { jobId }).catch((e) =>
        showNotice('error', e instanceof Error ? e.message : String(e))
      );
    }
  });
  refs.applyProxyBtn.addEventListener('click', () => void applyHostProxy(alias));
  refs.toggleTunnelBtn.addEventListener('click', () =>
    void toggleTunnel(alias, refs.toggleTunnelBtn.dataset.running === '1')
  );

  return refs;
}

function patchCardJobProgress(refs: HostCardRefs, job: JobSnapshot | undefined) {
  if (!job) {
    refs.progressWrap.classList.add('hidden');
    refs.progressWrap.classList.remove('progress-error');
    return;
  }
  const busy = isJobBusy(job);
  const isErr = job.stage === 'error';
  refs.progressWrap.classList.remove('hidden');
  refs.progressWrap.classList.toggle('progress-error', isErr);
  refs.progressFill.style.width = `${job.percent}%`;
  refs.progressMsg.textContent = isErr ? job.message || job.error || '任务失败' : job.message;
  refs.progressStats.textContent = `${job.percent}% · ${fmtBytes(job.bytes)}/${fmtBytes(job.totalBytes)} · ${fmtBytes(job.speedBps)}/s `;
  refs.cancelBtn.classList.toggle('hidden', !busy);
  refs.cancelBtn.dataset.cancelJob = job.id;
}

function patchDownloadJobProgress(job: JobSnapshot | undefined) {
  const wrap = document.getElementById('downloadProgress');
  if (!wrap) return;
  if (!job) {
    wrap.classList.add('hidden');
    wrap.classList.remove('progress-error');
    return;
  }
  const fill = document.getElementById('dlProgressFill') as HTMLDivElement;
  const msgEl = document.getElementById('dlProgressMsg') as HTMLSpanElement;
  const statsEl = document.getElementById('dlProgressStats') as HTMLSpanElement;
  const cancelBtn = document.getElementById('dlCancelBtn') as HTMLButtonElement;
  const busy = isJobBusy(job);
  const isErr = job.stage === 'error';
  wrap.classList.remove('hidden');
  wrap.classList.toggle('progress-error', isErr);
  fill.style.width = `${job.percent}%`;
  msgEl.textContent = isErr ? job.message || job.error || '任务失败' : job.message;
  statsEl.textContent = `${job.percent}% (${fmtBytes(job.speedBps)}/s) `;
  cancelBtn.classList.toggle('hidden', !busy);
  cancelBtn.dataset.cancelJob = job.id;
}

function updateJobProgress(key: string, job: JobSnapshot | undefined) {
  if (key === '__download__') {
    patchDownloadJobProgress(job);
    return;
  }
  const refs = hostCards.get(key);
  if (!refs) return;
  patchCardJobProgress(refs, job);
  const busy = isJobBusy(job);
  if (refs.lastDeployDisabled !== busy) {
    refs.lastDeployDisabled = busy;
    refs.deployBtn.disabled = busy;
  }
}

function patchHostCard(refs: HostCardRefs, h: HostItem) {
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
  const badgesHtml = `${gitBadge}${badge}${tunnelBadge}`;

  if (refs.lastBadgesHtml !== badgesHtml) {
    refs.lastBadgesHtml = badgesHtml;
    refs.badgesEl.innerHTML = badgesHtml;
  }

  const metaText = `${detailText}${tunnelError && h.tunnel.lastError ? ` · 隧道错误: ${h.tunnel.lastError}` : ''}`;
  if (refs.lastMetaText !== metaText) {
    refs.lastMetaText = metaText;
    refs.metaEl.textContent = metaText;
  }

  const busy = isJobBusy(job);
  const deployText = ins && typeof ins !== 'string' && ins.targetInstalled ? '重新校验/推送' : `一键部署 ${targetVer}`;
  if (refs.lastDeployText !== deployText) {
    refs.lastDeployText = deployText;
    refs.deployBtn.textContent = deployText;
  }
  if (refs.lastDeployDisabled !== busy) {
    refs.lastDeployDisabled = busy;
    refs.deployBtn.disabled = busy;
  }

  patchCardJobProgress(refs, job);

  const draft = hostDrafts.get(h.alias);
  const mode = draft?.proxyMode ?? h.settings.proxyMode;
  const directUrl = draft?.directProxyUrl ?? (h.settings.directProxyUrl || '');
  const localPort = String(draft?.localProxyPort ?? (h.settings.localProxyPort ?? 7897));
  const remotePort = String(draft?.remoteTunnelPort ?? (h.settings.remoteTunnelPort ?? 17897));

  const shouldBeOpen = openProxyPanels.has(h.alias);
  if (refs.proxyDetails.open !== shouldBeOpen) {
    refs.proxyDetails.open = shouldBeOpen;
  }

  const summaryText = `运行时代理 & 反向隧道（当前模式: ${mode}）`;
  if (refs.lastSummaryText !== summaryText) {
    refs.lastSummaryText = summaryText;
    refs.proxySummary.textContent = summaryText;
  }

  // Never overwrite form controls while the user has unsaved edits or active focus/dropdown open.
  if (!draft) {
    if (document.activeElement !== refs.modeSelect && refs.modeSelect.value !== mode) {
      refs.modeSelect.value = mode;
    }
    if (document.activeElement !== refs.directUrlInput && refs.directUrlInput.value !== directUrl) {
      refs.directUrlInput.value = directUrl;
    }
    if (document.activeElement !== refs.localPortInput && refs.localPortInput.value !== localPort) {
      refs.localPortInput.value = localPort;
    }
    if (document.activeElement !== refs.remotePortInput && refs.remotePortInput.value !== remotePort) {
      refs.remotePortInput.value = remotePort;
    }
  }

  const tunnelKey = tunnelRunning ? '1' : '0';
  if (refs.lastTunnelKey !== tunnelKey) {
    refs.lastTunnelKey = tunnelKey;
    refs.toggleTunnelBtn.dataset.running = tunnelKey;
    refs.toggleTunnelBtn.className = `btn ${tunnelRunning ? 'btn-danger' : 'btn-secondary'} btn-sm`;
    refs.toggleTunnelBtn.textContent = tunnelRunning ? '停止隧道' : '启动隧道';
  }
}

function patchSingleHost(host: string) {
  if (!panelState) return;
  const item = panelState.hosts.find((h) => h.alias === host);
  const refs = hostCards.get(host);
  if (item && refs) {
    patchHostCard(refs, item);
  } else {
    renderHostList();
  }
}

function renderHostList() {
  if (!panelState) return;
  const filter = ((document.getElementById('searchInput') as HTMLInputElement).value || '').trim().toLowerCase();
  const hosts = panelState.hosts.filter(
    (h) =>
      !filter ||
      h.alias.toLowerCase().includes(filter) ||
      (h.hostName && h.hostName.toLowerCase().includes(filter))
  );

  const hostListEl = document.getElementById('hostList')!;
  if (hosts.length === 0) {
    for (const refs of hostCards.values()) {
      refs.root.remove();
    }
    if (!hostListEl.querySelector('[data-empty-hosts]')) {
      hostListEl.innerHTML = `<div class="host-card" data-empty-hosts="1">未找到匹配的 SSH 主机，可在上方输入 user@host 添加。</div>`;
    }
    return;
  }

  hostListEl.querySelector('[data-empty-hosts]')?.remove();
  const visibleAliases = new Set(hosts.map((h) => h.alias));

  for (const [alias, refs] of hostCards.entries()) {
    if (!visibleAliases.has(alias)) {
      refs.root.remove();
    }
  }

  hosts.forEach((h, idx) => {
    let refs = hostCards.get(h.alias);
    if (!refs) {
      refs = createHostCard(h.alias);
      hostCards.set(h.alias, refs);
    }
    patchHostCard(refs, h);
    const currentAtIdx = hostListEl.children[idx] ?? null;
    if (currentAtIdx !== refs.root) {
      hostListEl.insertBefore(refs.root, currentAtIdx);
    }
  });
}

function render() {
  if (!panelState) return;
  const verInput = document.getElementById('verInput') as HTMLInputElement;
  const proxyInput = document.getElementById('proxyInput') as HTMLInputElement;
  const cacheDaysInput = document.getElementById('cacheDaysInput') as HTMLInputElement | null;
  if (document.activeElement !== verInput) {
    verInput.value = panelState.state.targetVersionOverride || panelState.localAgy.version || '';
  }
  if (document.activeElement !== proxyInput) {
    proxyInput.value = panelState.state.globalProxy || 'auto';
  }
  if (cacheDaysInput && document.activeElement !== cacheDaysInput) {
    cacheDaysInput.value = String(panelState.state.cacheMaxAgeDays ?? 7);
  }

  const totalCacheBytes = panelState.cache.reduce((s, c) => s + c.size, 0);
  const summaryHtml = `
    <span class="summary-pill">本机 AGY: <b>${esc(panelState.localAgy.version || '未检测到')}</b> (${esc(panelState.localAgy.channel)})</span>
    <span class="summary-pill">目标版本: <b>${esc(panelState.targetVersion || '未设定')}</b></span>
    <span class="summary-pill">实际下载代理: <b>${esc(panelState.detectedProxy.url || '直连')}</b> (${esc(panelState.detectedProxy.source)})</span>
    <span class="summary-pill">本地缓存: <b>${panelState.cache.length}</b> 项 / ${fmtBytes(totalCacheBytes)}</span>
  `;
  if (lastSummaryHtml !== summaryHtml) {
    lastSummaryHtml = summaryHtml;
    document.getElementById('summaryBar')!.innerHTML = summaryHtml;
  }

  renderHostList();
  patchDownloadJobProgress(activeJobs.get('__download__'));

  const maxAgeDays = panelState.state.cacheMaxAgeDays ?? 7;
  const formatCacheAge = (downloadedAt?: string): string => {
    if (!downloadedAt) return '';
    const ts = Date.parse(downloadedAt);
    if (!Number.isFinite(ts)) return '';
    const ageDays = Math.max(0, (Date.now() - ts) / 86_400_000);
    const ageLabel = ageDays < 1 ? '今天' : `${Math.floor(ageDays)} 天前`;
    if (maxAgeDays <= 0) return ` · ${ageLabel}`;
    const remain = maxAgeDays - ageDays;
    return remain <= 0 ? ` · ${ageLabel} · 即将自动清理` : ` · ${ageLabel} · 约 ${Math.ceil(remain)} 天后自动删除`;
  };

  const cacheHtml =
    panelState.cache.length === 0
      ? `<div class="host-meta">暂无本地缓存；点击右上“预下载”或直接部署主机时会自动下载缓存。</div>`
      : panelState.cache
          .map(
            (c) => `<div class="cache-item">
          <div><b>${esc(c.version)}</b> · ${esc(c.arch)} · ${fmtBytes(c.size)} · <code>${esc(c.sha256.slice(0, 12))}</code><span class="host-meta">${esc(formatCacheAge(c.downloadedAt))}</span></div>
          <button class="btn btn-secondary btn-sm" data-del-cache="${esc(c.version)}|${esc(c.arch)}">删除</button>
        </div>`
          )
          .join('');
  if (lastCacheHtml !== cacheHtml) {
    lastCacheHtml = cacheHtml;
    document.getElementById('cacheList')!.innerHTML = cacheHtml;
  }

  const logsHtml = (panelState.state.recentLogs || [])
    .slice()
    .reverse()
    .map(
      (l) =>
        `<div>[${esc(l.time.slice(11, 19))}] [${esc(l.level)}] ${l.host ? `(${esc(l.host)}) ` : ''}${esc(l.message || '(无详细信息)')}</div>`
    )
    .join('');
  if (lastLogsHtml !== logsHtml) {
    lastLogsHtml = logsHtml;
    document.getElementById('logList')!.innerHTML = logsHtml;
  }
}

async function runInspect(host: string) {
  inspections.set(host, 'loading');
  patchSingleHost(host);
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
  patchSingleHost(host);
}

function hydrateActiveJobsFromState() {
  if (!panelState?.jobs) return;
  for (const job of panelState.jobs) {
    if (!isJobBusy(job)) continue;
    const key = job.kind === 'download' ? '__download__' : job.host || job.id;
    activeJobs.set(key, job);
  }
}

function syncJobsFromPanelState() {
  if (!panelState?.jobs) return;
  for (const job of panelState.jobs) {
    if (!isJobBusy(job)) continue;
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
        updateJobProgress(key, job);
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
      updateJobProgress(host, job);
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
      updateJobProgress('__download__', job);
      void pollJob('__download__', job.id);
    }
  } catch (e) {
    showNotice('error', e instanceof Error ? e.message : String(e));
  }
}

async function applyHostProxy(host: string) {
  clearNotice();
  try {
    const refs = hostCards.get(host);
    if (!refs) return;
    const mode = refs.modeSelect.value as 'none' | 'direct_proxy' | 'ssh_reverse_tunnel';
    const directProxyUrl = refs.directUrlInput.value.trim();
    const localProxyPort = Number(refs.localPortInput.value) || 7897;
    const remoteTunnelPort = Number(refs.remotePortInput.value) || 17897;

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
    const refs = hostCards.get(host);
    const localProxyPort = Number(refs?.localPortInput.value) || 7897;
    const remoteTunnelPort = Number(refs?.remotePortInput.value) || 17897;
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
  document.getElementById('searchInput')!.addEventListener('input', renderHostList);
  document.getElementById('saveGlobalBtn')!.addEventListener('click', async () => {
    try {
      const targetVersionOverride = (document.getElementById('verInput') as HTMLInputElement).value.trim();
      const globalProxy = (document.getElementById('proxyInput') as HTMLInputElement).value.trim() || 'auto';
      const data = await callTool('app_save_settings', { targetVersionOverride, globalProxy });
      if (data) {
        panelState = data as unknown as PanelState;
        syncJobsFromPanelState();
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
  document.getElementById('cacheDaysInput')?.addEventListener('change', async (ev) => {
    const input = ev.target as HTMLInputElement;
    const raw = Number(input.value);
    const cacheMaxAgeDays = Number.isFinite(raw) ? Math.max(0, Math.min(90, Math.floor(raw))) : 7;
    input.value = String(cacheMaxAgeDays);
    try {
      const data = await callTool('app_save_settings', { cacheMaxAgeDays });
      if (data) {
        panelState = data as unknown as PanelState;
        syncJobsFromPanelState();
        render();
        showNotice(
          'info',
          cacheMaxAgeDays > 0 ? `已设置本地缓存超过 ${cacheMaxAgeDays} 天自动删除` : '已关闭按天自动清理本地缓存'
        );
      }
    } catch (e) {
      showNotice('error', e instanceof Error ? e.message : String(e));
    }
  });
  document.getElementById('pruneCacheBtn')!.addEventListener('click', async () => {
    try {
      await callTool('cache_manage', { action: 'prune' });
      await refreshPanel();
      showNotice('info', '旧缓存已清理');
    } catch (e) {
      showNotice('error', e instanceof Error ? e.message : String(e));
    }
  });
  document.getElementById('dlCancelBtn')!.addEventListener('click', () => {
    const jobId = (document.getElementById('dlCancelBtn') as HTMLButtonElement).dataset.cancelJob;
    if (jobId) {
      void callTool('app_cancel_job', { jobId }).catch((e) =>
        showNotice('error', e instanceof Error ? e.message : String(e))
      );
    }
  });
  document.getElementById('cacheList')!.addEventListener('click', async (ev) => {
    const btn = (ev.target as HTMLElement | null)?.closest<HTMLButtonElement>('[data-del-cache]');
    if (!btn) return;
    try {
      const [version, arch] = (btn.dataset.delCache || '').split('|');
      await callTool('cache_manage', { action: 'delete', version, arch });
      await refreshPanel();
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
  const preloaded = (window as unknown as { __INITIAL_PANEL_STATE__?: PanelState | null }).__INITIAL_PANEL_STATE__;
  if (preloaded) {
    panelState = preloaded;
    hydrateActiveJobsFromState();
    render();
  }

  try {
    await app.connect();
    const ctx = app.getHostContext();
    if (ctx?.theme) applyDocumentTheme(ctx.theme);
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    syncJobsFromPanelState();

    setTimeout(() => {
      if (!gotInitialResult && !panelState) void refreshPanel();
    }, 150);
  } catch (e) {
    showNotice('error', `面板连接失败: ${e instanceof Error ? e.message : String(e)}`);
  }
}

void boot();
