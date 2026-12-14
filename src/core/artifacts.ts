export const DEFAULT_UPDATER_BASE_URL =
  'https://antigravity-hub-auto-updater-974169037036.us-central1.run.app';
export const PUBLIC_ARTIFACT_BASE_URL = 'https://storage.googleapis.com/antigravity-public';

export type ServerArch = 'x64' | 'arm64';
export type ReleaseChannel = 'stable' | 'insiders';

export interface ResolvedArtifact {
  version: string;
  arch: ServerArch;
  channel: ReleaseChannel;
  url: string;
  executionId?: string;
}

/**
 * Exact 20-byte ELF header validation matching Antigravity's bootstrapScript.js `agy_elf_ok`.
 */
export function validateLinuxElfHeader(buf: Buffer, arch: ServerArch): boolean {
  if (buf.length < 20) return false;
  // 0x7f 'E' 'L' 'F', EI_CLASS=2 (64-bit), EI_DATA=1 (little-endian)
  if (
    buf[0] !== 127 ||
    buf[1] !== 69 ||
    buf[2] !== 76 ||
    buf[3] !== 70 ||
    buf[4] !== 2 ||
    buf[5] !== 1
  ) {
    return false;
  }
  if (arch === 'x64') {
    return buf[18] === 62 && buf[19] === 0;
  }
  if (arch === 'arm64') {
    return buf[18] === 183 && buf[19] === 0;
  }
  return false;
}

export async function resolveArtifactUrl(opts: {
  version: string;
  arch: ServerArch;
  channel?: ReleaseChannel;
  customUrl?: string;
  fetchText: (url: string) => Promise<string>;
}): Promise<ResolvedArtifact> {
  const channel: ReleaseChannel = opts.channel ?? 'stable';
  if (opts.customUrl) {
    return {
      version: opts.version,
      arch: opts.arch,
      channel,
      url: opts.customUrl,
    };
  }

  if (channel === 'insiders') {
    const ymlUrl = `${PUBLIC_ARTIFACT_BASE_URL}/insiders/latest-${opts.arch}-linux.yml`;
    const yml = await opts.fetchText(ymlUrl);
    const match = yml.match(/^version:\s*['"]?([^\s'"]+)['"]?/m);
    const insidersVer = match?.[1]?.trim();
    if (!insidersVer) {
      throw new Error(`No version found in insiders channel file: ${ymlUrl}`);
    }
    return {
      version: opts.version,
      arch: opts.arch,
      channel,
      url: `${PUBLIC_ARTIFACT_BASE_URL}/insiders/${insidersVer}/unsigned/language_server-linux-${opts.arch}`,
    };
  }

  const releasesUrl = `${DEFAULT_UPDATER_BASE_URL}/releases`;
  const raw = await opts.fetchText(releasesUrl);
  const releases = JSON.parse(raw) as Array<{ version?: string; execution_id?: string }>;
  const hit = releases.find((r) => r.version === opts.version);
  if (!hit?.execution_id) {
    throw new Error(`Release ${opts.version} not found at ${releasesUrl}`);
  }
  return {
    version: opts.version,
    arch: opts.arch,
    channel,
    executionId: hit.execution_id,
    url: `${PUBLIC_ARTIFACT_BASE_URL}/antigravity-hub/${opts.version}-${hit.execution_id}/unsigned/language_server-linux-${opts.arch}`,
  };
}
