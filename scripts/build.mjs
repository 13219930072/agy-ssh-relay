import * as esbuild from 'esbuild';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDir = path.join(root, 'dist');
fs.mkdirSync(distDir, { recursive: true });

await esbuild.build({
  entryPoints: [path.join(root, 'src', 'server.ts')],
  outfile: path.join(distDir, 'server.mjs'),
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  sourcemap: false,
  banner: {
    js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
  },
});

const stripUnusedZodLocales = {
  name: 'strip-unused-zod-locales',
  setup(build) {
    build.onLoad({ filter: /[\\/]zod[\\/]v4[\\/]locales[\\/]index\.js$/ }, (args) => ({
      contents: 'export { default as en } from "./en.js";',
      resolveDir: path.dirname(args.path),
      loader: 'js',
    }));
  },
};

const uiResult = await esbuild.build({
  entryPoints: [path.join(root, 'src', 'ui', 'panel.ts')],
  bundle: true,
  write: false,
  platform: 'browser',
  target: 'es2022',
  format: 'iife',
  minify: true,
  plugins: [stripUnusedZodLocales],
});

const jsCode = uiResult.outputFiles[0].text;
const cssCode = fs.readFileSync(path.join(root, 'src', 'ui', 'panel.css'), 'utf8');
const htmlTemplate = fs.readFileSync(path.join(root, 'src', 'ui', 'index.html'), 'utf8');

const finalHtml = htmlTemplate
  .replace('/*__INLINE_CSS__*/', () => cssCode)
  .replace('/*__INLINE_JS__*/', () => jsCode);

if (finalHtml.includes('/*__INLINE_CSS__*/') || finalHtml.includes('/*__INLINE_JS__*/')) {
  throw new Error('Failed to inline CSS/JS into dist/panel.html');
}

const outHtmlPath = path.join(distDir, 'panel.html');
fs.writeFileSync(outHtmlPath, finalHtml, 'utf8');

const sizeKb = (Buffer.byteLength(finalHtml, 'utf8') / 1024).toFixed(1);
console.log(`Built dist/server.mjs and dist/panel.html (${sizeKb} KB)`);
