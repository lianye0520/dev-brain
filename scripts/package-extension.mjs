#!/usr/bin/env node
/**
 * 一键构建并打包 DevBrain 浏览器划词扩展为可分发的 ZIP 压缩包。
 * 输出目录：dist-releases/devbrain-extension-v<version>.zip
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const extDir = path.join(repoRoot, 'apps', 'extension');
const extDistDir = path.join(extDir, 'dist');
const releaseDir = path.join(repoRoot, 'dist-releases');

const manifestPath = path.join(extDir, 'public', 'manifest.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const version = manifest.version || '0.1.0';

if (!fs.existsSync(extDistDir)) {
  throw new Error(
    `Extension dist directory not found: ${extDistDir}. Run "pnpm --filter @devbrain/extension build" first.`,
  );
}

fs.mkdirSync(releaseDir, { recursive: true });
const outZip = path.join(releaseDir, `devbrain-extension-v${version}.zip`);
if (fs.existsSync(outZip)) {
  fs.rmSync(outZip);
}

execFileSync('zip', ['-r', '-q', outZip, '.'], {
  cwd: extDistDir,
  stdio: 'inherit',
});

const sizeKb = (fs.statSync(outZip).size / 1024).toFixed(1);
console.log(`[ext:zip] Created ${path.relative(repoRoot, outZip)} (${sizeKb} KiB)`);
