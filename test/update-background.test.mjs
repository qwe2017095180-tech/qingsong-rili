import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import zlib from 'node:zlib';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {
  DIRECT_MIRROR_SENTINEL,
  createUpdater,
  isAllowedArchivePath,
  isProtectedArchivePath,
  parseZipBuffer,
} from '../lib/update.mjs';

const PROJECT_ROOT = fileURLToPath(new URL('../', import.meta.url));

function crc32(buf) {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(buf) >>> 0;
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let k = 0; k < 8; k++) crc = (crc & 1) ? (0xedb88320 ^ (crc >>> 1)) : (crc >>> 1);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** 构造真实标准 ZIP Buffer（支持 STORE/DEFLATE、Data Descriptor 与可选 Unix symlink 属性） */
function buildZip(entries, { compress = true, dataDescriptor = false } = {}) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const item of entries) {
    const nameBuf = Buffer.from(item.name, 'utf8');
    const rawData = item.isDirectory ? Buffer.alloc(0) : Buffer.from(item.content ?? '');
    const isDir = Boolean(item.isDirectory || item.name.endsWith('/'));
    const useDeflate = !isDir && compress;
    const compData = useDeflate ? zlib.deflateRawSync(rawData) : rawData;
    const method = useDeflate ? 8 : 0;
    const checksum = crc32(rawData);
    const flags = (1 << 11) | (dataDescriptor && !isDir ? (1 << 3) : 0);
    const versionMadeBy = item.symlink ? ((3 << 8) | 20) : 20;
    const externalAttr = item.symlink ? ((0o120777 << 16) >>> 0) : 0;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(dataDescriptor && !isDir ? 0 : checksum, 14);
    localHeader.writeUInt32LE(dataDescriptor && !isDir ? 0 : compData.length, 18);
    localHeader.writeUInt32LE(dataDescriptor && !isDir ? 0 : rawData.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    const parts = [localHeader, nameBuf, compData];
    if (dataDescriptor && !isDir) {
      const dd = Buffer.alloc(16);
      dd.writeUInt32LE(0x08074b50, 0);
      dd.writeUInt32LE(checksum, 4);
      dd.writeUInt32LE(compData.length, 8);
      dd.writeUInt32LE(rawData.length, 12);
      parts.push(dd);
    }
    const localBlock = Buffer.concat(parts);
    localParts.push(localBlock);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(versionMadeBy, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compData.length, 20);
    centralHeader.writeUInt32LE(rawData.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(externalAttr, 38);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(Buffer.concat([centralHeader, nameBuf]));

    offset += localBlock.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function setupGitFixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'qingsong-git-bg-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const remote = path.join(dir, 'remote');
  const install = path.join(dir, 'install');
  mkdirSync(remote);
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  git(remote, 'init', '-b', 'main');
  git(remote, 'config', 'user.name', 'Update Test');
  git(remote, 'config', 'user.email', 'test@example.invalid');
  writeFileSync(path.join(remote, 'version.json'), JSON.stringify({ version: '1.2.0', notes: 'init' }));
  writeFileSync(path.join(remote, 'server.mjs'), '// server 1.2.0\n');
  writeFileSync(path.join(remote, '.gitignore'), 'data/\n');
  git(remote, 'add', '.');
  git(remote, 'commit', '-m', 'Initial');
  git(dir, 'clone', remote, install);
  git(install, 'config', `url.${remote}.insteadOf`, 'https://github.com/qwe2017095180-tech/qingsong-rili.git');
  mkdirSync(path.join(install, 'data'));
  writeFileSync(path.join(install, 'data', 'notices.json'), 'keep-local-notices');

  function publish(version = '1.3.0', { dataFile = false } = {}) {
    writeFileSync(path.join(remote, 'version.json'), JSON.stringify({ version, notes: `发布 ${version}` }));
    writeFileSync(path.join(remote, 'server.mjs'), `// server ${version}\n`);
    git(remote, 'add', 'version.json', 'server.mjs');
    if (dataFile) {
      mkdirSync(path.join(remote, 'data'), { recursive: true });
      writeFileSync(path.join(remote, 'data', 'notices.json'), 'overwrite');
      git(remote, 'add', '-f', 'data/notices.json');
    }
    git(remote, 'commit', '-m', `Release ${version}`);
    git(remote, 'tag', `v${version}`);
  }

  return { dir, remote, install, publish, git };
}

function setupArchiveFixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'qingsong-archive-bg-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'app');
  const dataDir = path.join(root, 'data');
  mkdirSync(path.join(root, 'lib'), { recursive: true });
  mkdirSync(path.join(root, 'public'), { recursive: true });
  mkdirSync(path.join(root, 'desktop', 'node_modules', 'electron'), { recursive: true });
  mkdirSync(path.join(root, 'vendor', 'wechat-decrypt'), { recursive: true });
  mkdirSync(path.join(root, 'backups'), { recursive: true });
  mkdirSync(path.join(root, 'logs'), { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  writeFileSync(path.join(root, 'version.json'), JSON.stringify({ version: '1.4.4' }));
  writeFileSync(path.join(root, 'server.mjs'), '// old server 1.4.4\n');
  writeFileSync(path.join(root, 'lib', 'store.mjs'), '// old store 1.4.4\n');
  writeFileSync(path.join(root, 'lib', 'WecomReader.exe'), 'ORIGINAL_WECOM_READER_BIN');
  writeFileSync(path.join(root, 'public', 'update.js'), '// old front\n');
  writeFileSync(path.join(root, 'desktop', 'main.js'), '// old desktop\n');
  writeFileSync(path.join(root, 'desktop', 'node_modules', 'electron', 'index.js'), 'LOCAL_ELECTRON_DEP');
  writeFileSync(path.join(root, 'vendor', 'wechat-decrypt', 'key.txt'), 'LOCAL_SECRET_KEY');
  writeFileSync(path.join(root, 'backups', 'snap.json'), 'LOCAL_BACKUP');
  writeFileSync(path.join(root, 'logs', 'app.log'), 'LOCAL_LOG');
  writeFileSync(path.join(dataDir, 'notices.json'), '[{"id":"n1","title":"期末作业"}]');

  return { dir, root, dataDir };
}

test('git mode prepare reaches ready state, deduplicates concurrent prepares, and applies offline without network', async (t) => {
  const { remote, install, publish } = setupGitFixture(t);
  publish('1.3.0');

  let online = true;
  let fetchCalls = 0;
  const states = [];
  const updater = createUpdater(install, '1.2.0', async () => {
    fetchCalls++;
    if (!online) throw new Error('network should not be called offline');
    return Response.json({ tag_name: 'v1.3.0', draft: false, prerelease: false, body: '支持后台预下载' });
  }, {
    retryDelayMs: 0,
    maxAttempts: 1,
    getMirror: () => DIRECT_MIRROR_SENTINEL,
    fallbackMirrors: [],
    onStatusChange: (s) => states.push(s.state),
  });

  const checked = await updater.check();
  assert.equal(checked.hasUpdate, true);
  assert.equal(checked.canInstall, true);
  assert.equal(checked.installMode, 'git');
  assert.equal(fetchCalls, 1);

  // 并发 prepare 同一个 tag 只拉取一次
  const [p1, p2] = await Promise.all([updater.prepare('v1.3.0'), updater.prepare('v1.3.0')]);
  assert.equal(p1.state, 'ready');
  assert.equal(p2.state, 'ready');
  assert.equal(p1.tag, 'v1.3.0');
  assert.equal(p1.latest, '1.3.0');
  assert.equal(p1.notes, '支持后台预下载');
  assert.ok(p1.preparedAt > 0);
  assert.equal(updater.status().state, 'ready');

  // 彻底断网并移除远端仓库：再次 prepare 复用缓存、apply 离线秒生效
  online = false;
  rmSync(remote, { recursive: true, force: true });

  const cached = await updater.prepare('v1.3.0');
  assert.equal(cached.state, 'ready');
  assert.equal(fetchCalls, 1);

  const applied = await updater.apply('v1.3.0');
  assert.equal(applied.ok, true);
  assert.equal(applied.latest, '1.3.0');
  assert.equal(applied.restartRequired, true);
  assert.equal(applied.mode, 'git');
  assert.equal(fetchCalls, 1);
  assert.equal(updater.status().state, 'installed');
  assert.equal(updater.status().restartRequired, true);
  assert.equal(JSON.parse(readFileSync(path.join(install, 'version.json'), 'utf8')).version, '1.3.0');
  assert.equal(readFileSync(path.join(install, 'server.mjs'), 'utf8').trim(), '// server 1.3.0');
  assert.equal(readFileSync(path.join(install, 'data', 'notices.json'), 'utf8'), 'keep-local-notices');
  assert.ok(states.includes('downloading'));
  assert.ok(states.includes('ready'));
  assert.ok(states.includes('installing'));
  assert.ok(states.includes('installed'));
});

test('git mode apply rejects local dirty edits created after prepare without touching files', async (t) => {
  const { remote, install, publish } = setupGitFixture(t);
  publish('1.3.0');
  const updater = createUpdater(install, '1.2.0', async () => Response.json({
    tag_name: 'v1.3.0', draft: false, prerelease: false, body: 'notes',
  }), { retryDelayMs: 0, maxAttempts: 1, getMirror: () => DIRECT_MIRROR_SENTINEL, fallbackMirrors: [] });

  await updater.prepare('v1.3.0');
  rmSync(remote, { recursive: true, force: true });
  writeFileSync(path.join(install, 'server.mjs'), '// local dirty change\n');

  await assert.rejects(updater.apply('v1.3.0'), /未提交/);
  assert.equal(readFileSync(path.join(install, 'server.mjs'), 'utf8').trim(), '// local dirty change');
});

test('git mode prepare rejects releases containing data/ changes and silent failure does not leave error state', async (t) => {
  const { install, publish } = setupGitFixture(t);
  publish('1.3.0', { dataFile: true });
  const updater = createUpdater(install, '1.2.0', async () => Response.json({
    tag_name: 'v1.3.0', draft: false, prerelease: false, body: 'bad release',
  }), { retryDelayMs: 0, maxAttempts: 1, getMirror: () => DIRECT_MIRROR_SENTINEL, fallbackMirrors: [] });

  await assert.rejects(updater.prepare('v1.3.0', { silent: true }), /数据目录/);
  assert.equal(updater.status().state, 'idle');
  assert.equal(readFileSync(path.join(install, 'data', 'notices.json'), 'utf8'), 'keep-local-notices');
});

test('archive mode downloads with 404 fallback, verifies ZIP, applies whitelist and protects data/WecomReader/vendor/node_modules', async (t) => {
  const { root, dataDir } = setupArchiveFixture(t);
  const zipBuf = buildZip([
    { name: 'qingsong-rili-1.5.0/', isDirectory: true },
    { name: 'qingsong-rili-1.5.0/version.json', content: JSON.stringify({ version: '1.5.0', notes: '绿色包一键更新' }) },
    { name: 'qingsong-rili-1.5.0/server.mjs', content: '// new server 1.5.0\n' },
    { name: 'qingsong-rili-1.5.0/lib/store.mjs', content: '// new store 1.5.0\n' },
    { name: 'qingsong-rili-1.5.0/lib/new-helper.mjs', content: '// new helper\n' },
    { name: 'qingsong-rili-1.5.0/public/update.js', content: '// new front 1.5.0\n' },
    { name: 'qingsong-rili-1.5.0/desktop/main.js', content: '// new desktop 1.5.0\n' },
    // 受保护文件与非白名单文件（即使混入压缩包也必须被严格忽略，绝不覆写本机保护文件）
    { name: 'qingsong-rili-1.5.0/lib/WecomReader.exe', content: 'DO_NOT_OVERWRITE_WECOM' },
    { name: 'qingsong-rili-1.5.0/vendor/wechat-decrypt/key.txt', content: 'WIPED_KEY' },
    { name: 'qingsong-rili-1.5.0/desktop/node_modules/electron/index.js', content: 'WIPED_ELECTRON' },
    { name: 'qingsong-rili-1.5.0/backups/snap.json', content: 'WIPED_BACKUP' },
    { name: 'qingsong-rili-1.5.0/logs/app.log', content: 'WIPED_LOG' },
    { name: 'qingsong-rili-1.5.0/unlisted.txt', content: 'SHOULD_NOT_WRITE' },
  ], { compress: true, dataDescriptor: true });

  let online = true;
  const seenUrls = [];
  const updater = createUpdater(root, '1.4.4', async (url) => {
    seenUrls.push(url);
    if (!online) throw new Error('offline during apply');
    if (url.endsWith('/main/version.json')) {
      return Response.json({ version: '1.5.0', notes: '绿色包一键更新' });
    }
    if (url.includes('/releases/download/v1.5.0/qingsong-rili-1.5.0.zip')) {
      return new Response(null, { status: 404 });
    }
    if (url.includes('/archive/refs/tags/v1.5.0.zip')) {
      return new Response(zipBuf, { status: 200, headers: { 'Content-Type': 'application/zip' } });
    }
    throw new Error(`unexpected url: ${url}`);
  }, {
    dataDir,
    retryDelayMs: 0,
    maxAttempts: 1,
    getMirror: () => 'https://mirror.test/',
    fallbackMirrors: ['https://mirror.test/'],
  });

  const checked = await updater.check();
  assert.equal(checked.hasUpdate, true);
  assert.equal(checked.canInstall, true);
  assert.equal(checked.installMode, 'archive');

  const ready = await updater.prepare('v1.5.0');
  assert.equal(ready.state, 'ready');
  assert.equal(ready.mode, 'archive');
  assert.equal(ready.latest, '1.5.0');
  assert.ok(seenUrls.some((u) => u.startsWith('https://mirror.test/https://github.com/') && u.includes('/releases/download/v1.5.0/qingsong-rili-1.5.0.zip')));
  assert.ok(seenUrls.some((u) => u.startsWith('https://mirror.test/https://github.com/') && u.includes('/archive/refs/tags/v1.5.0.zip')));
  assert.equal(existsSync(path.join(dataDir, '.update-staging', 'v1.5.0', 'package.zip')), true);
  assert.equal(existsSync(path.join(dataDir, '.update-staging', 'v1.5.0', 'package.zip.part')), false);

  // 离线直接 apply（零网络等待）
  online = false;
  const applied = await updater.apply('v1.5.0');
  assert.equal(applied.ok, true);
  assert.equal(applied.latest, '1.5.0');
  assert.equal(applied.restartRequired, true);
  assert.equal(applied.mode, 'archive');

  // 白名单程序文件已更新
  assert.equal(JSON.parse(readFileSync(path.join(root, 'version.json'), 'utf8')).version, '1.5.0');
  assert.equal(readFileSync(path.join(root, 'server.mjs'), 'utf8'), '// new server 1.5.0\n');
  assert.equal(readFileSync(path.join(root, 'lib', 'store.mjs'), 'utf8'), '// new store 1.5.0\n');
  assert.equal(readFileSync(path.join(root, 'lib', 'new-helper.mjs'), 'utf8'), '// new helper\n');
  assert.equal(readFileSync(path.join(root, 'public', 'update.js'), 'utf8'), '// new front 1.5.0\n');
  assert.equal(readFileSync(path.join(root, 'desktop', 'main.js'), 'utf8'), '// new desktop 1.5.0\n');

  // 受保护个人数据与依赖 100% 完好无损
  assert.equal(readFileSync(path.join(dataDir, 'notices.json'), 'utf8'), '[{"id":"n1","title":"期末作业"}]');
  assert.equal(readFileSync(path.join(root, 'lib', 'WecomReader.exe'), 'utf8'), 'ORIGINAL_WECOM_READER_BIN');
  assert.equal(readFileSync(path.join(root, 'vendor', 'wechat-decrypt', 'key.txt'), 'utf8'), 'LOCAL_SECRET_KEY');
  assert.equal(readFileSync(path.join(root, 'desktop', 'node_modules', 'electron', 'index.js'), 'utf8'), 'LOCAL_ELECTRON_DEP');
  assert.equal(readFileSync(path.join(root, 'backups', 'snap.json'), 'utf8'), 'LOCAL_BACKUP');
  assert.equal(readFileSync(path.join(root, 'logs', 'app.log'), 'utf8'), 'LOCAL_LOG');
  assert.equal(existsSync(path.join(root, 'unlisted.txt')), false);
  // 暂存目录已清理
  assert.equal(existsSync(path.join(dataDir, '.update-staging')), false);

  // 白名单/保护判定辅助函数核验（大小写不敏感）
  assert.equal(isProtectedArchivePath('lib/WecomReader.exe'), true);
  assert.equal(isProtectedArchivePath('LIB/wecomreader.exe'), true);
  assert.equal(isProtectedArchivePath('data/notices.json'), true);
  assert.equal(isProtectedArchivePath('desktop/node_modules/pkg/index.js'), true);
  assert.equal(isAllowedArchivePath('lib/WecomReader.exe'), false);
  assert.equal(isAllowedArchivePath('lib/update.mjs'), true);
  assert.equal(isAllowedArchivePath('desktop/main.js'), true);
  assert.equal(isAllowedArchivePath('random.txt'), false);
});

test('archive mode blocks Zip Slip traversal, symlinks, data/ overwrites, bad version and corrupt non-zip payloads', async (t) => {
  const { root, dataDir } = setupArchiveFixture(t);

  const makeUpdaterForZip = (buf) => createUpdater(root, '1.4.4', async () => new Response(buf, { status: 200 }), {
    dataDir,
    retryDelayMs: 0,
    maxAttempts: 1,
    getMirror: () => DIRECT_MIRROR_SENTINEL,
    fallbackMirrors: [],
  });

  // 1. Zip Slip `../` 路径穿越拦截
  const slipZip = buildZip([
    { name: 'qingsong-rili-1.5.0/version.json', content: JSON.stringify({ version: '1.5.0' }) },
    { name: 'qingsong-rili-1.5.0/../../escaped.txt', content: 'pwned' },
  ]);
  await assert.rejects(makeUpdaterForZip(slipZip).prepare('v1.5.0'), /路径穿越/);
  assert.equal(existsSync(path.join(root, '..', 'escaped.txt')), false);

  // 2. 绝对路径 / 盘符路径拦截
  const absZip = buildZip([
    { name: '/etc/evil.txt', content: 'pwned' },
    { name: 'version.json', content: JSON.stringify({ version: '1.5.0' }) },
  ]);
  assert.throws(() => parseZipBuffer(absZip), /绝对路径/);

  const driveZip = buildZip([
    { name: 'C:\\evil.txt', content: 'pwned' },
    { name: 'version.json', content: JSON.stringify({ version: '1.5.0' }) },
  ]);
  assert.throws(() => parseZipBuffer(driveZip), /绝对路径/);

  // 3. Unix 符号链接拦截
  const symlinkZip = buildZip([
    { name: 'version.json', content: JSON.stringify({ version: '1.5.0' }) },
    { name: 'lib/link.mjs', content: '../../outside', symlink: true },
  ]);
  await assert.rejects(makeUpdaterForZip(symlinkZip).prepare('v1.5.0'), /符号链接/);

  // 4. 包含 data/ 文件覆写拦截（大小写均拦截）
  const dataOverwriteZip = buildZip([
    { name: 'qingsong-rili-1.5.0/version.json', content: JSON.stringify({ version: '1.5.0' }) },
    { name: 'qingsong-rili-1.5.0/data/notices.json', content: '[]' },
  ]);
  await assert.rejects(makeUpdaterForZip(dataOverwriteZip).prepare('v1.5.0'), /数据目录/);
  assert.equal(readFileSync(path.join(dataDir, 'notices.json'), 'utf8'), '[{"id":"n1","title":"期末作业"}]');

  // 5. version.json 与 tag 不匹配拦截
  const wrongVersionZip = buildZip([
    { name: 'version.json', content: JSON.stringify({ version: '1.9.9' }) },
  ]);
  await assert.rejects(makeUpdaterForZip(wrongVersionZip).prepare('v1.5.0'), /版本号|版本不一致/);

  // 6. 非 ZIP 魔数（例如镜像站返回 HTML 页面）拦截
  await assert.rejects(makeUpdaterForZip(Buffer.from('<html>502 Bad Gateway</html>')).prepare('v1.5.0'), /ZIP|下载更新包失败/);
});

test('archive mode rolls back all modified and newly created files atomically when a write fails mid-apply', async (t) => {
  const { root, dataDir } = setupArchiveFixture(t);
  const zipBuf = buildZip([
    { name: 'qingsong-rili-1.5.0/version.json', content: JSON.stringify({ version: '1.5.0', notes: 'rollback test' }) },
    { name: 'qingsong-rili-1.5.0/server.mjs', content: '// NEW BROKEN SERVER\n' },
    { name: 'qingsong-rili-1.5.0/lib/store.mjs', content: '// NEW BROKEN STORE\n' },
    { name: 'qingsong-rili-1.5.0/lib/new-sub/added.mjs', content: '// NEW ADDED FILE\n' },
  ]);

  let writeCount = 0;
  const updater = createUpdater(root, '1.4.4', async () => new Response(zipBuf, { status: 200 }), {
    dataDir,
    retryDelayMs: 0,
    maxAttempts: 1,
    getMirror: () => DIRECT_MIRROR_SENTINEL,
    fallbackMirrors: [],
    writeFile: (dest, content, rel) => {
      writeCount++;
      // 让前面的文件（含更新旧文件 + 创建新目录文件）先写入，在最后写 version.json 时模拟磁盘/权限异常
      if (rel === 'version.json') {
        const err = new Error('simulated disk full');
        err.code = 'ENOSPC';
        throw err;
      }
      mkdirSync(path.dirname(dest), { recursive: true });
      writeFileSync(dest, content);
    },
  });

  await updater.prepare('v1.5.0');
  await assert.rejects(updater.apply('v1.5.0'), /已自动回滚/);
  assert.ok(writeCount >= 4);

  // 所有已改写的旧文件全部恢复为原样，新增文件及新建目录全部清除
  assert.equal(JSON.parse(readFileSync(path.join(root, 'version.json'), 'utf8')).version, '1.4.4');
  assert.equal(readFileSync(path.join(root, 'server.mjs'), 'utf8'), '// old server 1.4.4\n');
  assert.equal(readFileSync(path.join(root, 'lib', 'store.mjs'), 'utf8'), '// old store 1.4.4\n');
  assert.equal(existsSync(path.join(root, 'lib', 'new-sub', 'added.mjs')), false);
  assert.equal(existsSync(path.join(root, 'lib', 'new-sub')), false);
  assert.equal(readFileSync(path.join(dataDir, 'notices.json'), 'utf8'), '[{"id":"n1","title":"期末作业"}]');
  assert.equal(readFileSync(path.join(root, 'lib', 'WecomReader.exe'), 'utf8'), 'ORIGINAL_WECOM_READER_BIN');
  assert.equal(updater.status().state, 'error');
});

test('isolated server.mjs exposes /api/update/status, prepare, apply and broadcasts SSE update & restart events', async (t) => {
  const { root: greenRoot, dataDir } = setupArchiveFixture(t);
  const zipBuf = buildZip([
    { name: 'qingsong-rili-1.5.0/version.json', content: JSON.stringify({ version: '1.5.0', notes: 'SSE 自动重启验证' }) },
    { name: 'qingsong-rili-1.5.0/server.mjs', content: '// upgraded via server.mjs 1.5.0\n' },
    { name: 'qingsong-rili-1.5.0/lib/WecomReader.exe', content: 'MUST_BE_PROTECTED' },
  ]);

  // 本地 Mock 镜像服务（零外网请求）
  const mockMirror = http.createServer((req, res) => {
    if (req.url.includes('/main/version.json')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ version: '1.5.0', notes: 'SSE 自动重启验证' }));
      return;
    }
    if (req.url.includes('/releases/download/v1.5.0/qingsong-rili-1.5.0.zip')) {
      res.writeHead(200, { 'Content-Type': 'application/zip' });
      res.end(zipBuf);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  mockMirror.listen(0, '127.0.0.1');
  await once(mockMirror, 'listening');
  t.after(() => {
    mockMirror.closeAllConnections();
    return new Promise((resolve) => mockMirror.close(resolve));
  });
  const mirrorUrl = `http://127.0.0.1:${mockMirror.address().port}/`;
  writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({
    updateMirror: mirrorUrl,
    autoBackgroundUpdate: true,
  }));

  // 分配空闲端口
  const pickPort = async () => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1');
    await once(s, 'listening');
    const port = s.address().port;
    await new Promise((resolve) => s.close(resolve));
    return port;
  };
  const port = await pickPort();
  const bridgePort = await pickPort();

  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: PROJECT_ROOT,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      PORT: String(port),
      QS_BRIDGE_PORT: String(bridgePort),
      QS_BRIDGE: '0',
      NO_OPEN: '1',
      QINGSONG_DATA_DIR: dataDir,
      QS_UPDATE_ROOT: greenRoot,
      QS_DISABLE_AUTO_UPDATE: '1',
      QS_UPDATE_NO_FALLBACK: '1',
      WECHAT_DECRYPT_DIR: path.join(dataDir, 'missing-wechat'),
      DEEPSEEK_API_KEY: '',
      OPENAI_API_KEY: '',
    },
  });
  const exit = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill();
      await exit;
    }
  });

  await new Promise((resolve, reject) => {
    let log = '';
    const timer = setTimeout(() => reject(new Error(`server startup timed out: ${log}`)), 8000);
    exit.then(() => { clearTimeout(timer); reject(new Error(`server exited: ${log}`)); });
    child.stderr.on('data', (b) => { log += b; });
    child.stdout.on('data', (b) => {
      log += b;
      if (log.includes(`http://127.0.0.1:${port}`)) {
        clearTimeout(timer);
        resolve();
      }
    });
  });

  const base = `http://127.0.0.1:${port}`;
  const reqJson = async (route, body) => {
    const res = await fetch(base + route, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    return { status: res.status, data: await res.json() };
  };

  // 1. 跨站 Origin 安全拦截
  for (const [route, method] of [['/api/update/status', 'GET'], ['/api/update/prepare', 'POST'], ['/api/update/apply', 'POST']]) {
    const blocked = await fetch(base + route, {
      method,
      headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' },
      body: method === 'POST' ? '{}' : undefined,
    });
    assert.equal(blocked.status, 403);
  }

  // 2. 初始状态与设置开关持久化
  const initial = await reqJson('/api/update/status');
  assert.equal(initial.status, 200);
  assert.equal(initial.data.state, 'idle');
  assert.equal(initial.data.mode, 'archive');
  assert.equal(initial.data.canInstall, true);
  assert.equal(initial.data.restartSupported, false);
  assert.equal(initial.data.autoBackgroundUpdate, true);

  const offRes = await reqJson('/api/settings', { autoBackgroundUpdate: false });
  assert.equal(offRes.status, 200);
  assert.equal(offRes.data.settings.autoBackgroundUpdate, false);
  assert.equal((await reqJson('/api/update/status')).data.autoBackgroundUpdate, false);
  await reqJson('/api/settings', { autoBackgroundUpdate: true });

  // 3. 建立桌面 SSE 连接
  const abort = new AbortController();
  const timeout = setTimeout(() => abort.abort(), 8000);
  t.after(() => { clearTimeout(timeout); abort.abort(); });

  const streamRes = await fetch(`${base}/api/desktop/stream`, { signal: abort.signal });
  assert.equal(streamRes.status, 200);
  const reader = streamRes.body.pipeThrough(new TextDecoderStream()).getReader();
  let sseBuffer = '';
  async function nextEvent(name, predicate = () => true) {
    for (;;) {
      const idx = sseBuffer.indexOf('\n\n');
      if (idx < 0) {
        const chunk = await reader.read();
        assert.equal(chunk.done, false);
        sseBuffer += chunk.value;
        continue;
      }
      const block = sseBuffer.slice(0, idx);
      sseBuffer = sseBuffer.slice(idx + 2);
      if (!block.startsWith(`event: ${name}\n`)) continue;
      const payload = JSON.parse(block.split('\ndata: ')[1]);
      if (predicate(payload)) return payload;
    }
  }

  try {
    await nextEvent('update', (u) => u.state === 'idle');

    // 4. 模拟桌面壳连接 hello
    const helloRes = await reqJson('/api/desktop/hello', { platform: process.platform, windowVisible: true });
    assert.equal(helloRes.status, 200);
    await nextEvent('update', (u) => u.restartSupported === true);

    // 5. 触发预下载 /api/update/prepare 并验证 SSE 广播 ready
    const prepRes = await reqJson('/api/update/prepare', {});
    assert.equal(prepRes.status, 200);
    assert.equal(prepRes.data.ok, true);
    assert.equal(prepRes.data.state, 'ready');
    assert.equal(prepRes.data.tag, 'v1.5.0');
    assert.equal(prepRes.data.latest, '1.5.0');
    assert.equal(prepRes.data.restartSupported, true);
    assert.equal(prepRes.data.restartRequestedAt, 0);

    const sseReady = await nextEvent('update', (u) => u.state === 'ready' && u.tag === 'v1.5.0');
    assert.equal(sseReady.latest, '1.5.0');

    // 6. 触发应用更新 /api/update/apply 并验证 SSE 收到 event: restart 广播及 restartRequestedAt
    const applyRes = await reqJson('/api/update/apply', { tag: 'v1.5.0', restart: true });
    assert.equal(applyRes.status, 200);
    assert.equal(applyRes.data.ok, true);
    assert.equal(applyRes.data.latest, '1.5.0');
    assert.equal(applyRes.data.restartRequired, true);
    assert.equal(applyRes.data.restarting, true);

    const sseRestart = await nextEvent('restart');
    assert.deepEqual(sseRestart, { reason: 'update', version: '1.5.0' });

    const statusAfterApply = await reqJson('/api/update/status');
    assert.equal(statusAfterApply.status, 200);
    assert.ok(statusAfterApply.data.restartRequestedAt > 0);

    // 7. 验证隔离绿色包目录文件已替换且受保护文件完好无损
    assert.equal(JSON.parse(readFileSync(path.join(greenRoot, 'version.json'), 'utf8')).version, '1.5.0');
    assert.equal(readFileSync(path.join(greenRoot, 'server.mjs'), 'utf8'), '// upgraded via server.mjs 1.5.0\n');
    assert.equal(readFileSync(path.join(greenRoot, 'lib', 'WecomReader.exe'), 'utf8'), 'ORIGINAL_WECOM_READER_BIN');
    assert.equal(readFileSync(path.join(dataDir, 'notices.json'), 'utf8'), '[{"id":"n1","title":"期末作业"}]');
  } finally {
    clearTimeout(timeout);
    abort.abort();
    await reader.cancel().catch(() => {});
  }
});
