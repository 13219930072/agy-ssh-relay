import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const targetDir = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agy-ssh-relay');

if (process.argv.includes('--uninstall')) {
  if (fs.existsSync(targetDir)) {
    fs.rmSync(targetDir, { recursive: true, force: true });
    console.log(`Uninstalled ${targetDir}`);
  } else {
    console.log(`Not installed: ${targetDir}`);
  }
  process.exit(0);
}

const requiredFiles = [
  'plugin.json',
  'mcp_config.json',
  'README.md',
  path.join('assets', 'logo.svg'),
  path.join('skills', 'agy-ssh-relay', 'SKILL.md'),
  path.join('dist', 'server.mjs'),
  path.join('dist', 'panel.html'),
];

for (const rel of requiredFiles) {
  const src = path.join(root, rel);
  if (!fs.existsSync(src)) {
    throw new Error(`Missing build artifact ${src}. Run npm run build first.`);
  }
}

for (const rel of requiredFiles) {
  const src = path.join(root, rel);
  const dst = path.join(targetDir, rel);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}

console.log(`Installed agy-ssh-relay to ${targetDir}`);
