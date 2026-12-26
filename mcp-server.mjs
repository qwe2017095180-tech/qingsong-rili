#!/usr/bin/env node
// 轻松日程 · MCP 服务器（stdio 传输）
// 兼容 Orca Bot、Claude Desktop、Cursor、Codex、Antigravity、WorkBuddy、OpenClaw 等本地 MCP 客户端；
// 写操作与推送自动探测同数据目录的运行中本地服务以实现桌面 SSE + 手机端实时联动，离线时平滑回退本地 JSON 文件。
import { createMcpHandler } from './lib/mcp-core.mjs';

const handler = createMcpHandler({ mode: 'stdio' });

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

let buf = '';
let stdinEnded = false;
let inFlight = 0;
let queue = Promise.resolve();

function maybeExit() {
  // 一次性管道会在 EOF 时关闭 stdin；异步工具调用（读微信 / 联动本机服务）必须全部完成后再退出
  if (stdinEnded && inFlight === 0) {
    process.stdout.write('', () => {
      process.exitCode = 0;
      setTimeout(() => process.exit(0), 20).unref();
    });
  }
}

function dispatchLine(rawLine) {
  const line = rawLine.trim();
  if (!line) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  inFlight++;
  // 按到达顺序串行执行同一条 stdio 连接上的请求，防止并发读写竞态或响应乱序
  queue = queue
    .then(() => handler.handlePayload(msg))
    .then((res) => {
      if (res !== null && res !== undefined) send(res);
    })
    .catch((e) => {
      const id = msg && !Array.isArray(msg) && Object.hasOwn(msg, 'id') ? msg.id : null;
      send({ jsonrpc: '2.0', id, error: { code: -32603, message: String(e?.message || e) } });
    })
    .finally(() => {
      inFlight--;
      maybeExit();
    });
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    dispatchLine(line);
  }
});
process.stdin.on('end', () => {
  if (buf.trim()) {
    const tail = buf;
    buf = '';
    dispatchLine(tail);
  }
  stdinEnded = true;
  maybeExit();
});
