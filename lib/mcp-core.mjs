// 轻松日程 · AI 个人助理 MCP 核心模块（stdio 与本机 Streamable HTTP 共用）
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { store, DATA_DIR, ROOT } from './store.mjs';
import {
  CATEGORIES,
  publicNotice,
  normalizeDeadlineValue,
  createNoticeItem,
  applyNoticeUpdate,
  applyBatchStatus,
  applyNoticeDelete,
} from './bridge.mjs';
import { isWecom, wecomFiles } from './wecom.mjs';
import { readChat, messagesToText, wechatReady } from './wechat.mjs';
import { normalizeExtractStrength } from './extract-strength.mjs';
import parseDeadline from '../public/deadline.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-03-26', '2024-11-05'];
const VALID_STATUSES = ['new', 'todo', 'done', 'skip'];
const VALID_LIST_STATUSES = ['all', 'active', 'new', 'todo', 'done', 'skip'];
const VALID_STRENGTHS = ['concise', 'standard', 'detailed', 'thorough'];
const STATUS_LABELS = { new: '新通知', todo: '待办中', done: '已完成', skip: '已忽略' };
const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

const WRITE_OR_LIVE_TOOLS = new Set([
  'create_todo',
  'update_notice',
  'set_notice_status',
  'delete_notice',
  'submit_notices',
  'push_phone_reminder',
  'trigger_organize',
]);

function readVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'version.json'), 'utf8')).version || '1.0.0';
  } catch {
    return '1.0.0';
  }
}

export const CHAT_ASSISTANT_PROMPT = [
  '你已接入用户的本机「轻松日程」MCP，作为用户的个人日程与待办助理参与日常聊天：',
  '1. 【查安排】当用户问「最近有什么事 / 今天忙不忙 / 快截止的 DDL / 有什么新通知」时，优先调用 `get_daily_briefing`；查具体事项用 `search_notices` 或 `list_notices`；看某条事项的完整进展记录用 `get_notice_detail`；聊起群里发生了什么用 `list_fun_summaries`。',
  '2. 【顺手记待办】用户在聊天中顺口提到「记一下明天交报告 / 周五前要报销 / 提醒我买票」时，主动调用 `create_todo`（准确填写标题、分类、YYYY-MM-DD HH:mm 截止时间；若用户强调要手机提醒则设 `pushToPhone: true`），不必等用户反复催促。',
  '3. 【追加进展不覆盖】用户汇报某件事的阶段进展（如「PPT 做完一半了」「老师改成周四交」）时，先用 `search_notices` 找到对应 `id`，再调用 `update_notice` 并优先使用 `appendNote` 追加带时间戳的进展记录（不要用 `note` 覆盖掉旧记录），同时按需更新 `deadline`。',
  '4. 【办完即划掉】用户说「搞定了 / 交完了 / 不去了」时，调用 `set_notice_status`（`done` 或 `skip`，支持批量 `ids`）；仅在用户明确要求永久删除时才调用 `delete_notice`。',
  '5. 【主动推提醒与抓消息】用户希望把提醒推到手机「轻松打卡」时调用 `push_phone_reminder`；希望立刻抓取微信/企微群新消息时调用 `trigger_organize`。',
  '6. 【自然反馈】执行完工具后，用一两句简洁自然的话告知结果（含关键截止时间或是否已同步手机），不堆砌 JSON 或内部实现细节。',
].join('\n');

export const TOOLS = [
  {
    name: 'get_daily_briefing',
    description:
      '获取「轻松日程」个人日程全局简报：当前本地时间、已逾期、今日截止、未来 N 天待办（含倒计时与 id）、无截止时间待办、未处理新通知、近期已完成以及整体统计。适合开场或用户询问安排时优先调用。',
    inputSchema: {
      type: 'object',
      properties: {
        daysAhead: { type: 'integer', minimum: 1, maximum: 30, description: '查看未来多少天内截止的待办，范围 1–30，默认 7' },
        includeNew: { type: 'boolean', description: '是否包含尚未加入待办的新通知，默认 true' },
        includeRecentDone: { type: 'integer', minimum: 0, maximum: 20, description: '附带最近已完成的条数，范围 0–20，默认 5' },
      },
    },
  },
  {
    name: 'list_notices',
    description:
      '查看「轻松日程」里已有的通知与待办列表（支持按状态、分类、关键词筛选），每条包含 id、状态、分类、标题、截止时间、摘要与来源群，便于查重与后续跟进。',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: VALID_LIST_STATUSES, description: '状态筛选：all(全部)/active(进行中=new+todo)/new/todo/done/skip，默认 all' },
        category: { type: 'string', enum: CATEGORIES, description: '可选，按分类筛选' },
        query: { type: 'string', description: '可选，按关键词筛选（匹配标题/摘要/详情/来源群/行动）' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: '最多返回几条，默认 50，最大 200' },
        includeDetail: { type: 'boolean', description: '是否包含完整 detail 进展内容，默认 false' },
      },
    },
  },
  {
    name: 'search_notices',
    description:
      '按关键词、状态、分类与截止时间范围检索「轻松日程」中的待办与通知（默认仅搜索进行中 active = new + todo），返回完整命中列表（含 id、截止时间、摘要与来源群）。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索关键词（匹配 title/summary/detail/group/action，支持空格分词）' },
        status: { type: 'string', enum: ['active', 'all', 'new', 'todo', 'done', 'skip'], description: '状态范围，默认 active（new + todo）' },
        category: { type: 'string', enum: CATEGORIES, description: '可选，限定分类' },
        dueBefore: { type: 'string', description: '可选，筛选截止时间不晚于此时间（YYYY-MM-DD 或 YYYY-MM-DD HH:mm）' },
        dueAfter: { type: 'string', description: '可选，筛选截止时间不早于此时间（YYYY-MM-DD 或 YYYY-MM-DD HH:mm）' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: '最多返回条数，默认 30' },
      },
    },
  },
  {
    name: 'get_notice_detail',
    description: '按 id 获取单条待办/通知的完整信息（标题、状态、分类、截止时间、来源群、摘要、完整 detail 进展记录、action、创建/更新时间）。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '待办或通知的唯一 id（必填）' },
      },
      required: ['id'],
    },
  },
  {
    name: 'create_todo',
    description:
      '聊天中顺手新建一条待办或通知，自动同步到电脑端界面和手机「轻松打卡」。可选 pushToPhone 立即推一条即时提醒到手机。',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '待办标题，必填，最多 60 字' },
        deadline: { type: ['string', 'null'], description: '可选截止时间，格式 YYYY-MM-DD HH:mm 或 YYYY-MM-DD，无截止传 null' },
        category: { type: 'string', enum: CATEGORIES, description: '分类，默认「其他」' },
        note: { type: 'string', description: '可选备注/详情，最多 500 字' },
        group: { type: 'string', description: '可选来源标签，默认「AI 助理」' },
        status: { type: 'string', enum: ['todo', 'new'], description: '初始状态：todo（默认）或 new' },
        pushToPhone: { type: 'boolean', description: '为 true 且服务在线并开启跨网通道时顺手推一条即时手机提醒，默认 false' },
      },
      required: ['title'],
    },
  },
  {
    name: 'update_notice',
    description:
      '修改已有待办/通知的标题、截止时间、分类、状态或备注。记录阶段性进展时请优先使用 appendNote（追加带时间戳记录而不覆盖旧 detail，并自动刷新摘要）。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '待办或通知的 id（必填）' },
        title: { type: 'string', description: '可选，新标题（最多 60 字）' },
        deadline: { type: ['string', 'null'], description: '可选，新截止时间（YYYY-MM-DD HH:mm 或 YYYY-MM-DD）；传 null 或 "" 清除截止时间' },
        clearDeadline: { type: 'boolean', description: '可选，设为 true 清除截止时间' },
        category: { type: 'string', enum: CATEGORIES, description: '可选，新分类' },
        status: { type: 'string', enum: VALID_STATUSES, description: '可选，新状态' },
        note: { type: 'string', description: '可选，覆盖写入备注详情（最多 500 字）；不可与 appendNote 同时传入' },
        appendNote: { type: 'string', description: '可选，追加一条带日期时间戳的跟进进展（不覆盖旧 detail，自动刷新摘要）；不可与 note 同时传入' },
      },
      required: ['id'],
    },
  },
  {
    name: 'set_notice_status',
    description: '快捷流转单条或批量待办/通知的状态（todo / done / skip / new），支持单条 id 或最多 50 条 ids。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '单条待办/通知 id（与 ids 二选一）' },
        ids: {
          type: 'array',
          items: { type: 'string' },
          maxItems: 50,
          description: '批量待办/通知 id 数组，最多 50 条（与 id 二选一）',
        },
        status: { type: 'string', enum: VALID_STATUSES, description: '目标状态：todo / done / skip / new' },
      },
      required: ['status'],
    },
  },
  {
    name: 'delete_notice',
    description: '按 id 永久删除一条待办/通知（不可撤销，必须显式传入有效 id）。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '要删除的待办或通知 id（必填）' },
      },
      required: ['id'],
    },
  },
  {
    name: 'push_phone_reminder',
    description:
      '主动推送一条提醒到手机「轻松打卡」（custom 自定义提醒或 digest 今日待办汇总）。需本机轻松日程服务在线且已开启跨网加密通道。',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['custom', 'digest'], description: '推送类型：custom（自定义，默认）或 digest（今日待办汇总）' },
        title: { type: 'string', description: 'custom 类型必填，标题最多 60 字' },
        body: { type: 'string', description: '可选，正文最多 120 字' },
        noticeId: { type: 'string', description: '可选，关联的待办/通知 id' },
      },
    },
  },
  {
    name: 'trigger_organize',
    description: '触发电脑端「轻松日程」立即整理已勾选的微信与企业微信群消息。需本机服务在线。',
    inputSchema: {
      type: 'object',
      properties: {
        extractStrength: {
          type: 'string',
          enum: VALID_STRENGTHS,
          description: '可选，本次整理检索强度：concise / standard / detailed / thorough',
        },
      },
    },
  },
  {
    name: 'list_fun_summaries',
    description: '查看「轻松日程」中娱乐群的近期省流总结（含氛围、最热话题、约局与看点）。',
    inputSchema: {
      type: 'object',
      properties: {
        group: { type: 'string', description: '可选，按群名模糊筛选' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: '最多返回几个群，默认 10' },
      },
    },
  },
  {
    name: 'get_pending_messages',
    description:
      '读取「轻松日程」里配置的微信群与企微会话，返回最近一段时间合并后的聊天文本。拿到文本后用你自己的能力整理成通知条目，再调用 submit_notices 写回。',
    inputSchema: {
      type: 'object',
      properties: {
        hours: { type: 'number', description: '往回看多少小时，默认用应用里保存的设置（24）' },
      },
    },
  },
  {
    name: 'submit_notices',
    description:
      '把整理好的通知条目写回「轻松日程」。只做追加与去重合并，不会删除用户已有通知；本机服务在线时自动刷新桌面端并同步到手机。',
    inputSchema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          description: '通知条目数组',
          items: {
            type: 'object',
            properties: {
              category: { type: 'string', enum: CATEGORIES },
              title: { type: 'string', description: '14 字以内的事项名，不能照抄原文' },
              summary: { type: 'string', description: '一句话说清要做什么，40 字以内' },
              detail: { type: 'string', description: '完整信息，100-200 字' },
              deadline: { type: ['string', 'null'], description: 'YYYY-MM-DD HH:mm 或 YYYY-MM-DD，没有就 null' },
              group: { type: 'string' },
              action: { type: ['string', 'null'] },
              status: { type: 'string', enum: ['new', 'todo'], description: '新增时的状态；手动添加待办时填 todo，默认 new' },
            },
            required: ['category', 'title', 'summary', 'detail', 'deadline', 'group'],
          },
        },
      },
      required: ['items'],
    },
  },
];

export const RESOURCES = [
  {
    uri: 'qingsong://briefing/today',
    name: '今日与近 7 天日程简报',
    description: '包含当前时间、已逾期、今日截止、未来 7 天待办与倒计时、未处理新通知、近期已完成及统计概览的 JSON 简报。',
    mimeType: 'application/json',
  },
  {
    uri: 'qingsong://todos/active',
    name: '全部进行中待办与新通知',
    description: '当前所有处于 todo 或 new 状态的活跃待办与通知列表（JSON）。',
    mimeType: 'application/json',
  },
  {
    uri: 'qingsong://todos/done',
    name: '最近 20 条已完成事项',
    description: '按完成时间倒序排列的最近 20 条已完成待办与通知（JSON）。',
    mimeType: 'application/json',
  },
];

export const PROMPTS = [
  {
    name: 'daily_briefing',
    description: '生成今日行动建议、优先级排序与防逾期提醒的个人简报提示词',
    arguments: [
      {
        name: 'daysAhead',
        description: '向前展望的天数（1–30，默认 7）',
        required: false,
      },
    ],
  },
  {
    name: 'chat_todo_assistant',
    description: '日常聊天个人待办助理协作规范：自然查待办、建提醒、用 appendNote 记进展、办完划掉',
    arguments: [],
  },
];

// ── 时间与格式化工具 ──────────────────────────────────────
function pad(n) {
  return String(n).padStart(2, '0');
}

function localDayKey(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function formatLocalDateTime(date) {
  const d = date instanceof Date ? date : new Date(date);
  if (!Number.isFinite(d.getTime())) return '—';
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatDurationMs(absMs) {
  const mins = Math.max(1, Math.ceil(absMs / 60_000));
  if (mins < 60) return `${mins} 分钟`;
  if (mins < 1440) {
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return m ? `${h} 小时 ${m} 分钟` : `${h} 小时`;
  }
  const days = Math.floor(mins / 1440);
  const hours = Math.floor((mins % 1440) / 60);
  return hours ? `${days} 天 ${hours} 小时` : `${days} 天`;
}

export function formatCountdown(deadline, nowMs = Date.now()) {
  const due = parseDeadline(deadline);
  if (!due) return { text: '无截止时间', dueMs: null, overdue: false };
  const diff = due.getTime() - nowMs;
  if (diff <= 0) {
    return { text: `已逾期 ${formatDurationMs(-diff)}`, dueMs: due.getTime(), overdue: true };
  }
  return { text: `还剩 ${formatDurationMs(diff)}`, dueMs: due.getTime(), overdue: false };
}

function clampInt(value, fallback, min, max) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`参数应为 ${min} 到 ${max} 之间的整数`);
  }
  return n;
}

function parseBoundMs(value, { endOfDay = false } = {}) {
  const check = normalizeDeadlineValue(value);
  if (!check.ok || !check.deadline) {
    throw new Error(`日期范围格式无效（${value}），应为 YYYY-MM-DD 或 YYYY-MM-DD HH:mm`);
  }
  const str = check.deadline;
  if (str.length === 10) {
    const [y, m, d] = str.split('-').map(Number);
    return endOfDay
      ? new Date(y, m - 1, d, 23, 59, 59, 999).getTime()
      : new Date(y, m - 1, d, 0, 0, 0, 0).getTime();
  }
  return parseDeadline(str).getTime();
}

function matchesQuery(notice, query) {
  const raw = String(query || '').trim().toLowerCase();
  if (!raw) return true;
  const tokens = raw.split(/\s+/).filter(Boolean);
  const haystack = [notice.title, notice.summary, notice.detail, notice.group, notice.action, notice.category]
    .map((v) => String(v || '').toLowerCase())
    .join('\n');
  return tokens.every((tok) => haystack.includes(tok));
}

function matchesStatusFilter(notice, status) {
  if (status === 'all') return true;
  if (status === 'active') return notice.status === 'new' || notice.status === 'todo';
  return notice.status === status;
}

function deadlineSortKey(notice) {
  const due = parseDeadline(notice.deadline);
  return due ? due.getTime() : Number.MAX_SAFE_INTEGER;
}

function enrichNotice(n, nowMs = Date.now()) {
  const pub = publicNotice(n);
  const cd = formatCountdown(pub.deadline, nowMs);
  return {
    ...pub,
    countdown: cd.text,
    overdue: cd.overdue,
  };
}

function formatNoticeLine(n, { nowMs = Date.now(), includeDetail = false } = {}) {
  const pub = publicNotice(n);
  const cd = formatCountdown(pub.deadline, nowMs);
  const dlText = pub.deadline ? `${pub.deadline}（${cd.text}）` : '无截止时间';
  const parts = [
    `- [${pub.status}][${pub.category}] ${pub.title}`,
    `id: ${pub.id}`,
    `截止: ${dlText}`,
    `来源: ${pub.group || '未知来源'}`,
  ];
  if (pub.summary) parts.push(`摘要: ${pub.summary}`);
  let line = parts.join(' | ');
  if (includeDetail && pub.detail) {
    line += `\n  详情: ${pub.detail.replace(/\r?\n/g, '\n  ')}`;
  }
  return line;
}

// ── 简报构建（供工具与 Resource 共用） ────────────────────
export function buildDailyBriefingData(notices = [], { daysAhead = 7, includeNew = true, includeRecentDone = 5, nowMs = Date.now() } = {}) {
  const now = new Date(nowMs);
  const todayKey = localDayKey(now);
  const todayEndMs = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999).getTime();
  const horizonEndMs = new Date(now.getFullYear(), now.getMonth(), now.getDate() + daysAhead, 23, 59, 59, 999).getTime();

  const stats = {
    total: notices.length,
    todo: 0,
    new: 0,
    done: 0,
    skip: 0,
    overdue: 0,
    dueToday: 0,
    upcoming: 0,
  };

  const overdue = [];
  const dueToday = [];
  const upcoming = [];
  const otherTodos = [];
  const newNotices = [];
  const doneList = [];

  for (const n of notices) {
    if (n.status === 'todo') stats.todo++;
    else if (n.status === 'new') stats.new++;
    else if (n.status === 'done') stats.done++;
    else if (n.status === 'skip') stats.skip++;

    if (n.status === 'done') {
      doneList.push(n);
      continue;
    }
    if (n.status === 'skip') continue;

    if (n.status === 'new') newNotices.push(n);

    const eligibleForSchedule = n.status === 'todo' || (includeNew && n.status === 'new');
    if (!eligibleForSchedule) continue;

    const due = parseDeadline(n.deadline);
    if (!due) {
      if (n.status === 'todo') otherTodos.push(n);
      continue;
    }
    const dueMs = due.getTime();
    if (dueMs < nowMs) {
      overdue.push(n);
    } else if (localDayKey(due) === todayKey) {
      dueToday.push(n);
    } else if (dueMs > todayEndMs && dueMs <= horizonEndMs) {
      upcoming.push(n);
    } else if (n.status === 'todo') {
      otherTodos.push(n);
    }
  }

  overdue.sort((a, b) => deadlineSortKey(a) - deadlineSortKey(b));
  dueToday.sort((a, b) => deadlineSortKey(a) - deadlineSortKey(b));
  upcoming.sort((a, b) => deadlineSortKey(a) - deadlineSortKey(b));
  otherTodos.sort((a, b) => deadlineSortKey(a) - deadlineSortKey(b) || (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
  newNotices.sort((a, b) => deadlineSortKey(a) - deadlineSortKey(b) || (b.createdAt || 0) - (a.createdAt || 0));
  doneList.sort((a, b) => (b.archivedAt || b.updatedAt || b.createdAt || 0) - (a.archivedAt || a.updatedAt || a.createdAt || 0));

  stats.overdue = overdue.length;
  stats.dueToday = dueToday.length;
  stats.upcoming = upcoming.length;

  return {
    generatedAt: formatLocalDateTime(now),
    weekday: WEEKDAYS[now.getDay()],
    daysAhead,
    stats,
    overdue: overdue.map((n) => enrichNotice(n, nowMs)),
    dueToday: dueToday.map((n) => enrichNotice(n, nowMs)),
    upcoming: upcoming.map((n) => enrichNotice(n, nowMs)),
    otherTodos: otherTodos.map((n) => enrichNotice(n, nowMs)),
    newNotices: includeNew ? newNotices.slice(0, 30).map((n) => enrichNotice(n, nowMs)) : [],
    recentDone: includeRecentDone > 0 ? doneList.slice(0, includeRecentDone).map((n) => enrichNotice(n, nowMs)) : [],
  };
}

function formatBriefingText(data, { includeNew = true, includeRecentDone = 5, nowMs = Date.now() } = {}) {
  const lines = [
    `# 轻松日程 · 个人日程简报`,
    `当前时间：${data.generatedAt}（${data.weekday}）`,
    `统计概览：待办中 ${data.stats.todo} 项 · 未处理新通知 ${data.stats.new} 项 · 已逾期 ${data.stats.overdue} 项 · 今日截止 ${data.stats.dueToday} 项 · 未来 ${data.daysAhead} 天截止 ${data.stats.upcoming} 项 · 已完成 ${data.stats.done} 项 · 已忽略 ${data.stats.skip} 项`,
  ];

  const appendSection = (title, items, emptyNote) => {
    lines.push('', `## ${title}（${items.length}）`);
    if (!items.length) {
      if (emptyNote) lines.push(emptyNote);
      return;
    }
    for (const item of items) {
      lines.push(formatNoticeLine(item, { nowMs }));
    }
  };

  if (data.overdue.length) appendSection('已逾期提醒', data.overdue);
  appendSection('今日截止', data.dueToday, '今日暂无截止事项。');
  appendSection(`未来 ${data.daysAhead} 天待办与截止`, data.upcoming, `未来 ${data.daysAhead} 天内暂无待截止事项。`);
  if (data.otherTodos.length) {
    appendSection(`其他进行中待办（无截止或超过 ${data.daysAhead} 天）`, data.otherTodos);
  }
  if (includeNew) {
    appendSection('未处理新通知', data.newNotices, '暂无未处理的新通知。');
  }
  if (includeRecentDone > 0) {
    appendSection(`近期已完成（最近 ${includeRecentDone} 条）`, data.recentDone, '暂无已完成记录。');
  }

  return lines.join('\n');
}

// ── 路径规范化与本机服务自动探测 ──────────────────────────
export function normalizeDataDir(dir) {
  const resolved = path.resolve(String(dir || ''));
  let canonical = resolved;
  try {
    canonical = fs.realpathSync.native ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved);
  } catch {
    canonical = resolved;
  }
  const cleaned = canonical.replace(/[\\/]+$/, '') || canonical;
  return process.platform === 'win32' ? cleaned.toLowerCase() : cleaned;
}

function normalizeLoopbackServerUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:') return null;
    if (!['127.0.0.1', 'localhost'].includes(parsed.hostname)) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function localHttpJson(urlString, { method = 'GET', body = null, timeoutMs = 1500 } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlString);
    const payload = body === null ? null : JSON.stringify(body);
    const headers = { Connection: 'close' };
    if (payload !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || 80,
        path: parsed.pathname + parsed.search,
        method,
        headers,
        agent: false,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let data = null;
          try { data = raw ? JSON.parse(raw) : null; } catch {}
          resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, data, raw });
        });
      }
    );
    const timer = setTimeout(() => {
      req.destroy(new Error('请求超时'));
    }, timeoutMs);
    timer.unref?.();
    req.on('error', (err) => { clearTimeout(timer); reject(err); });
    req.on('close', () => clearTimeout(timer));
    if (payload !== null) req.write(payload);
    req.end();
  });
}

export async function detectRunningServer({
  dataDir = DATA_DIR,
  serverUrl = process.env.QINGSONG_SERVER_URL,
  offline = process.env.QINGSONG_MCP_OFFLINE === '1',
  defaultPort = Number(process.env.PORT) || 7788,
  fetchImpl = null,
  timeoutMs = 1200,
} = {}) {
  if (offline) return null;
  const candidate = serverUrl
    ? normalizeLoopbackServerUrl(serverUrl)
    : `http://127.0.0.1:${defaultPort}`;
  if (!candidate) return null;

  try {
    let info;
    if (fetchImpl) {
      const res = await fetchImpl(`${candidate}/api/runtime`, {
        method: 'GET',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) return null;
      info = await res.json();
    } else {
      const res = await localHttpJson(`${candidate}/api/runtime`, { method: 'GET', timeoutMs });
      if (!res.ok) return null;
      info = res.data;
    }
    if (!info || info.ok !== true || info.app !== 'qingsong-rili' || typeof info.dataDir !== 'string') {
      return null;
    }
    if (normalizeDataDir(info.dataDir) !== normalizeDataDir(dataDir)) {
      return null;
    }
    return { url: candidate, runtime: info };
  } catch {
    return null;
  }
}

async function forwardToolCallToServer(serverUrl, name, args, { fetchImpl = null, timeoutMs = 15_000 } = {}) {
  const rpcBody = {
    jsonrpc: '2.0',
    id: 'fwd-' + Date.now().toString(36),
    method: 'tools/call',
    params: { name, arguments: args },
  };
  let rpc;
  if (fetchImpl) {
    const res = await fetchImpl(`${serverUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(rpcBody),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      throw new Error(`本机服务返回 HTTP ${res.status}`);
    }
    rpc = await res.json();
  } else {
    const res = await localHttpJson(`${serverUrl}/mcp`, { method: 'POST', body: rpcBody, timeoutMs });
    if (!res.ok) {
      throw new Error(`本机服务返回 HTTP ${res.status}`);
    }
    rpc = res.data;
  }
  if (rpc?.error) {
    throw new Error(rpc.error.message || '本机服务执行失败');
  }
  if (!rpc?.result || !Array.isArray(rpc.result.content)) {
    throw new Error('本机服务返回了无效的 MCP 响应');
  }
  return rpc.result;
}

// ── 前端设置页配置信息（绝不含密钥） ──────────────────────
export function buildMcpInfo({ rootDir = ROOT, dataDir = DATA_DIR, port = 7788 } = {}) {
  const mcpServerPath = path.join(rootDir, 'mcp-server.mjs');
  const httpUrl = `http://127.0.0.1:${port}/mcp`;
  const defaultDataDir = path.join(rootDir, 'data');
  const entry = {
    command: 'node',
    args: [mcpServerPath],
  };
  const customEnv = {};
  if (Number(port) !== 7788) customEnv.QINGSONG_SERVER_URL = `http://127.0.0.1:${port}`;
  if (normalizeDataDir(dataDir) !== normalizeDataDir(defaultDataDir)) customEnv.QINGSONG_DATA_DIR = dataDir;
  if (Object.keys(customEnv).length) entry.env = customEnv;

  return {
    ok: true,
    name: 'qingsong-rili',
    version: readVersion(),
    mcpServerPath,
    dataDir,
    httpUrl,
    stdioConfig: {
      mcpServers: {
        'qingsong-rili': entry,
      },
    },
    promptSnippet: CHAT_ASSISTANT_PROMPT,
    toolCount: TOOLS.length,
    resourceCount: RESOURCES.length,
    promptCount: PROMPTS.length,
  };
}

// ── 聊天读取兼容工具（保留原 mcp-server.mjs 行为） ────────
async function getPendingMessages(args = {}, dataDir = DATA_DIR) {
  store.reloadSettings();
  const s = store.settings;
  const hours = Number(args.hours) || Number(s.lookbackHours) || 24;
  const groups = s.groups || [];
  if (!groups.some((g) => isWecom(g.wxid)) && !wechatReady()) throw new Error('微信读取环境不可用');
  const we = await wecomFiles(dataDir).liveSnapshot(s);
  if (!groups.length) throw new Error('应用里还没有选择要整理的群');
  const sinceMs = Date.now() - hours * 3600 * 1000;
  const days = Math.max(1, Math.ceil(hours / 24));
  const chats = [];
  const failed = [];
  for (const g of groups) {
    try {
      const r = isWecom(g.wxid) ? we.read(g.wxid, 400) : await readChat(g.wxid, { days, limit: 400 });
      const msgs = (r.messages || []).filter(
        (m) => m._ts * 1000 >= sinceMs && !m.is_system && m.content && String(m.content).trim()
      );
      if (!msgs.length) continue;
      chats.push({ name: g.name || r.display || g.wxid, messages: msgs });
    } catch (e) {
      failed.push(`${g.name || g.wxid}：${e.message}`);
    }
  }
  const packed = messagesToText(chats, { maxCharsPerGroup: 18000, totalCharBudget: Infinity });
  let head =
    `范围：最近 ${hours} 小时，${chats.length} 个群，${packed.kept} 条消息。\n` +
    `整理要求：category 只能取 作业/兼职/比赛/活动/志愿/通知/其他；title 是 14 字以内的事项名（不能照抄原文）；` +
    `summary 一句话 40 字内；detail 100-200 字；deadline 为 YYYY-MM-DD HH:mm 或 null。` +
    (store.settings.termStart ? `本学期第一周周一是 ${store.settings.termStart}，「第 N 周」要换算成具体日期。` : '') +
    `\n聊天、问候、接龙、表情包、纯文件名、已过截止时间的事项一律不要输出；同一件事在多群转发只写一条，group 填最早出现的群。\n` +
    `整理完调用 submit_notices 写回。\n`;
  if (packed.overBudget) head += `有 ${packed.overBudget} 条消息超出单群字符预算。\n`;
  if (failed.length) {
    head += `\n⚠️ 以下来源这次读取失败（不要据此判断它们没有通知）：\n${failed.slice(0, 10).join('\n')}\n`;
  }
  return head + packed.text;
}

function textResult(text, isError = false) {
  return isError
    ? { content: [{ type: 'text', text }], isError: true }
    : { content: [{ type: 'text', text }] };
}

// ── 主 MCP 处理器工厂 ─────────────────────────────────────
/**
 * 创建 MCP JSON-RPC 处理器。
 * @param {object} options
 * @param {'online'|'stdio'} [options.mode='stdio'] - 'online' 在 server.mjs 进程内执行；'stdio' 在独立进程内运行并自动探测在线服务
 * @param {() => void} [options.onNoticesUpdated] - 在线模式下通知桌面 SSE 刷新
 * @param {(opts?: object) => Promise<object>} [options.pushToPhone] - 推送自定义消息到手机
 * @param {() => Promise<object>} [options.sendDigest] - 发送今日汇总到手机
 * @param {(opts?: object) => object} [options.triggerOrganize] - 触发本机整理
 * @param {() => string} [options.getRelayStatus] - 获取当前手机跨网中继状态
 * @param {() => number} [options.now] - 可注入时钟（测试用）
 * @param {typeof fetch} [options.fetchImpl] - 可注入 fetch（测试用）
 */
export function createMcpHandler({
  mode = 'stdio',
  dataDir = DATA_DIR,
  onNoticesUpdated = null,
  pushToPhone = null,
  sendDigest = null,
  triggerOrganize = null,
  getRelayStatus = null,
  now = () => Date.now(),
  fetchImpl = null,
} = {}) {
  const version = readVersion();

  function syncSuffix() {
    if (mode !== 'online') {
      return '同步状态：已写入本地文件；电脑端服务未运行，启动后将自动同步到界面和手机。';
    }
    const rs = getRelayStatus?.() || 'disabled';
    if (rs === 'connected') return '同步状态：已实时刷新电脑端界面，并已自动推送加密快照到手机「轻松打卡」。';
    if (rs === 'connecting' || rs === 'error') return '同步状态：已实时刷新电脑端界面；手机跨网通道重连中，恢复后将自动同步。';
    return '同步状态：已实时刷新电脑端界面（手机跨网加密通道未开启）。';
  }

  async function executeToolLocal(name, args = {}) {
    const nowMs = now();

    if (name === 'get_daily_briefing') {
      const daysAhead = clampInt(args.daysAhead, 7, 1, 30);
      const includeNew = args.includeNew === undefined ? true : Boolean(args.includeNew);
      const includeRecentDone = clampInt(args.includeRecentDone, 5, 0, 20);
      store.reloadNotices();
      const briefing = buildDailyBriefingData(store.notices, { daysAhead, includeNew, includeRecentDone, nowMs });
      return formatBriefingText(briefing, { includeNew, includeRecentDone, nowMs });
    }

    if (name === 'list_notices') {
      const status = args.status === undefined ? 'all' : String(args.status);
      if (!VALID_LIST_STATUSES.includes(status)) {
        throw new Error(`无效 status：${status}，可选值为 ${VALID_LIST_STATUSES.join(' / ')}`);
      }
      const category = args.category === undefined || args.category === '' ? null : String(args.category);
      if (category && !CATEGORIES.includes(category)) {
        throw new Error(`无效 category：${category}，可选值为 ${CATEGORIES.join(' / ')}`);
      }
      const limit = clampInt(args.limit, 50, 1, 200);
      const includeDetail = Boolean(args.includeDetail);
      const query = args.query === undefined ? '' : String(args.query);

      store.reloadNotices();
      const filtered = store.notices
        .filter((n) => matchesStatusFilter(n, status))
        .filter((n) => !category || n.category === category)
        .filter((n) => matchesQuery(n, query))
        .slice(0, limit);

      if (!filtered.length) {
        return query || category || status !== 'all' ? '没有符合条件的通知。' : '没有通知。';
      }
      return filtered.map((n) => formatNoticeLine(n, { nowMs, includeDetail })).join('\n');
    }

    if (name === 'search_notices') {
      const status = args.status === undefined ? 'active' : String(args.status);
      if (!VALID_LIST_STATUSES.includes(status)) {
        throw new Error(`无效 status：${status}，可选值为 ${VALID_LIST_STATUSES.join(' / ')}`);
      }
      const category = args.category === undefined || args.category === '' ? null : String(args.category);
      if (category && !CATEGORIES.includes(category)) {
        throw new Error(`无效 category：${category}，可选值为 ${CATEGORIES.join(' / ')}`);
      }
      const limit = clampInt(args.limit, 30, 1, 100);
      const dueBeforeMs = args.dueBefore ? parseBoundMs(args.dueBefore, { endOfDay: true }) : null;
      const dueAfterMs = args.dueAfter ? parseBoundMs(args.dueAfter, { endOfDay: false }) : null;
      if (dueBeforeMs !== null && dueAfterMs !== null && dueAfterMs > dueBeforeMs) {
        throw new Error('dueAfter 不能晚于 dueBefore');
      }
      const query = args.query === undefined ? '' : String(args.query);

      store.reloadNotices();
      const hits = store.notices
        .filter((n) => matchesStatusFilter(n, status))
        .filter((n) => !category || n.category === category)
        .filter((n) => matchesQuery(n, query))
        .filter((n) => {
          if (dueBeforeMs === null && dueAfterMs === null) return true;
          const due = parseDeadline(n.deadline);
          if (!due) return false;
          const t = due.getTime();
          if (dueBeforeMs !== null && t > dueBeforeMs) return false;
          if (dueAfterMs !== null && t < dueAfterMs) return false;
          return true;
        })
        .sort((a, b) => deadlineSortKey(a) - deadlineSortKey(b) || (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));

      if (!hits.length) {
        return `未找到匹配的待办或通知（状态范围：${status}${query ? `，关键词：${query}` : ''}）。`;
      }
      const shown = hits.slice(0, limit);
      const header = `共命中 ${hits.length} 条（展示 ${shown.length} 条，状态范围：${status}）：`;
      return [header, ...shown.map((n) => formatNoticeLine(n, { nowMs }))].join('\n');
    }

    if (name === 'get_notice_detail') {
      const id = typeof args.id === 'string' ? args.id.trim() : '';
      if (!id) throw new Error('id 不能为空');
      store.reloadNotices();
      const n = store.findNotice(id);
      if (!n) throw new Error(`找不到 id 为「${id}」的待办或通知`);
      const pub = publicNotice(n);
      const cd = formatCountdown(pub.deadline, nowMs);
      const lines = [
        `标题：${pub.title}`,
        `id：${pub.id}`,
        `状态：${pub.status}（${STATUS_LABELS[pub.status] || pub.status}）`,
        `分类：${pub.category}`,
        `截止时间：${pub.deadline ? `${pub.deadline}（${cd.text}）` : '无截止时间'}`,
        `来源：${pub.group || '未知来源'}`,
        `摘要：${pub.summary || '（无）'}`,
        `完整进展与详情：\n${pub.detail || '（无）'}`,
      ];
      if (pub.action) lines.push(`行动说明：${pub.action}`);
      lines.push(`创建时间：${formatLocalDateTime(pub.createdAt)}`);
      lines.push(`更新时间：${formatLocalDateTime(pub.updatedAt)}`);
      if (n.archivedAt) lines.push(`归档时间：${formatLocalDateTime(n.archivedAt)}`);
      return lines.join('\n');
    }

    if (name === 'create_todo') {
      const created = createNoticeItem(
        {
          title: args.title,
          deadline: args.deadline,
          category: args.category,
          note: args.note,
          group: args.group,
          status: args.status,
        },
        { runId: 'mcp-todo' }
      );
      if (!created.ok) throw new Error(created.error);
      const n = created.notice;
      let phonePushNote = '';
      if (args.pushToPhone === true) {
        if (mode !== 'online' || !pushToPhone) {
          phonePushNote = '手机即时提醒：未发送（本机轻松日程服务未运行）。';
        } else {
          const pushRes = await pushToPhone({
            title: `新待办：${n.title}`.slice(0, 60),
            body: [n.deadline ? `截止 ${n.deadline}` : '', n.summary || ''].filter(Boolean).join(' · ').slice(0, 120) || 'AI 助理为你新建了待办',
            noticeId: n.id,
          });
          phonePushNote = pushRes?.ok
            ? '手机即时提醒：已发送到「轻松打卡」。'
            : `手机即时提醒：未发送（${pushRes?.error || '请确认已开启跨网加密通道'}）。`;
        }
      }
      const lines = [
        `已创建待办：${n.title}`,
        `id：${n.id}`,
        `状态：${n.status} | 分类：${n.category} | 截止：${n.deadline || '无截止时间'} | 来源：${n.group}`,
      ];
      if (n.detail) lines.push(`备注：${n.detail}`);
      if (phonePushNote) lines.push(phonePushNote);
      lines.push(syncSuffix());
      return lines.join('\n');
    }

    if (name === 'update_notice') {
      const id = typeof args.id === 'string' ? args.id.trim() : '';
      if (!id) throw new Error('id 不能为空');
      if (args.note !== undefined && args.appendNote !== undefined) {
        throw new Error('note 与 appendNote 不能同时传入：覆盖请只传 note，追加进展请只传 appendNote');
      }
      if (args.clearDeadline === true && args.deadline !== undefined && args.deadline !== null && args.deadline !== '') {
        throw new Error('clearDeadline 与新的 deadline 不能同时传入');
      }

      const patch = { id };
      let hasChange = false;
      if (args.title !== undefined) {
        if (typeof args.title !== 'string' || !args.title.trim()) throw new Error('标题不能为空');
        if (args.title.trim().length > 60) throw new Error('标题不能超过 60 字');
        patch.title = args.title.trim();
        hasChange = true;
      }
      if (args.clearDeadline === true) {
        patch.clearDeadline = true;
        hasChange = true;
      } else if (args.deadline !== undefined) {
        const dl = normalizeDeadlineValue(args.deadline);
        if (!dl.ok) throw new Error(dl.error);
        patch.deadline = dl.deadline;
        hasChange = true;
      }
      if (args.category !== undefined) {
        patch.category = args.category;
        hasChange = true;
      }
      if (args.status !== undefined) {
        patch.status = args.status;
        hasChange = true;
      }
      if (args.note !== undefined) {
        if (typeof args.note !== 'string') throw new Error('备注必须是文字');
        if (args.note.length > 500) throw new Error('备注不能超过 500 字');
        patch.note = args.note;
        hasChange = true;
      }
      if (args.appendNote !== undefined) {
        if (typeof args.appendNote !== 'string' || !args.appendNote.trim()) throw new Error('appendNote 不能为空');
        if (args.appendNote.trim().length > 500) throw new Error('单次追加进展不能超过 500 字');
        patch.appendNote = args.appendNote.trim();
        hasChange = true;
      }
      if (!hasChange) throw new Error('未提供需要修改的字段');

      const res = applyNoticeUpdate(patch);
      if (!res.ok) throw new Error(res.error);
      const n = res.notice;
      return [
        `已更新：${n.title}`,
        `id：${n.id}`,
        `状态：${n.status} | 分类：${n.category} | 截止：${n.deadline || '无截止时间'}`,
        `摘要：${n.summary || '（无）'}`,
        `最新详情：\n${n.detail || '（无）'}`,
        syncSuffix(),
      ].join('\n');
    }

    if (name === 'set_notice_status') {
      const status = String(args.status || '').trim();
      if (!VALID_STATUSES.includes(status)) {
        throw new Error(`无效 status：${status}，只能是 todo / done / skip / new`);
      }
      const rawIds = [];
      if (args.id !== undefined) {
        if (typeof args.id !== 'string' || !args.id.trim()) throw new Error('id 必须是非空字符串');
        rawIds.push(args.id.trim());
      }
      if (args.ids !== undefined) {
        if (!Array.isArray(args.ids)) throw new Error('ids 必须是字符串数组');
        for (const item of args.ids) {
          if (typeof item !== 'string' || !item.trim()) throw new Error('ids 中包含无效的 id');
          rawIds.push(item.trim());
        }
      }
      const uniqueIds = [...new Set(rawIds)];
      if (!uniqueIds.length) throw new Error('请提供 id 或 ids');
      if (uniqueIds.length > 50) throw new Error('一次最多批量更新 50 条');

      const res = applyBatchStatus(uniqueIds, status);
      if (!res.ok) throw new Error(res.error);
      const lines = [
        `已将 ${res.updated.length} 条事项更新为「${STATUS_LABELS[status]}（${status}）」：`,
        ...res.updated.map((n) => `- ${n.title}（id: ${n.id}）`),
      ];
      if (res.missing.length) {
        lines.push(`未找到以下 id：${res.missing.join(', ')}`);
      }
      lines.push(syncSuffix());
      return lines.join('\n');
    }

    if (name === 'delete_notice') {
      const id = typeof args.id === 'string' ? args.id.trim() : '';
      if (!id) throw new Error('删除操作必须显式提供有效的 id');
      store.reloadNotices();
      const target = store.findNotice(id);
      if (!target) throw new Error(`找不到 id 为「${id}」的待办或通知`);
      const title = target.title;
      const res = applyNoticeDelete(id);
      if (!res.deleted) throw new Error(`找不到 id 为「${id}」的待办或通知`);
      return [`已删除待办：${title}（id: ${id}）`, syncSuffix()].join('\n');
    }

    if (name === 'push_phone_reminder') {
      const kind = args.kind === undefined ? 'custom' : String(args.kind);
      if (!['custom', 'digest'].includes(kind)) {
        throw new Error(`无效 kind：${kind}，只能是 custom 或 digest`);
      }
      if (kind === 'custom') {
        const title = typeof args.title === 'string' ? args.title.trim() : '';
        if (!title) throw new Error('custom 推送必须提供 title');
        if (title.length > 60) throw new Error('推送标题不能超过 60 字');
        const body = args.body === undefined || args.body === null ? '' : String(args.body).trim();
        if (body.length > 120) throw new Error('推送正文不能超过 120 字');
        if (mode !== 'online' || !pushToPhone) {
          throw new Error('本机轻松日程服务未运行，无法推送到手机；请先启动轻松日程并开启手机跨网加密通道。');
        }
        const noticeId = args.noticeId ? String(args.noticeId).trim() : null;
        const pushRes = await pushToPhone({ title, body, noticeId });
        if (!pushRes?.ok) {
          throw new Error(pushRes?.error || '推送到手机失败，请确认已在设置中开启跨网加密通道');
        }
        return `已推送提醒到手机「轻松打卡」：\n标题：${title}${body ? `\n内容：${body}` : ''}`;
      }
      if (mode !== 'online' || !sendDigest) {
        throw new Error('本机轻松日程服务未运行，无法发送汇总到手机；请先启动轻松日程并开启手机跨网加密通道。');
      }
      const digestRes = await sendDigest();
      if (!digestRes?.ok) {
        throw new Error(digestRes?.error || '发送汇总失败，请确认已在设置中开启跨网加密通道');
      }
      if (digestRes.silent) {
        return '当前没有待办或近期截止事项需要提醒，已静默同步最新日程快照到手机「轻松打卡」。';
      }
      return '已发送今日待办汇总到手机「轻松打卡」。';
    }

    if (name === 'trigger_organize') {
      let extractStrength;
      if (args.extractStrength !== undefined && args.extractStrength !== '') {
        const raw = String(args.extractStrength).trim().toLowerCase();
        if (!VALID_STRENGTHS.includes(raw)) {
          throw new Error(`无效 extractStrength：${args.extractStrength}，可选值为 ${VALID_STRENGTHS.join(' / ')}`);
        }
        extractStrength = normalizeExtractStrength(raw);
      }
      if (mode !== 'online' || !triggerOrganize) {
        throw new Error('本机轻松日程服务未运行，无法触发消息整理；请先启动轻松日程。');
      }
      const result = triggerOrganize({ extractStrength });
      if (!result?.ok) {
        if (result?.running) return '轻松日程当前正在整理消息中，请稍候查看结果。';
        throw new Error(result?.error || '触发整理失败');
      }
      return `已触发电脑端整理（覆盖 ${result.groups} 个会话，AI 渠道：${result.providerName}，检索强度：${result.extractStrength}）。整理完成后会自动刷新桌面端并同步到手机。`;
    }

    if (name === 'list_fun_summaries') {
      const groupFilter = typeof args.group === 'string' ? args.group.trim().toLowerCase() : '';
      const limit = clampInt(args.limit, 10, 1, 50);
      store.reloadFun();
      const items = [...store.funItems]
        .filter((item) => !groupFilter || String(item.group || '').toLowerCase().includes(groupFilter))
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
        .slice(0, limit);
      if (!items.length) {
        return groupFilter ? `没有找到群名包含「${args.group}」的娱乐群总结。` : '暂无娱乐群总结。';
      }
      return items
        .map((item) => {
          const lines = [
            `### ${item.group || '未命名群'}（${item.vibe || '群聊'} · ${item.messageCount || 0} 条消息 · 更新于 ${formatLocalDateTime(item.updatedAt)}）`,
          ];
          if (item.hotspot) lines.push(`最热话题：${item.hotspot}`);
          if (item.summary) lines.push(`总述：${item.summary}`);
          if (Array.isArray(item.meetups) && item.meetups.length) {
            lines.push(`约局：${item.meetups.join('；')}`);
          }
          if (Array.isArray(item.highlights) && item.highlights.length) {
            lines.push(`看点：${item.highlights.join('；')}`);
          }
          return lines.join('\n');
        })
        .join('\n\n');
    }

    if (name === 'get_pending_messages') {
      return getPendingMessages(args, dataDir);
    }

    if (name === 'submit_notices') {
      const items = Array.isArray(args.items) ? args.items : [];
      if (!items.length) throw new Error('items 为空');
      store.reloadNotices();
      const { added, updated } = store.upsertNotices(items, { runId: 'mcp-' + Date.now().toString(36) });
      onNoticesUpdated?.();
      return `已写入：新增 ${added} 条，更新 ${updated} 条。当前共 ${store.notices.length} 条。\n${syncSuffix()}`;
    }

    throw new Error('未知工具: ' + name);
  }

  async function callTool(name, args = {}) {
    if (!TOOLS.some((t) => t.name === name)) {
      return textResult('错误：未知工具: ' + name, true);
    }
    if (args !== null && args !== undefined && (typeof args !== 'object' || Array.isArray(args))) {
      return textResult('错误：工具参数必须是对象', true);
    }
    const safeArgs = args || {};

    // stdio 模式下，写操作和在线操作优先探测同 dataDir 的本机服务并代理执行，实现双端实时联动
    if (mode === 'stdio' && WRITE_OR_LIVE_TOOLS.has(name)) {
      const running = await detectRunningServer({ dataDir, fetchImpl });
      if (running) {
        try {
          return await forwardToolCallToServer(running.url, name, safeArgs, { fetchImpl });
        } catch (e) {
          // 仅对网络级连接断开回退，避免隐藏服务端明确返回的参数校验错误
          const isOnlineOnly = name === 'push_phone_reminder' || name === 'trigger_organize';
          if (isOnlineOnly) {
            return textResult('错误：连接本机轻松日程服务失败：' + (e.message || e), true);
          }
        }
      }
    }

    try {
      const text = await executeToolLocal(name, safeArgs);
      return textResult(text);
    } catch (e) {
      return textResult('错误：' + (e?.message || e), true);
    }
  }

  function readResource(uri) {
    const nowMs = now();
    store.reloadNotices();
    if (uri === 'qingsong://briefing/today') {
      const payload = buildDailyBriefingData(store.notices, { daysAhead: 7, includeNew: true, includeRecentDone: 5, nowMs });
      return {
        contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(payload, null, 2) }],
      };
    }
    if (uri === 'qingsong://todos/active') {
      const active = store.notices
        .filter((n) => n.status === 'todo' || n.status === 'new')
        .sort((a, b) => deadlineSortKey(a) - deadlineSortKey(b) || (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0))
        .map((n) => enrichNotice(n, nowMs));
      const payload = {
        generatedAt: formatLocalDateTime(nowMs),
        counts: {
          total: active.length,
          todo: active.filter((n) => n.status === 'todo').length,
          new: active.filter((n) => n.status === 'new').length,
        },
        items: active,
      };
      return {
        contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(payload, null, 2) }],
      };
    }
    if (uri === 'qingsong://todos/done') {
      const done = store.notices
        .filter((n) => n.status === 'done')
        .sort((a, b) => (b.archivedAt || b.updatedAt || b.createdAt || 0) - (a.archivedAt || a.updatedAt || a.createdAt || 0));
      const payload = {
        generatedAt: formatLocalDateTime(nowMs),
        totalDone: done.length,
        items: done.slice(0, 20).map((n) => enrichNotice(n, nowMs)),
      };
      return {
        contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(payload, null, 2) }],
      };
    }
    return null;
  }

  function getPrompt(name, args = {}) {
    if (name === 'daily_briefing') {
      const daysAhead = clampInt(args?.daysAhead, 7, 1, 30);
      return {
        description: '基于轻松日程生成今日行动建议、优先级排序与防逾期提醒',
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: [
                `请先调用轻松日程的 \`get_daily_briefing\` 工具（daysAhead=${daysAhead}），获取我的当前日程与待办全貌。`,
                '拿到结果后，请帮我输出一份清晰、直接、可执行的今日行动简报：',
                '1. 【紧急防逾期】把已逾期或 24 小时内截止的事项放最前面，说明剩余时间与建议处理顺序；',
                '2. 【今日重点】列出今天最该推进的 3 件事；',
                `3. 【未来 ${daysAhead} 天预警】点出需要提前准备的作业、比赛、活动或申报；`,
                '4. 【新通知确认】如果有未处理的新通知，简短列出并问我哪些要加入待办或直接忽略。',
              ].join('\n'),
            },
          },
        ],
      };
    }
    if (name === 'chat_todo_assistant') {
      return {
        description: '日常聊天个人待办助理协作规范：自然查待办、建提醒、用 appendNote 记进展、办完划掉',
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: CHAT_ASSISTANT_PROMPT,
            },
          },
        ],
      };
    }
    return null;
  }

  async function handleSingleMessage(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.method !== 'string') {
      return { jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32600, message: 'Invalid Request' } };
    }
    const { id, method, params } = msg;
    const isNotification = !Object.hasOwn(msg, 'id') || id === undefined;

    if (method === 'notifications/initialized' || method === 'initialized' || method === 'notifications/cancelled') {
      return null;
    }
    if (isNotification && method.startsWith('notifications/')) {
      return null;
    }

    if (method === 'initialize') {
      const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '';
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
        ? requested
        : SUPPORTED_PROTOCOL_VERSIONS[0];
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
            prompts: { listChanged: false },
          },
          serverInfo: {
            name: 'qingsong-rili',
            version,
          },
          instructions: CHAT_ASSISTANT_PROMPT,
        },
      };
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
    }

    if (method === 'tools/call') {
      const result = await callTool(params?.name, params?.arguments);
      return isNotification ? null : { jsonrpc: '2.0', id, result };
    }

    if (method === 'resources/list') {
      return { jsonrpc: '2.0', id, result: { resources: RESOURCES } };
    }

    if (method === 'resources/read') {
      const uri = typeof params?.uri === 'string' ? params.uri.trim() : '';
      if (!uri) {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Missing resource uri' } };
      }
      const res = readResource(uri);
      if (!res) {
        return { jsonrpc: '2.0', id, error: { code: -32002, message: 'Resource not found: ' + uri } };
      }
      return { jsonrpc: '2.0', id, result: res };
    }

    if (method === 'prompts/list') {
      return { jsonrpc: '2.0', id, result: { prompts: PROMPTS } };
    }

    if (method === 'prompts/get') {
      const name = typeof params?.name === 'string' ? params.name.trim() : '';
      if (!name) {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Missing prompt name' } };
      }
      try {
        const res = getPrompt(name, params?.arguments);
        if (!res) {
          return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Prompt not found: ' + name } };
        }
        return { jsonrpc: '2.0', id, result: res };
      } catch (e) {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: String(e?.message || e) } };
      }
    }

    if (isNotification) return null;
    return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found: ' + method } };
  }

  async function handlePayload(payload) {
    if (Array.isArray(payload)) {
      if (!payload.length) {
        return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
      }
      const results = [];
      for (const item of payload) {
        const res = await handleSingleMessage(item);
        if (res !== null) results.push(res);
      }
      return results.length ? results : null;
    }
    return handleSingleMessage(payload);
  }

  return {
    handleMessage: handleSingleMessage,
    handlePayload,
    callTool,
    readResource,
    getPrompt,
  };
}
