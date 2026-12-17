const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const exec = promisify(execFile);
const label = 'com.qingsong.rili.desktop';
const runKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';

function quoteWinArg(arg) {
  const value = String(arg);
  if (value && !/[\s"]/.test(value)) return value;
  return '"' + value.replace(/(\\*)"/g, (_, slashes) => slashes.repeat(2) + '\\"')
    .replace(/\\+$/, slashes => slashes.repeat(2)) + '"';
}

function buildWinRunCommand({ execPath, desktopDir, isPackaged, silent }) {
  const args = [execPath];
  if (!isPackaged) args.push(desktopDir);
  if (silent) args.push('--silent');
  return args.map(quoteWinArg).join(' ');
}

function xml(value) {
  return String(value).replace(/[<>&"']/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]);
}

function buildMacLaunchAgentPlist({ executablePath, desktopDir, silent, label: name = label }) {
  const args = [executablePath];
  if (desktopDir) args.push(desktopDir);
  if (silent) args.push('--silent');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0"><dict>', '<key>Label</key><string>' + xml(name) + '</string>',
    '<key>ProgramArguments</key><array>', ...args.map(arg => '<string>' + xml(arg) + '</string>'),
    '</array><key>RunAtLoad</key><true/></dict></plist>', '',
  ].join('\n');
}

function shouldStartSilently({ argv = [], wasOpenedAsHidden }) {
  return wasOpenedAsHidden === true || argv.some(a => ['--silent', '--hidden', '--autostart-silent'].includes(a));
}

async function runRegistry(command, args) {
  try { return await exec(command, args, { windowsHide: true, encoding: 'buffer' }); }
  catch (error) {
    const bytes = error.stderr;
    if (Buffer.isBuffer(bytes)) {
      const utf = bytes.toString();
      error.stderr = utf.includes('\uFFFD') ? new TextDecoder('gb18030').decode(bytes) : utf;
    }
    throw error;
  }
}

async function syncAutoLaunch({ platform, enabled, silent, execPath, desktopDir, isPackaged,
  runCommand = runRegistry, fsOps = fs, homeDir = os.homedir() }) {
  let command = null;
  try {
    if (platform === 'win32') {
      const args = [enabled ? 'add' : 'delete', runKey, '/v', 'QingsongRili'];
      if (enabled) {
        command = buildWinRunCommand({ execPath, desktopDir, isPackaged, silent });
        args.push('/t', 'REG_SZ', '/d', command);
      }
      try { await runCommand('reg.exe', [...args, '/f']); }
      catch (error) {
        if (enabled || !/unable to find|cannot find|not found|找不到|未找到/i.test(error.stderr || error.message)) throw error;
      }
    } else if (platform === 'darwin') {
      const dir = path.join(homeDir, 'Library', 'LaunchAgents');
      const file = path.join(dir, label + '.plist');
      if (enabled) {
        command = buildMacLaunchAgentPlist({ executablePath: execPath, desktopDir: isPackaged ? null : desktopDir, silent });
        await fsOps.mkdir(dir, { recursive: true });
        const tmp = file + '.' + process.pid + '.tmp';
        await fsOps.writeFile(tmp, command, { mode: 0o644 });
        await fsOps.rename(tmp, file);
      } else {
        await fsOps.rm(file, { force: true });
      }
    } else return { supported: false, applied: false, error: '当前系统暂不支持自动配置开机自启' };
    return { supported: true, applied: enabled, command, error: null };
  } catch (error) {
    return { supported: true, applied: false, command, error: String(error.stderr || error.message || error).trim() };
  }
}

module.exports = { quoteWinArg, buildWinRunCommand, buildMacLaunchAgentPlist, shouldStartSilently, syncAutoLaunch };
