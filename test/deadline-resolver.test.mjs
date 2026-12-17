import test from 'node:test';
import assert from 'node:assert/strict';
import { formatLocalMsgTimestamp, buildCalendarReference, resolveDeadlineText, resolveItemDeadline,
  isDeadlineExpired } from '../lib/deadline-resolver.mjs';
import { messagesToText } from '../lib/wechat.mjs';
import { normalize, buildPrompt } from '../lib/workbuddy-model.mjs';
import { getExtractStrengthProfile } from '../lib/extract-strength.mjs';

const now = new Date(2026, 11, 16, 21, 15);
const options = { now, termStart: '2026-09-14' };
test('local dates, academic week and time of day', () => {
  assert.equal(formatLocalMsgTimestamp(+now / 1000), '2026-12-16 周三 21:15');
  assert.equal(formatLocalMsgTimestamp(null, '2026-12-16 21:15'), '2026-12-16 周三 21:15');
  const calendar = buildCalendarReference(now, options.termStart);
  for (const label of ['2026-12-14 周一', '2026-12-27 周日', '第14教学周']) assert.ok(calendar.includes(label));
  assert.match(buildPrompt(options), /最终截止/);
  for (const [expr, value] of Object.entries({
    今天: '16', 今晚: '16 23:59', 今夜: '16 23:59', 今晚12点: '16 23:59', 今晚24点: '16 23:59',
    '今天24:00': '16 23:59', 今天中午: '16 12:00', 明天: '17', 明早: '17', 明晚12点: '17 23:59',
    明晚八点半: '17 20:30', 明晚8点半: '17 20:30', 明天下午5点: '17 17:00', 次日傍晚两点一刻: '17 14:15',
    后天: '18', 大后天: '19', 本周五: '18', 下周三: '23', 这周天: '20', 礼拜二: '22', 星期三: '16',
    周五下午5点: '18 17:00', 周一: '21', 第14周周五: '18', 第十五周周五: '25', 月底: '31',
    '2026年12月18日 18点30分': '18 18:30', '12月18日晚8点': '18 20:00', '12/18 20:00': '18 20:00',
    '12.18前': '18', '今晚23:59': '16 23:59', '明天 18:00': '17 18:00',
  })) assert.equal(resolveDeadlineText(expr, options), '2026-12-' + value, expr);
  assert.equal(resolveDeadlineText('1月2日', options), '2027-01-02');
  for (const expr of ['2026-02-29', '13/10', '明天25:00', '今天24:01', '尽快', '提交 v1.4 报告', '权重 1.5 倍']) assert.equal(resolveDeadlineText(expr, options), null);
});

test('source message anchors follow-ups and date-only items stay active all day', () => {
  const sourceTime = '2026-12-15 周二 20:35';
  const item = resolveItemDeadline({ sourceTime, detail: '明天交' }, options);
  assert.equal(item.deadline, '2026-12-16');
  assert.equal(item.sourceTime, '2026-12-15 20:35');
  assert.equal(resolveItemDeadline({ sourceTime, deadline: '不详', summary: '原定今天，改成周五下午五点' }, options).deadline, '2026-12-18 17:00');
  assert.equal(resolveItemDeadline({ sourceTime: 'bad', action: '明晚8点前提交' }, options).deadline, '2026-12-17 20:00');
  assert.equal(isDeadlineExpired(item.deadline, new Date(2026, 11, 16, 23, 59, 55)), false);
  assert.equal(isDeadlineExpired(item.deadline, new Date(2026, 11, 17)), true);
  const profile = getExtractStrengthProfile('standard');
  const old = [{ title: '补录', deadline: '2026-12-15' }];
  assert.equal(normalize(old, false, profile, options).length, 0);
  assert.equal(normalize(old, true, profile, options).length, 1);
});

test('20-minute group-local follow-ups keep sender and timestamp without chatter', () => {
  const m = (content, minutes) => ({ content, _ts: +now / 1000 + minutes * 60, sender: '班长' });
  const chats = [{ name: '班群', messages: [m('请同学们提交实验报告作业', 0), m('明晚8点前', 1),
    m('改成周五', 2), m('地点改在教三201', 3), m('收到', 4), m('后天早上', 30)] },
    { name: '别群', messages: [m('本周三', 4)] }];
  const { text } = messagesToText(chats);
  assert.match(text, /\[2026-12-16 周三 21:16\] 班长: 明晚8点前/);
  assert.match(text, /改成周五/);
  assert.match(text, /教三201/);
  assert.doesNotMatch(text, /收到|后天早上|本周三/);
});
