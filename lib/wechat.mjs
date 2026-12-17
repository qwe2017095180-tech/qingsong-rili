// 读取微信本地聊天记录（复用 wechat-decrypt 技能的 venv 与 query.py）
import { formatLocalMsgTimestamp } from './deadline-resolver.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getExtractStrengthProfile } from './extract-strength.mjs';

const execFileP = promisify(execFile);
const HOME = os.homedir();
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const IS_WIN = process.platform === 'win32';

// 技能目录优先级：环境变量 > 安装包自带的 vendor/wechat-decrypt > ~/.dsh 技能目录。
// Windows 安装包会把解密技能一起带上，不依赖目标机器已有的 ~/.dsh。
// 注意：vendor 里只有脚本、没有 .venv 时不能选它，否则会误判成「读取环境不存在」，
// 所以要求「脚本 + 解释器」同时存在才算可用。
const VENDOR_SKILL = path.join(ROOT, 'vendor', 'wechat-decrypt');

function pythonOf(dir) {
  return IS_WIN
    ? (fs.existsSync(path.join(dir, 'python-embed', 'python.exe'))
      ? path.join(dir, 'python-embed', 'python.exe') : path.join(dir, '.venv', 'Scripts', 'python.exe'))
    : path.join(dir, '.venv', 'bin', 'python');
}

function skillUsable(dir) {
  return fs.existsSync(pythonOf(dir)) && fs.existsSync(path.join(dir, 'scripts', 'common', 'query.py'));
}

export const SKILL_DIR =
  process.env.WECHAT_DECRYPT_DIR ||
  (skillUsable(VENDOR_SKILL) ? VENDOR_SKILL : path.join(HOME, '.dsh', 'skills', 'wechat-decrypt'));
const PYTHON = pythonOf(SKILL_DIR);
const QUERY = path.join(SKILL_DIR, 'scripts', 'common', 'query.py');
const DECRYPT_ALL_WIN = path.join(SKILL_DIR, 'scripts', 'windows', 'decrypt_all.py');
const LIST_SESSIONS = path.join(ROOT, 'tools', 'list_sessions.py');

function isDirectoryPermissionError(error) {
  return error.code === 'EPERM' || error.code === 'EACCES';
}

export function checkMacWechatAccess({ platform = process.platform, homeDir = HOME, fsImpl = fs } = {}) {
  if (platform !== 'darwin') return { status: 'ok', needsFullDiskAccess: false, path: '' };

  const docsDir = path.join(homeDir, 'Library/Containers/com.tencent.xinWeChat/Data/Documents');
  const xwechatDir = path.join(docsDir, 'xwechat_files');
  const notFound = { status: 'not_found', needsFullDiskAccess: false, path: xwechatDir };
  const permissionDenied = (error) => ({
    status: 'permission_denied', needsFullDiskAccess: true, path: xwechatDir, errorCode: error.code,
  });

  let entries;
  try {
    entries = fsImpl.readdirSync(xwechatDir);
  } catch (error) {
    if (isDirectoryPermissionError(error)) return permissionDenied(error);
    if (error.code === 'ENOENT') {
      // 子路径可能看起来不存在，直接读取父目录以区分路径缺失和权限拦截。
      try {
        fsImpl.readdirSync(docsDir);
      } catch (parentError) {
        if (isDirectoryPermissionError(parentError)) return permissionDenied(parentError);
      }
    } else if (error.code !== 'ENOTDIR') {
      throw error;
    }
    return notFound;
  }

  for (const entry of entries) {
    try {
      if (fsImpl.readdirSync(path.join(xwechatDir, entry)).includes('db_storage')) {
        return { status: 'ok', needsFullDiskAccess: false, path: xwechatDir };
      }
    } catch (error) {
      if (isDirectoryPermissionError(error)) return permissionDenied(error);
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    }
  }
  return notFound;
}

function makeMacFdaError(access) {
  const error = new Error('macOS 隐私权限拦截了微信数据目录读取（Operation not permitted）。请在「系统设置 → 隐私与安全性 → 完全磁盘访问权限」中添加「轻松日程」；如列表里已有旧条目，仅切换开关无效，请先选中后点左下角「−」删除，再点「+」重新添加 /Applications/轻松日程.app，授权后完全退出（Cmd+Q 或右上角托盘退出）并重开。');
  error.code = 'MACOS_FDA_REQUIRED';
  error.needsFullDiskAccess = true;
  error.path = access.path;
  return error;
}

export function wechatReady() {
  return fs.existsSync(PYTHON) && fs.existsSync(QUERY);
}

let winSyncInflight = null;
let winSyncLastAt = 0;
let winSyncLastResult = null;
const WIN_SYNC_COOLDOWN_MS = 8000;

/**
 * Windows 下在读取聊天前自动增量同步明文库：
 * macOS 通过 SQLCipher 实时直读微信加密库，而 Windows 读取的是 decrypted/ 静态副本。
 * 增量模式只解密有变化的 session / contact / message 库，未变动文件直接跳过。
 */
export async function syncWechatWindows({ force = false, coreOnly = true } = {}) {
  if (!IS_WIN) return { skipped: true, reason: 'not-windows' };
  const keyFile = path.join(SKILL_DIR, 'key_windows.txt');
  if (!fs.existsSync(PYTHON) || !fs.existsSync(DECRYPT_ALL_WIN) || !fs.existsSync(keyFile)) {
    return { skipped: true, reason: 'not-configured' };
  }
  if (!force && winSyncLastResult && Date.now() - winSyncLastAt < WIN_SYNC_COOLDOWN_MS) {
    return { ...winSyncLastResult, cached: true };
  }
  if (winSyncInflight) return winSyncInflight;

  const args = [DECRYPT_ALL_WIN, '--incremental', '--json'];
  if (coreOnly) args.push('--core-only');

  winSyncInflight = (async () => {
    try {
      const { stdout } = await execFileP(PYTHON, args, {
        env: queryEnv(),
        cwd: SKILL_DIR,
        maxBuffer: 8 * 1024 * 1024,
        timeout: 180_000,
        windowsHide: true,
      });
      const lines = String(stdout || '').trim().split(/\r?\n/).filter(Boolean);
      const parsed = lines.length ? JSON.parse(lines[lines.length - 1]) : { ok: true };
      winSyncLastAt = Date.now();
      winSyncLastResult = parsed;
      return parsed;
    } catch (e) {
      const detail = String(e.stderr || e.stdout || e.message || e).trim().slice(0, 220);
      throw new Error(`同步本地微信数据库失败：${detail}`);
    } finally {
      winSyncInflight = null;
    }
  })();

  return winSyncInflight;
}

/** 诊断本机微信读取环境，供首次配置向导展示每一步真实状态（绝不返回密钥内容） */
export function wechatDiagnostics() {
  const access = checkMacWechatAccess();
  const hasSkillDir = fs.existsSync(SKILL_DIR);
  const hasPython = fs.existsSync(PYTHON);
  const hasQuery = fs.existsSync(QUERY);
  const keyCandidates = IS_WIN
    ? ['key_windows.txt', 'all_keys.json']
    : ['key.txt', 'all_keys.json', 'per_db_keys.json'];
  const hasKeyFile = keyCandidates.some((name) => fs.existsSync(path.join(SKILL_DIR, name)));
  const hasDecryptedDir = fs.existsSync(path.join(SKILL_DIR, 'decrypted'));
  const hasSqlcipher = !IS_WIN && fs.existsSync(SQLCIPHER);
  const wechatAppExists = IS_WIN
    ? true
    : (fs.existsSync('/Applications/WeChat.app') || fs.existsSync('/Applications/Weixin.app'));

  return {
    platform: process.platform,
    isWindows: IS_WIN,
    skillDir: SKILL_DIR,
    ready: hasPython && hasQuery,
    wechatAccess: access,
    checks: {
      wechatApp: wechatAppExists,
      diskAccess: access.status !== 'permission_denied',
      skillDir: hasSkillDir,
      pythonVenv: hasPython,
      queryScript: hasQuery,
      keyFile: hasKeyFile,
      decryptedDb: IS_WIN ? hasDecryptedDir : (hasKeyFile || hasDecryptedDir),
      sqlcipher: IS_WIN ? true : hasSqlcipher,
    },
  };
}

// macOS：固定走 arm64 的 sqlcipher（见 tools/sqlcipher-arm64.sh），并清掉宿主注入的 PYTHONPATH。
// Windows：config.py 走 sqlite3 后端，直接读 decrypt_all.py 解密出来的明文库，不需要 sqlcipher。
const SQLCIPHER = path.join(ROOT, 'tools', 'sqlcipher-arm64.sh');

export function queryEnv() {
  const env = { ...process.env };
  delete env.PYTHONPATH;
  // Windows 下 Python 用管道输出时按系统 ANSI 代码页（简体中文为 GBK）编码，
  // 群名里只要有一个 emoji 就会 UnicodeEncodeError 崩掉。强制 UTF-8。
  env.PYTHONIOENCODING = 'utf-8';
  env.PYTHONUTF8 = '1';
  if (!IS_WIN && fs.existsSync(SQLCIPHER)) env.WECHAT_SQLCIPHER_PATH = SQLCIPHER;
  return env;
}

// 先执行 Python，只有它真的因权限/目录缺失失败时，才回查 macOS 完全磁盘访问权限。
// 这样自定义或测试用的 WECHAT_DECRYPT_DIR 不会被本机真实微信容器的 TCC 状态误伤。
export async function runWechatPython(args, {
  maxBuffer = 64 * 1024 * 1024,
  timeout = 120_000,
  platform = process.platform,
  execImpl = execFileP,
  accessCheck = checkMacWechatAccess,
} = {}) {
  let stdout;
  try {
    ({ stdout } = await execImpl(PYTHON, args, {
      env: queryEnv(),
      cwd: SKILL_DIR,
      maxBuffer,
      timeout,
      windowsHide: true,
    }));
  } catch (error) {
    const stderr = String(error.stderr || '').trim();
    const message = String(error.message || error).trim();
    const detail = `${stderr}\n${message}`;
    if (platform === 'darwin' &&
        /Operation not permitted|PermissionError|未找到 WeChat 数据目录|FileNotFoundError/i.test(detail)) {
      // Python 已经明确撞上权限/目录问题，此时再诊断 TCC：确认被拦截就抛出可操作的引导错误，
      // 避免 listChats()/readChat() 把冗长的 Python Traceback 透给用户。
      const access = accessCheck();
      if (access.status === 'permission_denied') throw makeMacFdaError(access);
    }
    throw new Error((stderr || message).split(/\r?\n/).at(-1), { cause: error });
  }
  return JSON.parse(stdout);
}

export async function runQuery(args) {
  if (!wechatReady()) {
    throw new Error('未找到微信读取环境（~/.dsh/skills/wechat-decrypt/.venv）');
  }
  return runWechatPython([QUERY, ...args]);
}

function ignoreWechatFallbackError(error) {
  if (error.needsFullDiskAccess) throw error;
  return null;
}

/** 列出真实会话（按最近活跃倒序）[{wxid, display, isGroup, isFriend, kind, ts}] */
export async function listChats() {
  // 首选多源枚举脚本：合并 session.db、contact.db、message_fts.db 与旧分库 Name2Id，
  // 避免微信滚动新建 message_N.db 分库后，新进的群或新加的好友无法出现在列表里。
  if (wechatReady() && fs.existsSync(LIST_SESSIONS)) {
    try {
      const parsed = await runWechatPython([LIST_SESSIONS, SKILL_DIR], {
        maxBuffer: 32 * 1024 * 1024,
        timeout: 60_000,
      });
      if (Array.isArray(parsed) && parsed.length) {
        return parsed.map((c) => {
          const isGroup = Boolean(c.isGroup || String(c.wxid || '').endsWith('@chatroom'));
          return {
            wxid: c.wxid,
            display: c.display,
            isGroup,
            isFriend: Boolean(c.isFriend),
            kind: c.kind || (isGroup ? 'group' : 'other'),
            ts: Number(c.ts) || 0,
          };
        });
      }
    } catch (error) {
      ignoreWechatFallbackError(error);
    }
  }

  // 回退：若 list_sessions.py 未就绪，尝试 query.py sessions / list
  const sessions = await runQuery(['sessions', '--json']).catch(ignoreWechatFallbackError);
  if (Array.isArray(sessions) && sessions.length) {
    return sessions.map((c) => {
      const isGroup = Boolean(c.isGroup);
      return {
        wxid: c.wxid,
        display: c.display,
        isGroup,
        isFriend: Boolean(c.isFriend),
        kind: c.kind || (isGroup ? 'group' : 'other'),
        ts: Number(c.ts) || 0,
      };
    });
  }

  // 回退：没有 session.db 时用旧路径，此时无法区分好友与群成员，
  // 非群会话一律标记为 other，由界面过滤，避免把群友当联系人。
  const data = await runQuery(['list', '--json', '-n', '2000']);
  return (data.chats || []).map((c) => {
    const isGroup = String(c.wxid).endsWith('@chatroom');
    return {
      wxid: c.wxid,
      display: c.display,
      isGroup,
      isFriend: false,
      kind: isGroup ? 'group' : 'other',
      ts: 0,
    };
  });
}

/**
 * 读取某个群/联系人的消息
 * @param {string} contact wxid 或群名
 */
// 微信会在运行中滚动新建 message_N.db 分库；新库的密钥可能还没被 wechat-decrypt
// 抓到，导致 runQuery 读到空。此时回退到 message_fts.db（全文索引库，用现有 key
// 可读，保存了完整消息正文），保证整理功能不中断。
const FTS_QUERY = path.join(SKILL_DIR, 'scripts', 'common', 'query_fts.py');
let ftsAvailable = null;
function ftsUsable() {
  if (ftsAvailable === null) ftsAvailable = fs.existsSync(FTS_QUERY);
  return ftsAvailable;
}
async function readChatFts(contact, days, limit) {
  const data = await runWechatPython([FTS_QUERY, 'read', contact, '-d', String(days), '-n', String(limit), '--json']);
  const chat = (data.chats || [])[0];
  return chat || { display: contact, messages: [] };
}

function mergeMessages(primary, fallback) {
  // FTS 与 runQuery 可能各自只有一部分消息（新分库 vs 旧分库），取并集按时间排序。
  const seen = new Set();
  const out = [];
  for (const m of [...(primary || []), ...(fallback || [])]) {
    const key = `${m._ts}|${String(m.content || '').trim()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(m);
  }
  out.sort((a, b) => (a._ts || 0) - (b._ts || 0));
  return out;
}

export async function readChat(contact, { days = 1, limit = 400 } = {}) {
  let chat = null;
  let readError = null;
  try {
    const data = await runQuery(['read', contact, '-d', String(days), '-n', String(limit), '--json']);
    if (data.error) throw new Error(data.error);
    chat = (data.chats || [])[0] || null;
  } catch (e) {
    if (e.needsFullDiskAccess) throw e;
    readError = e;
  }
  // FTS 可补齐新分库消息，也能在主查询失败时提供备用结果。
  if (ftsUsable()) {
    const fb = await readChatFts(contact, days, limit).catch(ignoreWechatFallbackError);
    if (fb !== null) {
      const merged = mergeMessages(chat ? chat.messages : [], fb.messages || []);
      return { display: (chat && chat.display) || fb.display || contact, messages: merged };
    }
  }
  if (readError) throw readError;
  return chat || { display: contact, messages: [] };
}

// 无信息量的短消息/寒暄，直接丢掉
const NOISE_RE = /^(?:收到|好的?|谢谢|感谢|辛苦了|哈{2,}|嗯+|哦+|ok|在吗|有人吗)[\p{P}\p{S}\s]*$/iu;
const SYMBOLS_RE = /^[\p{P}\p{S}\p{M}\p{Cf}\s]+$/u;
const MEDIA_RE = /^\[(图片|表情|语音|视频|动画表情|链接(?:分享)?|文件)\]$/;
const EMPTY_MEDIA_RE = /^\[(?:图片|表情|语音|视频|动画表情|表情分享)\]$/;
const ACTION_RE = /选课|退补选|补选|退选|重修|报名|缴费|交费|提交|截止|签到|签退|填(?:表|报|写)|问卷|答辩|体测|考试|四六级|奖(?:助)?学金|助学金|作业|交材料|交报告|领取|集合|面试|审核|核对|停课|调课|补课|上课|开学|教务|选修|志愿|交卷|上传|打印|竞赛|比赛|活动|讲座/;
const TIME_RE = /\d{1,2}[.\/]\d{1,2}|星期|礼拜|今晚|明日|今日|次日|月底|今夜|\d{1,2}[月日号点时]|\d{1,2}:\d{2}|[一二三四五六七八九十两]+点|(?:周|星期)[一二三四五六日天末]|明[天早晚]|今[天早晚]|后天|下周/;
const REQUIRED_RE = /必须|务必|请于|请在|请尽快|截止|须在|需在|限时|最后一天/;

/** 判断一条消息是否值得送给模型 */
export function isInformative(text, { mode = 'standard' } = {}) {
  const t = String(text ?? '').trim();
  if (!t || SYMBOLS_RE.test(t) || EMPTY_MEDIA_RE.test(t)) return false;
  if (NOISE_RE.test(t)) return false;
  if (/^(?:\+?\d+[.、)）]?\s*)+$/.test(t)) return false;
  if (/^(?:@[^@\s]+\s*)+$/.test(t) && !/^@所有人[：:,，]?[^：:,，@\s]/.test(t)) return false;
  if (mode === 'thorough') return t.length >= 2;
  const action = ACTION_RE.test(t);
  const time = TIME_RE.test(t);
  const required = REQUIRED_RE.test(t);
  const urgentInstruction = /(?:必须|务必|请尽快).{2,}/.test(t);
  if (mode === 'detailed') return action || t.length >= 3;
  if (mode === 'concise') {
    return (action && time) || (required && (action || time || urgentInstruction));
  }
  if (action || (required && (time || urgentInstruction))) return true;
  if (t.length < 10 || MEDIA_RE.test(t)) return false;
  if (/^(?:\[(?:链接分享|链接|文件)\]|\S{1,12}\s*分享了|https?:\/\/\S+$)/i.test(t)) return false;
  if (/\.(pptx?|docx?|pdf|xlsx?|zip|rar)$/i.test(t)) return false;
  if (/^(今天|明天|后天|昨天).{0,10}(ppt|课件|文件|材料|资料)/i.test(t)) return false;
  // 没有行动词和时间线索的短寒暄不送进模型。
  if (/^@所有人/.test(t)) {
    const rest = t.replace(/^@所有人\s*/, '');
    if (!time && (rest.length < 25 || /^(同学们?好|大家好|我已收到|已经收到)/.test(rest))) return false;
  }
  if (/分享了一(个|条)/.test(t) && t.length < 40) return false;
  // 第一人称对话：没有日期和报名类关键词，基本是聊天
  return time || !/^(我们|你|我|他|她|那|这|对|嗯|就是|可以|行|好)/.test(t);
}

/** 去掉客套抬头，保留通知主题和业务标签。 */
export function stripHeader(t, { preserveHeader = false } = {}) {
  const text = String(t).trim();
  if (preserveHeader) return text;
  return text.replace(/^(?:\[引用消息\]\s*|@所有人[：:,，\s]*|(?:各位同学|同学们|大家好|通知|提醒)[：:,，\s]+)+/, '').trim();
}

/** 把各群消息过滤、去重并打包，每批保留原有群名和消息时间。 */
export function messagesToText(chats, { extractStrength, maxCharsPerGroup, totalCharBudget } = {}) {
  const profile = getExtractStrengthProfile(extractStrength);
  const groupBudget = maxCharsPerGroup ?? profile.maxCharsPerGroup;
  const groups = [];
  let eligible = 0;
  let count = 0;
  for (const { name, messages } of chats) {
    const seen = new Map();
    const header = `\n\n===== 群：${String(name).replace(/\s+/g, ' ')} =====\n`;
    const lines = [];
    let lastNotice = -Infinity;
    for (const m of messages) {
      count++;
      if (m.is_system || !m.content) continue;
      const t = String(m.content).replace(/\s+/g, ' ').trim();
      const timestamp = formatLocalMsgTimestamp(m._ts, m.time);
      const at = Number(m._ts) ? +m._ts * (m._ts < 1e11 ? 1000 : 1)
        : Date.parse(timestamp.replace(/ 周. /, 'T'));
      const informative = isInformative(t, { mode: profile.filterMode });
      const followup = profile.filterMode !== 'concise' && at >= lastNotice && at - lastNotice <= 1200000 &&
        !NOISE_RE.test(t) && (TIME_RE.test(t) || /改[到为成在期]|补充|地点|延期|推迟|截止|几点|哪里|哪天/.test(t));
      if (!informative && !followup) continue;
      if (informative && Number.isFinite(at)) lastNotice = at;
      const sender = typeof m.sender === 'string' ? m.sender.replace(/\s+/g, ' ').trim().slice(0, 16) : '';
      const body = stripHeader(t, profile);
      if (!body) continue;
      const limit = profile.maxCharsPerMessage;
      const prefix = profile.dedupePrefixLen;
      const key = body.slice(0, prefix);
      // 精简档合并头尾相同的长模板，其余档位逐字确认，防止差异出现在正文中间。
      const suffix = profile.filterMode === 'concise' && body.length > prefix * 2
        ? `${body.length}\n${body.slice(-prefix)}` : body.slice(prefix);
      const matches = seen.get(key) ?? new Set();
      if (matches.has(suffix)) continue;
      matches.add(suffix);
      seen.set(key, matches);
      const tail = Math.floor(limit / 4);
      const content = body.length <= limit ? body : `${body.slice(0, limit - tail - 1)}…${body.slice(-tail)}`;
      lines.push('[' + timestamp + '] ' + (sender ? sender + ': ' : '') + content + '\n');
    }
    if (!lines.length) continue;
    eligible += lines.length;
    // 为拆成两批的大群预留一个重复抬头，保持实际发送字符数在总预算内。
    const length = Math.min(header.length + lines.reduce((sum, line) => sum + line.length, 0), groupBudget);
    const size = length + (length > profile.maxCharsPerBatch ? header.length : 0);
    groups.push({ header, lines, size, budget: 0 });
  }

  // 小群先拿所需额度；剩余额度平分给活跃群，避免前面的群吃满总预算。
  let remaining = totalCharBudget ?? profile.totalCharBudget;
  [...groups].sort((a, b) => a.size - b.size).forEach((group, i) => {
    group.budget = Math.min(group.size, Math.floor(remaining / (groups.length - i)));
    remaining -= group.budget;
  });

  let kept = 0;
  const batches = [];
  let batch = '';
  const blocks = [];
  for (const { header, lines, budget } of groups) {
    const retained = [];
    let size = header.length;
    const cap = Math.min(groupBudget, budget > profile.maxCharsPerBatch ? budget - header.length : budget);
    for (let i = lines.length - 1; i >= 0; i--) {
      if (size + lines[i].length > cap) continue;
      retained.push(lines[i]);
      size += lines[i].length;
    }
    if (!retained.length) continue;
    retained.reverse();
    kept += retained.length;
    blocks.push(header + retained.join(''));
    // 尽可能整群入批；单群超过批预算时，按完整消息换批并重复群名。
    if (batch && batch.length + size > profile.maxCharsPerBatch) {
      batches.push(batch);
      batch = '';
    }
    batch += header;
    for (const line of retained) {
      if (batch.length + line.length > profile.maxCharsPerBatch) {
        batches.push(batch);
        batch = header;
      }
      batch += line;
    }
  }
  if (batch) batches.push(batch);
  return { text: blocks.join(''), batches, kept, dropped: count - kept, overBudget: eligible - kept };
}

/** 输出被截断时按消息拆成两批，给后一批补上所属群。 */
export function splitMessageBatch(batch) {
  const messages = [...batch.matchAll(/^\[[^\]\n]*\] /gm)];
  if (messages.length < 2) return null;
  const middle = messages[Math.floor(messages.length / 2)].index;
  const boundary = batch.lastIndexOf('\n\n===== 群：', middle);
  if (boundary < 0) return null;
  const headerEnd = batch.indexOf('\n', boundary + 2) + 1;
  if (headerEnd === middle) return [batch.slice(0, boundary), batch.slice(boundary)];
  return [batch.slice(0, middle), batch.slice(boundary, headerEnd) + batch.slice(middle)];
}
/** 找某个群最近缓存的图片（缩略图），返回 [{ts, file, size}] */
export async function findImages(wxid, sinceSec, limit = 3) {
  if (!wechatReady()) return [];
  const script = path.join(ROOT, 'tools/find_images.py');
  const { stdout } = await execFileP(PYTHON, [script, wxid, String(sinceSec), String(limit)], {
    maxBuffer: 4 * 1024 * 1024,
    timeout: 60_000,
  });
  try {
    return JSON.parse(stdout);
  } catch {
    return [];
  }
}
