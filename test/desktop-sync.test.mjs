import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, link, mkdir, copyFile } from 'node:fs/promises';
import http from 'node:http';
import { createRelayServer } from '../relay/server.mjs';
import { deriveRelayMaterial, ChunkAssembler, decryptFrameBlob, encryptEnvelope } from '../lib/relay-crypto.mjs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
async function awaitState(api, done) {
  for (let i = 0; i < 160; i++) {
    const data = await api('/api/state');
    if (done(data)) return data;
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  assert.fail('isolated service did not reach expected state');
}
async function isolated(t, fixture = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'qingsong-sync-'));
  const listener = net.createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  for (const [name, value] of Object.entries(fixture)) await writeFile(path.join(dir, name + '.json'), JSON.stringify(value));
  const bridgeListener = net.createServer();
  bridgeListener.listen(0, '127.0.0.1');
  await once(bridgeListener, 'listening');
  const bridgePort = bridgeListener.address().port;
  await new Promise(resolve => bridgeListener.close(resolve));
  let child, exit;
  async function stop() {
    if (!child) return;
    child.kill();
    await exit;
    child = null;
  }
  t.after(async () => { await stop(); await rm(dir, { recursive: true, force: true }); });
  async function start() {
    child = spawn(process.execPath, ['server.mjs'], { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, QINGSONG_DATA_DIR: dir, WECHAT_DECRYPT_DIR: path.join(dir, 'missing-wechat'), PORT: String(port), QS_BRIDGE_PORT: String(bridgePort), QS_BRIDGE: '0', NO_OPEN: '1',
        DEEPSEEK_API_KEY: '', OPENAI_API_KEY: '' } });
    exit = once(child, 'exit');
    await new Promise((resolve, reject) => {
      let log = '';
      const timer = setTimeout(() => reject(Error('test server startup timed out: ' + log)), 7000);
      exit.then(() => { clearTimeout(timer); reject(Error('test server exited: ' + log)); });
      child.stderr.on('data', b => { log += b; });
      child.stdout.on('data', b => {
        log += b;
        if (log.includes('http://127.0.0.1:' + port)) { clearTimeout(timer); resolve(); }
      });
    });
  }
  await start();
  const base = 'http://127.0.0.1:' + port;
  async function api(route, body) {
    const res = await fetch(base + route, { method: body === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(5000) });
    assert.equal(res.status, 200);
    return res.json();
  }
  return { dir, base, api, stop, start };
}

test('foreground manual success clears backoff, covers elapsed slots and queues only real background inserts', async t => {
  let title = '登记第一项活动';
  const model = http.createServer((req, res) => {
    req.resume();
    res.setHeader('Content-Type', 'application/json');
    const content = JSON.stringify({ items: [{ title, group: '演示群', category: '活动' }] });
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  t.after(() => { model.closeAllConnections(); return new Promise(r => model.close(r)); });
  const now = new Date();
  const day = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-');
  const slot = day + 'T00:00';
  const { dir, api } = await isolated(t, {
    settings: { times: ['00:00'], groups: [{ wxid: 'demo', name: '演示群' }], aiProvider: 'custom',
      apiBaseUrl: 'http://127.0.0.1:' + model.address().port + '/v1', apiModel: 'test' },
    scheduler: { pendingRetry: { primarySlot: slot, slotKeys: [slot], attempts: 1, maxRetries: 3, nextRetryAt: Date.now() + 3600_000, lastError: 'timeout' } },
  });
  // The isolated reader executes this JS fixture with Node in place of Python.
  const reader = path.join(dir, 'missing-wechat');
  const bin = path.join(reader, '.venv', ...(process.platform === 'win32' ? ['Scripts', 'python.exe'] : ['bin', 'python']));
  const query = path.join(reader, 'scripts', 'common', 'query.py');
  await mkdir(path.dirname(bin), { recursive: true });
  await mkdir(path.dirname(query), { recursive: true });
  try { await link(process.execPath, bin); } catch { await copyFile(process.execPath, bin); }
  await writeFile(query, "console.log(JSON.stringify({chats:[{messages:[{content:'请于明天下午提交报名信息',_ts:Date.now()/1000}]}]}));");
  const relay = createRelayServer().listen(0, '127.0.0.1');
  await once(relay, 'listening');
  t.after(() => { relay.close(); relay.closeAllConnections(); });
  const bridgeRelayUrl = 'http://127.0.0.1:' + relay.address().port;
  const info = await api('/api/bridge/settings', { bridgeEnabled: true, bridgeRelayUrl, phonePushEnabled: false });
  const { secret } = info;
  const lan = 'http://127.0.0.1:' + info.port + '/bridge/v1/ping';
  assert.equal((await fetch(lan)).status, 401);
  const ping = await (await fetch(lan, { headers: { Authorization: 'Bearer ' + info.token } })).json();
  assert.equal(ping.protocol, 2);
  assert.equal(ping.relayEnabled, true);
  const { pc2phoneTopic, phone2pcTopic } = deriveRelayMaterial(secret);
  await awaitState(api, data => data.bridge.relayStatus === 'connected');
  async function messages() {
    const lines = await (await fetch(bridgeRelayUrl + '/' + pc2phoneTopic + '/json?poll=1&since=all')).text();
    const chunks = new ChunkAssembler();
    return lines.split('\n').filter(Boolean).map(line => chunks.add(JSON.parse(line).message)).filter(Boolean)
      .map(blob => decryptFrameBlob(blob, { secret, direction: 'pc2phone' }));
  }
  async function untilMessage(match) {
    for (let i = 0; i < 150; i++) {
      const found = (await messages()).find(match);
      if (found) return found;
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    assert.fail('missing expected phone message');
  }

  await api('/api/desktop/hello', { windowVisible: true, windowFocused: true });
  await api('/api/run', {});
  const first = await awaitState(api, d => !d.state.running && d.runs.length === 1);
  assert.equal(first.runs[0].added, 1, first.runs[0].error);
  const instant = await untilMessage(m => m.push?.kind === 'new_notices');
  assert.equal(instant.push.noticeId, first.notices[0].id);
  assert.equal(instant.push.addedCount, 1);
  assert.equal(first.scheduler.pendingRetry, null);
  assert.ok(first.scheduler.lastSuccessAt);
  assert.deepEqual(first.settings.lastRunSlots, [slot]);
  assert.deepEqual((await api('/api/notifications/pending')).notifications, []);
  title = '设计展入场预约';
  await api('/api/desktop/hello', { windowVisible: false, windowFocused: false });
  await api('/api/run', {});
  const second = await awaitState(api, d => !d.state.running && d.runs.length === 2);
  assert.equal(second.runs[0].added, 1);
  const queued = (await api('/api/notifications/pending')).notifications;
  assert.equal(queued.length, 1);
  assert.equal(queued[0].payload.noticeId, second.notices.find(n => n.title === title).id);
  await api('/api/run', {});
  const third = await awaitState(api, d => !d.state.running && d.runs.length === 3);
  assert.equal(third.runs[0].added, 0);
  const command = { v: 2, id: 'remote-1', type: 'trigger_organize', ts: Date.now(), extractStrength: 'detailed' };
  const [body] = encryptEnvelope(command, { secret, direction: 'phone2pc' });
  await fetch(bridgeRelayUrl + '/' + phone2pcTopic, { method: 'POST', body });
  const ack = await untilMessage(m => m.type === 'organize_ack');
  assert.ok(ack.started);
  assert.equal((await untilMessage(m => m.push?.kind === 'organize_done')).push.trigger, 'remote');
  assert.equal((await api('/api/state')).runs[0].extractStrength, 'detailed');
  assert.equal((await api('/api/state')).settings.extractStrength, 'standard');
  const manual = await api('/api/agenda', { clientId: 'fixture', title: '线下活动', date: '2030-01-01' });
  await api('/api/notice', { id: manual.id, status: 'done' });
  const silent = await untilMessage(m => m.type === 'push_snapshot' && m.push === null);
  assert.equal(silent.notices.find(n => n.id === manual.id).status, 'done');
  assert.equal((await messages()).filter(m => m.push?.kind === 'new_notices').length, 2);
  await api('/api/notice', { id: manual.id, status: 'todo' });
  assert.equal((await api('/api/bridge/digest-now', {})).ok, true);
  assert.match((await untilMessage(m => m.push?.kind === 'digest')).push.body, /线下活动/);
  assert.equal((await api('/api/bridge/push-test', {})).ok, true);
  assert.notEqual((await api('/api/bridge/reset-secret', {})).secret, secret);
  await api('/api/bridge/settings', { bridgeEnabled: false });
  assert.deepEqual((await api('/api/notifications/pending')).notifications, queued);
});

test('missing isolated reader finalizes an automatic slot and emits one failure across re-evaluation', async t => {
  const now = new Date();
  const time = [now.getHours(), now.getMinutes()].map(n => String(n).padStart(2, '0')).join(':');
  const { api } = await isolated(t, { settings: { times: [time], groups: [{ wxid: 'demo' }], aiProvider: 'custom',
    apiBaseUrl: 'http://127.0.0.1:1/v1', apiModel: 'test' } });
  const result = await awaitState(api, d => d.scheduler.lastScheduledError);
  assert.equal(result.runs[0].trigger, 'auto');
  assert.equal(result.scheduler.pendingRetry, null);
  assert.equal(result.settings.lastRunSlots.length, 1);
  await api('/api/scheduler/wake', {});
  const notes = (await api('/api/notifications/pending')).notifications;
  assert.equal(notes.length, 1);
  assert.equal(notes[0].payload.tab, 'settings');
});

test('isolated settings, wake, SSE preferences, notification delivery, ack and restart', async t => {
  const { api, base, dir, stop, start } = await isolated(t);
  const first = await api('/api/state');
  assert.equal(first.desktop.connected, false);
  assert.equal(first.scheduler.status, 'no_groups');
  assert.deepEqual(first.settings.deadlineReminderMinutes, [1440, 120, 30]);
  assert.equal(first.settings.closeToTray, true);
  assert.equal((await api('/api/notifications/test', {})).deliveredTo, 'browser');
  assert.deepEqual((await api('/api/notifications/pending')).notifications, []);
  await api('/api/desktop/hello', { platform: 'test', isPackaged: false, windowVisible: true, windowFocused: false });
  assert.equal((await api('/api/state')).desktop.connected, true);
  const abort = new AbortController();
  t.after(() => abort.abort());
  const stream = await fetch(base + '/api/desktop/stream', { signal: abort.signal });
  assert.match(stream.headers.get('content-type'), /text\/event-stream/);
  const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  async function event(name, matches = () => true) {
    for (;;) {
      const i = buffer.indexOf('\n\n');
      if (i < 0) {
        const next = await reader.read();
        assert.equal(next.done, false);
        buffer += next.value;
        continue;
      }
      const block = buffer.slice(0, i);
      buffer = buffer.slice(i + 2);
      if (!block.startsWith('event: ' + name + '\n')) continue;
      const value = JSON.parse(block.split('\ndata: ')[1]);
      if (matches(value)) return value;
    }
  }
  const timeout = setTimeout(() => abort.abort(), 7000);
  t.after(() => clearTimeout(timeout));
  await event('hello');
  await event('prefs', p => p.closeToTray);
  await event('status', s => s.scheduler.status === 'no_groups');
  const settings = (await api('/api/settings', { times: ['9:0', '08:00', '8:0', '23:79'], days: 'bad', autoLaunch: true,
    silentLaunch: true, closeToTray: false, notifyBeforeDeadline: 'false', deadlineReminderMinutes: [120, -1, 120, 15, '60'],
    themeColor: '#e87b32', extractStrength: 'thorough' })).settings;
  assert.deepEqual(settings.times, ['08:00', '09:00']);
  assert.equal(settings.days, 'daily');
  assert.deepEqual(settings.deadlineReminderMinutes, [120, 15]);
  assert.equal(settings.notifyBeforeDeadline, true);
  await event('prefs', p => p.silentLaunch && p.autoLaunch && !p.closeToTray);
  const res = await api('/api/notifications/test', {});
  assert.equal(res.deliveredTo, 'desktop');
  assert.equal((await event('notification')).id, res.notification.id);
  const queued = (await api('/api/notifications/pending?after=0')).notifications;
  assert.deepEqual(queued, [res.notification]);
  assert.deepEqual((await api('/api/notifications/pending?after=' + queued[0].seq)).notifications, []);
  await api('/api/notifications/ack', { ids: [queued[0].id] });
  await api('/api/notifications/ack', { id: queued[0].id });
  const wake = await api('/api/scheduler/wake', {});
  assert.equal(wake.scheduler.status, 'no_groups');
  clearTimeout(timeout);
  abort.abort();
  await stop();
  const file = JSON.parse(await readFile(path.join(dir, 'settings.json')));
  assert.equal(file.autoLaunch, true);
  assert.equal(file.extractStrength, 'thorough');
  await start();
  assert.equal((await api('/api/state')).settings.themeColor, settings.themeColor);
  assert.deepEqual((await api('/api/notifications/pending')).notifications, []);
});

test('wake checks deadlines against persisted notice fields; ack survives repeated wake and restart', async t => {
  const due = new Date(Date.now() + 30 * 60_000);
  due.setSeconds(0, 0);
  const pad = n => String(n).padStart(2, '0');
  const deadline = [due.getFullYear(), pad(due.getMonth() + 1), pad(due.getDate())].join('-') + ' ' + pad(due.getHours()) + ':' + pad(due.getMinutes());
  const { api, stop, start } = await isolated(t, { notices: [{ id: 'real-id', title: '测试事项', status: 'new', deadline }] });
  await api('/api/scheduler/wake', {});
  const notes = (await api('/api/notifications/pending')).notifications;
  assert.equal(notes.length, 1);
  assert.equal(notes[0].payload.noticeId, 'real-id');
  await api('/api/notifications/ack', { id: notes[0].id });
  await stop();
  await start();
  await api('/api/scheduler/wake', {});
  assert.deepEqual((await api('/api/notifications/pending')).notifications, []);
});

test('bridge settings reject untrusted origin and malformed values without partial writes', async t => {
  const { base, api } = await isolated(t);
  const post = (body, origin = base) => fetch(base + '/api/bridge/settings', { method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify(body) });
  assert.equal((await post({ bridgeEnabled: true }, 'https://untrusted.example')).status, 403);
  for (const patch of [{ phonePushTimes: ['24:00'] }, { bridgeRelayUrl: 'file:///abc' },
    { phonePushDays: 'sometimes' }, { phonePushEnabled: 1 }, { externalPushUrl: 'javascript:void(0)' }]) {
    assert.equal((await post({ bridgeEnabled: true, ...patch })).status, 400);
  }
  const info = await api('/api/bridge/info');
  assert.equal(info.enabled, false);
  assert.deepEqual(info.phonePushTimes, ['08:30', '20:30']);
  assert.equal(info.relayUrl, 'https://ntfy.tedomum.fr');
  assert.equal(info.relayStatus, 'disabled');
});

test('card style defaults to white, rejects invalid values before mutation and persists on restart', async t => {
  const { api, dir, base, stop, start } = await isolated(t);
  assert.equal((await api('/api/state')).settings.cardStyle, 'white');
  assert.equal((await api('/api/settings', { cardStyle: 'category' })).settings.cardStyle, 'category');
  for (const cardStyle of [null, 'Category', {}, 1]) {
    const res = await fetch(base + '/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cardStyle, autoLaunch: true }) });
    assert.equal(res.status, 400);
  }
  const stored = JSON.parse(await readFile(path.join(dir, 'settings.json')));
  assert.equal(stored.cardStyle, 'category');
  assert.equal(stored.autoLaunch, false);
  await stop();
  await start();
  assert.equal((await api('/api/state')).settings.cardStyle, 'category');
  assert.equal((await api('/api/settings', { cardStyle: 'white' })).settings.cardStyle, 'white');
});

test('authenticated LAN update and delete refresh desktop via SSE and share the public snapshot', async t => {
  const { api, base } = await isolated(t, {
    notices: [{ id: 'one', status: 'todo', title: '原始标题', raw: 'private', runId: 'private' }],
  });
  const info = await api('/api/bridge/settings', { bridgeEnabled: true, bridgeRelayEnabled: false });
  const endpoint = 'http://127.0.0.1:' + info.port + '/bridge/v1/notices';
  const headers = { Authorization: 'Bearer ' + info.token, 'Content-Type': 'application/json' };
  const post = async (action, body, status = 200) => {
    const res = await fetch(endpoint + '/' + action, { method: 'POST', headers, body: JSON.stringify(body) });
    assert.equal(res.status, status);
    return res.json();
  };
  assert.equal((await fetch(endpoint + '/update', { method: 'POST' })).status, 401);
  const abort = new AbortController();
  const timeout = setTimeout(() => abort.abort(), 6000);
  t.after(() => { clearTimeout(timeout); abort.abort(); });
  const events = await fetch(base + '/api/desktop/stream', { signal: abort.signal });
  const reader = events.body.pipeThrough(new TextDecoderStream()).getReader();
  try {
    async function nextChange() {
      let buffer = '';
      while (!buffer.includes('event: notices')) {
        const chunk = await reader.read();
        assert.equal(chunk.done, false);
        buffer += chunk.value;
      }
    }
    const id = 'one';
    for (const bad of [{ title: '  ' }, { deadline: '2026-02-29' }, { deadline: '2028-02-29 24:00' },
      { date: '2026-04-31' }, { category: '假期' }, { note: 2 }, { status: 'bad' }]) {
      await post('update', { id, title: '应保持不变', ...bad }, 400);
    }
    assert.equal((await api('/api/state')).notices[0].title, '原始标题');
    assert.equal((await post('update', { id: 'missing' }, 404)).notFound, true);
    const updatedAt = Date.now() + 60_000;
    const { notice } = await post('update', { id, title: '  ' + '字'.repeat(90), category: '日程', note: '文'.repeat(550),
      date: '2028-02-29', time: '15:10', status: 'done', updatedAt });
    await nextChange();
    assert.equal(notice.title.length, 60);
    assert.equal(notice.detail.length, 500);
    assert.equal(notice.summary.length, 40);
    assert.equal(notice.category, '其他');
    assert.equal(notice.deadline, '2028-02-29 15:10');
    assert.equal(notice.updatedAt, updatedAt);
    assert.equal(notice.status, 'done');
    assert.ok(!('raw' in notice || 'runId' in notice));
    assert.deepEqual((await (await fetch(endpoint, { headers })).json()).notices, [notice]);
    const n = (await api('/api/state')).notices[0];
    assert.ok(n.archivedAt);
    assert.equal(n.prevStatus, 'todo');
    assert.equal((await post('update', { id, deadline: null, status: 'new' })).notice.deadline, null);
    await nextChange();
    assert.equal((await api('/api/state')).notices[0].archivedAt, undefined);
    const pc = await api('/api/notice/update', { id, title: '电脑修改', category: '志愿', deadline: '2028-02-29' });
    await nextChange();
    assert.deepEqual((await (await fetch(endpoint, { headers })).json()).notices, [pc.notice]);
    assert.deepEqual(await post('delete', { id }), { ok: true, deleted: true, id });
    await nextChange();
    assert.deepEqual((await api('/api/state')).notices, []);
    await post('delete', { id }, 404);
  } finally {
    clearTimeout(timeout);
    abort.abort();
    await reader.cancel().catch(() => {});
  }
});
