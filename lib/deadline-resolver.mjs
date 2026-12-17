import { dayKey } from './scheduler.mjs';
import parseDeadline from '../public/deadline.js';

const pad = n => String(n).padStart(2, '0');
const week = '日一二三四五六';
const weekday = d => '周' + week[d.getDay()];
const stamp = d => dayKey(d) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
const shift = (date, n) => new Date(date.getFullYear(), date.getMonth(), date.getDate() + n);
const monday = date => shift(date, -((date.getDay() + 6) % 7));

function asDate(value) {
  if (value == null || !value) return null;
  if (value instanceof Date) return Number.isFinite(+value) ? value : null;
  if (typeof value === 'number' || /^\d{10,13}$/.test(value)) return asDate(new Date(+value < 1e11 ? +value * 1000 : +value));
  const s = String(value).trim().replace(/\s+(?:星期|周)[一二三四五六日天]\s*/, ' ').replace(/\//g, '-');
  if (!/^\d{4}-\d{1,2}-\d{1,2}/.test(s)) return null;
  if (/T.*(?:Z|[+-]\d\d:\d\d)$/.test(s)) return asDate(new Date(s));
  return parseDeadline(s);
}

export function formatLocalMsgTimestamp(tsSecOrMs, fallbackStr = '') {
  const date = asDate(tsSecOrMs) || asDate(fallbackStr);
  return date ? dayKey(date) + ' ' + weekday(date) + stamp(date).slice(10) : fallbackStr;
}

export function buildCalendarReference(now = new Date(), termStart) {
  const date = asDate(now);
  const term = asDate(termStart);
  const label = d => dayKey(d) + ' ' + weekday(d);
  const lines = ['本地时间 ' + formatLocalMsgTimestamp(date),
    ['今天', '明天', '后天', '大后天'].map((name, n) => name + ' ' + label(shift(date, n))).join('，')];
  for (const offset of [0, 7]) {
    lines.push((offset ? '下周' : '本周') + ' ' + Array.from({ length: 7 }, (_, i) => label(shift(monday(date), i + offset))).join('，'));
  }
  if (term) {
    const diff = Math.round((shift(date, 0) - shift(term, 0)) / 86400000);
    lines.push('第一周周一 ' + dayKey(term) + (diff < 0 ? '，尚未开学' : '，当前第' + (1 + Math.floor(diff / 7)) + '教学周'));
  } else lines.push('未设置学期起点，不推测教学周日期');
  return lines.join('\n');
}

function number(s) {
  if (/^\d+$/.test(s)) return Number(s);
  const digit = c => '零一二三四五六七八九'.indexOf(c === '两' ? '二' : c);
  const parts = s.split('十');
  return parts.length > 1 ? (parts[0] ? digit(parts[0]) : 1) * 10 + (parts[1] ? digit(parts[1]) : 0)
    : [...s].reduce((n, d) => n * 10 + digit(d), 0);
}

const relative = /大后天|后天|今[天日早晚夜]|当日|明[天日早晚]|次日|(?:本|这|下)?(?:周|星期|礼拜)[一二三四五六日天]|本?月底/;
const absolute = /(?<![\dA-Za-z])(?:(\d{4})[-年./])?(\d{1,2})[月./-](\d{1,2})(?![\d.]|\s*[倍分万元个条版°%])[日号]?/;
const academic = /第\s*([一二三四五六七八九十两\d]+)\s*周\s*(?:周|星期|礼拜)?([一二三四五六日天])/;
const clock = /(?<!\d)([零一二三四五六七八九十两]{1,3}|\d{1,2})(?:[:：](\d{2})(?!\d)|[点时](半|[一三]?刻|[零一二三四五六七八九十两\d]{1,3})?分?)/;
const weekIndex = c => '一二三四五六日'.indexOf(c === '天' ? '日' : c);

export function resolveDeadlineText(expr, { anchorDate, now = new Date(), termStart } = {}) {
  const anchor = asDate(anchorDate) || asDate(now);
  if (!anchor || !expr) return null;
  const text = String(expr).trim().split(/改为|改成|调整为|延[长期迟]至|推迟到/).at(-1);
  const term = academic.exec(text);
  const date = absolute.exec(text);
  const rel = relative.exec(text)?.[0];
  const time = clock.exec(text);
  let day;
  if (term) {
    const start = asDate(termStart);
    const n = number(term[1]);
    if (!start || n < 1 || n > 53) return null;
    day = shift(start, (n - 1) * 7 + weekIndex(term[2]));
  } else if (date) {
    const month = +date[2];
    const year = date[1] ? +date[1] : anchor.getFullYear() + (anchor.getMonth() + 1 - month > 6 ? 1 : 0);
    day = new Date(year, month - 1, +date[3]);
    if (day.getMonth() !== month - 1 || day.getDate() !== +date[3]) return null;
  } else if (rel?.endsWith('月底')) {
    day = new Date(anchor.getFullYear(), anchor.getMonth() + 1, 0);
  } else if (rel && /周|星期|礼拜/.test(rel)) {
    day = shift(monday(anchor), weekIndex(rel.at(-1)));
    if (rel.startsWith('下') || (!/^[本这]/.test(rel) && day < shift(anchor, 0))) day = shift(day, 7);
  } else if (rel || time || text.includes('中午')) {
    day = shift(anchor, rel === '大后天' ? 3 : rel === '后天' ? 2 : /^[明次]/.test(rel) ? 1 : 0);
  } else return null;

  const key = dayKey(day);
  if (!time) {
    if (text.includes('中午')) return key + ' 12:00';
    return key + (/[明今][晚夜]|晚上/.test(text) ? ' 23:59' : '');
  }
  const marker = time[2] || time[3] || '0';
  let h = number(time[1]);
  const m = marker === '半' ? 30 : marker.endsWith('刻') ? (marker === '三刻' ? 45 : 15) : number(marker);
  if (h > 24 || m > 59 || (h === 24 && m !== 0)) return null;
  if (h === 24 || (h === 12 && m === 0 && /晚|夜/.test(text))) return key + ' 23:59';
  if (h > 0 && h < 12 && (/下午|晚|夜/.test(text) || (text.includes('中午') && h <= 3))) h += 12;
  return key + ' ' + pad(h) + ':' + pad(m);
}

export function resolveItemDeadline(item, { now = new Date(), termStart } = {}) {
  const anchorDate = asDate(item.sourceTime) || asDate(now);
  const resolve = text => resolveDeadlineText(text, { anchorDate, termStart });
  const standard = typeof item.deadline === 'string' && /^\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2})?$/.test(item.deadline);
  let deadline = standard && parseDeadline(item.deadline) ? item.deadline : resolve(item.deadline);
  for (const field of [item.detail, item.summary, item.action, item.title]) {
    if (deadline || !field) continue;
    const parts = String(field).split(/[。；;\n，,]/).reverse();
    // Prefer explicit revisions and deadlines over incidental dates in the same paragraph.
    const priority = part => /改为|改成|推迟|延[长期迟]至/.test(part) ? 2 : /截止|之前|前交|前提交/.test(part) ? 1 : 0;
    for (const part of parts.sort((a, b) => priority(b) - priority(a))) {
      if (!/截止|之前|前(?:交|提交|完成|填|报名)|改为|改成|推迟|延[长期迟]至|报名|提交|请于|晚\d/.test(part)
          && !relative.test(part) && !academic.test(part)) continue;
      deadline = resolve(part);
      if (deadline) break;
    }
  }
  return { ...item, deadline, sourceTime: stamp(anchorDate) };
}

export function isDeadlineExpired(value, now = new Date()) {
  const due = parseDeadline(value);
  return !!due && +due + 60000 <= +now;
}
