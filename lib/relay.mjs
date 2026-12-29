import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ChunkAssembler, deriveRelayMaterial, encryptEnvelope, decryptFrameBlob, normalizeRelayUrl } from './relay-crypto.mjs';

async function readShortText(res) {
  try { return (await res.text()).slice(0, 512); } catch { return ''; }
}

function messageEvent(line) {
  let event;
  try { event = JSON.parse(line); } catch { return; }
  if (event?.event === 'message' && typeof event.message === 'string' && /^[\w-]{1,128}$/.test(event.id || '')) return event;
}

export class RelayClient {
  status = 'disabled';
  chunks = new ChunkAssembler();
  peerChunks = new ChunkAssembler();
  peerSeen = new Set();
  queue = Promise.resolve();
  lifetime = new AbortController();

  constructor({ secret, relayUrl, fetchImpl = fetch, httpImpl = fetchImpl, state = {}, save = () => {},
    chunkDelayMs = 100, deviceId, deviceName, onPeerSnapshot, onPing, onSync, onOrganize,
    onStatus = () => {}, onConnected = () => {} }) {
    const { pc2phoneTopic, phone2pcTopic } = deriveRelayMaterial(secret);
    this.base = normalizeRelayUrl(relayUrl);
    this.inbox = this.base + '/' + phone2pcTopic;
    this.outbox = this.base + '/' + pc2phoneTopic;
    Object.assign(this, { secret, fetchImpl, httpImpl, state, save, chunkDelayMs, deviceId, deviceName,
      onPeerSnapshot, onPing, onSync, onOrganize, onStatus, onConnected });
    if (state.topic !== phone2pcTopic || state.base !== this.base) {
      Object.assign(state, { topic: phone2pcTopic, base: this.base, lastInboundId: null, lastPushAt: null,
        lastError: null, lastPhoneSeenAt: null, lastPhoneVersion: null, seenIds: [],
        lastPeerEventId: null, lastPeerSyncAt: null, lastPeerDeviceName: null });
    }
    this.seen = new Map(state.seenIds);
  }

  update(status, error = null) {
    this.status = status;
    this.state.lastError = error;
    this.save();
    this.onStatus();
  }

  start() {
    if (this.status !== 'disabled') return;
    this.lifetime = new AbortController();
    this.reconnectAndPoll();
  }

  stop() {
    clearTimeout(this.timer);
    this.lifetime.abort();
    this.controller?.abort();
    this.status = 'disabled';
  }

  reconnectAndPoll() {
    if (this.lifetime.signal.aborted) return;
    clearTimeout(this.timer);
    this.controller?.abort();
    this.controller = new AbortController();
    this.update('connecting');
    const { signal } = this.controller;
    this.listen(signal).catch(error => {
      if (signal.aborted) return;
      this.update('error', error.message);
      this.backoff = Math.min(60000, (this.backoff || 500) * 2);
      this.timer = setTimeout(() => this.reconnectAndPoll(), this.backoff).unref();
    });
  }

  async listen(signal) {
    if (this.deviceId && this.onPeerSnapshot) void this.listenPeer(signal);
    await this.listenChannel(signal, false);
  }

  async listenPeer(signal) {
    // 共用停止信号，独立重连。下行订阅的限流或断线不改变手机上行状态。
    let backoff = 500;
    while (!signal.aborted) {
      const startedAt = Date.now();
      try {
        await this.listenChannel(signal, true);
        return;
      } catch {
        if (signal.aborted) return;
        backoff = Date.now() - startedAt > 60000 ? 1000 : Math.min(60000, backoff * 2);
        await delay(backoff, undefined, { signal, ref: false }).catch(() => {});
      }
    }
  }

  async listenChannel(signal, peer) {
    const topic = peer ? this.outbox : this.inbox;
    const since = () => encodeURIComponent(peer ? this.state.lastPeerEventId || '12h' : this.state.lastInboundId || '10m');
    const receive = line => peer ? this.receivePeer(line, signal) : this.receive(line);
    for (const live of [false, true]) {
      const url = topic + (live ? '/sse?since=' : '/json?poll=1&since=') + since();
      const timeout = new AbortController();
      let timer;
      const reset = () => {
        clearTimeout(timer);
        timer = setTimeout(() => timeout.abort(), live ? 90000 : 20000).unref();
      };
      reset();
      try {
        const res = await this.httpImpl(url, { signal: AbortSignal.any([signal, timeout.signal]), redirect: 'error' });
        if (signal.aborted) { await res.body?.cancel(); return; }
        if (!res.ok) {
          await res.body?.cancel();
          throw Error(res.status === 429
            ? '中继订阅受限（HTTP 429），请在设置 → 手机互联与推送中切换备用中继'
            : '中继订阅 HTTP ' + res.status);
        }
        if (live && !peer) {
          this.update('connected');
          this.onConnected();
        }
        let buffer = '';
        const decoder = new TextDecoder();
        for await (const data of res.body) {
          reset();
          if (signal.aborted) return;
          if (live && !peer && this.backoff) this.backoff = 0;
          buffer += decoder.decode(data, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop();
          if (buffer.length > 65536) throw Error('中继响应过长');
          for (const line of lines) {
            if (signal.aborted) return;
            if (!live || line.startsWith('data:')) await receive(live ? line.slice(5) : line);
          }
        }
        if (live) throw Error('中继连接中断');
        if (!signal.aborted && buffer.trim()) await receive(buffer);
      } finally { clearTimeout(timer); }
    }
  }

  async receivePeer(line, signal = this.lifetime.signal) {
    if (signal.aborted) return;
    const event = messageEvent(line);
    if (!event) return;
    const blob = this.peerChunks.add(event.message);
    if (!blob) return;
    const msg = decryptFrameBlob(blob, { secret: this.secret, direction: 'pc2phone' });
    if (!msg || msg.v !== 2) return;
    if (typeof msg.originDeviceId === 'string' && msg.originDeviceId && msg.originDeviceId !== this.deviceId &&
        (msg.type === 'push_snapshot' || msg.type === 'sync_response') && Array.isArray(msg.notices) &&
        typeof msg.id === 'string' && msg.id && msg.id.length <= 128 && !this.peerSeen.has(msg.id)) {
      const { lastPeerSyncAt, lastPeerDeviceName } = this.state;
      this.state.lastPeerSyncAt = Date.now();
      this.state.lastPeerDeviceName = typeof msg.originDeviceName === 'string' && msg.originDeviceName || null;
      try { await this.onPeerSnapshot(msg); }
      catch (error) {
        Object.assign(this.state, { lastPeerSyncAt, lastPeerDeviceName });
        throw error;
      }
      if (signal.aborted) return;
      this.peerSeen.add(msg.id);
      if (this.peerSeen.size > 512) this.peerSeen.delete(this.peerSeen.values().next().value);
    }
    // 本机帧也向前移动游标，但不能越过尚未拼齐的快照或处理失败的消息。
    if (!this.peerChunks.pending.size) this.state.lastPeerEventId = event.id;
    this.save();
  }

  receive(line) {
    const event = messageEvent(line);
    if (!event) return;
    const blob = this.chunks.add(event.message);
    // Never checkpoint past incomplete chunks, so a restart can re-fetch them.
    if (!this.chunks.pending.size) this.state.lastInboundId = event.id;
    if (!blob) return;
    const msg = decryptFrameBlob(blob, { secret: this.secret, direction: 'phone2pc' });
    const now = Date.now();
    if (msg?.v !== 2 || typeof msg.id !== 'string' || !msg.id || msg.id.length > 128 ||
        !Number.isFinite(msg.ts) || Math.abs(msg.ts - now) > 600000 ||
        !['ping', 'sync_request', 'trigger_organize'].includes(msg.type)) return;
    for (const [id, expires] of this.seen) if (expires < now) this.seen.delete(id);
    if (this.seen.has(msg.id)) return;
    this.seen.set(msg.id, msg.ts + 600000);
    this.state.seenIds = [...this.seen];
    this.state.lastPhoneSeenAt = now;
    if (typeof msg.version === 'string') this.state.lastPhoneVersion = msg.version.slice(0, 64);
    this.save();
    this.reply(msg).catch(error => {
      if (this.status !== 'disabled') {
        this.state.lastError = error.message;
        this.save();
        this.onStatus();
      }
    });
  }

  async reply(msg) {
    const [type, callback] = {
      ping: ['pong', this.onPing], sync_request: ['sync_response', this.onSync],
      trigger_organize: ['organize_ack', this.onOrganize],
    }[msg.type];
    const result = await callback?.(msg);
    await this.publishToPhone({ type, replyTo: msg.id, serverTime: Date.now(), ...result });
  }

  publishToPhone(envelope) {
    const origin = this.deviceId ? { syncMode: 'merge', originDeviceId: this.deviceId, originDeviceName: this.deviceName } : {};
    const frames = encryptEnvelope({ v: 2, id: randomUUID(), ts: Date.now(), ...envelope, ...origin },
      { secret: this.secret, direction: 'pc2phone' });
    const signal = this.lifetime.signal;
    const job = this.queue.then(async () => {
      for (let i = 0; i < frames.length; i++) {
        const body = frames[i];
        if (i > 0 && this.chunkDelayMs > 0) await delay(this.chunkDelayMs, undefined, { signal });
        for (let attempt = 0; ; attempt++) {
          signal.throwIfAborted();
          const res = await this.fetchImpl(this.outbox, { method: 'POST', body, redirect: 'error',
            headers: { 'Content-Type': 'text/plain; charset=utf-8', Cache: 'yes', Title: 'qs2' },
            signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]) });
          if (res.ok) { await res.body?.cancel(); break; }
          if (res.status === 429) {
            const retryAfter = Number.parseInt(res.headers?.get?.('retry-after') || '', 10);
            const text = await readShortText(res);
            const dailyQuota = /42908|daily message quota/i.test(text) || (Number.isFinite(retryAfter) && retryAfter > 30);
            if (dailyQuota) {
              throw Error('中继服务器今日额度已用完（HTTP 429），请在设置 → 手机互联与推送中切换备用中继后重新扫码');
            }
            if (attempt >= 2) throw Error('中继服务器请求过于频繁（HTTP 429），请稍后重试或切换备用中继');
            const waitMs = Number.isFinite(retryAfter) && retryAfter > 0
              ? Math.min(5000, Math.max(500, retryAfter * 1000))
              : 750 * 2 ** attempt;
            await delay(waitMs, undefined, { signal });
            continue;
          }
          await res.body?.cancel();
          throw Error('中继推送 HTTP ' + res.status);
        }
      }
      if (!signal.aborted) {
        this.state.lastPushAt = Date.now();
        if (this.status === 'connected') this.state.lastError = null;
        this.save();
        this.onStatus();
      }
      return { ok: true, parts: frames.length };
    });
    this.queue = job.catch(() => {});
    return job;
  }
}
