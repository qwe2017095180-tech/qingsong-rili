import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createRelayServer } from '../relay/server.mjs';
import { RelayClient } from '../lib/relay.mjs';
import { buildPairingUri, parsePairingUri, generateBridgeSecret, deriveRelayMaterial,
  ChunkAssembler, decryptFrameBlob, encryptEnvelope } from '../lib/relay-crypto.mjs';
import { mergeNoticesAndTombstones as merge, mergeTombstones, pruneTombstones, tombstoneList } from '../lib/sync-merge.mjs';

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const nowMs = 1800000000000;
const card = (id, fields = {}) => ({ id, title: '交实验报告', group: '班级群', status: 'todo',
  createdAt: nowMs - HOUR, updatedAt: nowMs - HOUR, ...fields });

test('same ID resolves by time, status, detail length and title, independent of input order', () => {
  const versions = [
    card('one', { status: 'done', updatedAt: nowMs - 1 }),
    ...['new', 'todo', 'skip', 'done'].map(status => card('one', { status, updatedAt: nowMs })),
    card('one', { status: 'done', updatedAt: nowMs, detail: 'ABC', title: 'B' }),
    card('one', { status: 'done', updatedAt: nowMs, detail: 'ABC', title: 'A' }),
  ];
  for (let i = 1; i < versions.length; i++) {
    const localNotices = [versions[i - 1]];
    const remoteNotices = [versions[i]];
    const result = merge({ localNotices, remoteNotices, nowMs });
    assert.deepEqual(result.notices, remoteNotices);
    assert.equal(result.updatedCount, 1);
    assert.equal(result.changed, true);
    const reversed = merge({ localNotices: remoteNotices, remoteNotices: localNotices, nowMs });
    assert.deepEqual(reversed.notices, remoteNotices);
    assert.equal(reversed.changed, false);
  }
  const old = card('local', { updatedAt: undefined });
  const more = card('remote', { title: '其他事项' });
  const result = merge({ localNotices: [old], remoteNotices: [more], nowMs });
  assert.equal(result.addedCount, 1);
  assert.equal(result.notices.length, 2);
  assert.equal(merge({ localNotices: result.notices, remoteNotices: [more, old], nowMs }).changed, false);
});

test('deletion wins at equality, newer edits revive, omission never deletes, repeated merges are silent', () => {
  const localNotices = [card('delete'), card('keep', { title: '保留' })];
  const remoteTombstones = [{ id: 'delete', deletedAt: nowMs - HOUR }];
  const deleted = merge({ localNotices, remoteNotices: [card('delete', { updatedAt: null })], remoteTombstones, nowMs });
  assert.deepEqual(deleted.notices, [localNotices[1]]);
  assert.equal(deleted.deletedCount, 1);
  const revived = merge({ localNotices: deleted.notices, localTombstones: deleted.tombstones,
    remoteNotices: [card('delete', { updatedAt: nowMs })], nowMs });
  assert.equal(revived.addedCount, 1);
  assert.equal(revived.notices.length, 2);
  assert.equal(merge({ localNotices: revived.notices, localTombstones: deleted.tombstones,
    remoteNotices: localNotices, remoteTombstones, nowMs }).changed, false);
  assert.equal(merge({ localNotices: [], remoteTombstones, nowMs }).changed, true);
});

test('tombstones union by latest timestamp, cap 200, expire only before day 30 and sort ties by ID', () => {
  const stamps = Array.from({ length: 205 }, (_, i) => ({ id: String(i), deletedAt: nowMs - i }));
  const pruned = pruneTombstones(stamps, nowMs);
  assert.equal(Object.keys(pruned).length, 200);
  assert.deepEqual(tombstoneList(pruned), stamps.slice(0, 200));
  const map = mergeTombstones({ older: nowMs - 30 * DAY - 1, boundary: nowMs - 30 * DAY, b: nowMs - 1 },
    [{ id: 'b', deletedAt: nowMs }, { id: 'a', deletedAt: nowMs }, { id: 'b', deletedAt: nowMs - 2 }], nowMs);
  assert.deepEqual(tombstoneList(map), [{ id: 'a', deletedAt: nowMs }, { id: 'b', deletedAt: nowMs },
    { id: 'boundary', deletedAt: nowMs - 30 * DAY }]);
  assert.deepEqual(pruneTombstones(map, nowMs, { maxAgeMs: 20, maxCount: 1 }), { a: nowMs });
  assert.deepEqual(mergeTombstones({}, [{ id: '__proto__', deletedAt: nowMs }], nowMs), { ['__proto__']: nowMs });
});

test('WeChat deduplication uses day, 48h same group and 24h one deadline, then stable identity and fuller content', () => {
  const day = '2030-01-01';
  for (const [a, b] of [
    [{ deadline: day + ' 10:00', group: '甲群' }, { deadline: day + ' 11:00' }],
    [{ createdAt: nowMs - 48 * HOUR }, {}],
    [{ createdAt: nowMs - 24 * HOUR, deadline: day }, {}],
  ]) {
    const mac = Object.freeze(card('mac', { detail: '相关链接、材料与提交要求', originDeviceId: 'pc-mac', ...a }));
    const win = Object.freeze(card('win', { title: '交 实验报告！', detail: '短', status: 'done',
      externalId: 'phone-id', originDeviceId: 'pc-win', createdAt: nowMs, updatedAt: nowMs, ...b }));
    const result = merge({ localNotices: [mac], remoteNotices: [win], nowMs });
    assert.equal(result.notices.length, 1);
    const [item] = result.notices;
    assert.equal(item.id, win.id);
    assert.equal(item.externalId, 'phone-id');
    assert.equal(item.detail, mac.detail);
    assert.equal(item.status, 'done');
    assert.equal(item.deadline, b.deadline || a.deadline || null);
    assert.equal(result.dedupedCount, 1);
    assert.deepEqual(result.tombstones, { mac: nowMs });
    assert.deepEqual(merge({ localNotices: [win], remoteNotices: [mac], nowMs }).notices, result.notices);
    assert.equal(merge({ localNotices: [item], remoteNotices: [win, mac], localTombstones: result.tombstones, nowMs }).changed, false);
  }
  for (const [createdAt, expected] of [[nowMs - 2 * HOUR, 'z'], [nowMs - HOUR, 'a']]) {
    const result = merge({ localNotices: [card('a')], remoteNotices: [card('z', { createdAt })], nowMs });
    assert.equal(result.notices[0].id, expected);
  }
});

test('a filled deadline joins duplicates across groups immediately and survives replay of the unfilled version', () => {
  const notices = [
    card('a', { group: '甲', deadline: null, updatedAt: nowMs }),
    card('b', { group: '乙', deadline: '2030-01-01', createdAt: nowMs - 2 }),
    card('c', { group: '甲', deadline: '2030-01-01', createdAt: nowMs - 1 }),
  ];
  const result = merge({ localNotices: [notices[0]], remoteNotices: notices.slice(1), nowMs });
  assert.equal(result.dedupedCount, 2);
  assert.deepEqual(result.notices, [{ ...notices[0], deadline: '2030-01-01' }]);
  assert.deepEqual(result.tombstones, { b: nowMs, c: nowMs });
  const repeated = merge({ localNotices: result.notices, localTombstones: result.tombstones, remoteNotices: notices, nowMs });
  assert.equal(repeated.changed, false);
});

test('deduplication requires the actual Jaccard threshold and never crosses dates, periods or selection stages', () => {
  const long = '请同学们及时登录综合信息管理系统提交本学期高校奖学金申请材料';
  const count = (a, b) => merge({ localNotices: [card('a', a)], remoteNotices: [card('b', b)], nowMs }).dedupedCount;
  assert.equal(count({ title: long }, { title: long + '表' }), 1);
  for (const [a, b] of [
    [{ title: '交报告' }, { title: '交报告并参加答辩' }],
    [{ title: long + '第八周' }, { title: long + '第九周' }],
    [{ title: long + '1' }, { title: long + '2' }],
    [{ title: long + '初选' }, { title: long + '补选' }],
    [{ deadline: '2030-01-01' }, { deadline: '2030-01-02' }],
    [{ group: '' }, { group: '' }],
    [{}, { group: '别群' }],
    [{}, { createdAt: nowMs - 49 * HOUR - 1 }],
    [{ deadline: '2030-01-01' }, { createdAt: nowMs - 25 * HOUR - 1 }],
    [{ deadline: '2030-01-01', title: long }, { title: long + '表' }],
  ]) assert.equal(count(a, b), 0);
});

test('v2.2 validates before editing, persists device identity, protects local fields and never re-pushes peers', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'qs-merge-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  process.env.QINGSONG_DATA_DIR = dir;
  process.env.QS_BRIDGE = '0';
  const { initBridge, applyPeerSnapshot, syncRequest, createNoticeItem, createAgendaNotices } = await import('../lib/bridge.mjs');
  const { store, ensureDeviceId } = await import('../lib/store.mjs');
  let changes = 0, pushes = 0;
  await initBridge({ onNoticesUpdated: () => changes++ });
  const id = ensureDeviceId();
  assert.match(id, /^pc-[a-f0-9]{16}$/);
  store.reloadSettings();
  assert.equal(store.settings.bridgeDeviceId, id);
  const [local] = store.upsertNotices([{ title: '提取结果', raw: '本机原文', group: '测试群' }]).addedNotices;
  const manual = createNoticeItem({ title: '手动事项' }).notice;
  const item = { title: '手机日程', date: '2030-06-01', clientId: 'agenda' };
  const agenda = createAgendaNotices([item]).results[0];
  for (const n of [manual, local, store.findNotice(agenda.id)]) assert.equal(n.originDeviceId, id);
  const save = t.mock.method(store, 'saveNotices');
  const saveRelay = t.mock.method(store, 'saveRelay');
  changes = 0;
  store.onNoticesChanged = () => pushes++;
  for (const invalid of [{ relayNotices: null }, { relayNotices: {} }, { relayNotices: [null] },
    { relayNotices: Array(301).fill(local) }, { tombstones: null }, { tombstones: [{}] },
    { tombstones: Array(201).fill({ id: 'x', deletedAt: Date.now() }) }]) {
    assert.equal(syncRequest({ ...invalid, createItems: [{ ...item, clientId: 'new' }],
      updateItems: [{ id: local.id, title: '不应修改' }], deleteIds: [manual.id] }).ok, false);
  }
  assert.equal(save.mock.callCount(), 0);
  assert.equal(saveRelay.mock.callCount(), 0);
  const peer = { originDeviceId: 'pc-peer', notices: [{ ...local, status: 'done', updatedAt: Date.now() + 1,
    raw: '其他电脑的原文', runId: '不应导入' }], tombstones: [] };
  assert.equal(applyPeerSnapshot(peer).changed, true);
  assert.equal(store.findNotice(local.id).raw, '本机原文');
  assert.ok(store.findNotice(local.id).archivedAt);
  assert.equal(applyPeerSnapshot(peer).changed, false);
  assert.equal(changes, 1);
  assert.equal(save.mock.callCount(), 1);
  assert.equal(saveRelay.mock.callCount(), 1);
  assert.deepEqual(save.mock.calls[0].arguments, [{ silent: true }]);
  const response = syncRequest({ deleteIds: ['unseen', manual.id], relayNotices: [manual, { ...manual, id: 'unseen' }] });
  assert.ok(response.ok);
  assert.equal(response.syncMode, 'merge');
  assert.equal(response.originDeviceId, id);
  assert.deepEqual(response.tombstones.map(t => t.id).sort(), [manual.id, 'unseen'].sort());
  assert.equal(response.notices.length, 2);
  assert.ok(!response.notices.some(n => 'raw' in n || 'runId' in n));
  assert.equal(syncRequest({ syncMode: 'merge', relayNotices: response.notices, tombstones: response.tombstones }).ok, true);
  assert.equal(changes, 2);
  assert.equal(save.mock.callCount(), 2);
  assert.equal(pushes, 0);
});

async function until(check, reason, timeout = 7000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = await check();
    if (result) return result;
    await wait(40);
  }
  assert.fail('Timed out waiting for ' + reason);
}

// Windows 自定义动态端口段可能包含 fetch 禁用的端口，隔离测试使用高位端口。
async function listenLocal(server) {
  for (let attempt = 0; ; attempt++) {
    try {
      server.listen(randomInt(20000, 45000), '127.0.0.1');
      await once(server, 'listening');
      return server;
    } catch (error) {
      if (attempt >= 5 || !['EADDRINUSE', 'EACCES'].includes(error.code)) throw error;
    }
  }
}

async function mailbox(t, secret = generateBridgeSecret()) {
  const server = await listenLocal(createRelayServer());
  const url = 'http://127.0.0.1:' + server.address().port;
  const { pc2phoneTopic, phone2pcTopic } = deriveRelayMaterial(secret);
  const outbox = url + '/' + pc2phoneTopic;
  const inbox = url + '/' + phone2pcTopic;
  const posts = [];
  server.on('request', req => { if (req.method === 'POST') posts.push(req.url); });
  const stop = async () => {
    if (!server.listening) return;
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  };
  t.after(stop);
  async function send(direction, data) {
    const frames = encryptEnvelope({ v: 2, ts: Date.now(), id: randomUUID(), ...data }, { secret, direction });
    let event;
    for (const body of frames) {
      const res = await fetch(direction === 'phone2pc' ? inbox : outbox, { method: 'POST', body });
      assert.equal(res.status, 200);
      event = await res.json();
    }
    return event.id;
  }
  async function messages() {
    const response = await fetch(outbox + '/json?poll=1&since=all');
    const assembler = new ChunkAssembler();
    return (await response.text()).split('\n').filter(Boolean)
      .map(line => assembler.add(JSON.parse(line).message)).filter(Boolean)
      .map(blob => decryptFrameBlob(blob, { secret, direction: 'pc2phone' }));
  }
  return { url, secret, inbox, outbox, phone2pcTopic, stop, send, messages, posts,
    settings: { bridgeEnabled: true, bridgeRelayEnabled: true, bridgeSecret: secret, bridgeRelayUrl: url } };
}

async function freePort() {
  const server = await listenLocal(net.createServer());
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return String(port);
}

// 每个进程都运行正式 server + bridge + RelayClient，隔离本机设置、通知、墓碑及游标。
async function desktop(t, { settings = {}, notices = [], relay = {} } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'qs-pc-'));
  const fixture = { settings: { phonePushEnabled: false, notifyBeforeDeadline: false, ...settings }, notices, relay };
  for (const [name, data] of Object.entries(fixture)) await writeFile(path.join(dir, name + '.json'), JSON.stringify(data));
  const [port, bridgePort] = await Promise.all([freePort(), freePort()]);
  const base = 'http://127.0.0.1:' + port;
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: fileURLToPath(new URL('../', import.meta.url)), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, QINGSONG_DATA_DIR: dir, WECHAT_DECRYPT_DIR: path.join(dir, 'missing-wechat'),
      PORT: port, QS_BRIDGE_PORT: bridgePort, NO_OPEN: '1', QS_DISABLE_AUTO_UPDATE: '1',
      QS_BRIDGE: '0', DEEPSEEK_API_KEY: '', OPENAI_API_KEY: '' },
  });
  const exited = once(child, 'exit');
  async function stop() {
    if (child.exitCode === null && !child.killed) child.kill();
    await exited;
  }
  t.after(async () => { await stop(); await rm(dir, { recursive: true, force: true, maxRetries: 3 }); });
  let log = '';
  child.stderr.on('data', data => { log += data; });
  child.stdout.on('data', data => { log += data; });
  await until(() => {
    assert.equal(child.exitCode, null, log);
    return log.includes(base);
  }, 'isolated desktop startup');
  async function api(route, body, status = 200, origin = base) {
    const response = await fetch(base + '/api/' + route, {
      method: body === undefined ? 'GET' : 'POST', signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify(body),
    });
    assert.equal(response.status, status);
    return response.json();
  }
  const info = () => api('bridge/info');
  const cards = async () => (await api('state')).notices;
  const read = async name => JSON.parse(await readFile(path.join(dir, name + '.json'), 'utf8'));
  if (settings.bridgeEnabled) await until(async () => (await info()).relayStatus === 'connected', 'phone channel');
  return { api, base, read, cards, info, stop };
}

test('peer retry leaves phone SSE connected, assembles independent frames and ignores self, legacy and replay', async t => {
  const box = await mailbox(t);
  const state = { topic: 'old', base: box.url, lastInboundId: 'old', lastPeerEventId: 'old' };
  const observed = [], requests = [], signals = [];
  let failOnce = true;
  const client = new RelayClient({ secret: box.secret, relayUrl: box.url, deviceId: 'pc-win', deviceName: 'Windows',
    state, onPeerSnapshot: msg => observed.push(msg), onPing: () => ({ ok: true }),
    httpImpl: async (url, options) => {
      requests.push(url);
      if (url.startsWith(box.outbox) && failOnce) {
        failOnce = false;
        return new Response('', { status: 503 });
      }
      if (url.includes('/sse?')) signals.push(options.signal);
      return fetch(url, options);
    } });
  t.after(() => client.stop());
  assert.equal(state.lastPeerEventId, null);
  assert.equal(state.lastInboundId, null);
  client.start();
  await until(() => client.status === 'connected', 'connected phone while peer is unavailable');
  const phoneEvent = await box.send('phone2pc', { type: 'ping', id: 'phone-ping' });
  await until(async () => (await box.messages()).some(m => m.replyTo === 'phone-ping'), 'phone pong');
  const peer = { type: 'sync_response', originDeviceId: 'pc-mac', originDeviceName: 'Mac', id: 'peer-id',
    ts: Date.now() - 11 * HOUR, notices: [card('x', { detail: randomBytes(4200).toString('hex') })] };
  await box.send('pc2phone', { type: 'push_snapshot', notices: [] });
  await client.publishToPhone({ type: 'push_snapshot', notices: [] });
  await box.send('pc2phone', peer);
  const peerEvent = await box.send('pc2phone', peer);
  await until(() => state.lastPeerEventId === peerEvent && signals.length === 2, 'peer retry and backlog');
  assert.equal(observed.length, 1);
  assert.deepEqual(observed[0].notices, peer.notices);
  assert.notEqual(client.chunks, client.peerChunks);
  assert.equal(state.lastInboundId, phoneEvent);
  assert.equal(state.lastPeerDeviceName, 'Mac');
  assert.ok(state.lastPeerSyncAt);
  assert.equal(requests.filter(s => s === box.outbox + '/json?poll=1&since=12h').length, 2);
  assert.equal(requests.filter(s => s.startsWith(box.inbox)).length, 2);
  assert.equal(client.status, 'connected');
  assert.equal(state.lastError, null);
  client.reconnectAndPoll();
  await until(() => client.status === 'connected' && signals.length === 4, 'resubscription');
  assert.ok(requests.includes(box.outbox + '/json?poll=1&since=' + peerEvent));
  assert.ok(requests.includes(box.inbox + '/json?poll=1&since=' + phoneEvent));
  client.stop();
  assert.ok(signals.every(signal => signal.aborted));
  assert.equal(client.status, 'disabled');
});

test('two online desktop processes exchange create, deadline, done and delete exactly once with no echo', async t => {
  const box = await mailbox(t);
  const mac = await desktop(t, { settings: box.settings });
  const win = await desktop(t, { settings: box.settings });
  const a = await mac.info(), b = await win.info();
  assert.notEqual(a.deviceId, b.deviceId);
  assert.equal(a.secret, b.secret);
  const stream = new AbortController();
  t.after(() => stream.abort());
  const response = await fetch(win.base + '/api/desktop/stream', { signal: stream.signal });
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let events = '';
  const reading = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        events += value;
      }
    } catch (error) { if (!stream.signal.aborted) throw error; }
  })();
  const { id } = await mac.api('agenda', { clientId: 'manual', title: '实验答辩', date: '2030-02-01' });
  await until(async () => (await win.cards()).some(n => n.id === id && n.originDeviceId === a.deviceId), 'Mac → Win');
  await until(() => events.includes('event: notices'), 'local SSE refresh');
  stream.abort();
  await reading;
  assert.equal((await win.info()).lastPeerDeviceName, a.deviceName);
  assert.equal((await mac.info()).lastPeerSyncAt, null);
  const deadline = '2030-02-03 15:30';
  await win.api('notice/update', { id, deadline });
  await until(async () => (await mac.cards())[0]?.deadline === deadline, 'Win deadline → Mac');
  await win.api('notice', { id, status: 'done' });
  await until(async () => (await mac.cards())[0]?.archivedAt, 'Win done → Mac');
  assert.equal((await mac.cards())[0].status, 'done');
  await win.api('notice/delete', { id });
  await until(async () => !(await mac.cards()).length, 'Win deletion → Mac');
  assert.ok((await mac.read('relay')).tombstones[id]);
  assert.equal((await mac.read('relay')).tombstones[id], (await win.read('relay')).tombstones[id]);
  await wait(2800); // 越过正常通知保存触发的 2.5 秒防抖窗口。
  const messages = await box.messages();
  assert.equal(box.posts.length, 4);
  assert.deepEqual(messages.map(m => m.originDeviceId), [a.deviceId, b.deviceId, b.deviceId, b.deviceId]);
  assert.ok(messages.every(m => m.type === 'push_snapshot' && m.syncMode === 'merge' && m.push === null));
  assert.deepEqual((await win.api('notifications/pending')).notifications, []);
  assert.ok((await mac.info()).lastPeerSyncAt);
  // 手机的一条请求在两台电脑各产生一次独立应答，双方接收对方的响应也不回推。
  await box.send('phone2pc', { type: 'sync_request', id: 'one-request', syncMode: 'merge', clientDeviceId: 'phone-1' });
  await until(async () => (await box.messages()).filter(m => m.replyTo === 'one-request').length === 2, 'two responses');
  const replies = (await box.messages()).slice(4);
  assert.ok(replies.every(m => m.type === 'sync_response' && m.tombstones[0].id === id));
  assert.deepEqual(new Set(replies.map(m => m.originDeviceId)), new Set([a.deviceId, b.deviceId]));
  assert.equal(box.posts.length, 7);
});

test('phone carries the Mac snapshot across an empty mailbox, merges Win-only notices and relays deletions', async t => {
  const first = await mailbox(t);
  const then = Date.now() - 4 * DAY;
  const oldCard = (id, fields) => card(id, { createdAt: then, updatedAt: then, ...fields });
  const mac = await desktop(t, { settings: first.settings, notices: [
    oldCard('mac-1', { deadline: '2030-06-01', detail: '报告需要图表和说明', raw: '本地聊天原文' }),
    oldCard('mac-2', { title: '参加讨论' }), oldCard('mac-3', { title: '报名活动' }),
    oldCard('archived', { title: '已交材料', status: 'done', archivedAt: then, detail: '文'.repeat(500) }),
  ], relay: { tombstones: { gone: then + 1000 } } });
  const cached = await until(async () => (await first.messages()).find(m => m.type === 'push_snapshot'), 'phone cache');
  assert.equal(cached.notices.find(n => n.id === 'archived').detail.length, 120);
  assert.equal(cached.tombstones[0].id, 'gone');
  assert.ok(cached.notices.every(n => !('raw' in n)));
  await mac.stop();
  await first.stop();

  // 新中继沿用同一口令，原信箱已过期，当前电脑只能从手机缓存取得 Mac 的内容。
  const box = await mailbox(t, first.secret);
  assert.deepEqual(await box.messages(), []);
  const win = await desktop(t, { settings: box.settings, notices: [
    oldCard('win-1', { title: '交 实验报告！', deadline: '2030-06-01 17:00', createdAt: Date.now(), updatedAt: Date.now() }),
    oldCard('win-2', { title: '仅在 Windows 添加的待办' }), oldCard('gone', { title: '另一台电脑已删除' }),
  ] });
  await box.send('phone2pc', { id: 'catch-up', type: 'sync_request', syncMode: 'merge', clientDeviceId: 'phone-test',
    relayNotices: cached.notices, tombstones: cached.tombstones });
  const result = await until(async () => (await box.messages()).find(m => m.replyTo === 'catch-up'), 'offline handoff');
  assert.equal(result.ok, true);
  assert.equal(result.originDeviceId, (await win.info()).deviceId);
  assert.equal(result.syncMode, 'merge');
  assert.deepEqual(result.notices.map(n => n.id).sort(), ['archived', 'mac-1', 'mac-2', 'mac-3', 'win-2']);
  assert.deepEqual(result.tombstones.map(t => t.id).sort(), ['gone', 'win-1']);
  const merged = result.notices.find(n => n.id === 'mac-1');
  assert.equal(merged.deadline, '2030-06-01 17:00');
  assert.equal(merged.detail, '报告需要图表和说明');
  assert.deepEqual((await win.read('notices')).map(n => n.id).sort(), result.notices.map(n => n.id).sort());
  assert.equal((await win.read('relay')).tombstones.gone, then + 1000);
});

test('local import validates origin and URI before mutation, preserves LAN and device, replays 12h and sends local snapshot', async t => {
  const box = await mailbox(t);
  const now = Date.now();
  const history = await box.send('pc2phone', { type: 'push_snapshot', originDeviceId: 'pc-mac',
    originDeviceName: 'Mac', ts: now - 11 * HOUR, notices: [card('peer', { title: '另一台电脑的待办' })] });
  const pc = await desktop(t, {
    settings: { bridgeEnabled: false, bridgeRelayEnabled: false, bridgeToken: 'LOCAL789' },
    notices: [card('mine', { title: '本机待办' })],
    relay: { topic: box.phone2pcTopic, base: box.url, lastPeerEventId: history, lastInboundId: 'obsolete',
      lastPushAt: now, tombstones: { removed: now - HOUR } },
  });
  const before = await pc.info();
  const uri = buildPairingUri({ secret: box.secret, relayUrl: box.url, lanToken: 'OTHER456', lanAddress: '192.0.2.1:7790' });
  const route = 'bridge/import-pairing';
  assert.equal((await pc.api(route, { uri }, 403, 'https://other.example')).ok, false);
  for (const bad of [null, {}, 'invalid', uri.replace('v=2', 'v=1'), uri.replace('pair?', 'else?'),
    uri.replace(box.secret, 'bad'), uri.replace(encodeURIComponent(box.url), 'file%3A%2F%2F%2Fabc'),
    uri + '&s=' + box.secret, 'qingsong://pair?v=2&s=' + box.secret]) {
    const result = await pc.api(route, { uri: bad }, 400);
    assert.equal(result.ok, false);
    assert.ok(!result.error.includes(box.secret));
  }
  assert.equal((await pc.info()).secret, before.secret);
  assert.equal((await pc.info()).enabled, false);
  const info = await pc.api(route, { uri });
  assert.equal(info.secret, box.secret);
  assert.equal(info.relayUrl, box.url);
  assert.ok(info.enabled && info.relayEnabled && info.listening);
  assert.equal(info.deviceId, before.deviceId);
  assert.equal(info.token, 'LOCAL789');
  assert.equal(parsePairingUri(info.pairingUri).lanAddress, parsePairingUri(before.pairingUri).lanAddress);
  assert.equal(parsePairingUri(info.pairingUri).lanToken, before.token);
  const persisted = await pc.read('settings');
  assert.equal(persisted.bridgeToken, before.token);
  assert.equal(persisted.bridgeSecret, box.secret);
  assert.equal(persisted.bridgeRelayUrl, box.url);
  assert.equal(persisted.phonePushEnabled, false);
  await until(async () => (await pc.info()).lastPeerDeviceName === 'Mac', 'history merged after clearing cursors');
  assert.deepEqual((await pc.cards()).map(n => n.id).sort(), ['mine', 'peer']);
  const sent = await until(async () => (await box.messages()).find(m => m.originDeviceId === info.deviceId), 'join broadcast');
  assert.ok(sent.notices.some(n => n.id === 'mine'));
  assert.equal(sent.tombstones[0].id, 'removed');
  assert.equal(sent.push, null);
  assert.equal((await pc.read('relay')).lastInboundId, null);
  assert.equal((await pc.info()).syncMode, 'merge');
  await pc.api(route, { uri });
  await until(async () => (await box.messages()).filter(m => m.originDeviceId === info.deviceId).length === 2,
    're-import of the same URI restarts subscription and re-sends local snapshot');
});

test('archive expiry and explicit bulk clear both retain deletions while keeping active cards', async t => {
  const now = Date.now();
  const pc = await desktop(t, { notices: [card('active'), card('done', { status: 'done', archivedAt: now }),
    card('skip', { status: 'skip' }), card('expired', { archivedAt: now - 8 * DAY, status: 'done' })] });
  await until(async () => (await pc.read('relay')).tombstones?.expired, 'archive expiry');
  assert.equal((await pc.api('archive/clear', {})).removed, 2);
  assert.deepEqual((await pc.cards()).map(n => n.id), ['active']);
  assert.deepEqual(Object.keys((await pc.read('relay')).tombstones).sort(), ['done', 'expired', 'skip']);
});
