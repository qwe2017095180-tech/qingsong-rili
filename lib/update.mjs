import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const REPO = 'qwe2017095180-tech/qingsong-rili';
const REPO_URL = `https://github.com/${REPO}`;
const VERSION = /^v?(\d+)\.(\d+)\.(\d+)$/;

// 全平台（macOS 与 Windows）默认优先走国内加速镜像，失败自动切换备用镜像，最后兜底直连 GitHub。
export const DEFAULT_UPDATE_MIRROR = 'https://gh-proxy.com/';
export const DIRECT_MIRROR_SENTINEL = 'direct';
export const FALLBACK_MIRRORS = [
  'https://gh-proxy.com/',
  'https://gh-proxy.org/',
  'https://ghfast.top/',
];

export const ARCHIVE_ALLOWED_FILES = new Set([
  'server.mjs',
  'mcp-server.mjs',
  'wb-bridge.mjs',
  'version.json',
  'start.bat',
  'start.ps1',
  'start.command',
  'INSTALL_FOR_AI.md',
  'README.md',
  'desktop/main.js',
  'desktop/auto-launch.cjs',
  'desktop/package.json',
  'desktop/package-lock.json',
  'desktop/README.md',
]);

export const ARCHIVE_ALLOWED_DIRS = [
  'lib/',
  'public/',
  'relay/',
  'tools/',
  'desktop/build/',
  'desktop/macos/',
];

export const ARCHIVE_PROTECTED_DIRS = [
  'data/',
  'vendor/',
  'desktop/node_modules/',
  'backups/',
  'logs/',
  '.git/',
];

export const ARCHIVE_PROTECTED_FILES = new Set([
  'lib/WecomReader.exe',
]);

const ARCHIVE_ALLOWED_FILES_LOWER = new Set([...ARCHIVE_ALLOWED_FILES].map((p) => p.toLowerCase()));
const ARCHIVE_ALLOWED_DIRS_LOWER = ARCHIVE_ALLOWED_DIRS.map((p) => p.toLowerCase());
const ARCHIVE_PROTECTED_DIRS_LOWER = ARCHIVE_PROTECTED_DIRS.map((p) => p.toLowerCase());
const ARCHIVE_PROTECTED_FILES_LOWER = new Set([...ARCHIVE_PROTECTED_FILES].map((p) => p.toLowerCase()));

let crcTable = null;
function computeCrc32(buf) {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(buf) >>> 0;
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      crcTable[i] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = crcTable[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

export function normalizeMirrorPrefix(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.toLowerCase() === DIRECT_MIRROR_SENTINEL) return DIRECT_MIRROR_SENTINEL;
  if (!/^https?:\/\//i.test(s)) return '';
  return s.endsWith('/') ? s : `${s}/`;
}

export function applyMirrorPrefix(url, prefix) {
  const norm = normalizeMirrorPrefix(prefix);
  if (!norm || norm === DIRECT_MIRROR_SENTINEL) return url;
  return `${norm}${url}`;
}

function compareVersions(a, b) {
  const left = VERSION.exec(a);
  const right = VERSION.exec(b);
  if (!left || !right) throw new Error('版本号格式有误');
  return left.slice(1).reduce((order, part, i) => order || Math.sign(Number(part) - Number(right[i + 1])), 0);
}

function sleep(ms) {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

export function formatNetworkError(err, fallback = '网络连接失败，请稍后重试') {
  const msg = String(err?.message || err || '');
  const lower = msg.toLowerCase();
  if (err?.name === 'TimeoutError' || lower.includes('timed out') || lower.includes('timeout')) {
    return '连接更新源超时，请检查网络或切换其他加速镜像后重试';
  }
  if (lower.includes('fetch failed') || lower.includes('econnreset') || lower.includes('enotfound') || lower.includes('econnrefused')) {
    return '无法连接更新源，请检查网络、镜像或代理设置后重试';
  }
  const clean = msg.replace(/https?:\/\/\S+/g, '').replace(/\s+/g, ' ').trim();
  return clean ? clean.slice(0, 120) : fallback;
}

function isInsideDir(baseDir, targetPath) {
  const rel = path.relative(path.resolve(baseDir), path.resolve(targetPath));
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function assertSafeZipEntryName(rawName) {
  if (typeof rawName !== 'string' || !rawName) {
    throw new Error('更新包包含空文件路径，已取消更新');
  }
  if (/[\x00-\x1f]/.test(rawName)) {
    throw new Error('更新包包含非法控制字符路径，已取消更新');
  }
  if (/^[a-zA-Z]:/.test(rawName) || rawName.startsWith('/') || rawName.startsWith('\\')) {
    throw new Error(`更新包包含非法绝对路径（${rawName}），已拦截`);
  }
  const normalized = rawName.replace(/\\/g, '/');
  const rawParts = normalized.split('/');
  if (rawParts.some((seg) => seg === '..')) {
    throw new Error(`更新包包含非法路径穿越（${rawName}），已拦截`);
  }
  const isDirectory = normalized.endsWith('/');
  const cleanParts = rawParts.filter((seg) => seg !== '' && seg !== '.');
  if (!isDirectory && cleanParts.length === 0) {
    throw new Error(`更新包包含无效文件路径（${rawName}），已拦截`);
  }
  return {
    name: cleanParts.join('/'),
    isDirectory,
  };
}

export function isProtectedArchivePath(relPath) {
  const lower = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
  if (!lower) return true;
  if (ARCHIVE_PROTECTED_FILES_LOWER.has(lower)) return true;
  for (const prefix of ARCHIVE_PROTECTED_DIRS_LOWER) {
    if (lower === prefix.slice(0, -1) || lower.startsWith(prefix)) return true;
  }
  return false;
}

export function isAllowedArchivePath(relPath) {
  const clean = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!clean || isProtectedArchivePath(clean)) return false;
  const lower = clean.toLowerCase();
  if (ARCHIVE_ALLOWED_FILES_LOWER.has(lower)) return true;
  for (const prefix of ARCHIVE_ALLOWED_DIRS_LOWER) {
    if (lower.startsWith(prefix) && lower.length > prefix.length) return true;
  }
  return false;
}

/**
 * 纯 Node 安全 ZIP 解析与解压器（零外部命令依赖，支持 STORE/DEFLATE 与 Data Descriptor，严格拦截 Zip Slip / symlink / CRC 损坏）
 */
export function parseZipBuffer(buf, { maxEntries = 5000, maxFileSize = 64 * 1024 * 1024, maxTotalSize = 256 * 1024 * 1024 } = {}) {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf);
  if (buf.length < 22 || buf[0] !== 0x50 || buf[1] !== 0x4b || buf[2] !== 0x03 || buf[3] !== 0x04) {
    throw new Error('更新包不是有效的 ZIP 文件（魔数校验失败）');
  }

  // 查找 End of Central Directory (EOCD)
  const minOffset = Math.max(0, buf.length - 22 - 65535);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.length) {
        eocdOffset = i;
        break;
      }
    }
  }
  if (eocdOffset < 0) throw new Error('更新包损坏：缺少 ZIP 中央目录结束记录');

  const diskNum = buf.readUInt16LE(eocdOffset + 4);
  const cdDisk = buf.readUInt16LE(eocdOffset + 6);
  if (diskNum !== 0 || cdDisk !== 0) throw new Error('不支持分卷 ZIP 更新包');

  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error('不支持 ZIP64 格式的更新包');
  }
  if (entryCount > maxEntries) throw new Error('更新包文件数量异常，已取消更新');
  if (cdOffset + cdSize > eocdOffset) throw new Error('更新包损坏：中央目录范围越界');

  const entries = [];
  let pos = cdOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < entryCount; i++) {
    if (pos + 46 > cdOffset + cdSize) throw new Error('更新包损坏：中央目录记录截断');
    if (buf.readUInt32LE(pos) !== 0x02014b50) throw new Error('更新包损坏：中央目录签名无效');

    const versionMadeBy = buf.readUInt16LE(pos + 4);
    const flags = buf.readUInt16LE(pos + 8);
    const method = buf.readUInt16LE(pos + 10);
    const expectedCrc = buf.readUInt32LE(pos + 16);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const uncompressedSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const externalAttr = buf.readUInt32LE(pos + 38);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);

    const recordEnd = pos + 46 + nameLen + extraLen + commentLen;
    if (recordEnd > cdOffset + cdSize) throw new Error('更新包损坏：文件名或附加段越界');
    if ((flags & 0x0001) !== 0) throw new Error('不支持加密 ZIP 更新包');

    const rawName = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos = recordEnd;

    // 拒绝 Unix 符号链接，防止软链逃逸
    if ((versionMadeBy >> 8) === 3) {
      const mode = (externalAttr >>> 16) & 0o170000;
      if (mode === 0o120000) {
        throw new Error(`更新包包含不允许的符号链接（${rawName}），已拦截`);
      }
    }

    const { name, isDirectory } = assertSafeZipEntryName(rawName);
    if (isDirectory) {
      entries.push({ rawName, name, isDirectory: true, data: null });
      continue;
    }

    if (uncompressedSize > maxFileSize) throw new Error(`更新包单文件过大（${name}），已取消更新`);
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > maxTotalSize) throw new Error('更新包解压体积超出安全上限，已取消更新');

    if (localHeaderOffset + 30 > buf.length) throw new Error('更新包损坏：本地文件头越界');
    if (buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error('更新包损坏：本地文件头签名无效');
    }
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buf.length) throw new Error(`更新包损坏：文件数据截断（${name}）`);

    const compressed = buf.subarray(dataStart, dataEnd);
    let data;
    if (method === 0) {
      data = Buffer.from(compressed);
    } else if (method === 8) {
      try {
        data = zlib.inflateRawSync(compressed, { maxOutputLength: maxFileSize });
      } catch {
        throw new Error(`更新包解压失败（${name}）`);
      }
    } else {
      throw new Error(`更新包使用了不支持的压缩算法（method ${method}）`);
    }

    if (data.length !== uncompressedSize) {
      throw new Error(`更新包文件大小校验失败（${name}）`);
    }
    const actualCrc = computeCrc32(data);
    if (actualCrc !== expectedCrc) {
      throw new Error(`更新包文件完整性校验失败（CRC32 不匹配：${name}）`);
    }

    entries.push({ rawName, name, isDirectory: false, data });
  }

  return entries;
}

function stripSingleRootDir(fileEntries) {
  if (!fileEntries.length) return fileEntries;
  const hasRootVersion = fileEntries.some((e) => e.name === 'version.json');
  if (hasRootVersion) return fileEntries;

  const firstSegments = new Set();
  for (const e of fileEntries) {
    const slash = e.name.indexOf('/');
    if (slash <= 0) return fileEntries;
    firstSegments.add(e.name.slice(0, slash));
    if (firstSegments.size > 1) return fileEntries;
  }

  const prefix = `${[...firstSegments][0]}/`;
  return fileEntries
    .map((e) => ({ ...e, name: e.name.slice(prefix.length) }))
    .filter((e) => e.name.length > 0);
}

function defaultAtomicWriteFile(dest, content) {
  const dir = path.dirname(dest);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${dest}.qs-update-${process.pid}-${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content);
  try {
    fs.renameSync(tmp, dest);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    // Windows 下某些被杀软短暂占用的文件 rename 可能报 EPERM，回退直接覆盖写入
    if (process.platform === 'win32' && (err?.code === 'EPERM' || err?.code === 'EBUSY')) {
      fs.writeFileSync(dest, content);
      return;
    }
    throw err;
  }
}

function removeEmptyParentDirs(filePath, stopDir) {
  const stop = path.resolve(stopDir);
  let cur = path.dirname(path.resolve(filePath));
  while (cur !== stop && isInsideDir(stop, cur)) {
    try {
      const items = fs.readdirSync(cur);
      if (items.length > 0) break;
      fs.rmdirSync(cur);
      cur = path.dirname(cur);
    } catch {
      break;
    }
  }
}

export function createUpdater(root, current, fetchRelease = fetch, options = {}) {
  let installed = null;
  let installing = false;
  let prepared = null;
  let inFlightPrepare = null; // { tag, promise }
  let lastCheckResult = null;

  const dataDir = options.dataDir ? path.resolve(options.dataDir) : path.join(root, 'data');
  const stagingDir = path.join(dataDir, '.update-staging');
  const getMirror = typeof options.getMirror === 'function' ? options.getMirror : () => DEFAULT_UPDATE_MIRROR;
  const fallbackMirrors = Array.isArray(options.fallbackMirrors) ? options.fallbackMirrors : FALLBACK_MIRRORS;
  const maxAttempts = Math.max(1, Number(options.maxAttempts) || 2);
  const retryDelayMs = options.retryDelayMs ?? 600;
  const onStatusChange = typeof options.onStatusChange === 'function' ? options.onStatusChange : null;
  const writeFileFn = typeof options.writeFile === 'function' ? options.writeFile : defaultAtomicWriteFile;

  function detectInstallMode() {
    if (fs.existsSync(path.join(root, '.git'))) {
      return { canInstall: true, installMode: 'git' };
    }
    let writable = false;
    if (typeof options.canWriteRoot === 'function') {
      writable = Boolean(options.canWriteRoot());
    } else {
      try {
        fs.accessSync(root, fs.constants.W_OK);
        writable = true;
      } catch {
        writable = false;
      }
    }
    return { canInstall: writable, installMode: 'archive' };
  }

  const initialMode = detectInstallMode();
  const state = {
    state: 'idle', // idle | checking | downloading | ready | installing | installed | error
    current,
    latest: null,
    tag: null,
    notes: '',
    url: null,
    mode: initialMode.installMode,
    canInstall: initialMode.canInstall,
    preparedAt: null,
    error: null,
    restartRequired: false,
  };

  function status() {
    const modeInfo = detectInstallMode();
    return {
      state: state.state,
      current: state.current,
      latest: state.latest,
      tag: state.tag,
      notes: state.notes,
      url: state.url,
      mode: modeInfo.installMode,
      canInstall: modeInfo.canInstall,
      preparedAt: state.preparedAt,
      error: state.error,
      restartRequired: state.restartRequired,
    };
  }

  function updateState(patch, { notify = true } = {}) {
    const modeInfo = detectInstallMode();
    const prevKey = JSON.stringify(state);
    Object.assign(state, patch, { mode: modeInfo.installMode, canInstall: modeInfo.canInstall });
    if (notify && onStatusChange && JSON.stringify(state) !== prevKey) {
      try { onStatusChange(status()); } catch {}
    }
  }

  async function git(...args) {
    const { stdout } = await run('git', args, {
      cwd: root,
      timeout: 120_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      windowsHide: true,
    });
    return stdout.trim();
  }

  /** 返回当前生效的镜像前缀列表（空数组代表用户显式要求优先直连或无可用镜像） */
  function orderedMirrors(explicitMirror) {
    const raw = explicitMirror !== undefined ? explicitMirror : getMirror();
    const configured = normalizeMirrorPrefix(raw);
    const list = [];
    const pushUnique = (m) => {
      const n = normalizeMirrorPrefix(m);
      if (n && n !== DIRECT_MIRROR_SENTINEL && !list.includes(n)) list.push(n);
    };
    if (configured === DIRECT_MIRROR_SENTINEL) {
      return { preferDirect: true, mirrors: fallbackMirrors.map(normalizeMirrorPrefix).filter((m) => m && m !== DIRECT_MIRROR_SENTINEL) };
    }
    if (configured) pushUnique(configured);
    for (const m of fallbackMirrors) pushUnique(m);
    return { preferDirect: false, mirrors: list };
  }

  async function fetchNotesForTag(tag) {
    const rawUrl = `https://raw.githubusercontent.com/${REPO}/${encodeURIComponent(tag)}/version.json`;
    const { preferDirect, mirrors } = orderedMirrors();
    const urls = preferDirect
      ? [rawUrl, ...mirrors.map((m) => applyMirrorPrefix(rawUrl, m))]
      : [...mirrors.map((m) => applyMirrorPrefix(rawUrl, m)), rawUrl];
    for (const url of urls) {
      try {
        const res = await fetchRelease(url, {
          headers: { Accept: 'application/json', 'User-Agent': 'qingsong-rili' },
          signal: AbortSignal.timeout(5_000),
        });
        if (!res.ok) continue;
        const data = await res.json();
        if (typeof data?.notes === 'string') return data.notes;
      } catch {}
    }
    return '';
  }

  /** 通过加速镜像读取仓库 version.json（免代理、免 GitHub API 限流，macOS/Windows 通用） */
  async function releaseFromMirrors(mirrors) {
    const rawUrl = `https://raw.githubusercontent.com/${REPO}/main/version.json`;
    let lastError = null;
    for (const prefix of mirrors) {
      const url = applyMirrorPrefix(rawUrl, prefix);
      try {
        const res = await fetchRelease(url, {
          headers: { Accept: 'application/json', 'User-Agent': 'qingsong-rili' },
          signal: AbortSignal.timeout(8_000),
        });
        if (res.status === 404) return null;
        if (!res.ok) continue;
        const data = await res.json();
        // 兼容直接返回 GitHub Release JSON 的测试 stub
        if (typeof data?.tag_name === 'string') {
          if (data.draft || data.prerelease || !VERSION.test(data.tag_name)) {
            throw new Error('发布页上的稳定版版本号格式有误');
          }
          return { ...data, viaMirror: prefix };
        }
        const ver = String(data?.version || '').trim();
        if (!VERSION.test(ver)) continue;
        const tag = ver.startsWith('v') ? ver : `v${ver}`;
        return {
          tag_name: tag,
          draft: false,
          prerelease: false,
          body: typeof data?.notes === 'string' ? data.notes : '',
          viaMirror: prefix,
        };
      } catch (err) {
        if (err instanceof Error && /版本号格式有误/.test(err.message)) throw err;
        lastError = err;
      }
    }
    if (lastError) throw lastError;
    return undefined; // 表示镜像全部无响应，交由后续直连回退
  }

  async function releaseFromWeb() {
    const response = await fetchRelease(`${REPO_URL}/releases/latest`, {
      redirect: 'manual',
      headers: { Accept: 'text/html', 'User-Agent': 'qingsong-rili' },
      signal: AbortSignal.timeout(12_000),
    });
    if (response.status === 404) return null;
    if (response.status === 403 || response.status === 429) {
      throw new Error('GitHub 接口请求受限，请稍后再试');
    }
    const target = response.headers?.get?.('location') || response.url || '';
    const tagMatch = /\/releases\/tag\/([^/?#]+)/.exec(target);
    if (tagMatch) {
      const tag = decodeURIComponent(tagMatch[1]);
      if (!VERSION.test(tag)) throw new Error('发布页上的稳定版版本号格式有误');
      const body = await fetchNotesForTag(tag);
      return { tag_name: tag, draft: false, prerelease: false, body };
    }
    if ((response.status >= 300 && response.status < 400 && /\/releases\/?$/.test(target))
      || (response.ok && /\/releases\/?$/.test(target))) {
      return null;
    }
    throw new Error(response.ok ? '发布页解析失败' : `GitHub 返回 HTTP ${response.status}`);
  }

  async function releaseFromGitHubDirect() {
    let lastError;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const response = await fetchRelease(`https://api.github.com/repos/${REPO}/releases/latest`, {
          headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'qingsong-rili' },
          signal: AbortSignal.timeout(12_000),
        });
        if (response.status === 404) return null;
        if (response.status === 403 || response.status === 429) {
          return await releaseFromWeb();
        }
        if (!response.ok) throw new Error(`GitHub 返回 HTTP ${response.status}`);
        const data = await response.json();
        if (data.draft || data.prerelease || !VERSION.test(data.tag_name)) {
          throw new Error('发布页上的稳定版版本号格式有误');
        }
        return data;
      } catch (err) {
        lastError = err;
        // Non-network validation / HTTP status errors should not be retried blindly.
        if (err instanceof Error && /版本号格式有误|请求受限|发布页解析失败|HTTP 4/.test(err.message)) {
          throw err;
        }
        if (attempt < maxAttempts) await sleep(retryDelayMs * attempt);
      }
    }
    throw lastError;
  }

  async function release() {
    const { preferDirect, mirrors } = orderedMirrors();
    let mirrorErr = null;

    if (!preferDirect && mirrors.length) {
      try {
        const mirrored = await releaseFromMirrors(mirrors);
        if (mirrored !== undefined) return mirrored;
      } catch (err) {
        if (err instanceof Error && /版本号格式有误/.test(err.message)) throw err;
        mirrorErr = err;
      }
    }

    try {
      return await releaseFromGitHubDirect();
    } catch (directErr) {
      if (directErr instanceof Error && /版本号格式有误|请求受限|发布页解析失败|HTTP 4/.test(directErr.message)) {
        throw directErr;
      }
      // 直连优先模式下如果失败，再尝试镜像回退
      if (preferDirect && mirrors.length) {
        try {
          const mirrored = await releaseFromMirrors(mirrors);
          if (mirrored !== undefined) return mirrored;
        } catch {}
      }
      throw new Error(formatNetworkError(directErr || mirrorErr, '检查更新失败，请检查网络连接'));
    }
  }

  function candidateRemotes(explicitMirror) {
    const { preferDirect, mirrors } = orderedMirrors(explicitMirror);
    const base = `${REPO_URL}.git`;
    const mirroredUrls = mirrors.map((prefix) => applyMirrorPrefix(base, prefix));
    if (preferDirect) {
      return [base, ...mirroredUrls];
    }
    // 默认：镜像优先，最后兜底直连 GitHub
    return [...mirroredUrls, base];
  }

  function candidateArchiveUrls(baseUrl, explicitMirror) {
    const { preferDirect, mirrors } = orderedMirrors(explicitMirror);
    const mirrored = mirrors.map((prefix) => applyMirrorPrefix(baseUrl, prefix));
    return preferDirect ? [baseUrl, ...mirrored] : [...mirrored, baseUrl];
  }

  async function fetchTagWithFallback(tag, ref, explicitMirror) {
    const remotes = candidateRemotes(explicitMirror);
    for (const remoteUrl of remotes) {
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          await git('fetch', '--no-tags', remoteUrl, `+refs/tags/${tag}:${ref}`);
          return await git('rev-parse', `${ref}^{commit}`);
        } catch {
          if (attempt < maxAttempts) await sleep(retryDelayMs * attempt);
        }
      }
    }
    throw new Error('下载更新失败，请检查网络或在「设置 → 系统」里切换其他加速镜像后重试');
  }

  async function downloadArchiveWithFallback(tag, version, explicitMirror) {
    const assetBase = `${REPO_URL}/releases/download/${encodeURIComponent(tag)}/qingsong-rili-${version}.zip`;
    const sourceBase = `${REPO_URL}/archive/refs/tags/${encodeURIComponent(tag)}.zip`;
    const sources = [
      { kind: 'asset', baseUrl: assetBase },
      { kind: 'source', baseUrl: sourceBase },
    ];
    let lastErr = null;

    for (const src of sources) {
      const urls = candidateArchiveUrls(src.baseUrl, explicitMirror);
      for (const url of urls) {
        let saw404 = false;
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
          try {
            const res = await fetchRelease(url, {
              headers: { Accept: 'application/zip, application/octet-stream, */*', 'User-Agent': 'qingsong-rili' },
              signal: AbortSignal.timeout(60_000),
            });
            if (res.status === 404) {
              saw404 = true;
              break;
            }
            if (!res.ok) {
              lastErr = new Error(`更新源返回 HTTP ${res.status}`);
              if (attempt < maxAttempts) await sleep(retryDelayMs * attempt);
              continue;
            }
            const buf = Buffer.from(await res.arrayBuffer());
            if (buf.length < 22 || buf[0] !== 0x50 || buf[1] !== 0x4b || buf[2] !== 0x03 || buf[3] !== 0x04) {
              lastErr = new Error('下载到的更新包不是有效的 ZIP 文件');
              break;
            }
            return { buf, url, kind: src.kind };
          } catch (err) {
            lastErr = err;
            if (attempt < maxAttempts) await sleep(retryDelayMs * attempt);
          }
        }
        // Release 资产返回 404 时立即回退到 GitHub tag 源码压缩包，无需把所有镜像再 404 一遍
        if (saw404 && src.kind === 'asset') break;
      }
    }
    throw new Error(lastErr ? formatNetworkError(lastErr, '下载更新包失败，请检查网络或切换加速镜像后重试')
      : '下载更新包失败，请检查网络或切换加速镜像后重试');
  }

  async function ensureGitClean() {
    if (await git('status', '--porcelain', '--untracked-files=no')) {
      throw new Error('程序目录有未提交的代码修改，请先处理后再更新');
    }
  }

  async function isPreparedStillValid(targetTag) {
    if (!prepared || prepared.tag !== targetTag) return false;
    if (prepared.mode === 'git') {
      try {
        if (!fs.existsSync(path.join(root, '.git'))) return false;
        if (await git('status', '--porcelain', '--untracked-files=no')) return false;
        const head = await git('rev-parse', 'HEAD');
        if (head !== prepared.head) return false;
        const commit = await git('rev-parse', `${prepared.ref}^{commit}`);
        return commit === prepared.commit;
      } catch {
        return false;
      }
    }
    if (prepared.mode === 'archive') {
      try {
        const versionPath = path.join(prepared.extractDir, 'version.json');
        if (!fs.existsSync(versionPath)) return false;
        const parsed = JSON.parse(fs.readFileSync(versionPath, 'utf8'));
        return String(parsed?.version || '').trim() === prepared.latest;
      } catch {
        return false;
      }
    }
    return false;
  }

  function safeTagDirName(tag) {
    return String(tag).replace(/[^a-zA-Z0-9._-]/g, '_');
  }

  function cleanOldStaging(keepNames = []) {
    try {
      if (!fs.existsSync(stagingDir)) return;
      const keep = new Set(keepNames);
      for (const name of fs.readdirSync(stagingDir)) {
        if (keep.has(name)) continue;
        fs.rmSync(path.join(stagingDir, name), { recursive: true, force: true });
      }
      if (keep.size === 0 && fs.readdirSync(stagingDir).length === 0) {
        fs.rmdirSync(stagingDir);
      }
    } catch {}
  }

  async function check() {
    if (installed) return { current, latest: installed, restartRequired: true };
    const preserveReady = state.state === 'ready' && prepared;
    if (!preserveReady && state.state !== 'downloading' && state.state !== 'installing') {
      updateState({ state: 'checking', error: null });
    }
    try {
      const remote = await release();
      if (!remote) {
        if (!preserveReady) {
          updateState({ state: 'idle', latest: null, tag: null, notes: '', url: null, error: null });
        }
        return { current, latest: null, hasUpdate: false };
      }
      const latest = remote.tag_name.replace(/^v/, '');
      const hasUpdate = compareVersions(latest, current) > 0;
      const modeInfo = detectInstallMode();
      const result = {
        current,
        latest,
        tag: remote.tag_name,
        hasUpdate,
        notes: typeof remote.body === 'string' ? remote.body : '',
        url: `${REPO_URL}/releases/tag/${remote.tag_name}`,
        canInstall: modeInfo.canInstall,
        installMode: modeInfo.installMode,
        viaMirror: remote.viaMirror || null,
      };
      lastCheckResult = result;
      if (preserveReady && prepared.tag === result.tag) {
        updateState({
          notes: result.notes || state.notes,
          url: result.url,
          error: null,
        });
      } else if (!preserveReady && state.state === 'checking') {
        updateState({
          state: 'idle',
          latest: result.latest,
          tag: result.tag,
          notes: result.notes,
          url: result.url,
          error: null,
        });
      }
      return result;
    } catch (err) {
      if (!preserveReady && state.state === 'checking') {
        updateState({ state: 'idle', error: null }, { notify: false });
      }
      throw err;
    }
  }

  async function prepareGit(tag, expectedLatest, { mirror }) {
    await ensureGitClean();
    const head = await git('rev-parse', 'HEAD');
    const ref = `refs/qingsong/update/${tag}`;
    const commit = await fetchTagWithFallback(tag, ref, mirror);
    let targetMeta;
    try {
      targetMeta = JSON.parse(await git('show', `${commit}:version.json`));
    } catch {
      throw new Error('更新包缺少有效的 version.json');
    }
    if (String(targetMeta?.version || '').trim() !== expectedLatest) {
      throw new Error('发布标签与程序版本不一致');
    }
    await ensureGitClean();
    if (await git('rev-parse', 'HEAD') !== head) {
      throw new Error('本地代码已发生变化，请重新检查');
    }
    if (await git('diff', '--name-only', head, commit, '--', 'data/')) {
      throw new Error('更新包包含本机数据目录的改动，已取消更新');
    }
    const notes = (lastCheckResult?.tag === tag && lastCheckResult.notes)
      || (typeof targetMeta?.notes === 'string' ? targetMeta.notes : '')
      || '';
    const url = `${REPO_URL}/releases/tag/${tag}`;
    const preparedAt = Date.now();
    prepared = {
      mode: 'git',
      tag,
      latest: expectedLatest,
      commit,
      head,
      ref,
      notes,
      url,
      preparedAt,
    };
    updateState({
      state: 'ready',
      latest: expectedLatest,
      tag,
      notes,
      url,
      preparedAt,
      error: null,
      restartRequired: false,
    });
    return status();
  }

  async function prepareArchive(tag, expectedLatest, { mirror }) {
    const modeInfo = detectInstallMode();
    if (!modeInfo.canInstall) {
      throw new Error('当前程序目录不可写，请从发布页下载新版');
    }
    const { buf } = await downloadArchiveWithFallback(tag, expectedLatest, mirror);

    const tagDirName = safeTagDirName(tag);
    const tagStagingDir = path.join(stagingDir, tagDirName);
    const partPath = path.join(tagStagingDir, 'package.zip.part');
    const zipPath = path.join(tagStagingDir, 'package.zip');
    const extractDir = path.join(tagStagingDir, 'extracted');

    fs.mkdirSync(tagStagingDir, { recursive: true });
    try {
      fs.writeFileSync(partPath, buf);
      // 再次验证落盘魔数后原子重命名
      const fd = fs.openSync(partPath, 'r');
      const magic = Buffer.alloc(4);
      try {
        fs.readSync(fd, magic, 0, 4, 0);
      } finally {
        fs.closeSync(fd);
      }
      if (magic[0] !== 0x50 || magic[1] !== 0x4b || magic[2] !== 0x03 || magic[3] !== 0x04) {
        throw new Error('更新包魔数校验失败');
      }
      fs.renameSync(partPath, zipPath);

      // 纯 Node 安全解析并校验 Zip Slip / symlink / CRC32
      const rawEntries = parseZipBuffer(buf);
      const nonMacFiles = rawEntries.filter((e) => !e.isDirectory && !e.name.startsWith('__MACOSX/') && path.posix.basename(e.name) !== '.DS_Store');
      const fileEntries = stripSingleRootDir(nonMacFiles);
      if (!fileEntries.length) {
        throw new Error('更新包为空，已取消更新');
      }

      // 严格拦截包含 data/ 文件覆写的更新包
      for (const entry of fileEntries) {
        const lower = entry.name.toLowerCase();
        if (lower === 'data' || lower.startsWith('data/')) {
          throw new Error('更新包包含本机数据目录的改动，已取消更新');
        }
      }

      // 校验 version.json 存在且与目标版本一致
      const versionEntry = fileEntries.find((e) => e.name === 'version.json');
      if (!versionEntry) {
        throw new Error('更新包缺少 version.json，已取消更新');
      }
      let targetMeta;
      try {
        targetMeta = JSON.parse(versionEntry.data.toString('utf8'));
      } catch {
        throw new Error('更新包中的 version.json 格式无效');
      }
      if (String(targetMeta?.version || '').trim() !== expectedLatest) {
        throw new Error('发布标签与程序版本不一致');
      }

      // 筛选受控程序白名单文件（二次排除受保护路径）
      const allowedFiles = fileEntries.filter((e) => isAllowedArchivePath(e.name));
      if (!allowedFiles.some((e) => e.name === 'version.json')) {
        throw new Error('更新包缺少受控程序文件');
      }

      // 安全解压到暂存目录
      fs.rmSync(extractDir, { recursive: true, force: true });
      fs.mkdirSync(extractDir, { recursive: true });
      const stagedPaths = [];
      for (const entry of allowedFiles) {
        const outPath = path.resolve(extractDir, entry.name);
        if (!isInsideDir(extractDir, outPath)) {
          throw new Error(`更新包路径越界（${entry.name}），已拦截`);
        }
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, entry.data);
        stagedPaths.push(entry.name);
      }

      // 解压后二次校验 version.json
      const extractedMeta = JSON.parse(fs.readFileSync(path.join(extractDir, 'version.json'), 'utf8'));
      if (String(extractedMeta?.version || '').trim() !== expectedLatest) {
        throw new Error('解压后的版本号校验不一致');
      }

      const notes = (lastCheckResult?.tag === tag && lastCheckResult.notes)
        || (typeof targetMeta?.notes === 'string' ? targetMeta.notes : '')
        || '';
      const url = `${REPO_URL}/releases/tag/${tag}`;
      const preparedAt = Date.now();

      prepared = {
        mode: 'archive',
        tag,
        latest: expectedLatest,
        tagDirName,
        tagStagingDir,
        zipPath,
        extractDir,
        files: stagedPaths,
        notes,
        url,
        preparedAt,
      };
      cleanOldStaging([tagDirName]);
      updateState({
        state: 'ready',
        latest: expectedLatest,
        tag,
        notes,
        url,
        preparedAt,
        error: null,
        restartRequired: false,
      });
      return status();
    } catch (err) {
      try { fs.rmSync(partPath, { force: true }); } catch {}
      try { fs.rmSync(extractDir, { recursive: true, force: true }); } catch {}
      throw err;
    }
  }

  async function prepare(tag, { mirror, silent = false } = {}) {
    if (installed) {
      return status();
    }
    if (installing) {
      throw new Error('更新正在进行，请稍候');
    }

    let targetTag = typeof tag === 'string' && tag.trim() ? tag.trim() : null;
    if (!targetTag) {
      const checked = await check();
      if (!checked.hasUpdate || !checked.tag) {
        throw new Error('当前已是最新版本');
      }
      targetTag = checked.tag;
    }
    if (!VERSION.test(targetTag)) {
      throw new Error('版本号格式有误');
    }
    const expectedLatest = targetTag.replace(/^v/, '');
    if (compareVersions(expectedLatest, current) <= 0) {
      throw new Error('目标版本不高于当前版本');
    }

    // 同 tag 并发重入复用同一 Promise
    if (inFlightPrepare) {
      if (inFlightPrepare.tag === targetTag) {
        return inFlightPrepare.promise;
      }
      throw new Error('正在预下载其他版本的更新，请稍候');
    }

    // 已为同 tag 预下载且本地校验依然有效，直接复用缓存
    if (await isPreparedStillValid(targetTag)) {
      updateState({
        state: 'ready',
        latest: prepared.latest,
        tag: prepared.tag,
        notes: prepared.notes,
        url: prepared.url,
        preparedAt: prepared.preparedAt,
        error: null,
        restartRequired: false,
      });
      return status();
    }

    const modeInfo = detectInstallMode();
    const prevSnapshot = { ...state };
    const work = (async () => {
      updateState({
        state: 'downloading',
        latest: expectedLatest,
        tag: targetTag,
        notes: (lastCheckResult?.tag === targetTag ? lastCheckResult.notes : state.notes) || '',
        url: `${REPO_URL}/releases/tag/${targetTag}`,
        error: null,
      });
      try {
        if (modeInfo.installMode === 'git') {
          return await prepareGit(targetTag, expectedLatest, { mirror });
        }
        return await prepareArchive(targetTag, expectedLatest, { mirror });
      } catch (err) {
        if (silent) {
          // 后台静默预下载失败不污染 UI 为醒目红错；若先前已有其他有效 ready 则还原，否则回 idle
          if (prevSnapshot.state === 'ready' && prepared) {
            updateState(prevSnapshot, { notify: false });
          } else {
            updateState({ state: 'idle', error: null }, { notify: false });
          }
        } else {
          updateState({
            state: 'error',
            error: err?.message || '预下载更新失败',
          });
        }
        throw err;
      }
    })();

    inFlightPrepare = { tag: targetTag, promise: work };
    try {
      return await work;
    } finally {
      if (inFlightPrepare?.promise === work) inFlightPrepare = null;
    }
  }

  async function applyPreparedGit() {
    const p = prepared;
    await ensureGitClean();
    if (await git('rev-parse', 'HEAD') !== p.head) {
      throw new Error('本地代码已发生变化，请重新检查');
    }
    const commit = await git('rev-parse', `${p.ref}^{commit}`);
    if (commit !== p.commit) {
      throw new Error('预下载的更新缓存已失效，请重新检查');
    }
    if (await git('diff', '--name-only', p.head, commit, '--', 'data/')) {
      throw new Error('更新包包含本机数据目录的改动，已取消安装');
    }
    try {
      await git('merge', '--ff-only', '--no-overwrite-ignore', commit);
    } catch {
      throw new Error('本地代码与发布版存在冲突，无法直接更新');
    }
    return p.latest;
  }

  async function applyPreparedArchive() {
    const p = prepared;
    const modeInfo = detectInstallMode();
    if (!modeInfo.canInstall) {
      throw new Error('当前程序目录不可写，请从发布页下载新版');
    }

    // 双重校验待写入文件列表，并把 version.json 放最后写入
    const files = (p.files || []).filter((rel) => isAllowedArchivePath(rel) && !isProtectedArchivePath(rel));
    if (!files.includes('version.json')) {
      throw new Error('预下载缓存缺少 version.json，请重新检查');
    }
    const ordered = [
      ...files.filter((rel) => rel !== 'version.json'),
      'version.json',
    ];

    const backupDirName = `backup-${Date.now()}-${process.pid}`;
    const backupDir = path.join(stagingDir, backupDirName);
    fs.mkdirSync(backupDir, { recursive: true });

    const touched = [];
    try {
      // 阶段 1：先校验路径并备份将被覆盖的现有文件
      const plan = [];
      for (const rel of ordered) {
        const src = path.resolve(p.extractDir, rel);
        const dest = path.resolve(root, rel);
        if (!isInsideDir(p.extractDir, src) || !isInsideDir(root, dest)) {
          throw new Error(`非法目标路径（${rel}），已取消更新`);
        }
        if (!fs.existsSync(src)) {
          throw new Error(`预下载文件缺失（${rel}），请重新检查`);
        }
        const existed = fs.existsSync(dest);
        const backupPath = path.join(backupDir, rel);
        if (existed) {
          fs.mkdirSync(path.dirname(backupPath), { recursive: true });
          fs.copyFileSync(dest, backupPath);
        }
        plan.push({ rel, src, dest, existed, backupPath });
      }

      // 阶段 2：逐文件写入
      for (const step of plan) {
        const content = fs.readFileSync(step.src);
        touched.push(step);
        fs.mkdirSync(path.dirname(step.dest), { recursive: true });
        writeFileFn(step.dest, content, step.rel);
      }
    } catch (writeErr) {
      // 阶段 3：任何失败都完整回滚
      let rollbackFailed = null;
      for (let i = touched.length - 1; i >= 0; i--) {
        const step = touched[i];
        try {
          if (step.existed) {
            fs.mkdirSync(path.dirname(step.dest), { recursive: true });
            fs.copyFileSync(step.backupPath, step.dest);
          } else {
            fs.rmSync(step.dest, { force: true });
            removeEmptyParentDirs(step.dest, root);
          }
        } catch (rbErr) {
          rollbackFailed = rbErr;
        }
      }
      if (!rollbackFailed) {
        try { fs.rmSync(backupDir, { recursive: true, force: true }); } catch {}
      }
      const baseMsg = writeErr?.message || '写入更新文件失败';
      throw new Error(rollbackFailed
        ? `应用更新失败且部分文件回滚异常（备份保留在 ${backupDir}）：${baseMsg}`
        : `应用更新失败，已自动回滚到原版本：${baseMsg}`);
    }

    // 阶段 4：全部写入成功后清理备份和暂存
    cleanOldStaging([]);
    return p.latest;
  }

  async function apply(tag, { mirror } = {}) {
    if (installed) {
      return { ok: true, current, latest: installed, restartRequired: true, mode: detectInstallMode().installMode };
    }
    if (installing) {
      throw new Error('更新正在进行，请稍候');
    }

    let targetTag = typeof tag === 'string' && tag.trim() ? tag.trim() : (prepared?.tag || null);
    if (!targetTag) {
      const checked = await check();
      if (!checked.hasUpdate || !checked.tag) {
        throw new Error('当前已是最新版本');
      }
      targetTag = checked.tag;
    }

    // 若尚未为该 tag 预下载，自动先 prepare；若是 Git 模式已为该 tag 预下载，则直接在本地复检（避免离线时因本地脏改动误触发重新拉取）
    const reuseGitPrepared = Boolean(prepared && prepared.mode === 'git' && prepared.tag === targetTag);
    if (!reuseGitPrepared && !(await isPreparedStillValid(targetTag))) {
      await prepare(targetTag, { mirror });
    }

    installing = true;
    const mode = prepared.mode;
    updateState({
      state: 'installing',
      latest: prepared.latest,
      tag: prepared.tag,
      error: null,
    });

    try {
      const newVersion = mode === 'git'
        ? await applyPreparedGit()
        : await applyPreparedArchive();
      installed = newVersion;
      const doneNotes = prepared.notes;
      const doneUrl = prepared.url;
      const doneTag = prepared.tag;
      prepared = null;
      updateState({
        state: 'installed',
        latest: installed,
        tag: doneTag,
        notes: doneNotes,
        url: doneUrl,
        error: null,
        restartRequired: true,
      });
      return { ok: true, current, latest: installed, restartRequired: true, mode };
    } catch (err) {
      updateState({
        state: 'error',
        error: err?.message || '安装更新失败',
      });
      throw err;
    } finally {
      installing = false;
    }
  }

  async function install(tag, { mirror } = {}) {
    if (installed) return { current, latest: installed, restartRequired: true };
    const modeInfo = detectInstallMode();
    if (modeInfo.installMode === 'archive') {
      if (!modeInfo.canInstall) throw new Error('当前程序目录不可写，请从发布页下载新版');
      if (installing) throw new Error('更新正在进行，请稍候');
      const latest = await check();
      if (!latest.hasUpdate || tag !== latest.tag) throw new Error('可用版本已变化，请重新检查');
      const applied = await apply(tag, { mirror });
      return { current, latest: applied.latest, restartRequired: true };
    }

    if (installing) throw new Error('更新正在进行，请稍候');
    installing = true;
    try {
      const latest = await check();
      if (!latest.hasUpdate || tag !== latest.tag) throw new Error('可用版本已变化，请重新检查');
      await ensureGitClean();
      const head = await git('rev-parse', 'HEAD');
      const ref = 'refs/qingsong/update/' + latest.tag;
      updateState({ state: 'downloading', latest: latest.latest, tag: latest.tag, notes: latest.notes, url: latest.url, error: null });
      const commit = await fetchTagWithFallback(latest.tag, ref, mirror);
      const target = JSON.parse(await git('show', commit + ':version.json'));
      if (target.version !== latest.latest) throw new Error('发布标签与程序版本不一致');
      await ensureGitClean();
      if (await git('rev-parse', 'HEAD') !== head) throw new Error('本地代码已发生变化，请重新检查');
      if (await git('diff', '--name-only', head, commit, '--', 'data/')) {
        throw new Error('更新包包含本机数据目录的改动，已取消安装');
      }
      updateState({ state: 'installing', latest: latest.latest, tag: latest.tag, error: null });
      try {
        await git('merge', '--ff-only', '--no-overwrite-ignore', commit);
      } catch {
        throw new Error('本地代码与发布版存在冲突，无法直接更新');
      }
      installed = latest.latest;
      prepared = null;
      updateState({
        state: 'installed',
        latest: installed,
        tag: latest.tag,
        notes: latest.notes,
        url: latest.url,
        error: null,
        restartRequired: true,
      });
      return { current, latest: installed, restartRequired: true };
    } catch (err) {
      updateState({ state: 'error', error: err?.message || '安装更新失败' });
      throw err;
    } finally {
      installing = false;
    }
  }

  return { check, install, candidateRemotes, status, prepare, apply };
}
