#!/usr/bin/env node
/**
 * 在 macOS 桌面（或指定目录）一键生成原生启动器 App：DevBrain.app。
 * 特点：
 * - 纯原生 macOS .app 包（零 Electron 体积，秒开）；
 * - 纯 Node + iconutil 生成高清 Zinc+Emerald DevBrain 应用图标；
 * - 双击未运行时后台静默拉起 server + web + collector 并打开浏览器；
 * - 运行中再次双击弹出原生控制对话框（打开网页 / 重启服务 / 停止服务）。
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoDir = path.resolve(__dirname, '..');
const ctlScript = path.join(repoDir, 'scripts', 'devbrain-ctl.sh');
const targetAppDir =
  process.argv[2] || path.join(os.homedir(), 'Desktop', 'DevBrain.app');

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

/** 绘制 macOS squircle 风格的 Zinc-900 + Emerald-500 DevBrain 图标 PNG */
function renderIconPng(size) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  const pad = size * 0.08;
  const innerSize = size - pad * 2;
  const cornerR = innerSize * 0.22;
  const cx = (size - 1) / 2;
  const cy = (size - 1) / 2;
  const coreR = innerSize * 0.25;
  const ringOuterR = innerSize * 0.36;
  const ringInnerR = innerSize * 0.3;

  for (let y = 0; y < size; y += 1) {
    const rowStart = y * (size * 4 + 1);
    raw[rowStart] = 0;
    for (let x = 0; x < size; x += 1) {
      const idx = rowStart + 1 + x * 4;
      const lx = x - pad;
      const ly = y - pad;
      if (lx < 0 || ly < 0 || lx > innerSize || ly > innerSize) {
        continue;
      }

      const dxCorner = Math.max(cornerR - lx, 0, lx - (innerSize - cornerR));
      const dyCorner = Math.max(cornerR - ly, 0, ly - (innerSize - cornerR));
      if (dxCorner * dxCorner + dyCorner * dyCorner > cornerR * cornerR) {
        continue;
      }

      const dist = Math.hypot(x - cx, y - cy);
      if (dist <= coreR) {
        // Emerald-500 (#10b981)
        raw[idx] = 16;
        raw[idx + 1] = 185;
        raw[idx + 2] = 129;
        raw[idx + 3] = 255;
      } else if (dist >= ringInnerR && dist <= ringOuterR) {
        // Emerald-700 ring (#047857)
        raw[idx] = 4;
        raw[idx + 1] = 120;
        raw[idx + 2] = 87;
        raw[idx + 3] = 255;
      } else {
        // Zinc-900 (#18181b) 带轻微纵向渐变
        const shade = Math.round(20 + (ly / innerSize) * 10);
        raw[idx] = shade;
        raw[idx + 1] = shade;
        raw[idx + 2] = shade + 4;
        raw[idx + 3] = 255;
      }
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

async function buildIcns(destIcnsPath) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'devbrain-icon-'));
  const iconsetDir = path.join(tmpDir, 'AppIcon.iconset');
  await fs.mkdir(iconsetDir, { recursive: true });

  const specs = [
    ['icon_16x16.png', 16],
    ['icon_16x16@2x.png', 32],
    ['icon_32x32.png', 32],
    ['icon_32x32@2x.png', 64],
    ['icon_128x128.png', 128],
    ['icon_128x128@2x.png', 256],
    ['icon_256x256.png', 256],
    ['icon_256x256@2x.png', 512],
    ['icon_512x512.png', 512],
  ];

  for (const [name, size] of specs) {
    await fs.writeFile(path.join(iconsetDir, name), renderIconPng(size));
  }

  try {
    execFileSync('iconutil', ['-c', 'icns', iconsetDir, '-o', destIcnsPath]);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

async function main() {
  await fs.chmod(ctlScript, 0o755);

  const contentsDir = path.join(targetAppDir, 'Contents');
  const macOsDir = path.join(contentsDir, 'MacOS');
  const resourcesDir = path.join(contentsDir, 'Resources');

  await fs.rm(targetAppDir, { recursive: true, force: true });
  await fs.mkdir(macOsDir, { recursive: true });
  await fs.mkdir(resourcesDir, { recursive: true });

  const infoPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key>
  <string>DevBrain</string>
  <key>CFBundleDisplayName</key>
  <string>DevBrain</string>
  <key>CFBundleIdentifier</key>
  <string>com.devbrain.launcher</string>
  <key>CFBundleVersion</key>
  <string>1.0.0</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0.0</string>
  <key>CFBundleExecutable</key>
  <string>DevBrain</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>LSUIElement</key>
  <true/>
</dict>
</plist>
`;

  const launcherBin = `#!/usr/bin/env bash
exec "${ctlScript}" gui
`;

  await fs.writeFile(path.join(contentsDir, 'Info.plist'), infoPlist, 'utf8');
  const execPath = path.join(macOsDir, 'DevBrain');
  await fs.writeFile(execPath, launcherBin, 'utf8');
  await fs.chmod(execPath, 0o755);

  await buildIcns(path.join(resourcesDir, 'AppIcon.icns'));

  console.log(`Installed macOS launcher: ${targetAppDir}`);
}

await main();
