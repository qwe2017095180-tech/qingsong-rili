import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRelayServer } from '../relay/server.mjs';
import { RelayClient } from '../lib/relay.mjs';
import { generateBridgeSecret, deriveRelayMaterial, encryptEnvelope, ChunkAssembler, decryptFrameBlob,
  parsePairingUri, buildPairingUri } from '../lib/relay-crypto.mjs';
import QR from '../public/qr.js';

const secret = 'QingsongTestVectorSecret20261217';
const direction = 'phone2pc';
const config = { secret, direction };
const vector = { v: 2, id: 'vec-1', type: 'ping', ts: 1797491200000, client: 'ibetter', version: '1.7.0' };
const frame = 'qs2.abc123def456.1.1.ABEiM0RVZneImaq7SRv_b8gMlehIwYlAgHMkHZPpEbKd_t_gIi0jlg5xMu-J2pcCK59ME-9s2KuYKDRh46fkjpyK9gJ77-d6E0uRh6g6INi_OLCywv-PVWc9fUdQ_Hpv2dygXPDnSsYRQ0TrvEo7BXCqZAZ4db37dAVY';

test('v2 frozen HKDF, AES-GCM and gzip vector', () => {
  const { prk, pc2phoneTopic, phone2pcTopic, aesKey } = deriveRelayMaterial(secret);
  assert.equal(prk.toString('hex'), '6a01f948bedfbb6b98f442af73b72d1925c25ab5de93a973e8a1b79847611529');
  assert.equal(pc2phoneTopic, 'qs2-d-49602a5e619a7e39deab5e7b1d15d511');
  assert.equal(phone2pcTopic, 'qs2-u-6a90e3a91f9001a82726e9acb4347092');
  assert.equal(aesKey.toString('hex'), '3c550be681a2d6b6b239e349c6c72f9d168cc985cab04bca9b55640cf270ecdf');
  const iv = Buffer.from('00112233445566778899aabb', 'hex');
  assert.deepEqual(encryptEnvelope(vector, { ...config, iv, msgId: 'abc123def456' }), [frame]);
  const blob = new ChunkAssembler().add(frame);
  assert.deepEqual(decryptFrameBlob(blob, config), vector);
  assert.equal(decryptFrameBlob(blob.replace('lehI', 'lehl'), config), null);
  assert.equal(decryptFrameBlob(blob, { secret, direction: 'pc2phone' }), null);
  assert.equal(decryptFrameBlob(blob, { secret: generateBridgeSecret(), direction }), null);
});

test('200 notices assemble in reverse order, bound size and expire', () => {
  const notices = Array.from({ length: 200 }, () => ({ id: randomUUID(), title: randomBytes(48).toString('hex') }));
  const frames = encryptEnvelope({ notices }, config);
  assert.ok(frames.length > 1 && frames.every(f => f.split('.')[4].length <= 2400));
  const assembler = new ChunkAssembler();
  const blobs = frames.reverse().map(f => assembler.add(f)).filter(Boolean);
  assert.equal(blobs.length, 1);
  assert.deepEqual(decryptFrameBlob(blobs[0] + '=', config), { notices });
  assert.equal(assembler.add('qs2.abc123def456.1.33.aaa'), null);
  assert.equal(assembler.pending.size, 0);
  assembler.add('qs2.abc123def456.1.2.aaa', 1);
  assert.equal(assembler.add('qs2.abc123def456.2.2.bbb', 300001), null);
  assert.throws(() => encryptEnvelope({ data: randomBytes(70000).toString('hex') }, config));
});

test('pair URI and local QR matrices match reference byte-mode, mask 0', () => {
  const fields = { secret, relayUrl: 'https://ntfy.sh', lanToken: '12345678', lanAddress: '127.0.0.1:7790' };
  const uri = buildPairingUri(fields);
  assert.deepEqual(parsePairingUri(uri), fields);
  assert.equal(parsePairingUri('qingsong://pair?v=2&s=' + secret).relayUrl, fields.relayUrl);
  assert.throws(() => buildPairingUri({ secret, relayUrl: 'file:///tmp' }));
  assert.match(QR.svg(uri), /^<svg.*<path/);
  for (const [n, hash] of [
    [100, '214f57d714969b7767225c27591ba4bb0713ffc510cdc327ed89c3d2114244da'],
    [201, '9e41c976e02ad77fb66919b1764cdbc1a63265bec1d1f7643c1c5feae66df4c7'],
    [300, 'f951048ac5034091c41a01d71559b9ed89a26395b4217e70c3fdc95f7e02eb03'],
    [550, '24abb65c3c1ce595b92150133b28d327b24e5d0bd9c528092018e608c773775a']
  ]) {
    const matrix = QR.matrix('a'.repeat(n));
    assert.equal(createHash('sha256').update(JSON.stringify(matrix)).digest('hex'), hash);
  }
});

test('real HTTP and SSE: ping, atomic sync, replay, reconnect, offline snapshots', async t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'qs-v2-'));
  process.env.QINGSONG_DATA_DIR = tmp;
  const { syncRequest } = await import('../lib/bridge.mjs');
  const { store } = await import('../lib/store.mjs');
  const server = createRelayServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const relayUrl = 'http://127.0.0.1:' + server.address().port;
  const state = {};
  let runs = 0;
  const client = new RelayClient({ secret, relayUrl, state, onPing: () => ({ protocol: 2 }), onSync: syncRequest,
    onOrganize: () => { runs++; return { started: true, ok: true }; } });
  t.after(() => {
    client.stop();
    server.close();
    server.closeAllConnections();
    rmSync(tmp, { recursive: true, force: true });
  });
  async function until(check) {
    for (let i = 0; i < 150; i++) { if (await check()) return; await wait(20); }
    assert.fail('timed out waiting for relay ' + state.lastError);
  }
  async function send(type, id, data = {}) {
    for (const body of encryptEnvelope({ v: 2, ts: Date.now(), type, id, ...data }, config)) {
      assert.equal((await fetch(client.inbox, { method: 'POST', body })).status, 200);
    }
  }
  async function poll() {
    const text = await (await fetch(client.outbox + '/json?poll=1&since=all')).text();
    const assembler = new ChunkAssembler();
    return text.split('\n').filter(Boolean).map(line => assembler.add(JSON.parse(line).message))
      .filter(Boolean).map(blob => decryptFrameBlob(blob, { secret, direction: 'pc2phone' }));
  }
  assert.ok((await fetch(relayUrl + '/v1/health')).ok);
  client.start();
  await until(() => client.status === 'connected');
  await send('ping', 'hello', { version: '1.7.0' });
  await until(async () => (await poll())[0]?.type === 'pong');
  assert.equal(state.lastPhoneVersion, '1.7.0');
  const createItems = [{ clientId: 'local', title: '报告', date: '2026-12-18' }];
  await send('sync_request', 'create', { createItems });
  await until(async () => (await poll()).length === 2);
  const id = (await poll())[1].createdMap.local;
  assert.ok(id);
  await send('sync_request', 'create', { createItems });
  await send('sync_request', 'old', { ts: Date.now() - 601000, createItems });
  for (const status of ['done', 'new', 'skip', 'todo']) {
    await send('sync_request', status, { statusChanges: [{ id, status }] });
    await until(async () => (await poll()).at(-1)?.replyTo === status);
    assert.equal(store.notices[0].status, status);
  }
  assert.equal((await poll()).length, 6);
  assert.equal(syncRequest({ createItems: [{ ...createItems[0], clientId: 'b' }], statusChanges: [{ id, status: 'bad' }] }).ok, false);
  assert.equal(store.notices.length, 1);
  client.stop();
  await send('trigger_organize', 'run');
  await send('trigger_organize', 'run');
  await send('trigger_organize', 'future', { ts: Date.now() + 999999 });
  client.start();
  await until(async () => (await poll()).at(-1)?.type === 'organize_ack');
  await client.publishToPhone({ type: 'push_snapshot', notices: syncRequest({}).notices, push: null });
  const last = (await poll()).at(-1);
  assert.equal(last.type, 'push_snapshot');
  assert.equal(last.notices[0].status, 'todo');
  assert.ok(!('raw' in last.notices[0]));
  assert.equal(runs, 1);
  assert.ok(state.lastInboundId && state.lastPhoneSeenAt && state.lastPushAt);
});

test('429 retry preserves ciphertext, headers and publication order', async () => {
  const sent = [];
  const client = new RelayClient({ secret, fetchImpl: async (url, options) => {
    sent.push({ url, ...options });
    return new Response('', { status: sent.length === 1 ? 429 : 200 });
  } });
  await Promise.all([client.publishToPhone({ type: 'pong' }), client.publishToPhone({ type: 'push_snapshot' })]);
  assert.equal(sent.length, 3);
  assert.equal(sent[0].headers.Cache, 'yes');
  assert.equal(sent[0].headers.Title, 'qs2');
  assert.equal(sent[0].body, sent[1].body);
  assert.notEqual(sent[0].body, sent[2].body);
  client.stop();
});

test('42908 daily quota fails fast with actionable message', async () => {
  let calls = 0;
  const client = new RelayClient({ secret, fetchImpl: async () => {
    calls++;
    return new Response(JSON.stringify({ code: 42908, http: 429, error: 'limit reached: daily message quota reached' }),
      { status: 429, headers: { 'Retry-After': '9000' } });
  } });
  await assert.rejects(() => client.publishToPhone({ type: 'pong' }), /今日额度已用完.*切换备用中继/);
  assert.equal(calls, 1);
  client.stop();
});

test('self-hosted mailbox enforces TTL, count, body and topic limits', async t => {
  const relay = createRelayServer({ ttl: 500, maxMessages: 2, maxTopics: 1 }).listen(0, '127.0.0.1');
  await once(relay, 'listening');
  t.after(() => { relay.close(); relay.closeAllConnections(); });
  const base = 'http://127.0.0.1:' + relay.address().port;
  const post = (body, topic = 'demo') => fetch(base + '/' + topic, { method: 'POST', body });
  for (const word of ['a', 'b', 'c']) assert.ok((await post(word)).ok);
  assert.equal((await post('x'.repeat(4097))).status, 413);
  assert.equal((await post('x', 'other')).status, 429);
  const history = async () => (await (await fetch(base + '/demo/json?poll=1&since=all')).text())
    .split('\n').filter(Boolean).map(line => JSON.parse(line).message);
  assert.deepEqual(await history(), ['b', 'c']);
  await wait(510);
  assert.deepEqual(await history(), []);
});
