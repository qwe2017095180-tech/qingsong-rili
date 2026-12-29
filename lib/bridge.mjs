// 轻松打卡连接服务：局域网直连和 v2 跨网加密中继。
// - 独立端口（默认 7790），只暴露 /bridge/v1/* 日程读写，不暴露设置、API Key、群列表和聊天内容
// - 默认关闭；在 http://127.0.0.1:7788/bridge.html 手动开启，或用 QS_BRIDGE=1 启动
// - 每个请求都要带 Authorization: Bearer <配对码>
// 协议说明见 iBetter 仓库 docs/QINGSONG_INTEGRATION.md
import http from 'node:http';
import os from 'node:os';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { store, cryptoId, ensureDeviceId, validateBridgeSettings } from './store.mjs';

import { RelayClient } from './relay.mjs';
import { generateBridgeSecret, buildPairingUri, parsePairingUri } from './relay-crypto.mjs';
import { mergeNoticesAndTombstones, tombstoneList } from './sync-merge.mjs';
import { evaluatePhoneSchedule, seedElapsedSlotsForAddedTimes } from './scheduler.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const BRIDGE_PORT = Number(process.env.QS_BRIDGE_PORT) || 7790;
export const PROTOCOL = 2;
const statuses = ['new', 'todo', 'done', 'skip'];
const deviceName = os.hostname();
let hooks = {}, relay, debounce;

export const CATEGORIES = ['作业', '兼职', '比赛', '活动', '志愿', '通知', '其他'];
const TOKEN_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // 去掉 0/O、1/I/L，方便手机上手输
const MAX_ITEMS = 50;

const runtime = {
  server: null,
  listening: false,
  lastError: null,
  lastClientAt: null,
  lastClientIp: null,
  failures: new Map(), // ip -> { count, since }
};

function readVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'version.json'), 'utf8')).version;
  } catch {
    return '0.0.0';
  }
}

function newToken() {
  const bytes = crypto.randomBytes(8);
  return [...bytes].map((b) => TOKEN_ALPHABET[b % TOKEN_ALPHABET.length]).join('');
}

export function ensureToken() {
  store.reloadSettings();
  if (!store.settings.bridgeToken) {
    store.settings.bridgeToken = newToken();
    store.saveSettings();
  }
  return store.settings.bridgeToken;
}

export function resetToken() {
  store.reloadSettings();
  store.settings.bridgeToken = newToken();
  store.saveSettings();
  return store.settings.bridgeToken;
}

/** 本机局域网 IPv4 地址（手机填这个） */
export function lanAddresses() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === 'IPv4' && !a.internal) out.push({ name, address: a.address });
    }
  }
  // 常见家用/校园网段排前面
  const rank = (ip) => (ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : ip.startsWith('172.') ? 2 : 3);
  return out.sort((x, y) => rank(x.address) - rank(y.address));
}

function pairing() {
  const token = ensureToken();
  if (!store.settings.bridgeSecret) {
    store.settings.bridgeSecret = generateBridgeSecret();
    store.saveSettings();
  }
  return { token, secret: store.settings.bridgeSecret };
}

export function relayStatus() { return relay?.status || 'disabled'; }

export function bridgeInfo() {
  const { token, secret } = pairing();
  const addresses = lanAddresses();
  const { bridgeEnabled: enabled, bridgeRelayEnabled: relayEnabled, bridgeRelayUrl: relayUrl,
    bridgePushOnNewNotices, phonePushEnabled, phonePushTimes, phonePushDays, externalPushUrl } = store.settings;
  const { lastPhoneSeenAt = null, lastPushAt = null, lastPhoneVersion = null, lastError: relayError = null } = store.relay;
  const pairingUri = buildPairingUri({ secret, relayUrl, lanToken: token,
    lanAddress: addresses.length ? addresses[0].address + ':' + BRIDGE_PORT : null });
  return { enabled, listening: runtime.listening, port: BRIDGE_PORT, token, addresses, secret, pairingUri,
    deviceId: ensureDeviceId(), deviceName, syncMode: 'merge',
    lastPeerSyncAt: store.relay.lastPeerSyncAt ?? null, lastPeerDeviceName: store.relay.lastPeerDeviceName ?? null,
    relayEnabled, relayUrl, relayStatus: relayStatus(), relayError, lastPhoneSeenAt, lastPushAt, lastPhoneVersion,
    bridgePushOnNewNotices, phonePushEnabled, phonePushTimes, phonePushDays, externalPushUrl,
    phoneDigestScheduler: hooks.phoneSchedule?.() ?? evaluatePhoneSchedule(store.settings, store.scheduler),
    lastError: runtime.lastError, lastClientAt: runtime.lastClientAt, lastClientIp: runtime.lastClientIp, protocol: PROTOCOL };
}

function ping() {
  store.reloadNotices();
  return { app: 'qingsong-rili', version: readVersion(), protocol: PROTOCOL, serverTime: Date.now(),
    relayEnabled: !!relay, noticeCount: store.notices.length, ...hooks.status?.() };
}

// ── 数据转换 ──────────────────────────────────────────────

/** 对外只给日程需要的字段，不带原文 raw / runId */
export function publicNotice(n) {
  return {
    id: n.id,
    title: n.title || '',
    summary: n.summary || '',
    detail: n.detail || '',
    category: CATEGORIES.includes(n.category) ? n.category : '其他',
    deadline: n.deadline || null,
    status: n.status || 'new',
    group: n.group || '',
    action: n.action || null,
    externalId: n.externalId || null,
    createdAt: n.createdAt || null,
    updatedAt: n.updatedAt || n.createdAt || null,
    ...(n.originDeviceId ? { originDeviceId: n.originDeviceId } : {}),
  };
}

/** 中继同步快照：保留全部活跃待办/通知 + 最近 20 条归档，避免大量历史归档撑爆中继分片与配额 */
export function relaySnapshotNotices(notices = store.notices, { maxArchived = 20 } = {}) {
  const archived = notices
    .filter((n) => n.status === 'done' || n.status === 'skip')
    .sort((a, b) => (b.archivedAt || b.updatedAt || b.createdAt || 0) - (a.archivedAt || a.updatedAt || a.createdAt || 0));
  const keepArchived = new Set(archived.slice(0, Math.max(0, maxArchived)));
  const out = [];
  for (const n of notices) {
    const isArchived = n.status === 'done' || n.status === 'skip';
    if (isArchived && !keepArchived.has(n)) continue;
    const item = publicNotice(n);
    if (isArchived && item.detail.length > 120) item.detail = item.detail.slice(0, 120);
    out.push(item);
  }
  return out;
}

function validDate(date) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const value = new Date(date + 'T00:00:00Z');
  return Number.isFinite(value.valueOf()) && value.toISOString().slice(0, 10) === date;
}

export function normalizeDeadlineValue(value) {
  if (value === null || value === '' || value === undefined) return { ok: true, deadline: null };
  if (typeof value !== 'string') return { ok: false, error: '截止时间格式应为 YYYY-MM-DD 或 YYYY-MM-DD HH:mm' };
  const raw = value.trim();
  if (!raw) return { ok: true, deadline: null };
  const date = raw.slice(0, 10);
  const time = raw.slice(11);
  if (!validDate(date) || (time !== '' && !/^([01]\d|2[0-3]):[0-5]\d$/.test(time))) {
    return { ok: false, error: '请选择有效日期和时间' };
  }
  const normalized = time ? `${date} ${time}` : date;
  if (normalized !== raw) return { ok: false, error: '截止时间格式无效' };
  return { ok: true, deadline: normalized };
}

function formatLocalTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 校验并转换一条上行日程；不合法返回字符串错误 */
export function normalizeIncoming(it) {
  if (!it || typeof it !== 'object') return '条目格式不对';
  const clientId = String(it.clientId || '').trim();
  if (!clientId || clientId.length > 64) return '缺少 clientId';
  const title = String(it.title || '').trim().slice(0, 60);
  if (!title) return '标题不能为空';
  const date = String(it.date || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return '日期格式应为 YYYY-MM-DD';
  if (!validDate(date)) return '请选择有效日期';
  const time = it.time == null || it.time === '' ? null : String(it.time).trim();
  if (time !== null && !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return '时间格式应为 HH:mm';
  const note = String(it.note || '').trim().slice(0, 500);
  const category = CATEGORIES.includes(it.category) ? it.category : '其他';
  return {
    clientId,
    title,
    note,
    category,
    deadline: time ? `${date} ${time}` : date,
  };
}

/** 把新建的日程写成待办卡片；按 externalId 幂等 */
export function createAgendaNotices(items, { group = '轻松打卡', runId = 'ibetter', batch = false } = {}) {
  if (!batch) store.reloadNotices();
  const results = [];
  const errors = [];
  let added = 0;
  for (const raw of items) {
    const it = normalizeIncoming(raw);
    if (typeof it === 'string') {
      errors.push({ clientId: raw?.clientId ?? null, error: it });
      continue;
    }
    const hit = store.notices.find((n) => n.externalId === it.clientId);
    if (hit) {
      results.push({ clientId: it.clientId, id: hit.id, existed: true });
      continue;
    }
    const now = Date.now();
    const notice = {
      id: cryptoId(),
      originDeviceId: ensureDeviceId(),
      status: 'todo',
      createdAt: now,
      updatedAt: now,
      category: it.category,
      title: it.title,
      summary: it.note.slice(0, 40),
      detail: it.note,
      deadline: it.deadline,
      group,
      action: null,
      runId,
      sourceTime: null,
      raw: '',
      externalId: it.clientId,
    };
    store.notices.unshift(notice);
    results.push({ clientId: it.clientId, id: notice.id, existed: false });
    added++;
  }
  if (added && !batch) saveChanges();
  return { results, errors, added };
}

/** 与 server.mjs /api/notice 相同的状态切换规则 */
export function applyStatus(id, status, batch = false) {
  if (!statuses.includes(status)) return null;
  if (!batch) store.reloadNotices();
  const n = store.findNotice(id);
  if (!n) return null;
  const prev = n.status;
  n.status = status;
  if (status === 'done' || status === 'skip') {
    n.archivedAt = n.archivedAt || Date.now();
    n.prevStatus = prev === 'done' || prev === 'skip' ? (n.prevStatus || 'new') : prev;
  } else {
    delete n.archivedAt;
    delete n.prevStatus;
  }
  n.updatedAt = Date.now();
  if (!batch) saveChanges();
  return n;
}

function saveChanges(silent = false) {
  store.saveNotices({ silent });
  hooks.onNoticesUpdated?.();
}

export function createNoticeItem(input = {}, { runId = 'mcp', batch = false } = {}) {
  if (!input || typeof input !== 'object') return { ok: false, error: '参数格式不对' };
  const title = typeof input.title === 'string' ? input.title.trim() : '';
  if (!title) return { ok: false, error: '标题不能为空' };
  if (title.length > 60) return { ok: false, error: '标题不能超过 60 字' };

  const dl = normalizeDeadlineValue(input.deadline);
  if (!dl.ok) return { ok: false, error: dl.error };

  const category = input.category == null || input.category === '' ? '其他' : String(input.category).trim();
  if (!CATEGORIES.includes(category)) return { ok: false, error: `无效分类：${category}` };

  const status = input.status == null || input.status === '' ? 'todo' : String(input.status).trim();
  if (!['todo', 'new'].includes(status)) return { ok: false, error: '初始状态只能是 todo 或 new' };

  if (input.note != null && typeof input.note !== 'string') return { ok: false, error: '备注必须是文字' };
  const note = String(input.note || '').trim();
  if (note.length > 500) return { ok: false, error: '备注不能超过 500 字' };

  const group = input.group == null || !String(input.group).trim()
    ? 'AI 助理'
    : String(input.group).trim().slice(0, 60);

  if (!batch) store.reloadNotices();
  const now = Date.now();
  const notice = {
    id: cryptoId(),
    originDeviceId: ensureDeviceId(),
    status,
    createdAt: now,
    updatedAt: now,
    category,
    title,
    summary: note.slice(0, 40),
    detail: note,
    deadline: dl.deadline,
    group,
    action: input.action ? String(input.action).trim().slice(0, 200) : null,
    runId,
    sourceTime: null,
    raw: '',
  };
  store.notices.unshift(notice);
  if (!batch) saveChanges();
  return { ok: true, notice: publicNotice(notice) };
}

export function applyBatchStatus(ids, status) {
  if (!statuses.includes(status)) return { ok: false, error: 'status 只能是 new、todo、done 或 skip' };
  if (!Array.isArray(ids) || !ids.length) return { ok: false, error: '请提供至少一条待办 id' };
  if (ids.length > MAX_ITEMS) return { ok: false, error: `一次最多批量更新 ${MAX_ITEMS} 条` };
  store.reloadNotices();
  const updated = [];
  const missing = [];
  for (const rawId of ids) {
    const id = String(rawId || '').trim();
    if (!id) continue;
    const n = applyStatus(id, status, true);
    if (n) updated.push(publicNotice(n));
    else missing.push(id);
  }
  if (!updated.length) return { ok: false, notFound: true, missing, error: `找不到对应的待办或通知：${missing.join(', ')}` };
  saveChanges();
  return { ok: true, updated, missing };
}

export function applyNoticeUpdate(patch, batch = false) {
  if (!batch) store.reloadNotices();
  const n = store.findNotice(patch?.id);
  if (!n) return { ok: false, notFound: true, error: '找不到这条通知' };
  // Validate the whole patch before changing any field, including archive metadata.
  const fields = {};
  if ('title' in patch) {
    if (typeof patch.title !== 'string' || !patch.title.trim()) return { ok: false, error: '标题不能为空' };
    fields.title = patch.title.trim().slice(0, 60);
  }
  if (patch.clearDeadline === true) {
    if (('deadline' in patch && patch.deadline !== null && patch.deadline !== '') || ('date' in patch && patch.date)) {
      return { ok: false, error: 'clearDeadline 与新的截止时间不能同时传入' };
    }
    fields.deadline = null;
  } else if ('deadline' in patch || 'date' in patch) {
    const dateOnly = !('deadline' in patch);
    const value = dateOnly ? patch.date : patch.deadline;
    if (!dateOnly && (value === null || value === '')) {
      fields.deadline = null;
    } else {
      const date = dateOnly ? value : typeof value === 'string' && value.slice(0, 10);
      const time = dateOnly ? patch.time : typeof value === 'string' && value.slice(11);
      if (!validDate(date) || (time != null && time !== '' &&
          (typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)))) {
        return { ok: false, error: '请选择有效日期和时间' };
      }
      fields.deadline = time ? date + ' ' + time : date;
      if (!dateOnly && fields.deadline !== value) return { ok: false, error: '截止时间格式无效' };
    }
  }
  if ('category' in patch) {
    fields.category = patch.category === '日程' ? '其他' : patch.category;
    if (!CATEGORIES.includes(fields.category)) return { ok: false, error: '无效分类' };
  }
  if ('note' in patch && 'appendNote' in patch) {
    return { ok: false, error: 'note 与 appendNote 不能同时传入：覆盖请只传 note，追加进展请只传 appendNote' };
  }
  if ('note' in patch) {
    if (typeof patch.note !== 'string') return { ok: false, error: '备注必须是文字' };
    fields.detail = patch.note.slice(0, 500);
    fields.summary = fields.detail.slice(0, 40);
  }
  if ('appendNote' in patch) {
    if (typeof patch.appendNote !== 'string' || !patch.appendNote.trim()) {
      return { ok: false, error: '追加进展内容不能为空' };
    }
    const entry = patch.appendNote.trim().slice(0, 500);
    const stamped = `[${formatLocalTimestamp(new Date())}] ${entry}`;
    const prev = String(n.detail || n.summary || '').trim();
    let merged = prev ? `${prev}\n${stamped}` : stamped;
    if (merged.length > 4000) merged = merged.slice(merged.length - 4000);
    fields.detail = merged;
    fields.summary = entry.slice(0, 40);
  }
  if ('status' in patch && !applyStatus(n.id, patch.status, true)) return { ok: false, error: '无效状态' };
  Object.assign(n, fields);
  n.updatedAt = Math.max(Date.now(), Number(patch.updatedAt) || 0);
  if (!batch) saveChanges();
  return { ok: true, notice: publicNotice(n) };
}

export function applyNoticeDelete(id, batch = false) {
  if (!batch) store.reloadNotices();
  const index = store.notices.findIndex(n => n.id === id);
  if (index !== -1) store.notices.splice(index, 1);
  // 手机上删除的 ID 可能只在另一台电脑出现过，也要阻止旧快照将其带回来。
  if (index !== -1 || batch) store.recordDeletions([id], { batch });
  if (!batch && index !== -1) saveChanges();
  return { ok: true, deleted: index !== -1, id };
}

function snapshot() {
  return { syncMode: 'merge', originDeviceId: ensureDeviceId(), originDeviceName: deviceName,
    notices: relaySnapshotNotices(), tombstones: tombstoneList(store.relay.tombstones) };
}

const validId = id => typeof id === 'string' && id.trim().length > 0;
const validTombstone = t => validId(t?.id) && Number.isFinite(t.deletedAt) && t.deletedAt >= 0;
const validRelayNotice = n => validId(n?.id) && typeof n.title === 'string'
  && (n.status == null || statuses.includes(n.status))
  && ['createdAt', 'updatedAt'].every(k => n[k] == null || (Number.isFinite(n[k]) && n[k] >= 0))
  && ['summary', 'detail', 'deadline', 'group', 'category', 'action', 'externalId', 'originDeviceId']
    .every(k => n[k] == null || typeof n[k] === 'string');

function mergeSnapshot(notices, tombstones) {
  // 仅接收公开字段。保留本机原文与来源，并按合并后的状态维护本地归档信息。
  const result = mergeNoticesAndTombstones({ localNotices: store.notices, remoteNotices: notices.map(publicNotice),
    localTombstones: store.relay.tombstones, remoteTombstones: tombstones });
  if (!result.changed) return result;
  const before = new Map(store.notices.map(n => [n.id, n]));
  store.notices = result.notices.map(n => {
    const previous = before.get(n.id);
    if (n === previous) return n;
    const item = { ...previous, ...n };
    if (n.status === 'done' || n.status === 'skip') {
      item.archivedAt ||= n.updatedAt || n.createdAt || Date.now();
      item.prevStatus ||= previous?.status === 'todo' ? 'todo' : 'new';
      // 归档快照只带前 120 字，不能把本机的完整原文截短。
      if (n.detail?.length === 120 && previous?.detail?.startsWith(n.detail)) item.detail = previous.detail;
    } else {
      delete item.archivedAt;
      delete item.prevStatus;
    }
    return item;
  });
  store.relay.tombstones = result.tombstones;
  return result;
}

export function applyPeerSnapshot(msg) {
  const { notices, tombstones = [] } = msg ?? {};
  if (!Array.isArray(notices) || !notices.every(validRelayNotice) ||
      !Array.isArray(tombstones) || !tombstones.every(validTombstone)) return;
  store.reloadNotices();
  store.reloadTombstones();
  const result = mergeSnapshot(notices, tombstones);
  if (result.changed) {
    store.saveRelay();
    saveChanges(true);
  }
  return result;
}

export function syncRequest(request = {}) {
  store.reloadNotices();
  store.reloadTombstones();
  const { createItems = [], updateItems = [], deleteIds = [], statusChanges = [], relayNotices = [], tombstones = [] } = request ?? {};
  const errors = [], updatedIds = [], deletedIds = [];
  const result = (ok, createdMap = {}) => ({ ok, createdMap, updatedIds, deletedIds, errors, ...snapshot() });
  if (!request || typeof request !== 'object' || Array.isArray(request) ||
      ![createItems, updateItems, statusChanges, deleteIds].every(a => Array.isArray(a) && a.length <= MAX_ITEMS)) {
    errors.push({ error: '同步参数必须是数组，每组最多 50 条' });
    return result(false);
  }
  const merge = request.syncMode === 'merge' || Object.hasOwn(request, 'relayNotices') || Object.hasOwn(request, 'tombstones');
  if (!Array.isArray(relayNotices) || relayNotices.length > 300 || !relayNotices.every(validRelayNotice) ||
      !Array.isArray(tombstones) || tombstones.length > 200 || !tombstones.every(validTombstone)) {
    errors.push({ error: '接力日程或删除记录格式无效，日程最多 300 条，删除记录最多 200 条' });
    return result(false);
  }
  // Keep v2 atomic validation for malformed requests. Missing records are recoverable.
  for (const raw of createItems) {
    const it = normalizeIncoming(raw);
    if (typeof it === 'string') errors.push({ clientId: raw?.clientId, error: it });
  }
  for (const change of statusChanges) {
    if (!statuses.includes(change?.status) || !validId(change.id)) errors.push({ id: change?.id, error: '状态或日程无效' });
  }
  if (updateItems.some(it => !validId(it?.id)) || !deleteIds.every(validId)) errors.push({ error: '缺少日程 ID' });
  if (errors.length) return result(false);

  const { results, added } = createAgendaNotices(createItems, { batch: true });
  let changed = added > 0;
  for (const patch of updateItems) {
    const outcome = applyNoticeUpdate(patch, true);
    if (outcome.ok) { updatedIds.push(patch.id); changed = true; }
    else errors.push({ id: patch.id, error: outcome.error });
  }
  for (const { id, status } of statusChanges) {
    if (applyStatus(id, status, true)) changed = true;
    else errors.push({ id, error: '找不到这条通知' });
  }
  for (const id of deleteIds) {
    if (applyNoticeDelete(id, true).deleted) changed = true;
    deletedIds.push(id);
  }
  if (merge && mergeSnapshot(relayNotices, tombstones).changed) changed = true;
  if (deleteIds.length || (merge && changed)) store.saveRelay();
  if (changed) saveChanges(true);
  return result(true, Object.fromEntries(results.map(it => [it.clientId, it.id])));
}

// ── HTTP ──────────────────────────────────────────────────

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readBody(req, limit = 256 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw Object.assign(new Error('请求太大'), { status: 413 });
    chunks.push(c);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw Object.assign(new Error('请求体不是合法 JSON'), { status: 400 });
  }
}

function tokenMatches(given, expected) {
  const a = Buffer.from(String(given || ''));
  const b = Buffer.from(String(expected || ''));
  return a.length === b.length && b.length > 0 && crypto.timingSafeEqual(a, b);
}

/** 同一 IP 10 分钟内配对码错 10 次就先拒绝，防止局域网里被暴力猜 */
function tooManyFailures(ip) {
  const f = runtime.failures.get(ip);
  if (!f) return false;
  if (Date.now() - f.since > 10 * 60_000) {
    runtime.failures.delete(ip);
    return false;
  }
  return f.count >= 10;
}

function recordFailure(ip) {
  const f = runtime.failures.get(ip);
  if (!f || Date.now() - f.since > 10 * 60_000) runtime.failures.set(ip, { count: 1, since: Date.now() });
  else f.count++;
}

export async function handleBridge(req, res) {
  const url = new URL(req.url, 'http://bridge');
  const p = url.pathname.replace(/\/+$/, '');
  const ip = req.socket.remoteAddress || '';

  if (!p.startsWith('/bridge/v1')) return send(res, 404, { ok: false, error: 'not found' });
  if (tooManyFailures(ip)) return send(res, 429, { ok: false, error: '配对码错误次数太多，请 10 分钟后再试' });

  const auth = String(req.headers.authorization || '');
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim().toUpperCase() : '';
  if (!tokenMatches(token, ensureToken())) {
    recordFailure(ip);
    return send(res, 401, { ok: false, error: '配对码不对' });
  }
  runtime.failures.delete(ip);
  runtime.lastClientAt = Date.now();
  runtime.lastClientIp = ip;

  try {
    if (p === '/bridge/v1/ping' && req.method === 'GET') {
      return send(res, 200, { ok: true, ...ping() });
    }
    if (p === '/bridge/v1/organize' && req.method === 'POST') {
      return send(res, 200, hooks.organize(await readBody(req) || {}));
    }

    if (p === '/bridge/v1/notices' && req.method === 'GET') {
      store.reloadNotices();
      return send(res, 200, { ok: true, serverTime: Date.now(), notices: store.notices.map(publicNotice) });
    }

    if (p === '/bridge/v1/notices' && req.method === 'POST') {
      const body = await readBody(req);
      const items = Array.isArray(body.items) ? body.items : [];
      if (!items.length) return send(res, 400, { ok: false, error: 'items 不能为空' });
      if (items.length > MAX_ITEMS) return send(res, 400, { ok: false, error: `一次最多 ${MAX_ITEMS} 条` });
      const { results, errors, added } = createAgendaNotices(items);
      if (added) console.log(`[轻松打卡] 新增 ${added} 条待办`);
      return send(res, 200, { ok: true, items: results, errors, added });
    }

    if (p === '/bridge/v1/notices/update' && req.method === 'POST') {
      const result = applyNoticeUpdate(await readBody(req));
      return send(res, result.ok ? 200 : result.notFound ? 404 : 400, result);
    }
    if (p === '/bridge/v1/notices/delete' && req.method === 'POST') {
      const body = await readBody(req);
      const result = applyNoticeDelete(String(body?.id || ''));
      return result.deleted ? send(res, 200, result) : send(res, 404, { ok: false, error: '找不到这条通知' });
    }

    if (p === '/bridge/v1/notices/status' && req.method === 'POST') {
      const body = await readBody(req);
      if (!statuses.includes(body.status)) return send(res, 400, { ok: false, error: 'status 只能是 new、todo、done 或 skip' });
      const n = applyStatus(String(body.id || ''), body.status);
      if (!n) return send(res, 404, { ok: false, error: '找不到这条通知' });
      return send(res, 200, { ok: true, notice: publicNotice(n) });
    }

    return send(res, 404, { ok: false, error: 'not found' });
  } catch (e) {
    return send(res, e.status || 500, { ok: false, error: e.message });
  }
}

// ── 启停 ──────────────────────────────────────────────────

function startServer() {
  if (runtime.server) return Promise.resolve(runtime.listening);
  ensureToken();
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      handleBridge(req, res).catch((e) => send(res, 500, { ok: false, error: e.message }));
    });
    server.once('error', (err) => {
      runtime.lastError = err.code === 'EADDRINUSE' ? `端口 ${BRIDGE_PORT} 被占用` : err.message;
      runtime.server = null;
      runtime.listening = false;
      console.error('[轻松打卡连接] 启动失败:', runtime.lastError);
      resolve(false);
    });
    server.listen(BRIDGE_PORT, '0.0.0.0', () => {
      runtime.server = server;
      runtime.listening = true;
      runtime.lastError = null;
      const ips = lanAddresses().map((a) => `${a.address}:${BRIDGE_PORT}`).join('  ') || `本机:${BRIDGE_PORT}`;
      console.log(`  轻松打卡连接已开启 → ${ips}\n`);
      resolve(true);
    });
  });
}

function stopServer() {
  return new Promise((resolve) => {
    if (!runtime.server) return resolve();
    runtime.server.close(() => resolve());
    runtime.server.closeAllConnections?.();
    runtime.server = null;
    runtime.listening = false;
  });
}

function refreshRelay({ rejoin = false } = {}) {
  const s = store.settings;
  const enabled = s.bridgeEnabled && s.bridgeRelayEnabled;
  if (!rejoin && enabled && relay?.secret === s.bridgeSecret && relay?.base === s.bridgeRelayUrl) return;
  clearTimeout(debounce);
  relay?.stop();
  relay = null;
  if (enabled) {
    // 重新导入同一口令也从头拉取，保留属于本机日程的删除记录。
    if (rejoin) store.relay = { tombstones: store.relay.tombstones };
    let initialPush = rejoin;
    relay = new RelayClient({ secret: s.bridgeSecret, relayUrl: s.bridgeRelayUrl, state: store.relay,
      deviceId: ensureDeviceId(), deviceName, onPeerSnapshot: applyPeerSnapshot,
      save: () => store.saveRelay(), onPing: ping, onSync: syncRequest, onOrganize: hooks.organize,
      onStatus: hooks.onStatus, onConnected: () => {
        store.reloadNotices();
        const stale = !store.relay.lastPushAt || Date.now() - store.relay.lastPushAt > 6 * 3600_000;
        if (initialPush || (stale && (store.notices.length || Object.keys(store.relay.tombstones).length))) {
          initialPush = false;
          pushSnapshotToPhone({ immediate: true }).catch(() => {});
        }
      } });
    relay.start();
  } else hooks.onStatus?.();
}

export function reconnectAndPoll() { relay?.reconnectAndPoll(); }

export function resetSecret() {
  store.reloadSettings();
  store.settings.bridgeSecret = generateBridgeSecret();
  store.relay = { tombstones: store.relay.tombstones };
  store.saveRelay();
  store.saveSettings();
  refreshRelay();
  return bridgeInfo();
}

export async function configureBridge(body) {
  const patch = validateBridgeSettings(body);
  pairing();
  return applyBridgeSettings(patch);
}

export async function importPairingUri(uri) {
  let patch;
  try {
    if (typeof uri !== 'string' || uri.length > 2048) throw Error();
    const url = new URL(uri.trim());
    if (url.username || url.password || url.pathname || url.hash ||
        ['v', 's', 'r'].some(key => url.searchParams.getAll(key).length !== 1)) throw Error();
    const { secret, relayUrl } = parsePairingUri(url);
    patch = { ...validateBridgeSettings({ bridgeRelayUrl: relayUrl }), bridgeSecret: secret,
      bridgeEnabled: true, bridgeRelayEnabled: true };
  } catch {
    throw Error('配对口令无效，请从另一台电脑重新复制完整口令');
  }
  store.reloadSettings();
  return applyBridgeSettings(patch, { rejoin: true });
}

async function applyBridgeSettings(patch, options) {
  const prev = store.settings;
  const next = { ...prev, ...patch };
  const active = s => s.bridgeEnabled && s.bridgeRelayEnabled && s.phonePushEnabled;
  store.scheduler.phonePushSlots = seedElapsedSlotsForAddedTimes({
    prevTimes: active(prev) ? prev.phonePushTimes : [], nextTimes: active(next) ? next.phonePushTimes : [],
    prevDays: prev.phonePushDays, nextDays: next.phonePushDays, existingSlots: store.scheduler.phonePushSlots, nowMs: Date.now(),
  });
  if (!active(next)) store.scheduler.phoneRetry = null;
  store.saveScheduler();
  store.settings = next;
  store.saveSettings();
  refreshRelay(options);
  if (next.bridgeEnabled) await startServer();
  else await stopServer();
  return bridgeInfo();
}

export const setBridgeEnabled = enabled => configureBridge({ bridgeEnabled: enabled });

async function externalPush(url, push) {
  const title = push.title.slice(0, 60);
  const body = push.body.slice(0, 120);
  const ntfy = ['ntfy.sh', 'ntfy.tedomum.fr', 'ntfy.envs.net'].includes(new URL(url).hostname);
  const response = await fetch(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(6000),
    headers: { 'Content-Type': ntfy ? 'text/plain' : 'application/json' },
    body: ntfy ? title + '\n' + body : JSON.stringify({ title, body }) });
  await response.body?.cancel();
  if (!response.ok) throw Error('Webhook HTTP ' + response.status);
}

export async function pushSnapshotToPhone({ push = null, immediate = false } = {}) {
  if (!relay) return { ok: false, error: '请先开启跨网加密通道' };
  clearTimeout(debounce);
  if (!push && !immediate) {
    debounce = setTimeout(() => pushSnapshotToPhone({ immediate: true }), 2500).unref();
    return { ok: true, queued: true };
  }
  const client = relay;
  try {
    store.reloadNotices();
    store.reloadTombstones();
    if (push) {
      push = { id: crypto.randomUUID(), noticeId: null, addedCount: 0, ...push };
      if (store.settings.externalPushUrl) externalPush(store.settings.externalPushUrl, push)
        .catch(() => console.warn('[手机提醒] 外部推送失败'));
    }
    return await client.publishToPhone({ type: 'push_snapshot', serverTime: Date.now(), ...snapshot(), push });
  } catch (error) {
    if (client === relay) { store.relay.lastError = error.message; store.saveRelay(); hooks.onStatus?.(); }
    return { ok: false, error: error.message };
  }
}

export async function initBridge(callbacks = {}) {
  hooks = callbacks;
  store.onNoticesChanged = () => pushSnapshotToPhone();
  store.reloadSettings();
  ensureDeviceId();
  if (process.env.QS_BRIDGE === '1' && !store.settings.bridgeEnabled) return setBridgeEnabled(true);
  if (store.settings.bridgeEnabled) {
    pairing();
    refreshRelay();
    await startServer();
  }
}
