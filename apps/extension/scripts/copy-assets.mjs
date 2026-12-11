/**
 * 构建后置脚本：将 manifest.json、popup.html、popup.css 复制到 dist/，
 * 并用纯 Node 内置 zlib 生成 16/48/128 三档 Zinc+Emerald PNG 图标，零额外图像库依赖。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const publicDir = path.join(rootDir, 'public');
const distDir = path.join(rootDir, 'dist');
const iconsDir = path.join(distDir, 'icons');

/** 计算标准 PNG CRC32 */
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
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

/** 绘制 DevBrain 圆角深灰底 + 祖母绿核心图标并编码为合法 RGBA PNG */
function generateIconPng(size) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  const radius = size * 0.22;
  const cx = (size - 1) / 2;
  const cy = (size - 1) / 2;
  const innerR = size * 0.26;
  const ringR = size * 0.34;

  for (let y = 0; y < size; y += 1) {
    const rowStart = y * (size * 4 + 1);
    raw[rowStart] = 0; // filter type None
    for (let x = 0; x < size; x += 1) {
      const idx = rowStart + 1 + x * 4;
      // 圆角矩形蒙版
      const dxCorner = Math.max(radius - x, 0, x - (size - 1 - radius));
      const dyCorner = Math.max(radius - y, 0, y - (size - 1 - radius));
      const outsideCorner =
        dxCorner * dxCorner + dyCorner * dyCorner > radius * radius;

      if (outsideCorner) {
        raw[idx] = 0;
        raw[idx + 1] = 0;
        raw[idx + 2] = 0;
        raw[idx + 3] = 0;
        continue;
      }

      const dist = Math.hypot(x - cx, y - cy);
      if (dist <= innerR) {
        // Emerald-500 (#10b981)
        raw[idx] = 16;
        raw[idx + 1] = 185;
        raw[idx + 2] = 129;
        raw[idx + 3] = 255;
      } else if (dist <= ringR) {
        // Subtle Emerald ring (#064e3b)
        raw[idx] = 6;
        raw[idx + 1] = 78;
        raw[idx + 2] = 59;
        raw[idx + 3] = 255;
      } else {
        // Zinc-900 (#18181b)
        raw[idx] = 24;
        raw[idx + 1] = 24;
        raw[idx + 2] = 27;
        raw[idx + 3] = 255;
      }
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

async function main() {
  await fs.mkdir(iconsDir, { recursive: true });
  for (const filename of ['manifest.json', 'popup.html', 'popup.css']) {
    await fs.copyFile(
      path.join(publicDir, filename),
      path.join(distDir, filename),
    );
  }
  for (const size of [16, 48, 128]) {
    await fs.writeFile(
      path.join(iconsDir, `icon${size}.png`),
      generateIconPng(size),
    );
  }
}

await main();
