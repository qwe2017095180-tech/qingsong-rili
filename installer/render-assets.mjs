// 使用项目自带 Electron 无头渲染「轻松日程」UI 风格的 Inno Setup 安装器高清位图（多 DPI）
// 用法：electron installer/render-assets.mjs <out-dir>
// 注意：需确保未设置 ELECTRON_RUN_AS_NODE 环境变量。
import electron from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const { app, BrowserWindow } = electron;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.resolve(process.argv[2] || path.join(ROOT, 'dist', 'installer-assets'));
const ICON_PATH = path.join(ROOT, 'public', 'schedule-icon.png');

/** 将 Electron NativeImage (BGRA) 编码为标准 24-bit 无压缩 BMP（正高度、自底向上、4 字节行对齐） */
function nativeImageToBmp24(image, width, height) {
  const resized = image.resize({ width, height, quality: 'best' });
  const bgra = resized.toBitmap();
  const rowStride = Math.ceil((width * 3) / 4) * 4;
  const pixelBytes = rowStride * height;
  const fileSize = 54 + pixelBytes;
  const buf = Buffer.alloc(fileSize);

  // BITMAPFILEHEADER (14 bytes)
  buf.write('BM', 0, 2, 'ascii');
  buf.writeUInt32LE(fileSize, 2);
  buf.writeUInt32LE(0, 6);
  buf.writeUInt32LE(54, 10);

  // BITMAPINFOHEADER (40 bytes)
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(height, 22);
  buf.writeUInt16LE(1, 26); // planes
  buf.writeUInt16LE(24, 28); // bitCount
  buf.writeUInt32LE(0, 30); // BI_RGB
  buf.writeUInt32LE(pixelBytes, 34);
  buf.writeInt32LE(2835, 38); // ~72 DPI
  buf.writeInt32LE(2835, 42);
  buf.writeUInt32LE(0, 46);
  buf.writeUInt32LE(0, 50);

  for (let y = 0; y < height; y++) {
    const srcRow = (height - 1 - y) * width * 4;
    const dstRow = 54 + y * rowStride;
    for (let x = 0; x < width; x++) {
      const s = srcRow + x * 4;
      const d = dstRow + x * 3;
      const a = bgra[s + 3] / 255;
      // 透明区域与白底混合，避免 24-bit BMP 出现黑边
      buf[d] = Math.round(bgra[s] * a + 255 * (1 - a));
      buf[d + 1] = Math.round(bgra[s + 1] * a + 255 * (1 - a));
      buf[d + 2] = Math.round(bgra[s + 2] * a + 255 * (1 - a));
    }
  }
  return buf;
}

function sidebarHtml(iconDataUrl, scale = 1) {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: ${Math.round(164 * scale)}px;
    height: ${Math.round(314 * scale)}px;
    overflow: hidden;
    font-family: "Microsoft YaHei UI", "PingFang SC", sans-serif;
    background: linear-gradient(165deg, #f4f1f1 0%, #eef3fb 55%, #eeedff 100%);
    color: #222222;
  }
  .wrap {
    width: 100%;
    height: 100%;
    padding: ${Math.round(18 * scale)}px ${Math.round(14 * scale)}px ${Math.round(14 * scale)}px;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    position: relative;
  }
  .glow-a {
    position: absolute;
    width: ${Math.round(130 * scale)}px;
    height: ${Math.round(130 * scale)}px;
    border-radius: 50%;
    background: radial-gradient(circle, rgba(59, 135, 214, 0.14) 0%, rgba(59, 135, 214, 0) 70%);
    top: -${Math.round(28 * scale)}px;
    right: -${Math.round(36 * scale)}px;
  }
  .glow-b {
    position: absolute;
    width: ${Math.round(120 * scale)}px;
    height: ${Math.round(120 * scale)}px;
    border-radius: 50%;
    background: radial-gradient(circle, rgba(87, 189, 155, 0.14) 0%, rgba(87, 189, 155, 0) 70%);
    bottom: ${Math.round(16 * scale)}px;
    left: -${Math.round(32 * scale)}px;
  }
  .brand {
    position: relative;
    z-index: 1;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: ${Math.round(6 * scale)}px;
  }
  .icon-box {
    width: ${Math.round(42 * scale)}px;
    height: ${Math.round(42 * scale)}px;
    border-radius: ${Math.round(12 * scale)}px;
    background: #ffffff;
    box-shadow: 0 ${Math.round(3 * scale)}px ${Math.round(10 * scale)}px rgba(28, 25, 25, 0.10);
    border: ${Math.max(1, Math.round(scale))}px solid rgba(34, 34, 34, 0.06);
    padding: ${Math.round(4 * scale)}px;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .icon-box img {
    width: 100%;
    height: 100%;
    border-radius: ${Math.round(8 * scale)}px;
    display: block;
  }
  .title {
    font-size: ${Math.round(16 * scale)}px;
    font-weight: 700;
    color: #222222;
    letter-spacing: ${Math.round(0.3 * scale)}px;
    margin-top: ${Math.round(2 * scale)}px;
  }
  .sub {
    font-size: ${Math.round(9.5 * scale)}px;
    line-height: 1.45;
    color: #6c6464;
  }
  .cards {
    position: relative;
    z-index: 1;
    display: flex;
    flex-direction: column;
    gap: ${Math.round(7 * scale)}px;
    margin: ${Math.round(6 * scale)}px 0;
  }
  .card {
    background: #ffffff;
    border-radius: ${Math.round(10 * scale)}px;
    padding: ${Math.round(7 * scale)}px ${Math.round(9 * scale)}px;
    border: ${Math.max(1, Math.round(scale))}px solid rgba(34, 34, 34, 0.06);
    box-shadow: 0 ${Math.round(2 * scale)}px ${Math.round(7 * scale)}px rgba(28, 25, 25, 0.06);
  }
  .card.agenda {
    background: #8e96ff;
    border-color: #6f78f0;
    color: #ffffff;
  }
  .card-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: ${Math.round(3 * scale)}px;
  }
  .badge {
    font-size: ${Math.round(8 * scale)}px;
    font-weight: 600;
    padding: ${Math.round(1.5 * scale)}px ${Math.round(5 * scale)}px;
    border-radius: 999px;
  }
  .b-sky { background: #ebf3fb; color: #3b87d6; }
  .b-mint { background: #e7f7f0; color: #187753; }
  .b-white { background: rgba(255,255,255,0.24); color: #ffffff; }
  .cd {
    font-size: ${Math.round(7.5 * scale)}px;
    color: #776f6f;
    font-weight: 500;
  }
  .card.agenda .cd { color: rgba(255,255,255,0.92); }
  .ctitle {
    font-size: ${Math.round(9.5 * scale)}px;
    font-weight: 600;
    color: #222222;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .card.agenda .ctitle { color: #ffffff; }
  .foot {
    position: relative;
    z-index: 1;
    display: flex;
    align-items: center;
    gap: ${Math.round(4 * scale)}px;
    background: rgba(255, 255, 255, 0.85);
    border: ${Math.max(1, Math.round(scale))}px solid rgba(59, 135, 214, 0.18);
    border-radius: 999px;
    padding: ${Math.round(4 * scale)}px ${Math.round(8 * scale)}px;
    font-size: ${Math.round(8 * scale)}px;
    color: #2a70b8;
    font-weight: 600;
    align-self: flex-start;
  }
</style>
</head>
<body>
  <div class="wrap">
    <div class="glow-a"></div>
    <div class="glow-b"></div>
    <div class="brand">
      <div class="icon-box"><img src="${iconDataUrl}" alt="" /></div>
      <div class="title">轻松日程</div>
      <div class="sub">把群通知变成清晰的卡片与待办</div>
    </div>
    <div class="cards">
      <div class="card">
        <div class="card-top"><span class="badge b-sky">📘 作业</span><span class="cd">还剩 1 天</span></div>
        <div class="ctitle">软件工程实验报告提交</div>
      </div>
      <div class="card">
        <div class="card-top"><span class="badge b-mint">🎪 活动</span><span class="cd">本周五</span></div>
        <div class="ctitle">设计学院作品展志愿报名</div>
      </div>
      <div class="card agenda">
        <div class="card-top"><span class="badge b-white">⏳ 今日待办</span><span class="cd">✓ 1/2</span></div>
        <div class="ctitle">晚 20:00 自动整理群消息</div>
      </div>
    </div>
    <div class="foot">🔒 本机只读 · 隐私零上传</div>
  </div>
</body>
</html>`;
}

function smallIconHtml(iconDataUrl, w, h) {
  const pad = Math.round(Math.min(w, h) * 0.14);
  const rad = Math.round(Math.min(w, h) * 0.22);
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: ${w}px;
    height: ${h}px;
    overflow: hidden;
    background: #ffffff;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .box {
    width: ${w - pad * 2}px;
    height: ${w - pad * 2}px;
    border-radius: ${rad}px;
    background: #ffffff;
    box-shadow: 0 2px 6px rgba(28, 25, 25, 0.12);
    border: 1px solid rgba(34, 34, 34, 0.06);
    padding: ${Math.max(2, Math.round(w * 0.06))}px;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  img { width: 100%; height: 100%; border-radius: ${Math.max(4, rad - 3)}px; display: block; }
</style>
</head>
<body><div class="box"><img src="${iconDataUrl}" alt="" /></div></body>
</html>`;
}

async function renderToFile(html, width, height, outBmpPath, outPngPath = null) {
  const tmpHtml = path.join(OUT_DIR, `_tmp_${width}x${height}.html`);
  fs.writeFileSync(tmpHtml, html, 'utf8');
  const win = new BrowserWindow({
    width,
    height,
    useContentSize: true,
    show: false,
    frame: false,
    transparent: false,
    paintWhenInitiallyHidden: true,
    backgroundColor: '#ffffff',
    webPreferences: { contextIsolation: true },
  });
  try {
    await win.loadFile(tmpHtml);
    await new Promise((r) => setTimeout(r, 180));
    const img = await win.webContents.capturePage();
    const bmp = nativeImageToBmp24(img, width, height);
    fs.writeFileSync(outBmpPath, bmp);
    if (outPngPath) {
      fs.writeFileSync(outPngPath, img.resize({ width, height, quality: 'best' }).toPNG());
    }
  } finally {
    win.destroy();
    try { fs.unlinkSync(tmpHtml); } catch {}
  }
}

app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-gpu');
// 防止每张图渲染完销毁窗口时触发默认退出
app.on('window-all-closed', () => {});

app.whenReady().then(async () => {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const iconDataUrl = 'data:image/png;base64,' + fs.readFileSync(ICON_PATH).toString('base64');

  const sidebarSpecs = [
    { name: 'wizard-sidebar-100.bmp', scale: 1.0, w: 164, h: 314 },
    { name: 'wizard-sidebar-150.bmp', scale: 1.5, w: 246, h: 471 },
    { name: 'wizard-sidebar-200.bmp', scale: 2.0, w: 328, h: 628, png: 'wizard-sidebar-preview.png' },
  ];
  for (const s of sidebarSpecs) {
    await renderToFile(
      sidebarHtml(iconDataUrl, s.scale),
      s.w,
      s.h,
      path.join(OUT_DIR, s.name),
      s.png ? path.join(OUT_DIR, s.png) : null,
    );
  }

  const smallSpecs = [
    { name: 'wizard-small-100.bmp', w: 55, h: 58 },
    { name: 'wizard-small-150.bmp', w: 83, h: 87 },
    { name: 'wizard-small-200.bmp', w: 110, h: 116 },
  ];
  for (const s of smallSpecs) {
    await renderToFile(smallIconHtml(iconDataUrl, s.w, s.h), s.w, s.h, path.join(OUT_DIR, s.name));
  }

  console.log('ASSETS_OK', OUT_DIR);
  app.quit();
}).catch((err) => {
  console.error(err);
  process.exit(1);
});
