// 轻松日程 — 本地服务：点「立即整理」当场跑完，不排队、不等外部会话。
// 整理判断全部交给 WorkBuddy 命令行模型（lib/workbuddy-model.mjs），
// 不读 lib/ai.mjs、不碰 codex / ds / 任何第三方 API，也没有本地规则兜底。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { store, DATA_DIR, cryptoId, titlesMatch } from './lib/store.mjs';
import { isWecom, target, suggestions, wecomFiles } from './lib/wecom.mjs';
import { separateCards } from './lib/wecom-cards.mjs';
import { pendingGroups, probeInterval, readReport, readyIds, reconcile, wechatOffline } from './lib/source-retry.mjs';
const wecom = wecomFiles(DATA_DIR);
import { listChats, readChat, messagesToText, splitMessageBatch, wechatReady, wechatDiagnostics, syncWechatWindows } from './lib/wechat.mjs';
import { organizeWithModel, backendStatus, checkBackend, workbuddyCli, isWindowsNodeScript } from './lib/workbuddy-model.mjs';
import { ModelOutputLengthError } from './lib/model-openai.mjs';
import { summarizeFunWithModel } from './lib/fun-summary.mjs';
import { activeProviderId, getProvider, isValidProviderId } from './lib/providers.mjs';
import { pending, recent, complete } from './lib/queue.mjs';
import { initBridge, bridgeInfo, relayStatus, configureBridge, importPairingUri, resetSecret, pushSnapshotToPhone, reconnectAndPoll, setBridgeEnabled, resetToken, createAgendaNotices, applyNoticeUpdate, applyNoticeDelete, applyStatus } from './lib/bridge.mjs';
import { createMcpHandler, buildMcpInfo } from './lib/mcp-core.mjs';
import { createUpdater, normalizeMirrorPrefix } from './lib/update.mjs';
import { detectLocalAgents, cleanLaunchEnv, launchLocalAgent } from './lib/agents.mjs';
import { getExtractStrengthProfile, normalizeExtractStrength } from './lib/extract-strength.mjs';
import { normalizeThemeColor } from './lib/theme-color.mjs';
import { dayKey, normalizeScheduleDays, normalizeScheduleTimes, seedElapsedSlotsForAddedTimes,
  evaluatePhoneSchedule, evaluateSchedule, dueSlots, recentSlots, scheduleFailure } from './lib/scheduler.mjs';
import { buildPhoneDigestNotification, buildPhoneNotification, normalizeReminderMinutes, collectDueDeadlineReminders, buildNewNoticesNotification,
  buildOrganizeErrorNotification, shouldNotifyNew, enqueueReminder, pruneReminders } from './lib/reminders.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(__dirname, 'public');

const state = {
  running: false,
  phase: '',
  lastRunAt: store.settings.lastRunAt,
  lastResult: null,
  error: null,
  startedAt: null,
  funRunning: false,
  funPhase: '',
  funError: null,
  funLastResult: null,
};

const PORT_START = Number(process.env.PORT) || 7788;
const UPDATE_ROOT = process.env.QS_UPDATE_ROOT ? path.resolve(process.env.QS_UPDATE_ROOT) : __dirname;

function readVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(UPDATE_ROOT, 'version.json'), 'utf8'));
  } catch {
    return { version: '0.0.0', repo: '' };
  }
}

const runningVersion = readVersion().version;
const updater = createUpdater(UPDATE_ROOT, runningVersion, fetch, {
  dataDir: DATA_DIR,
  getMirror: () => store.settings.updateMirror || 'https://gh-proxy.com/',
  ...(process.env.QS_UPDATE_NO_FALLBACK === '1' ? { fallbackMirrors: [] } : {}),
  onStatusChange: (st) => broadcastUpdateStatus(st),
});

/** 跨平台打开浏览器：macOS 用 open，Windows 用 start，Linux 用 xdg-open */
function openUrl(url) {
  try {
    const env = cleanLaunchEnv();
    if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', env, windowsHide: true }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore', env }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore', env }).unref();
    }
  } catch {}
}

function finishRun(run) {
  run.at = Date.now();
  store.reloadRuns();
  store.runs.unshift(run);
  store.saveRuns();
  store.reloadSettings();
  store.settings.lastRunAt = run.at;
  store.settings.lastRunDate = dayKey(new Date(run.at));
  store.saveSettings();
  state.lastRunAt = run.at;
  if (run.type === 'manual' && state.running) return;
  state.lastResult = run;
  state.running = false;
  state.phase = '';
  if (run.error) state.error = run.error;
}

function dismissedTitles() {
  try {
    const list = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'dismissed.json'), 'utf8'));
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

/** 并发读多个来源的消息（SQLCipher 只读，互不干扰） */
async function readGroupChats(groups, hours, onProgress, { limit = Number(store.settings.limitPerGroup) || 400, snapshot } = {}) {
  const days = Math.max(1, Math.ceil(hours / 24));
  const sinceMs = Date.now() - hours * 3600 * 1000;
  const results = new Array(groups.length);
  const we = snapshot || await wecom.liveSnapshot({ groups });
  const queue = groups.map((g, i) => ({ g, i }));
  let done = 0;
  async function worker() {
    while (queue.length) {
      const { g, i } = queue.shift();
      try {
        const r = isWecom(g.wxid) ? we.read(g.wxid, limit) : await readChat(g.wxid, { days, limit });
        const msgs = (r.messages || []).filter(
          (m) => m._ts * 1000 >= sinceMs && !m.is_system && m.content && String(m.content).trim()
        );
        const source=we.byId.get(g.wxid);
        const label=source?.service ? '[企微·应用] '+target(g.wxid).chat_name : g.name;
        results[i] = { name: label || r.display || g.wxid, messages: msgs, windowError:source?.windowError };
      } catch (e) {
        results[i] = { name: g.name || g.wxid, messages: [], error: e.message };
      }
      done++;
      onProgress?.(done, groups.length);
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, groups.length) }, worker));
  return results;
}

// ── 通知整理：同步跑完 ────────────────────────────────────
function notifyPhone(trigger, added = []) {
  if (added.length && store.settings.bridgePushOnNewNotices) {
    void pushSnapshotToPhone({ push: buildPhoneNotification(added, 'new_notices', trigger) });
  } else if (trigger === 'remote') {
    void pushSnapshotToPhone({ push: { trigger, kind: 'organize_done', title: '整理完成',
      body: added.length ? '日程已更新' : '整理完成，暂无新日程' } });
  }
}

function remoteOrganize({ extractStrength } = {}) {
  if (state.running) return { ok: false, started: false, message: '正在整理中' };
  void runOrganize({ trigger: 'remote', strength: extractStrength });
  return { ok: state.running, started: state.running, message: state.running ? '已开始整理，完成后将自动推送到手机' : state.error };
}

function triggerOrganizeFromMcp({ extractStrength } = {}) {
  store.reloadSettings();
  if (state.running) return { ok: false, running: true, error: '当前正在整理中，请稍候再试' };
  const groups = store.settings.groups || [];
  if (!groups.length) return { ok: false, error: '还没有选择要整理的群，先去「设置」里勾选。' };
  const b = backendStatus(store.settings);
  if (!b.ready) return { ok: false, error: `还没有配置整理渠道（当前为 ${b.providerName}），请先填入 API Key 或完成账号登录。` };
  const strength = extractStrength ? normalizeExtractStrength(extractStrength) : store.settings.extractStrength;
  state.error = null;
  void runOrganize({ trigger: 'mcp', strength });
  return { ok: true, started: true, extractStrength: strength, providerName: b.providerName, groups: groups.length };
}

async function runOrganize({ trigger = 'manual', plan = null, strength, wecomOnly = false, retryIds, snapshot } = {}) {
  if (state.running) return;
  store.reloadAll();
  const settings = store.settings;
  const groups = retryIds ? pendingGroups(settings.groups, retryIds)
    : (settings.groups || []).filter(g=>!wecomOnly || isWecom(g.wxid));
  if (retryIds && !groups.length) return;
  if (!groups.length) {
    state.error = '还没有选择要整理的群，先去「设置」里勾选。';
    return;
  }
  const b = backendStatus(settings);
  if (!b.ready) {
    state.error = `还没有配置整理渠道（当前为 ${b.providerName}），请先填入 API Key 或完成账号登录。`;
    return;
  }
  state.running = true;
  publishStatus();
  state.phase = '准备读取会话消息…';
  state.error = null;
  const runId = cryptoId();
  const startedAt = Date.now();
  const extractStrength = strength ? normalizeExtractStrength(strength) : settings.extractStrength;
  const profile = getExtractStrengthProfile(extractStrength);
  const run = { runId, trigger, extractStrength, groups: groups.length };
  if(wecomOnly) run.scope='wecom';
  state.startedAt = startedAt;
  let stale = false;
  let missed = [];
  let completed = false;

  try {
    if (process.platform === 'win32' && groups.some(g=>!isWecom(g.wxid))) {
      state.phase = '正在同步本地微信数据库…';
      try {
        const sync = await syncWechatWindows({ coreOnly: true });
        if (sync.ok === false) throw Error('微信同步失败，请检查本机微信配置');
        if (sync.skipped) {
          run.syncWarning = '微信未配置增量同步，仅读取本机已有记录';
        } else if (await wechatOffline()) {
          stale = true;
          run.syncWarning = '微信未运行，仅整理本机已有记录';
        }
      } catch (e) {
        stale = true;
        missed = groups.filter(g => !isWecom(g.wxid)).map(g => g.wxid);
        if (!groups.some(g=>isWecom(g.wxid))) throw e;
        run.syncWarning = '微信同步失败，仅尝试读取已有记录';
      }
    }
    const hours = Number(settings.lookbackHours) || 24;
    const limit = Math.max(Number(settings.limitPerGroup) || 400, profile.minLimitPerGroup);
    state.phase = `读取会话消息… (0/${groups.length})`;
    const chats = await readGroupChats(groups, hours, (d, n) => {
      state.phase = `读取会话消息… (${d}/${n})`;
    }, { limit, snapshot });
    const report = readReport(groups, chats, stale);
    missed = report.missed;
    run.sourceMessages = report.counts;
    run.pendingCount = missed.length;
    const totalMsgs = chats.reduce((s, c) => s + c.messages.length, 0);
    const failedGroups = chats.filter((c) => c.error).length;
    const skipped = chats.filter((c,i)=>(c.error || c.windowError) && isWecom(groups[i].wxid)).length;
    if (!stale && missed.length > skipped) run.syncWarning = (missed.length - skipped) + ' 个微信会话未读取';
    if(skipped) run.syncWarning = [run.syncWarning, skipped+' 个企微窗口未读取，请到企业微信设置查看'].filter(Boolean).join(' · ');
    if (failedGroups === chats.length) throw new Error(chats[0].error);

    if (!totalMsgs) {
      finishRun({ ...run, totalMsgs: 0, items: 0, added: 0, updated: 0, engine: 'none', note: '这段时间没有新消息', failedGroups });
      completed = true;
      if(!wecomOnly && !retryIds) recordSuccess(trigger, plan);
      notifyPhone(trigger);
      return;
    }

    const {cards,remaining}=separateCards(chats);
    const packed = messagesToText(remaining, { extractStrength });
    const batches = packed.batches.map((chatText) => ({ chatText, splitsLeft: 2 }));
    const dismissed = dismissedTitles();
    const existingTitles = [...store.notices,...cards].map((n) => n.title);
    const now = new Date();
    const items = [...cards];
    for (let i = 0; i < batches.length; ) {
      const { chatText, splitsLeft } = batches[i];
      state.phase = `正在由 ${b.providerName} 整理（${profile.label}）…${batches.length > 1 ? ` (${i + 1}/${batches.length} 批)` : ''}`;
      try {
        items.push(...await organizeWithModel({
          chatText, hours, existingTitles, dismissed,
          termStart: settings.termStart,
          now, settings, extractStrength,
        }));
        i++;
      } catch (error) {
        if (!(error instanceof ModelOutputLengthError) || !splitsLeft) throw error;
        const parts = splitMessageBatch(chatText);
        if (!parts) throw error;
        batches.splice(i, 1, ...parts.map((text) => ({ chatText: text, splitsLeft: splitsLeft - 1 })));
      }
    }
    store.reloadNotices();
    const seen = [...store.notices.map((n) => n.title), ...dismissedTitles()];
    const { titleSimThreshold } = profile;
    const fresh = [];
    for (const item of items) {
      if (seen.some((title) => titlesMatch(title, item.title, titleSimThreshold))) continue;
      const duplicate = fresh.find((other) => titlesMatch(other.title, item.title, titleSimThreshold));
      if (!duplicate) fresh.push(item);
      else {
        if (item.detail.length > duplicate.detail.length) duplicate.detail = item.detail;
        duplicate.deadline ||= item.deadline;
        duplicate.action ||= item.action;
      }
    }
    state.phase = '保存结果…';
    const { added, updated, addedNotices = [] } = fresh.length
      ? store.upsertNotices(fresh, { runId, titleSimThreshold })
      : { added: 0, updated: 0 };
    if (fresh.length) broadcast('notices', {});
    const note = [
      fresh.length ? '' : '这段时间没有可整理的新通知',
      packed.overBudget ? `${packed.overBudget} 条消息超出本档输入预算` : '',
    ].filter(Boolean).join(' · ');
    finishRun({
      ...run, totalMsgs, items: fresh.length, added, updated,
      engine: cards.length && !batches.length ? 'wecom-local' : b.provider,
      wecomAdded: addedNotices.filter(n=>n.group?.startsWith('[企微')).length,
      note: note || null,
      batches: batches.length, failedGroups,
      durationMs: Date.now() - startedAt,
    });
    completed = true;
    if(!wecomOnly && !retryIds) recordSuccess(trigger, plan);
    notifyPhone(trigger, addedNotices);
    if (shouldNotifyNew(store.settings, trigger, desktopStatus())) {
      queueNotification(buildNewNoticesNotification({ addedNotices, trigger }));
    }
  } catch (e) {
    state.error = e.message;
    finishRun({ ...run, totalMsgs: 0, items: 0, added: 0, updated: 0, engine: 'error', error: e.message });
    if (plan) recordFailure(plan, e.message);
  } finally {
    state.running = false;
    scheduleTick(0);
    const next = reconcile(store.settings.groups, persisted.pendingSources, groups, missed, completed);
    if (next.length || persisted.pendingSources?.length) {
      persisted.pendingSources = next;
      persisted.nextSourceCheck = next.length ? Date.now() + probeInterval : null;
      persisted.sourceAttempts = Object.fromEntries(next.map(id => [id, retryIds
        ? (persisted.sourceAttempts?.[id] || 0) + Number(retryIds.includes(id)) : 0]));
      store.saveScheduler();
    }
  }
}

// ── 娱乐群整理：调用模型逐群生成自然流畅的群聊总结 ────────
async function runFun() {
  if (state.funRunning) return;
  const groups = store.settings.funGroups || [];
  if (!groups.length) { state.funError = '还没有选择娱乐群，先去设置里勾选。'; return; }
  const b = backendStatus(store.settings);
  if (!b.ready) {
    state.funError = `还没有配置 AI 整理渠道（当前为 ${b.providerName}），请先填入 API Key 或完成账号登录。`;
    return;
  }
  state.funRunning = true;
  state.funError = null;
  state.funPhase = '读取娱乐群消息…';
  const startedAt = Date.now();
  try {
    if (process.platform === 'win32') {
      state.funPhase = '正在同步本地微信数据库…';
      await syncWechatWindows({ coreOnly: true });
    }
    const hours = Number(store.settings.lookbackHours) || 24;
    const sinceMs = Date.now() - hours * 3600 * 1000;
    const chats = await readGroupChats(groups, hours, (d, n) => { state.funPhase = `读取娱乐群消息… (${d}/${n})`; });
    let ok = 0;
    let done = 0;
    const errors = [];
    const queue = [...chats];
    const now = new Date();

    async function summarizeWorker() {
      while (queue.length) {
        const c = queue.shift();
        const msgs = c.messages.filter((m) => m._ts * 1000 >= sinceMs);
        state.funPhase = `正在由 ${b.providerName} 总结「${c.name}」… (${done + 1}/${chats.length})`;
        try {
          const fresh = await summarizeFunWithModel({
            groupName: c.name,
            messages: msgs,
            hours,
            now,
            settings: store.settings,
          });
          store.upsertFunGroup({ group: c.name, ...fresh, updatedAt: Date.now() });
          ok++;
        } catch (e) {
          errors.push(`「${c.name}」${e.message}`);
        }
        done++;
      }
    }

    await Promise.all(Array.from({ length: Math.min(2, chats.length) }, summarizeWorker));
    if (errors.length && ok === 0) {
      throw new Error(errors[0]);
    }
    if (errors.length) {
      state.funError = `部分群总结失败：${errors.join('；')}`;
    }
    store.settings.funLastRunAt = Date.now();
    store.saveSettings();
    state.funLastResult = { at: Date.now(), groups: groups.length, ok, durationMs: Date.now() - startedAt };
  } catch (e) {
    state.funError = e.message;
  } finally {
    state.funRunning = false;
    state.funPhase = '';
  }
}

// ── 定时调度：到点直接跑，不再排队 ────────────────────────
const ARCHIVE_TTL = 7 * 86400 * 1000;

function purgeArchived() {
  const cutoff = Date.now() - ARCHIVE_TTL;
  const removed = removeArchived(n => n.archivedAt && n.archivedAt < cutoff);
  if (removed.length) console.log(`[归档] 清理 ${removed.length} 条超过 7 天的归档`);
}

function removeArchived(matches) {
  store.reloadNotices();
  const removed = store.notices.filter(matches);
  if (removed.length) {
    store.notices = store.notices.filter(n => !matches(n));
    store.recordDeletions(removed.map(n => n.id));
    store.saveNotices();
    broadcast('notices', {});
  }
  return removed;
}

const startupAt = Date.now();
let wakeAt = 0;
let lastTickWallMs = startupAt;
let tickTimer;
const streams = new Set();
let desktop = {};
let desktopLastSeen = 0;
const persisted = store.scheduler;
if (!persisted.lastSuccessAt) {
  const last = store.runs.find(r => !r.error && !['paste', 'fun'].includes(r.trigger) && r.type !== 'manual' && r.at);
  if (last) {
    persisted.lastSuccessAt = last.at;
    persisted.lastTrigger = last.trigger || 'manual';
    store.saveScheduler();
  }
}

function desktopStatus() {
  return { ...desktop, connected: desktopLastSeen > 0 && Date.now() - desktopLastSeen <= 45_000 };
}

function prefs() {
  const { autoLaunch, silentLaunch, closeToTray } = store.settings;
  return { autoLaunch, silentLaunch, closeToTray, autoLaunchRevision: store.settings.autoLaunchRevision || 0 };
}

function frame(event, data) {
  return 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n';
}

function broadcast(event, data) {
  const message = frame(event, data);
  for (const stream of [...streams]) {
    try { stream.write(message); } catch { streams.delete(stream); }
  }
}

function queueNotification(notification) {
  const item = enqueueReminder(store.reminders, notification, Date.now());
  if (item) {
    store.saveReminders();
    broadcast('notification', item);
  }
  return item;
}

function checkReminders(nowMs) {
  const reminders = store.reminders;
  const n = reminders.queue.length;
  const seen = Object.keys(reminders.seen).length;
  pruneReminders(reminders, nowMs);
  const items = collectDueDeadlineReminders({ notices: store.notices, settings: store.settings, reminderState: reminders, nowMs })
    .map(note => enqueueReminder(reminders, note, nowMs)).filter(Boolean);
  if (items.length || reminders.queue.length !== n || Object.keys(reminders.seen).length !== seen) store.saveReminders();
  for (const item of items) broadcast('notification', item);
}

function decision(nowMs = Date.now()) {
  return evaluateSchedule({ ...store.settings, ...persisted, backendReady: backendStatus(store.settings).ready,
    running: state.running, nowMs, startupAt, wakeAt });
}

function schedulerStatus(result = decision()) {
  const { enabled, status, nextRunAt, nextSlot, pendingRetry, inGraceUntil } = result;
  const { lastTrigger, lastSuccessAt, lastScheduledError, lastScheduledErrorAt } = persisted;
  const pending = pendingGroups(store.settings.groups, persisted.pendingSources);
  const wecom = pending.filter(g=>isWecom(g.wxid)).length;
  const waiting = { wecom, wechat: pending.length - wecom };
  return { enabled, status, nextRunAt, nextSlot, pendingRetry, inGraceUntil, lastTrigger, lastSuccessAt, lastScheduledError, lastScheduledErrorAt, waiting };
}

function publishStatus(result) {
  if (streams.size) broadcast('status', { relayStatus: relayStatus(), running: state.running, scheduler: schedulerStatus(result) });
}

let restartRequestedAt = 0;

function buildUpdateStatus(st = updater.status()) {
  return {
    ...st,
    restartSupported: desktopStatus().connected,
    restartRequestedAt,
    autoBackgroundUpdate: store.settings.autoBackgroundUpdate !== false,
  };
}

function broadcastUpdateStatus(st = updater.status()) {
  if (streams.size) broadcast('update', buildUpdateStatus(st));
}

const AUTO_UPDATE_INITIAL_DELAY_MS = 15_000;
const AUTO_UPDATE_INTERVAL_MS = 6 * 3600 * 1000;
let autoUpdateTimer = null;
let autoUpdateInterval = null;

async function runBackgroundUpdateCheck() {
  try {
    store.reloadSettings();
    if (store.settings.autoBackgroundUpdate === false) return;
    const currentStatus = updater.status();
    if (['checking', 'downloading', 'installing', 'installed'].includes(currentStatus.state)) return;
    const info = await updater.check();
    if (!info.hasUpdate || !info.canInstall || !info.tag) return;
    const latestStatus = updater.status();
    if (latestStatus.state === 'ready' && latestStatus.tag === info.tag) return;
    await updater.prepare(info.tag, { silent: true });
    broadcastUpdateStatus();
  } catch {
    // 后台静默检查与预下载遇到网络或校验错误时吞掉异常，不弹窗打扰用户
  }
}

function startAutoUpdateLoop() {
  if (process.env.QS_DISABLE_AUTO_UPDATE === '1') return;
  autoUpdateTimer = setTimeout(() => {
    void runBackgroundUpdateCheck();
    autoUpdateInterval = setInterval(() => {
      void runBackgroundUpdateCheck();
    }, AUTO_UPDATE_INTERVAL_MS);
    autoUpdateInterval.unref?.();
  }, AUTO_UPDATE_INITIAL_DELAY_MS);
  autoUpdateTimer.unref?.();
}

function saveCoverage(keys, nowMs) {
  persisted.coveredSlots = recentSlots([...store.settings.lastRunSlots, ...persisted.coveredSlots, ...keys], nowMs);
  store.saveScheduler();
  if (JSON.stringify(store.settings.lastRunSlots) !== JSON.stringify(persisted.coveredSlots)) {
    store.settings.lastRunSlots = persisted.coveredSlots;
    store.saveSettings();
  }
}

function recordSuccess(trigger, plan) {
  const nowMs = Date.now();
  const retryKeys = persisted.pendingRetry?.slotKeys || [];
  Object.assign(persisted, { lastSuccessAt: nowMs, lastTrigger: trigger, lastScheduledError: null,
    lastScheduledErrorAt: null, pendingRetry: null });
  saveCoverage([...retryKeys, ...(plan?.slotKeys || []), ...dueSlots(store.settings, nowMs)], nowMs);
}

function recordFailure(plan, error) {
  const nowMs = Date.now();
  const { retryable, pendingRetry } = scheduleFailure(plan, error, nowMs);
  Object.assign(persisted, { lastTrigger: plan.trigger, lastScheduledError: error, lastScheduledErrorAt: nowMs, pendingRetry });
  saveCoverage(pendingRetry ? [] : plan.slotKeys, nowMs);
  if (!pendingRetry && store.settings.notifyOnOrganizeError) {
    queueNotification(buildOrganizeErrorNotification({ ...plan, slotKey: plan.primarySlot, error, retryable }));
  }
}

function scheduleTick(delay) {
  clearTimeout(tickTimer);
  tickTimer = setTimeout(tick, delay);
}

let sendingDigest = false;
function phoneSchedule(nowMs = Date.now()) {
  return evaluatePhoneSchedule(store.settings, persisted, { nowMs, startupAt, wakeAt, running: sendingDigest });
}

async function sendDigest() {
  store.reloadNotices();
  const push = buildPhoneDigestNotification(store.notices);
  return { ...await pushSnapshotToPhone({ push, immediate: true }), silent: !push };
}

async function runDigest(plan) {
  sendingDigest = true;
  try {
    const sent = await sendDigest();
    persisted.phoneRetry = sent.ok ? null : scheduleFailure(plan, sent.error, Date.now()).pendingRetry;
    if (!persisted.phoneRetry) {
      persisted.phonePushSlots = recentSlots([...persisted.phonePushSlots, ...plan.slotKeys], Date.now());
    }
    store.saveScheduler();
  } finally {
    sendingDigest = false;
    scheduleTick(0);
  }
}

let probing = false;
async function recoverSources(nowMs, result) {
  if (probing || state.running || !result.enabled || result.status !== 'waiting' || result.pendingRetry ||
      !persisted.pendingSources?.length ||
      nowMs < persisted.nextSourceCheck || nowMs < Math.max(startupAt, wakeAt) + 10_000) return;
  probing = true;
  try {
    const selected = pendingGroups(store.settings.groups, persisted.pendingSources);
    persisted.pendingSources = selected.map(g=>g.wxid);
    const pending = selected.filter(g => !(persisted.sourceAttempts?.[g.wxid] >= 3));
    persisted.nextSourceCheck = nowMs + probeInterval;
    store.saveScheduler();
    if (!pending.length) return;
    const snapshot = await wecom.liveSnapshot({groups:pending});
    const offline = pending.some(g=>!isWecom(g.wxid)) && await wechatOffline();
    const ids = readyIds(pending, snapshot, offline).filter(id=>persisted.pendingSources.includes(id));
    store.reloadSettings();
    if (!ids.length || state.running || decision().status !== 'waiting') return;
    await runOrganize({trigger:'source_retry', retryIds:ids, snapshot});
  } finally { probing = false; }
}

function tick() {
  const nowMs = Date.now();
  if (nowMs - lastTickWallMs > 90_000) { wakeAt = nowMs; reconnectAndPoll(); }
  lastTickWallMs = nowMs;
  try {
    store.reloadSettings();
    purgeArchived();
    checkReminders(nowMs);
    const result = decision(nowMs);
    if (persisted.pendingRetry !== result.pendingRetry || JSON.stringify(result.coveredSlots) !== JSON.stringify(persisted.coveredSlots)
      || JSON.stringify(result.coveredSlots) !== JSON.stringify(store.settings.lastRunSlots)) {
      persisted.pendingRetry = result.pendingRetry;
      saveCoverage(result.coveredSlots, nowMs);
    }
    publishStatus(result);
    const phone = phoneSchedule(nowMs);
    if (phone.plan) runDigest(phone.plan).catch(console.error);
    const delay = Math.min(30000, ...[result.nextWakeAt, phone.nextWakeAt].filter(at => at > nowMs).map(at => at - nowMs));
    scheduleTick(delay);
    if (result.plan) runOrganize({ trigger: result.plan.trigger, plan: result.plan }).catch(console.error);
    else recoverSources(nowMs, result).catch(console.error);
  } catch (error) {
    console.error('[调度]', error.message);
    scheduleTick(30_000);
  }
}

// ── HTTP ──────────────────────────────────────────────────
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function send(res, status, body, type = 'application/json; charset=utf-8') {
  const data = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(data);
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { return {}; }
}

async function readJsonStrict(req, limit = 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw Object.assign(new Error('请求体过大'), { status: 413 });
    chunks.push(c);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) throw Object.assign(new Error('请求体为空'), { status: 400, parseError: true });
  try {
    return JSON.parse(raw);
  } catch {
    throw Object.assign(new Error('Parse error'), { status: 400, parseError: true });
  }
}

function isTrustedLocalRequest(req) {
  const port = req.socket.localPort;
  const hosts = ['127.0.0.1', 'localhost'].flatMap(host => port === 80 ? [host, `${host}:80`] : [`${host}:${port}`]);
  if (!hosts.includes(req.headers.host)) return false;
  const origin = req.headers.origin;
  if (origin) {
    const trustedOrigins = hosts.map(host => 'http://' + host);
    if (!trustedOrigins.includes(origin)) return false;
    if (req.method === 'POST' && !req.headers['content-type']?.startsWith('application/json')) return false;
  }
  return true;
}

const mcpHandler = createMcpHandler({
  mode: 'online',
  dataDir: DATA_DIR,
  onNoticesUpdated: () => broadcast('notices', {}),
  pushToPhone: async ({ title, body = '', noticeId = null } = {}) => pushSnapshotToPhone({
    push: { kind: 'custom', trigger: 'mcp', title, body, noticeId },
    immediate: true,
  }),
  sendDigest,
  triggerOrganize: triggerOrganizeFromMcp,
  getRelayStatus: () => relayStatus(),
});

function sendWechatReadError(res, error, { setup = false } = {}) {
  if (error.needsFullDiskAccess || error.code === 'MACOS_FDA_REQUIRED') {
    return send(res, 400, {
      ok: false,
      error: error.message,
      code: 'MACOS_FDA_REQUIRED',
      needsFullDiskAccess: true,
      wechat: wechatDiagnostics(),
    });
  }
  if (!setup) return send(res, 400, { ok: false, error: error.message });
  return send(res, 400, {
    ok: false,
    error: `读取微信聊天记录失败：${String(error.message || error).slice(0, 180)}`,
    wechat: wechatDiagnostics(),
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const p = url.pathname;

  try {
    // Settings can configure a login item. Accept browser requests to these APIs only from this origin.
    if (
      p === '/mcp'
      || p === '/api/mcp/info'
      || p === '/api/runtime'
      || p === '/api/run'
      || p.startsWith('/api/wecom/')
      || p.startsWith('/api/bridge/')
      || p === '/api/state'
      || p === '/api/agenda'
      || p === '/api/notice'
      || p.startsWith('/api/notice/')
      || p === '/api/archive/clear'
      || p === '/api/manual/add'
      || p === '/api/setup/diagnostics'
      || p === '/api/settings'
      || p.startsWith('/api/desktop/')
      || p.startsWith('/api/notifications/')
      || p.startsWith('/api/update/')
      || p === '/api/scheduler/wake'
    ) {
      if (!isTrustedLocalRequest(req)) {
        return send(res, 403, { ok: false, error: '请从轻松日程中操作' });
      }
    }
    if (p === '/mcp') {
      if (req.method !== 'POST') {
        res.writeHead(405, { Allow: 'POST', 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: 'Method Not Allowed' }));
        return;
      }
      let payload;
      try {
        payload = await readJsonStrict(req);
      } catch (err) {
        if (err.status === 413) return send(res, 413, { jsonrpc: '2.0', id: null, error: { code: -32600, message: err.message } });
        return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      }
      const rpcResponse = await mcpHandler.handlePayload(payload);
      if (rpcResponse === null || rpcResponse === undefined) {
        res.writeHead(202, { 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      return send(res, 200, rpcResponse);
    }
    if (p === '/api/mcp/info' && req.method === 'GET') {
      return send(res, 200, buildMcpInfo({ rootDir: __dirname, dataDir: DATA_DIR, port: req.socket.localPort }));
    }
    if (p === '/api/runtime' && req.method === 'GET') {
      store.reloadSettings();
      return send(res, 200, {
        ok: true,
        app: 'qingsong-rili',
        version: runningVersion,
        dataDir: DATA_DIR,
        port: req.socket.localPort,
        bridge: {
          enabled: Boolean(store.settings.bridgeEnabled),
          relayEnabled: Boolean(store.settings.bridgeRelayEnabled),
          relayStatus: relayStatus(),
        },
      });
    }
    if (p === '/api/desktop/stream' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      streams.add(res);
      res.write(
        frame('hello', { ok: true })
        + frame('prefs', prefs())
        + frame('status', { relayStatus: relayStatus(), running: state.running, scheduler: schedulerStatus() })
        + frame('update', buildUpdateStatus()),
      );
      const heartbeat = setInterval(() => {
        try { res.write(': heartbeat\n\n'); } catch { streams.delete(res); clearInterval(heartbeat); }
      }, 15_000);
      res.on('close', () => { streams.delete(res); clearInterval(heartbeat); });
      return;
    }
    if (p === '/api/desktop/prefs' && req.method === 'GET') return send(res, 200, prefs());
    if (p === '/api/desktop/hello' && req.method === 'POST') {
      const wasConnected = desktopStatus().connected;
      const body = await readBody(req);
      for (const key of ['isPackaged', 'autoLaunchSupported', 'traySupported', 'notificationSupported', 'launchedSilently',
        'autoLaunchApplied', 'windowVisible', 'windowFocused']) {
        if (typeof body[key] === 'boolean') desktop[key] = body[key];
      }
      for (const key of ['platform', 'autoLaunchError', 'lastNotifyError']) {
        if (typeof body[key] === 'string' || body[key] === null) desktop[key] = body[key]?.slice(0, 500) || null;
      }
      desktopLastSeen = Date.now();
      if (!wasConnected) broadcastUpdateStatus();
      return send(res, 200, { ok: true, desktop: desktopStatus() });
    }
    if (p === '/api/scheduler/wake' && req.method === 'POST') {
      wakeAt = Date.now();
      reconnectAndPoll();
      tick();
      return send(res, 200, { ok: true, scheduler: schedulerStatus() });
    }
    if (p === '/api/notifications/pending' && req.method === 'GET') {
      const after = Number(url.searchParams.get('after')) || 0;
      return send(res, 200, { notifications: store.reminders.queue.filter(n => n.seq > after && n.expiresAt > Date.now()) });
    }
    if (p === '/api/notifications/ack' && req.method === 'POST') {
      const body = await readBody(req);
      const ids = new Set(Array.isArray(body.ids) ? body.ids : [body.id]);
      const length = store.reminders.queue.length;
      store.reminders.queue = store.reminders.queue.filter(n => !ids.has(n.id));
      if (length !== store.reminders.queue.length) store.saveReminders();
      return send(res, 200, { ok: true });
    }
    if (p === '/api/notifications/test' && req.method === 'POST') {
      const note = { title: '轻松日程 · 测试提醒', body: '桌面提醒已接通，点击可打开轻松日程。', payload: { kind: 'notices', tab: 'notices' } };
      const connected = desktopStatus().connected;
      return send(res, 200, { ok: true, deliveredTo: connected ? 'desktop' : 'browser', notification: connected ? queueNotification(note) : note,
        hint: connected ? '测试提醒已发送到桌面。' : '可允许浏览器通知来接收测试提醒。' });
    }
    if (p === '/api/state' && req.method === 'GET') {
      store.reloadAll();
      return send(res, 200, {
        dataDir: DATA_DIR,
        settings: store.settings,
        bridge: { enabled: store.settings.bridgeEnabled, relayStatus: relayStatus(), relayEnabled: store.settings.bridgeRelayEnabled },
        scheduler: schedulerStatus(),
        desktop: desktopStatus(),
        notices: store.notices,
        runs: store.runs.slice(0, 20),
        state: {
          running: state.running,
          phase: state.phase,
          lastRunAt: state.lastRunAt,
          lastResult: state.lastResult,
          error: state.error,
          startedAt: state.startedAt,
        },
        fun: {
          items: store.funItems,
          running: state.funRunning,
          phase: state.funPhase,
          error: state.funError,
          lastRunAt: store.settings.funLastRunAt || null,
          lastResult: state.funLastResult,
        },
        env: (() => {
          const b = backendStatus(store.settings);
          return {
            wechatReady: wechatReady(),
            aiAvailable: b.ready,
            aiEnabled: true,
            strengthParams: Object.fromEntries(['concise', 'standard', 'detailed', 'thorough'].map(key => {
              const { maxTokens, maxItems, minLimitPerGroup } = getExtractStrengthProfile(key);
              return [key, { maxTokens, maxItems, minLimitPerGroup }];
            })),
            ocrAvailable: false,
            engine: b.backend,
            backend: b.backend,
            provider: b.provider,
            providerName: b.providerName,
            providerFullName: b.providerFullName,
            ready: b.ready,
            needsOnboarding: b.needsOnboarding,
            providers: b.providers,
            workbuddyCli: b.workbuddyCli,
            apiConfigured: b.apiConfigured,
            deepseekConfigured: b.deepseekConfigured,
            platform: b.platform,
            version: runningVersion,
          };
        })(),
      });
    }

    if (p === '/api/update/status' && req.method === 'GET') {
      store.reloadSettings();
      return send(res, 200, { ok: true, ...buildUpdateStatus() });
    }

    if (p === '/api/update/prepare' && req.method === 'POST') {
      const { tag, mirror, silent } = await readBody(req);
      try {
        let targetTag = typeof tag === 'string' && tag.trim() ? tag.trim() : null;
        if (!targetTag) {
          const info = await updater.check();
          if (info.restartRequired) {
            return send(res, 200, { ok: true, ...buildUpdateStatus() });
          }
          if (!info.hasUpdate || !info.tag) {
            return send(res, 200, { ok: true, hasUpdate: false, ...buildUpdateStatus() });
          }
          targetTag = info.tag;
        }
        await updater.prepare(targetTag, { mirror, silent: Boolean(silent) });
        const snap = buildUpdateStatus();
        broadcastUpdateStatus(snap);
        return send(res, 200, { ok: true, ...snap });
      } catch (e) {
        const snap = buildUpdateStatus();
        broadcastUpdateStatus(snap);
        return send(res, 409, { ok: false, error: e.message, ...snap });
      }
    }

    if (p === '/api/update/apply' && req.method === 'POST') {
      if (state.running || state.funRunning) {
        return send(res, 409, { ok: false, error: '请等待当前整理结束后再更新' });
      }
      const body = await readBody(req);
      const { tag, mirror } = body;
      const wantRestart = body.restart !== false;
      try {
        const result = await updater.apply(tag, { mirror });
        const canRestart = wantRestart && desktopStatus().connected;
        if (canRestart) restartRequestedAt = Date.now();
        broadcastUpdateStatus();
        if (canRestart) {
          setTimeout(() => {
            broadcast('restart', { reason: 'update', version: result.latest });
          }, 300);
        }
        return send(res, 200, {
          ok: true,
          ...result,
          restartRequired: true,
          restarting: Boolean(canRestart),
        });
      } catch (e) {
        broadcastUpdateStatus();
        return send(res, 409, { ok: false, error: e.message, ...buildUpdateStatus() });
      }
    }

    if (p === '/api/update/check' && req.method === 'POST') {
      try {
        const result = await updater.check();
        const st = buildUpdateStatus();
        return send(res, 200, {
          ok: true,
          ...result,
          prepared: Boolean(result.tag && st.state === 'ready' && st.tag === result.tag),
          restartSupported: st.restartSupported,
          updateState: st.state,
        });
      } catch (e) {
        return send(res, 502, { ok: false, error: `检查更新失败：${e.message}` });
      }
    }

    if (p === '/api/update/install' && req.method === 'POST') {
      const origin = req.headers.origin;
      const port = req.socket.localPort;
      if (![`http://127.0.0.1:${port}`, `http://localhost:${port}`].includes(origin)
        || req.headers['content-type']?.split(';')[0] !== 'application/json') {
        return send(res, 403, { ok: false, error: '请从轻松日程中安装更新' });
      }
      if (state.running || state.funRunning) {
        return send(res, 409, { ok: false, error: '请等待当前整理结束后再安装' });
      }
      const { tag, mirror } = await readBody(req);
      try {
        return send(res, 200, { ok: true, ...await updater.install(tag, { mirror }) });
      } catch (e) {
        return send(res, 409, { ok: false, error: e.message });
      }
    }

    if (p === '/api/wecom/list' && req.method === 'POST') {
      let chats=[], hint='';
      try { chats=await suggestions(); }
      catch { hint='未能读取本机企微名称索引，可手动添加。'; }
      store.reloadSettings();
      const s=store.settings;
      const {byId}=await wecom.liveSnapshot(s);
      const status=[...byId].map(([wxid,item])=>({wxid,error:item.windowError,service:item.service,minimized:item.minimized,
        count:item.messages.filter(m=>m._ts*1000>=Date.now()-s.lookbackHours*3600000).length}));
      return send(res,200,{ok:true,chats,hint,checkedAt:Date.now(),status});
    }
    if (p === '/api/wecom/paste' && req.method === 'POST') {
      const {wxid,text}=await readBody(req);
      store.reloadSettings();
      try { return send(res,200,{ok:true,added:wecom.paste(store.settings,wxid,text)}); }
      catch(e) { return send(res,400,{ok:false,error:e.message}); }
    }
    if (p === '/api/settings' && req.method === 'POST') {
      const body = await readBody(req);
      store.reloadSettings();
      const s = store.settings;
      if(Array.isArray(body.groups)) {
        for(const g of body.groups) if(isWecom(g?.wxid)) {
          const t=target(g.wxid);
          g.name='[企微·'+(t.chat_type==='group'?'会话':'联系人')+'] '+t.chat_name;
        }
      }
      if (Object.hasOwn(body, 'cardStyle')) {
        if (!['white', 'category'].includes(body.cardStyle)) return send(res, 400, { ok: false, error: '无效的卡片配色' });
        s.cardStyle = body.cardStyle;
      }
      const prev = structuredClone(s);
      for (const key of ['autoLaunch', 'silentLaunch', 'closeToTray', 'notifyOnNewNotices', 'notifyOnOrganizeError', 'notifyBeforeDeadline', 'autoBackgroundUpdate']) {
        if (typeof body[key] === 'boolean') s[key] = body[key];
      }
      if (prev.autoLaunch !== s.autoLaunch || (s.autoLaunch && prev.silentLaunch !== s.silentLaunch)) s.autoLaunchRevision = Date.now();
      if (Array.isArray(body.deadlineReminderMinutes)) s.deadlineReminderMinutes = normalizeReminderMinutes(body.deadlineReminderMinutes);
      if (Object.hasOwn(body, 'extractStrength')) s.extractStrength = normalizeExtractStrength(body.extractStrength);
      if (Object.hasOwn(body, 'themeColor')) s.themeColor = normalizeThemeColor(body.themeColor);
      if (Array.isArray(body.times)) {
        s.times = normalizeScheduleTimes(body.times);
      }
      if (Object.hasOwn(body, 'days')) s.days = normalizeScheduleDays(body.days);
      if (Array.isArray(body.groups)) {
        s.groups = body.groups.filter((g) => g && g.wxid)
          .map((g) => ({ wxid: String(g.wxid), name: String(g.name || g.display || g.wxid) }));
      }
      if (body.lookbackHours) s.lookbackHours = Math.min(8760, Math.max(1, Number(body.lookbackHours) || 24));
      if (Array.isArray(body.funGroups)) {
        s.funGroups = body.funGroups.filter((g) => g && g.wxid)
          .map((g) => ({ wxid: String(g.wxid), name: String(g.name || g.display || g.wxid) }));
      }
      if (typeof body.ocrImages === 'boolean') s.ocrImages = body.ocrImages;
      if (typeof body.organizeBackend === 'string') {
        s.organizeBackend = ['auto', 'workbuddy', 'openai', 'deepseek', 'queue', 'none'].includes(body.organizeBackend)
          ? body.organizeBackend : 'deepseek';
      }
      if (typeof body.aiProvider === 'string' && isValidProviderId(body.aiProvider)) {
        const pid = body.aiProvider.trim().toLowerCase();
        s.aiProvider = pid;
        s.organizeBackend = pid === 'workbuddy' ? 'workbuddy' : (pid === 'deepseek' ? 'deepseek' : 'openai');
      }
      if (typeof body.onboardingDone === 'boolean') s.onboardingDone = body.onboardingDone;
      if (typeof body.apiBaseUrl === 'string') s.apiBaseUrl = body.apiBaseUrl.trim().slice(0, 300);
      if (typeof body.apiKey === 'string') s.apiKey = body.apiKey.trim().slice(0, 300);
      if (typeof body.apiModel === 'string') s.apiModel = body.apiModel.trim().slice(0, 120);
      // 兼容旧字段
      if (typeof body.deepseekApiKey === 'string') s.apiKey = body.deepseekApiKey.trim().slice(0, 300);
      if (typeof body.deepseekModel === 'string') s.apiModel = body.deepseekModel.trim().slice(0, 120);
      if (typeof body.deepseekBaseUrl === 'string') s.apiBaseUrl = body.deepseekBaseUrl.trim().slice(0, 300);
      // 同步保存到按渠道商隔离的 profile，切换渠道商时保留各家 Key 与模型名
      if (!s.providerProfiles || typeof s.providerProfiles !== 'object') s.providerProfiles = {};
      const activePid = activeProviderId(s);
      const touchedProviderConfig =
        typeof body.aiProvider === 'string' ||
        typeof body.apiKey === 'string' ||
        typeof body.deepseekApiKey === 'string' ||
        typeof body.apiBaseUrl === 'string' ||
        typeof body.apiModel === 'string';
      if (touchedProviderConfig && activePid !== 'workbuddy') {
        const pMeta = getProvider(activePid);
        const prevProfile = s.providerProfiles[activePid] || {};
        s.providerProfiles[activePid] = {
          apiKey: typeof body.apiKey === 'string' || typeof body.deepseekApiKey === 'string'
            ? (s.apiKey || '')
            : (prevProfile.apiKey || s.apiKey || ''),
          baseUrl: s.apiBaseUrl || prevProfile.baseUrl || pMeta.baseUrl || '',
          model: s.apiModel || prevProfile.model || pMeta.defaultModel || '',
        };
      }
      if (typeof body.termStart === 'string' || body.termStart === null) {
        s.termStart = body.termStart && /^\d{4}-\d{2}-\d{2}$/.test(body.termStart) ? body.termStart : null;
      }
      if (typeof body.updateMirror === 'string') {
        s.updateMirror = normalizeMirrorPrefix(body.updateMirror.slice(0, 200));
      }
      const nowMs = Date.now();
      const seeded = seedElapsedSlotsForAddedTimes({ prevTimes: prev.times, prevDays: prev.days, nextTimes: s.times,
        nextDays: s.days, nowMs, existingSlots: s.lastRunSlots });
      s.lastRunSlots = seeded;
      if (body.groups || body.lookbackHours) wecom.syncSettings(s);
      if (body.groups) persisted.pendingSources = pendingGroups(s.groups, persisted.pendingSources).map(g=>g.wxid);
      store.saveSettings();
      if (persisted.pendingRetry && ['groups', 'aiProvider', 'organizeBackend', 'apiKey', 'apiModel', 'apiBaseUrl', 'providerProfiles']
        .some(k => JSON.stringify(s[k]) !== JSON.stringify(prev[k]))) {
        persisted.pendingRetry.lastError = null;
        persisted.pendingRetry.nextRetryAt = nowMs;
      }
      saveCoverage(seeded, nowMs);
      broadcast('prefs', prefs());
      if (prev.autoBackgroundUpdate !== s.autoBackgroundUpdate) {
        broadcastUpdateStatus();
        if (s.autoBackgroundUpdate && process.env.QS_DISABLE_AUTO_UPDATE !== '1') {
          setTimeout(() => { void runBackgroundUpdateCheck(); }, 1000).unref?.();
        }
      }
      scheduleTick(0);
      return send(res, 200, { ok: true, settings: s, env: backendStatus(s) });
    }

    if (p === '/api/ai/test' && req.method === 'POST') {
      const origin = req.headers.origin;
      const port = req.socket.localPort;
      if (origin && ![`http://127.0.0.1:${port}`, `http://localhost:${port}`].includes(origin)) {
        return send(res, 403, { ok: false, error: '请从轻松日程页面测试连接' });
      }
      const body = await readBody(req);
      const pid = isValidProviderId(body.aiProvider) ? body.aiProvider.toLowerCase() : activeProviderId(store.settings);
      const pMeta = getProvider(pid);
      const testSettings = {
        ...store.settings,
        aiProvider: pid,
        organizeBackend: pid === 'workbuddy' ? 'workbuddy' : (pid === 'deepseek' ? 'deepseek' : 'openai'),
        apiBaseUrl: typeof body.apiBaseUrl === 'string' ? body.apiBaseUrl.trim() : (pMeta.baseUrl || store.settings.apiBaseUrl),
        apiKey: typeof body.apiKey === 'string' ? body.apiKey.trim() : store.settings.apiKey,
        apiModel: typeof body.apiModel === 'string' ? body.apiModel.trim() : (pMeta.defaultModel || store.settings.apiModel),
        providerProfiles: {
          ...(store.settings.providerProfiles || {}),
          ...(pid !== 'workbuddy' ? {
            [pid]: {
              apiKey: typeof body.apiKey === 'string' ? body.apiKey.trim() : (store.settings.providerProfiles?.[pid]?.apiKey || store.settings.apiKey || ''),
              baseUrl: typeof body.apiBaseUrl === 'string' ? body.apiBaseUrl.trim() : (store.settings.providerProfiles?.[pid]?.baseUrl || pMeta.baseUrl || ''),
              model: typeof body.apiModel === 'string' ? body.apiModel.trim() : (store.settings.providerProfiles?.[pid]?.model || pMeta.defaultModel || ''),
            },
          } : {}),
        },
      };
      try {
        const result = await checkBackend(testSettings);
        return send(res, 200, { ok: true, ...result });
      } catch (e) {
        return send(res, 400, { ok: false, error: e.message });
      }
    }

    if (p === '/api/ai/workbuddy-login' && req.method === 'POST') {
      const origin = req.headers.origin;
      const port = req.socket.localPort;
      if (![`http://127.0.0.1:${port}`, `http://localhost:${port}`].includes(origin)) {
        return send(res, 403, { ok: false, error: '请从轻松日程页面启动登录' });
      }
      const cli = workbuddyCli();
      if (!cli) {
        return send(res, 400, { ok: false, error: '本机未检测到 WorkBuddy 命令行，可先安装 WorkBuddy 或直接填写 DeepSeek API Key' });
      }
      try {
        const env = cleanLaunchEnv();
        if (process.platform === 'darwin') {
          const cmd = path.join(__dirname, 'workbuddy-login.command');
          if (fs.existsSync(cmd)) {
            spawn('open', [cmd], { detached: true, stdio: 'ignore', env }).unref();
          } else {
            spawn('open', ['-a', 'Terminal', cli], { detached: true, stdio: 'ignore', env }).unref();
          }
        } else if (process.platform === 'win32') {
          if (isWindowsNodeScript(cli)) {
            // 无后缀 Node 脚本在 Windows 需经 node 启动，避免系统弹出「选择打开方式」
            const nodeCmd = /node(\.exe)?$/i.test(path.basename(process.execPath)) ? process.execPath : 'node';
            spawn('cmd.exe', ['/c', 'start', 'WorkBuddy 登录', 'cmd.exe', '/k', nodeCmd, cli, '--port', '0'], {
              detached: true,
              stdio: 'ignore',
              env,
              windowsHide: false,
            }).unref();
          } else {
            spawn('cmd.exe', ['/c', 'start', 'WorkBuddy 登录', 'cmd.exe', '/k', cli, '--port', '0'], {
              detached: true,
              stdio: 'ignore',
              env,
              windowsHide: false,
            }).unref();
          }
        } else {
          return send(res, 200, { ok: true, manual: true, message: `请在终端运行 ${cli} --port 0 并输入 /login 完成授权` });
        }
        return send(res, 200, { ok: true, message: '已打开登录终端，输入 /login 回车并在浏览器完成授权后，回来点击「测试连接」即可' });
      } catch (e) {
        return send(res, 500, { ok: false, error: `启动登录窗口失败：${e.message}` });
      }
    }

    if (p === '/api/setup/diagnostics' && req.method === 'GET') {
      store.reloadSettings();
      const wx = wechatDiagnostics();
      const ai = backendStatus(store.settings);
      const groupsCount = (store.settings.groups || []).length;
      const funGroupsCount = (store.settings.funGroups || []).length;
      return send(res, 200, {
        ok: true,
        projectDir: __dirname,
        wechat: wx,
        ai,
        agents: detectLocalAgents().map(({ id, name, desc, installed }) => ({ id, name, desc, installed })),
        groups: {
          noticeCount: groupsCount,
          funCount: funGroupsCount,
          ready: groupsCount > 0 || funGroupsCount > 0,
        },
        bridge: bridgeInfo(),
      });
    }

    if (p === '/api/setup/open-agent' && req.method === 'POST') {
      const origin = req.headers.origin;
      const port = req.socket.localPort;
      if (![`http://127.0.0.1:${port}`, `http://localhost:${port}`].includes(origin)) {
        return send(res, 403, { ok: false, error: '请从轻松日程页面唤起助手' });
      }
      const { agentId } = await readBody(req);
      const agent = detectLocalAgents().find((a) => a.id === String(agentId || '').toLowerCase());
      if (!agent) return send(res, 404, { ok: false, error: '未知的助手应用' });
      if (!agent.installed || !agent.appPath) {
        return send(res, 400, { ok: false, error: `本机未检测到 ${agent.name}，已将配置指令复制到剪贴板，可手动粘贴到任意 AI 助手` });
      }
      try {
        launchLocalAgent(agent);
        return send(res, 200, { ok: true, name: agent.name });
      } catch (e) {
        return send(res, 500, { ok: false, error: `打开 ${agent.name} 失败：${e.message}` });
      }
    }

    if (p === '/api/system/open-fda' && req.method === 'POST') {
      const origin = req.headers.origin;
      const port = req.socket.localPort;
      if (![`http://127.0.0.1:${port}`, `http://localhost:${port}`].includes(origin)) {
        return send(res, 403, { ok: false, error: '请从轻松日程页面打开权限设置' });
      }
      if (process.platform !== 'darwin') {
        return send(res, 400, { ok: false, error: '完全磁盘访问权限设置仅适用于 macOS' });
      }

      const revealApp = (await readBody(req))?.revealApp === true;
      let appPath;
      if (revealApp) {
        appPath = ['/Applications/轻松日程.app', path.join(__dirname, 'dist', '轻松日程.app')]
          .find((candidate) => fs.existsSync(candidate));
        if (!appPath) return send(res, 404, { ok: false, error: '未找到轻松日程.app' });
      }

      const args = revealApp
        ? ['-R', appPath]
        : ['x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles'];
      try {
        const child = spawn('open', args, { detached: true, stdio: 'ignore' });
        await once(child, 'spawn');
        child.unref();
        return send(res, 200, revealApp ? { ok: true, revealed: appPath } : { ok: true });
      } catch (e) {
        const action = revealApp ? '定位轻松日程.app' : '打开完全磁盘访问权限设置';
        return send(res, 500, { ok: false, error: `${action}失败：${e.message}` });
      }
    }

    if (p === '/api/setup/test-wechat' && req.method === 'POST') {
      try {
        if (!wechatReady()) {
          const wx = wechatDiagnostics();
          if (wx.checks.diskAccess) {
            return send(res, 400, {
              ok: false,
              error: '未找到微信读取环境（.venv 或 query.py 缺失），请按下方对应系统教程完成安装后重试',
              wechat: wx,
            });
          }
        }
        if (process.platform === 'win32') {
          await syncWechatWindows({ coreOnly: true }).catch(() => {});
        }
        const chats = await listChats();
        const groupCount = chats.filter((c) => c.isGroup).length;
        const friendCount = chats.filter((c) => c.isFriend).length;
        return send(res, 200, {
          ok: true,
          total: chats.length,
          groupCount,
          friendCount,
          chats,
          wechat: wechatDiagnostics(),
        });
      } catch (e) {
        return sendWechatReadError(res, e, { setup: true });
      }
    }

    if (p === '/api/groups' && req.method === 'POST') {
      try {
        if (process.platform === 'win32') {
          await syncWechatWindows({ coreOnly: true }).catch(() => {});
        }
        const chats = await listChats();
        return send(res, 200, { chats });
      } catch (e) {
        return sendWechatReadError(res, e);
      }
    }

    if (p === '/api/fun/run' && req.method === 'POST') {
      store.reloadSettings();
      if (state.funRunning) return send(res, 409, { ok: false, error: '正在整理娱乐群，请稍候' });
      const b = backendStatus(store.settings);
      if (!b.ready) {
        return send(res, 400, { ok: false, needsSetup: true, error: `请先配置 ${b.providerName} 的 API Key 或选择账号登录` });
      }
      runFun();
      return send(res, 200, { ok: true, providerName: b.providerName });
    }

    if (p === '/api/run' && req.method === 'POST') {
      const body = await readBody(req);
      const wecomOnly = body?.scope === 'wecom';
      store.reloadSettings();
      if(wecomOnly && !store.settings.groups?.some(g=>isWecom(g.wxid))) return send(res,400,{ok:false,error:'请先在设置中勾选企微会话'});
      if (state.running) return send(res, 409, { ok: false, error: '正在整理中，请稍候' });
      const b = backendStatus(store.settings);
      if (!b.ready) {
        return send(res, 400, { ok: false, needsSetup: true, error: `请先配置 ${b.providerName} 的 API Key 或选择账号登录` });
      }
      state.error = null;
      runOrganize({ trigger: 'manual', wecomOnly, strength: body?.extractStrength });     // 后台跑，前端轮询状态
      return send(res, 200, { ok: true, providerName: b.providerName });
    }

    if (p === '/api/agenda' && req.method === 'POST') {
      const body = await readBody(req);
      const { results, errors } = createAgendaNotices([body], {
        group: '手动添加',
        runId: 'manual-agenda',
      });
      if (errors.length) return send(res, 400, { ok: false, error: errors[0].error });
      return send(res, 200, { ok: true, id: results[0].id });
    }

    // 手动添加：粘贴的文本当场交给 WorkBuddy 整理成待办，不排队、不用本地规则兜底
    if (p === '/api/manual/add' && req.method === 'POST') {
      const body = await readBody(req);
      const text = String(body.text || '').trim();
      if (!text) return send(res, 400, { ok: false, error: '先粘贴一段内容' });
      if (text.length > 20000) return send(res, 400, { ok: false, error: '内容太长（上限 2 万字）' });
      const source = String(body.source || '').trim().slice(0, 80) || '手动添加';
      const now = new Date();
      store.reloadSettings();
      const settings = store.settings;
      const extractStrength = settings.extractStrength;
      const { titleSimThreshold } = getExtractStrengthProfile(extractStrength);
      try {
        const items = await organizeWithModel({
          chatText: `[${now.toLocaleString('zh-CN')}] ${text}`,
          hours: 0,
          termStart: settings.termStart,
          now, todo: true, settings, extractStrength,
        });
        const todos = items.map((x) => ({ ...x, status: 'todo', group: x.group || source }));
        if (!todos.length) {
          return send(res, 200, { ok: true, added: 0, updated: 0, items: 0, note: '这段内容里没有要做的具体事项' });
        }
        const runId = 'paste-' + cryptoId();
        const { added, updated } = store.upsertNotices(todos, { runId, titleSimThreshold });
        broadcast('notices', {});
        const b = backendStatus(settings);
        finishRun({
          runId, trigger: 'paste', type: 'manual', extractStrength,
          totalMsgs: 1, items: todos.length, added, updated,
          engine: b.provider, groups: 1, durationMs: 0,
        });
        return send(res, 200, { ok: true, added, updated, items: todos.length });
      } catch (e) {
        state.error = e.message;
        return send(res, 503, { ok: false, error: e.message });
      }
    }

    // 旧队列接口保留做排查用，主流程已不再往里写请求
    if (p === '/api/organize/queue' && req.method === 'GET') {
      return send(res, 200, { pending: pending(), recent: recent(20) });
    }
    if (p === '/api/organize/complete' && req.method === 'POST') {
      const body = await readBody(req);
      const job = complete(body.id, body.result || {});
      if (!job) return send(res, 404, { ok: false, error: '找不到这个整理请求' });
      return send(res, 200, { ok: true, job });
    }

    if (p === '/api/notice/update' && req.method === 'POST') {
      const result = applyNoticeUpdate(await readBody(req));
      return send(res, result.ok ? 200 : result.notFound ? 404 : 400, result);
    }

    if (p === '/api/notice' && req.method === 'POST') {
      const body = await readBody(req);
      store.reloadNotices();
      let n = store.findNotice(body.id);
      if (!n) return send(res, 404, { ok: false, error: '找不到这条通知' });
      if (['new', 'todo', 'done', 'skip'].includes(body.status)) {
        n = applyStatus(body.id, body.status, true);
      }
      if (typeof body.deadline === 'string' || body.deadline === null) {
        if (body.deadline !== undefined) n.deadline = body.deadline || null;
      }
      n.updatedAt = Date.now();
      store.saveNotices();
      broadcast('notices', {});
      return send(res, 200, { ok: true, notice: n });
    }

    if (p === '/api/fun/delete' && req.method === 'POST') {
      const body = await readBody(req);
      store.reloadFun();
      store.funItems = store.funItems.filter((n) => n.id !== body.id);
      store.saveFun();
      return send(res, 200, { ok: true });
    }

    if (p === '/api/notice/restore' && req.method === 'POST') {
      const body = await readBody(req);
      store.reloadNotices();
      const n = store.findNotice(body.id);
      if (!n) return send(res, 404, { ok: false, error: '找不到这条通知' });
      n.status = n.prevStatus && n.prevStatus !== 'done' && n.prevStatus !== 'skip' ? n.prevStatus : 'new';
      delete n.archivedAt;
      delete n.prevStatus;
      n.updatedAt = Date.now();
      store.saveNotices();
      broadcast('notices', {});
      return send(res, 200, { ok: true, notice: n });
    }

    if (p === '/api/notice/delete' && req.method === 'POST') {
      const body = await readBody(req);
      const result = applyNoticeDelete(String(body?.id || ''));
      if (!result.deleted) return send(res, 404, { ok: false, notFound: true, error: '找不到这条通知' });
      return send(res, 200, result);
    }

    // 一键清空归档：只删已忽略 / 已完成的卡片，活跃与待办一律保留
    if (p === '/api/archive/clear' && req.method === 'POST') {
      const removedNotices = removeArchived(n => n.status === 'done' || n.status === 'skip' || n.archivedAt);
      const removed = removedNotices.length;
      if (!removed) return send(res, 200, { ok: true, removed, remaining: store.notices.length });
      // 记下被删的标题，后续自动整理不再把它们加回来
      try {
        const file = path.join(DATA_DIR, 'dismissed.json');
        let list = [];
        try { list = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
        list = [...new Set([...list, ...removedNotices.map((n) => String(n.title))])].slice(-500);
        fs.writeFileSync(file + '.tmp', JSON.stringify(list, null, 2));
        fs.renameSync(file + '.tmp', file);
      } catch {}
      return send(res, 200, { ok: true, removed, remaining: store.notices.length });
    }

    // iBetter 连接（只在本机 127.0.0.1 页面服务上可调，用于 bridge.html 配对页）
    if (p === '/api/bridge/info' && req.method === 'GET') {
      return send(res, 200, { ok: true, ...bridgeInfo(), themeColor: store.settings.themeColor });
    }
    if (p === '/api/bridge/import-pairing' && req.method === 'POST') {
      try {
        const body = await readJsonStrict(req, 8192);
        const info = await importPairingUri(body?.uri);
        scheduleTick(0);
        return send(res, 200, { ok: true, ...info });
      } catch (error) { return send(res, error.status || 400, { ok: false, error: error.message }); }
    }
    if (p === '/api/bridge/settings' && req.method === 'POST') {
      try {
        const info = await configureBridge(await readBody(req));
        scheduleTick(0);
        return send(res, 200, { ok: true, ...info });
      } catch (error) { return send(res, 400, { ok: false, error: error.message }); }
    }
    if (p === '/api/bridge/reset-secret' && req.method === 'POST') {
      return send(res, 200, { ok: true, ...resetSecret() });
    }
    if (p === '/api/bridge/push-test' && req.method === 'POST') {
      return send(res, 200, await pushSnapshotToPhone({ push: { kind: 'test', trigger: 'test',
        title: '轻松日程 · 测试推送', body: '跨网加密通道已接通' } }));
    }
    if (p === '/api/bridge/push-custom' && req.method === 'POST') {
      const body = await readBody(req);
      const title = typeof body?.title === 'string' ? body.title.trim() : '';
      if (!title) return send(res, 400, { ok: false, error: '推送标题不能为空' });
      if (title.length > 60) return send(res, 400, { ok: false, error: '推送标题不能超过 60 字' });
      const msgBody = body?.body == null ? '' : String(body.body).trim();
      if (msgBody.length > 120) return send(res, 400, { ok: false, error: '推送正文不能超过 120 字' });
      const noticeId = body?.noticeId ? String(body.noticeId).trim() : null;
      return send(res, 200, await pushSnapshotToPhone({
        push: { kind: 'custom', trigger: 'mcp', title, body: msgBody, noticeId },
        immediate: true,
      }));
    }
    if (p === '/api/bridge/digest-now' && req.method === 'POST') {
      return send(res, 200, await sendDigest());
    }
    if (p === '/api/bridge/enable' && req.method === 'POST') {
      const body = await readBody(req);
      return send(res, 200, { ok: true, ...(await setBridgeEnabled(Boolean(body.enabled))) });
    }
    if (p === '/api/bridge/reset' && req.method === 'POST') {
      resetToken();
      return send(res, 200, { ok: true, ...bridgeInfo() });
    }

    if (p === '/api/open' && req.method === 'POST') {
      const body = await readBody(req);
      const target = String(body.url || '');
      if (/^https?:\/\//.test(target)) {
        openUrl(target);
        return send(res, 200, { ok: true });
      }
      return send(res, 400, { ok: false });
    }

    let file = p === '/' ? '/index.html' : p;
    const full = path.join(PUBLIC, path.normalize(file).replace(/^(\.\.[/\\])+/, ''));
    if (!full.startsWith(PUBLIC)) return send(res, 403, 'Forbidden', 'text/plain');
    if (!fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      return send(res, 404, 'Not found', 'text/plain');
    }
    const ext = path.extname(full).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    fs.createReadStream(full).pipe(res);
  } catch (e) {
    console.error('[error]', e);
    send(res, 500, { ok: false, error: e.message });
  }
});

function listen(port, attempt = 0) {
  server.once('error', (err) => {
    if (err.code === 'EADDRINUSE' && process.env.QS_SCHEDULE_SERVICE !== '1' && attempt < 20) {
      listen(port + 1, attempt + 1);
    } else {
      console.error('启动失败:', err.message);
      process.exit(1);
    }
  });
  server.listen(port, '127.0.0.1', () => {
    const url = `http://127.0.0.1:${port}`;
    console.log(`\n  轻松日程已启动 → ${url}\n`);
    if (process.env.NO_OPEN !== '1') openUrl(url);
    scheduleTick(0);
    startAutoUpdateLoop();
    initBridge({ onNoticesUpdated: () => broadcast('notices', {}), phoneSchedule, organize: remoteOrganize, onStatus: () => publishStatus(),
      status: () => ({ running: state.running, lastOrganizeAt: state.lastRunAt, nextOrganizeAt: decision().nextRunAt })
    }).catch((e) => console.error('[轻松打卡连接]', e.message));
  });
}

listen(PORT_START);
