import test from 'node:test';
import assert from 'node:assert/strict';
import launch from '../desktop/auto-launch.cjs';
const { quoteWinArg, buildWinRunCommand, buildMacLaunchAgentPlist, shouldStartSilently, syncAutoLaunch } = launch;
const base = { execPath: 'C:\\Local Apps\\electron.exe', desktopDir: 'D:\\轻松 日程\\desktop', platform: 'win32' };

test('quotes Windows argv including embedded quotes and trailing backslashes', () => {
  assert.equal(quoteWinArg(''), '""');
  assert.equal(quoteWinArg('simple'), 'simple');
  assert.equal(quoteWinArg('a"b'), '"a\\"b"');
  assert.equal(quoteWinArg('a b\\'), '"a b\\\\"');
  assert.equal(quoteWinArg('a\\"b'), '"a' + '\\'.repeat(3) + '"b"');
  assert.equal(buildWinRunCommand({ ...base, silent: true }), '"C:\\Local Apps\\electron.exe" "D:\\轻松 日程\\desktop" --silent');
  assert.equal(buildWinRunCommand({ ...base, isPackaged: true }), '"C:\\Local Apps\\electron.exe"');
});

test('silent startup depends on launch arguments or OS hidden launch', () => {
  for (const arg of ['--silent', '--hidden', '--autostart-silent']) assert.equal(shouldStartSilently({ argv: [arg] }), true);
  assert.equal(shouldStartSilently({ argv: ['x--silent'] }), false);
  assert.equal(shouldStartSilently({ wasOpenedAsHidden: true }), true);
});

test('registry writes are limited to the named value and distinguish missing values from access failures', async () => {
  const calls = [];
  const runCommand = async (...args) => calls.push(args);
  const result = await syncAutoLaunch({ ...base, enabled: true, silent: true, runCommand });
  assert.deepEqual(calls[0], ['reg.exe', ['add', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', '/v', 'QingsongRili', '/t', 'REG_SZ', '/d', result.command, '/f']]);
  assert.equal(result.applied, true);
  assert.equal((await syncAutoLaunch({ ...base, enabled: false, runCommand })).applied, false);
  assert.equal(calls[1][1][0], 'delete');
  for (const [message, expected] of [['找不到指定的注册表项或值', null], ['Access is denied', 'Access is denied']]) {
    const r = await syncAutoLaunch({ ...base, enabled: false, runCommand: async () => { throw Error(message); } });
    assert.equal(r.error, expected);
  }
});

test('LaunchAgent uses escaped argv, an atomic write and idempotent removal with injected filesystem', async () => {
  const calls = [];
  const fsOps = Object.fromEntries(['mkdir', 'writeFile', 'rename', 'rm'].map(k => [k, async (...args) => calls.push([k, ...args])]));
  const options = { platform: 'darwin', execPath: '/Apps/A&B/<rili>', desktopDir: '/tmp/portable', silent: true, homeDir: '/test-user', fsOps };
  await syncAutoLaunch({ ...options, enabled: true });
  assert.equal(calls[0][0], 'mkdir');
  assert.match(calls[1][2], /A&amp;B\/&lt;rili&gt;/);
  assert.match(calls[1][2], /--silent/);
  assert.match(calls[1][2], /RunAtLoad/);
  assert.equal(calls[2][0], 'rename');
  await syncAutoLaunch({ ...options, enabled: false });
  assert.deepEqual(calls[3].slice(-1), [{ force: true }]);
  assert.doesNotMatch(buildMacLaunchAgentPlist({ executablePath: '/A' }), /--silent/);
  assert.equal((await syncAutoLaunch({ platform: 'linux' })).supported, false);
});
