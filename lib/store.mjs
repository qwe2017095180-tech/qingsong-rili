// 本地 JSON 存储：设置、通知、整理记录
import { normalizeRelayUrl } from './relay-crypto.mjs';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { normalizeExtractStrength } from './extract-strength.mjs';
import { DEFAULT_THEME_COLOR, normalizeThemeColor } from './theme-color.mjs';
import { normalizeScheduleTimes, normalizeScheduleDays } from './scheduler.mjs';
import { normalizeReminderMinutes, DEFAULT_MINUTES } from './reminders.mjs';
import { norm, textSim, titlesMatch, mergeTombstones, pruneTombstones } from './sync-merge.mjs';
export { norm, textSim, titlesMatch };

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, '..');
export const DATA_DIR = process.env.QINGSONG_DATA_DIR ? path.resolve(process.env.QINGSONG_DATA_DIR) : path.join(ROOT, 'data');

fs.mkdirSync(DATA_DIR, { recursive: true });

export const DEFAULT_SETTINGS = {
  times: ['20:00'],          // 每天自动整理的时刻
  days: 'daily',             // daily | weekday
  groups: [],                // 通知群 [{ wxid, name }]
  funGroups: [],             // 娱乐群 [{ wxid, name }]
  lookbackHours: 24,         // 每次整理往回看多少小时
  limitPerGroup: 400,        // 每个群最多取多少条
  extractStrength: 'standard',
  themeColor: DEFAULT_THEME_COLOR,
  cardStyle: 'white',
  autoLaunch: false,
  silentLaunch: false,
  closeToTray: true,
  notifyOnNewNotices: true,
  notifyOnOrganizeError: true,
  notifyBeforeDeadline: true,
  deadlineReminderMinutes: DEFAULT_MINUTES,
  aiEnabled: false,          // 本机 AI 整理已停用（保留字段兼容旧设置）
  ocrImages: false,          // 读取群里的图片文字（较慢）
  termStart: null,           // 学期第一周周一，如 2026-09-01
  lastRunAt: null,
  lastRunDate: null,         // YYYY-MM-DD，最近一次整理日期
  lastRunSlots: [],          // 已触发过的定时槽，如 2026-11-05T20:00
  organizeBackend: 'deepseek', // deepseek | openai | workbuddy | auto | queue | none
  aiProvider: 'deepseek',    // deepseek | qwen | moonshot | zhipu | doubao | siliconflow | openai | custom | workbuddy
  providerProfiles: {},      // 各渠道商独立保存的配置 { [providerId]: { apiKey, baseUrl, model } }
  onboardingDone: false,     // 是否已完成或跳过首次 AI 渠道引导
  apiBaseUrl: 'https://api.deepseek.com',  // OpenAI 兼容接口地址
  apiKey: '',                // 只存本机，不要提交
  apiModel: 'deepseek-chat',
  bridgeSecret: '',
  bridgeDeviceId: '',
  bridgeRelayEnabled: true,
  bridgeRelayUrl: 'https://ntfy.tedomum.fr',
  bridgePushOnNewNotices: true,
  phonePushEnabled: true,
  phonePushTimes: ['08:30', '20:30'],
  phonePushDays: 'daily',
  externalPushUrl: '',
  bridgeEnabled: false,      // 轻松打卡局域网连接服务开关
  bridgeToken: '',           // 轻松打卡配对码（首次开启自动生成）
  updateMirror: 'https://gh-proxy.com/', // GitHub 更新加速镜像（默认走镜像，填 direct 则优先直连）
  autoBackgroundUpdate: true, // 后台自动检查并预下载新版本
};

function readJson(name, fallback) {
  const file = path.join(DATA_DIR, name);
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return structuredClone(fallback);
  }
}

function writeJson(name, value) {
  const file = path.join(DATA_DIR, name);
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}

export function validateBridgeSettings(body, strict = true) {
  const result = {};
  const checks = {
    bridgeRelayUrl: v => {
      const url = normalizeRelayUrl(v);
      if (encodeURIComponent(url).length > 460) throw Error();
      return url;
    },
    externalPushUrl: v => {
      if (v === '') return v;
      if (typeof v !== 'string' || !/^https?:\/\//i.test(v) || v.length > 2048) throw Error();
      const url = new URL(v);
      if (url.username || url.password) throw Error();
      return url.href;
    },
    phonePushTimes: v => {
      if (!Array.isArray(v) || v.length > 24 || v.some(t => !normalizeScheduleTimes([t]).length)) throw Error();
      return normalizeScheduleTimes(v);
    },
    phonePushDays: v => {
      if (!['weekday', 'daily'].includes(v)) throw Error();
      return v;
    },
  };
  for (const key of ['bridgeEnabled', 'bridgeRelayEnabled', 'bridgePushOnNewNotices', 'phonePushEnabled']) {
    checks[key] = v => {
      if (typeof v !== 'boolean') throw Error();
      return v;
    };
  }
  for (const [key, check] of Object.entries(checks)) {
    if (!Object.hasOwn(body, key)) continue;
    try { result[key] = check(body[key]); }
    catch {
      if (strict) throw Error('请检查设置 ' + key);
      result[key] = DEFAULT_SETTINGS[key];
    }
  }
  return result;
}

function readSettings() {
  const settings = { ...DEFAULT_SETTINGS, ...readJson('settings.json', {}) };
  Object.assign(settings, validateBridgeSettings(settings, false));
  if (!/^[\w-]{32}$/.test(settings.bridgeSecret)) settings.bridgeSecret = '';
  settings.extractStrength = normalizeExtractStrength(settings.extractStrength);
  settings.cardStyle = settings.cardStyle === 'category' ? 'category' : 'white';
  settings.themeColor = normalizeThemeColor(settings.themeColor);
  settings.times = normalizeScheduleTimes(settings.times);
  settings.days = normalizeScheduleDays(settings.days);
  if (!Array.isArray(settings.lastRunSlots)) settings.lastRunSlots = [];
  settings.deadlineReminderMinutes = normalizeReminderMinutes(settings.deadlineReminderMinutes);
  for (const key of ['autoLaunch', 'silentLaunch', 'closeToTray', 'notifyOnNewNotices', 'notifyOnOrganizeError', 'notifyBeforeDeadline', 'autoBackgroundUpdate']) {
    if (typeof settings[key] !== 'boolean') settings[key] = DEFAULT_SETTINGS[key];
  }
  return settings;
}

export function ensureDeviceId() {
  if (!store.settings.bridgeDeviceId) {
    // 应用和离线 MCP 进程可能先后首次建卡，复用另一进程已生成的标识。
    store.reloadSettings();
    if (!store.settings.bridgeDeviceId) {
      store.settings.bridgeDeviceId = 'pc-' + randomBytes(8).toString('hex');
      store.saveSettings();
    }
  }
  return store.settings.bridgeDeviceId;
}

function readRelay() {
  const state = { lastPeerEventId: null, lastPeerSyncAt: null, lastPeerDeviceName: null, ...readJson('relay.json', {}) };
  state.tombstones = pruneTombstones(state.tombstones);
  return state;
}

export const store = {
  settings: readSettings(),
  notices: readJson('notices.json', []),
  funItems: readJson('fun.json', []),
  runs: readJson('runs.json', []),
  relay: readRelay(),
  reloadTombstones(saved = readJson('relay.json', {})) {
    // RelayClient 持有 relay 的引用。其他进程只需合入墓碑，不回滚在线游标。
    this.relay.tombstones = mergeTombstones(this.relay.tombstones, saved?.tombstones);
  },
  recordDeletions(ids, { batch = false, nowMs = Date.now() } = {}) {
    if (!ids.length) return;
    if (!batch) Object.assign(this.relay, readRelay());
    this.relay.tombstones = mergeTombstones(this.relay.tombstones, ids.map(id => ({ id, deletedAt: nowMs })), nowMs);
    if (!batch) this.saveRelay();
  },
  saveRelay() {
    const saved = readJson('relay.json', {});
    this.reloadTombstones(saved);
    if (!isDeepStrictEqual(saved, this.relay)) writeJson('relay.json', this.relay);
  },
  scheduler: { phonePushSlots: [], coveredSlots: [], pendingRetry: null, lastSuccessAt: null, lastTrigger: null,
    lastScheduledError: null, lastScheduledErrorAt: null, ...readJson('scheduler.json', {}) },
  reminders: readJson('reminders.json', { seq: 0, seen: {}, queue: [] }),
  saveScheduler() { writeJson('scheduler.json', this.scheduler); },
  saveReminders() { writeJson('reminders.json', this.reminders); },

  // 应用服务和 MCP server 是两个进程，各自只在启动时把 json 读进内存。
  // 读写之前重新从磁盘加载，避免一方把另一方刚写的内容覆盖掉，
  // 也保证 WorkBuddy 写回的卡片界面上立刻能看到，不必重启应用。
  reloadSettings() { this.settings = readSettings(); },
  reloadNotices() { this.notices = readJson('notices.json', []); },
  reloadFun() { this.funItems = readJson('fun.json', []); },
  reloadRuns() { this.runs = readJson('runs.json', []); },
  reloadAll() { this.reloadSettings(); this.reloadNotices(); this.reloadFun(); this.reloadRuns(); },

  saveSettings() { writeJson('settings.json', this.settings); },
  saveNotices({ silent = false } = {}) { writeJson('notices.json', this.notices); if (!silent) this.onNoticesChanged?.(); },
  saveFun() { writeJson('fun.json', this.funItems); },
  saveRuns() { writeJson('runs.json', this.runs.slice(0, 100)); },

  /** 新增通知；标题相近 + 同分类 + 同来源群的视为同一条，合并更新 */
  upsertNotices(items, meta = {}) {
    this.reloadNotices();
    const addedNotices = [];
    let updated = 0;
    for (const it of items) {
      const notice = {
        category: it.category || '其他',
        title: (it.title || '').trim() || '未命名通知',
        summary: (it.summary || '').trim(),
        detail: (it.detail || '').trim(),
        deadline: it.deadline || null,
        group: it.group || '',
        action: it.action || null,
        runId: meta.runId || null,
        sourceTime: it.sourceTime || null,
        raw: it.raw || '',
      };
      const hit = this.notices.find((n) => n.status !== 'done' && n.status !== 'skip' &&
        (meta.titleSimThreshold == null
          ? isSameEvent(n, notice)
          : titlesMatch(n.title, notice.title, meta.titleSimThreshold)));
      if (hit) {
        // 保留用户已做的决定（待办 / 忽略 / 完成 / 归档时间）
        if (it.status === 'todo' && hit.status === 'new') hit.status = 'todo';
        if (notice.detail.length > (hit.detail || '').length) hit.detail = notice.detail;
        // 已有摘要是用户或助手写好的，合并时不要用原文首句覆盖它
        if (notice.summary && !hit.summary) hit.summary = notice.summary;
        if (notice.deadline && notice.deadline !== hit.deadline) hit.deadline = notice.deadline;
        if (notice.action && !hit.action) hit.action = notice.action;
        if (!hit.raw && notice.raw) hit.raw = notice.raw;
        hit.updatedAt = Date.now();
        updated++;
      } else {
        this.notices.unshift({
          id: cryptoId(),
          originDeviceId: ensureDeviceId(),
          // 手动添加待办时，整理方会在条目上带 status:'todo'，卡片直接进「待办」栏
          status: it.status === 'todo' ? 'todo' : 'new',
          createdAt: Date.now(),
          ...notice,
        });
        addedNotices.push(this.notices[0]);
      }
    }
    this.saveNotices();
    return { added: addedNotices.length, updated, addedNotices };
  },

  /** 写入或更新一个娱乐群的整体总结 */
  upsertFunGroup(entry) {
    this.reloadFun();
    const i = this.funItems.findIndex((x) => x.group === entry.group);
    if (i >= 0) {
      this.funItems[i] = { ...this.funItems[i], ...entry };
    } else {
      this.funItems.unshift({ id: cryptoId(), createdAt: Date.now(), ...entry });
    }
    this.funItems.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    this.saveFun();
  },

  findNotice(id) {
    return this.notices.find((n) => n.id === id);
  },
};

/** 判断两条通知是不是同一件事 */
export function isSameEvent(a, b) {
  // 同群 + 标题完全相同：直接算同一件事（分类可能被 AI 判得不一样）
  {
    const ta = norm(a.title);
    const tb = norm(b.title);
    const sameG = Boolean(a.group && b.group && a.group === b.group);
    if (ta && tb && sameG && ta === tb) return true;
    if (a.category === b.category && ta && tb && (ta.includes(tb) || tb.includes(ta)) && Math.min(ta.length, tb.length) >= 3) return true;
  }
  const sameGroup = Boolean(a.group && b.group && a.group === b.group);
  const t = textSim(a.title, b.title);
  const sm = textSim(a.summary, b.summary);
  const d = textSim(a.detail, b.detail);
  if (a.category !== b.category) {
    // 分类可能被 AI 判得不一样，但内容极像时仍视为同一条
    return t >= 0.8 && d >= 0.55;
  }
  if (sameGroup) return t >= 0.45 || sm >= 0.5 || d >= 0.42;
  // 跨群转发：标题像，或摘要非常像（同一通知在不同群转发时标题常被改写）
  if (sm >= 0.68) return true;
  return t >= 0.72 && sm >= 0.55;
}

export function cryptoId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}
