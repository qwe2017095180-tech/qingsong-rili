# 轻松日程

把大学微信群里刷过去的通知，变成看得懂的卡片和待办。

支持 macOS 与 Windows。应用在本地运行，整理时会把筛选后的消息发送给你选择的 AI 渠道。

## Windows 企业微信和定时整理

从源码运行时，在 Windows x64 上安装中文 OCR 语言组件，并在仓库根目录用 PowerShell 编译读取器。

```powershell
.\tools\build-wecom-reader.ps1 -InstallForCurrentUser
```

这一步会在 `lib` 生成读取器，并在当前用户的本地应用目录安装相同副本。只需要构建时可省略 `-InstallForCurrentUser`。

1. 进入设置，在微信或企微下分别选择群聊和联系人。保存后再次进入，已选会话会排在各自列表顶部。
2. 在电脑端企业微信中双击已选会话，打开独立窗口。窗口可以最小化，重新登录后需要再次打开。窗口同名时会跳过读取。
3. 在定时设置里点「＋ 添加」选择时间，点「确定」后保存。整理服务运行期间，漏读的选中会话会每 5 分钟检查一次，每轮最多实际补读 3 次。

企微读取器只识别独立窗口当前画面中带时间标记的文字，无法翻页或读取详情。跨天后画面可能尚未刷新，重要时间请核对原文。部分格式明确的应用通知由本机处理，其他消息沿用已配置的 AI 渠道和手机同步设置。不要提交个人数据、备份、日志或生成的读取器。

## 功能

- **通知整理**：读取你勾选的微信群，整理成「作业 / 兼职 / 比赛 / 活动 / 志愿 / 通知 / 其他」卡片
- **截止倒计时**：识别截止时间，按紧急程度排序；过期自动归档
- **待办与归档**：一键加入待办、标记完成或忽略；归档可逐条恢复，也可一键清空
- **手动添加**：把从微信复制的通知粘进来，交给模型拆成待办卡片
- **娱乐群小结**：游戏、动漫、吃喝群单独整理，只写「在聊什么」，不混进通知
- **MCP 工具**：提供 `get_pending_messages`、`submit_notices`、`list_notices`，可接入任意 MCP 客户端
- **检查更新**：在「更多」检查并安装 GitHub Releases 稳定版

## 隐私与安全

- 只读取你在设置里勾选的群，**不写数据库、不发消息、不访问微信服务器**
- 只读本地微信数据库（macOS 用 SQLCipher 只读打开；Windows 先解密到本地明文库再读）
- 卡片保存在本机 `data/` 目录。手机联动默认关闭，开启后会同步日程字段，包括标题、详情、群名和截止时间
- 数据库密钥与解密产物已加入 `.gitignore`，不会进入仓库

> 微信用户协议通常禁止使用非官方工具导出数据。本项目只做本地只读整理，不登录、不模拟客户端、不产生微信协议流量；是否使用请自行判断并遵守当地法律与平台条款。

## v1.4.0 手机联动

打开「更多设置 → 联动与向导 → 管理连接」，开启手机联动，在轻松打卡扫码或粘贴配对口令。口令包含解密密钥和局域网配对码，持有者可以读取和修改日程、触发整理。遗失口令时请同时重置跨网密钥和局域网配对码，再重新扫码。

- 跨网通道使用协议 v2，日程在本机压缩并用 AES-256-GCM 加密。默认中继为 `https://ntfy.sh`，中继可见随机主题、传输时间与密文长度。旧版局域网直连使用明文 HTTP（默认 7790），仅在可信网络使用。
- 电脑在线时可即时推送新增日程，默认每天 08:30 和 20:30 汇总待办与近期截止。可改为工作日、增删时刻或单独关停。合盖期间无法整理，唤醒后会重连并补跑。手机离线时可在中继缓存有效期内补拉。
- 可选外部提醒会向所填地址发送明文标题和摘要。ntfy.sh 请填写完整主题地址，Bark 请填写含设备标识的推送地址，其他 Webhook 接收 JSON 字段 `title` 和 `body`。
- 在装有 Node.js 22 或更高版本的机器运行 `node relay/server.mjs` 即可自建中继。默认监听 8080，可用 `HOST` 和 `PORT` 调整。公网部署需配置 HTTPS、限流并禁用 SSE 代理缓冲。服务仅在内存缓存 12 小时，重启即清空，每主题最多 512 条分片。健康检查路径为 `/v1/health`。

顶栏可切换精简、标准、细致、最全四档检索强度。相对日期按消息发送日换算，教学周依赖学期第一周的周一。设置中还可选择主题色、桌面提醒、静默开机自启和关闭到托盘。

## 快速开始（macOS）

```bash
git clone <repo-url> qingsong-rili
cd qingsong-rili
./start.command
```

浏览器会自动打开 `http://127.0.0.1:7788`。首次使用需要在设置里勾选要整理的群。

微信读取依赖本机的 `wechat-decrypt` 技能（默认路径 `~/.dsh/skills/wechat-decrypt`），也可以用环境变量指定：

```bash
export WECHAT_DECRYPT_DIR=/path/to/wechat-decrypt
```

## 快速开始（Windows）

见 [INSTALL_FOR_AI.md](INSTALL_FOR_AI.md)，里面是给 AI 或人执行的完整步骤：

1. 安装 Node.js 18+、Python 3.9+
2. 建 venv 并安装 `vendor/wechat-decrypt/requirements-windows.txt`
3. 用管理员权限运行 `extract_raw_key.py` 提取微信 4.x 数据库密钥（会重启微信）
4. 运行 `decrypt_all.py` 解密到 `vendor/wechat-decrypt/decrypted/`
5. 双击 `start.bat`

Windows 版需要微信 4.x（`Weixin.exe`）。微信有新消息后，重新运行一次 `decrypt_all.py` 同步。

## 整理引擎

应用本身不含本地规则引擎，整理由模型完成。设置里可选三种后端：

| 后端 | 说明 |
|---|---|
| AI 接口（OpenAI 兼容） | 在设置里填 Base URL、API Key、模型名，会产生接口费用 |
| WorkBuddy 命令行 | 本机装了 WorkBuddy，并在终端完成一次 `/login` |
| 只写请求（队列） | 应用只记录整理请求，由外部 AI 用 `wb-bridge.mjs` 接手 |

自动模式会**优先走 AI 接口**（填了 Key 就用它），没填 Key 才回退到 WorkBuddy 命令行。API Key 保存在本机 `data/settings.json`（已 gitignore），用于向所选 AI 服务认证。

常见服务的填法：

| 服务 | Base URL | 模型名示例 |
|---|---|---|
| DeepSeek | `https://api.deepseek.com` | `deepseek-chat` |
| OpenAI | `https://api.openai.com/v1` | `gpt-4o-mini` |
| Moonshot | `https://api.moonshot.cn/v1` | `moonshot-v1-8k` |
| 硅基流动 | `https://api.siliconflow.cn/v1` | `deepseek-ai/DeepSeek-V3` |
| OpenRouter | `https://openrouter.ai/api/v1` | `deepseek/deepseek-chat` |

> Base URL 一般填到 `/v1` 为止；DeepSeek 可以不带 `/v1`。填错时接口会返回 404，设置里会提示「检查 Base URL」。

## 目录结构

```
server.mjs            本地 HTTP 服务与页面接口
mcp-server.mjs        MCP 服务器（stdio JSON-RPC）
wb-bridge.mjs         命令行桥：读消息 / 写回 / 队列
lib/                  存储、微信读取、模型后端、队列
public/               前端页面
public/announcements.json  应用内公告内容
data/                 本机数据（已 gitignore）
desktop/              Electron 桌面壳（可选，独立窗口 + 桌面图标）
vendor/wechat-decrypt Windows 微信解密脚本
INSTALL_FOR_AI.md     Windows 安装手册
version.json          版本与更新信息
```

## 应用内更新

在「更多 → 应用更新」可以查看版本、开启启动检查，或手动检查 GitHub Releases。通过 Git 安装的版本可以在窗口里确认并安装稳定版，安装后退出并重新打开。压缩包安装会在弹窗里显示发布页下载入口。

本地有未提交的代码修改时，先提交或暂存这些改动。Git 更新只接受可快进的提交，保留原有的 `data/`。发版时用与 `version.json` 一致的版本号创建 GitHub Release，例如 `v1.3.0`。

### 应用内公告

顶栏 📢 里的内容来自 `public/announcements.json`，改完刷新页面即可生效，不用重启服务。

发版时加一条更新公告：

1. 把 `version.json` 的 `version` 改成新版本号。
2. 在 `announcements.json` 的 `items` 数组**开头**插入一条，`version` 填新版本号。

```json
{
  "id": "release-1.2.0",
  "version": "1.2.0",
  "date": "2026-12-01",
  "tag": "更新",
  "title": "v1.2.0 更新内容",
  "blocks": [
    { "t": "h", "text": "新增" },
    { "t": "list", "items": ["**桌面版**：独立窗口。"] }
  ]
}
```

客户端会记录「已读到的最高版本」：用户没看过的公告会在顶栏显示红点，并在打开页面时自动展开一次。
`blocks` 支持的块类型：`p`（段落）、`h`（小标题）、`steps`（有序步骤）、`list`（无序列表）、`code`（代码块）。
行内可用 `**加粗**` 和 `` `代码` ``。

## 开发

无第三方运行时依赖，Node 18+ 即可：

```bash
node server.mjs              # 启动服务
node wb-bridge.mjs pending   # 读取最近 24 小时聊天文本
node wb-bridge.mjs list 80   # 查看已有卡片
```

## License

MIT
