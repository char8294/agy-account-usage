import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const root = path.resolve(__dirname, '..');

const cssPath = path.join(root, 'src', 'ui', 'styles.css');
const entryPath = path.join(root, 'src', 'ui', 'app.ts');
const distDir = path.join(root, 'dist');
const outHtmlPath = path.join(distDir, 'dashboard.html');

const [cssRaw, built] = await Promise.all([
  fs.readFile(cssPath, 'utf8'),
  esbuild.build({
    entryPoints: [entryPath],
    bundle: true,
    format: 'esm',
    target: ['es2022'],
    minify: true,
    write: false,
    platform: 'browser',
  }),
]);

if (!built.outputFiles || built.outputFiles.length === 0) {
  throw new Error('esbuild produced no output');
}

const jsCode = built.outputFiles[0].text.replace(/<\/script>/gi, '<\\/script>');
const cssCode = cssRaw.replace(/<\/style>/gi, '<\\/style>');

const html = `<!doctype html>
<html lang="th">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>AGY Usage &amp; Accounts</title>
  <style>${cssCode}</style>
</head>
<body>
  <div id="app"></div>
  <script type="module">${jsCode}</script>
</body>
</html>
`;

await fs.mkdir(distDir, { recursive: true });
await fs.writeFile(outHtmlPath, html, 'utf8');
const bytes = Buffer.byteLength(html, 'utf8');
console.log(`Built ${outHtmlPath} (${(bytes / 1024).toFixed(1)} KiB)`);
