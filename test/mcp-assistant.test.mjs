import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createRelayServer } from '../relay/server.mjs';
import { deriveRelayMaterial, ChunkAssembler, decryptFrameBlob } from '../lib/relay-crypto.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const MCP_SCRIPT = path.join(ROOT, 'mcp-server.mjs');

const EXPECTED_TOOLS = [
  'get_daily_briefing',
  'list_notices',
  'search_notices',
  'get_notice_detail',
  'create_todo',
  'update_notice',
  'set_notice_status',
  'delete_notice',
  'push_phone_reminder',
  'trigger_organize',
  'list_fun_summaries',
  'get_pending_messages',
  'submit_notices',
];

function extractText(rpcResponse) {
  const content = rpcResponse?.result?.content || [];
  return content.map((c) => c.text || '').join('\n');
}

function extractId(text) {
  const m = text.match(/id[：:]\s*([A-Za-z0-9_-]+)/);
  assert.ok(m, `Expected id in output:\n${text}`);
  return m[1];
}

async function freePort() {
  const listener = net.createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  await new Promise((resolve) => listener.close(resolve));
  return port;
}

async function startIsolatedServer(t, fixture = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'qs-mcp-srv-'));
  const port = await freePort();
  const bridgePort = await freePort();
  for (const [name, value] of Object.entries(fixture)) {
    await writeFile(path.join(dir, `${name}.json`), JSON.stringify(value));
  }
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: ROOT,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      QINGSONG_DATA_DIR: dir,
      WECHAT_DECRYPT_DIR: path.join(dir, 'missing-wechat'),
      PORT: String(port),
      QS_BRIDGE_PORT: String(bridgePort),
      QS_BRIDGE: '0',
      NO_OPEN: '1',
      DEEPSEEK_API_KEY: '',
      OPENAI_API_KEY: '',
    },
  });
  const exit = once(child, 'exit');
  t.after(async () => {
    try { child.kill(); } catch {}
    await exit.catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });

  await new Promise((resolve, reject) => {
    let log = '';
    const timer = setTimeout(() => reject(new Error('isolated server timeout: ' + log)), 8000);
    exit.then(() => { clearTimeout(timer); reject(new Error('isolated server exited early: ' + log)); });
    child.stderr.on('data', (b) => { log += b; });
    child.stdout.on('data', (b) => {
      log += b;
      if (log.includes(`http://127.0.0.1:${port}`)) {
        clearTimeout(timer);
        resolve();
      }
    });
  });

  const base = `http://127.0.0.1:${port}`;
  async function api(route, body) {
    const res = await fetch(base + route, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(6000),
    });
    return { status: res.status, headers: res.headers, json: async () => res.json(), text: async () => res.text() };
  }
  return { dir, port, base, api };
}

/** 启动真实 mcp-server.mjs 子进程，发送一批 JSON-RPC 行并关闭 stdin，验证 EOF 等待后正常退出 */
function runStdioBatch(messages, envOverrides = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MCP_SCRIPT], {
      cwd: ROOT,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...envOverrides },
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      reject(new Error(`stdio mcp timeout; stdout=${out}; stderr=${err}`));
    }, 12_000);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      const responses = out
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => JSON.parse(l));
      resolve({ code, responses, stderr: err });
    });

    for (const msg of messages) {
      child.stdin.write(JSON.stringify(msg) + '\n');
    }
    child.stdin.end();
  });
}

test('MCP core protocol, all 13 tools, resources, prompts and strict validation', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'qs-mcp-unit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  process.env.QINGSONG_DATA_DIR = dir;
  process.env.QINGSONG_MCP_OFFLINE = '1';

  const { store } = await import('../lib/store.mjs');
  const { createMcpHandler } = await import('../lib/mcp-core.mjs');

  const fixedNow = new Date(2026, 11, 26, 10, 0, 0).getTime(); // 2026-12-26 10:00 local
  const handler = createMcpHandler({ mode: 'stdio', dataDir: dir, now: () => fixedNow });

  // 1. initialize protocol version negotiation + notifications + ping
  const init2025 = await handler.handlePayload({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test' } },
  });
  assert.equal(init2025.result.protocolVersion, '2025-03-26');
  assert.equal(init2025.result.serverInfo.name, 'qingsong-rili');
  assert.ok(init2025.result.capabilities.tools);
  assert.ok(init2025.result.capabilities.resources);
  assert.ok(init2025.result.capabilities.prompts);

  const init2024 = await handler.handlePayload({
    jsonrpc: '2.0', id: 2, method: 'initialize',
    params: { protocolVersion: '2024-11-05' },
  });
  assert.equal(init2024.result.protocolVersion, '2024-11-05');

  assert.equal(await handler.handlePayload({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.equal(await handler.handlePayload({ jsonrpc: '2.0', method: 'initialized' }), null);
  assert.deepEqual((await handler.handlePayload({ jsonrpc: '2.0', id: 3, method: 'ping' })).result, {});

  // 2. tools/list verifies all 13 tools and schemas
  const toolsRes = await handler.handlePayload({ jsonrpc: '2.0', id: 4, method: 'tools/list' });
  const toolNames = toolsRes.result.tools.map((tool) => tool.name);
  assert.equal(toolNames.length, 13);
  assert.deepEqual(toolNames, EXPECTED_TOOLS);
  for (const tool of toolsRes.result.tools) {
    assert.equal(tool.inputSchema.type, 'object');
    assert.ok(tool.description.length > 5);
  }

  // 3. create_todo + validation
  const badDate = await handler.handlePayload({
    jsonrpc: '2.0', id: 5, method: 'tools/call',
    params: { name: 'create_todo', arguments: { title: '非法日期测试', deadline: '2026-02-30' } },
  });
  assert.equal(badDate.result.isError, true);

  const overdueRes = await handler.handlePayload({
    jsonrpc: '2.0', id: 6, method: 'tools/call',
    params: {
      name: 'create_todo',
      arguments: { title: '补交高数作业', deadline: '2026-12-25 18:00', category: '作业', note: '第三章习题' },
    },
  });
  assert.ok(!overdueRes.result.isError);
  const overdueId = extractId(extractText(overdueRes));

  const todayRes = await handler.handlePayload({
    jsonrpc: '2.0', id: 7, method: 'tools/call',
    params: {
      name: 'create_todo',
      arguments: { title: '提交组会 PPT', deadline: '2026-12-26 20:00', category: '作业', note: '第一版已完成' },
    },
  });
  const todayId = extractId(extractText(todayRes));

  const upcomingRes = await handler.handlePayload({
    jsonrpc: '2.0', id: 8, method: 'tools/call',
    params: {
      name: 'create_todo',
      arguments: { title: '创新赛报名', deadline: '2026-12-29 23:59', category: '比赛', note: '找队友确认选题', group: '赛事群' },
    },
  });
  const upcomingId = extractId(extractText(upcomingRes));

  const newNoticeRes = await handler.handlePayload({
    jsonrpc: '2.0', id: 9, method: 'tools/call',
    params: {
      name: 'create_todo',
      arguments: { title: '图书馆志愿招募', deadline: null, category: '志愿', status: 'new', group: '志愿群' },
    },
  });
  const newId = extractId(extractText(newNoticeRes));

  // 4. update_notice: appendNote preserves history, updates summary, rejects conflict & bad date, clears deadline
  const conflictRes = await handler.handlePayload({
    jsonrpc: '2.0', id: 10, method: 'tools/call',
    params: { name: 'update_notice', arguments: { id: todayId, note: '覆盖', appendNote: '追加' } },
  });
  assert.equal(conflictRes.result.isError, true);

  const badUpdateDate = await handler.handlePayload({
    jsonrpc: '2.0', id: 11, method: 'tools/call',
    params: { name: 'update_notice', arguments: { id: todayId, deadline: '2026-02-30 12:00' } },
  });
  assert.equal(badUpdateDate.result.isError, true);

  const append1 = await handler.handlePayload({
    jsonrpc: '2.0', id: 12, method: 'tools/call',
    params: { name: 'update_notice', arguments: { id: todayId, appendNote: '已补充实验数据图' } },
  });
  assert.ok(!append1.result.isError);
  const append2 = await handler.handlePayload({
    jsonrpc: '2.0', id: 13, method: 'tools/call',
    params: { name: 'update_notice', arguments: { id: todayId, appendNote: '导师确认终稿可交' } },
  });
  assert.ok(!append2.result.isError);

  const detailRes = await handler.handlePayload({
    jsonrpc: '2.0', id: 14, method: 'tools/call',
    params: { name: 'get_notice_detail', arguments: { id: todayId } },
  });
  const detailText = extractText(detailRes);
  assert.match(detailText, /第一版已完成/);
  assert.match(detailText, /已补充实验数据图/);
  assert.match(detailText, /导师确认终稿可交/);
  assert.match(detailText, /摘要：导师确认终稿可交/);

  // clearDeadline + deadline: null + deadline: ""
  const clearDl = await handler.handlePayload({
    jsonrpc: '2.0', id: 15, method: 'tools/call',
    params: { name: 'update_notice', arguments: { id: upcomingId, clearDeadline: true } },
  });
  assert.ok(!clearDl.result.isError);
  assert.match(extractText(clearDl), /截止：无截止时间/);

  await handler.handlePayload({
    jsonrpc: '2.0', id: 151, method: 'tools/call',
    params: { name: 'update_notice', arguments: { id: upcomingId, deadline: '2026-12-29 23:59' } },
  });
  const clearByNull = await handler.handlePayload({
    jsonrpc: '2.0', id: 152, method: 'tools/call',
    params: { name: 'update_notice', arguments: { id: upcomingId, deadline: null } },
  });
  assert.ok(!clearByNull.result.isError);
  assert.match(extractText(clearByNull), /截止：无截止时间/);

  await handler.handlePayload({
    jsonrpc: '2.0', id: 153, method: 'tools/call',
    params: { name: 'update_notice', arguments: { id: upcomingId, deadline: '2026-12-29' } },
  });
  const clearByEmpty = await handler.handlePayload({
    jsonrpc: '2.0', id: 154, method: 'tools/call',
    params: { name: 'update_notice', arguments: { id: upcomingId, deadline: '' } },
  });
  assert.ok(!clearByEmpty.result.isError);
  assert.match(extractText(clearByEmpty), /截止：无截止时间/);

  // restore deadline for briefing/search tests
  await handler.handlePayload({
    jsonrpc: '2.0', id: 16, method: 'tools/call',
    params: { name: 'update_notice', arguments: { id: upcomingId, deadline: '2026-12-29 23:59' } },
  });

  // 5. set_notice_status (single + batch + >50 cap)
  const overLimit = await handler.handlePayload({
    jsonrpc: '2.0', id: 165, method: 'tools/call',
    params: { name: 'set_notice_status', arguments: { ids: Array.from({ length: 51 }, (_, i) => `id-${i}`), status: 'done' } },
  });
  assert.equal(overLimit.result.isError, true);
  const doneOne = await handler.handlePayload({
    jsonrpc: '2.0', id: 17, method: 'tools/call',
    params: { name: 'set_notice_status', arguments: { id: overdueId, status: 'done' } },
  });
  assert.ok(!doneOne.result.isError);
  assert.match(extractText(doneOne), /补交高数作业/);

  const batchStatus = await handler.handlePayload({
    jsonrpc: '2.0', id: 18, method: 'tools/call',
    params: { name: 'set_notice_status', arguments: { ids: [overdueId, newId], status: 'todo' } },
  });
  assert.ok(!batchStatus.result.isError);
  assert.match(extractText(batchStatus), /已将 2 条事项更新/);

  // set overdueId back to done and newId back to new for briefing verification
  await handler.handlePayload({
    jsonrpc: '2.0', id: 19, method: 'tools/call',
    params: { name: 'set_notice_status', arguments: { id: overdueId, status: 'done' } },
  });
  await handler.handlePayload({
    jsonrpc: '2.0', id: 20, method: 'tools/call',
    params: { name: 'set_notice_status', arguments: { id: newId, status: 'new' } },
  });

  // 6. get_daily_briefing
  const briefingRes = await handler.handlePayload({
    jsonrpc: '2.0', id: 21, method: 'tools/call',
    params: { name: 'get_daily_briefing', arguments: { daysAhead: 7, includeNew: true, includeRecentDone: 5 } },
  });
  const briefingText = extractText(briefingRes);
  assert.match(briefingText, /2026-12-26 10:00/);
  assert.match(briefingText, /提交组会 PPT/);
  assert.match(briefingText, new RegExp(todayId));
  assert.match(briefingText, /创新赛报名/);
  assert.match(briefingText, /图书馆志愿招募/);
  assert.match(briefingText, /补交高数作业/);

  // 7. search_notices & list_notices
  const searchRes = await handler.handlePayload({
    jsonrpc: '2.0', id: 22, method: 'tools/call',
    params: {
      name: 'search_notices',
      arguments: { query: '创新赛', status: 'active', category: '比赛', dueBefore: '2026-12-30', dueAfter: '2026-12-28' },
    },
  });
  const searchText = extractText(searchRes);
  assert.match(searchText, /共命中 1 条/);
  assert.match(searchText, new RegExp(upcomingId));
  assert.match(searchText, /赛事群/);

  const listRes = await handler.handlePayload({
    jsonrpc: '2.0', id: 23, method: 'tools/call',
    params: { name: 'list_notices', arguments: { status: 'active', includeDetail: true } },
  });
  const listText = extractText(listRes);
  assert.match(listText, new RegExp(`id: ${todayId}`));
  assert.match(listText, /来源: AI 助理/);
  assert.match(listText, /详情:/);
  assert.doesNotMatch(listText, /补交高数作业/);

  // 8. list_fun_summaries
  store.upsertFunGroup({
    group: '摸鱼开黑群',
    vibe: '热闹开黑',
    hotspot: '今晚八点打大乱斗',
    summary: '大家约好晚上八点五排，顺便吐槽了新版本装备改动。',
    meetups: ['今晚 20:00 语音开黑'],
    highlights: ['阿强负责辅助', '版本更新后法师偏强'],
    messageCount: 42,
    updatedAt: fixedNow,
  });
  const funRes = await handler.handlePayload({
    jsonrpc: '2.0', id: 24, method: 'tools/call',
    params: { name: 'list_fun_summaries', arguments: { group: '开黑', limit: 5 } },
  });
  const funText = extractText(funRes);
  assert.match(funText, /摸鱼开黑群/);
  assert.match(funText, /今晚 20:00 语音开黑/);

  // 9. resources/list & resources/read
  const resList = await handler.handlePayload({ jsonrpc: '2.0', id: 25, method: 'resources/list' });
  assert.deepEqual(
    resList.result.resources.map((r) => r.uri),
    ['qingsong://briefing/today', 'qingsong://todos/active', 'qingsong://todos/done']
  );
  for (const uri of ['qingsong://briefing/today', 'qingsong://todos/active', 'qingsong://todos/done']) {
    const rr = await handler.handlePayload({ jsonrpc: '2.0', id: 26, method: 'resources/read', params: { uri } });
    assert.equal(rr.result.contents[0].mimeType, 'application/json');
    const parsed = JSON.parse(rr.result.contents[0].text);
    assert.ok(parsed && typeof parsed === 'object');
  }
  const activeJson = JSON.parse(
    (await handler.handlePayload({ jsonrpc: '2.0', id: 27, method: 'resources/read', params: { uri: 'qingsong://todos/active' } }))
      .result.contents[0].text
  );
  assert.equal(activeJson.counts.total, 3);
  const doneJson = JSON.parse(
    (await handler.handlePayload({ jsonrpc: '2.0', id: 28, method: 'resources/read', params: { uri: 'qingsong://todos/done' } }))
      .result.contents[0].text
  );
  assert.equal(doneJson.totalDone, 1);
  assert.equal(doneJson.items[0].id, overdueId);

  // 10. prompts/list & prompts/get
  const promptsList = await handler.handlePayload({ jsonrpc: '2.0', id: 29, method: 'prompts/list' });
  assert.deepEqual(promptsList.result.prompts.map((p) => p.name), ['daily_briefing', 'chat_todo_assistant']);

  const p1 = await handler.handlePayload({
    jsonrpc: '2.0', id: 30, method: 'prompts/get',
    params: { name: 'daily_briefing', arguments: { daysAhead: 14 } },
  });
  assert.match(p1.result.messages[0].content.text, /daysAhead=14/);
  const p2 = await handler.handlePayload({
    jsonrpc: '2.0', id: 31, method: 'prompts/get',
    params: { name: 'chat_todo_assistant' },
  });
  assert.match(p2.result.messages[0].content.text, /appendNote/);

  // 11. delete_notice
  const delRes = await handler.handlePayload({
    jsonrpc: '2.0', id: 32, method: 'tools/call',
    params: { name: 'delete_notice', arguments: { id: newId } },
  });
  assert.ok(!delRes.result.isError);
  const delAgain = await handler.handlePayload({
    jsonrpc: '2.0', id: 33, method: 'tools/call',
    params: { name: 'delete_notice', arguments: { id: newId } },
  });
  assert.equal(delAgain.result.isError, true);
});

test('real stdio mcp-server.mjs works in offline disk mode and waits for in-flight requests on EOF', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'qs-mcp-stdio-offline-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const { code, responses } = await runStdioBatch(
    [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'create_todo', arguments: { title: '离线新建待办', deadline: '2027-01-15 18:00', note: '初始笔记' } } },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_notices', arguments: { status: 'todo' } } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'push_phone_reminder', arguments: { title: '测试推送' } } },
    ],
    { QINGSONG_DATA_DIR: dir, QINGSONG_MCP_OFFLINE: '1' }
  );

  assert.equal(code, 0);
  assert.equal(responses.length, 4); // notification produces no response
  assert.equal(responses[0].result.protocolVersion, '2025-03-26');
  assert.match(extractText(responses[1]), /已写入本地文件/);
  const createdId = extractId(extractText(responses[1]));
  assert.match(extractText(responses[2]), new RegExp(createdId));
  assert.equal(responses[3].result.isError, true);
  assert.match(extractText(responses[3]), /服务未运行/);

  const saved = JSON.parse(await readFile(path.join(dir, 'notices.json'), 'utf8'));
  assert.equal(saved.length, 1);
  assert.equal(saved[0].id, createdId);
  assert.equal(saved[0].title, '离线新建待办');
});

test('real stdio mcp-server.mjs syncs live with running server.mjs (SSE + phone relay) and isolates mismatched dataDir', async (t) => {
  const { dir, base, api } = await startIsolatedServer(t);

  // 启动模拟中继服务器并开启手机跨网加密通道，验证实时加密推送钩子
  const relay = createRelayServer().listen(0, '127.0.0.1');
  await once(relay, 'listening');
  t.after(() => { relay.close(); relay.closeAllConnections(); });
  const bridgeRelayUrl = `http://127.0.0.1:${relay.address().port}`;
  const bridgeInfo = await (await api('/api/bridge/settings', {
    bridgeEnabled: true,
    bridgeRelayEnabled: true,
    bridgeRelayUrl,
    phonePushEnabled: false,
  })).json();
  const { secret } = bridgeInfo;
  const { pc2phoneTopic } = deriveRelayMaterial(secret);

  // 等待中继连上
  for (let i = 0; i < 100; i++) {
    const st = await (await api('/api/runtime')).json();
    if (st.bridge.relayStatus === 'connected') break;
    await new Promise((r) => setTimeout(r, 40));
  }

  async function readPhoneMessages() {
    const lines = await (await fetch(`${bridgeRelayUrl}/${pc2phoneTopic}/json?poll=1&since=all`)).text();
    const chunks = new ChunkAssembler();
    return lines
      .split('\n')
      .filter(Boolean)
      .map((line) => chunks.add(JSON.parse(line).message))
      .filter(Boolean)
      .map((blob) => decryptFrameBlob(blob, { secret, direction: 'pc2phone' }));
  }

  // 订阅桌面端 SSE 流，监听 event: notices
  const abort = new AbortController();
  const sseTimeout = setTimeout(() => abort.abort(), 12_000);
  t.after(() => { clearTimeout(sseTimeout); abort.abort(); });
  const stream = await fetch(`${base}/api/desktop/stream`, { signal: abort.signal });
  const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
  let sseBuf = '';
  async function waitNoticeEvent() {
    while (!sseBuf.includes('event: notices')) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false);
      sseBuf += chunk.value;
    }
    const idx = sseBuf.indexOf('event: notices');
    sseBuf = sseBuf.slice(idx + 'event: notices'.length);
  }

  // 1. stdio create_todo (with pushToPhone: true) -> 实时写进运行中服务 + SSE + 手机推送
  const createRun = await runStdioBatch(
    [
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
        name: 'create_todo',
        arguments: { title: '交毕业论文初稿', deadline: '2027-03-10 18:00', category: '作业', note: '初稿框架完成', pushToPhone: true },
      } },
    ],
    { QINGSONG_DATA_DIR: dir, QINGSONG_SERVER_URL: base, QINGSONG_MCP_OFFLINE: '0' }
  );
  assert.equal(createRun.code, 0);
  const createText = extractText(createRun.responses[0]);
  assert.match(createText, /已实时刷新电脑端界面/);
  assert.match(createText, /手机即时提醒：已发送/);
  const todoId = extractId(createText);
  await waitNoticeEvent();

  let state = await (await api('/api/state')).json();
  assert.equal(state.notices.length, 1);
  assert.equal(state.notices[0].id, todoId);

  const msgsAfterCreate = await readPhoneMessages();
  assert.ok(msgsAfterCreate.some((m) => m.push?.kind === 'custom' && m.push.title.includes('交毕业论文初稿')));

  // 2. stdio update_notice (appendNote) + push_phone_reminder + delete_notice
  const updateRun = await runStdioBatch(
    [
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
        name: 'update_notice',
        arguments: { id: todoId, appendNote: '已改完第三章图表' },
      } },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: {
        name: 'push_phone_reminder',
        arguments: { kind: 'custom', title: '别忘发给导师', body: '今晚九点前发邮件', noticeId: todoId },
      } },
    ],
    { QINGSONG_DATA_DIR: dir, QINGSONG_SERVER_URL: base, QINGSONG_MCP_OFFLINE: '0' }
  );
  assert.equal(updateRun.code, 0);
  assert.ok(!updateRun.responses[0].result.isError);
  assert.ok(!updateRun.responses[1].result.isError);
  await waitNoticeEvent();

  state = await (await api('/api/state')).json();
  assert.match(state.notices[0].detail, /初稿框架完成/);
  assert.match(state.notices[0].detail, /已改完第三章图表/);
  assert.equal(state.notices[0].summary, '已改完第三章图表');

  const msgsAfterPush = await readPhoneMessages();
  assert.ok(msgsAfterPush.some((m) => m.push?.title === '别忘发给导师' && m.push?.body === '今晚九点前发邮件'));

  // 2b. stdio submit_notices + push_phone_reminder(digest) + direct /api/bridge/push-custom
  const submitAndDigest = await runStdioBatch(
    [
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
        name: 'submit_notices',
        arguments: {
          items: [{
            category: '通知',
            title: '学院奖学金答辩',
            summary: '周五下午两点在教二答辩',
            detail: '周五下午两点在教二 305 进行奖学金答辩，请提前拷贝 PPT。',
            deadline: '2027-03-12 14:00',
            group: '学院通知群',
            status: 'todo',
          }],
        },
      } },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: {
        name: 'push_phone_reminder',
        arguments: { kind: 'digest' },
      } },
    ],
    { QINGSONG_DATA_DIR: dir, QINGSONG_SERVER_URL: base, QINGSONG_MCP_OFFLINE: '0' }
  );
  assert.equal(submitAndDigest.code, 0);
  assert.match(extractText(submitAndDigest.responses[0]), /新增 1 条/);
  assert.match(extractText(submitAndDigest.responses[0]), /已实时刷新电脑端界面/);
  assert.ok(!submitAndDigest.responses[1].result.isError);
  await waitNoticeEvent();

  state = await (await api('/api/state')).json();
  assert.equal(state.notices.length, 2);
  assert.ok(state.notices.some((n) => n.title === '学院奖学金答辩'));

  const customApiRes = await api('/api/bridge/push-custom', { title: '直连接口推送', body: '验证 /api/bridge/push-custom' });
  assert.equal(customApiRes.status, 200);
  assert.equal((await customApiRes.json()).ok, true);
  const msgsAfterDigestAndCustom = await readPhoneMessages();
  assert.ok(msgsAfterDigestAndCustom.some((m) => m.push?.kind === 'digest'));
  assert.ok(msgsAfterDigestAndCustom.some((m) => m.push?.title === '直连接口推送'));

  // 3. dataDir 不一致的独立 stdio 进程绝不会误连运行中的服务
  const otherDir = await mkdtemp(path.join(tmpdir(), 'qs-mcp-other-dir-'));
  t.after(() => rm(otherDir, { recursive: true, force: true }));
  const isolatedRun = await runStdioBatch(
    [
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
        name: 'create_todo',
        arguments: { title: '隔离目录待办' },
      } },
    ],
    { QINGSONG_DATA_DIR: otherDir, QINGSONG_SERVER_URL: base, QINGSONG_MCP_OFFLINE: '0' }
  );
  assert.equal(isolatedRun.code, 0);
  assert.match(extractText(isolatedRun.responses[0]), /已写入本地文件/);
  state = await (await api('/api/state')).json();
  assert.equal(state.notices.length, 2); // 运行中服务完全未被污染
  const otherNotices = JSON.parse(await readFile(path.join(otherDir, 'notices.json'), 'utf8'));
  assert.equal(otherNotices.length, 1);
  assert.equal(otherNotices[0].title, '隔离目录待办');

  // 4. stdio delete_notice -> 实时删除并触发 SSE
  const delRun = await runStdioBatch(
    [
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
        name: 'delete_notice',
        arguments: { id: todoId },
      } },
    ],
    { QINGSONG_DATA_DIR: dir, QINGSONG_SERVER_URL: base, QINGSONG_MCP_OFFLINE: '0' }
  );
  assert.equal(delRun.code, 0);
  await waitNoticeEvent();
  state = await (await api('/api/state')).json();
  assert.equal(state.notices.length, 1);
  assert.ok(!state.notices.some((n) => n.id === todoId));

  clearTimeout(sseTimeout);
  abort.abort();
  await reader.cancel().catch(() => {});
});

test('server.mjs Streamable HTTP /mcp, security checks and secret-free /api/mcp/info', async (t) => {
  const FAKE_API_KEY = 'sk-super-secret-do-not-leak-12345';
  const FAKE_BRIDGE_SECRET = 'ABCDEFGHJKMNPQRSTUVWXYZ234567890';
  const FAKE_BRIDGE_TOKEN = 'ZXCVBNM2';
  const FAKE_WEBHOOK = 'https://hooks.example.com/secret-token-xyz';

  const { dir, port, base } = await startIsolatedServer(t, {
    settings: {
      apiKey: FAKE_API_KEY,
      bridgeSecret: FAKE_BRIDGE_SECRET,
      bridgeToken: FAKE_BRIDGE_TOKEN,
      externalPushUrl: FAKE_WEBHOOK,
    },
  });

  // 1. /api/mcp/info 返回完整前端配置且不含任何密钥
  const infoRes = await fetch(`${base}/api/mcp/info`);
  assert.equal(infoRes.status, 200);
  const infoText = await infoRes.text();
  for (const secret of [FAKE_API_KEY, FAKE_BRIDGE_SECRET, FAKE_BRIDGE_TOKEN, FAKE_WEBHOOK]) {
    assert.ok(!infoText.includes(secret), `Secret leaked in /api/mcp/info: ${secret}`);
  }
  const info = JSON.parse(infoText);
  assert.equal(info.ok, true);
  assert.equal(info.httpUrl, `${base}/mcp`);
  assert.ok(info.mcpServerPath.endsWith('mcp-server.mjs'));
  assert.equal(path.resolve(info.dataDir), path.resolve(dir));
  assert.ok(info.stdioConfig?.mcpServers?.['qingsong-rili']?.command === 'node');
  assert.match(info.promptSnippet, /appendNote/);

  // 2. /api/runtime 不含密钥且返回正确 dataDir
  const runtimeRes = await fetch(`${base}/api/runtime`);
  assert.equal(runtimeRes.status, 200);
  const runtimeText = await runtimeRes.text();
  for (const secret of [FAKE_API_KEY, FAKE_BRIDGE_SECRET, FAKE_BRIDGE_TOKEN, FAKE_WEBHOOK]) {
    assert.ok(!runtimeText.includes(secret), `Secret leaked in /api/runtime: ${secret}`);
  }
  assert.equal(path.resolve(JSON.parse(runtimeText).dataDir), path.resolve(dir));

  // 3. 安全校验：非信任 Origin 和伪造 Host 返回 403
  const badOrigin = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  });
  assert.equal(badOrigin.status, 403);

  const badInfoOrigin = await fetch(`${base}/api/mcp/info`, {
    headers: { Origin: 'https://evil.example' },
  });
  assert.equal(badInfoOrigin.status, 403);

  // 非 loopback Host 头（DNS rebinding 防护）
  const badHostStatus = await new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: '/mcp', method: 'POST', headers: { Host: `evil.example:${port}`, 'Content-Type': 'application/json' } },
      (res) => { res.resume(); resolve(res.statusCode); }
    );
    req.on('error', reject);
    req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }));
  });
  assert.equal(badHostStatus, 403);

  // GET /mcp -> 405
  const getMcp = await fetch(`${base}/mcp`);
  assert.equal(getMcp.status, 405);

  // 4. 合法 Streamable HTTP /mcp 单条、通知(202)、批处理与解析错误(400)
  const badJson = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{not-valid-json',
  });
  assert.equal(badJson.status, 400);
  assert.equal((await badJson.json()).error.code, -32700);

  const notifRes = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  });
  assert.equal(notifRes.status, 202);
  assert.equal(await notifRes.text(), '');

  const batchRes = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify([
      { jsonrpc: '2.0', id: 'b1', method: 'initialize', params: { protocolVersion: '2025-03-26' } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 'b2', method: 'tools/call', params: { name: 'create_todo', arguments: { title: 'HTTP MCP 创建待办', deadline: '2027-05-01' } } },
    ]),
  });
  assert.equal(batchRes.status, 200);
  const batchJson = await batchRes.json();
  assert.equal(batchJson.length, 2);
  assert.equal(batchJson[0].id, 'b1');
  assert.equal(batchJson[0].result.protocolVersion, '2025-03-26');
  assert.equal(batchJson[1].id, 'b2');
  assert.match(extractText(batchJson[1]), /已实时刷新电脑端界面/);

  const state = await (await fetch(`${base}/api/state`)).json();
  assert.equal(state.notices.length, 1);
  assert.equal(state.notices[0].title, 'HTTP MCP 创建待办');

  // 5. /api/bridge/push-custom 参数校验 & trigger_organize 未配置群时返回清晰错误
  const badPush = await fetch(`${base}/api/bridge/push-custom`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: '' }),
  });
  assert.equal(badPush.status, 400);

  const orgRes = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 'org1',
      method: 'tools/call',
      params: { name: 'trigger_organize', arguments: { extractStrength: 'detailed' } },
    }),
  });
  assert.equal(orgRes.status, 200);
  const orgJson = await orgRes.json();
  assert.equal(orgJson.result.isError, true);
  assert.match(extractText(orgJson), /还没有选择要整理的群/);
});

test('wb-bridge.mjs remains backward-compatible with upgraded mcp-server.mjs', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'qs-wb-compat-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const itemsFile = path.join(dir, 'items.json');
  await writeFile(itemsFile, JSON.stringify({
    items: [{
      category: '作业',
      title: '编译原理实验',
      summary: '下周三提交词法分析器',
      detail: '实现词法分析器并在评测系统提交代码与报告。',
      deadline: '2027-04-01 23:59',
      group: '编译原理群',
      status: 'todo',
    }],
  }));

  const runBridge = (args) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'wb-bridge.mjs'), ...args], {
      cwd: ROOT,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, QINGSONG_DATA_DIR: dir, QINGSONG_MCP_OFFLINE: '1' },
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, out, err }));
  });

  const sub = await runBridge(['submit', itemsFile]);
  assert.equal(sub.code, 0, sub.err);
  assert.match(sub.out, /新增 1 条/);

  const ls = await runBridge(['list', '20']);
  assert.equal(ls.code, 0, ls.err);
  assert.match(ls.out, /编译原理实验/);
  assert.match(ls.out, /id:/);
});
