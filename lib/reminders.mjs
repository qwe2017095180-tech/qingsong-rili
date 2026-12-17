import parseDeadline from '../public/deadline.js';
import { randomUUID } from 'node:crypto';

const MINUTE = 60_000;
export const DEFAULT_MINUTES = [1440, 120, 30];
export function normalizeReminderMinutes(values) {
  if (!Array.isArray(values)) return [...DEFAULT_MINUTES];
  return [...new Set(values.filter(n => Number.isSafeInteger(n) && n > 0))].sort((a, b) => b - a);
}

function formatRemaining(minutes) {
  if (minutes >= 1440) {
    const days = Math.floor(minutes / 1440);
    const hours = Math.floor((minutes % 1440) / 60);
    return hours ? `${days} 天 ${hours} 小时` : `${days} 天`;
  }
  if (minutes >= 60) {
    const hours = Math.floor(minutes / 60);
    const mins = minutes % 60;
    return mins ? `${hours} 小时 ${mins} 分钟` : `${hours} 小时`;
  }
  return `${minutes} 分钟`;
}

export function collectDueDeadlineReminders({ notices, settings, reminderState, nowMs, lateGraceMs = 15 * MINUTE }) {
  const notifications = [];
  if (!settings.notifyBeforeDeadline) return notifications;
  const minutes = normalizeReminderMinutes(settings.deadlineReminderMinutes);
  for (const n of notices) {
    if (!n.id || n.archivedAt || ['done', 'skip', 'archived'].includes(n.status)) continue;
    const dueMs = parseDeadline(n.deadline)?.getTime();
    if (!(dueMs > nowMs)) continue;
    const keys = [];
    for (const mins of minutes) {
      const elapsed = nowMs - (dueMs - mins * MINUTE);
      const key = `${n.id}@${dueMs}@${mins}`;
      if (elapsed >= 0 && elapsed <= lateGraceMs && !Object.hasOwn(reminderState.seen || {}, key)) keys.push(key);
    }
    if (keys.length) {
      const left = Math.ceil((dueMs - nowMs) / MINUTE);
      const duration = formatRemaining(left);
      notifications.push({ keys, title: `距截止还有 ${duration}`, body: n.title + ' · ' + n.deadline,
        expiresAt: Math.min(dueMs, nowMs + 6 * 3600_000), payload: { kind: 'deadline', noticeId: n.id, tab: 'notices' } });
    }
  }
  return notifications;
}

export function buildNewNoticesNotification({ addedNotices, trigger }) {
  if (!addedNotices?.length) return null;
  const deadline = n => parseDeadline(n.deadline)?.getTime() ?? Infinity;
  const list = [...addedNotices].sort((a, b) => deadline(a) - deadline(b));
  const n = list[0];
  const single = list.length === 1;
  return { title: single ? '新日程：' + n.title : `整理出 ${list.length} 条新日程`,
    body: single ? [n.group || '新日程', n.deadline ? '截止 ' + n.deadline : '未设截止时间'].join(' · ') :
      list.slice(0, 2).map(item => item.title).join('、') + (list.length > 2 ? ` 等 ${list.length} 项` : ''),
    payload: { kind: single ? 'notice' : 'notices', noticeId: n.id, tab: 'notices' }, trigger };
}

export function buildOrganizeErrorNotification({ slotKey, error, attempts, maxRetries, retryable }) {
  if (retryable && attempts < maxRetries) return null;
  return { keys: ['error@' + slotKey], title: '自动整理未完成',
    body: String(error).slice(0, 160), payload: { kind: 'settings', tab: 'settings', stab: 'ai' } };
}

export function shouldNotifyNew(settings, trigger, desktop) {
  return settings.notifyOnNewNotices && !(trigger === 'manual' && desktop.connected && desktop.windowVisible && desktop.windowFocused);
}

export function pruneReminders(state, nowMs) {
  state.queue = state.queue.filter(n => n.expiresAt > nowMs);
  for (const [key, at] of Object.entries(state.seen)) if (at < nowMs - 30 * 86400_000) delete state.seen[key];
}

export function enqueueReminder(state, notification, nowMs) {
  if (!notification) return null;
  const { keys = [], ...message } = notification;
  if (keys.length && keys.every(key => Object.hasOwn(state.seen, key))) return null;
  for (const key of keys) state.seen[key] = nowMs;
  const item = { ...message, seq: ++state.seq, id: randomUUID(), createdAt: nowMs, expiresAt: message.expiresAt ?? nowMs + 6 * 3600_000 };
  state.queue.push(item);
  return item;
}

export function buildPhoneNotification(items, kind, trigger, nowMs = Date.now()) {
  if (!items.length) return null;
  const deadline = item => parseDeadline(item.deadline)?.getTime() ?? Infinity;
  const list = [...items].sort((a, b) => deadline(a) - deadline(b));
  const digest = kind === 'digest';
  const body = list.slice(0, 3).map(item => {
    const left = Math.ceil((deadline(item) - nowMs) / MINUTE);
    const time = digest ? (left <= 0 ? '已到期' : '还剩 ' + formatRemaining(left)) : item.deadline;
    return item.title.slice(0, 36) + (Number.isFinite(left) ? '（' + time + '）' : '');
  }).join('、');
  return { kind, trigger, body, noticeId: list[0].id, addedCount: digest ? 0 : items.length,
    title: digest ? '今日待办与截止（共 ' + items.length + ' 项）' : '整理出 ' + items.length + ' 条新日程' };
}

export function buildPhoneDigestNotification(notices, nowMs = Date.now()) {
  const end = new Date(nowMs);
  end.setDate(end.getDate() + 3);
  end.setHours(0, 0, 0, 0);
  const items = notices.filter(n => !n.archivedAt && ['new', 'todo'].includes(n.status) &&
    (n.status === 'todo' || parseDeadline(n.deadline)?.getTime() < end.getTime()));
  return buildPhoneNotification(items, 'digest', 'digest', nowMs);
}
