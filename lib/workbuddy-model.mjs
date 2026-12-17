import { buildCalendarReference, resolveItemDeadline, isDeadlineExpired } from './deadline-resolver.mjs';
// 整理引擎的统一入口：默认 DeepSeek，支持多家 OpenAI 兼容渠道商与 WorkBuddy 账号登录。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { organizeByOpenAI, checkOpenAI, openaiKey, openaiReady } from './model-openai.mjs';
import { AI_PROVIDERS, activeProviderId, getProvider, isValidProviderId } from './providers.mjs';
import { detectLocalAgents, resolveWindowsShortcut } from './agents.mjs';
import { getExtractStrengthProfile } from './extract-strength.mjs';

const IS_WIN = process.platform === 'win32';
const TIMEOUT_MS = 240_000;
const CATEGORIES = ['作业', '兼职', '比赛', '活动', '志愿', '通知', '其他'];

const ITEM_SCHEMA = JSON.stringify({
  type: 'object',
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          category: { type: 'string', enum: CATEGORIES },
          title: { type: 'string' },
          summary: { type: 'string' },
          detail: { type: 'string' },
          deadline: { type: ['string', 'null'] },
          group: { type: 'string' },
          action: { type: ['string', 'null'] },
          sourceTime: { type: ['string', 'null'] },
        },
        required: ['category', 'title', 'summary', 'detail', 'deadline', 'group'],
      },
    },
  },
  required: ['items'],
});

function buildStaticCliCandidates() {
  const home = os.homedir() || process.env.HOME || process.env.USERPROFILE || '';
  const cliSubpaths = [
    ['resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy.cmd'],
    ['resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy'],
  ];
  const winRoots = [
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'WorkBuddy'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'WorkBuddy AI'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'WorkBuddyAI'),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'WorkBuddy'),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'WorkBuddy AI'),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'WorkBuddyAI'),
  ].filter(Boolean);

  return [
    process.env.WORKBUDDY_CLI,
    // 独立安装的完整版（带登录与 TUI），优先使用
    home && path.join(home, '.local', 'bin', IS_WIN ? 'codebuddy.cmd' : 'codebuddy'),
    home && path.join(home, '.local', 'bin', 'codebuddy'),
    // macOS WorkBuddy 自带版
    '/Applications/WorkBuddy AI.app/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy',
    ...winRoots.flatMap((root) => cliSubpaths.map((parts) => path.join(root, ...parts))),
  ].filter(Boolean);
}

function findOnPath(name) {
  for (const dir of String(process.env.PATH || '').split(IS_WIN ? ';' : ':')) {
    if (!dir) continue;
    const p = path.join(dir, name);
    try { if (fs.existsSync(p)) return p; } catch {}
  }
  return null;
}

/** 根据已探测到的 Windows WorkBuddy 安装位置补充寻找内嵌 CLI（支持自定义盘符安装） */
function findWindowsBundledCli() {
  if (!IS_WIN) return null;
  try {
    const wb = detectLocalAgents().find((a) => a.id === 'workbuddy' && a.installed && a.appPath);
    if (!wb) return null;
    const exePath = /\.lnk$/i.test(wb.appPath) ? resolveWindowsShortcut(wb.appPath) : wb.appPath;
    if (!exePath) return null;
    const installDir = path.dirname(exePath);
    for (const name of ['codebuddy.cmd', 'codebuddy']) {
      const candidate = path.join(installDir, 'resources', 'app.asar.unpacked', 'cli', 'bin', name);
      if (fs.existsSync(candidate)) return candidate;
    }
  } catch {}
  return null;
}

/** 返回 WorkBuddy 命令行路径，找不到返回 null */
export function workbuddyCli() {
  for (const p of buildStaticCliCandidates()) {
    try { if (fs.existsSync(p)) return p; } catch {}
  }
  return (
    findOnPath(IS_WIN ? 'codebuddy.cmd' : 'codebuddy') ||
    findOnPath('codebuddy') ||
    findWindowsBundledCli()
  );
}

/** 判断目标 CLI 在 Windows 下是否需要由 Node 解释器运行（无扩展名 Node shebang 脚本） */
export function isWindowsNodeScript(cliPath) {
  if (!IS_WIN || !cliPath) return false;
  return !/\.(exe|cmd|bat|com|ps1)$/i.test(cliPath);
}

/** 返回运行 WorkBuddy CLI 时的实际可执行程序、参数与附加环境变量 */
export function resolveCliSpawn(cli, args = []) {
  const env = cliEnv();
  if (IS_WIN) {
    if (isWindowsNodeScript(cli)) {
      // Windows 无法直接 spawn 无后缀 shebang 脚本，交由当前 Node / Electron-as-Node 运行
      const nodeBin = findOnPath('node.exe') || process.execPath;
      if (nodeBin === process.execPath && !/node(\.exe)?$/i.test(path.basename(nodeBin))) {
        env.ELECTRON_RUN_AS_NODE = '1';
      }
      return { command: nodeBin, args: [cli, ...args], env };
    }
    if (/\.(cmd|bat)$/i.test(cli)) {
      return { command: 'cmd.exe', args: ['/c', cli, ...args], env };
    }
  }
  return { command: cli, args, env };
}

export function cliExists() {
  return Boolean(workbuddyCli());
}

export function modelName(settings = {}) {
  // 不写死模型名：留空就用命令行自己的默认模型，避免指定了一个不存在的模型
  return String(settings.model || '').trim();
}

/** 决定这次整理走哪条通道：默认按所选渠道商（DeepSeek 等 OpenAI 兼容接口或 WorkBuddy 账号） */
export function pickBackend(settings = {}) {
  const providerId = activeProviderId(settings);
  const forced = String(settings.organizeBackend || '').trim().toLowerCase();

  if (forced === 'queue' || forced === 'none') return forced;
  if (providerId === 'workbuddy' || forced === 'workbuddy') return 'workbuddy';
  if (forced === 'auto') {
    if (openaiReady(settings)) return 'openai';
    if (workbuddyCli()) return 'workbuddy';
    return 'none';
  }
  if (isValidProviderId(providerId) || forced === 'openai' || forced === 'deepseek') {
    return 'openai';
  }
  return openaiReady(settings) ? 'openai' : (workbuddyCli() ? 'workbuddy' : 'none');
}

export function backendStatus(settings = {}) {
  const providerId = activeProviderId(settings);
  const provider = getProvider(providerId);
  const backend = pickBackend(settings);
  const cli = workbuddyCli() || null;
  const apiReady = openaiReady(settings);
  const ready = backend === 'openai' ? apiReady : (backend === 'workbuddy' ? Boolean(cli) : false);
  return {
    backend,
    provider: provider.id,
    providerName: provider.shortName,
    providerFullName: provider.name,
    ready,
    needsOnboarding: !ready && !settings.onboardingDone,
    workbuddyCli: cli,
    apiConfigured: apiReady,
    deepseekConfigured: apiReady, // 兼容旧前端字段
    hasApiKey: Boolean(openaiKey(settings)),
    platform: process.platform,
    providers: AI_PROVIDERS,
  };
}

/** 从模型输出里稳妥地取出任意 JSON 对象（容忍 markdown 围栏、前后解释文字） */
export function parseJsonObject(out) {
  const t = String(out || '').replace(/```(?:json)?/gi, '').trim();
  const starts = [];
  for (let i = 0; i < t.length; i++) if (t[i] === '{') starts.push(i);
  for (const i of starts) {
    for (let j = t.length - 1; j > i; j--) {
      if (t[j] !== '}') continue;
      try {
        const v = JSON.parse(t.slice(i, j + 1));
        if (v && typeof v === 'object' && !Array.isArray(v)) return v;
      } catch {}
    }
  }
  throw new Error('模型没有返回可解析的 JSON 结果');
}

/** 统一调用当前配置的模型并返回原始 JSON 文本（供通知整理和娱乐群总结共用） */
export async function completeJsonWithModel({
  prompt,
  systemPrompt = '你是「轻松日程」的整理助手，只输出 JSON 对象，不要输出解释。',
  jsonSchema = null,
  settings = {},
  temperature = 0.2,
  maxTokens = 4096,
  timeoutMs = TIMEOUT_MS,
  fetchImpl = fetch,
} = {}) {
  const backend = pickBackend(settings);
  const provider = getProvider(activeProviderId(settings));
  if (backend === 'workbuddy') {
    const cli = workbuddyCli();
    if (!cli) throw new Error('找不到 WorkBuddy 命令行，请在设置里改用 DeepSeek 等 API 接口，或先安装 WorkBuddy');
    const model = modelName(settings);
    const args = [
      '-p',
      '--output-format', 'text',
      ...(jsonSchema ? ['--json-schema', jsonSchema] : []),
      '--tools', '',
      ...(model ? ['--model', model] : []),
      '--max-turns', '1',
      '--no-session-persistence',
      '--port', '0',
    ];
    return runCli(cli, args, prompt, timeoutMs, maxTokens);
  }
  if (backend === 'openai') {
    return organizeByOpenAI({
      prompt,
      systemPrompt,
      settings,
      timeoutMs,
      temperature,
      maxTokens,
      fetchImpl,
    });
  }
  if (backend === 'queue') {
    throw new Error('当前设置为「只写整理请求」：请让外部 AI 接手，或在设置里改用 DeepSeek 等模型接口');
  }
  throw new Error(`还没有配置整理渠道：请先填写 ${provider.shortName} 的 API Key，或选择 WorkBuddy 账号登录`);
}

/** 从模型输出里稳妥地取出条目数组（容忍 markdown 围栏、前后解释文字） */
export function parseItems(out) {
  const t = String(out || '').replace(/```(?:json)?/gi, '').trim();
  const starts = [];
  for (let i = 0; i < t.length; i++) if (t[i] === '[' || t[i] === '{') starts.push(i);
  for (const i of starts) {
    for (let j = t.length - 1; j > i; j--) {
      if (t[j] !== ']' && t[j] !== '}') continue;
      try {
        const v = JSON.parse(t.slice(i, j + 1));
        const arr = Array.isArray(v) ? v : (v && Array.isArray(v.items) ? v.items : null);
        if (arr) return arr;
      } catch {}
    }
  }
  throw new Error('模型没有返回可解析的整理结果');
}

/**
 * 命令行要在一个干净的环境里启动：
 *  - NODE_OPTIONS 带着 WorkBuddy 的语言 shim，会让 CLI 启动即崩（setProxy instanceof 报错）
 *  - SERVER__PORT 被宿主占成 61156，CLI 会因端口冲突直接退出
 *  - ELECTRON_RUN_AS_NODE 会干扰子进程环境
 *  - 代理变量会让它去连本机代理而不是直连
 * 这几项必须清掉，否则「没登录」和「启动失败」会混在一起看不出来。
 */
function cliEnv() {
  const env = { ...process.env };
  for (const k of [
    'NODE_OPTIONS', 'SERVER__PORT', 'ELECTRON_RUN_AS_NODE',
    'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY',
    'http_proxy', 'https_proxy', 'all_proxy',
    'NO_PROXY', 'no_proxy',
  ]) delete env[k];
  return env;
}

function runCli(cli, args, input, timeoutMs = TIMEOUT_MS, maxTokens) {
  return new Promise((resolve, reject) => {
    const spec = resolveCliSpawn(cli, args);
    if (maxTokens !== undefined) spec.env.CODEBUDDY_CODE_MAX_OUTPUT_TOKENS = String(maxTokens);
    const child = spawn(spec.command, spec.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: spec.env,
      windowsHide: true,
    });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    let stdout = '';
    let stderr = '';
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error('WorkBuddy 模型响应超时'));
    }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (e) => { clearTimeout(timer); if (!done) { done = true; reject(e); } });
    child.on('close', () => {
      clearTimeout(timer);
      if (done) return;
      done = true;
      const all = `${stdout}\n${stderr}`;
      if (/Authentication required|Please use \/login|401\b/i.test(all)) {
        reject(new Error(IS_WIN
          ? 'WorkBuddy 命令行还没登录：请在设置里点击「打开账号登录终端」，输入 /login 完成一次性授权'
          : 'WorkBuddy 命令行还没登录：双击项目里的 workbuddy-login.command，输入 /login 完成一次性授权即可'));
      } else if (!stdout.trim()) {
        reject(new Error(`WorkBuddy 模型没有返回内容：${stderr.trim().slice(0, 160) || '无输出'}`));
      } else {
        resolve(stdout);
      }
    });
    child.stdin.end(input);
  });
}

export function buildPrompt({ chatText, hours, existingTitles, dismissed, termStart, now = new Date(), todo, extractStrength, settings } = {}) {
  const profile = getExtractStrengthProfile(extractStrength ?? settings?.extractStrength);
  const skip = [...new Set([...(existingTitles || []), ...(dismissed || [])].map(String))].slice(0, 200);
  const head = hours
    ? `现在是 ${now.toLocaleString('zh-CN')}，下面覆盖最近 ${hours} 小时。`
    : `现在是 ${now.toLocaleString('zh-CN')}，下面是用户手动粘贴的一段内容。`;
  return [
    '你在替本机应用「轻松日程」整理微信消息。只输出 json 对象 {"items":[...]}，不要解释、不要代码块。',
    head,
    buildCalendarReference(now, termStart ?? settings?.termStart),
    '相对时间以该条消息自己的发送日期与星期为准。如周三消息「明天交」换算成周四，即使整理时已经是周四。',
    '主通知、群友追问和老师或群主的补充改期合并为同一事项，采用最新修改后的最终截止时间。追问不是确认。',
    '',
    '字段规则：',
    '- category：作业 / 兼职 / 比赛 / 活动 / 志愿 / 通知 / 其他',
    `- title：${profile.titleLength} 字内，保留通知主题、轮次和阶段，省略客套抬头`,
    '- summary：40 字内说清要做什么',
    `- detail：${profile.detailLength} 字内，写清时间、地点、方式、要求与联系人；原文没写的不编`,
    '- deadline：仅用 YYYY-MM-DD HH:mm 或 YYYY-MM-DD。没有时间依据填 null。',
    todo ? '保留用户补录的已过期事项。' : '仅丢弃真正过期的事项，今天只有日期的截止仍有效。',
    '- group：来源群名；同一件事多群转发只留一条，用最早出现的群',
    '- action：我要做什么；sourceTime：最终截止来源消息的发送时间 YYYY-MM-DD HH:mm',
    '',
    `本次检索强度：${profile.label}。${profile.promptGuidance}`,
    '不要输出寒暄、接龙、表情包、与事项无关的闲聊或缺乏任何说明的纯链接。不得凭空补齐信息。',
    `本批最多 ${todo ? profile.maxPasteItems : profile.maxItems} 条，按紧急程度排序，确实没有相关事项才返回空数组。`,
    '',
    todo ? '这是用户手动粘贴的内容，每条都要带 "status":"todo"，一段里有几件事就拆成几条。' : '已存在 / 已删除过的事项（不要重复输出）：',
    todo ? '' : '仅跳过同一件事；标题相似但阶段、轮次、作业编号或要求不同的事项仍须输出。',
    todo ? '' : (skip.length ? skip.map((x) => `- ${x}`).join('\n') : '（暂无）'),
    '',
    '聊天内容：',
    String(chatText || ''),
  ].join('\n');
}

export function normalize(items, todo, profile, { now = new Date(), termStart } = {}) {
  return (items || [])
    .filter((x) => x && typeof x === 'object' && String(x.title || '').trim())
    .map((x) => ({
      category: CATEGORIES.includes(x.category) ? x.category : '其他',
      title: String(x.title).trim().slice(0, profile.titleLength),
      summary: String(x.summary || '').trim().slice(0, 40),
      detail: String(x.detail || '').trim().slice(0, profile.detailLength),
      deadline: x.deadline === null || x.deadline === undefined ? null : String(x.deadline).trim() || null,
      group: String(x.group || '').trim(),
      action: x.action ? String(x.action).trim().slice(0, 80) : null,
      sourceTime: x.sourceTime ? String(x.sourceTime).trim() : null,
      ...(todo ? { status: 'todo' } : {}),
    }))
    .map(x => resolveItemDeadline(x, { now, termStart }))
    .filter(x => todo || !isDeadlineExpired(x.deadline, now));
}

export async function organizeWithModel(o = {}) {
  const profile = getExtractStrengthProfile(o.extractStrength ?? o.settings?.extractStrength);
  const raw = await completeJsonWithModel({
    prompt: buildPrompt(o),
    jsonSchema: ITEM_SCHEMA,
    settings: o.settings,
    maxTokens: profile.maxTokens,
    temperature: profile.temperature,
    fetchImpl: o.fetchImpl,
  });
  return normalize(parseItems(raw), o.todo, profile, { now: o.now, termStart: o.termStart ?? o.settings?.termStart });
}

/** 一次性自检：确认当前后端能用 */
export async function checkBackend(settings = {}, { fetchImpl = fetch } = {}) {
  const backend = pickBackend(settings);
  const provider = getProvider(activeProviderId(settings));
  if (backend === 'workbuddy') {
    const cli = workbuddyCli();
    if (!cli) throw new Error('本机未检测到 WorkBuddy 命令行');
    const model = modelName(settings);
    const raw = await runCli(cli, [
      '-p', '--output-format', 'text', '--tools', '',
      ...(model ? ['--model', model] : []),
      '--max-turns', '1', '--no-session-persistence', '--port', '0',
    ], '只回复两个字：好的', 90_000);
    return { backend, provider: provider.id, providerName: provider.shortName, text: raw.trim().slice(0, 80) };
  }
  if (backend === 'openai') {
    return {
      backend,
      provider: provider.id,
      providerName: provider.shortName,
      text: await checkOpenAI(settings, { fetchImpl }),
    };
  }
  throw new Error('还没有配置可用的整理渠道，请填写 API Key 或登录 WorkBuddy 账号');
}
