// 纯合并逻辑不依赖 store，导入此模块不会初始化或读取本机数据目录。
import { isDeepStrictEqual } from 'node:util';

const HOUR = 3600_000;
const statusRank = { done: 4, skip: 3, todo: 2, new: 1 };
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const timestamp = n => n.updatedAt || n.createdAt || 0;

export function norm(s) {
  return String(s || '').toLowerCase().replace(/[\s，。！!？?、,.：:；;（）()【】\[\]"'“”‘’]/g, '');
}

function bigramSimilarity(a, b) {
  const grams = s => {
    const set = new Set();
    for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2));
    return set;
  };
  const ga = grams(a);
  const gb = grams(b);
  if (!ga.size || !gb.size) return 0;
  let inter = 0;
  for (const g of ga) if (gb.has(g)) inter++;
  return inter / (ga.size + gb.size - inter);
}

// 保留本机整理的包含匹配；跨设备只允许完全相同或真正达到二元组阈值。
export function textSim(a, b) {
  const A = norm(a);
  const B = norm(b);
  if (!A || !B) return 0;
  if (A === B) return 1;
  if (A.includes(B) || B.includes(A)) return 0.9;
  return bigramSimilarity(A, B);
}

export function titlesMatch(a, b, threshold, { strict = false } = {}) {
  const A = norm(a);
  const B = norm(b);
  if (!A || !B) return false;
  if (A === B) return true;
  const markers = /\d+|(?:第|实验|作业|轮次)[一二三四五六七八九十百两]+|初选|补选|退选|预选|复选|退补选/g;
  if ((A.match(markers) || []).join('|') !== (B.match(markers) || []).join('|')) return false;
  return (strict ? bigramSimilarity(A, B) : textSim(A, B)) >= threshold;
}

function collectTombstones(...sources) {
  const latest = new Map();
  for (const source of sources) {
    const entries = Array.isArray(source) ? source.map(t => [t?.id, t?.deletedAt]) : Object.entries(source ?? {});
    for (const [id, deletedAt] of entries) {
      if (typeof id !== 'string' || !id.trim() || !Number.isFinite(deletedAt) || deletedAt < 0) continue;
      if (!latest.has(id) || latest.get(id) < deletedAt) latest.set(id, deletedAt);
    }
  }
  return [...latest].sort(([a, x], [b, y]) => y - x || compare(a, b));
}

export function tombstoneList(map) {
  return collectTombstones(map).map(([id, deletedAt]) => ({ id, deletedAt }));
}

function trimTombstones(entries, nowMs, { maxAgeMs = 30 * 86400_000, maxCount = 200 } = {}) {
  return Object.fromEntries(entries
    .filter(([, at]) => at >= nowMs - maxAgeMs).slice(0, Math.max(0, maxCount)));
}

export function pruneTombstones(tombstones, nowMs = Date.now(), options = {}) {
  return trimTombstones(collectTombstones(tombstones), nowMs, options);
}

export function mergeTombstones(localMapOrList, remoteMapOrList, nowMs = Date.now()) {
  return trimTombstones(collectTombstones(localMapOrList, remoteMapOrList), nowMs);
}

// 排序与语言环境无关。标题也相同才用其余公开字段打破平局，不让本地 raw 等影响裁决。
function tieKey(n) {
  return JSON.stringify([n.detail || '', n.deadline || '', n.externalId || '', n.summary || '',
    n.category || '其他', n.group || '', n.action || '', n.createdAt || 0, n.originDeviceId || '']);
}

function compareVersion(a, b) {
  return timestamp(b) - timestamp(a)
    || (statusRank[b.status] || 1) - (statusRank[a.status] || 1)
    || (b.detail || '').length - (a.detail || '').length
    || compare(a.title || '', b.title || '')
    // 重放补全前的同版本快照时，优先保留已补齐的字段。
    || Number(!!b.deadline) - Number(!!a.deadline)
    || Number(!!b.externalId) - Number(!!a.externalId)
    || Number(!!b.originDeviceId) - Number(!!a.originDeviceId)
    || compare(tieKey(a), tieKey(b));
}

function compareIdentity(a, b) {
  return Number(!!b.externalId) - Number(!!a.externalId)
    || (a.createdAt || 0) - (b.createdAt || 0) || compare(a.id, b.id);
}

function duplicate(a, b) {
  if (a.deadline && b.deadline) {
    if (a.deadline.slice(0, 10) !== b.deadline.slice(0, 10) || !/^\d{4}-\d\d-\d\d/.test(a.deadline)) return false;
  } else {
    if ((a.group || '') !== (b.group || '')) return false;
    const elapsed = Math.abs(a.createdAt - b.createdAt);
    if (a.deadline || b.deadline) {
      const title = norm(a.title);
      return elapsed <= 24 * HOUR && !!title && title === norm(b.title);
    }
    if (!a.group || !Number.isFinite(elapsed) || elapsed > 48 * HOUR) return false;
  }
  return titlesMatch(a.title, b.title, 0.88, { strict: true });
}

function combine(primary, other) {
  const latest = compareVersion(primary, other) <= 0 ? primary : other;
  const result = { ...latest, id: primary.id, createdAt: primary.createdAt };
  if (timestamp(result) !== timestamp(latest)) result.updatedAt = timestamp(latest);
  if (primary.originDeviceId) result.originDeviceId = primary.originDeviceId;
  if (!result.deadline) result.deadline = primary.deadline || other.deadline || null;
  if (primary.externalId) result.externalId = primary.externalId;
  const longest = (other.detail || '').length > (primary.detail || '').length ? other.detail : primary.detail;
  if (longest && (!result.detail || longest.length > result.detail.length)) result.detail = longest;
  return result;
}

export function mergeNoticesAndTombstones({
  localNotices = [], remoteNotices = [], localTombstones = {}, remoteTombstones = [], nowMs = Date.now(),
} = {}) {
  const merged = mergeTombstones(localTombstones, remoteTombstones, nowMs);
  const local = new Map(localNotices.map(n => [n.id, n]));
  const byId = new Map();
  for (const n of [...localNotices, ...remoteNotices]) {
    if (!n?.id || (Object.hasOwn(merged, n.id) && merged[n.id] >= timestamp(n))) continue;
    const prev = byId.get(n.id);
    if (!prev || compareVersion(n, prev) < 0) byId.set(n.id, n);
  }

  // 先按主 ID 的优先级排序，避免两端因遍历顺序不同而各删除对方的 ID。
  const kept = [];
  const losers = [];
  for (let n of [...byId.values()].sort(compareIdentity)) {
    // 补齐日期后可能又与另一群的同日通知匹配，继续合并直至重放也不会再变。
    let index;
    while ((index = kept.findIndex(item => duplicate(item, n))) >= 0) {
      const [match] = kept.splice(index, 1);
      const [primary, other] = compareIdentity(match, n) <= 0 ? [match, n] : [n, match];
      n = combine(primary, other);
      losers.push({ id: other.id, deletedAt: nowMs });
    }
    kept.push(n);
  }
  const tombstones = losers.length ? mergeTombstones(merged, losers, nowMs) : merged;
  let addedCount = 0, updatedCount = 0;
  for (const n of kept) {
    const prev = local.get(n.id);
    if (!prev) addedCount++;
    else if (prev !== n && !isDeepStrictEqual(prev, n)) updatedCount++;
  }
  const deletedCount = localNotices.length + addedCount - kept.length;
  const noticesChanged = !!(addedCount || updatedCount || deletedCount);
  const before = Array.isArray(localTombstones) ? Object.fromEntries(collectTombstones(localTombstones)) : localTombstones;
  const changed = noticesChanged || !isDeepStrictEqual(before, tombstones);
  // 仅顺序不同不落盘，发生实质变更时按创建时间排列，与本机新卡置顶一致。
  const notices = noticesChanged
    ? kept.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0) || compare(a.id, b.id))
    : localNotices;
  return { notices, tombstones, changed, addedCount, updatedCount, deletedCount, dedupedCount: losers.length };
}
