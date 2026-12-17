const MINUTE = 60_000;
const pad = (n) => String(n).padStart(2, '0');
export const dayKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const normalizeScheduleDays = (days) => days === 'weekday' ? days : 'daily';

export function normalizeScheduleTimes(times) {
  const result = new Set();
  for (const value of Array.isArray(times) ? times : []) {
    const m = typeof value === 'string' && /^(\d{1,2}):(\d{1,2})$/.exec(value.trim());
    if (m && +m[1] < 24 && +m[2] < 60) result.add(`${pad(+m[1])}:${pad(+m[2])}`);
  }
  return [...result].sort();
}

function allowed(day, days) {
  return days !== 'weekday' || (day.getDay() !== 0 && day.getDay() !== 6);
}

function slotsOn(day, times, days) {
  if (!allowed(day, days)) return [];
  return normalizeScheduleTimes(times).map(time => `${dayKey(day)}T${time}`);
}

export function recentSlots(keys, nowMs) {
  const first = new Date(nowMs);
  first.setDate(first.getDate() - 6);
  const cutoff = dayKey(first);
  const set = new Set();
  for (const key of keys || []) {
    if (typeof key !== 'string') continue;
    const [day, time] = key.split('T');
    const [normalized] = normalizeScheduleTimes([time]);
    if (normalized && day >= cutoff && day <= dayKey(new Date(nowMs))) set.add(`${day}T${normalized}`);
  }
  return [...set].sort();
}

export function seedElapsedSlotsForAddedTimes({ prevTimes, nextTimes, prevDays, nextDays, nowMs, existingSlots = [], graceMs = MINUTE }) {
  const day = new Date(nowMs);
  const prev = new Set(slotsOn(day, prevTimes, prevDays));
  const added = slotsOn(day, nextTimes, nextDays).filter(key => !prev.has(key) && nowMs - Date.parse(key) > graceMs);
  return recentSlots([...existingSlots, ...added], nowMs);
}

export function computeNextScheduledRun({ times, days, lastRunSlots = [], nowMs = Date.now() }) {
  const day = new Date(nowMs);
  const covered = new Set(lastRunSlots);
  for (let i = 0; i < 9; i++, day.setDate(day.getDate() + 1)) {
    for (const key of slotsOn(day, times, days)) {
      const at = Date.parse(key);
      if (at >= nowMs && !covered.has(key)) return { nextRunAt: at, nextSlot: key };
    }
  }
  return { nextRunAt: null, nextSlot: null };
}

export function dueSlots({ times, days }, nowMs) {
  return slotsOn(new Date(nowMs), times, days).filter(key => Date.parse(key) <= nowMs);
}

export const RETRY_DELAYS = [2 * MINUTE, 5 * MINUTE, 15 * MINUTE];

export function evaluateSchedule({
  times, days, groups = [], backendReady, running, lastRunSlots = [], coveredSlots = [],
  pendingRetry = null, lastSuccessAt = null, nowMs = Date.now(), startupAt = 0,
  startupGraceMs = 10_000, wakeAt = 0, wakeGraceMs = 10_000, onTimeWindowMs = 5 * MINUTE,
  catchupCooldownMs = 10 * MINUTE, maxRetries = 3,
}) {
  times = normalizeScheduleTimes(times);
  const covered = recentSlots([...coveredSlots, ...lastRunSlots], nowMs);
  const due = dueSlots({ times, days }, nowMs).filter(key => !covered.includes(key));
  const next = computeNextScheduledRun({ times, days, lastRunSlots: covered, nowMs });
  const result = { ...next, enabled: !!times.length, coveredSlots: covered, pendingRetry,
    status: 'waiting', inGraceUntil: null, nextWakeAt: next.nextRunAt, plan: null };
  if (!times.length || !groups.length || !backendReady || running) {
    result.status = !times.length ? 'disabled' : !groups.length ? 'no_groups' : !backendReady ? 'backend_not_ready' : 'running';
    return result;
  }
  const ready = [];
  for (const key of due) {
    if (lastSuccessAt && Date.parse(key) - lastSuccessAt < catchupCooldownMs) covered.push(key);
    else ready.push(key);
  }
  result.coveredSlots = recentSlots(covered, nowMs);
  Object.assign(result, computeNextScheduledRun({ times, days, lastRunSlots: covered, nowMs }));
  result.nextWakeAt = result.nextRunAt;

  const retryKeys = (pendingRetry?.slotKeys || []).filter(key =>
    times.includes(key.slice(11)) && allowed(new Date(key), days) && !covered.includes(key) && Date.parse(key) > (lastSuccessAt || 0));
  if (!retryKeys.length) result.pendingRetry = null;
  const slotKeys = [...new Set([...retryKeys, ...ready])].sort();
  if (!slotKeys.length) return result;
  const primarySlot = slotKeys.at(-1);
  const retry = retryKeys.length > 0;
  const trigger = retry ? 'retry' : nowMs - Date.parse(primarySlot) <= onTimeWindowMs ? 'auto' : 'catchup';
  const grace = Math.max(startupAt + startupGraceMs, wakeAt + wakeGraceMs);
  if (trigger !== 'auto' && nowMs < grace) {
    return { ...result, status: 'grace', inGraceUntil: grace, nextWakeAt: grace };
  }
  if (retry && nowMs < pendingRetry.nextRetryAt) {
    return { ...result, status: 'retry_wait', nextWakeAt: pendingRetry.nextRetryAt };
  }
  return { ...result, status: trigger, plan: { trigger, slotKeys, primarySlot,
    attempts: retry ? pendingRetry.attempts : 0, maxRetries: retry ? pendingRetry.maxRetries : maxRetries } };
}

export function isRetryableScheduleError(message) {
  const error = String(message);
  if (/\b(401|402|403|404)\b|invalid[_ -]?api[_ -]?key|unauthorized|forbidden|insufficient|余额不足|鉴权失败|未选择|未选群|没有选择|未配置|没有配置|未找到微信读取环境|(?:组件|密钥|API\s*Key).*(?:缺失|未安装|不存在|未配置)|(?:缺少|找不到).*(?:密钥|API\s*Key)/i.test(error)) return false;
  return /\b(408|429|5\d\d)\b|timeout|timed?\s*out|fetch failed|network|socket|ECONN|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|SQLITE_(?:BUSY|LOCKED)|database is locked|超时|断网|网络|连接失败|请求太频繁|锁定|被锁|同步.*失败|暂时不可用/i.test(error);
}

export function scheduleFailure(plan, error, nowMs, retryDelaysMs = RETRY_DELAYS) {
  const retryable = isRetryableScheduleError(error);
  let pendingRetry = null;
  if (retryable && plan.attempts < plan.maxRetries) {
    const delay = retryDelaysMs[Math.min(plan.attempts, retryDelaysMs.length - 1)];
    pendingRetry = { slotKeys: plan.slotKeys, primarySlot: plan.primarySlot, attempts: plan.attempts + 1,
      maxRetries: plan.maxRetries, nextRetryAt: nowMs + delay, lastError: error };
  }
  return { retryable, pendingRetry };
}

// Phone digests share the clock rules but never consume an organizer slot.
export function evaluatePhoneSchedule(settings, scheduler, clock = {}) {
  const enabled = settings.bridgeEnabled && settings.bridgeRelayEnabled && settings.phonePushEnabled;
  return evaluateSchedule({ ...clock, times: enabled ? settings.phonePushTimes : [], days: settings.phonePushDays,
    groups: ['phone'], backendReady: true, coveredSlots: scheduler.phonePushSlots,
    pendingRetry: enabled ? scheduler.phoneRetry : null });
}
