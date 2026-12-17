import test from 'node:test';
import assert from 'node:assert/strict';
import parseDeadline from '../public/deadline.js';
import { normalizeReminderMinutes, collectDueDeadlineReminders, buildNewNoticesNotification,
  buildOrganizeErrorNotification, shouldNotifyNew, enqueueReminder, pruneReminders } from '../lib/reminders.mjs';

const due = new Date(2026, 11, 18, 23, 59).getTime();
const notice = { id: 'a', status: 'todo', title: '交作业', group: '英语班', deadline: '2026-12-18' };
const settings = { notifyBeforeDeadline: true, notifyOnNewNotices: true, deadlineReminderMinutes: [30, 15] };
const fresh = () => ({ seq: 0, seen: {}, queue: [] });
const collect = (nowMs, state = fresh(), notices = [notice]) => collectDueDeadlineReminders({ nowMs, notices, settings, reminderState: state });

test('deadline parsing and tier validation match local calendar semantics', () => {
  assert.equal(parseDeadline(notice.deadline).getTime(), due);
  assert.equal(parseDeadline('2026-12-18 0:00').getTime(), new Date(2026, 11, 18).getTime());
  for (const s of ['2026-02-30', '2026-12-30 24:00', '非法', '2026-12-18 07:65']) assert.equal(parseDeadline(s), null);
  assert.deepEqual(normalizeReminderMinutes([1, 30, 15, 30, '15', 0, -1, 1.1, true]), [30, 15, 1]);
});

test('when two tiers coincide only the most urgent is sent and both keys persist', () => {
  const now = due - 15 * 60_000;
  const state = fresh();
  const notes = collect(now, state);
  assert.equal(notes.length, 1);
  assert.match(notes[0].title, /15 分钟/);
  assert.deepEqual(notes[0].payload, { kind: 'deadline', tab: 'notices', noticeId: 'a' });
  enqueueReminder(state, notes[0], now);
  assert.deepEqual(Object.keys(state.seen), [`a@${due}@30`, `a@${due}@15`]);
  assert.deepEqual(collect(now, state), []);
  assert.equal(collect(now, state, [{ ...notice, deadline: '2026-12-18 23:58' }]).length, 1);
});

test('ignores archived, done, ignored, invalid, expired and outside grace reminders', () => {
  const notices = [{ ...notice, archivedAt: 1 }, { ...notice, status: 'done' }, { ...notice, status: 'skip' }, { ...notice, deadline: 'none' }];
  assert.deepEqual(collect(due - 30 * 60_000, fresh(), notices), []);
  assert.deepEqual(collect(due), []);
  assert.deepEqual(collect(due - 31 * 60_000), []);
  assert.deepEqual(collectDueDeadlineReminders({ notices: [notice], settings: { ...settings, deadlineReminderMinutes: [120] },
    nowMs: due - 30 * 60_000, reminderState: fresh() }), []);
});

test('new item summary lists urgent titles and links to the first real insert', () => {
  assert.equal(buildNewNoticesNotification({ addedNotices: [] }), null);
  const single = buildNewNoticesNotification({ addedNotices: [notice] });
  assert.equal(single.title, '新日程：交作业');
  assert.match(single.body, /英语班.*2026-12-18/);
  const many = buildNewNoticesNotification({ addedNotices: [notice, { id: 'b', title: '报名', deadline: '2026-12-17' }, { id: 'c', title: '讲座' }] });
  assert.equal(many.payload.noticeId, 'b');
  assert.match(many.body, /报名、交作业 等 3 项/);
});

test('only manual foreground organization suppresses the desktop alert', () => {
  const desk = { connected: true, windowVisible: true, windowFocused: true };
  assert.equal(shouldNotifyNew(settings, 'manual', desk), false);
  for (const trigger of ['auto', 'catchup', 'retry']) assert.equal(shouldNotifyNew(settings, trigger, desk), true);
  for (const field of Object.keys(desk)) assert.equal(shouldNotifyNew(settings, 'manual', { ...desk, [field]: false }), true);
});

test('final failures deduplicate per slot; sequence survives ack and expiry', () => {
  const state = fresh();
  const error = { slotKey: 's', error: '503', attempts: 1, maxRetries: 3, retryable: true };
  assert.equal(buildOrganizeErrorNotification(error), null);
  const note = buildOrganizeErrorNotification({ ...error, attempts: 3 });
  const first = enqueueReminder(state, note, due);
  assert.equal(first.payload.stab, 'ai');
  assert.equal(enqueueReminder(state, note, due), null);
  pruneReminders(state, due + 6 * 3600_000);
  assert.deepEqual(state.queue, []);
  assert.equal(state.seen['error@s'], due);
  pruneReminders(state, due + 31 * 86400_000);
  assert.deepEqual(state.seen, {});
  const second = enqueueReminder(state, note, due + 31 * 86400_000);
  assert.equal(second.seq, 2);
  assert.notEqual(first.id, second.id);
});

test('formats slightly delayed hour and day reminders cleanly instead of raw minutes', () => {
  const s = { notifyBeforeDeadline: true, deadlineReminderMinutes: [1440, 120] };
  const lateDay = collectDueDeadlineReminders({ notices: [notice], settings: s, reminderState: fresh(), nowMs: due - 1439 * 60_000 });
  assert.equal(lateDay[0].title, '距截止还有 23 小时 59 分钟');
  const lateHour = collectDueDeadlineReminders({ notices: [notice], settings: s, reminderState: fresh(), nowMs: due - 119 * 60_000 });
  assert.equal(lateHour[0].title, '距截止还有 1 小时 59 分钟');
});
