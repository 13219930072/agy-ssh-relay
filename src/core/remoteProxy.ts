import { runSshScript, validateHost } from './sshExec.js';

export interface ConfigureRemoteProxyResult {
  host: string;
  mode: 'direct_proxy' | 'ssh_reverse_tunnel' | 'clear';
  proxyUrl: string | null;
  pamUserReadenv: boolean;
  verifiedEnvProxy: string;
  googleReachable: boolean;
  httpStatusLine: string;
  sudoFallbackCommand?: string;
}

const BEGIN_MARK = '# >>> agy-ssh-relay >>>';
const END_MARK = '# <<< agy-ssh-relay <<<';

export function parseConnectivityOutput(stdout: string): {
  verifiedEnvProxy: string;
  googleReachable: boolean;
  httpStatusLine: string;
} {
  let verifiedEnvProxy = '';
  const statusLines: string[] = [];
  const extraLines: string[] = [];

  for (const raw of stdout.split(/\r?\n/)) {
    const l = raw.trim();
    if (!l) continue;
    if (l.startsWith('ENV_HTTPS=')) {
      verifiedEnvProxy = l.slice('ENV_HTTPS='.length);
    } else if (l.startsWith('ENV_HTTP=')) {
      // ignore
    } else if (/^HTTP\/\d/i.test(l)) {
      statusLines.push(l);
    } else {
      extraLines.push(l);
    }
  }

  // Filter out the proxy tunnel header ("HTTP/1.x 200 Connection established") to inspect actual upstream status
  const upstreamStatuses = statusLines.filter((l) => !/200\s+Connection\s+established/i.test(l));
  const finalStatus = upstreamStatuses[upstreamStatuses.length - 1] ?? statusLines[statusLines.length - 1] ?? '';

  let googleReachable = false;
  if (upstreamStatuses.length > 0) {
    const codeMatch = finalStatus.match(/^HTTP\/[^\s]+\s+(\d{3})/i);
    const code = codeMatch ? Number(codeMatch[1]) : 0;
    // 2xx / 3xx / 404 (e.g. root endpoint on API host) indicate upstream Google TLS/HTTP succeeded;
    // 407 (proxy auth) and 5xx (502/503/504 proxy tunnel failure) indicate failure.
    googleReachable = code >= 200 && code < 500 && code !== 407;
  }

  const httpStatusLine = finalStatus || extraLines.join(' ').trim();
  return { verifiedEnvProxy, googleReachable, httpStatusLine };
}

export async function configureRemoteProxy(opts: {
  host: string;
  mode: 'direct_proxy' | 'ssh_reverse_tunnel' | 'clear';
  proxyUrl?: string;
  remoteTunnelPort?: number;
  testConnectivity?: boolean;
}): Promise<ConfigureRemoteProxyResult> {
  validateHost(opts.host);
  const effectiveProxy =
    opts.mode === 'clear'
      ? null
      : opts.mode === 'ssh_reverse_tunnel'
        ? `http://127.0.0.1:${opts.remoteTunnelPort ?? 17897}`
        : (opts.proxyUrl ?? '').trim();

  if (opts.mode !== 'clear' && !/^https?:\/\/[^\s'"\\]+$/i.test(effectiveProxy ?? '')) {
    throw new Error(`Invalid proxy URL: ${effectiveProxy}`);
  }

  const block =
    effectiveProxy === null
      ? ''
      : [
          BEGIN_MARK,
          `HTTP_PROXY OVERRIDE=${effectiveProxy}`,
          `HTTPS_PROXY OVERRIDE=${effectiveProxy}`,
          `ALL_PROXY OVERRIDE=${effectiveProxy}`,
          `http_proxy OVERRIDE=${effectiveProxy}`,
          `https_proxy OVERRIDE=${effectiveProxy}`,
          `all_proxy OVERRIDE=${effectiveProxy}`,
          'NO_PROXY OVERRIDE=localhost,127.0.0.1,::1,192.168.0.0/16,10.0.0.0/8,172.16.0.0/12,.tailscale.com,.tailscale.io',
          'no_proxy OVERRIDE=localhost,127.0.0.1,::1,192.168.0.0/16,10.0.0.0/8,172.16.0.0/12,.tailscale.com,.tailscale.io',
          'GODEBUG OVERRIDE=http2client=0',
          END_MARK,
        ].join('\n');

  const updateScript = `
set -e
PAM_FILE="$HOME/.pam_environment"
if [ -f "$PAM_FILE" ] && [ ! -f "$PAM_FILE.bak.agy-ssh-relay" ]; then
  cp "$PAM_FILE" "$PAM_FILE.bak.agy-ssh-relay"
fi
TMP="$PAM_FILE.tmp.$$"
if [ -f "$PAM_FILE" ]; then
  awk '/^${BEGIN_MARK}/{skip=1;next} /^${END_MARK}/{skip=0;next} !skip{print}' "$PAM_FILE" > "$TMP"
else
  : > "$TMP"
fi
${
  block
    ? `cat >> "$TMP" << "AGY_RELAY_EOF"
${block}
AGY_RELAY_EOF`
    : ''
}
if [ -s "$TMP" ]; then
  mv -f "$TMP" "$PAM_FILE"
  chmod 600 "$PAM_FILE"
else
  rm -f "$TMP" "$PAM_FILE"
fi
PAM_READ=0
grep -qE "pam_env\\.so.*user_readenv=1" /etc/pam.d/sshd 2>/dev/null && PAM_READ=1
echo "PAM_READ=$PAM_READ"
`;

  const writeRes = await runSshScript(opts.host, updateScript, { timeoutMs: 20_000 });
  if (writeRes.exitCode !== 0) {
    throw new Error(`更新 ~/.pam_environment 失败: ${writeRes.stderr.trim()}`);
  }
  const pamUserReadenv = writeRes.stdout.includes('PAM_READ=1');

  let verifiedEnvProxy = '';
  let googleReachable = false;
  let httpStatusLine = '';

  if (opts.testConnectivity !== false) {
    const verifyScript = `
echo "ENV_HTTPS=\${HTTPS_PROXY:-}"
echo "ENV_HTTP=\${HTTP_PROXY:-}"
curl -sI -m 8 https://www.google.com 2>&1 | head -n 6
`;
    const verifyRes = await runSshScript(opts.host, verifyScript, { timeoutMs: 20_000 });
    const parsed = parseConnectivityOutput(verifyRes.stdout);
    verifiedEnvProxy = parsed.verifiedEnvProxy;
    googleReachable = parsed.googleReachable;
    httpStatusLine = parsed.httpStatusLine;
  }

  let sudoFallbackCommand: string | undefined;
  if (effectiveProxy && (!pamUserReadenv || verifiedEnvProxy !== effectiveProxy)) {
    sudoFallbackCommand = [
      `grep -vE '^(HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|http_proxy|https_proxy|all_proxy|no_proxy|GODEBUG)=' /etc/environment > /tmp/env.new`,
      `printf 'HTTP_PROXY=${effectiveProxy}\\nHTTPS_PROXY=${effectiveProxy}\\nALL_PROXY=${effectiveProxy}\\nNO_PROXY=localhost,127.0.0.1,::1,192.168.0.0/16,10.0.0.0/8,172.16.0.0/12\\nGODEBUG=http2client=0\\n' >> /tmp/env.new`,
      `grep -q '^PATH=' /tmp/env.new && sudo install -m 644 -o root -g root /tmp/env.new /etc/environment && rm -f /tmp/env.new`,
    ].join(' && ');
  }

  return {
    host: opts.host,
    mode: opts.mode,
    proxyUrl: effectiveProxy,
    pamUserReadenv,
    verifiedEnvProxy,
    googleReachable,
    httpStatusLine,
    sudoFallbackCommand,
  };
}
