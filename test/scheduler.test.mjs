import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeScheduleTimes, normalizeScheduleDays, seedElapsedSlotsForAddedTimes, recentSlots,
  evaluateSchedule, computeNextScheduledRun, scheduleFailure, isRetryableScheduleError } from '../lib/scheduler.mjs';

const at = s => new Date(s).getTime();
const today = '2026-12-11T';
const options = { nowMs: at(today + '13:00'), times: ['8:0', '12:00'], groups: [{}], backendReady: true };
const evaluate = extra => evaluateSchedule({ ...options, ...extra });

test('normalizes, deduplicates and sorts valid clock times', () => {
  assert.deepEqual(normalizeScheduleTimes(['8:0', '08:00', '3:9', '24:00', '9:60', '-1:00', null, {}]), ['03:09', '08:00']);
  assert.equal(normalizeScheduleDays('holiday'), 'daily');
  assert.equal(normalizeScheduleDays('weekday'), 'weekday');
});

test('newly elapsed times are seeded, existing uncovered times and the current minute stay eligible', () => {
  const seeded = seedElapsedSlotsForAddedTimes({ prevTimes: ['7:00'], nextTimes: ['7:00', '8:00', '13:00'], nowMs: options.nowMs, existingSlots: [] });
  assert.deepEqual(seeded, [today + '08:00']);
  assert.deepEqual(seedElapsedSlotsForAddedTimes({ prevTimes: ['8:0'], nextTimes: ['08:00'], prevDays: 'weekday', nextDays: 'daily',
    nowMs: at('2026-12-12T09:00'), existingSlots: seeded }), [...seeded, '2026-12-12T08:00']);
  assert.deepEqual(recentSlots(['2026-12-04T08:00', '2026-12-05T8:0'], options.nowMs), ['2026-12-05T08:00']);
});

test('disabled, group, backend and concurrent-run gates never consume pending slots', () => {
  for (const [input, status] of [[{ times: [] }, 'disabled'], [{ groups: [] }, 'no_groups'], [{ backendReady: false }, 'backend_not_ready'], [{ running: true }, 'running']]) {
    const r = evaluate(input);
    assert.equal(r.status, status);
    assert.deepEqual(r.coveredSlots, []);
    assert.equal(r.plan, null);
  }
});

test('all missed slots bind to one run and the latest slot determines its trigger', () => {
  const r = evaluate();
  assert.deepEqual(r.plan.slotKeys, [today + '08:00', today + '12:00']);
  assert.equal(r.plan.primarySlot, today + '12:00');
  assert.equal(r.plan.trigger, 'catchup');
  assert.equal(evaluate({ nowMs: at(today + '12:05') }).plan.trigger, 'auto');
  assert.equal(evaluate({ nowMs: at(today + '12:06') }).plan.trigger, 'catchup');
});

test('startup and resume defer backfill and retries, then reevaluate at the grace boundary', () => {
  for (const field of ['startupAt', 'wakeAt']) {
    const r = evaluate({ [field]: options.nowMs - 1000 });
    assert.equal(r.status, 'grace');
    assert.equal(r.inGraceUntil, options.nowMs + 9000);
    assert.equal(evaluate({ [field]: options.nowMs - 10_000 }).status, 'catchup');
  }
  assert.equal(evaluate({ startupAt: options.nowMs, nowMs: at(today + '12:02') - 0, times: ['12:00'] }).status, 'auto');
});

test('last success covers earlier slots and nearby catchup without suppressing later slots', () => {
  assert.deepEqual(evaluate({ lastSuccessAt: at(today + '11:56') }).coveredSlots, [today + '08:00', today + '12:00']);
  const r = evaluate({ lastSuccessAt: at(today + '10:00') });
  assert.deepEqual(r.plan.slotKeys, [today + '12:00']);
});

test('next local slot skips completed times and weekends', () => {
  const result = computeNextScheduledRun({ times: ['8:0'], days: 'weekday', lastRunSlots: [today + '08:00'], nowMs: at(today + '07:00') });
  assert.equal(result.nextSlot, '2026-12-14T08:00');
  assert.equal(result.nextRunAt, at(result.nextSlot));
});

test('error classification understands transport errors and localized provider messages', () => {
  for (const e of ['HTTP 401', '403', '404', '402', 'invalid_api_key', 'Forbidden', 'Unauthorized', 'insufficient_quota', '未找到微信读取环境', '余额不足', '微信密钥缺失', '还没有选择要整理的群']) assert.equal(isRetryableScheduleError(e), false, e);
  for (const e of ['ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN', 'fetch failed', 'ENOTFOUND', 'network timeout', 'SQLite database is locked', 'HTTP 503', 'HTTP 429', '请求太频繁或额度用尽，稍后再试', '同步本地微信数据库失败']) assert.equal(isRetryableScheduleError(e), true, e);
});

test('three persisted backoffs end after the third retry and restore correctly across midnight', () => {
  let plan = evaluate().plan;
  let nowMs = options.nowMs;
  for (const [index, minutes] of [2, 5, 15].entries()) {
    const { pendingRetry } = scheduleFailure(plan, 'fetch failed', nowMs);
    assert.equal(pendingRetry.attempts, index + 1);
    assert.equal(pendingRetry.nextRetryAt, nowMs + minutes * 60_000);
    assert.equal(evaluate({ nowMs, pendingRetry }).status, 'retry_wait');
    nowMs = pendingRetry.nextRetryAt;
    plan = evaluate({ nowMs, pendingRetry }).plan;
    assert.equal(plan.trigger, 'retry');
    assert.equal(evaluate({ nowMs: at('2026-12-12T00:15'), pendingRetry }).plan.trigger, 'retry');
  }
  assert.equal(scheduleFailure(plan, 'fetch failed', nowMs).pendingRetry, null);
  assert.equal(scheduleFailure(plan, '401', nowMs).pendingRetry, null);
});

test('removed times do not revive an obsolete retry', () => {
  const { pendingRetry } = scheduleFailure(evaluate().plan, 'timeout', options.nowMs);
  const r = evaluate({ times: ['18:00'], pendingRetry });
  assert.equal(r.pendingRetry, null);
  assert.equal(r.plan, null);
});

import { evaluatePhoneSchedule } from '../lib/scheduler.mjs';
import { buildPhoneDigestNotification } from '../lib/reminders.mjs';

test('phone slots run independently, coalesce missed times after wake and skip weekends', () => {
  const settings = { bridgeEnabled: true, bridgeRelayEnabled: true, phonePushEnabled: true,
    phonePushTimes: ['08:30', '20:30'], phonePushDays: 'weekday' };
  const nowMs = at(today + '21:00');
  const scheduler = { coveredSlots: [today + '08:30'], phonePushSlots: [] };
  const run = clock => evaluatePhoneSchedule(settings, scheduler, { nowMs, ...clock });
  assert.equal(run({ wakeAt: nowMs - 5000 }).status, 'grace');
  assert.equal(run({ nowMs: at(today + '08:30') }).status, 'auto');
  const { plan } = run();
  assert.equal(plan.trigger, 'catchup');
  assert.equal(plan.slotKeys.length, 2);
  scheduler.phonePushSlots = plan.slotKeys;
  assert.equal(run().plan, null);
  assert.equal(run().nextSlot, '2026-12-14T08:30');
  settings.bridgeRelayEnabled = false;
  assert.equal(run().enabled, false);
});

test('phone digest stays silent when empty and prioritizes imminent deadlines', () => {
  const nowMs = at(today + '15:00');
  const notices = [{ status: 'done' }, { status: 'skip' }, { status: 'new', deadline: '2027-02-01' }];
  assert.equal(buildPhoneDigestNotification(notices, nowMs), null);
  notices.push({ status: 'todo', title: '待办' }, { status: 'new', id: 'urgent', title: '报名', deadline: '2026-12-11 15:30' });
  const digest = buildPhoneDigestNotification(notices, nowMs);
  assert.equal(digest.noticeId, 'urgent');
  assert.match(digest.title, /共 2 项/);
  assert.match(digest.body, /报名（还剩 30 分钟）/);
});
