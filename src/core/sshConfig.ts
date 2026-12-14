import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export interface SshHostEntry {
  alias: string;
  hostName?: string;
  user?: string;
  port?: number;
  identityFile?: string;
  proxyJump?: string;
  isGitHost?: boolean;
  sourceFile: string;
}

const GIT_HOST_NAMES = new Set([
  'github.com',
  'ssh.github.com',
  'gitlab.com',
  'gitee.com',
  'bitbucket.org',
  'codeberg.org',
]);

export function isLikelyGitHost(entry: Pick<SshHostEntry, 'alias' | 'hostName' | 'user'>): boolean {
  const alias = entry.alias.toLowerCase();
  const hostName = (entry.hostName ?? '').toLowerCase();
  if (GIT_HOST_NAMES.has(alias) || GIT_HOST_NAMES.has(hostName)) return true;
  if (entry.user?.toLowerCase() === 'git' && (hostName.includes('git') || alias.includes('git'))) {
    return true;
  }
  return false;
}

function expandTilde(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

function globToRegex(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`);
}

function resolveIncludePaths(pattern: string, baseDir: string): string[] {
  try {
    const expanded = expandTilde(pattern);
    const abs = path.isAbsolute(expanded) ? expanded : path.join(baseDir, expanded);
    if (!abs.includes('*') && !abs.includes('?')) {
      return fs.existsSync(abs) && fs.statSync(abs).isFile() ? [abs] : [];
    }
    const dir = path.dirname(abs);
    const filePattern = path.basename(abs);
    if (!fs.existsSync(dir)) return [];
    const re = globToRegex(filePattern);
    return fs
      .readdirSync(dir)
      .filter((name) => re.test(name))
      .map((name) => path.join(dir, name))
      .filter((p) => {
        try {
          return fs.statSync(p).isFile();
        } catch {
          return false;
        }
      });
  } catch {
    return [];
  }
}

function stripComment(line: string): string {
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') inQuotes = !inQuotes;
    else if (ch === '#' && !inQuotes) return line.slice(0, i);
  }
  return line;
}

function tokenize(line: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if ((ch === ' ' || ch === '\t' || ch === '=') && !inQuotes) {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (cur.length > 0) tokens.push(cur);
  return tokens;
}

export function parseSshConfig(
  configPath = path.join(os.homedir(), '.ssh', 'config'),
  visited = new Set<string>()
): SshHostEntry[] {
  const resolved = path.resolve(configPath);
  if (visited.has(resolved) || !fs.existsSync(resolved)) {
    return [];
  }
  visited.add(resolved);

  const sshDir = path.join(os.homedir(), '.ssh');
  let raw: string;
  try {
    raw = fs.readFileSync(resolved, 'utf8');
  } catch {
    return [];
  }
  const lines = raw.split(/\r?\n/);

  const entries: SshHostEntry[] = [];
  let currentHosts: SshHostEntry[] = [];

  for (const rawLine of lines) {
    const clean = stripComment(rawLine).trim();
    if (!clean) continue;
    const tokens = tokenize(clean);
    if (tokens.length < 2) continue;

    const key = tokens[0].toLowerCase();
    const values = tokens.slice(1);

    if (key === 'include') {
      for (const pat of values) {
        for (const incFile of resolveIncludePaths(pat, sshDir)) {
          entries.push(...parseSshConfig(incFile, visited));
        }
      }
      continue;
    }

    if (key === 'match') {
      currentHosts = [];
      continue;
    }

    if (key === 'host') {
      currentHosts = [];
      for (const alias of values) {
        if (!alias || /[*?!]/.test(alias)) continue;
        const entry: SshHostEntry = { alias, sourceFile: resolved };
        entries.push(entry);
        currentHosts.push(entry);
      }
      continue;
    }

    if (currentHosts.length === 0) continue;
    const val = values.join(' ');
    for (const h of currentHosts) {
      if (key === 'hostname' && !h.hostName) h.hostName = val;
      else if (key === 'user' && !h.user) h.user = val;
      else if (key === 'port' && !h.port) {
        const parsed = Number.parseInt(val, 10);
        if (Number.isFinite(parsed)) h.port = parsed;
      } else if (key === 'identityfile' && !h.identityFile) h.identityFile = val;
      else if (key === 'proxyjump' && !h.proxyJump) h.proxyJump = val;
    }
  }

  // Deduplicate by alias, keeping first definition (OpenSSH first-match-wins semantics)
  const seen = new Set<string>();
  return entries
    .filter((e) => {
      if (seen.has(e.alias)) return false;
      seen.add(e.alias);
      return true;
    })
    .map((e) => ({ ...e, isGitHost: isLikelyGitHost(e) }));
}
